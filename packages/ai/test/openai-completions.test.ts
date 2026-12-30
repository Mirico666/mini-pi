import { describe, expect, it, vi, afterEach } from "vitest";
import type { AssistantMessageEvent, Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { stream } from "../src/api/openai-completions.ts";

const model: Model<"openai-completions"> = {
	id: "gpt-test",
	name: "GPT Test",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://example.test/v1/",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

function sseEvent(data: unknown): string {
	return `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
}

function sseResponse(events: string[], status = 200, splitChunks = false): Response {
	const encoder = new TextEncoder();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const event of events) {
				const bytes = encoder.encode(event);
				if (splitChunks && bytes.length > 5) {
					controller.enqueue(bytes.slice(0, 5));
					controller.enqueue(bytes.slice(5));
				} else {
					controller.enqueue(bytes);
				}
			}
			controller.close();
		},
	});
	return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

function context() {
	return normalizeContext({
		systemPrompt: "You are a test system prompt.",
		tools: [
			{
				name: "read",
				description: "Read a file",
				parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			},
		],
		messages: [{ role: "user", content: "hi", timestamp: 1 }],
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("OpenAI 兼容适配器（步骤 3.8）", () => {
	it("文本流：解析跨 chunk 的 SSE、拼接 delta、映射 usage 与请求体", async () => {
		const fetchMock = vi.fn(async () =>
			sseResponse(
				[
					sseEvent({ choices: [{ delta: { role: "assistant", content: "Hel" } }] }),
					sseEvent({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] }),
					sseEvent({
						choices: [],
						usage: {
							prompt_tokens: 10,
							completion_tokens: 2,
							prompt_tokens_details: { cached_tokens: 3 },
						},
					}),
					sseEvent("[DONE]"),
				],
				200,
				true,
			),
		);
		vi.stubGlobal("fetch", fetchMock);

		const response = stream(model, context(), { apiKey: "test-key", maxTokens: 123 });
		const events: AssistantMessageEvent[] = [];
		for await (const event of response) events.push(event);
		const final = await response.result();

		expect(events.map((event) => event.type)).toEqual([
			"start",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(final.content).toEqual([{ type: "text", text: "Hello" }]);
		expect(final.stopReason).toBe("stop");
		expect(final.usage).toMatchObject({ input: 7, output: 2, cacheRead: 3, totalTokens: 12 });

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://example.test/v1/chat/completions");
		expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-key");
		const payload = JSON.parse(init.body as string);
		expect(payload.model).toBe("gpt-test");
		expect(payload.stream).toBe(true);
		expect(payload.stream_options).toEqual({ include_usage: true });
		expect(payload.max_tokens).toBe(123);
		expect(payload.messages).toEqual([
			{ role: "system", content: "You are a test system prompt." },
			{ role: "user", content: "hi" },
		]);
		expect(payload.tools).toEqual([
			{
				type: "function",
				function: {
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
				},
			},
		]);
	});

	it("工具调用：分片参数累积到 toolcall_end，stopReason=toolUse", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sseResponse([
					sseEvent({
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "call_1",
											type: "function",
											function: { name: "read", arguments: "" },
										},
									],
								},
							},
						],
					}),
					sseEvent({
						choices: [
							{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } },
						],
					}),
					sseEvent({
						choices: [
							{
								delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] },
								finish_reason: "tool_calls",
							},
						],
					}),
					sseEvent("[DONE]"),
				]),
			),
		);

		const response = stream(model, context(), { apiKey: "k" });
		const events: AssistantMessageEvent[] = [];
		for await (const event of response) events.push(event);
		const final = await response.result();

		expect(events[0]!.type).toBe("start");
		expect(events.some((event) => event.type === "toolcall_start")).toBe(true);
		expect(events.some((event) => event.type === "toolcall_end")).toBe(true);
		expect(final.stopReason).toBe("toolUse");
		expect(final.content).toEqual([
			{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
		]);
	});

	it("工具参数不是合法 JSON 对象时写入 argumentsError", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sseResponse([
					sseEvent({
						choices: [
							{
								delta: {
									tool_calls: [
										{ index: 0, id: "call_bad", function: { name: "read", arguments: "{bad" } },
									],
								},
								finish_reason: "tool_calls",
							},
						],
					}),
					sseEvent("[DONE]"),
				]),
			),
		);
		const response = stream(model, context(), { apiKey: "k" });
		const final = await response.result();
		const block = final.content[0] as { type: string; argumentsError?: string; arguments: object };
		expect(block.arguments).toEqual({});
		expect(block.argumentsError).toContain("Received arguments:\n{bad");
	});

	it("HTTP 错误编码为 error 事件而不是抛异常", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response("server down", { status: 500 })),
		);
		const response = stream(model, context(), { apiKey: "k" });
		const events: AssistantMessageEvent[] = [];
		for await (const event of response) events.push(event);
		const final = await response.result();

		expect(events).toHaveLength(1);
		expect(events[0]!.type).toBe("error");
		expect(final.stopReason).toBe("error");
		expect(final.errorMessage).toContain("HTTP 500");
		expect(final.errorMessage).toContain("server down");
	});

	it("finish_reason=content_filter 映射为 error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				sseResponse([
					sseEvent({ choices: [{ delta: {}, finish_reason: "content_filter" }] }),
					sseEvent("[DONE]"),
				]),
			),
		);
		const response = stream(model, context(), { apiKey: "k" });
		const events: AssistantMessageEvent[] = [];
		for await (const event of response) events.push(event);
		const final = await response.result();
		expect(final.stopReason).toBe("error");
		expect(final.errorMessage).toBe("Provider finish_reason: content_filter");
		expect(events.at(-1)!.type).toBe("error");
	});

	it("已 abort 的信号产出 aborted 结果", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => sseResponse([sseEvent({ choices: [{ delta: { content: "x" } }] })])),
		);
		const controller = new AbortController();
		controller.abort();
		const response = stream(model, context(), { apiKey: "k", signal: controller.signal });
		const final = await response.result();
		expect(final.stopReason).toBe("aborted");
	});

	it("HTTP 500 + maxRetries 时按 Retry-After 重试后成功，401 不重试", async () => {
		const okChunk = sseEvent({ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] });
		const retryFetch = vi
			.fn()
			.mockResolvedValueOnce(new Response("server down", { status: 500, headers: { "retry-after-ms": "1" } }))
			.mockResolvedValueOnce(sseResponse([okChunk, sseEvent("[DONE]")]));
		vi.stubGlobal("fetch", retryFetch);
		const response = stream(model, context(), { apiKey: "k", maxRetries: 1 });
		const final = await response.result();
		expect(final.stopReason).toBe("stop");
		expect(final.content).toEqual([{ type: "text", text: "ok" }]);
		expect(retryFetch).toHaveBeenCalledTimes(2);

		const unauthorizedFetch = vi.fn(async () => new Response("nope", { status: 401 }));
		vi.stubGlobal("fetch", unauthorizedFetch);
		const denied = stream(model, context(), { apiKey: "k", maxRetries: 3 });
		const deniedFinal = await denied.result();
		expect(deniedFinal.stopReason).toBe("error");
		expect(deniedFinal.errorMessage).toContain("HTTP 401");
		expect(unauthorizedFetch).toHaveBeenCalledTimes(1);
	});

	it("assistant toolCall 与 toolResult 的请求消息转换", async () => {
		const fetchMock = vi.fn(async () => sseResponse([sseEvent("[DONE]")]));
		vi.stubGlobal("fetch", fetchMock);
		const messages: Message[] = [
			{ role: "user", content: "read a.txt", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "reading" },
					{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
				],
				api: "openai-completions",
				provider: "openai",
				model: "gpt-test",
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "toolUse",
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: 3,
			},
		];
		const ctx = normalizeContext({ systemPrompt: "sys", messages });
		const response = stream(model, ctx, { apiKey: "k" });
		await response.result();

		const payload = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
		expect(payload.messages).toEqual([
			{ role: "system", content: "sys" },
			{ role: "user", content: "read a.txt" },
			{
				role: "assistant",
				content: "reading",
				tool_calls: [
					{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "file body" },
		]);
	});
});
