/**
 * M3 bash 工具（对应原仓库 `core/tools/bash.ts` 的当前子集）。
 *
 * 保留步骤 3.6 验收所需：cwd 下执行命令、超时/abort 杀进程树、stdout/stderr 合并、
 * 非零退出码返回 isError、尾部输出截断并在超限时把完整输出保存到临时文件。
 *
 * 推迟到后续阶段（原仓库有，当前功能无调用方）：
 * - 通用 shell 工具工厂（createShellToolDefinition / ShellToolConfig / createLocalShellOperations）；
 * - Windows shell 工具；
 * - BashSpawnHook、commandPrefix、exposeSessionEnvironment 与 ExtensionContext 会话环境注入；
 * - structuredContent 与 codemode 调用方读取的完整输出结构化结果（只保留 details 里的路径）。
 */

import { constants } from "node:fs";
import { access as fsAccess } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { spawn } from "node:child_process";
import { type Static, Type } from "typebox";
import { waitForChildProcess } from "../../utils/child-process.ts";
import {
	getShellConfig,
	getShellEnv,
	killProcessTree,
	SHELL_COMMAND_ENV_VAR,
	trackDetachedChildPid,
	untrackDetachedChildPid,
} from "../../utils/shell.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import { OutputAccumulator, type OutputSnapshot } from "./output-accumulator.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult } from "./truncate.ts";

const BASH_UPDATE_THROTTLE_MS = 100;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	if (!Number.isFinite(timeout) || timeout <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}

	const timeoutMs = timeout * 1000;
	if (timeoutMs > MAX_TIMEOUT_MS) {
		throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
	}
	return timeoutMs;
}

const bashSchema = Type.Object({
	command: Type.String({ description: "Shell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional, no default timeout)" })),
});

export type BashToolInput = Static<typeof bashSchema>;

export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	/** 完整输出无法保存到临时文件时的原因。 */
	fullOutputError?: string;
}

/** bash 工具内部使用的执行后端。 */
interface BashOperations {
	/**
	 * 执行命令并流式输出。
	 * @param command 要执行的命令
	 * @param cwd 工作目录
	 * @param options 执行选项
	 * @returns 解析为退出码的 Promise。被信号终止时按 128 + 信号编号报告；
	 * 退出码为 null 视为命令失败。
	 */
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer) => void;
			signal?: AbortSignal;
			timeout?: number;
			env?: NodeJS.ProcessEnv;
		},
	) => Promise<{ exitCode: number | null }>;
}

/**
 * 本地 shell 后端的超时错误。消息保持 `timeout:<seconds>` 形式，与自定义操作抛出的格式一致。
 * 若 shell 本身在超时前已退出，则设置 `shellExit`：此时工具仍在等待，只是因为后台进程
 * 还在往继承的 stdout/stderr 管道写数据（#11613）。
 */
class ShellTimeoutError extends Error {
	readonly shellExit: { exitCode: number; afterSeconds: number } | undefined;

	constructor(timeout: number | undefined, shellExit: { exitCode: number; afterSeconds: number } | undefined) {
		super(`timeout:${timeout}`);
		this.shellExit = shellExit;
	}
}

