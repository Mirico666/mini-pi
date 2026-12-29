import { describe, expect, it } from "vitest";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
} from "../src/index.ts";
import { normalizeContext } from "../src/index.ts";
import type { AssistantMessage, AssistantMessageEvent, TranscriptContext } from "../src/index.ts";

const userContext: TranscriptContext = normalizeContext({
	messages: [{ role: "user", content: "hi", timestamp: 1 }],
});

function collect(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	return (async () => {
		const events: AssistantMessageEvent[] = [];
		for await (const event of stream) events.push(event);
		return events;
	})();
}

function createFaux() {
	return createFauxCore();
}

describe("faux 假模型 v1：纯文本（步骤 1.4）", () => {
	it("把脚本消息拆成 start → text_start → text_delta+ → text_end → done", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("hello world")]);

		const stream = faux.streamSimple(model, userContext, {});
		const events = await collect(stream);

		// 固定每 4 字符一片：11 字符 → 3 片。
		expect(events.map((event) => event.type)).toEqual([
			"start",
			"text_start",
			"text_delta",
			"text_delta",
			"text_delta",
			"text_end",
			"done",
		]);

		const deltas = events
			.filter((event): event is Extract<AssistantMessageEvent, { type: "text_delta" }> => event.type === "text_delta")
			.map((event) => event.delta);
		expect(deltas.join("")).toBe("hello world");

		const textEnd = events.find(
			(event): event is Extract<AssistantMessageEvent, { type: "text_end" }> => event.type === "text_end",
		);
		expect(textEnd).toMatchObject({ contentIndex: 0, content: "hello world" });

		const done = events.at(-1);
		expect(done).toMatchObject({ type: "done", reason: "stop" });

		const finalMessage = await stream.result();
		expect(finalMessage.stopReason).toBe("stop");
		expect(finalMessage.content).toEqual([{ type: "text", text: "hello world" }]);
		expect(faux.state.callCount).toBe(1);
	});

	it("按原实现规则估算 usage（input/output 字符数除以 4）", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("hello world")]);

		const finalMessage = await faux.streamSimple(model, userContext, {}).result();

		// "user:hi" = 7 字符 → ceil(7/4) = 2；"hello world" = 11 字符 → 3。
		// M2 按原仓库 Usage 结构补回了 cache/cost 字段（始终为 0），只断言实际估算的 token。
		expect(finalMessage.usage).toMatchObject({ input: 2, output: 3, totalTokens: 5 });
	});

});

describe("faux 假模型 v2：工具调用与错误（步骤 1.5）", () => {
	it("混合 text + toolCall：工具参数按 4 字符分片输出，toolcall_end 才给出完整对象", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([
			fauxAssistantMessage(
				[fauxText("先读文件"), fauxToolCall("read_file", { path: "README.md" }, "call_1")],
				{ stopReason: "toolUse" },
			),
		]);

		const stream = faux.streamSimple(model, userContext, {});
		const events = await collect(stream);

		// 顺序：先文本块，再工具调用块，最后 done。
		expect(events[0]!.type).toBe("start");
		expect(events[1]).toMatchObject({ type: "text_start", contentIndex: 0 });
		expect(events.at(-2)!.type).toBe("toolcall_end");
		expect(events.at(-1)).toMatchObject({ type: "done", reason: "toolUse" });

		const toolStart = events.find(
			(event): event is Extract<AssistantMessageEvent, { type: "toolcall_start" }> => event.type === "toolcall_start",
		)!;
		expect(toolStart.contentIndex).toBe(1);
		// 注意：事件里的 partial 是「实时响应对象」的浅拷贝，不是事件时刻的快照。
		// 工具块对象在 toolcall_end 时被写入完整参数，所以事后检查看到的是最终 arguments。
		expect(toolStart.partial.content[1]).toEqual({
			type: "toolCall",
			id: "call_1",
			name: "read_file",
			arguments: { path: "README.md" },
		});

		const toolDeltas = events
			.filter(
				(event): event is Extract<AssistantMessageEvent, { type: "toolcall_delta" }> =>
					event.type === "toolcall_delta",
			)
			.map((event) => event.delta);
		expect(toolDeltas.length).toBeGreaterThan(1);
		expect(toolDeltas.join("")).toBe('{"path":"README.md"}');

		const toolEnd = events.find(
			(event): event is Extract<AssistantMessageEvent, { type: "toolcall_end" }> => event.type === "toolcall_end",
		)!;
		expect(toolEnd.toolCall).toEqual({
			type: "toolCall",
			id: "call_1",
			name: "read_file",
			arguments: { path: "README.md" },
		});
		expect(toolEnd.partial.content[1]).toEqual(toolEnd.toolCall);

		const finalMessage = await stream.result();
		expect(finalMessage.stopReason).toBe("toolUse");
		expect(finalMessage.content).toEqual([
			{ type: "text", text: "先读文件" },
			{ type: "toolCall", id: "call_1", name: "read_file", arguments: { path: "README.md" } },
		]);
	});

	it("调用前已经 abort：直接产出 error(aborted)，不产生 start", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("never")]);

		const controller = new AbortController();
		controller.abort();
		const stream = faux.streamSimple(model, userContext, { signal: controller.signal });
		const events = await collect(stream);

		expect(events.map((event) => event.type)).toEqual(["error"]);
		expect(events[0]).toMatchObject({ type: "error", reason: "aborted" });

		const finalMessage = await stream.result();
		expect(finalMessage.stopReason).toBe("aborted");
		expect(finalMessage.errorMessage).toBe("Request was aborted");
		expect(finalMessage.content).toEqual([]);
	});

	it("脚本队列为空：产出 error 事件而不是抛异常", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([]);

		const stream = faux.streamSimple(model, userContext, {});
		const events = await collect(stream);
		expect(events.map((event) => event.type)).toEqual(["error"]);
		expect(events[0]).toMatchObject({ type: "error", reason: "error" });

		const finalMessage = await stream.result();
		expect(finalMessage.stopReason).toBe("error");
		expect(finalMessage.errorMessage).toBe("No more faux responses queued");
		expect(faux.state.callCount).toBe(1);
	});

	it("脚本本身是 error 消息：先发 start，再以 error 结束并沿用脚本的 errorMessage", async () => {
		const faux = createFaux();
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "scripted failure" })]);

		const stream = faux.streamSimple(model, userContext, {});
		const events = await collect(stream);
		expect(events.map((event) => event.type)).toEqual(["start", "error"]);
		expect(events[1]).toMatchObject({ type: "error", reason: "error" });

		const finalMessage: AssistantMessage = await stream.result();
		expect(finalMessage.stopReason).toBe("error");
		expect(finalMessage.errorMessage).toBe("scripted failure");
	});
});
