/**
 * agent 测试共用夹具：消息 / 模型构造与标准消息过滤。
 * 形状与原仓库 `packages/agent/test/agent-loop.test.ts` 顶部的辅助函数一致，
 * 这样测试断言可以直接和原仓库对照。
 */

import type { AssistantMessage, Message, Model, UserMessage } from "@mini-pi/ai";
import type { AgentMessage } from "../src/index.ts";

/** 空 usage（结构按原仓库，cache / cost 固定为 0）。 */
export function createUsage() {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** 测试用模型；具体 provider 值不影响 agent loop，只用于断言透传。 */
export function createModel(): Model<"openai-responses"> {
	return {
		id: "mock",
		name: "mock",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 2048,
	};
}

/** 构造一条助手消息。 */
export function createAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage: createUsage(),
		stopReason,
		timestamp: Date.now(),
	};
}

/** 构造一条用户消息。 */
export function createUserMessage(text: string): UserMessage {
	return {
		role: "user",
		content: text,
		timestamp: Date.now(),
	};
}

/**
 * 原仓库测试里的 identityConverter：只把标准角色消息交给模型。
 * Agent 默认的 defaultConvertToLlm 也做同样的过滤。
 */
export function identityConverter(messages: AgentMessage[]): Message[] {
	return messages.filter(
		(message) =>
			message.role === "system" ||
			message.role === "user" ||
			message.role === "assistant" ||
			message.role === "toolResult",
	) as Message[];
}
