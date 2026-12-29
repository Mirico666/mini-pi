/**
 * 输出文件：保存未被完整展示的工具输出（当前是 bash 截断后的完整日志）。
 * 所有输出文件都在这里创建，因此存储位置的调整只需改这一处；目前放在操作系统的临时目录中。
 */

import { randomBytes } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 输出可能包含私有数据，因此只有用户本人可以读取这些文件。 */
const OUTPUT_FILE_MODE = 0o600;

/** 一个新的、未被占用的路径：`<dir>/<prefix>-<random hex><extension>`，`extension` 包含点号。 */
function createOutputFilePath(prefix: string, extension: string): string {
	return join(tmpdir(), `${prefix}-${randomBytes(8).toString("hex")}${extension}`);
}

/** 流式输出的最终去向：完整保存的文件，或无法保存的原因。 */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * 在输出流式写入期间创建的输出文件。打开和写入失败（磁盘满、配额超限、临时目录不可写）
 * 从不抛出异常：它们会稍后作为流事件到达，未处理的流错误会让进程崩溃。第一次失败时会
 * 删除文件，并由 `close()` 报告原因。
 */
export interface OutputFileStream {
	/** 写入尚未失败时为 `saved`；只有 `close()` 完成后文件才算完整。 */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	/** 刷新并关闭文件。从不 reject。 */
	close(): Promise<OutputFileResult>;
}

/** 为流式输出打开一个新的输出文件。 */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const path = createOutputFilePath(prefix, extension);
	const stream: WriteStream = createWriteStream(path, { mode: OUTPUT_FILE_MODE, flags: "wx" });
	let result: OutputFileResult = { kind: "saved", path };
	let opened = false;
	let removed: Promise<void> | undefined;
	stream.once("open", () => {
		opened = true;
	});
	stream.on("error", (cause) => {
		if (result.kind === "saved") result = { kind: "failed", error: cause.message };
		// 不完整的文件会冒充完整输出。打开失败（`wx` 发现已有文件）时不删除该路径：
		// 那里本来就不是我们的文件。
		if (opened) removed ??= rm(path, { force: true }).catch(() => {});
	});
	// 等 `close` 而不是 `finish`：关闭描述符仍可能失败（配额延迟报 ENOSPC 或 EDQUOT，
	// 或 NFS / FUSE 文件系统），这个错误发生在 `finish` 之后，但一定在 `close` 之前。
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		get result() {
			return result;
		},
		write(data) {
			// 失败之后和 `close()` 之后都不再写：在 `end()` 之后写入会让文件失败。
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			// 因错误被销毁的流已经在关闭中，调用 `end()` 不会起作用。
			if (!stream.destroyed) stream.end();
			await closed;
			await removed;
			return result;
		},
	};
}
