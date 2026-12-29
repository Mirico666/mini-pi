import { accessSync, constants } from "node:fs";
import { delimiter, join, win32 } from "node:path";
import { spawn, spawnSync } from "child_process";
import { getBinDir } from "../config.ts";

export interface ShellConfig {
	shell: string;
	args: string[];
	/** 命令如何传给 shell：追加到 `args`（默认）、写入 stdin，或放入 `SHELL_COMMAND_ENV_VAR`。 */
	commandTransport?: "argv" | "stdin" | "env";
}

/** `commandTransport` 为 `"env"` 时用来携带命令的环境变量。 */
export const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND";

// 与 packages/durable/src/env/node.ts 保持同步。
function isLegacyWslBashPath(path: string): boolean {
	const normalized = win32.normalize(path).toLowerCase();
	const systemRoot = process.env.SystemRoot;
	if (systemRoot) {
		if (!/^[a-z]:[\\/]/i.test(systemRoot)) return false;
		return ["System32", "Sysnative"].some(
			(directory) => normalized === win32.join(systemRoot, directory, "bash.exe").toLowerCase(),
		);
	}
	// 只有在 Windows 目录未知时才回退到常规启动器路径。
	return /^[a-z]:\\windows\\(?:system32|sysnative)\\bash\.exe$/.test(normalized);
}

// 与 packages/durable/src/env/node.ts 保持同步。
// Windows 上的 Bash（Git Bash、MSYS2、Cygwin）使用 Cygwin 运行时解析命令行：它会静默截断
// 约 8KB 之后的带引号参数，并在换行处拆分未加引号的参数（#12340），导致 `bash -c <command>`
// 只能执行部分命令。因此把命令放入环境变量传递，要么完整送达，要么完全不送达。运行器在
// 执行命令前先 unset 该变量，避免子进程继承；变量缺失时直接失败，以兼容仍把命令追加到
// `args` 的调用方。`unset` 与命令第一行写在一起，使 `$LINENO` 和报错行号与 `bash -c` 一致；
// `--` 防止以 `-` 开头的命令被 `eval` 当成选项。
const WINDOWS_ENV_COMMAND_RUNNER = `: "\${${SHELL_COMMAND_ENV_VAR}?pi: the command was not passed in ${SHELL_COMMAND_ENV_VAR}}"; eval -- "unset ${SHELL_COMMAND_ENV_VAR}; $${SHELL_COMMAND_ENV_VAR}"`;

function getBashShellConfig(shell: string): ShellConfig {
	if (isLegacyWslBashPath(shell)) return { shell, args: ["-s"], commandTransport: "stdin" };
	if (process.platform === "win32" && isWindowsBashPath(shell)) {
		return { shell, args: ["-c", WINDOWS_ENV_COMMAND_RUNNER], commandTransport: "env" };
	}
	return { shell, args: ["-c"] };
}

// 其他自定义 shell 仍使用 argv 传递。WindowsApps 下的启动器（`bash.exe` 别名及其包目录）
// 会启动 WSL，而 WSL 收不到 Windows 环境变量。
function isWindowsBashPath(path: string): boolean {
	const segments = win32.normalize(path).toLowerCase().split("\\");
	const name = segments.pop();
	return (name === "bash.exe" || name === "bash") && !segments.includes("windowsapps");
}

