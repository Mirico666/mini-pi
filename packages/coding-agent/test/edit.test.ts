import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditToolDefinition } from "../src/core/tools/edit.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function createDirectTool(dir: string) {
	const definition = createEditToolDefinition(dir);
	return {
		definition,
		run: (params: { path: string; edits: Array<{ oldText: string; newText: string }> }) =>
			definition.execute("call", params, undefined, undefined),
	};
}

describe("edit 工具（步骤 3.5）", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mini-pi-edit-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("唯一精确替换并返回 diff 摘要", async () => {
		await writeFile(join(dir, "a.txt"), "hello world\n");
		const { run } = createDirectTool(dir);
		const result = await run({ path: "a.txt", edits: [{ oldText: "world", newText: "pi" }] });
		expect(text(result)).toBe("Successfully replaced 1 block(s) in a.txt.");
		expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("hello pi\n");
		const details = result.details as { diff: string; firstChangedLine?: number };
		expect(details.diff).toContain("hello pi");
		expect(details.firstChangedLine).toBe(1);
	});

	it("一次调用完成多个不重叠替换", async () => {
		await writeFile(join(dir, "a.txt"), "a\nb\nc\n");
		const { run } = createDirectTool(dir);
		const result = await run({
			path: "a.txt",
			edits: [
				{ oldText: "a", newText: "A" },
				{ oldText: "c", newText: "C" },
			],
		});
		expect(text(result)).toBe("Successfully replaced 2 block(s) in a.txt.");
		expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("A\nb\nC\n");
	});

	it("oldText 不唯一时报错且不改文件", async () => {
		await writeFile(join(dir, "a.txt"), "foo foo");
		const { run } = createDirectTool(dir);
		await expect(run({ path: "a.txt", edits: [{ oldText: "foo", newText: "bar" }] })).rejects.toThrow(
			"Found 2 occurrences of the text in a.txt",
		);
		expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("foo foo");
	});

	it("找不到 oldText / 空 oldText / 空 edits 都报错", async () => {
		await writeFile(join(dir, "a.txt"), "hello");
		const { run } = createDirectTool(dir);
		await expect(run({ path: "a.txt", edits: [{ oldText: "zzz", newText: "x" }] })).rejects.toThrow(
			"Could not find the exact text in a.txt",
		);
		await expect(run({ path: "a.txt", edits: [{ oldText: "", newText: "x" }] })).rejects.toThrow(
			"oldText must not be empty in a.txt.",
		);
		await expect(run({ path: "a.txt", edits: [] })).rejects.toThrow(
			"Edit tool input is invalid. edits must contain at least one replacement.",
		);
	});

	it("重叠的 oldText 报错且不改文件", async () => {
		await writeFile(join(dir, "a.txt"), "abcdef");
		const { run } = createDirectTool(dir);
		await expect(
			run({
				path: "a.txt",
				edits: [
					{ oldText: "abc", newText: "A" },
					{ oldText: "cde", newText: "C" },
				],
			}),
		).rejects.toThrow("overlap in a.txt");
		expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("abcdef");
	});

	it("替换后内容无变化时报错且不改文件", async () => {
		await writeFile(join(dir, "a.txt"), "hello");
		const { run } = createDirectTool(dir);
		await expect(run({ path: "a.txt", edits: [{ oldText: "hello", newText: "hello" }] })).rejects.toThrow(
			"No changes made to a.txt",
		);
	});
});
