/**
 * M5 助手调用重试（步骤 5.2）：错误分类、指数退避、有界重试与 abort 归一化。
 */

import { describe, expect, it } from "vitest";
import type { AssistantMessage, Usage } from "../src/types.ts";
import { isRetryableAssistantError, retryAssistantCall, retryDelayMs } from "../src/utils/retry.ts";

const EMPTY_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "faux",
		provider: "faux",
		model: "faux-1",
		usage: EMPTY_USAGE,
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function errorMessage(errorMessage: string): AssistantMessage {
	return assistant({ content: [], stopReason: "error", errorMessage });
}

describe("isRetryableAssistantError（5.2）", () => {
	it("瞬态错误可重试，配额/账单/鉴权类错误不重试", () => {
		expect(isRetryableAssistantError(errorMessage("429 Too Many Requests"))).toBe(true);
		expect(isRetryableAssistantError(errorMessage("503 Service Unavailable: overloaded"))).toBe(true);
		expect(isRetryableAssistantError(errorMessage("fetch failed"))).toBe(true);
		expect(isRetryableAssistantError(errorMessage("stream ended without message_stop"))).toBe(true);
		expect(isRetryableAssistantError(errorMessage("401 Unauthorized"))).toBe(false);
		expect(isRetryableAssistantError(errorMessage("insufficient_quota: billing hard limit"))).toBe(false);
		// 非 error 状态不参与重试（length/aborted/成功响应都不重试）
		expect(isRetryableAssistantError(assistant({ stopReason: "stop" }))).toBe(false);
		expect(isRetryableAssistantError(assistant({ stopReason: "length" }))).toBe(false);
		expect(isRetryableAssistantError(assistant({ stopReason: "error" }))).toBe(false);
	});
});

describe("retryDelayMs（5.2）", () => {
	it("指数增长并受 maxAgentDelayMs 上限约束", () => {
		const policy = { baseDelayMs: 100, maxAgentDelayMs: 300 };
		expect(retryDelayMs(policy, 1)).toBe(100);
		expect(retryDelayMs(policy, 2)).toBe(200);
		expect(retryDelayMs(policy, 3)).toBe(300);
		// 未设置上限时默认 60 秒
		expect(retryDelayMs({ baseDelayMs: 1000 }, 10)).toBe(60_000);
		// 溢出到非安全整数时也收敛到上限
		expect(retryDelayMs({ baseDelayMs: Number.MAX_SAFE_INTEGER }, 100)).toBe(60_000);
	});
});

describe("retryAssistantCall（5.2）", () => {
	it("瞬态错误按策略重试，成功后返回最终响应", async () => {
		const responses = [errorMessage("overloaded"), errorMessage("429 rate limit"), assistant()];
		let calls = 0;
		const result = await retryAssistantCall(
			async () => responses[calls++]!,
			{ enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 5 },
			undefined,
		);
		expect(calls).toBe(3);
		expect(result.stopReason).toBe("stop");
	});

	it("不可重试错误与次数耗尽立即返回最终错误消息", async () => {
		let nonRetryableCalls = 0;
		const nonRetryable = await retryAssistantCall(
			async () => {
				nonRetryableCalls++;
				return errorMessage("401 Unauthorized");
			},
			{ enabled: true, maxRetries: 3, baseDelayMs: 1 },
			undefined,
		);
		expect(nonRetryableCalls).toBe(1);
		expect(nonRetryable.errorMessage).toBe("401 Unauthorized");

		let exhaustedCalls = 0;
		const exhausted = await retryAssistantCall(
			async () => {
				exhaustedCalls++;
				return errorMessage("overloaded");
			},
			{ enabled: true, maxRetries: 2, baseDelayMs: 1, maxAgentDelayMs: 2 },
			undefined,
		);
		expect(exhaustedCalls).toBe(3);
		expect(exhausted.errorMessage).toBe("overloaded");
	});

	it("policy 未启用时只调用一次", async () => {
		let calls = 0;
		const result = await retryAssistantCall(
			async () => {
				calls++;
				return errorMessage("overloaded");
			},
			{ enabled: false, maxRetries: 5, baseDelayMs: 1 },
			undefined,
		);
		expect(calls).toBe(1);
		expect(result.stopReason).toBe("error");
	});

	it("退避等待期间 abort 会归一化为 aborted 响应", async () => {
		const controller = new AbortController();
		let calls = 0;
		setTimeout(() => controller.abort(), 5);
		const result = await retryAssistantCall(
			async () => {
				calls++;
				return errorMessage("overloaded");
			},
			{ enabled: true, maxRetries: 3, baseDelayMs: 50, maxAgentDelayMs: 50 },
			controller.signal,
		);
		expect(calls).toBe(1);
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBeUndefined();
	});
});
