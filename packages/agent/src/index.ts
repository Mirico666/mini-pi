/**
 * M2 Agent 公共入口。
 *
 * 对应原仓库 `packages/agent/src/index.ts` 的当前子集：只导出 agent、agent-loop、types。
 * 暂不移植 proxy.ts（服务端转发代理流函数）与 stream-fn.ts（默认 streamFn 全局注册）。
 */

export * from "./agent.ts";
export * from "./agent-loop.ts";
export * from "./types.ts";
