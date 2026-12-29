/**
 * 脚本化假模型（faux provider）—— 与 M1 相同的最小实现，仅随 M2 类型扩展更新字段。
 *
 * 对应原仓库 `packages/ai/src/providers/faux.ts` 的核心子集：按队列取出预先写好的
 * `AssistantMessage`，把它的内容块拆成小片，按统一事件协议发出去。
 * 用途是让测试完全可控、不烧真实 token。
 *
 * 与原实现的差异（详见 `docs/stage-01-model-layer.md`）：
 * - 只有固定脚本队列，不支持动态工厂函数；
 * - 只有 text 与 toolCall 两种脚本内容块（类型上支持 thinking，但 faux 不产出）；
 * - 分片大小固定为每片 4 字符（1 token ≈ 4 字符），不提供配置；
 * - 没有模型注册表，只构造一个默认模型；`getModel()` 不能按模型 id 查询；
 * - `fauxToolCall` 的调用 id 必传，不自动生成随机 id；
 * - 不做 prompt cache 模拟、不计算费用，usage 只按字符数估算 input / output / totalTokens，
 *   cache 与 cost 字段固定为 0（结构按原仓库 Usage 保留）。
 */

import type {
	Api,
	AssistantContentBlock,
	AssistantMessage,
	Message,
	Model,
	SimpleStreamOptions,
	StreamFunction,
	TextContent,
	ToolCall,
	ToolResultMessage,
	TranscriptContext,
	Usage,
} from "../types.ts";
import { createAssistantMessageEventStream, type AssistantMessageEventStream } from "../utils/event-stream.ts";
import { contentText } from "../utils/text.ts";

const DEFAULT_MODEL: Model<Api> = {
	id: "faux-1",
	name: "Faux Model",
	api: "faux",
	provider: "faux",
	baseUrl: "http://localhost:0",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 0,
	maxTokens: 0,
};
/** 假模型固定按 1 token ≈ 4 字符把文本 / 参数切成增量片。 */
const CHARS_PER_TOKEN = 4;
const DEFAULT_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 假模型脚本里可以出现的内容块。 */
export type FauxContentBlock = TextContent | ToolCall;

/** 构造一段文本块。 */
export function fauxText(text: string): TextContent {
	return { type: "text", text };
}

/** 构造一次工具调用。调用 id 必须由脚本显式给出，便于后续测试断言结果回填。 */
export function fauxToolCall(name: string, arguments_: ToolCall["arguments"], id: string): ToolCall {
	return {
		type: "toolCall",
		id,
		name,
		arguments: arguments_,
	};
}

function normalizeFauxAssistantContent(content: string | FauxContentBlock | FauxContentBlock[]): FauxContentBlock[] {
	if (typeof content === "string") {
		return [fauxText(content)];
	}
	return Array.isArray(content) ? content : [content];
}

/**
 * 构造一条脚本用助手消息。
 * 与模型层约定的 AssistantMessage 形状一致，这样测试断言可以直接搬到以后接入的真实 provider 上。
 */
export function fauxAssistantMessage(
	content: string | FauxContentBlock | FauxContentBlock[],
	options: {
		stopReason?: AssistantMessage["stopReason"];
		errorMessage?: string;
		timestamp?: number;
	} = {},
): AssistantMessage {
	return {
		role: "assistant",
		content: normalizeFauxAssistantContent(content),
		api: DEFAULT_MODEL.api,
		provider: DEFAULT_MODEL.provider,
		model: DEFAULT_MODEL.id,
		usage: DEFAULT_USAGE,
		stopReason: options.stopReason ?? "stop",
		...(options.errorMessage === undefined ? {} : { errorMessage: options.errorMessage }),
		timestamp: options.timestamp ?? Date.now(),
	};
}

// ---------------------------------------------------------------------------
// 文本化与用量估算
// ---------------------------------------------------------------------------

