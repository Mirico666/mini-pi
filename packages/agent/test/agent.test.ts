/**
 * M2 Agent 包装测试（步骤 2.8）。
 *
 * 覆盖原仓库 `packages/agent/test/agent.test.ts` 的核心行为：
 * 初始状态 / 初始 system 消息与工具声明、工具集变化声明、
 * 事件订阅、失败生命周期、abort 一致性、convertToLlm 透传。
 */

import { obj, str } from "@earendil-works/pi-schema";
import { describe, expect, it } from "vitest";
import {
	createAssistantMessageEventStream,
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "@mini-pi/ai";
import type { AssistantMessage, Message } from "@mini-pi/ai";
import { Agent } from "../src/index.ts";
import type { AgentEvent, AgentMessage, AgentTool, StreamFn } from "../src/index.ts";
import { createAssistantMessage, createModel, createUserMessage } from "./helpers.ts";

const unusedStreamFn: StreamFn = () => {
	throw new Error("streamFn should not be called in this test");
};

function createTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: obj({}),
		async execute() {
			return { content: [{ type: "text", text: `${name} result` }], details: {} };
		},
	};
}

function fauxStream(responses: AssistantMessage[]) {
	const faux = createFauxCore();
	faux.setResponses(responses);
	return faux;
}

describe("Agent（步骤 2.8）", () => {
	it("默认状态：model 存在、工具与消息为空、未在流式执行", () => {
		const agent = new Agent({ streamFn: unusedStreamFn });

		expect(agent.state.model).toBeDefined();
		expect(agent.state.tools).toEqual([]);
		expect(agent.state.messages).toEqual([]);
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.streamingMessage).toBeUndefined();
		expect(agent.state.pendingToolCalls).toEqual(new Set());
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("初始 systemPrompt 变成前置 system 消息", () => {
		const model = createModel();
		const agent = new Agent({
			streamFn: unusedStreamFn,
			initialState: { systemPrompt: "You are a helpful assistant.", model },
		});

		expect(agent.state.messages).toEqual([
			{ role: "system", content: "You are a helpful assistant.", timestamp: 0 },
		]);
		expect(agent.state.model).toBe(model);
	});

	it("initialState.tools 写入初始 system 消息的 toolsAdded（只含声明字段）", () => {
		const agent = new Agent({
			streamFn: unusedStreamFn,
			initialState: { systemPrompt: "You are helpful.", tools: [createTool("echo")] },
		});

		const initial = agent.state.messages[0];
		expect(initial?.role).toBe("system");
		if (initial?.role !== "system") throw new Error("expected initial system message");
		expect(initial.content).toBe("You are helpful.");
		expect(initial.toolsAdded?.map((tool) => tool.name)).toEqual(["echo"]);
		expect(initial.toolsAdded?.[0]).not.toHaveProperty("execute");
	});

	it("工具集变化在下一轮请求前以 system 消息的 toolsAdded / toolsRemoved 声明", async () => {
		const first = createTool("first");
		const second = createTool("second");
		const requests: string[][] = [];
		const agent = new Agent({
			initialState: { systemPrompt: "You are helpful.", tools: [first] },
			streamFn: (_model, context) => {
				requests.push(
					context.messages.flatMap((message) =>
						message.role === "system"
							? [
									`+${(message.toolsAdded ?? []).map((tool) => tool.name).join(",")}`,
									`-${(message.toolsRemoved ?? []).map((tool) => tool.name).join(",")}`,
								]
							: [],
					),
				);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({
						type: "done",
						reason: "stop",
						message: createAssistantMessage([{ type: "text", text: "done" }], "stop"),
					});
				});
				return stream;
			},
		});

		await agent.prompt("one");
		agent.state.tools = [second];
		await agent.prompt("two");
		await agent.prompt("three");

		expect(requests).toEqual([
			["+first", "-"],
			["+first", "-", "+second", "-first"],
			["+first", "-", "+second", "-first"],
		]);
		const update = agent.state.messages.find((message) => message.role === "system" && message.toolsRemoved);
		expect(update).toEqual({
			role: "system",
			content: "",
			toolsAdded: [{ name: "second", description: "second tool", parameters: obj({}) }],
			toolsRemoved: [{ name: "first" }],
			timestamp: expect.any(Number),
		});
	});

	it("连续 prompt 通过 faux 跑 loop：订阅收到全部事件，state.messages 递增", async () => {
		const faux = fauxStream([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		const agent = new Agent({ streamFn: faux.streamSimple });
		const events: AgentEvent[] = [];
		const unsubscribe = agent.subscribe((event) => {
			events.push(event);
		});

		await agent.prompt("one");
		await agent.prompt("two");

		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.messages.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		const types = events.map((event) => event.type);
		expect(types.filter((type) => type === "agent_start")).toHaveLength(2);
		expect(types.filter((type) => type === "agent_end")).toHaveLength(2);
		expect(types.filter((type) => type === "turn_start")).toHaveLength(2);
		expect(types.filter((type) => type === "message_update").length).toBeGreaterThan(0);
		expect(events.at(-1)?.type).toBe("agent_end");

		const countBefore = events.length;
		unsubscribe();
		await agent.prompt("three").catch(() => {});
		// 退订后不再收到事件（faux 队列已空会产出 error assistant，但不会推给退订者）。
		expect(events.length).toBe(countBefore);
	});

	it("工具调用经由 Agent 执行：toolResult 进入 state.messages，pendingToolCalls 清空", async () => {
		const schema = obj({ value: str() });
		const executed: string[] = [];
		const tool: AgentTool<typeof schema, { value: string }> = {
			name: "echo",
			label: "Echo",
			description: "Echo tool",
			parameters: schema,
			async execute(_toolCallId, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: `echoed: ${params.value}` }], details: { value: params.value } };
			},
		};
		const faux = fauxStream([
			fauxAssistantMessage([fauxToolCall("echo", { value: "hi" }, "tool-1")], { stopReason: "toolUse" }),
			fauxAssistantMessage("all done"),
		]);
		const agent = new Agent({ initialState: { tools: [tool] }, streamFn: faux.streamSimple });
		const events: AgentEvent[] = [];
		agent.subscribe((event) => {
			events.push(event);
		});

		await agent.prompt("go");

		expect(executed).toEqual(["hi"]);
		expect(agent.state.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		const toolResult = agent.state.messages.find((message) => message.role === "toolResult");
		expect(toolResult?.role === "toolResult" ? toolResult.content : undefined).toEqual([
			{ type: "text", text: "echoed: hi" },
		]);
		expect(agent.state.pendingToolCalls.size).toBe(0);
		expect(agent.state.isStreaming).toBe(false);
		expect(events.map((event) => event.type)).toEqual(
			expect.arrayContaining(["tool_execution_start", "tool_execution_end"]),
		);
	});

	it("streamFn 抛错时仍走完整失败生命周期，并记录 errorMessage", async () => {
		const agent = new Agent({
			streamFn: () => {
				throw new Error("provider exploded");
			},
		});
		const events: string[] = [];
		agent.subscribe((event) => {
			events.push(event.type);
		});

		await agent.prompt("hello");

		expect(events).toEqual([
			"agent_start",
			"turn_start",
			"message_start",
			"message_end",
			"message_start",
			"message_end",
			"turn_end",
			"agent_end",
		]);
		const lastMessage = agent.state.messages.at(-1);
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role !== "assistant") throw new Error("expected assistant message");
		expect(lastMessage.stopReason).toBe("error");
		expect(lastMessage.errorMessage).toBe("provider exploded");
		expect(agent.state.errorMessage).toBe("provider exploded");
		expect(agent.state.isStreaming).toBe(false);
	});

	it("工具执行中 abort：工具收到取消信号，随后请求以 aborted 消息结束且不发新请求", async () => {
		const schema = obj({ value: str() });
		const faux = fauxStream([
			fauxAssistantMessage([fauxToolCall("wait", { value: "x" }, "tool-1")], { stopReason: "toolUse" }),
			fauxAssistantMessage("should not be consumed as normal text"),
		]);
		let agent: Agent;
		const tool: AgentTool<typeof schema, { value: string }> = {
			name: "wait",
			label: "Wait",
			description: "Waits until abort",
			parameters: schema,
			async execute(_toolCallId, _params, signal) {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					else signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				throw new Error("aborted by tool");
			},
		};
		agent = new Agent({ initialState: { tools: [tool] }, streamFn: faux.streamSimple });
		agent.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				setTimeout(() => agent.abort(), 5);
			}
		});

		await agent.prompt("go");

		const toolResult = agent.state.messages.find((message) => message.role === "toolResult");
		expect(toolResult?.role === "toolResult" ? toolResult.isError : undefined).toBe(true);
		expect(toolResult?.role === "toolResult" ? toolResult.content : undefined).toEqual([
			{ type: "text", text: "aborted by tool" },
		]);
		const lastMessage = agent.state.messages.at(-1);
		expect(lastMessage?.role).toBe("assistant");
		if (lastMessage?.role !== "assistant") throw new Error("expected assistant message");
		expect(lastMessage.stopReason).toBe("aborted");
		expect(agent.state.isStreaming).toBe(false);
	});

	it("continue 从当前 transcript 续跑一轮；最后一条是 assistant 或上下文为空时拒绝", async () => {
		const emptyAgent = new Agent({ streamFn: unusedStreamFn });
		await expect(emptyAgent.continue()).rejects.toThrow("No messages to continue from");

		const seeded = new Agent({
			initialState: { messages: [createUserMessage("seeded")] },
			streamFn: fauxStream([fauxAssistantMessage("continued")]).streamSimple,
		});
		await seeded.continue();
		expect(seeded.state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);

		const afterAssistant = new Agent({
			initialState: { messages: [createUserMessage("hello"), createAssistantMessage([{ type: "text", text: "hi" }])] },
			streamFn: unusedStreamFn,
		});
		await expect(afterAssistant.continue()).rejects.toThrow("Cannot continue from message role: assistant");
	});

	it("convertToLlm 透传：Agent 默认过滤非标准消息，自定义 convertToLlm 优先", async () => {
		const seen: Message[][] = [];
		const agent = new Agent({
			streamFn: (_model, context) => {
				seen.push(context.messages);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage([{ type: "text", text: "ok" }]) });
				});
				return stream;
			},
			initialState: { messages: [createUserMessage("seeded")] },
		});

		await agent.prompt("hello");
		expect(seen[0]?.map((message) => message.role)).toEqual(["user", "user"]);

		const custom = new Agent({
			streamFn: (_model, context) => {
				seen.push(context.messages);
				const stream = createAssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: createAssistantMessage([{ type: "text", text: "ok" }]) });
				});
				return stream;
			},
			convertToLlm: (messages: AgentMessage[]) =>
				messages.filter((message): message is Message => message.role === "user"),
		});
		await custom.prompt("only me");
		expect(seen[1]?.map((message) => message.role)).toEqual(["user"]);
	});
});

