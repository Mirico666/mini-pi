/**
 * M2 最小 Agent Loop 测试（步骤 2.2–2.7）。
 *
 * 用例对照原仓库 `packages/agent/test/agent-loop.test.ts` 的核心场景，
 * 模型响应全部来自脚本化假模型 `faux` 或受控的 mock streamFn，不打真实 token。
 */

import { int, obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "@mini-pi/ai";
import type { AssistantMessage, ToolResultMessage } from "@mini-pi/ai";
import { runAgentLoop } from "../src/index.ts";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	StreamFn,
} from "../src/index.ts";
import { createAssistantMessage, createModel, createUserMessage, identityConverter } from "./helpers.ts";

/** 驱动一次 runAgentLoop，按顺序收集全部事件并返回最终消息。 */
async function runLoopToCompletion(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
): Promise<{ events: AgentEvent[]; messages: AgentMessage[] }> {
	const events: AgentEvent[] = [];
	const messages = await runAgentLoop(
		prompts,
		context,
		config,
		(event) => {
			events.push(event);
		},
		signal,
		streamFn,
	);
	return { events, messages };
}

/** 用给定脚本响应创建 faux，并返回它作为 loop 的 streamFn。 */
function fauxStream(responses: AssistantMessage[]) {
	const faux = createFauxCore();
	faux.setResponses(responses);
	return faux;
}

function baseConfig(overrides: Partial<AgentLoopConfig> = {}): AgentLoopConfig {
	return {
		model: createModel(),
		convertToLlm: identityConverter,
		...overrides,
	};
}

function toolResultTexts(messages: AgentMessage[]): Array<[string, string]> {
	return messages.flatMap((message) =>
		message.role === "toolResult"
			? [[message.toolCallId, message.content.map((block) => (block.type === "text" ? block.text : "")).join("")]]
			: [],
	) as Array<[string, string]>;
}

function toolEventIds(events: AgentEvent[], type: "tool_execution_start" | "tool_execution_end"): string[] {
	return events.flatMap((event) => (event.type === type ? [event.toolCallId] : []));
}

