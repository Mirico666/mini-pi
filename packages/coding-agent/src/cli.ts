/**
 * M3/M4/M5 最小 print CLI（对应原仓库 `coding-agent/src/modes/print-mode.ts` + main 的最小子集）。
 *
 * 流程：解析配置（env / 参数）→ 打开或新建会话（JSONL）→ 组装工具与 system prompt → 构造 Agent 与
 * AgentSession → 恢复上下文（compaction 感知的投影）→ 发一次 prompt 并跑完自动重试/压缩循环，
 * 输出最终助手文本，或 `--json` 逐行输出会话事件；`--compact [instructions]` 执行手动压缩。
 *
 * 用法：
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts "列出当前目录文件"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --continue "继续刚才的话题"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> "继续"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> --compact "保留 API 细节"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --json "读一下 README.md"
 *
 * 环境变量：OPENAI_API_KEY（必填）、OPENAI_BASE_URL、PI_MODEL、PI_MAX_TOKENS、PI_CODING_AGENT_DIR（会话根目录）。
 * 会话持久化、重试、自动/手动压缩均由 AgentSession 负责；M4/M5 仍未实现：交互模式、
 * /tree /fork /clone 斜杠命令、模型/thinking 变更条目与分支摘要。
 */

import { Agent, type StreamFn } from "@mini-pi/agent";
import type { Model } from "@mini-pi/ai";
import { stream } from "@mini-pi/ai";
import { AgentSession } from "./core/agent-session.ts";
import { convertToLlm } from "./core/messages.ts";
import { SessionManager } from "./core/session-manager.ts";
import { buildSystemPrompt, createCodingToolDefinitions, createCodingTools } from "./index.ts";

interface PrintArgs {
	json: boolean;
	cwd: string | undefined;
	model: string | undefined;
	baseUrl: string;
	apiKey: string;
	maxTokens: number | undefined;
	continue: boolean;
	resume: string | undefined;
	compact: boolean;
	prompt: string;
}

function parseArgs(argv: string[]): PrintArgs {
	const args: PrintArgs = {
		json: false,
		cwd: undefined,
		model: undefined,
		baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
		apiKey: process.env.OPENAI_API_KEY ?? "",
		maxTokens: process.env.PI_MAX_TOKENS ? Number(process.env.PI_MAX_TOKENS) : undefined,
		continue: false,
		resume: undefined,
		compact: false,
		prompt: "",
	};
	const positional: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		switch (arg) {
			case "--json":
				args.json = true;
				break;
			case "--cwd":
				args.cwd = argv[++i] ?? args.cwd;
				break;
			case "--model":
				args.model = argv[++i] ?? args.model;
				break;
			case "--base-url":
				args.baseUrl = argv[++i] ?? args.baseUrl;
				break;
			case "--api-key":
				args.apiKey = argv[++i] ?? args.apiKey;
				break;
			case "--max-tokens":
				args.maxTokens = Number(argv[++i]);
				break;
			case "--continue":
				args.continue = true;
				break;
			case "--resume": {
				const path = argv[++i];
				if (!path) throw new Error("--resume requires a session file path");
				args.resume = path;
				break;
			}
			case "--compact":
				args.compact = true;
				break;
			default:
				positional.push(arg);
		}
	}
	if (args.resume && args.continue) {
		throw new Error("--resume and --continue cannot be used together");
	}
	args.prompt = positional.join(" ");
	return args;
}

