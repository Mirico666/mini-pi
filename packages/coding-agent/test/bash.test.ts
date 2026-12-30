import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createBashTool } from "../src/core/tools/bash.ts";

function text(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("bash 工具（步骤 3.6）", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mini-pi-bash-"));
	});

	afterEach(async () => {
		// Windows 上被杀的子进程释放工作目录句柄略有延迟，rm 需重试 EBUSY。
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	});

	it("在指定 cwd 执行命令并返回 stdout", async () => {
		await writeFile(join(dir, "marker.txt"), "hello-bash");
		const tool = createBashTool(dir);
		const result = await tool.execute("call-1", { command: "cat marker.txt" });
		expect(text(result)).toContain("hello-bash");
		expect(result.isError).toBeUndefined();
	});

	it("非零退出码变成 isError 并附带退出码文本", async () => {
		const tool = createBashTool(dir);
		const result = await tool.execute("call-2", { command: "echo oops; exit 3" });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("oops");
		expect(text(result)).toContain("Command exited with code 3");
	});

	it("超时终止命令并报错", async () => {
		const tool = createBashTool(dir);
		await expect(tool.execute("call-3", { command: "sleep 5", timeout: 0.2 })).rejects.toThrow(
			"Command timed out after 0.2 seconds",
		);
	});

	it("abort 终止命令", async () => {
		const tool = createBashTool(dir);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 100);
		await expect(tool.execute("call-4", { command: "sleep 5" }, controller.signal)).rejects.toThrow(
			"Command aborted",
		);
	});

	it("输出过长时按尾截断并保存完整输出文件", async () => {
		const tool = createBashTool(dir);
		const result = await tool.execute("call-5", {
			command: `node -e "for (let i = 0; i < 2100; i++) console.log('line-' + i)"`,
		});
		const output = text(result);
		expect(output).toContain("Showing lines 101-2100 of 2100");
		const details = result.details as { truncation?: { truncatedBy: string }; fullOutputPath?: string };
		expect(details.truncation?.truncatedBy).toBe("lines");
		expect(details.fullOutputPath).toBeDefined();
		expect(existsSync(details.fullOutputPath!)).toBe(true);
	});
});
