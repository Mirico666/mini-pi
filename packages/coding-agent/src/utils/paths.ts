/**
 * 路径归一化（对应原仓库 `coding-agent/src/utils/paths.ts` 的当前子集）。
 *
 * 当前只保留工具层实际调用到的三个函数：
 * - getPathComparisonKey / pathsEqual：file-mutation-queue 判断同文件并发写、会话 cwd 比较；
 * - normalizePath / resolvePath：path-utils 解析工具参数里的路径（~、file://、Unicode 空格、Windows shell 路径）。
 *
 * 推迟到后续阶段：canonicalizePath、isPathWithin、shortenHomePath、
 * getFileRevision、isLocalPath、getCwdRelativePath、formatPathRelativeToCwdOrAbsolute、
 * markPathIgnoredByCloudSync 等 UI/会话/扩展使用的能力。
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve as nodeResolvePath, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export interface PathInputOptions {
	/** 归一化前去掉首尾空白。 */
	trim?: boolean;
	/** 把开头的 `~` 展开为主目录，默认开启。 */
	expandTilde?: boolean;
	/** 用于展开 `~` 的主目录，默认 `os.homedir()`。 */
	homeDir?: string;
	/** 去掉开头的 `@`，用于 CLI 的 @file 路径。 */
	stripAtPrefix?: boolean;
	/** 把各种 Unicode 空格归一化为普通空格。 */
	normalizeUnicodeSpaces?: boolean;
}

/**
 * 比较文件系统路径用的键：解析后的绝对路径；在 Windows 上会转为小写，
 * 因为 Windows 路径不区分大小写（`c://Users` 和 `C://Users` 是同一个目录）。
 * 不访问文件系统。
 */
export function getPathComparisonKey(path: string): string {
	const pathApi = getPlatformPathApi();
	const resolvedPath = pathApi.resolve(path);
	return pathApi === win32 ? resolvedPath.toLowerCase() : resolvedPath;
}

/** 两个路径指向同一位置时返回 true（见 `getPathComparisonKey`）。 */
export function pathsEqual(left: string, right: string): boolean {
	return getPathComparisonKey(left) === getPathComparisonKey(right);
}

/** 当前平台的 `node:path` 规则，在调用时读取，方便测试模拟 Windows。 */
function getPlatformPathApi(): typeof win32 {
	return process.platform === "win32" ? win32 : posix;
}

/** 把 Git Bash、MSYS、Cygwin 和 WSL 的盘符路径转换为原生 Windows API 能接受的形式。 */
function normalizeWindowsShellPath(filePath: string): string {
	if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
	const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return filePath;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

export function normalizePath(input: string, options: PathInputOptions = {}): string {
	let normalized = options.trim ? input.trim() : input;
	if (options.normalizeUnicodeSpaces) {
		normalized = normalized.replace(UNICODE_SPACES, " ");
	}
	if (options.stripAtPrefix && normalized.startsWith("@")) {
		normalized = normalized.slice(1);
	}
	if (process.platform === "win32") {
		normalized = normalizeWindowsShellPath(normalized);
	}

	if (options.expandTilde ?? true) {
		const home = options.homeDir ?? homedir();
		if (normalized === "~") return home;
		if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
			return join(home, normalized.slice(2));
		}
	}

	if (/^file:\/\//.test(normalized)) {
		return fileURLToPath(normalized);
	}

	return normalized;
}

export function resolvePath(input: string, baseDir: string = process.cwd(), options: PathInputOptions = {}): string {
	const normalized = normalizePath(input, options);
	const normalizedBaseDir = normalizePath(baseDir);
	return isAbsolute(normalized) ? nodeResolvePath(normalized) : nodeResolvePath(normalizedBaseDir, normalized);
}
