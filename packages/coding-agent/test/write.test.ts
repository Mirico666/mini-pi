import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWriteTool } from "../src/core/tools/write.ts";

describe("write 工具（步骤 3.4）", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mini-pi-write-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("自动创建父目录并写入内容", async () => {
		const tool = createWriteTool(dir);
		const result = await tool.execute("call-1", { path: "nested/dir/a.txt", content: "hello" });
		expect(result.content).toEqual([{ type: "text", text: "Successfully wrote to nested/dir/a.txt" }]);
		expect(await readFile(join(dir, "nested/dir/a.txt"), "utf-8")).toBe("hello");
	});

	it("已存在的文件被覆盖", async () => {
		await writeFile(join(dir, "a.txt"), "old content");
		const tool = createWriteTool(dir);
		await tool.execute("call-2", { path: "a.txt", content: "new" });
		expect(await readFile(join(dir, "a.txt"), "utf-8")).toBe("new");
	});

	it("abort 后不执行写入", async () => {
		const tool = createWriteTool(dir);
		const controller = new AbortController();
		controller.abort();
		await expect(
			tool.execute("call-3", { path: "a.txt", content: "never" }, controller.signal),
		).rejects.toThrow("Operation aborted");
		await expect(readFile(join(dir, "a.txt"), "utf-8")).rejects.toThrow();
	});
});
