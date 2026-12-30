/**
 * M5 扩展消息与 convertToLlm 测试（步骤 5.1）。
 *
 * 覆盖：compactionSummary 转成带固定前后缀的 user 消息；标准角色消息原样保留。
 */

import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@mini-pi/agent";
import type { AssistantMessage, SystemMessage, ToolResultMessage, UserMessage } from "@mini-pi/ai";
import {
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	convertToLlm,
	createCompactionSummaryMessage,
} from "../src/core/messages.ts";

const systemMessage: SystemMessage = { role: "system", content: "sys", timestamp: 1 };
const userMessage: UserMessage = { role: "user", content: "hello", timestamp: 2 };
const assistantMessage: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "hi" }],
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
	timestamp: 3,
};
const toolResultMessage: ToolResultMessage = {
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "read",
	content: [{ type: "text", text: "file content" }],
	isError: false,
	timestamp: 4,
};

describe("convertToLlm（步骤 5.1）", () => {
	it("compactionSummary 转成带固定前后缀的 user 消息，标准角色原样保留", () => {
		const summary = createCompactionSummaryMessage("## Goal\nfinish M5", 1234, "2025-01-01T00:00:00Z");
		const messages: AgentMessage[] = [systemMessage, userMessage, assistantMessage, toolResultMessage, summary];

		const llmMessages = convertToLlm(messages);

		expect(llmMessages).toHaveLength(5);
		expect(llmMessages[0]).toBe(systemMessage);
		expect(llmMessages[1]).toBe(userMessage);
		expect(llmMessages[2]).toBe(assistantMessage);
		expect(llmMessages[3]).toBe(toolResultMessage);
		expect(llmMessages[4]).toEqual({
			role: "user",
			content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + "## Goal\nfinish M5" + COMPACTION_SUMMARY_SUFFIX }],
			timestamp: new Date("2025-01-01T00:00:00Z").getTime(),
		});
	});
});