function estimateTokens(text: string): number {
	return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** 把助手消息体压成一段文本，仅用于估算输出 token。 */
function assistantContentToText(content: AssistantContentBlock[]): string {
	return content
		.map((block) => {
			if (block.type === "text") return block.text;
			if (block.type === "thinking") return block.thinking;
			return `${block.name}:${JSON.stringify(block.arguments)}`;
		})
		.join("\n");
}

function toolResultToText(message: ToolResultMessage): string {
	return [message.toolName, contentText(message.content)].join("\n");
}

/** 把任意消息压成一段文本，用于估算请求 prompt 的 token 数。 */
function messageToText(message: Message): string {
	if (message.role === "user") return contentText(message.content);
	if (message.role === "assistant") return assistantContentToText(message.content);
	if (message.role === "system") return contentText(message.content);
	return toolResultToText(message);
}

/** 用字符数 / 4 粗略估算本条响应的 usage，并覆盖 message.usage。 */
function withUsageEstimate(message: AssistantMessage, context: TranscriptContext): AssistantMessage {
	const input = estimateTokens(context.messages.map((m) => `${m.role}:${messageToText(m)}`).join("\n\n"));
	const output = estimateTokens(assistantContentToText(message.content));
	return {
		...message,
		usage: { ...DEFAULT_USAGE, input, output, totalTokens: input + output },
	};
}

/** 把响应对象的 api / provider / model 改成当前请求视角的值，并确保每个脚本响应互相独立。 */
function cloneMessage(message: AssistantMessage, api: string, provider: string, modelId: string): AssistantMessage {
	const cloned = structuredClone(message);
	return {
		...cloned,
		api,
		provider,
		model: modelId,
		timestamp: cloned.timestamp || Date.now(),
		usage: cloned.usage ?? DEFAULT_USAGE,
	};
}

/** 构造一条 error 状态的助手消息（请求失败或脚本队列为空时使用）。 */
function createErrorMessage(error: unknown, api: string, provider: string, modelId: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api,
		provider,
		model: modelId,
		usage: DEFAULT_USAGE,
		stopReason: "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}

/** 基于当前 partial 生成 aborted 消息，保留已经流出的内容。 */
function createAbortedMessage(partial: AssistantMessage): AssistantMessage {
	return {
		...partial,
		stopReason: "aborted",
		errorMessage: "Request was aborted",
		timestamp: Date.now(),
	};
}

/** 按固定 4 字符把文本切成多片，模拟真实模型的增量输出；空文本返回一个空片。 */
function splitIntoChunks(text: string): string[] {
	const chunks: string[] = [];
	for (let index = 0; index < text.length; index += CHARS_PER_TOKEN) {
		chunks.push(text.slice(index, index + CHARS_PER_TOKEN));
	}
	return chunks.length > 0 ? chunks : [""];
}

// ---------------------------------------------------------------------------
// 把一条完整消息拆成流事件
// ---------------------------------------------------------------------------

async function streamWithDeltas(
	stream: AssistantMessageEventStream,
	message: AssistantMessage,
	signal: AbortSignal | undefined,
): Promise<void> {
	// partial 是边流边更新的事件载体；初始 stopReason 为 pending，content 为空。
	const partial: AssistantMessage = { ...message, content: [], stopReason: "pending" };

	const abort = () => {
		const aborted = createAbortedMessage(partial);
		stream.push({ type: "error", reason: "aborted", error: aborted });
		stream.end(aborted);
	};

	// 流开始前就已取消：直接以 aborted error 结束。
	if (signal?.aborted) {
		abort();
		return;
	}

	stream.push({ type: "start", partial: { ...partial } });

	for (let index = 0; index < message.content.length; index++) {
		if (signal?.aborted) {
			abort();
			return;
		}

		const block = message.content[index]!;

		if (block.type === "text") {
			partial.content = [...partial.content, { type: "text", text: "" }];
			stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
			for (const chunk of splitIntoChunks(block.text)) {
				if (signal?.aborted) {
					abort();
					return;
				}
				(partial.content[index] as TextContent).text += chunk;
				stream.push({ type: "text_delta", contentIndex: index, delta: chunk, partial: { ...partial } });
			}
			stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: { ...partial } });
			continue;
		}

		// faux 脚本不产出 thinking；若外部传入 thinking 块，本最小实现直接跳过。
		if (block.type !== "toolCall") continue;

		// toolCall：不做流式参数前缀解析，partial 中的 arguments 在结束前保持 {}。
		partial.content = [...partial.content, { type: "toolCall", id: block.id, name: block.name, arguments: {} }];
		stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
		for (const chunk of splitIntoChunks(JSON.stringify(block.arguments))) {
			if (signal?.aborted) {
				abort();
				return;
			}
			stream.push({ type: "toolcall_delta", contentIndex: index, delta: chunk, partial: { ...partial } });
		}
		// 结束时一次性给出完整参数。
		(partial.content[index] as ToolCall).arguments = block.arguments;
		stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
	}

	// 脚本必须给出明确终止原因，否则视为脚本写错。
	const reason = message.stopReason;
	if (reason === "pending") {
		throw new Error("Faux response ended without a stop reason");
	}
	if (reason === "error" || reason === "aborted") {
		stream.push({ type: "error", reason, error: message });
		stream.end(message);
		return;
	}

	stream.push({ type: "done", reason, message });
	stream.end(message);
}

// ---------------------------------------------------------------------------
// Faux 核心
// ---------------------------------------------------------------------------

export function createFauxCore() {
	const model: Model<Api> = DEFAULT_MODEL;

	/** 待消费的脚本队列，每次 stream() 调用 shift 一条。 */
	let pendingResponses: AssistantMessage[] = [];
	const state = { callCount: 0 };

	const stream: StreamFunction<Api, SimpleStreamOptions> = (requestModel, context, streamOptions) => {
		const outer = createAssistantMessageEventStream();
		const step = pendingResponses.shift();
		state.callCount++;

		// 所有异步工作放到微任务里，保证 stream() 同步返回流对象。
		queueMicrotask(async () => {
			try {
				if (!step) {
					const message = createErrorMessage(
						new Error("No more faux responses queued"),
						DEFAULT_MODEL.api,
						DEFAULT_MODEL.provider,
						requestModel.id,
					);
					outer.push({ type: "error", reason: "error", error: message });
					outer.end(message);
					return;
				}

				const message = withUsageEstimate(
					cloneMessage(step, DEFAULT_MODEL.api, DEFAULT_MODEL.provider, requestModel.id),
					context,
				);
				await streamWithDeltas(outer, message, streamOptions?.signal);
			} catch (error) {
				const message = createErrorMessage(
					error,
					DEFAULT_MODEL.api,
					DEFAULT_MODEL.provider,
					requestModel.id,
				);
				outer.push({ type: "error", reason: "error", error: message });
				outer.end(message);
			}
		});

		return outer;
	};

	const streamSimple: StreamFunction<Api, SimpleStreamOptions> = (streamModel, context, streamOptions) =>
		stream(streamModel, context, streamOptions);

	function getModel(): Model<Api> {
		return model;
	}

	return {
		api: DEFAULT_MODEL.api,
		provider: DEFAULT_MODEL.provider,
		model,
		stream,
		streamSimple,
		getModel,
		state,
		/** 覆盖整个脚本队列。 */
		setResponses(responses: AssistantMessage[]) {
			pendingResponses = [...responses];
		},
	};
}