/** 本地 bash 进程执行（原 createLocalShellOperations 的 bash 专用实例）。 */
function createLocalBashOperations(): BashOperations {
	const shellName = "bash";
	const resolveShellConfig = () => getShellConfig();
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			const timeoutMs = resolveTimeoutMs(timeout);
			if (signal?.aborted) {
				throw new Error("aborted");
			}
			const shellConfig = resolveShellConfig();
			try {
				await fsAccess(cwd, constants.F_OK);
			} catch {
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute ${shellName} commands.`);
			}

			const transport = shellConfig.commandTransport ?? "argv";
			const commandFromStdin = transport === "stdin";
			const shellEnv = env ?? getShellEnv();
			const startedAt = performance.now();
			const child = spawn(
				shellConfig.shell,
				transport === "argv" ? [...shellConfig.args, command] : shellConfig.args,
				{
					cwd,
					detached: process.platform !== "win32",
					env: transport === "env" ? { ...shellEnv, [SHELL_COMMAND_ENV_VAR]: command } : shellEnv,
					stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
					windowsHide: true,
				},
			);
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			if (child.pid) trackDetachedChildPid(child.pid);
			let shellExitedAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});
			let timedOut = false;
			let exitedBeforeDeadlineAfterMs: number | undefined;
			let timeoutHandle: NodeJS.Timeout | undefined;
			const onAbort = () => {
				if (child.pid) killProcessTree(child.pid);
			};

			try {
				// 如提供了超时则设置定时器。
				if (timeoutMs !== undefined) {
					timeoutHandle = setTimeout(() => {
						timedOut = true;
						exitedBeforeDeadlineAfterMs = shellExitedAfterMs;
						// 即使 shell 已退出也要杀：在 Unix 上按进程组杀仍能找到持有管道的后台进程；
						// Windows 在 shell pid 消失后则无法找到它们。
						if (child.pid) killProcessTree(child.pid);
					}, timeoutMs);
				}
				// 流式输出 stdout 和 stderr。
				child.stdout?.on("data", onData);
				child.stderr?.on("data", onData);
				// 处理 abort 信号：杀掉整个进程树。
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				// 处理 shell 启动错误，并等待进程结束，避免一直挂起在
				// 脱离的后代进程持有的继承 stdio 句柄上。
				const exitCode = await waitForChildProcess(child);
				if (signal?.aborted) {
					throw new Error("aborted");
				}
				// 被信号杀死的 shell 没有退出码。按标准 shell 约定换算，
				// 避免调用方把这种终止误判为命令成功。
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (timedOut) {
					throw new ShellTimeoutError(
						timeout,
						exitedBeforeDeadlineAfterMs !== undefined
							? { exitCode: resolvedExitCode, afterSeconds: Math.round(exitedBeforeDeadlineAfterMs / 100) / 10 }
							: undefined,
					);
				}
				return { exitCode: resolvedExitCode };
			} finally {
				if (child.pid) untrackDetachedChildPid(child.pid);
				if (timeoutHandle) clearTimeout(timeoutHandle);
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	};
}

/** 构建 spawn 上下文：当前 cwd + 移除会话 PI_* 变量后的 shell 环境。 */
function resolveSpawnContext(command: string, cwd: string): { command: string; cwd: string; env: NodeJS.ProcessEnv } {
	const env = { ...getShellEnv() };
	delete env.PI_SESSION_ID;
	delete env.PI_SESSION_FILE;
	delete env.PI_PROVIDER;
	delete env.PI_MODEL;
	delete env.PI_REASONING_LEVEL;
	return { command, cwd, env };
}

export function createBashToolDefinition(cwd: string): ToolDefinition<typeof bashSchema, BashToolDetails | undefined> {
	const ops = createLocalBashOperations();
	return {
		name: "bash",
		label: "bash",
		description: `Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). If truncated, full output is saved to a temp file. Optionally provide a timeout in seconds.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: ["You can inspect PI_* environment variables for current model and session details."],
		parameters: bashSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ command, timeout }: { command: string; timeout?: number },
			signal?: AbortSignal,
			onUpdate?,
		) {
			const resolvedCommand = command;
			const spawnContext = resolveSpawnContext(resolvedCommand, cwd);
			const output = new OutputAccumulator({ tempFilePrefix: "pi-bash" });
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;

			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = Date.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						...outputFileDetails(snapshot),
					},
				});
			};

			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};

			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (Date.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};

			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}

			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};

			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				// 文件路径只有在关闭后才最终确定：文件刷新时写入仍可能失败。
				await output.closeTempFile();
				return output.snapshot({ persistIfTruncated: true });
			};

			const formatOutput = (snapshot: OutputSnapshot, emptyText = "(no output)") => {
				const truncation = snapshot.truncation;
				let text = snapshot.content || emptyText;
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, ...outputFileDetails(snapshot) };
					const file = snapshot.fullOutputFile;
					const fullOutput =
						file?.kind === "failed"
							? `Could not save the full output: ${file.error}`
							: `Full output: ${file?.path}`;
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is ${lastLineSize}). ${fullOutput}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. ${fullOutput}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). ${fullOutput}]`;
					}
				}
				return { text, details };
			};

			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;

			try {
				let exitCode: number | null;
				try {
					const result = await ops.exec(spawnContext.command, spawnContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						env: spawnContext.env,
					});
					exitCode = result.exitCode;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(appendStatus(text, "Command aborted"));
					}
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						let status = `Command timed out after ${timeoutSecs} seconds`;
						if (err instanceof ShellTimeoutError && err.shellExit) {
							// 两件事都重要：命令的真实结果，以及超时命中时其后台进程
							// 仍在写输出（#11613）。
							status += `. The shell exited with code ${err.shellExit.exitCode} after ${err.shellExit.afterSeconds} seconds, but background processes it started kept writing output until the timeout.`;
						}
						throw new Error(appendStatus(text, status));
					}
					throw err;
				}

				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot);
				if (exitCode === null) {
					throw new Error(appendStatus(outputText, "Command terminated without an exit code"));
				}
				if (exitCode !== 0) {
					return {
						content: [{ type: "text", text: appendStatus(outputText, `Command exited with code ${exitCode}`) }],
						details,
						isError: true,
					};
				}
				return { content: [{ type: "text", text: outputText }], details };
			} finally {
				clearUpdateTimer();
			}
		},
	};
}

/** 快照的完整输出去向：保存的文件，或未能保存的原因。 */
function outputFileDetails(snapshot: OutputSnapshot): Pick<BashToolDetails, "fullOutputPath" | "fullOutputError"> {
	const file = snapshot.fullOutputFile;
	if (file === undefined) return {};
	return file.kind === "saved" ? { fullOutputPath: file.path } : { fullOutputError: file.error };
}

export function createBashTool(cwd: string): TypeBoxAgentTool<typeof bashSchema> {
	const definition = createBashToolDefinition(cwd);
	const tool = wrapToolDefinition(definition);
	Object.assign(tool, {
		promptSnippet: definition.promptSnippet,
		promptGuidelines: definition.promptGuidelines,
	});
	return tool;
}
