/**
 * M5 AgentSession 会话循环测试（步骤 5.2 / 5.4 / 5.6）。
 *
 * 覆盖：
 * - 手动压缩：compaction 条目落盘、上下文重建为摘要 + 保留尾部、compaction_start/end 事件、
 *   再次压缩报 Already compacted；
 * - 阈值自动压缩：响应用量跨过「窗口 - reserveTokens」后自动压缩，下一轮 prompt 使用摘要上下文；
 * - 溢出恢复：溢出错误先省略失败尝试、压缩后 continue 重试一次；二次溢出立即停止并报告失败；
 * - 重试：瞬态错误按策略退避后 continue，成功后清零计数；次数耗尽发出最终失败；确定性错误不重试；
 * - 压缩失败回退：摘要调用失败时保留错误响应、不写入 compaction、不再 continue（防死循环）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, type AgentMessage, type StreamFn } from "@mini-pi/agent";
import {
	createFauxCore,
	fauxAssistantMessage,
	type Model,
	type RetryPolicy,
	type TranscriptContext,
} from "@mini-pi/ai";
import { AgentSession, type AgentSessionEvent } from "../src/core/agent-session.ts";
import { type CompactionSettings } from "../src/core/compaction/compaction.ts";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function textOf(message: AgentMessage): string {
	if (message.role === "compactionSummary") return message.summary;
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

function requestText(context: TranscriptContext): string {
	return context.messages
		.map((message) => {
			if (typeof message.content === "string") return `${message.role}:${message.content}`;
			const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
			return `${message.role}:${text}`;
		})
		.join("|");
}

function createTestSession(config: {
	faux: ReturnType<typeof createFauxCore>;
	model?: Partial<Model<any>>;
	compaction?: Partial<CompactionSettings>;
	retry?: Partial<RetryPolicy>;
	captureRequests?: string[];
}) {
	const root = mkdtempSync(join(tmpdir(), "mini-pi-session-"));
	tempDirs.push(root);
	const sessionManager = SessionManager.create(join(root, "project"), join(root, "sessions"));
	const model: Model<any> = { ...config.faux.getModel(), ...config.model };
	const requestTexts = config.captureRequests;
	const streamFn: StreamFn = (requestModel, context, options) => {
		requestTexts?.push(requestText(context));
		return config.faux.stream(requestModel, context, options);
	};
	const agent = new Agent({
		initialState: { systemPrompt: "sys", model, tools: [], messages: [] },
		streamFn,
		convertToLlm,
		getApiKey: () => "test-key",
	});
	const events: AgentSessionEvent[] = [];
	const session = new AgentSession({
		agent,
		sessionManager,
		compaction: config.compaction,
		retry: config.retry,
	});
	session.subscribe((event) => events.push(event));
	return { session, agent, sessionManager, events, model };
}

function entriesSummary(sessionManager: SessionManager): string[] {
	return sessionManager.getEntries().map((entry) => (entry.type === "message" ? entry.message.role : entry.type));
}

describe("AgentSession 手动压缩（步骤 5.4 / 5.5）", () => {
	it("compact 生成摘要并落盘，活动上下文重建为摘要 + 保留尾部；再次压缩报错", async () => {
		const faux = createFauxCore();
		faux.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			fauxAssistantMessage("MANUAL SUMMARY"),
		]);
		const requests: string[] = [];
		const { session, agent, sessionManager, events } = createTestSession({
			faux,
			model: { contextWindow: 10000, maxTokens: 1000 },
			compaction: { reserveTokens: 9000, keepRecentTokens: 5 },
			retry: { maxRetries: 0 },
			captureRequests: requests,
		});

		await session.prompt("first question");
		await session.prompt("second question");
		expect(sessionManager.getEntries().map((entry) => (entry.type === "message" ? entry.message.role : entry.type))).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
		]);

		const result = await session.compact("keep key decisions");

		expect(result.summary).toBe("MANUAL SUMMARY");
		expect(result.details).toEqual({ readFiles: [], modifiedFiles: [] });
		expect(result.tokensBefore).toBeGreaterThan(0);
		// 保留区从第二个 user 开始：第一条 user/assistant 已被摘要
		const compactionEntry = sessionManager.getEntries().at(-1);
		expect(compactionEntry).toMatchObject({
			type: "compaction",
			summary: "MANUAL SUMMARY",
			firstKeptEntryId: sessionManager.getEntries()[3]!.id,
			tokensBefore: result.tokensBefore,
		});
		expect(compactionEntry?.type === "compaction" ? compactionEntry.systemMessage?.content : undefined).toBe("sys");

		const context = sessionManager.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
			"user",
			"assistant",
		]);
		expect(context.messages.map(textOf)).toEqual(["sys", "MANUAL SUMMARY", "second question", "second answer"]);
		expect(agent.state.messages.map(textOf)).toEqual(["sys", "MANUAL SUMMARY", "second question", "second answer"]);

		expect(events.filter((event) => event.type === "compaction_start")).toEqual([
			{ type: "compaction_start", reason: "manual" },
		]);
		const compactionEnd = events.find((event) => event.type === "compaction_end");
		expect(compactionEnd).toMatchObject({
			type: "compaction_end",
			reason: "manual",
			aborted: false,
			willRetry: false,
			result: { summary: "MANUAL SUMMARY" },
		});
		// 摘要请求带上了手动压缩的附加关注点
		expect(requests.at(-1)).toContain("Additional focus: keep key decisions");

		// 已压缩过且没有再追加消息：不能连续压缩两次
		await expect(session.compact()).rejects.toThrow("Already compacted");
		expect(events.at(-1)).toMatchObject({
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: "Compaction failed: Already compacted",
		});
	});
});

describe("AgentSession 自动压缩（步骤 5.6）", () => {
	it("阈值压缩：用量跨过阈值后自动摘要，下一轮 prompt 使用摘要上下文", async () => {
		const faux = createFauxCore();
		faux.setResponses([
			fauxAssistantMessage("reply one"),
			fauxAssistantMessage("reply two"),
			fauxAssistantMessage("THRESHOLD SUMMARY"),
			fauxAssistantMessage("reply three"),
		]);
		const requests: string[] = [];
		const { session, agent, sessionManager, events } = createTestSession({
			faux,
			model: { contextWindow: 2000, maxTokens: 500 },
			compaction: { reserveTokens: 1000, keepRecentTokens: 400 },
			retry: { maxRetries: 0 },
			captureRequests: requests,
		});

		await session.prompt("u1".repeat(500));
		expect(events.some((event) => event.type === "compaction_start")).toBe(false);

		await session.prompt("u2".repeat(1500));
		expect(events.filter((event) => event.type === "compaction_start")).toEqual([
			{ type: "compaction_start", reason: "threshold" },
		]);
		expect(events.find((event) => event.type === "compaction_end")).toMatchObject({
			type: "compaction_end",
			reason: "threshold",
			aborted: false,
			willRetry: false,
			result: { summary: "THRESHOLD SUMMARY" },
		});
		expect(sessionManager.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
			"user",
			"assistant",
		]);
		expect(entriesSummary(sessionManager)).toEqual(["system", "user", "assistant", "user", "assistant", "compaction"]);

		// 下一轮 prompt：Agent 的消息列表已被刷新为投影，convertToLlm 把摘要转成带前缀的 user 消息
		await session.prompt("third question");
		const thirdRequest = requests.at(-1)!;
		expect(thirdRequest).toContain(`user:${COMPACTION_SUMMARY_PREFIX}THRESHOLD SUMMARY${COMPACTION_SUMMARY_SUFFIX}`);
		expect(thirdRequest).toContain("third question");
		expect(thirdRequest).not.toContain("u1".repeat(20));
		expect(sessionManager.buildSessionContext().messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(agent.state.messages.at(-1)?.role).toBe("assistant");
	});

	it("溢出恢复：省略失败尝试、压缩后 continue 重试一次；二次溢出立即停止不循环", async () => {
		const overflowError = fauxAssistantMessage([], {
			stopReason: "error",
			errorMessage: "prompt is too long: 1200 tokens > 1000",
		});

		// 第一次溢出：压缩后重试成功
		const fauxOnce = createFauxCore();
		fauxOnce.setResponses([
			fauxAssistantMessage("ok"),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "prompt is too long: 1200 tokens > 1000" }),
			fauxAssistantMessage("OVERFLOW SUMMARY"),
			fauxAssistantMessage("recovered answer"),
		]);
		const once = createTestSession({
			faux: fauxOnce,
			model: { contextWindow: 1000, maxTokens: 100 },
			compaction: { reserveTokens: 900, keepRecentTokens: 1 },
			retry: { maxRetries: 0 },
		});
		await once.session.prompt("hi");
		await once.session.prompt("second question");

		expect(fauxOnce.state.callCount).toBe(4);
		expect(entriesSummary(once.sessionManager)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"context_edit",
			"compaction",
			"assistant",
		]);
		expect(once.sessionManager.buildSessionContext().messages.map(textOf)).toEqual([
			"sys",
			"OVERFLOW SUMMARY",
			"second question",
			"recovered answer",
		]);
		expect(once.events.filter((event) => event.type === "compaction_start")).toEqual([
			{ type: "compaction_start", reason: "overflow" },
		]);
		expect(once.events.find((event) => event.type === "compaction_end")).toMatchObject({
			type: "compaction_end",
			reason: "overflow",
			willRetry: true,
			result: { summary: "OVERFLOW SUMMARY" },
		});

		// 第二次溢出（恢复后的重试仍溢出）：不再压缩，直接报告失败。
		// faux 脚本在运行前构造，时间戳默认早于压缩条目；显式给一个晚于压缩的时间戳，
		// 模拟真实响应发生在压缩之后。
		const fauxTwice = createFauxCore();
		fauxTwice.setResponses([
			fauxAssistantMessage("ok"),
			overflowError,
			fauxAssistantMessage("OVERFLOW SUMMARY"),
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: "prompt is too long: 1200 tokens > 1000",
				timestamp: Date.now() + 60_000,
			}),
		]);
		const twice = createTestSession({
			faux: fauxTwice,
			model: { contextWindow: 1000, maxTokens: 100 },
			compaction: { reserveTokens: 900, keepRecentTokens: 1 },
			retry: { maxRetries: 0 },
		});
		await twice.session.prompt("hi");
		await twice.session.prompt("second question");

		expect(fauxTwice.state.callCount).toBe(4);
		expect(twice.events.filter((event) => event.type === "compaction_start")).toHaveLength(1);
		const endEvents = twice.events.filter((event) => event.type === "compaction_end");
		expect(endEvents).toHaveLength(2);
		expect(endEvents[1]).toMatchObject({
			type: "compaction_end",
			reason: "overflow",
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage:
				"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		});
		expect(twice.agent.state.errorMessage).toBe("prompt is too long: 1200 tokens > 1000");

		// 压缩本身失败：保留失败尝试的省略，不写 compaction，不再 continue
		const fauxFail = createFauxCore();
		fauxFail.setResponses([
			fauxAssistantMessage("ok"),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "prompt is too long" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "summary service down" }),
		]);
		const failed = createTestSession({
			faux: fauxFail,
			model: { contextWindow: 1000, maxTokens: 100 },
			compaction: { reserveTokens: 900, keepRecentTokens: 1 },
			retry: { maxRetries: 0 },
		});
		await failed.session.prompt("hi");
		await failed.session.prompt("second question");

		expect(fauxFail.state.callCount).toBe(3);
		expect(entriesSummary(failed.sessionManager)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"context_edit",
		]);
		expect(failed.events.at(-1)).toMatchObject({
			type: "compaction_end",
			reason: "overflow",
			result: undefined,
			willRetry: false,
			errorMessage: "Context overflow recovery failed: Summarization failed: summary service down",
		});
		expect(failed.sessionManager.buildSessionContext().messages.map(textOf)).toEqual([
			"sys",
			"hi",
			"ok",
			"second question",
		]);
	});
});

describe("AgentSession 重试（步骤 5.2）", () => {
	it("瞬态错误按退避重试并省略失败尝试，成功后清零计数", async () => {
		const faux = createFauxCore();
		faux.setResponses([
			fauxAssistantMessage("partial answer", { stopReason: "error", errorMessage: "overloaded" }),
			fauxAssistantMessage("recovered"),
		]);
		const { session, agent, sessionManager, events } = createTestSession({
			faux,
			model: { contextWindow: 128000, maxTokens: 4096 },
			retry: { maxRetries: 2, baseDelayMs: 1 },
		});

		await session.prompt("hello");

		expect(faux.state.callCount).toBe(2);
		expect(events.filter((event) => event.type === "auto_retry_start")).toEqual([
			{ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 1, errorMessage: "overloaded" },
		]);
		expect(events.filter((event) => event.type === "auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: true, attempt: 1 },
		]);
		// 第一次运行的 agent_end 预告会重试，恢复后的 agent_end 不再重试
		const agentEnds = events.filter((event) => event.type === "agent_end");
		expect(agentEnds.map((event) => (event.type === "agent_end" ? event.willRetry : false))).toEqual([true, false]);
		expect(entriesSummary(sessionManager)).toEqual(["system", "user", "assistant", "context_edit", "assistant"]);
		expect(sessionManager.buildSessionContext().messages.map(textOf)).toEqual(["sys", "hello", "recovered"]);
		expect(agent.state.messages.map(textOf)).toEqual(["sys", "hello", "recovered"]);
		expect(agent.state.errorMessage).toBeUndefined();
	});

	it("重试次数耗尽发出最终失败；确定性错误不重试", async () => {
		const faux = createFauxCore();
		faux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded" }),
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "overloaded" }),
		]);
		const exhausted = createTestSession({
			faux,
			model: { contextWindow: 128000, maxTokens: 4096 },
			retry: { maxRetries: 1, baseDelayMs: 0 },
		});
		await exhausted.session.prompt("hello");

		expect(faux.state.callCount).toBe(2);
		expect(exhausted.events.filter((event) => event.type === "auto_retry_start")).toHaveLength(1);
		expect(exhausted.events.filter((event) => event.type === "auto_retry_end")).toEqual([
			{ type: "auto_retry_end", success: false, attempt: 1, finalError: "overloaded" },
		]);
		expect(exhausted.agent.state.errorMessage).toBe("overloaded");
		expect(exhausted.agent.state.messages.at(-1)?.role).toBe("assistant");

		const authFaux = createFauxCore();
		authFaux.setResponses([
			fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 invalid api key" }),
			fauxAssistantMessage("should not be consumed"),
		]);
		const nonRetryable = createTestSession({
			faux: authFaux,
			model: { contextWindow: 128000, maxTokens: 4096 },
			retry: { maxRetries: 2, baseDelayMs: 0 },
		});
		await nonRetryable.session.prompt("hello");

		expect(authFaux.state.callCount).toBe(1);
		expect(nonRetryable.events.some((event) => event.type === "auto_retry_start")).toBe(false);
		expect(nonRetryable.events.some((event) => event.type === "auto_retry_end")).toBe(false);
		expect(nonRetryable.agent.state.errorMessage).toBe("401 invalid api key");
	});
});

