/**
 * M3 最小 read 工具（对应原仓库 `coding-agent/src/core/tools/read.ts`）。
 *
 * 与原文保持一致的文本读取主链路：
 * - 路径解析（resolveReadPathAsync）与可读性检查；
 * - 从 1 开始计数的 offset / limit；
 * - 流式按行读取（只缓存将展示的行），或整文件读入后切片；
 * - truncateHead 双上限（2000 行 / 50KB）与续读提示；
 * - abort 检查。
 *
 * 与原文的差异（M3 图像与 UI 不在主线）：
 * - 去掉图片读取/缩放分支（processImage、mime 检测、autoResizeImages/resizeOptions）；
 * - 去掉 UI 渲染器 spread（readRenderers）；
 * - 去掉 structuredContent / ReadToolOutput 与 ExtensionContext 的 cwd 覆盖，固定使用创建工具时的 cwd。
 */

import type { TextContent } from "@mini-pi/ai";
import { constants } from "fs";
import { access as fsAccess, open as fsOpen, readFile as fsReadFile } from "fs/promises";
import { type Static, Type } from "typebox";
import { TextDecoder } from "util";
import type { ToolDefinition } from "../extensions/types.ts";
import { resolveReadPathAsync } from "./path-utils.ts";
import { type TypeBoxAgentTool, wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, type TruncationResult, truncateHead } from "./truncate.ts";

const readSchema = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

export const readToolSystemPromptContribution = {
	snippet: "Read file contents",
	guidelines: ["Use read to examine files instead of cat or sed."],
} as const;

export type ReadToolInput = Static<typeof readSchema>;

export interface ReadToolDetails {
	truncation?: TruncationResult;
}

/**
 * 按 fs.readFile 的方式流式读取本地文件：普通文件只读到打开时的大小，因此读取期间追加的
 * 文本不会被计入，但持续增长的文件仍会正常结束；报告大小为 0 的文件（如 /proc 文件）以及
 * 其他文件类型则读到 EOF。中止由 read 工具负责，它会在信号中止时停止消费流；退出循环
 * 即关闭流。
 */
async function* readLocalFileChunks(path: string): AsyncIterable<Uint8Array> {
	const handle = await fsOpen(path, "r");
	try {
		const stats = await handle.stat();
		const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
		// 不给流传入 signal：如果流在迭代器挂接前就中止，流会发出无人监听的 'error' 事件，
		// 导致进程崩溃（#11956）。
		yield* handle.createReadStream({ end, autoClose: false });
	} finally {
		await handle.close();
	}
}

/** 一次 read 展示的行以及文件总行数；行数统计与 `text.split("\n")` 一致。 */
interface SelectedLines {
	totalFileLines: number;
	truncation: TruncationResult;
	/** 首条选中行的字节数，用于首行单独超过字节上限时的提示。 */
	firstLineBytes: number;
}

/**
 * 判断一个范围能否流式读取。其他取值（小数、负的 limit）仍走整文件路径，由数组切片决定
 * 选中哪些行，例如 limit -1 表示除最后一行外的所有行。
 */
function isStreamableRange(offset: number | undefined, limit: number | undefined): boolean {
	return (
		(offset === undefined || Number.isInteger(offset)) &&
		(limit === undefined || (Number.isInteger(limit) && limit >= 0))
	);
}

/** 从内存中的整个文件选择行：用于不支持 createReadStream 的操作以及非常规范围。 */
function selectLinesFromBuffer(buffer: Buffer, startLine: number, limit: number | undefined): SelectedLines {
	const allLines = buffer.toString("utf-8").split("\n");
	const endLine = limit === undefined ? undefined : Math.min(startLine + limit, allLines.length);
	const truncation = truncateHead(allLines.slice(startLine, endLine).join("\n"));
	const firstLineBytes = truncation.firstLineExceedsLimit
		? Buffer.byteLength(allLines[startLine] ?? "", "utf-8")
		: 0;
	return { totalFileLines: allLines.length, truncation, firstLineBytes };
}

