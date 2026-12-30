/**
 * M5 上下文溢出识别（步骤 5.3）：错误文本、静默溢出、length 截断型溢出与可恢复 length。
 */

import { describe, expect, it } from "vitest";
import type { AssistantMessage, Usage } from "../src/types.ts";
import { isContextOverflow, isRecoverableLength } from "../src/utils/overflow.ts";

function usage(input: number, output: number, cacheRead = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite: 0,
		totalTokens: input + output + cacheRead,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function message(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-test",
		usage: usage(10, 2),
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

describe("isContextOverflow（5.3）", () => {
	it("识别各家溢出报错文本，并排除限流类错误", () => {
		const error = (errorMessage: string, provider = "openai") =>
			message({ stopReason: "error", errorMessage, provider });

		expect(isContextOverflow(error("prompt is too long: 213462 tokens > 200000 maximum"))).toBe(true);
		expect(isContextOverflow(error("Your input exceeds the context window of this model"))).toBe(true);
		expect(isContextOverflow(error("Input length (265330) exceeds model's maximum context length (262144)."))).toBe(true);
		expect(isContextOverflow(error("400 status code (no body)", "cerebras"))).toBe(true);

		// 限流与配额不是溢出
		expect(isContextOverflow(error("429 rate limit exceeded"))).toBe(false);
		expect(isContextOverflow(error("Throttling error: Too many tokens, please wait"))).toBe(false);
		expect(isContextOverflow(error("401 Unauthorized"))).toBe(false);
		// 成功响应不被文本规则误伤
		expect(isContextOverflow(message())).toBe(false);
	});

	it("静默溢出：成功返回但输入超过 contextWindow", () => {
		const silent = message({ usage: usage(150, 5, 10) });
		expect(isContextOverflow(silent)).toBe(false);
		expect(isContextOverflow(silent, 100)).toBe(true);
		expect(isContextOverflow(message({ usage: usage(50, 5) }), 100)).toBe(false);
	});

	it("length 截断型溢出：输出为 0 且输入占满窗口", () => {
		const truncated = message({ stopReason: "length", usage: usage(99, 0, 1) });
		expect(isContextOverflow(truncated, 100)).toBe(true);
		expect(isContextOverflow(message({ stopReason: "length", usage: usage(99, 0) }), 200)).toBe(false);
		// 有正常输出时不视为截断型溢出
		expect(isContextOverflow(message({ stopReason: "length", usage: usage(100, 10) }), 100)).toBe(false);
	});
});

describe("isRecoverableLength（5.3）", () => {
	it("仅当 length 截断且输出低于期望上限时可恢复", () => {
		expect(isRecoverableLength(message({ stopReason: "length", usage: usage(100, 20) }), 100)).toBe(true);
		expect(isRecoverableLength(message({ stopReason: "length", usage: usage(100, 100) }), 100)).toBe(false);
		expect(isRecoverableLength(message({ stopReason: "length", usage: usage(100, 20) }), 0)).toBe(false);
		expect(isRecoverableLength(message({ stopReason: "stop", usage: usage(100, 20) }), 100)).toBe(false);
	});
});
