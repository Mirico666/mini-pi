/**
 * M2 最小 Agent 类型契约（对应原仓库 `packages/agent/src/types.ts` 的当前子集）。
 *
 * 只保留当前阶段（2.1–2.8）跑通用到的类型：
 * - AgentTool / AgentToolResult / 工具更新回调；
 * - AgentContext / AgentMessage / AgentState；
 * - AgentEvent 生命周期事件；
 * - AgentLoopConfig（模型、消息转换、工具执行模式、before/afterToolCall 钩子）。
 *
 * 推迟到后续阶段（原仓库 types.ts 中有，但当前功能用不到）：
 * - steering / followUp / QueueMode / prepareRequest / prepareNextTurn / finishTurn / terminate 等
 *   多轮调度扩展（M6 队列与生命周期阶段再逐项加回）；
 * - prepareArguments、outputSchema/structuredContent、replay 等当前工具不使用的工具扩展字段；
 * - thinkingLevel / reasoning 透传（当前 provider 与工具都不消费）。
 */

import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	ImageContent,
	JsonValue,
	Message,
	Model,
	SimpleStreamOptions,
	TextContent,
	Tool,
	ToolResultMessage,
	TranscriptContext,
} from "@mini-pi/ai";
import type { Static } from "@earendil-works/pi-schema";

/**
 * Agent 循环使用的流函数。`Models.streamSimple` 符合这个形状。
 *
 * 循环传入的是规范化后的 transcript：system prompt 和工具声明由 transcript 的
 * system 消息携带，绝不通过 `context.systemPrompt` 或 `context.tools` 传入。
 *
 * 约定：
 * - 遇到请求 / 模型 / 运行时失败时，不得抛出异常或返回被拒绝的 Promise。
 * - 必须返回 AssistantMessageEventStream。
 * - 失败必须通过返回流中的协议事件以及一条 stopReason 为 "error" 或 "aborted"、
 *   含 errorMessage 的最终 AssistantMessage 来表达。
 */
