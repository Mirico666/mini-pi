/**
 * 子进程退出等待工具（对应原仓库 `coding-agent/src/utils/child-process.ts` 的当前子集）。
 *
 * 只保留 bash 工具实际调用的 waitForChildProcess；spawnProcess / spawnProcessSync
 * （cross-spawn 封装）推迟到需要 Windows 兼容子进程封装的阶段再补。
 */

import type { ChildProcess } from "node:child_process";

const EXIT_STDIO_GRACE_MS = 100;

/**
 * 等待子进程结束，同时不会被继承的 stdio 句柄卡住。
 *
 * 短命的子进程可能已经 `exit`，但脱离的后代进程仍持有其 stdout/stderr 管道。不能以
 * 从 `exit` 开始计算的固定截止时间来 resolve 并销毁流，否则截止时间之后仍在写入的
 * 输出会被静默丢失（earendil-works/pi#5303）。因此 `exit` 之后我们等待管道进入空闲：
 * 每收到一块数据都会重置宽限定时器，仍在写数据的后代进程会让我们继续读取；而安静
 * 的继承句柄（例如从不触发 `close` 的 Windows 守护后代进程）仍会在宽限时间结束后
 * 放行。
 */
export function waitForChildProcess(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let exited = false;
		let exitCode: number | null = null;
		let postExitTimer: NodeJS.Timeout | undefined;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) {
				clearTimeout(postExitTimer);
				postExitTimer = undefined;
			}
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onData);
			child.stderr?.removeListener("data", onData);
		};

		const finalize = (code: number | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(code);
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finalize(exitCode);
			}
		};

		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
		};

		const onData = () => {
			// 退出后仍有输出到达；推迟收尾，避免在写入中途销毁流而被截断尾部。
			if (exited && !settled) armIdleTimer();
		};

		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};

		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const onExit = (code: number | null) => {
			exited = true;
			exitCode = code;
			maybeFinalizeAfterExit();
			if (!settled) {
				armIdleTimer();
			}
		};

		const onClose = (code: number | null) => {
			finalize(code);
		};

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);
	});
}