/**
 * 从分块读取的文件中选择行。只保存 truncateHead 能展示的行，其余行只计数，
 * 因此内存不会随文件增大。信号中止时停止读取。
 */
async function selectLinesFromStream(
	chunks: AsyncIterable<Uint8Array>,
	startLine: number,
	limit: number | undefined,
	signal: AbortSignal | undefined,
): Promise<SelectedLines> {
	const endLine = limit === undefined ? Number.POSITIVE_INFINITY : startLine + limit;
	// 对 UTF-8 宽松解码并保留字节顺序标记，与 Buffer.toString("utf-8") 行为一致。
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	const storedLines: string[] = [];
	let storedBytes = 0;
	let storedPastCaps = false;
	let line = 0;
	let selectedLines = 0;
	let selectedBytes = 0;
	let firstLineBytes = 0;
	let lastLineEmpty = true;
	// 正在读取的选中行：保存时的文本片段，以及该行大小。
	let pieces: string[] | undefined = [];
	let lineBytes = 0;
	let lineHasText = false;

	const appendToLine = (text: string, start: number, end: number) => {
		lineHasText = true;
		if (!pieces) return;
		const piece = text.slice(start, end);
		// 超过字节上限的行绝不展示，首行超过上限时只测量大小：绝不把 1 GB 的单行全部存下。
		if (lineBytes <= DEFAULT_MAX_BYTES) pieces.push(piece);
		lineBytes += Buffer.byteLength(piece, "utf-8");
	};
	const finishLine = () => {
		if (pieces) {
			if (selectedLines === 0) firstLineBytes = lineBytes;
			// 超过上限后继续多存一行：truncateHead 会忽略末尾空行，因此上限之后的那一行
			// 必须在场，才能让它按完整文本的方式判断截断。
			if (storedLines.length > DEFAULT_MAX_LINES || storedBytes > DEFAULT_MAX_BYTES) storedPastCaps = true;
			const text = pieces.join("");
			storedBytes += Buffer.byteLength(text, "utf-8") + (storedLines.length > 0 ? 1 : 0);
			storedLines.push(text);
		}
		selectedLines++;
		lastLineEmpty = !lineHasText;
		pieces = storedPastCaps ? undefined : [];
		lineBytes = 0;
		lineHasText = false;
	};
	const select = (text: string) => {
		let position = 0;
		// 本段文本中选中内容的起点，按整段计量：即拼接后各行的大小。
		let selectionStart = -1;
		while (true) {
			const selected = line >= startLine && line < endLine;
			if (selected && selectionStart === -1) selectionStart = position;
			const newline = text.indexOf("\n", position);
			const end = newline === -1 ? text.length : newline;
			if (selected && end > position) appendToLine(text, position, end);
			if (newline === -1) break;
			if (selected) {
				finishLine();
				if (line + 1 === endLine) {
					selectedBytes += Buffer.byteLength(text.slice(selectionStart, newline), "utf-8");
					selectionStart = -1;
				}
			}
			line++;
			position = newline + 1;
		}
		if (selectionStart !== -1) selectedBytes += Buffer.byteLength(text.slice(selectionStart), "utf-8");
	};

	for await (const chunk of chunks) {
		// 退出循环会关闭流。
		if (signal?.aborted) throw new Error("Operation aborted");
		select(decoder.decode(chunk, { stream: true }));
	}
	select(decoder.decode());
	if (line >= startLine && line < endLine) finishLine();
	const truncation: TruncationResult = {
		...truncateHead(storedLines.join("\n")),
		// truncateHead 对拼接后选中行的计数，其中会去掉末尾空行。
		totalLines: selectedBytes === 0 ? 0 : selectedLines - (lastLineEmpty ? 1 : 0),
		totalBytes: selectedBytes,
	};
	return { totalFileLines: line + 1, truncation, firstLineBytes };
}

