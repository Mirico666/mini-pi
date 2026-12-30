/**
 * OpenAI Chat Completions 兼容适配器（M3 最小实现）。
 *
 * 对应原仓库 `packages/ai/src/api/openai-completions.ts` 的主线子集：
 * 请求体构造、消息/工具转换、SSE 流解析、事件协议映射、finish_reason 与 usage 映射。
 *
 * 保留下来的原仓库行为：
 * - 流错误一律编码进 AssistantMessageEventStream（stopReason=error/aborted），不向调用方抛异常；
 * - 文本与工具调用按到达顺序进入 output.content：文本增量用 text_delta，工具参数分片只累积
 *   文本并推送 toolcall_delta，在 toolcall_end 时用 parseToolCallArguments（json-parse.ts）
 *   一次解析出 arguments / argumentsError；
 * - finish_reason 映射（stop/end→stop、length→length、tool_calls/function_call→toolUse、
 *   content_filter/未知→error）；
 * - usage 映射（保留原 parseChunkUsage：prompt_tokens 拆分 cache 字段）；
 * - 用 SseDecoder（utils/sse.ts）按字节流解码 SSE，正确处理 CRLF/CR/LF 与跨 chunk 行。
 *
 * 推迟到后续阶段 / 与原文的差异（完整记录在 docs/stage-03-coding-agent.md）：
 * - 不依赖 `openai` SDK，直接用全局 fetch 发请求；没有 SDK 重试、代理与 header 体系；
 * - 去掉流式参数部分解析（ToolCallArgumentsStream / streaming-json.ts / partial-json），
 *   toolcall_delta 的 partial 参数对象在工具调用结束前保持空对象；
 * - 去掉 options 的 headers / toolChoice / temperature 与 onPayload / onResponse /
 *   onProviderStreamEvent 扩展回调；
 * - 不包含 reasoning/thinking、prompt cache、OpenRouter 计费、grammar/custom tools、
 *   compat 自动探测、transformMessages 跨模型兼容、图片与 developer role；
 * - 消息转换采用 collapseSystemMessages：所有 system 消息折叠成一条前置 system prompt。
 */

import type {
	AssistantMessage,
	Message,
	Model,
	StopReason,
	StreamFunction,
	StreamOptions,
	TextContent,
	Tool,
	ToolCall,
	TranscriptContext,
	Usage,
} from "../types.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { parseToolCallArguments } from "../utils/json-parse.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";
import { SseDecoder, type ServerSentEvent } from "../utils/sse.ts";
import { sanitizeSurrogates } from "../utils/sanitize-unicode.ts";
import { contentText, getSystemMessageText } from "../utils/text.ts";
import { collapseSystemMessages, getCurrentTools } from "../utils/transcript.ts";

export type OpenAICompletionsOptions = StreamOptions;

/** OpenAI Chat Completions 消息（只列出本项目会用到的形状）。 */
type ChatMessage =
	| { role: "system" | "developer"; content: string }
	| { role: "user"; content: string | Array<Record<string, unknown>> }
	| {
			role: "assistant";
			content: string | null;
			tool_calls?: Array<{
				id: string;
				type: "function";
				function: { name: string; arguments: string };
			}>;
	  }
	| { role: "tool"; tool_call_id: string; content: string };

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * fetch 层统一抛出的请求错误：带上 status / headers，供 retryProviderRequest 判断是否可重试。
 * 网络失败没有 status（undefined），会被视为可重试的传输错误。
 */
class ProviderRequestError extends Error {
	status: number | undefined;
	headers: Headers | undefined;

	constructor(message: string, status?: number, headers?: Headers) {
		super(message);
		this.name = "ProviderRequestError";
		this.status = status;
		this.headers = headers;
	}
}

/** 把内部工具声明转换成 Chat Completions 的 `tools[].function` 形状。 */
function convertTools(tools: Tool[]): Array<Record<string, unknown>> {
	return tools.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters as Record<string, unknown>,
		},
	}));
}

