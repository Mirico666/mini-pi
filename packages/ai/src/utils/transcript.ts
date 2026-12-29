/**
 * Transcript 回放：system prompt 与工具声明的增量持久化与还原。
 *
 * 代码取自原仓库 `packages/ai/src/utils/transcript.ts`，保留 agent 层用到的函数（行为逐行一致）：
 * - 一条 system 消息既可以是基础 prompt/sections，也可以用 toolsAdded/toolsRemoved 增删工具；
 * - 后续 system 消息按顺序叠加：content 追加、sections 按名字覆盖（null 删除）、工具按名字增删；
 * - getCurrentSystemMessage 把所有 system 消息折叠成一条当前生效的 system 消息。
 *
 * 当前只保留链路实际调用的函数：创建/规范化初始 system 消息、回放 system 差异、
 * 查当前工具、比较工具声明变化、折叠成单条 system（OpenAI 适配器用）。
 * 推迟到后续阶段：resolveTranscript（按 provider 能力决定是否保留中途 system）、
 * getDeclaredTools、getInitialSystemMessage/withoutInitialSystemMessage、文本帧渲染等。
 */

import type { Context, SystemMessage, Tool, ToolReference, TranscriptContext } from "../types.ts";
import { contentText, getSystemMessageText } from "./text.ts";

export type { TranscriptContext } from "../types.ts";

/**
 * 为 prompt 和工具集构建开头的 system 消息。两者都为空时返回 undefined，
 * 这样空 transcript 保持为空。
 */
export function createInitialSystemMessage(
	systemPrompt: string | undefined,
	tools: Tool[] | undefined,
): SystemMessage | undefined {
	const hasSystemPrompt = systemPrompt !== undefined && systemPrompt.length > 0;
	const hasTools = tools !== undefined && tools.length > 0;
	if (!hasSystemPrompt && !hasTools) return undefined;
	return {
		role: "system",
		content: systemPrompt ?? "",
		...(hasTools ? { toolsAdded: tools } : {}),
		timestamp: 0,
	};
}

/**
 * 把 `Context.systemPrompt` 和 `Context.tools` 折叠成开头的 system 消息。
 * 这是唯一产生 {@link TranscriptContext} 的入口，所有面向 provider 的函数
 * 都期望接收它的结果。
 */
export function normalizeContext(context: Context): TranscriptContext {
	const initialMessage = createInitialSystemMessage(context.systemPrompt, context.tools);
	const messages = initialMessage ? [initialMessage, ...context.messages] : context.messages;
	return { messages } as TranscriptContext;
}

/**
 * 任意消息列表。回放辅助函数只读取 role 为 `"system"` 的条目，因此携带自定义
 * 消息角色的 agent transcript 可以直接传入，无需过滤。
 */
type TranscriptMessages = readonly { role: string }[];

function isSystemMessage(message: { role: string }): message is SystemMessage {
	return message.role === "system";
}

/** 按顺序应用 transcript 中的所有增量后，解析当前可用的工具。 */
export function getCurrentTools(messages: TranscriptMessages): Tool[] {
	const tools = new Map<string, Tool>();
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
	}
	return [...tools.values()];
}

/**
 * 把所有 system 消息回放成一条开头的 system 消息，保存当前 prompt 和工具。
 * 后续 `content` 追加到基础 prompt，`sections` 按名称覆盖（null 删除），
 * 工具则通过 {@link getCurrentTools} 解析。
 */
export function getCurrentSystemMessage(messages: TranscriptMessages): SystemMessage | undefined {
	const content: string[] = [];
	const sections = new Map<string, string>();
	let timestamp: number | undefined;
	for (const message of messages) {
		if (!isSystemMessage(message)) continue;
		timestamp ??= message.timestamp;
		const text = contentText(message.content);
		if (text.length > 0) content.push(text);
		for (const [name, value] of Object.entries(message.sections ?? {})) {
			if (value === null) sections.delete(name);
			else sections.set(name, value);
		}
	}
	const tools = getCurrentTools(messages);
	if (timestamp === undefined && tools.length === 0) return undefined;
	return {
		role: "system",
		content: content.join("\n\n"),
		...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
		...(tools.length > 0 ? { toolsAdded: tools } : {}),
		timestamp: timestamp ?? 0,
	};
}

/** 回放所有 system 消息后，渲染当前 system prompt 文本。 */
export function getCurrentSystemPrompt(messages: TranscriptMessages): string {
	const message = getCurrentSystemMessage(messages);
	return message ? getSystemMessageText(message) : "";
}

/**
 * 为不支持对话中途 system 消息的 API 重建 transcript：回放后的 system 消息放在开头，
 * 后续所有 system 消息丢弃。
 */
export function collapseSystemMessages(context: TranscriptContext): TranscriptContext {
	const head = getCurrentSystemMessage(context.messages);
	const messages = context.messages.filter((message) => message.role !== "system");
	return { messages: head ? [head, ...messages] : messages } as TranscriptContext;
}

/** 在 transcript 比较或持久化前，去掉工具上的可执行字段和仅用于展示的字段。 */
export function toToolDeclaration(tool: Tool): Tool {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)) as Tool["parameters"],
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	};
}

/**
 * 判断两个工具向模型声明的接口是否相同。
 *
 * 两边都会先经过 {@link toToolDeclaration}：它的 JSON 序列化会丢弃 schema 元数据字段
 * 和 undefined 字段，并以相同的键顺序构建两个对象，因此比较序列化后的声明是精确的。
 */
export function declarationsEqual(left: Tool, right: Tool): boolean {
	return JSON.stringify(toToolDeclaration(left)) === JSON.stringify(toToolDeclaration(right));
}

export interface ToolStateChanges {
	toolsAdded: Tool[];
	toolsRemoved: ToolReference[];
}

/** 比较前后两个完整工具状态。定义发生变化算作先移除再添加。 */
export function getToolStateChanges(previous: readonly Tool[], current: readonly Tool[]): ToolStateChanges {
	const previousTools = new Map(previous.map((tool) => [tool.name, tool]));
	const currentTools = new Map(current.map((tool) => [tool.name, tool]));
	return {
		toolsAdded: current
			.filter((tool) => {
				const previousTool = previousTools.get(tool.name);
				return previousTool === undefined || !declarationsEqual(previousTool, tool);
			})
			.map(toToolDeclaration),
		toolsRemoved: previous
			.filter((tool) => {
				const currentTool = currentTools.get(tool.name);
				return currentTool === undefined || !declarationsEqual(tool, currentTool);
			})
			.map((tool) => ({ name: tool.name })),
	};
}