async function readStdin(): Promise<string> {
	let text = "";
	for await (const chunk of process.stdin) {
		text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8");
	}
	return text;
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (!args.prompt && !args.compact) {
		if (process.stdin.isTTY) {
			console.error(
				"Usage: cli.ts [--json] [--cwd <dir>] [--continue | --resume <session.jsonl>] [--compact [instructions]] [--model <id>] [--base-url <url>] <prompt>",
			);
			process.exit(1);
		}
		args.prompt = await readStdin();
	}
	if (!args.apiKey) {
		console.error("OPENAI_API_KEY is required (or pass --api-key)");
		process.exit(1);
	}

	// 1) 打开/新建会话：--resume 指定文件；--continue 恢复当前 cwd 最近的会话；否则新建。
	let sessionManager: SessionManager;
	if (args.resume) {
		sessionManager = SessionManager.open(args.resume, undefined, args.cwd);
	} else if (args.continue) {
		sessionManager = SessionManager.continueRecent(args.cwd ?? process.cwd());
	} else {
		sessionManager = SessionManager.create(args.cwd ?? process.cwd());
	}
	// 恢复旧会话时使用 header 中记录的 cwd（除非显式传了 --cwd）。
	const cwd = sessionManager.getCwd();

	// 从会话恢复上下文（compaction 感知的投影）与最近使用的模型。
	const sessionContext = sessionManager.buildSessionContext();
	const modelId = args.model ?? sessionContext.model?.modelId ?? process.env.PI_MODEL ?? "gpt-4o-mini";
	const model: Model<"openai-completions"> = {
		id: modelId,
		name: modelId,
		api: "openai-completions",
		provider: "openai",
		baseUrl: args.baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
	};

	const definitions = createCodingToolDefinitions(cwd);
	const tools = createCodingTools(cwd);
	const toolSnippets: Record<string, string> = {};
	const toolGuidelines: Record<string, string[]> = {};
	for (const definition of definitions) {
		if (definition.promptSnippet) toolSnippets[definition.name] = definition.promptSnippet;
		if (definition.promptGuidelines) toolGuidelines[definition.name] = definition.promptGuidelines;
	}
	const systemPrompt = buildSystemPrompt({
		cwd,
		selectedTools: tools.map((tool) => tool.name),
		toolSnippets,
		toolGuidelines,
		model: { id: model.id, name: model.name, provider: model.provider },
	});

	const streamFn: StreamFn = (requestModel, context, options) =>
		stream(requestModel as Model<"openai-completions">, context, {
			...options,
			...(args.maxTokens === undefined ? {} : { maxTokens: args.maxTokens }),
		});
	const agent = new Agent({
		initialState: {
			systemPrompt,
			model,
			tools,
			messages: sessionContext.messages,
		},
		streamFn,
		convertToLlm,
		getApiKey: () => args.apiKey,
	});
	const session = new AgentSession({ agent, sessionManager });

	// 2) 输出：--json 逐行输出会话事件；否则流式打印助手文本与压缩/重试提示。
	let streamedText = "";
	session.subscribe((event) => {
		if (args.json) {
			console.log(JSON.stringify(event));
			return;
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			process.stdout.write(event.assistantMessageEvent.delta);
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			streamedText = event.message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("");
			if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
				console.error(`\n[${event.message.stopReason}] ${event.message.errorMessage ?? ""}`);
			}
			return;
		}
		if (event.type === "compaction_end") {
			if (event.errorMessage) {
				console.error(`\n[compaction:${event.reason}] ${event.errorMessage}`);
			} else if (event.result) {
				console.error(`\n[compaction:${event.reason}] compacted (${event.result.tokensBefore} tokens before)`);
			}
			return;
		}
		if (event.type === "auto_retry_start") {
			console.error(
				`\n[retry ${event.attempt}/${event.maxAttempts}] waiting ${event.delayMs}ms: ${event.errorMessage}`,
			);
		}
	});

	if (args.compact) {
		const result = await session.compact(args.prompt || undefined);
		if (!args.json) process.stdout.write(`\n${result.summary}\n`);
		return;
	}

	await session.prompt(args.prompt);

	if (!args.json) {
		if (streamedText.length > 0) process.stdout.write("\n");
	}
	if (agent.state.errorMessage) {
		console.error(agent.state.errorMessage);
		process.exit(1);
	}
}

main().catch((error) => {
	console.error(error instanceof Error ? error.stack ?? error.message : String(error));
	process.exit(1);
});
