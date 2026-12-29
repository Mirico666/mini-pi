import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReadTool } from "../src/core/tools/read.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("read 工具（步骤 3.3）", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mini-pi-read-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("读取整个文本文件", async () => {
		await writeFile(join(dir, "a.txt"), "line1\nline2\nline3");
		const tool = createReadTool(dir);
		const result = await tool.execute("call-1", { path: "a.txt" });
		expect(text(result)).toBe("line1\nline2\nline3");
		expect(result.details).toBeUndefined();
	});

	it("offset / limit 切片并提示剩余行数", async () => {
		await writeFile(join(dir, "a.txt"), "line1\nline2\nline3");
		const tool = createReadTool(dir);
		const result = await tool.execute("call-2", { path: "a.txt", offset: 2, limit: 1 });
		expect(text(result)).toBe("line2\n\n[1 more lines in file. Use offset=3 to continue.]");
	});

	it("offset 越界报错", async () => {
		await writeFile(join(dir, "a.txt"), "line1\nline2");
		const tool = createReadTool(dir);
		await expect(tool.execute("call-3", { path: "a.txt", offset: 10 })).rejects.toThrow(
			"Offset 10 is beyond end of file (2 lines total)",
		);
	});

	it("文件不存在报错", async () => {
		const tool = createReadTool(dir);
		await expect(tool.execute("call-4", { path: "missing.txt" })).rejects.toThrow();
	});

	it("超过 2000 行时截断并给出续读偏移", async () => {
		const lines = Array.from({ length: 2001 }, (_, index) => `line-${index + 1}`);
		await writeFile(join(dir, "big.txt"), lines.join("\n"));
		const tool = createReadTool(dir);
		const result = await tool.execute("call-5", { path: "big.txt" });
		const output = text(result);
		expect(output).toContain("[Showing lines 1-2000 of 2001. Use offset=2001 to continue.]");
		expect(output.startsWith("line-1\nline-2")).toBe(true);
		expect(result.details?.truncation?.truncatedBy).toBe("lines");
	});

	it("首行超过字节上限时提示改用 bash", async () => {
		await writeFile(join(dir, "long.txt"), "x".repeat(60000));
		const tool = createReadTool(dir);
		const result = await tool.execute("call-6", { path: "long.txt" });
		expect(text(result)).toContain("exceeds 50.0KB limit");
		expect(result.details?.truncation?.firstLineExceedsLimit).toBe(true);
	});

	it("已 abort 的信号立即拒绝", async () => {
		await writeFile(join(dir, "a.txt"), "hello");
		const tool = createReadTool(dir);
		const controller = new AbortController();
		controller.abort();
		await expect(tool.execute("call-7", { path: "a.txt" }, controller.signal)).rejects.toThrow(
			"Operation aborted",
		);
	});
});