// 与 harness-v2 的 pathExists（packages/durable/src/env/node.ts）一致。
// 在 Unix 上与 existsSync() 等价（都调用 access(F_OK)），只是用 try/catch 的写法。
// 在 Windows 上刻意不用 existsSync()：它额外的 stat 检查会拒绝可运行的 Store 别名
// （nodejs/node#36790）。
function shellPathExists(path: string): boolean {
	try {
		accessSync(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

function findExecutableOnPath(executable: string): string | null {
	if (process.platform === "win32") {
		// Windows：使用 'where' 并检查返回的路径。
		try {
			const result = spawnSync("where", [executable], {
				encoding: "utf-8",
				timeout: 5000,
				windowsHide: true,
			});
			if (result.status === 0 && result.stdout) {
				const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
				if (firstMatch && shellPathExists(firstMatch)) {
					return firstMatch;
				}
			}
		} catch {
			// 忽略错误
		}
		return null;
	}

	// Unix：使用 'which' 并信任其输出（兼容 Termux 及特殊文件系统）
	try {
		const result = spawnSync("which", [executable], { encoding: "utf-8", timeout: 5000 });
		if (result.status === 0 && result.stdout) {
			const firstMatch = result.stdout.trim().split(/\r?\n/)[0];
			if (firstMatch) {
				return firstMatch;
			}
		}
	} catch {
		// 忽略错误
	}
	return null;
}

// 与 packages/durable/src/env/node.ts 保持同步。
// Git for Windows 报告的 POSIX shell 路径为 `<root>/usr/bin/sh.exe`。
const GIT_FOR_WINDOWS_SHELL_SUFFIX = win32.join("usr", "bin", "sh.exe");

/**
 * 查找 PATH 中 git.exe 所属的 Git for Windows 安装里的 Git Bash。Git 自己会报告安装位置
 * （`git var GIT_SHELL_PATH`，Git 2.47+），因此适用于任意安装目录和任意 PATH 布局
 * （`cmd`、`bin`、`mingw64\bin`、`ucrt64\bin`、包管理器 shim）。
 * 它返回 `<root>\bin\bash.exe`，而不是 Git 报告的那个 shell：这个启动器会设置 MSYSTEM 和
 * PATH，缺少它们时 `usr\bin\bash.exe` 找不到 `ls` 这类工具。
 */
function findGitBashOfGitOnPath(): string | null {
	const git = findExecutableOnPath("git.exe");
	if (!git) return null;
	const result = spawnSync(git, ["var", "GIT_SHELL_PATH"], { encoding: "utf-8", timeout: 5000, windowsHide: true });
	if (result.status !== 0) return null;
	const gitShell = win32.normalize(result.stdout.trim());
	if (!gitShell.toLowerCase().endsWith(`\\${GIT_FOR_WINDOWS_SHELL_SUFFIX}`)) return null;
	const bash = win32.join(gitShell.slice(0, -GIT_FOR_WINDOWS_SHELL_SUFFIX.length), "bin", "bash.exe");
	return shellPathExists(bash) ? bash : null;
}

/**
 * 按平台及可选的显式 shell 路径解析 shell 配置。
 * 解析顺序：
 * 1. 用户指定的 shellPath
 * 2. Windows：已知位置的 Git Bash → PATH 中 git 对应的 Git Bash → PATH 中的 bash
 * 3. Unix：/bin/bash → PATH 中的 bash → 回退到 sh
 */
export function getShellConfig(customShellPath?: string): ShellConfig {
	// 1. 检查用户指定的 shell 路径
	if (customShellPath) {
		if (shellPathExists(customShellPath)) {
			return getBashShellConfig(customShellPath);
		}
		throw new Error(`Custom shell path not found: ${customShellPath}`);
	}

	if (process.platform === "win32") {
		// 2. 尝试已知位置的 Git Bash
		const paths: string[] = [];
		const programFiles = process.env.ProgramFiles;
		if (programFiles) {
			paths.push(`${programFiles}\\Git\\bin\\bash.exe`);
		}
		const programFilesX86 = process.env["ProgramFiles(x86)"];
		if (programFilesX86) {
			paths.push(`${programFilesX86}\\Git\\bin\\bash.exe`);
		}

		for (const path of paths) {
			if (shellPathExists(path)) {
				return getBashShellConfig(path);
			}
		}

		// 3. 安装在其他位置的 Git Bash，通过 PATH 中的 git 查找。必须排在通用 bash.exe
		// 查找之前，因为后者通常会先找到 System32 下的 WSL 启动器。
		const gitBash = findGitBashOfGitOnPath();
		if (gitBash) {
			return getBashShellConfig(gitBash);
		}

		// 4. 回退：在 PATH 中查找 bash.exe（Cygwin、MSYS2、WSL 等）
		const bashOnPath = findExecutableOnPath("bash.exe");
		if (bashOnPath) {
			return getBashShellConfig(bashOnPath);
		}

		throw new Error(
			`No bash shell found. Options:\n` +
				`  1. Install Git for Windows: https://git-scm.com/download/win\n` +
				`  2. Add your bash to PATH (Cygwin, MSYS2, etc.)\n` +
				"  3. Set shellPath in settings.json\n\n" +
				`Searched Git Bash in:\n${paths.map((p) => `  ${p}`).join("\n")}\n` +
				"  the Git for Windows installation of git.exe on PATH",
		);
	}

	// Unix：先试 /bin/bash，再试 PATH 中的 bash，最后回退到 sh
	if (shellPathExists("/bin/bash")) {
		return getBashShellConfig("/bin/bash");
	}

	const bashOnPath = findExecutableOnPath("bash");
	if (bashOnPath) {
		return getBashShellConfig(bashOnPath);
	}

	return { shell: "sh", args: ["-c"] };
}

export function getShellEnv(): NodeJS.ProcessEnv {
	const binDir = getBinDir();
	const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
	const currentPath = process.env[pathKey] ?? "";
	const pathEntries = currentPath.split(delimiter).filter(Boolean);
	const hasBinDir = pathEntries.includes(binDir);
	const updatedPath = hasBinDir ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter);

	return {
		...process.env,
		[pathKey]: updatedPath,
	};
}

/**
 * 脱离的子进程必须被跟踪，以便在父进程收到关闭信号
 * （SIGHUP/SIGTERM）时将其杀掉。
 */
const trackedDetachedChildPids = new Set<number>();

export function trackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.add(pid);
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
}

// 使用受信任的 System32 可执行文件，避免清理逻辑依赖 PATH。
function getTaskkillPath(): string {
	return join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
}

/**
 * 杀掉进程及其所有子进程（跨平台）
 */
export function killProcessTree(pid: number): void {
	if (process.platform === "win32") {
		try {
			const child = spawn(getTaskkillPath(), ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				detached: true,
				windowsHide: true,
			});
			// 启动失败会异步发出 "error" 事件；消费它以免 Node 崩溃。
			child.once("error", () => {});
		} catch {
			// taskkill 失败时忽略错误。
		}
	} else {
		if (process.platform === "darwin") {
			// macOS 在释放组锁后逐个向组成员发信号。被杀的子进程可能在被杀 shell 收到信号前
			// 先唤醒正在等待的 shell，导致 `a; b` 在取消过程中启动 b（#11252）。先暂停进程组
			// 以缩小这个竞态窗口；这是尽力而为，不是原子冻结。SIGKILL 也会杀掉已暂停的进程。
			// Linux 在整个组信号期间持有 tasklist_lock；子进程退出通知需要写锁，因此 shell
			// 会在观察到被杀子进程退出之前收到信号。
			try {
				process.kill(-pid, "SIGSTOP");
			} catch {
				// 暂停失败不能阻止后续的 kill 尝试或单进程回退。
			}
		}
		// Unix / Linux / Mac 使用 SIGKILL
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			// 进程组 kill 失败时回退为只杀子进程
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// 进程已不存在
			}
		}
	}
}
