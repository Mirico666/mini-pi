/**
 * 消息内容文本化辅助（对应原仓库 `packages/ai/src/utils/text.ts` 的子集）。
 *
 * 为什么需要：system 消息的 content 既可以是一段字符串，也可以是内容块数组；
 * 工具结果可含图片块；回放 transcript 与估算 usage 时都需要只提取文本块。
 * 原仓库的 renderSystemMessageUpdate / ownedSlice 只有真实 provider 适配器使用，M2 暂不需要。
 */

import type { ImageContent, SystemMessage, TextContent, ThinkingContent, ToolCall } from "../types.ts";

type Content = TextContent | ImageContent | ThinkingContent | ToolCall;

/** 从消息内容（字符串或内容块）中提取并拼接文本。 */
export function contentText(content: string | readonly Content[], separator = "\n"): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join(separator);
}

/** 把 system 消息渲染成完整 prompt：先是 content，再是其 sections。 */
export function getSystemMessageText(message: SystemMessage): string {
	const parts = [contentText(message.content)];
	for (const text of Object.values(message.sections ?? {})) {
		if (text !== null) parts.push(text);
	}
	return parts.filter((part) => part.length > 0).join("\n\n");
}
