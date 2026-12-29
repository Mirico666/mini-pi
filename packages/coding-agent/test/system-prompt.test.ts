import { describe, expect, it } from "vitest";
import { buildSystemPrompt } from "../src/core/system-prompt.ts";

describe("system prompt 组装（步骤 3.1）", () => {
	it("默认结构：preamble / tools / rules / model / cwd 五个 section", () => {
		const prompt = buildSystemPrompt({
			cwd: "C:\\work\\proj",
			selectedTools: ["read", "bash", "edit", "write"],
			toolSnippets: {
				read: "Read file contents",
				bash: "Execute bash commands",
				edit: "Edit files",
				write: "Write files",
			},
			toolGuidelines: { read: ["Use read to examine files instead of cat or sed."] },
			model: { id: "gpt-4o", name: "GPT-4o", provider: "openai" },
		});
		expect(prompt).toContain("You are a coding assistant running inside pi");
		expect(prompt).toContain("<tools>\n- read: Read file contents");
		expect(prompt).toContain("- Use read to examine files instead of cat or sed.");
		expect(prompt).toContain("- Use bash for file operations like ls, rg, find");
		expect(prompt).toContain("- Be concise in your responses");
		expect(prompt).toContain("You are powered by the model GPT-4o (id: gpt-4o, provider: openai).");
		expect(prompt).toContain("<cwd>\nC:/work/proj\n</cwd>");
	});

	it("有 grep/find/ls 时不再生成 bash 文件操作提示；无工具 snippet 时为 (none)", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp",
			selectedTools: ["bash", "grep"],
			toolSnippets: {},
		});
		expect(prompt).toContain("<tools>\n(none)");
		expect(prompt).not.toContain("Use bash for file operations");
	});

	it("未指定 selectedTools 时默认 read/bash/edit/write；未指定 model 时不渲染 model 段", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp/proj",
			toolSnippets: { read: "Read file contents" },
		});
		expect(prompt).toContain("<tools>\n- read: Read file contents");
		expect(prompt).not.toContain("<model>");
		expect(prompt).toContain("<cwd>\n/tmp/proj\n</cwd>");
	});

	it("buildSystemPrompt 输出与 transcript 回放一致的纯文本", () => {
		const prompt = buildSystemPrompt({
			cwd: "/tmp/proj",
			toolSnippets: { read: "Read file contents" },
			selectedTools: ["read"],
		});
		expect(prompt).toContain("You are a coding assistant running inside pi");
		expect(prompt).toContain("<tools>\n- read: Read file contents");
		expect(prompt).toContain("<cwd>\n/tmp/proj\n</cwd>");
	});
});
