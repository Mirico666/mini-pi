/**
 * 运行时配置路径（对应原仓库 `coding-agent/src/config.ts` 的路径子集）。
 *
 * M3 只移植了 `utils/shell.ts` 需要的 `getBinDir()`；
 * M4 会话持久化需要 agent 目录，因此补回 `getAgentDir()` 以及支持
 * `PI_CODING_AGENT_DIR` 覆盖（与原文一致，便于测试把会话写到临时目录）。
 *
 * 推迟到后续阶段：包资源路径、版本号、models/auth/settings/tools 等其余配置路径。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { normalizePath } from "./utils/paths.ts";

/** 环境变量：覆盖 agent 配置目录（默认 `~/.pi/agent`）。 */
export const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

/** Agent 配置根目录（默认 `~/.pi/agent`）；每次调用都读取环境变量，不在模块加载时缓存。 */
export function getAgentDir(): string {
	const envDir = process.env[ENV_AGENT_DIR];
	if (envDir) return normalizePath(envDir);
	return join(homedir(), ".pi", "agent");
}

/** 本地工具（fd/rg 等）目录；M3 不下载，只把它当作可选本地目录查找。 */
export function getBinDir(): string {
	return join(getAgentDir(), "bin");
}

