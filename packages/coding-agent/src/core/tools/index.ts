/**
 * 编码工具注册表（对应原仓库 `coding-agent/src/core/tools/index.ts` 的当前子集）。
 *
 * M3 只保留当前 CLI / 端到端链路用到的两个入口：
 * - createCodingToolDefinitions：生成默认四个编码工具（read / bash / edit / write）的定义，
 *   供 system prompt 取 promptSnippet / promptGuidelines；
 * - createCodingTools：生成上述四个工具的可执行 AgentTool 列表。
 *
 * 推迟到后续阶段：createReadOnlyTools / createAllTools、按名字创建单个工具的
 * createTool / createToolDefinition、Windows shell 工具、UI renderer 与扩展工具包装。
 */

import type { AgentTool } from "@mini-pi/agent";
import type { ToolDefinition } from "../extensions/types.ts";
import { createBashTool, createBashToolDefinition } from "./bash.ts";
import { createEditTool, createEditToolDefinition } from "./edit.ts";
import { createReadTool, createReadToolDefinition } from "./read.ts";
import { createWriteTool, createWriteToolDefinition } from "./write.ts";

export function createCodingToolDefinitions(cwd: string): ToolDefinition<any, any>[] {
	return [
		createReadToolDefinition(cwd),
		createBashToolDefinition(cwd),
		createEditToolDefinition(cwd),
		createWriteToolDefinition(cwd),
	];
}

export function createCodingTools(cwd: string): AgentTool<any>[] {
	return [createReadTool(cwd), createBashTool(cwd), createEditTool(cwd), createWriteTool(cwd)];
}
