/**
 * @mini-pi/coding-agent 入口（M3 工具与 system prompt + M4 会话持久化）。
 *
 * 导出工具注册表、system prompt 组装与会话管理器；print CLI 在 src/cli.ts 中单独运行。
 */

export * from "./core/session-manager.ts";
export * from "./core/system-prompt.ts";
export * from "./core/tools/index.ts";