/**
 * 把内部 transcript 消息转换成 Chat Completions 消息。
 *
 * 与原仓库 convertMessages 的对应关系：
 * - system：折叠后只保留一条前置 system prompt（reasoning 模型用 developer role）；
 * - user：字符串直接发送，内容块数组里的图片转 data URL；
 * - assistant：文本拼接为 content，toolCall 转 tool_calls（arguments 用 JSON.stringify）；
 * - toolResult：转 role=tool，带 tool_call_id。
 */
function convertMessages(context: TranscriptContext): ChatMessage[] {
	const normalized = collapseSystemMessages(context);
	const messages = normalized.messages;
	const systemPrompt = messages
		.filter((message): message is Extract<Message, { role: "system" }> => message.role === "system")
		.map(getSystemMessageText)
		.filter((text) => text.length > 0)
		.join("\n\n");
	const params: ChatMessage[] = [];

	if (systemPrompt.length > 0) {
		params.push({ role: "system", content: sanitizeSurrogates(systemPrompt) });
	}

	for (const msg of messages) {
		if (msg.role === "system") continue;

		if (msg.role === "user") {
			if (typeof msg.content === "string") {
				params.push({ role: "user", content: sanitizeSurrogates(msg.content) });
			} else {
				const text = msg.content
					.filter((item) => item.type === "text" && item.text.length > 0)
					.map((item) => sanitizeSurrogates((item as TextContent).text))
					.join("\n");
				if (text.length > 0) params.push({ role: "user", content: text });
			}
			continue;
		}

		if (msg.role === "assistant") {
			const assistantText = msg.content
				.filter((block): block is TextContent => block.type === "text")
				.filter((block) => block.text.trim().length > 0)
				.map((block) => sanitizeSurrogates(block.text))
				.join("");
			const toolCalls = msg.content.filter((block): block is ToolCall => block.type === "toolCall");
			const assistantMsg: ChatMessage = {
				role: "assistant",
				content: assistantText.length > 0 ? assistantText : null,
			};
			if (toolCalls.length > 0) {
				assistantMsg.tool_calls = toolCalls.map((tc) => ({
					id: tc.id,
					type: "function",
					function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
				}));
			}
			const hasContent = assistantMsg.content !== null && assistantMsg.content.length > 0;
			if (!hasContent && !assistantMsg.tool_calls) continue;
			params.push(assistantMsg);
			continue;
		}

		if (msg.role === "toolResult") {
			params.push({
				role: "tool",
				tool_call_id: msg.toolCallId,
				content: sanitizeSurrogates(contentText(msg.content)),
			});
		}
	}

	return params;
}

function buildParams(model: Model<any>, context: TranscriptContext, options?: OpenAICompletionsOptions) {
	const messages = convertMessages(context);
	const tools = getCurrentTools(context.messages);
	const params: Record<string, unknown> = {
		model: model.id,
		messages,
		stream: true,
		stream_options: { include_usage: true },
	};
	const maxTokens = options?.maxTokens ?? model.maxTokens;
	if (maxTokens && maxTokens > 0) {
		// 原仓库按 compat.maxTokensField 选择 max_tokens / max_completion_tokens；
		// M3 统一用兼容面更广的 max_tokens（OpenAI 兼容端点普遍接受）。
		params.max_tokens = maxTokens;
	}
	if (tools.length > 0) {
		params.tools = convertTools(tools);
	}
	return params;
}

function mapStopReason(reason: string | null | undefined): { stopReason: StopReason; errorMessage?: string } {
	if (reason === null || reason === undefined) return { stopReason: "stop" };
	switch (reason) {
		case "stop":
		case "end":
			return { stopReason: "stop" };
		case "length":
			return { stopReason: "length" };
		case "function_call":
		case "tool_calls":
			return { stopReason: "toolUse" };
		case "content_filter":
			return { stopReason: "error", errorMessage: "Provider finish_reason: content_filter" };
		case "network_error":
			return { stopReason: "error", errorMessage: "Provider finish_reason: network_error" };
		default:
			return { stopReason: "error", errorMessage: `Provider finish_reason: ${reason}` };
	}
}

