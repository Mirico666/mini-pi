/**
 * Coding Agent 扩展消息与 convertToLlm（对应原仓库 `packages/coding-agent/src/core/messages.ts` 的 M5 子集）。
 *
 * 当前只新增一种扩展消息：compactionSummary（上下文压缩后替代旧对话的摘要）。
 * 它不进入模型原生消息类型，而是由 convertToLlm 转成一条带 <summary> 包装的 user 消息。
 *
 * 推迟到 M6/扩展阶段：bashExecution / custom / branchSummary 消息类型与对应转换
 * （当前 CLI 主流程没有 `!` 命令、扩展注入和分支摘要）。
 */

import type { AgentMessage } from "@mini-pi/agent";
import type { Message } from "@mini-pi/ai";

/** 压缩摘要消息在发给模型时的前缀：明确告诉模型这是对之前对话的摘要，而不是新指令。 */
export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

/** 压缩摘要消息：tokensBefore 只用于展示/调试，不发送给模型。 */
export interface CompactionSummaryMessage {
	role: "compactionSummary";
	summary: string;
	tokensBefore: number;
	timestamp: number;
}

declare module "@mini-pi/agent" {
	interface CustomAgentMessages {
		compactionSummary: CompactionSummaryMessage;
	}
}

export function createCompactionSummaryMessage(
	summary: string,
	tokensBefore: number,
	timestamp: string,
): CompactionSummaryMessage {
	return {
		role: "compactionSummary",
		summary,
		tokensBefore,
		timestamp: new Date(timestamp).getTime(),
	};
}

/**
 * 把 AgentMessage（含 compactionSummary 等扩展消息）转换成模型可接受的 Message。
 *
 * - compactionSummary → 带固定前后缀的 user 消息；
 * - system / user / assistant / toolResult 原样保留。
 *
 * 约定：不得抛出异常；无法识别的扩展消息被过滤掉。
 */
export function convertToLlm(messages: AgentMessage[]): Message[] {
	return messages
		.map((message): Message | undefined => {
			switch (message.role) {
				case "compactionSummary":
					return {
						role: "user",
						content: [
							{ type: "text", text: COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX },
						],
						timestamp: message.timestamp,
					};
				case "system":
				case "user":
				case "assistant":
				case "toolResult":
					return message;
				default:
					return undefined;
			}
		})
		.filter((message): message is Message => message !== undefined);
}