export function createReadToolDefinition(
	cwd: string,
): ToolDefinition<typeof readSchema, ReadToolDetails | undefined> {
	return {
		name: "read",
		label: "read",
		description: `Read the contents of a text file. Output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. When you need the full file, continue with offset until complete.`,
		promptSnippet: readToolSystemPromptContribution.snippet,
		promptGuidelines: [...readToolSystemPromptContribution.guidelines],
		parameters: readSchema,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		async execute(
			_toolCallId,
			{ path, offset, limit }: { path: string; offset?: number; limit?: number },
			signal?: AbortSignal,
			_onUpdate?,
		) {
			return new Promise<{ content: TextContent[]; details: ReadToolDetails | undefined }>(
				(resolve, reject) => {
					if (signal?.aborted) {
						reject(new Error("Operation aborted"));
						return;
					}
					let aborted = false;
					const onAbort = () => {
						aborted = true;
						reject(new Error("Operation aborted"));
					};
					signal?.addEventListener("abort", onAbort, { once: true });

					(async () => {
						try {
							const absolutePath = await resolveReadPathAsync(path, cwd);
							if (aborted) return;
							// 检查文件是否存在且可读。
							await fsAccess(absolutePath, constants.R_OK);
							if (aborted) return;
							let content: TextContent[];
							let details: ReadToolDetails | undefined;
							// M3 仅支持文本读取：图片分支（processImage / mime 检测）留待后续阶段。
							{
								// 读取文本内容。把从 1 开始的 offset 转换为从 0 开始的行号。
								const startLine = offset ? Math.max(0, offset - 1) : 0;
								const startLineDisplay = startLine + 1;
								const { totalFileLines, truncation, firstLineBytes } =
									isStreamableRange(offset, limit)
										? await selectLinesFromStream(
												readLocalFileChunks(absolutePath),
												startLine,
												limit,
												signal,
											)
										: selectLinesFromBuffer(await fsReadFile(absolutePath), startLine, limit);
								if (aborted) return;
								// 检查 offset 是否越界。
								if (startLine >= totalFileLines) {
									throw new Error(`Offset ${offset} is beyond end of file (${totalFileLines} lines total)`);
								}
								// 先按用户指定的 limit 截取，再应用截断。
								const userLimitedLines =
									limit === undefined ? undefined : Math.min(startLine + limit, totalFileLines) - startLine;
								let outputText: string;
								if (truncation.firstLineExceedsLimit) {
									// 首行本身就超过字节上限，提示模型改用 bash 方案。
									const firstLineSize = formatSize(firstLineBytes);
									outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${path} | head -c ${DEFAULT_MAX_BYTES}]`;
									details = { truncation };
								} else if (truncation.truncated) {
									// 发生了截断，生成可操作的续读提示。
									const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
									const nextOffset = endLineDisplay + 1;
									outputText = truncation.content;
									if (truncation.truncatedBy === "lines") {
										outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines}. Use offset=${nextOffset} to continue.]`;
									} else {
										outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalFileLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
									}
									details = { truncation };
								} else if (userLimitedLines !== undefined && startLine + userLimitedLines < totalFileLines) {
									// 用户指定的 limit 提前结束，但文件还有更多内容。
									const remaining = totalFileLines - (startLine + userLimitedLines);
									const nextOffset = startLine + userLimitedLines + 1;
									outputText = `${truncation.content}\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
								} else {
									// 未截断，也没有因用户 limit 剩下的内容。
									outputText = truncation.content;
								}
								content = [{ type: "text", text: outputText }];
							}

							if (aborted) return;
							signal?.removeEventListener("abort", onAbort);
							resolve({ content, details });
						} catch (error: any) {
							signal?.removeEventListener("abort", onAbort);
							if (!aborted) reject(error);
						}
					})();
				},
			);
		},
	};
}

export function createReadTool(cwd: string): TypeBoxAgentTool<typeof readSchema> {
	return wrapToolDefinition(createReadToolDefinition(cwd));
}