function toolResults(messages: AgentMessage[]): ToolResultMessage[] {
	return messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

// ---------------------------------------------------------------------------
// 2.2 Loop v0：单轮、无工具
// ---------------------------------------------------------------------------

describe("Loop v0（步骤 2.2）", () => {
	it("单轮文本响应：事件顺序固定，返回 [user, assistant]", async () => {
		const faux = fauxStream([fauxAssistantMessage("Hi there!")]);
		const userPrompt: AgentMessage = createUserMessage("Hello");
		const context: AgentContext = { messages: [], tools: [] };

		const { events, messages } = await runLoopToCompletion(
			[userPrompt],
			context,
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		const types = events.map((event) => event.type);
		expect(types.slice(0, 4)).toEqual(["agent_start", "turn_start", "message_start", "message_end"]);
		expect(types.slice(-2)).toEqual(["turn_end", "agent_end"]);
		expect(types).toContain("message_update");

		expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
		const end = events.at(-1);
		expect(end?.type === "agent_end" ? end.messages : undefined).toEqual(messages);
	});

	it("provider 拿到的上下文只有 messages，system prompt 在 transcript 里", async () => {
		const system: AgentMessage = { role: "system", content: "Transcript prompt", toolsAdded: [], timestamp: 1 };
		let seenContext: { messages: AgentMessage[] } | undefined;
		const streamFn: StreamFn = (_model, context) => {
			seenContext = context;
			const response = createAssistantMessageEventStream();
			queueMicrotask(() => {
				response.push({
					type: "done",
					reason: "stop",
					message: createAssistantMessage([{ type: "text", text: "done" }]),
				});
			});
			return response;
		};

		await runLoopToCompletion(
			[system, createUserMessage("Hello")],
			{ messages: [], tools: [] },
			baseConfig(),
			undefined,
			streamFn,
		);

		expect(Object.keys(seenContext!)).toEqual(["messages"]);
		expect(seenContext!.messages[0]).toBe(system);
	});

	it("transformContext 先于 convertToLlm，自定义消息被过滤", async () => {
		interface CustomNotification {
			role: "notification";
			text: string;
			timestamp: number;
		}
		const notification: CustomNotification = { role: "notification", text: "note", timestamp: 1 };
		const context: AgentContext = {
			messages: [
				notification as unknown as AgentMessage,
				createUserMessage("old"),
				createAssistantMessage([{ type: "text", text: "old response" }]),
			],
			tools: [],
		};
		let transformedCount = 0;
		let convertedCount = 0;
		const callOrder: string[] = [];
		const config = baseConfig({
			transformContext: async (messages) => {
				callOrder.push("transform");
				const filtered = messages.filter((message) => (message as { role: string }).role !== "notification");
				transformedCount = filtered.length;
				return filtered;
			},
			convertToLlm: async (messages) => {
				callOrder.push("convert");
				const converted = await identityConverter(messages);
				convertedCount = converted.length;
				return converted;
			},
		});
		const faux = fauxStream([fauxAssistantMessage("Response")]);

		await runLoopToCompletion([createUserMessage("new")], context, config, undefined, faux.streamSimple);

		expect(callOrder).toEqual(["transform", "convert"]);
		// notification 被 transformContext 过滤，剩下 old user/assistant + new prompt（共 3 条）。
		expect(transformedCount).toBe(3);
		expect(convertedCount).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// 2.3 / 2.4 工具执行与多轮续跑
// ---------------------------------------------------------------------------

describe("工具执行与多轮续跑（步骤 2.3 / 2.4）", () => {
	it("参数先校验+coerce，execute 收到解析后的参数，toolResult 回填后继续下一轮", async () => {
		const schema = obj({ count: int() });
		const executed: number[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "counter",
			label: "Counter",
			description: "Count tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.count);
				return {
					content: [{ type: "text", text: `counted ${params.count}` }],
					details: { count: params.count },
				};
			},
		};
		const context: AgentContext = { messages: [], tools: [tool] };
		const faux = fauxStream([
			fauxAssistantMessage([fauxToolCall("counter", { count: "42" }, "tool-1")], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const { events, messages } = await runLoopToCompletion(
			[createUserMessage("count")],
			context,
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		expect(executed).toEqual([42]);
		// context.tools 与 transcript 中已声明工具不同，declareToolChanges 会先插入一条 system 声明。
		expect(messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		const declaration = messages[0]!;
		expect(declaration.role === "system" ? declaration.toolsAdded?.map((tool) => tool.name) : undefined).toEqual([
			"counter",
		]);
		const [result] = toolResults(messages);
		expect(result?.toolCallId).toBe("tool-1");
		expect(result?.toolName).toBe("counter");
		expect(result?.isError).toBe(false);
		expect(result?.content).toEqual([{ type: "text", text: "counted 42" }]);
		expect(result?.details).toEqual({ count: 42 });

		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1"]);
		expect(toolEventIds(events, "tool_execution_end")).toEqual(["tool-1"]);
		// 工具结果消息在 tool_execution_end 之后以 message_start / message_end 发出。
		const endIndex = events.findIndex((event) => event.type === "tool_execution_end");
		const resultStartIndex = events.findIndex(
			(event) => event.type === "message_start" && event.message.role === "toolResult",
		);
		expect(resultStartIndex).toBeGreaterThan(endIndex);
		expect(faux.state.callCount).toBe(2);
	});
});

// ---------------------------------------------------------------------------
// 2.5 并行 / 串行与回填顺序
// ---------------------------------------------------------------------------

describe("并行与顺序执行（步骤 2.5）", () => {
	it("默认并行：工具并发执行，end 事件按完成顺序，toolResult 按源顺序回填", async () => {
		const schema = obj({ value: str() });
		let secondRan = false;
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				if (params.value === "first") {
					await firstGate;
				} else {
					secondRan = true;
					releaseFirst();
				}
				return {
					content: [{ type: "text", text: `echoed: ${params.value}` }],
					details: { value: params.value },
				};
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { value: "first" }, "tool-1"),
					fauxToolCall("echo", { value: "second" }, "tool-2"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const { events, messages } = await runLoopToCompletion(
			[createUserMessage("both")],
			{ messages: [], tools: [tool] },
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		expect(secondRan).toBe(true);
		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1", "tool-2"]);
		expect(toolEventIds(events, "tool_execution_end")).toEqual(["tool-2", "tool-1"]);
		expect(toolResults(messages).map((message) => message.toolCallId)).toEqual(["tool-1", "tool-2"]);
	});

	it("任一工具声明 executionMode=sequential 时整批串行", async () => {
		const schema = obj({ value: str() });
		const order: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			executionMode: "sequential",
			async execute(_toolCallId, params) {
				order.push(`start:${params.value}`);
				await new Promise((resolve) => setTimeout(resolve, 10));
				order.push(`end:${params.value}`);
				return { content: [{ type: "text", text: params.value }], details: {} };
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { value: "a" }, "tool-1"),
					fauxToolCall("echo", { value: "b" }, "tool-2"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await runLoopToCompletion(
			[createUserMessage("run")],
			{ messages: [], tools: [tool] },
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		expect(order).toEqual(["start:a", "end:a", "start:b", "end:b"]);
	});

	it("config.toolExecution=sequential 覆盖默认并行", async () => {
		const schema = obj({ value: str() });
		const order: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				order.push(`start:${params.value}`);
				await new Promise((resolve) => setTimeout(resolve, 10));
				order.push(`end:${params.value}`);
				return { content: [{ type: "text", text: params.value }], details: {} };
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { value: "first" }, "tool-1"),
					fauxToolCall("echo", { value: "second" }, "tool-2"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await runLoopToCompletion(
			[createUserMessage("run")],
			{ messages: [], tools: [tool] },
			baseConfig({ toolExecution: "sequential" }),
			undefined,
			faux.streamSimple,
		);

		expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
	});
});

// ---------------------------------------------------------------------------
// 2.6 错误边界与 abort
// ---------------------------------------------------------------------------

describe("错误边界（步骤 2.6）", () => {
	it("未知工具 / 参数非法 / argumentsError 都变成错误 toolResult，循环继续", async () => {
		const schema = obj({ value: str() });
		const executed: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: params.value }], details: {} };
			},
		};
		const badArgsCall: ToolResultMessage["toolCallId"] = "tool-3";
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("missing", {}, "tool-1"),
					fauxToolCall("echo", {}, "tool-2"),
					{
						type: "toolCall",
						id: badArgsCall,
						name: "echo",
						arguments: {},
						argumentsError: "Unexpected end of JSON input",
					},
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const { messages } = await runLoopToCompletion(
			[createUserMessage("go")],
			{ messages: [], tools: [tool] },
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		expect(executed).toEqual([]);
		const results = toolResults(messages);
		expect(results.map((message) => message.toolCallId)).toEqual(["tool-1", "tool-2", "tool-3"]);
		expect(results.every((message) => message.isError)).toBe(true);
		expect(results[0]!.content).toEqual([{ type: "text", text: "Tool missing not found" }]);
		expect(results[1]!.content[0]).toMatchObject({ type: "text" });
		expect((results[1]!.content[0] as { text: string }).text).toContain('Validation failed for tool "echo"');
		expect(results[2]!.content).toEqual([
			{ type: "text", text: 'Invalid arguments for tool "echo": Unexpected end of JSON input' },
		]);
		expect(faux.state.callCount).toBe(2);
	});

	it("工具抛错与返回 isError 都转成错误结果", async () => {
		const schema = obj({ value: str() });
		const throwTool: AgentTool<typeof schema> = {
			name: "boom",
			label: "Boom",
			description: "Throws",
			parameters: schema,
			async execute() {
				throw new Error("exploded");
			},
		};
		const softTool: AgentTool<typeof schema> = {
			name: "soft",
			label: "Soft",
			description: "Returns isError",
			parameters: schema,
			async execute(_toolCallId, params) {
				return { content: [{ type: "text", text: `soft failed: ${params.value}` }], details: {}, isError: true };
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("boom", { value: "x" }, "tool-1"),
					fauxToolCall("soft", { value: "y" }, "tool-2"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const { messages } = await runLoopToCompletion(
			[createUserMessage("go")],
			{ messages: [], tools: [throwTool, softTool] },
			baseConfig(),
			undefined,
			faux.streamSimple,
		);
		const results = toolResults(messages);

		expect(results.map((message) => message.isError)).toEqual([true, true]);
		expect(results[0]!.content).toEqual([{ type: "text", text: "exploded" }]);
		expect(results[1]!.content).toEqual([{ type: "text", text: "soft failed: y" }]);
		expect(results[1]!.details).toEqual({});
	});

	it("stopReason=length 的截断工具调用全部判失败且不执行", async () => {
		const schema = obj({ value: str() });
		const executed: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: params.value }], details: {} };
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage([fauxToolCall("echo", { value: "hel" }, "tool-1")], { stopReason: "length" }),
			fauxAssistantMessage("done"),
		]);

		const { events, messages } = await runLoopToCompletion(
			[createUserMessage("echo")],
			{ messages: [], tools: [tool] },
			baseConfig(),
			undefined,
			faux.streamSimple,
		);

		expect(executed).toEqual([]);
		const end = events.find((event) => event.type === "tool_execution_end");
		expect(end?.type === "tool_execution_end" ? end.isError : undefined).toBe(true);
		const result = toolResults(messages)[0]!;
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toContain("output token limit");
		expect(faux.state.callCount).toBe(2);
		expect(messages.at(-1)?.role).toBe("assistant");
	});

	it("串行批次中途 abort：已执行的报自己的错误，其余都得到 Operation aborted", async () => {
		const schema = obj({ value: str() });
		const controller = new AbortController();
		const executed: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: schema,
			executionMode: "sequential",
			async execute(_toolCallId, params) {
				executed.push(params.value);
				controller.abort();
				throw new Error("interrupted");
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("slow", { value: "first" }, "tool-1"),
					fauxToolCall("slow", { value: "second" }, "tool-2"),
					fauxToolCall("slow", { value: "third" }, "tool-3"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("late"),
		]);

		const { events, messages } = await runLoopToCompletion(
			[createUserMessage("go")],
			{ messages: [], tools: [tool] },
			baseConfig(),
			controller.signal,
			faux.streamSimple,
		);

		expect(executed).toEqual(["first"]);
		expect(toolResultTexts(messages)).toEqual([
			["tool-1", "interrupted"],
			["tool-2", "Operation aborted"],
			["tool-3", "Operation aborted"],
		]);
		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1", "tool-2", "tool-3"]);
		expect(toolEventIds(events, "tool_execution_end")).toEqual(["tool-1", "tool-2", "tool-3"]);
	});

	it("并行批次在准备阶段 abort：所有调用都得到 Operation aborted，已拦截的不再问 hook", async () => {
		const schema = obj({ value: str() });
		const controller = new AbortController();
		const executed: string[] = [];
		const hookCalls: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "slow",
			label: "Slow",
			description: "Slow tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: params.value }], details: {} };
			},
		};
		const config = baseConfig({
			beforeToolCall: async ({ toolCall }) => {
				hookCalls.push(toolCall.id);
				if (toolCall.id === "tool-2") controller.abort();
				return undefined;
			},
		});
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("slow", { value: "first" }, "tool-1"),
					fauxToolCall("slow", { value: "second" }, "tool-2"),
					fauxToolCall("slow", { value: "third" }, "tool-3"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("late"),
		]);

		const { events, messages } = await runLoopToCompletion(
			[createUserMessage("go")],
			{ messages: [], tools: [tool] },
			config,
			controller.signal,
			faux.streamSimple,
		);

		expect(executed).toEqual([]);
		expect(hookCalls).toEqual(["tool-1", "tool-2"]);
		expect(toolResultTexts(messages)).toEqual([
			["tool-1", "Operation aborted"],
			["tool-2", "Operation aborted"],
			["tool-3", "Operation aborted"],
		]);
		expect(toolEventIds(events, "tool_execution_start")).toEqual(["tool-1", "tool-2", "tool-3"]);
		expect(toolEventIds(events, "tool_execution_end").sort()).toEqual(["tool-1", "tool-2", "tool-3"]);
	});
});

// ---------------------------------------------------------------------------
// 2.7 beforeToolCall / afterToolCall
// ---------------------------------------------------------------------------

describe("工具钩子（步骤 2.7）", () => {
	it("beforeToolCall 拦截给出原因；afterToolCall 可改写结果", async () => {
		const schema = obj({ value: str() });
		const executed: string[] = [];
		const tool: AgentTool<typeof schema> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
			},
		};
		const config = baseConfig({
			beforeToolCall: async ({ args }) => {
				if ((args as { value: string }).value === "block") {
					return { block: true, reason: "policy blocked" };
				}
				return undefined;
			},
			afterToolCall: async ({ args, result }) => {
				if ((args as { value: string }).value === "ok") {
					return {
						content: [{ type: "text", text: "patched by hook" }],
						details: { patched: true, original: result.details },
					};
				}
				return undefined;
			},
		});
		const faux = fauxStream([
			fauxAssistantMessage(
				[
					fauxToolCall("echo", { value: "block" }, "tool-1"),
					fauxToolCall("echo", { value: "ok" }, "tool-2"),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		const { messages } = await runLoopToCompletion(
			[createUserMessage("go")],
			{ messages: [], tools: [tool] },
			config,
			undefined,
			faux.streamSimple,
		);
		const results = toolResults(messages);

		expect(executed).toEqual(["ok"]);
		const [blocked, patched] = results;
		expect(blocked?.isError).toBe(true);
		expect(blocked?.content).toEqual([{ type: "text", text: "policy blocked" }]);
		expect(blocked?.durationMs).toBeUndefined();
		expect(patched?.isError).toBe(false);
		expect(patched?.content).toEqual([{ type: "text", text: "patched by hook" }]);
		expect(patched?.details).toEqual({ patched: true, original: { value: "ok" } });
		expect(typeof patched?.durationMs).toBe("number");
	});
});
