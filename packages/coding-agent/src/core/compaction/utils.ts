/**
 * 压缩摘要共用的工具函数（对应原仓库 `core/compaction/utils.ts` 的 M5 子集）。
 *
 * 三部分：
 * - 文件操作收集：从对话里的 read/write/edit 工具调用与上一次压缩的 details 汇总读写过的文件；
 * - 对话序列化：把待摘要的消息压成文本（省略 thinking、截断过长的工具结果）；
 * - 摘要系统提示词。
 *
 * 与原仓库的差异：工具结果消息没有嵌套调用记录（nestedCalls 属于 codemode，非主线），
 * 因此 extractFileOpsFromMessage 只扫描 assistant 的 toolCall 块。
 */

import type { AgentMessage } from "@mini-pi/agent";
import { contentText, type Message } from "@mini-pi/ai";
import { sliceHead } from "../tools/truncate.ts";

/** 一次压缩期间收集到的文件操作集合（按工具种类分开）。 */
export interface FileOperations {
	read: Set<string>;
	written: Set<string>;
	edited: Set<string>;
}

export function createFileOps(): FileOperations {
	return {
		read: new Set(),
		written: new Set(),
		edited: new Set(),
	};
}

/** 从 assistant 消息的 toolCall 块里收集 read / write / edit 的文件路径。 */
export function extractFileOpsFromMessage(message: AgentMessage, fileOps: FileOperations): void {
	if (message.role !== "assistant") return;
	for (const block of message.content) {
		if (block.type !== "toolCall") continue;
		addFileOp(block.name, block.arguments as Record<string, unknown> | undefined, fileOps);
	}
}

function addFileOp(toolName: string, args: Record<string, unknown> | undefined, fileOps: FileOperations): void {
	const path = typeof args?.path === "string" ? args.path : undefined;
	if (!path) return;
	switch (toolName) {
		case "read":
			fileOps.read.add(path);
			break;
		case "write":
			fileOps.written.add(path);
			break;
		case "edit":
			fileOps.edited.add(path);
			break;
	}
}

/**
 * 把文件操作收敛成两个有序列表：
 * - readFiles：只读过、没改过的文件；
 * - modifiedFiles：写过或改过的文件（读也算不上只读）。
 */
export function computeFileLists(fileOps: FileOperations): { readFiles: string[]; modifiedFiles: string[] } {
	const modified = new Set([...fileOps.edited, ...fileOps.written]);
	const readOnly = [...fileOps.read].filter((file) => !modified.has(file)).sort();
	const modifiedFiles = [...modified].sort();
	return { readFiles: readOnly, modifiedFiles };
}

/** 把读写文件列表格式化成摘要末尾的 XML 标签；两个列表都为空时返回空串。 */
export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
	const sections: string[] = [];
	if (readFiles.length > 0) {
		sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
	}
	if (modifiedFiles.length > 0) {
		sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
	}
	if (sections.length === 0) return "";
	return `\n\n${sections.join("\n\n")}`;
}

/** 单条工具结果在序列化文本中的最大字符数；完整内容对摘要没有必要。 */
const TOOL_RESULT_MAX_CHARS = 2000;

/** 截断文本到最多 maxChars 个字符，保留开头并标注省略了多少字符。 */
function truncateForSummary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const truncatedChars = text.length - maxChars;
	return `${sliceHead(text, maxChars)}\n\n[... ${truncatedChars} more characters truncated]`;
}

/**
 * 把待摘要消息序列化成一段对话文本。
 * 模型看到的是「一段对话记录」而不是待续写的上下文，因此用 [User] / [Assistant] 等标签包裹。
 * thinking 块被省略：它既不是必要的记录，也可能让摘要请求比被摘要的上下文还大。
 */
export function serializeConversation(messages: Message[]): string {
	const parts: string[] = [];

	for (const msg of messages) {
		if (msg.role === "user") {
			const content = contentText(msg.content, "");
			if (content) parts.push(`[User]: ${content}`);
		} else if (msg.role === "assistant") {
			const toolCalls: string[] = [];

			for (const block of msg.content) {
				if (block.type === "toolCall") {
					const args = block.arguments as Record<string, unknown>;
					const argsStr = Object.entries(args)
						.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
						.join(", ");
					toolCalls.push(`${block.name}(${argsStr})`);
				}
			}

			if (msg.content.some((block) => block.type === "text")) {
				parts.push(`[Assistant]: ${contentText(msg.content)}`);
			}
			if (toolCalls.length > 0) {
				parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			}
		} else if (msg.role === "toolResult") {
			const content = contentText(msg.content, "");
			if (content) {
				parts.push(`[Tool result]: ${truncateForSummary(content, TOOL_RESULT_MAX_CHARS)}`);
			}
		}
	}

	return parts.join("\n\n");
}

/** 摘要请求使用的系统提示：要求只输出结构化摘要，不要继续对话。 */
export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;