/** 与原文 parseChunkUsage 保持一致：把 cached / cache_write 从 prompt_tokens 中拆出来。 */
function parseChunkUsage(rawUsage: {
	prompt_tokens?: number;
	completion_tokens?: number;
	cached_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
	reasoning_tokens?: number;
}): Usage {
	const promptTokens = rawUsage.prompt_tokens || 0;
	const cacheReadTokens =
		rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens ?? rawUsage.cached_tokens ?? 0;
	const cacheWriteTokens = rawUsage.prompt_tokens_details?.cache_write_tokens || 0;
	const input = Math.max(0, promptTokens - cacheReadTokens - cacheWriteTokens);
	const outputTokens = rawUsage.completion_tokens || 0;
	const reasoning = rawUsage.completion_tokens_details?.reasoning_tokens || rawUsage.reasoning_tokens || 0;
	return {
		input,
		output: outputTokens,
		cacheRead: cacheReadTokens,
		cacheWrite: cacheWriteTokens,
		...(reasoning > 0 ? { reasoning } : {}),
		totalTokens: input + outputTokens + cacheReadTokens + cacheWriteTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** 发送请求并把 HTTP 响应体包装成 SSE 事件流；调用方负责错误编码。 */
async function* readSseEvents(response: Response, signal?: AbortSignal): AsyncGenerator<ServerSentEvent> {
	const body = response.body;
	if (!body) throw new Error("Response has no body");
	const reader = body.getReader();
	const decoder = new SseDecoder();
	try {
		while (true) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const { done, value } = await reader.read();
			if (done) break;
			if (value) {
				for (const event of decoder.push(value)) yield event;
			}
		}
		for (const event of decoder.end()) yield event;
	} finally {
		reader.releaseLock();
	}
}

export const stream: StreamFunction<"openai-completions", OpenAICompletionsOptions> = (
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options?: OpenAICompletionsOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: structuredClone(EMPTY_USAGE),
			stopReason: "pending",
			timestamp: Date.now(),
		};

		try {
			const apiKey = options?.apiKey;
			if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
			const params = buildParams(model, context, options);

			const baseUrl = model.baseUrl.replace(/\/+$/, "");
			const headers: Record<string, string> = {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			};
			// 网络失败与 429/5xx 交给 retryProviderRequest 按状态码与 Retry-After 退避重试；
			// 401/403/400 等确定性错误不重试。
			const response = await retryProviderRequest(
				async () => {
					let res: Response;
					try {
						res = await fetch(`${baseUrl}/chat/completions`, {
							method: "POST",
							headers,
							body: JSON.stringify(params),
							signal: options?.signal,
						});
					} catch (error) {
						if (error instanceof Error && error.name === "AbortError") throw error;
						throw new ProviderRequestError(error instanceof Error ? error.message : String(error));
					}
					if (!res.ok) {
						const bodyText = await res.text().catch(() => "");
						throw new ProviderRequestError(
							`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 4000)}` : ""}`,
							res.status,
							res.headers,
						);
					}
					return res;
				},
				{
					maxRetries: options?.maxRetries,
					maxRetryDelayMs: options?.maxRetryDelayMs,
					signal: options?.signal,
				},
			);

			stream.push({ type: "start", partial: output });

			let textBlock: TextContent | null = null;
			const toolCallArgsText = new Map<ToolCall, string>();
			const toolCallByIndex = new Map<number, ToolCall>();
			const blocks = output.content;
			const getContentIndex = (block: (typeof blocks)[number]) => blocks.indexOf(block);
			let hasFinishReason = false;

			const ensureTextBlock = (): TextContent => {
				if (!textBlock) {
					textBlock = { type: "text", text: "" };
					blocks.push(textBlock);
					stream.push({ type: "text_start", contentIndex: getContentIndex(textBlock), partial: output });
				}
				return textBlock;
			};

			const ensureToolCallBlock = (delta: {
				index?: number;
				id?: string;
				function?: { name?: string; arguments?: string };
			}): ToolCall => {
				const index = typeof delta.index === "number" ? delta.index : undefined;
				let block = index !== undefined ? toolCallByIndex.get(index) : undefined;
				if (!block) {
					block = { type: "toolCall", id: delta.id ?? "", name: delta.function?.name ?? "", arguments: {} };
					toolCallArgsText.set(block, "");
					if (index !== undefined) toolCallByIndex.set(index, block);
					blocks.push(block);
					stream.push({ type: "toolcall_start", contentIndex: getContentIndex(block), partial: output });
				}
				if (!block.id && delta.id) block.id = delta.id;
				if (!block.name && delta.function?.name) block.name = delta.function.name;
				return block;
			};

			const finishBlock = (block: (typeof blocks)[number]): void => {
				const contentIndex = getContentIndex(block);
				if (contentIndex === -1) return;
				if (block.type === "text") {
					stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
				} else if (block.type === "toolCall") {
					const argsText = toolCallArgsText.get(block);
					toolCallArgsText.delete(block);
					const parsed = parseToolCallArguments(argsText);
					block.arguments = parsed.arguments;
					if (parsed.argumentsError !== undefined) block.argumentsError = parsed.argumentsError;
					stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
				}
			};

			for await (const sse of readSseEvents(response, options?.signal)) {
				const data = sse.data;
				if (!data || data === "[DONE]") continue;
				let chunk: any;
				try {
					chunk = JSON.parse(data);
				} catch {
					continue;
				}
				if (chunk.usage) {
					output.usage = parseChunkUsage(chunk.usage);
				}
				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) continue;

				if (choice.finish_reason) {
					const mapped = mapStopReason(choice.finish_reason);
					output.stopReason = mapped.stopReason;
					if (mapped.errorMessage) output.errorMessage = mapped.errorMessage;
					hasFinishReason = true;
				}

				const delta = choice.delta;
				if (!delta) continue;

				if (typeof delta.content === "string" && delta.content.length > 0) {
					const block = ensureTextBlock();
					block.text += delta.content;
					stream.push({
						type: "text_delta",
						contentIndex: getContentIndex(block),
						delta: delta.content,
						partial: output,
					});
				}

				if (Array.isArray(delta.tool_calls)) {
					for (const toolCallDelta of delta.tool_calls) {
						const block = ensureToolCallBlock(toolCallDelta);
						let argumentDelta = "";
						if (typeof toolCallDelta.function?.arguments === "string") {
							argumentDelta = toolCallDelta.function.arguments;
							toolCallArgsText.set(block, (toolCallArgsText.get(block) ?? "") + argumentDelta);
						}
						stream.push({
							type: "toolcall_delta",
							contentIndex: getContentIndex(block),
							delta: argumentDelta,
							partial: output,
						});
					}
				}
			}

			for (const block of [...blocks]) finishBlock(block);

			if (options?.signal?.aborted) throw new Error("Request was aborted");
			if (!hasFinishReason) {
				output.stopReason = blocks.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
			}
			if (output.stopReason === "error") {
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			}
			stream.push({
				type: "done",
				reason: output.stopReason as Extract<StopReason, "stop" | "length" | "toolUse" | "deferred">,
				message: output,
			});
			stream.end();
		} catch (error) {
			output.stopReason = options?.signal?.aborted ? "aborted" : "error";
			output.errorMessage = error instanceof Error ? error.message : String(error);
			stream.push({ type: "error", reason: output.stopReason as "aborted" | "error", error: output });
			stream.end();
		}
	})();

	return stream;
};
