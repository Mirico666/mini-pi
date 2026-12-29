/**
 * System prompt 组装（对应原仓库 `coding-agent/src/core/system-prompt.ts` 的当前子集）。
 *
 * 只保留步骤 3.1 当前功能用到的输入与段：
 * - selectedTools（默认 read/bash/edit/write）、toolSnippets、toolGuidelines、model、cwd；
 * - 输出 preamble / tools / rules / model / cwd 五个 section，并用同名 XML 标签包起来；
 * - buildSystemPrompt() 用 transcript 回放时的同一渲染函数 getSystemMessageText 输出纯文本。
 *
 * 推迟到后续阶段（原仓库有，当前 M3 无调用方）：
 * - customPrompt / forceSystemPrompt、hiddenTools、promptGuidelines、appendSystemPrompt、
 *   sections、contextFiles（项目说明文件）；
 * - docs 段、skills 段（依赖扩展与资源系统，见 M6）；
 * - diffSystemPromptSections / normalizeBuildSystemPromptOptions 等扩展侧可变形状。
 */

import { getSystemMessageText } from "@mini-pi/ai";

export interface BuildSystemPromptOptions {
	/** 要加入 prompt 的工具，默认：[read, bash, edit, write]。 */
	selectedTools?: string[];
	/** 可选：按工具名索引的一行工具简介。 */
	toolSnippets?: Record<string, string>;
	/** 每个工具贡献的准则条目，按工具名索引。 */
	toolGuidelines?: Record<string, string[]>;
	/** 发送目标模型，渲染为 `model` 段。 */
	model?: SystemPromptModel;
	/** 工作目录。 */
	cwd: string;
}

/** system prompt 所面向模型的身份信息。 */
export interface SystemPromptModel {
	id: string;
	name: string;
	provider: string;
}

/**
 * 有序的 system prompt 段，按名称索引。`preamble` 是不加标签的纯文本，其余每一段
 * 都用同名标签包裹。
 */
export type SystemPromptSections = Record<string, string>;

function buildRules(selectedTools: string[], toolGuidelines: Record<string, string[]>): string {
	const rules: string[] = [];
	const seen = new Set<string>();
	const addRule = (rule: string): void => {
		const normalized = rule.trim();
		if (!normalized || seen.has(normalized)) return;
		seen.add(normalized);
		rules.push(normalized);
	};

	const hasBash = selectedTools.includes("bash");
	const hasGrep = selectedTools.includes("grep");
	const hasFind = selectedTools.includes("find");
	const hasLs = selectedTools.includes("ls");

	if (hasBash && !hasGrep && !hasFind && !hasLs) {
		addRule("Use bash for file operations like ls, rg, find");
	}

	for (const name of selectedTools) {
		for (const rule of toolGuidelines[name] ?? []) addRule(rule);
	}
	addRule("Be concise in your responses");
	addRule("Show file paths clearly when working with files");
	return rules.map((rule) => `- ${rule}`).join("\n");
}

function renderModel({ id, name, provider }: SystemPromptModel): string {
	const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
	return `You are powered by the model ${name} (${details}).`;
}

/** 构建结构化 system prompt 的有序、可独立替换的各段。 */
function buildSystemPromptSections(input: BuildSystemPromptOptions): SystemPromptSections {
	const selectedTools = input.selectedTools ?? ["read", "bash", "edit", "write"];
	const toolSnippets = input.toolSnippets ?? {};
	const toolGuidelines = input.toolGuidelines ?? {};

	const promptSections: Record<string, string> = {};
	promptSections.preamble =
		"You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
	const visibleTools = selectedTools.filter((name) => !!toolSnippets[name]);
	const tools =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${toolSnippets[name]}`).join("\n") : "(none)";
	promptSections.tools = `${tools}\n\nAdditional tools may be available.`;
	promptSections.rules = buildRules(selectedTools, toolGuidelines);
	if (input.model) promptSections.model = renderModel(input.model);
	promptSections.cwd = input.cwd.replace(/\\/g, "/");

	const sections: SystemPromptSections = { preamble: promptSections.preamble! };
	for (const [name, content] of Object.entries(promptSections)) {
		if (name !== "preamble") sections[name] = `<${name}>\n${content}\n</${name}>`;
	}
	return sections;
}

/** 构建 system prompt 文本，渲染方式与 transcript 回放 system 消息时完全一致。 */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
	return getSystemMessageText({ role: "system", content: "", sections: buildSystemPromptSections(input), timestamp: 0 });
}
