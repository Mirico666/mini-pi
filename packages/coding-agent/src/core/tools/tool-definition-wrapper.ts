/**
 * 原仓库 `coding-agent/src/core/tools/tool-definition-wrapper.ts` 的当前子集。
 *
 * 把内置的 ToolDefinition 包装成 agent runtime 使用的 AgentTool。
 * 当前没有扩展宿主与会话上下文注入，因此去掉 ToolContextFactory 与 ctx 传递；
 * 推迟到后续阶段：wrapToolDefinitions、prepareArguments、outputSchema 透传。
 */

import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@mini-pi/agent";
import type { Static, TSchema } from "typebox";
import type { ToolDefinition } from "../extensions/types.ts";

/**
 * 使用 TypeBox 参数 schema 的 `AgentTool`，其 `execute` 由 TypeBox 的 `Static` 定型，
 * 与内置工具一致。
 */
export type TypeBoxAgentTool<TParams extends TSchema = TSchema, TDetails = any> = Omit<
	AgentTool<TParams, TDetails>,
	"execute"
> & {
	execute: (
		toolCallId: string,
		params: Static<TParams>,
		signal?: AbortSignal,
		onUpdate?: AgentToolUpdateCallback<TDetails>,
	) => Promise<AgentToolResult<TDetails>>;
};

/** 把 ToolDefinition 包装成核心运行时使用的 AgentTool。 */
export function wrapToolDefinition<TDetails = unknown>(
	definition: ToolDefinition<any, TDetails>,
): AgentTool<any, TDetails> {
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		constrainedSampling: definition.constrainedSampling,
		executionMode: definition.executionMode,
		execute: (toolCallId, params, signal, onUpdate) => definition.execute(toolCallId, params, signal, onUpdate),
	};
}