export type StreamFn = (
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/**
 * 单条 assistant 消息中的多个工具调用如何执行的配置。
 *
 * - "sequential"：每个工具调用完成准备、执行和收尾后，才开始下一个。
 * - "parallel"：工具调用按顺序准备，随后允许并行执行的工具并发运行。
 *   每个工具收尾后按完成顺序发出 `tool_execution_end`，
 *   而工具结果消息稍后按 assistant 原始顺序发出。
 */
export type ToolExecutionMode = "sequential" | "parallel";

/** assistant 消息发出的单个工具调用内容块。 */
export type AgentToolCall = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

/**
 * `beforeToolCall` 的返回值。
 *
 * 返回 `{ block: true }` 会阻止工具执行，循环改为发出一个错误工具结果。
 * `reason` 会成为该错误结果中显示的文本；省略时使用默认的阻止提示。
 */
export interface BeforeToolCallResult {
	block?: boolean;
	reason?: string;
}

/** `afterToolCall` 返回的部分覆盖：只合并 content / details / isError。 */
export interface AfterToolCallResult {
	content?: (TextContent | ImageContent)[];
	details?: unknown;
	isError?: boolean;
}

/** 传给 `beforeToolCall` 的上下文。 */
export interface BeforeToolCallContext {
	/** 发起该工具调用的 assistant 消息。 */
	assistantMessage: AssistantMessage;
	/** 来自 `assistantMessage.content` 的原始工具调用块。 */
	toolCall: AgentToolCall;
	/** 按目标工具 schema 校验后的参数。 */
	args: unknown;
	/** 准备该工具调用时的当前 agent 上下文。 */
	context: AgentContext;
}

/** 传给 `afterToolCall` 的上下文。 */
export interface AfterToolCallContext {
	/** 发起该工具调用的 assistant 消息。 */
	assistantMessage: AssistantMessage;
	/** 来自 `assistantMessage.content` 的原始工具调用块。 */
	toolCall: AgentToolCall;
	/** 按目标工具 schema 校验后的参数。 */
	args: unknown;
	/** 应用 `afterToolCall` 覆盖之前的已执行工具结果。 */
	result: AgentToolResult<any>;
	/** 该工具结果当前是否按错误处理。 */
	isError: boolean;
	/** 收尾该工具调用时的当前 agent 上下文。 */
	context: AgentContext;
}

export interface AgentLoopConfig extends SimpleStreamOptions {
	model: Model<any>;

	/**
	 * 每次调用 LLM 前把 AgentMessage[] 转换成 LLM 可用的 Message[]。
	 *
	 * 约定：不得抛出异常或返回被拒绝的 Promise，改为返回安全的兜底值。
	 */
	convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]>;

	/**
	 * 可选：在 `convertToLlm` 之前对上下文做的转换。
	 * 约定：不得抛出异常或返回被拒绝的 Promise，返回原始消息或其他安全的兜底值。
	 */
	transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;

	/**
	 * 为每次 LLM 调用动态解析 API key。
	 * 约定：不得抛出异常或返回被拒绝的 Promise；没有可用 key 时返回 undefined。
	 */
	getApiKey?: (provider: string) => Promise<string | undefined> | string | undefined;

	/**
	 * 工具执行模式。
	 * 默认："parallel"
	 */
	toolExecution?: ToolExecutionMode;

	/**
	 * 参数校验完成后、工具执行前调用。
	 * 返回 `{ block: true }` 可阻止执行，循环改为发出错误工具结果。
	 */
	beforeToolCall?: (context: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;

	/**
	 * 工具执行结束后、发出 `tool_execution_end` 和工具结果消息事件前调用。
	 * 返回的字段会替换结果中的对应字段，省略的字段保留原值。
	 */
	afterToolCall?: (context: AfterToolCallContext, signal?: AbortSignal) => Promise<AfterToolCallResult | undefined>;
}

/**
 * 可扩展的自定义应用消息接口。
 * 应用可通过声明合并扩展它。
 */
export interface CustomAgentMessages {
	// 默认为空 —— 应用通过声明合并扩展
}

/**
 * AgentMessage：LLM 消息与自定义消息的联合类型。
 * 该抽象让应用可以添加自定义消息类型，同时保持与基础 LLM 消息的类型安全和兼容性。
 */
export type AgentMessage = Message | CustomAgentMessages[keyof CustomAgentMessages];

/**
 * 对外的 agent 状态。
 *
 * `tools` 和 `messages` 使用读写器属性，方便实现在保存前复制传入的数组。
 */
export interface AgentState {
	/**
	 * 当前 system prompt，由 transcript 中的 system 消息回放得到。
	 * 在 `initialState` 中，它用于生成开头的 system 消息。
	 */
	readonly systemPrompt: string;
	/** 后续轮次使用的当前模型。 */
	model: Model<any>;
	/**
	 * 可执行的工具。赋入新数组时会复制该顶层数组。
	 *
	 * 与 transcript 中已声明工具的差异，会在下一次请求前通过一条 system 消息告知模型。
	 */
	set tools(tools: AgentTool<any>[]);
	get tools(): AgentTool<any>[];
	/**
	 * 对话 transcript。赋入新数组时会复制该顶层数组。
	 * transcript 中的 system 消息携带 prompt 与工具声明。
	 */
	set messages(messages: AgentMessage[]);
	get messages(): AgentMessage[];
	/** agent 正在处理 prompt 时为 true。 */
	readonly isStreaming: boolean;
	/** 当前流式响应的部分 assistant 消息（如有）。 */
	readonly streamingMessage?: AgentMessage;
	/** 当前正在执行的工具调用 id。 */
	readonly pendingToolCalls: ReadonlySet<string>;
	/** 最近一次失败或中止的 assistant 轮次的错误信息（如有）。 */
	readonly errorMessage?: string;
}

/** 工具产生的最终或部分结果。 */
export interface AgentToolResult<T = JsonValue | undefined> {
	/** 返回给模型的文本或图片内容。 */
	content: (TextContent | ImageContent)[];
	/** 用于日志或 UI 渲染的任意结构化详情。 */
	details: T;
	/** 不抛异常地报告失败。 */
	isError?: boolean;
}

/** 钩子执行完成后工具调用的最终结果。 */
export interface AgentToolCallOutcome {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
	/** `execute()` 的耗时（毫秒），用单调时钟测量；工具未执行时省略。 */
	durationMs?: number;
}

/**
 * 工具用于流式上报部分执行结果的回调。
 *
 * 回调只作用于当前这次 `execute()` 调用；工具 Promise 结束后再调用会被忽略。
 */
export type AgentToolUpdateCallback<T = any> = (partialResult: AgentToolResult<T>) => void;

/**
 * 参数 schema 为 `TParameters` 的工具的参数类型：对 pi-schema 即 `Static<TParameters>`，
 * 对 `AgentTool<any>` 则为 `any`。
 */
export type AgentToolParams<TParameters> = IsAny<TParameters> extends true ? any : Static<TParameters>;

// 对约束为 `object` 的 `T`，`0 extends 1 & T` 解析得过早；这种写法会等到实参传入后再求值。
type IsAny<T> = boolean extends (T extends never ? true : false) ? true : false;

/**
 * agent 运行时使用的工具定义。`parameters` 可以是任意 JSON Schema 对象；`execute` 收到的类型
 * 见 {@link AgentToolParams}。
 */
export interface AgentTool<TParameters extends object = object, TDetails = any> extends Tool<TParameters> {
	/** 用于 UI 展示的可读标签。 */
	label: string;
	/**
	 * 执行工具调用。失败时抛出异常，或返回带 `isError: true` 的结果；不要只在
	 * `content` 中描述失败。
	 */
	execute: (
		toolCallId: string,
		params: AgentToolParams<TParameters>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Promise<AgentToolResult<TDetails>>;
	/**
	 * 单个工具的执行模式覆盖。
	 * - "sequential"：该工具必须与其他工具调用逐个执行。
	 * - "parallel"：该工具可与其他工具调用并发执行。
	 */
	executionMode?: ToolExecutionMode;
}

/** 传给低层 agent 循环的上下文快照。 */
export interface AgentContext {
	/** 模型可见的 transcript。 */
	messages: AgentMessage[];
	/** 本次运行可执行的工具。 */
	tools?: AgentTool<any>[];
}

/**
 * Agent 发出用于更新 UI 的事件。
 */
export type AgentEvent =
	// Agent 生命周期
	| { type: "agent_start" }
	| { type: "agent_end"; messages: AgentMessage[] }
	// 轮次生命周期 —— 一轮包含一次 assistant 响应及其工具调用 / 结果
	| { type: "turn_start" }
	| { type: "turn_end"; message: AgentMessage; toolResults: ToolResultMessage[] }
	// 消息生命周期 —— 对 system、user、assistant、toolResult 消息发出
	| { type: "message_start"; message: AgentMessage }
	// 仅在流式过程中对 assistant 消息发出
	| { type: "message_update"; message: AgentMessage; assistantMessageEvent: AssistantMessageEvent }
	| { type: "message_end"; message: AgentMessage }
	// 工具执行生命周期
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
	| { type: "tool_execution_update"; toolCallId: string; toolName: string; args: any; partialResult: any }
	| {
			type: "tool_execution_end";
			toolCallId: string;
			toolName: string;
			result: any;
			isError: boolean;
			/** `execute()` 的耗时（毫秒），用单调时钟测量；工具未执行时省略。 */
			durationMs?: number;
	  };
