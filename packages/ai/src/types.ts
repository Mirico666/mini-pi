/**
 * M2 模型层类型契约（在 M1 最小子集上按原仓库补齐 agent 需要的字段）。
 *
 * 对应原仓库 `packages/ai/src/types.ts`。命名与结构和原仓库保持一致，方便逐行对照；
 * 只保留 agent loop 会读到 / 写到的类型成员，provider 专属的展示、计费、诊断字段暂不搬。
 */

import type { AssistantMessageEventStream } from "./utils/event-stream.ts";

/** 一次助手响应的终止原因（原仓库含 deferred，预留给异步续取）。 */
export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred";

/** 模型 API 标识。本项目有脚本化假模型 `faux` 与 OpenAI 兼容适配器 `openai-completions`。 */
export type Api = "faux" | "openai-completions" | (string & {});

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

export interface TextContent {
	type: "text";
	text: string;
	textSignature?: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string;
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

/** 一次工具调用。`arguments` 是解析后的参数对象。 */
export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	/**
	 * 参数 JSON 解析失败时由 provider 适配器写入的原因；此时 arguments 为 {}，
	 * validateToolArguments 会直接把这个原因作为校验失败抛出。
	 */
	argumentsError?: string;
}

/** 助手消息体里可能出现的内容块。 */
export type AssistantContentBlock = TextContent | ThinkingContent | ToolCall;

/**
 * 系统消息：同时承载 prompt 与工具声明。
 *
 * 第一条 system 消息是基础 prompt；后续 system 消息可以追加 `content`、按名字补丁式替换/删除
 * `sections`，以及通过 `toolsAdded` / `toolsRemoved` 改变模型可见的工具集合。
 * 按顺序回放所有 system 消息即可还原当前 prompt 与工具集（见 utils/transcript.ts）。
 */
export interface SystemMessage {
	role: "system";
	content: string | TextContent[];
	/** 具名提示段落；后续消息同名覆盖，值为 null 表示删除。 */
	sections?: Record<string, string | null>;
	/** 在此时间点完整声明可用的工具定义。 */
	toolsAdded?: Tool[];
	/** 在此时间点移除的工具（按名字引用）。 */
	toolsRemoved?: ToolReference[];
	timestamp: number;
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number;
}

/** 模型一次完整响应。 */
export interface AssistantMessage {
	role: "assistant";
	content: AssistantContentBlock[];
	api: Api;
	provider: string;
	model: string;
	usage: Usage;
	stopReason: StopReason;
	/** 失败或取消时的人类可读原因。 */
	errorMessage?: string;
	/** 请求开始时的 Unix 毫秒时间戳。 */
	timestamp: number;
	/** 流结束时由 AssistantMessageEventStream 回填的耗时（毫秒）。 */
	durationMs?: number;
}

/** 工具执行结果，作为一条消息回填到对话里。 */
export interface ToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: (TextContent | ImageContent)[];
	/** 给 UI / 调用方程序的结构化结果，不发给模型。 */
	details?: unknown;
	/** 工具执行本身的用量，不参与主 LLM 上下文统计。 */
	usage?: Usage;
	isError: boolean;
	timestamp: number;
	/** execute() 的耗时（单调时钟，毫秒）；未执行（校验失败/被拦截）时不存在。 */
	durationMs?: number;
}

/** 进入模型上下文的统一消息联合。 */
export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

/** Token 用量；cost 字段当前只保留结构，M2 不计算费用（M3 接入真实 provider 后再填）。 */
export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** cacheWrite 中按 1 小时保留写入的部分。 */
	cacheWrite1h?: number;
	/** 推理 token，output 的子集。 */
	reasoning?: number;
	/** 图片输出 token，output 的子集。 */
	imageOutput?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

/** 模型费用单价（每百万 token）。 */
export interface ModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * 模型描述。原仓库还有 headers / inputLimits / thinkingLevelMap / promptCache 等请求期元数据，
 * 只有真实 provider 适配器会读，等 M3 接入真实端点再补。
 */
export interface Model<TApi extends Api = Api> {
	id: string;
	name: string;
	api: TApi;
	provider: string;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image")[];
	cost: ModelCost;
	contextWindow: number;
	maxTokens: number;
}

/** JSON Schema 约束采样的可选配置（toToolDeclaration 会原样复制该字段）。 */
export type ConstrainedSamplingConfig = {
	type: "json_schema";
	strict: "prefer" | "require";
};

/** 模型可调用的工具声明：名字、描述、参数 JSON Schema。 */
export interface Tool<TParameters extends object = object> {
	name: string;
	description: string;
	parameters: TParameters;
	constrainedSampling?: false | ConstrainedSamplingConfig;
}

export interface ToolReference {
	name: string;
}

/**
 * 公开入口接受的原始上下文：`systemPrompt` / `tools` 是前置 system 消息的简写。
 * normalizeContext() 会把它们折叠进消息列表，得到 TranscriptContext。
 */
export interface Context {
	systemPrompt?: string;
	messages: Message[];
	tools?: Tool[];
}

declare const transcriptContextBrand: unique symbol;

/**
 * 规范化后的请求上下文：prompt 与工具声明只存在于 transcript 的 system 消息里，
 * 只能由 normalizeContext() 产出，避免原始 Context 直接流入 provider 代码。
 */
export type TranscriptContext = {
	messages: Message[];
	readonly [transcriptContextBrand]: true;
};

/**
 * 统一事件协议（原仓库一致）。
 *
 * `partial` 是「截至目前」的实时消息对象，不是某一时刻的不可变快照：
 * 文本块在 `text_start` 时为空，只通过 `text_delta` 增长；工具调用参数在 `toolcall_end` 才落定。
 */
export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse" | "deferred">;
			message: AssistantMessage;
	  }
	| { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

/** 流式请求选项（只保留当前 agent loop 与适配器实际透传/消费的字段）。 */
export interface StreamOptions {
	signal?: AbortSignal;
	apiKey?: string;
	maxTokens?: number;
	/** provider 请求级最大重试次数（0/未设置表示不重试）。 */
	maxRetries?: number;
	/** provider 请求级单次等待上限（毫秒），默认 60 秒。 */
	maxRetryDelayMs?: number;
}

/** streamSimple 与 stream 当前共用同一组选项。 */
export type SimpleStreamOptions = StreamOptions;

/**
 * 统一的流式请求函数签名：返回事件流；请求与运行时失败必须编码进流里
 * （最终消息 stopReason 为 "error" 或 "aborted" 并带 errorMessage），不能抛异常。
 */
export type StreamFunction<TApi extends Api = Api, TOptions extends StreamOptions = StreamOptions> = (
	model: Model<TApi>,
	context: TranscriptContext,
	options?: TOptions,
) => AssistantMessageEventStream;
