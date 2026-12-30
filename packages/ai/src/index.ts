/**
 * 模型层公共入口（M1 类型/事件流/假模型 + M2 补齐的 transcript / validation + M3 的 OpenAI 兼容适配器 + M5 重试与溢出识别）。
 *
 * 对应原仓库 `packages/ai/src/index.ts` 的子集：只导出已实现并验证过的符号。
 * 未实现的模块（真实 provider 适配、模型目录、鉴权等）不在这里占位。
 */

export * from "./types.ts";
export * from "./utils/event-stream.ts";
export * from "./utils/text.ts";
export * from "./utils/transcript.ts";
export * from "./utils/validation.ts";
export * from "./providers/faux.ts";
export * from "./utils/sse.ts";
export * from "./utils/json-parse.ts";
export * from "./utils/uuid.ts";
export * from "./utils/retry.ts";
export * from "./utils/overflow.ts";
export * from "./utils/provider-retry.ts";
export * from "./api/openai-completions.ts";
