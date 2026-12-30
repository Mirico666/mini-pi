/**
 * @mini-pi/coding-agent 入口（M3 工具与 system prompt + M4 会话持久化 + M5 上下文工程）。
 *
 * 导出工具注册表、system prompt、会话管理器、压缩/省略与会话循环；print CLI 在 src/cli.ts 中单独运行。
 */

export * from "./core/agent-session.ts";
export * from "./core/compaction/compaction.ts";
export * from "./core/messages.ts";
export * from "./core/session-manager.ts";
export * from "./core/system-prompt.ts";
export * from "./core/tools/index.ts";
