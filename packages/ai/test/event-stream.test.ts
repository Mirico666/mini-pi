import { describe, expect, it } from "vitest";
import {
	AssistantMessageEventStream,
	createAssistantMessageEventStream,
	EventStream,
} from "../src/index.ts";
import type { AssistantMessage } from "../src/index.ts";

/** 构造一条最小助手消息，给计时与最终结果测试用。 */
function makeAssistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

describe("EventStream（步骤 1.3）", () => {
	it("按入队顺序交付事件，并在 push 结束事件时解析 result", async () => {
		const stream = new EventStream<number, number>(
			(event) => event === -1,
			(event) => event * 10,
		);

		stream.push(1);
		stream.push(2);
		stream.push(-1);
		stream.end();

		const received: number[] = [];
		for await (const event of stream) received.push(event);

		expect(received).toEqual([1, 2, -1]);
		expect(await stream.result()).toBe(-10);
		// 结束事件之后的 push 会被忽略。
		stream.push(999);
		const after: number[] = [];
		for await (const event of stream) after.push(event);
		expect(after).toEqual([]);
	});

	it("消费者先等待、后 push 时也能拿到事件", async () => {
		const stream = new EventStream<number, number>(
			(event) => event === -1,
			() => 42,
		);
		const received: number[] = [];
		const consuming = (async () => {
			for await (const event of stream) received.push(event);
		})();

		// 让出微任务，确保消费者已经挂在等待队列上。
		await Promise.resolve();
		stream.push(5);
		stream.push(-1);
		await consuming;

		expect(received).toEqual([5, -1]);
		expect(await stream.result()).toBe(42);
	});

	it("end() 会唤醒正在等待的消费者并让它正常退出", async () => {
		const stream = new EventStream<string, string>(
			(event) => event === "done",
			(event) => event,
		);
		const iterator = stream[Symbol.asyncIterator]();
		const pending = iterator.next();
		stream.end("manual-result");
		await expect(pending).resolves.toEqual({ value: undefined, done: true });
		expect(await stream.result()).toBe("manual-result");
	});

	it("done 事件后到达的所有等待者都会结束", async () => {
		const stream = new EventStream<number, void>(
			(event) => event === 0,
			() => undefined,
		);
		const received: number[] = [];
		const consumer = (async () => {
			for await (const event of stream) received.push(event);
		})();
		stream.push(0);
		stream.end();
		await consumer;
		expect(received).toEqual([0]);
	});
});

describe("AssistantMessageEventStream（步骤 1.4）", () => {
	it("工厂返回可异步迭代、可 result() 的事件流", async () => {
		const stream = createAssistantMessageEventStream();
		expect(stream).toBeInstanceOf(AssistantMessageEventStream);

		const message = makeAssistant({ timestamp: Date.now() });
		const events: string[] = [];
		const consuming = (async () => {
			for await (const event of stream) events.push(event.type);
		})();

		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
		await consuming;

		expect(events).toEqual(["start", "done"]);
		expect(await stream.result()).toBe(message);
	});

	it("done 时按单调时钟回填 durationMs", async () => {
		const stream = createAssistantMessageEventStream();
		const message = makeAssistant({ timestamp: Date.now() });
		await new Promise((resolve) => setTimeout(resolve, 5));
		stream.push({ type: "done", reason: "stop", message });
		stream.end();

		expect(typeof message.durationMs).toBe("number");
		expect(message.durationMs!).toBeGreaterThanOrEqual(0);
	});

	it("error 事件的最终结果是 error 里的消息", async () => {
		const stream = createAssistantMessageEventStream();
		const errorMessage = makeAssistant({ stopReason: "error", errorMessage: "boom", content: [] });
		stream.push({ type: "error", reason: "error", error: errorMessage });
		stream.end();
		expect(await stream.result()).toBe(errorMessage);
	});

	it("timestamp 早于流创建时间的消息不补 durationMs（转发别处开始的响应）", async () => {
		const stream = createAssistantMessageEventStream();
		const message = makeAssistant({ timestamp: Date.now() - 1000 });
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		expect(message.durationMs).toBeUndefined();
	});

	it("已经有 durationMs 的消息不覆盖", async () => {
		const stream = createAssistantMessageEventStream();
		const message = makeAssistant({ timestamp: Date.now(), durationMs: 123 });
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
		expect(message.durationMs).toBe(123);
	});
});
