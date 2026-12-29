/**
 * M3 工具定义的最小型别契约（对应原仓库 `core/extensions/types.ts` 的 ToolDefinition 子集）。
 *
 * 只保留内置编码工具创建/执行实际用到的字段：
 * name / label / description / promptSnippet / promptGuidelines / parameters /
 * constrainedSampling / executionMode / execute。
 *
 * 推迟到后续阶段（原仓库此处有、当前 M3 不实现）：
 * - renderShell 与 UI renderer 字段（依赖 TUI）；
 * - prepareArguments（旧格式兼容钩子）、outputSchema/structuredContent；
 * - ExtensionContext / ExtensionToolContext / ReadonlySessionManager 及扩展宿主相关类型。
 */

import type { AgentToolResult, AgentToolUpdateCallback, ToolExecutionMode } from "@mini-pi/agent";
import type { ConstrainedSamplingConfig } from "@mini-pi/ai";
import type { Static, TSchema } from "typebox";

/**
 * 内置工具定义（对应原仓库 ToolDefinition 的核心字段）。
 * 参数校验由 agent loop 用 pi-schema 对 `parameters` 执行。
 */
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
	/** 工具名（LLM 工具调用中使用） */
	name: string;
	/** 用于 UI 展示的可读标签 */
	label: string;
	/** 给 LLM 看的描述 */
	description: string;
	/** 可选：默认 system prompt 中「可用工具」段使用的一行简介。 */
	promptSnippet?: string;
	/** 可选：该工具启用时追加到默认 system prompt「准则」段的准则条目。 */
	promptGuidelines?: string[];
	/** 参数 schema（TypeBox） */
	parameters: TParams;
	/** 可选：为该工具向 provider 请求的受约束采样配置。 */
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** 单个工具的 exec 模式覆盖。 */
	executionMode?: ToolExecutionMode;
	/** 执行工具。 */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
	): Promise<AgentToolResult<TDetails>>;
}
