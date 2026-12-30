/**
 * M5 上下文压缩纯逻辑测试（步骤 5.3 / 5.4）。
 *
 * 覆盖：
 * - token 估算与阈值判断（calculateContextTokens / estimateContextTokens / shouldCompact）；
 * - prepareCompaction：切点不落在 toolResult、尾随超长工具结果切到 assistant 工具调用、
 *   拆分 turn（turnStartIndex / turnPrefixMessages）、增量压缩的 previousSummary 与文件操作继承；
 * - compact：对话序列化（省略 thinking、截断超长工具结果）、自定义指令、增量更新提示、
 *   拆分 turn 摘要合并、文件列表追加、摘要失败（error / length / 调工具）报错。
 */

import { describe, expect, it } from "vitest";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@mini-pi/ai";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@mini-pi/ai";
import type { AgentMessage, StreamFn } from "@mini-pi/agent";
import { compact, calculateContextTokens, estimateContextTokens, prepareCompaction, shouldCompact, type CompactionSettings } from "../src/core/compaction/compaction.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

const usage = (overrides: Partial<AssistantMessage["usage"]> = {}): AssistantMessage["usage"] => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	...overrides,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

function userMessage(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: 1 };
}

function assistantMessage(
	content: AssistantMessage["content"],
	options: { stopReason?: AssistantMessage["stopReason"]; usage?: Partial<AssistantMessage["usage"]> } = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: usage(options.usage),
		stopReason: options.stopReason ?? "stop",
		timestamp: 2,
	};
}

function toolResultMessage(toolCallId: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

function systemEntry(id: string, content: string, parentId: string | null = null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2025-01-01T00:00:00Z",
		message: { role: "system", content, timestamp: 0 },
	};
}

function entry(id: string, parentId: string | null, message: UserMessage | AssistantMessage | ToolResultMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2025-01-01T00:00:00Z", message };
}

function chain(entries: SessionEntry[]): SessionEntry[] {
	return entries;
}

function settings(overrides: Partial<CompactionSettings> = {}): CompactionSettings {
	return { enabled: true, reserveTokens: 1000, keepRecentTokens: 20, ...overrides };
}

/** 捕获摘要请求的 user 文本（serializeConversation 的序列化结果与提示词）。 */
function capturingStream(faux: ReturnType<typeof createFauxCore>): { streamFn: StreamFn; prompts: string[] } {
	const prompts: string[] = [];
	const streamFn: StreamFn = (model, context, options) => {
		const user = context.messages.find((message) => message.role === "user");
		const text =
			user && user.role === "user"
				? typeof user.content === "string"
					? user.content
					: user.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
				: "";
		prompts.push(text);
		return faux.stream(model, context, options);
	};
	return { streamFn, prompts };
}

