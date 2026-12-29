/**
 * M3/M4 最小 print CLI（对应原仓库 `coding-agent/src/modes/print-mode.ts` + main 的最小子集）。
 *
 * 流程：解析配置（env / 参数）→ 打开或新建会话（JSONL）→ 组装工具与 system prompt → 构造 Agent →
 * 把 resumable 的会话消息作为初始消息 → 发一次 prompt → 输出最终助手文本，或 `--json` 逐行输出 Agent 事件。
 *
 * 用法：
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts "列出当前目录文件"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --continue "继续刚才的话题"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> "继续"
 *   OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --json "读一下 README.md"
 *
 * 环境变量：OPENAI_API_KEY（必填）、OPENAI_BASE_URL、PI_MODEL、PI_MAX_TOKENS、PI_CODING_AGENT_DIR（会话根目录）。
 * 会话持久化：每个 message_end（system/user/assistant/toolResult）都以 entry 追加到 session JSONL；
 * 新会话第一次只写入初始 system 消息时不会落盘，直到第一条 user/assistant 消息出现。
 * M4 仍未实现：交互模式、/tree /fork /clone 斜杠命令、模型/thinking 变更条目、压缩与分支摘要。
 */

import { Agent, type StreamFn } from "@mini-pi/agent";
import type { Model } from "@mini-pi/ai";
import { stream } from "@mini-pi/ai";
import { SessionManager } from "./core/session-manager.ts";
import { buildSystemPrompt, createCodingToolDefinitions, createCodingTools } from "./index.ts";

interface PrintArgs {
	json: boolean;
	cwd: string | undefined;
	model: string;
	baseUrl: string;
	apiKey: string;
	maxTokens: number | undefined;
	continue: boolean;
	resume: string | undefined;
	prompt: string;
}

function parseArgs(argv: string[]): PrintArgs {
	const args: PrintArgs = {
		json: false,
		cwd: undefined,
		model: process.env.PI_MODEL ?? "gpt-4o-mini",
		baseUrl: process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1",
		apiKey: process.env.OPENAI_API_KEY ?? "",
		maxTokens: process.env.PI_MAX_TOKENS ? Number(process.env.PI_MAX_TOKENS) : undefined,
		continue: false,
		resume: undefined,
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
	if (!args.prompt) {
		if (process.stdin.isTTY) {
			console.error(
				"Usage: cli.ts [--json] [--cwd <dir>] [--continue | --resume <session.jsonl>] [--model <id>] [--base-url <url>] <prompt>",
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

	const model: Model<"openai-completions"> = {
		id: args.model,
		name: args.model,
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

	// 2) 从会话恢复上下文：buildSessionContext 只返回当前 leaf 路径上的消息条目。
	const existingMessages = sessionManager.buildSessionContext().messages;

	const streamFn: StreamFn = (_model, context, options) => stream(model, context, options);
	const agent = new Agent({
		initialState: {
			systemPrompt,
			model,
			tools,
			messages: existingMessages,
		},
		streamFn,
		getApiKey: () => args.apiKey,
	});

	// 3) 新会话：Agent 生成的初始 system 消息（包含 prompt 与工具声明）先写入会话，
	//    这样后续 resume 时能通过 transcript 还原出同样的 system prompt / toolsAdded。
	//    （之后由 agent-loop 产生的 system 增量在 message_end 中落盘。）
	const initialSystemMessage = agent.state.messages[0];
	if (existingMessages.length === 0 && initialSystemMessage?.role === "system") {
		sessionManager.appendMessage(initialSystemMessage);
	}

	// 4) 把每个 message_end 追加到会话（与原仓库 AgentSession 的持久化时机一致）。
	let streamedText = "";
	agent.subscribe((event) => {
		if (event.type === "message_end") {
			sessionManager.appendMessage(event.message);
		}
		if (args.json) {
			console.log(JSON.stringify(event));
			return;
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			process.stdout.write(event.assistantMessageEvent.delta);
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			streamedText = event.message.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map((block) => block.text)
				.join("");
			if (event.message.stopReason === "error" || event.message.stopReason === "aborted") {
				console.error(`\n[${event.message.stopReason}] ${event.message.errorMessage ?? ""}`);
			}
		}
	});

	await agent.prompt(args.prompt);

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