function firstMessageText(message: AgentMessage): string {
	if (message.role === "compactionSummary") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

describe("M5 token 估算与阈值（步骤 5.3 / 5.6）", () => {
	it("calculateContextTokens 优先 totalTokens，缺失时累加各分量", () => {
		expect(calculateContextTokens(usage({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 0 }))).toBe(10);
		expect(calculateContextTokens(usage({ input: 1, output: 2, totalTokens: 99 }))).toBe(99);
	});

	it("shouldCompact 在上下文超过「窗口 - 预留」时触发，disabled 永不触发", () => {
		expect(shouldCompact(901, 1000, settings({ reserveTokens: 100 }))).toBe(true);
		expect(shouldCompact(900, 1000, settings({ reserveTokens: 100 }))).toBe(false);
		expect(shouldCompact(5000, 1000, settings({ enabled: false }))).toBe(false);
	});

	it("estimateContextTokens 以最近有效 usage 加尾部估算为准，跳过 error/aborted/零用量", () => {
		const messages = [
			userMessage("12345678"), // 2 tokens
			assistantMessage([{ type: "text", text: "ok" }], { usage: { totalTokens: 100 } }),
			assistantMessage([], { stopReason: "error", usage: { totalTokens: 999 } }),
			userMessage("abcd"), // 1 token
			toolResultMessage("c1", "1234"), // 1 token
		];
		const estimate = estimateContextTokens(messages);
		expect(estimate.lastUsageIndex).toBe(1);
		expect(estimate.tokens).toBe(100 + 1 + 1);

		const pure = estimateContextTokens([userMessage("12345678"), toolResultMessage("c1", "1234")]);
		expect(pure.lastUsageIndex).toBeNull();
		expect(pure.tokens).toBe(2 + 1);
	});
});

describe("prepareCompaction 切点规则（步骤 5.4）", () => {
	it("切点绝不落在 toolResult 上：超长工具结果触发切点时保留其后的 user 消息", () => {
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("u1")),
			entry("a1", "u1", assistantMessage([{ type: "text", text: "a1" }])),
			entry("u2", "a1", userMessage("u2")),
			entry(
				"a2",
				"u2",
				assistantMessage([fauxToolCall("read", { path: "a.ts" }, "call-1")]),
			),
			entry("tr", "a2", toolResultMessage("call-1", "x".repeat(4000))),
			entry("u3", "tr", userMessage("u3")),
			entry("a3", "u3", assistantMessage([{ type: "text", text: "a3" }])),
		]);

		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 100 }));
		expect(preparation).toBeDefined();
		expect(preparation!.firstKeptEntryId).toBe("u3");
		expect(preparation!.isSplitTurn).toBe(false);
		expect(preparation!.turnPrefixMessages).toEqual([]);
		expect(preparation!.messagesToSummarize.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"assistant",
			"toolResult",
		]);
	});

	it("尾随 toolResult 自身超预算：切到发起调用的 assistant，并拆出所在 turn 的前缀", () => {
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u0", "s", userMessage("u0")),
			entry("a0", "u0", assistantMessage([{ type: "text", text: "a0" }])),
			entry("u1", "a0", userMessage("u1")),
			entry("a1", "u1", assistantMessage([fauxToolCall("read", { path: "a.ts" }, "call-1")])),
			entry("tr", "a1", toolResultMessage("call-1", "x".repeat(4000))),
		]);

		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 100 }));
		expect(preparation).toBeDefined();
		// 尾部没有更靠后的合法切点，退回到 assistant 工具调用，toolResult 跟在它后面一起保留
		expect(preparation!.firstKeptEntryId).toBe("a1");
		expect(preparation!.isSplitTurn).toBe(true);
		// 第一轮历史被摘要；当前 turn 切点之前只有开头的 user 消息
		expect(preparation!.messagesToSummarize.map(firstMessageText)).toEqual(["u0", "a0"]);
		expect(preparation!.turnPrefixMessages.map(firstMessageText)).toEqual(["u1"]);
	});

	it("增量压缩：识别上次摘要、继承文件列表，第二次切点落在新 user 消息上不拆 turn", () => {
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("u1")),
			entry("a1", "u1", assistantMessage([{ type: "text", text: "ok" }])),
			{
				type: "compaction",
				id: "c1",
				parentId: "a1",
				timestamp: "2025-01-01T00:00:01Z",
				summary: "OLD",
				firstKeptEntryId: "u1",
				tokensBefore: 10,
				details: { readFiles: ["old.ts"], modifiedFiles: ["mod.ts"] },
			},
			entry("u2", "c1", userMessage("u2".repeat(200))),
			entry("a2", "u2", assistantMessage([fauxToolCall("edit", { path: "new.ts" }, "call-2")])),
			entry("u3", "a2", userMessage("u3".repeat(50))),
			entry("a3", "u3", assistantMessage([{ type: "text", text: "ok" }])),
		]);

		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 20 }));
		expect(preparation).toBeDefined();
		expect(preparation!.previousSummary).toBe("OLD");
		expect(preparation!.firstKeptEntryId).toBe("u3");
		expect(preparation!.isSplitTurn).toBe(false);
		expect(preparation!.messagesToSummarize.length).toBe(4);
		expect(preparation!.tokensBefore).toBeGreaterThan(0);
		expect([...preparation!.fileOps.read]).toEqual(["old.ts"]);
		expect([...preparation!.fileOps.edited].sort()).toEqual(["mod.ts", "new.ts"]);
		expect(preparation!.fileOps.written.size).toBe(0);
	});

	it("没有可摘要内容或最后一条已是 compaction 时返回 undefined", () => {
		const onlySystemAndUser = chain([systemEntry("s", "sys"), entry("u1", "s", userMessage("hi"))]);
		expect(prepareCompaction(onlySystemAndUser, settings({ keepRecentTokens: 1 }))).toBeUndefined();

		const alreadyCompacted = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("hi")),
			{
				type: "compaction",
				id: "c1",
				parentId: "u1",
				timestamp: "2025-01-01T00:00:01Z",
				summary: "DONE",
				firstKeptEntryId: "u1",
				tokensBefore: 1,
			},
		]);
		expect(prepareCompaction(alreadyCompacted, settings())).toBeUndefined();
	});
});

describe("compact 摘要生成（步骤 5.4）", () => {
	it("增量压缩：序列化省略 thinking、截断超长工具结果、追加自定义指令与 previousSummary，并合并拆分 turn", async () => {
		// 第一轮带 thinking 与工具结果；第二轮切在 assistant 中间形成 split turn
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("first question")),
			entry(
				"a1",
				"u1",
				assistantMessage([
					{ type: "thinking", thinking: "SECRET THINKING" },
					{ type: "text", text: "answer one" },
					fauxToolCall("read", { path: "a.ts" }, "call-1"),
				]),
			),
			entry("tr", "a1", toolResultMessage("call-1", "A".repeat(2500))),
			entry("u2", "tr", userMessage("second question")),
			entry("a2", "u2", assistantMessage([{ type: "text", text: "partial answer" }])),
		]);
		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 1 }));
		expect(preparation).toBeDefined();
		expect(preparation!.isSplitTurn).toBe(true);
		expect(preparation!.messagesToSummarize.map((message) => message.role)).toEqual([
			"user",
			"assistant",
			"toolResult",
		]);
		expect(firstMessageText(preparation!.messagesToSummarize[0]!)).toBe("first question");
		expect(preparation!.turnPrefixMessages.map(firstMessageText)).toEqual(["second question"]);

		const faux = createFauxCore();
		faux.setResponses([fauxAssistantMessage("history summary text"), fauxAssistantMessage("turn prefix text")]);
		const { streamFn, prompts } = capturingStream(faux);

		const result = await compact(preparation!, faux.getModel(), undefined, "focus on files", undefined, streamFn, undefined);

		expect(result.summary).toBe(
			"history summary text\n\n---\n\n**Turn Context (split turn):**\n\nturn prefix text\n\n<read-files>\na.ts\n</read-files>",
		);
		expect(result.firstKeptEntryId).toBe(preparation!.firstKeptEntryId);
		expect(result.tokensBefore).toBe(preparation!.tokensBefore);
		expect(result.details).toEqual({ readFiles: ["a.ts"], modifiedFiles: [] });

		expect(prompts).toHaveLength(2);
		expect(prompts[0]).toContain("<conversation>");
		expect(prompts[0]).toContain("[User]: first question");
		expect(prompts[0]).toContain("[Assistant]: answer one");
		expect(prompts[0]).toContain('[Assistant tool calls]: read(path="a.ts")');
		expect(prompts[0]).toContain("[Tool result]: " + "A".repeat(2000));
		expect(prompts[0]).toContain("[... 500 more characters truncated]");
		expect(prompts[0]).not.toContain("SECRET THINKING");
		expect(prompts[0]).toContain("Additional focus: focus on files");
		expect(prompts[1]).toContain("# Conversation");
		expect(prompts[1]).toContain("## Original Request");
		expect(prompts[1]).toContain("second question");
	});

	it("非拆分 turn：使用增量更新提示（previous-summary）并附加读写文件列表", async () => {
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("u1")),
			entry("a1", "u1", assistantMessage([{ type: "text", text: "ok" }])),
			{
				type: "compaction",
				id: "c1",
				parentId: "a1",
				timestamp: "2025-01-01T00:00:01Z",
				summary: "OLD",
				firstKeptEntryId: "u1",
				tokensBefore: 10,
				details: { readFiles: ["old.ts"], modifiedFiles: ["mod.ts"] },
			},
			entry("u2", "c1", userMessage("u2".repeat(200))),
			entry("a2", "u2", assistantMessage([fauxToolCall("edit", { path: "new.ts" }, "call-2")])),
			entry("u3", "a2", userMessage("u3".repeat(50))),
			entry("a3", "u3", assistantMessage([{ type: "text", text: "ok" }])),
		]);
		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 20 }))!;
		const faux = createFauxCore();
		faux.setResponses([fauxAssistantMessage("UPDATED SUMMARY")]);
		const { streamFn, prompts } = capturingStream(faux);

		const result = await compact(preparation, faux.getModel(), "unused-key", "focus on tests", undefined, streamFn, undefined);

		expect(result.summary).toBe(
			"UPDATED SUMMARY\n\n<read-files>\nold.ts\n</read-files>\n\n<modified-files>\nmod.ts\nnew.ts\n</modified-files>",
		);
		expect(result.details).toEqual({ readFiles: ["old.ts"], modifiedFiles: ["mod.ts", "new.ts"] });
		expect(result.firstKeptEntryId).toBe("u3");
		expect(prompts).toHaveLength(1);
		expect(prompts[0]).toContain("<previous-summary>\nOLD\n</previous-summary>");
		expect(prompts[0]).toContain("Additional focus: focus on tests");
		expect(prompts[0]).toContain('[Assistant tool calls]: edit(path="new.ts")');
	});

	it("摘要响应为 error / length 或尝试调用工具时抛错", async () => {
		const entries = chain([
			systemEntry("s", "sys"),
			entry("u1", "s", userMessage("u1".repeat(100))),
			entry("a1", "u1", assistantMessage([{ type: "text", text: "ok" }])),
			entry("u2", "a1", userMessage("u2".repeat(100))),
			entry("a2", "u2", assistantMessage([{ type: "text", text: "ok" }])),
		]);
		const preparation = prepareCompaction(entries, settings({ keepRecentTokens: 10 }))!;
		const faux = createFauxCore();

		faux.setResponses([fauxAssistantMessage("partial", { stopReason: "length" })]);
		await expect(compact(preparation, faux.getModel(), undefined, undefined, undefined, faux.stream, undefined)).rejects.toThrow(
			"Summarization failed: generation hit the token cap and the summary is incomplete",
		);

		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
		await expect(compact(preparation, faux.getModel(), undefined, undefined, undefined, faux.stream, undefined)).rejects.toThrow(
			"Summarization failed: boom",
		);

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "a.ts" }, "call-1")], { stopReason: "toolUse" }),
		]);
		await expect(compact(preparation, faux.getModel(), undefined, undefined, undefined, faux.stream, undefined)).rejects.toThrow(
			"Summarization attempted to call a tool",
		);
	});
});
