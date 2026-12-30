/**
 * 上下文溢出识别（对应原仓库 `packages/ai/src/utils/overflow.ts` 的 M5 子集）。
 *
 * 三种信号：
 * 1. 报错型溢出：provider 返回 stopReason="error"，错误文本匹配各家的上下文超限措辞；
 * 2. 静默溢出：stopReason="stop" 成功返回，但 usage.input + cacheRead 已超过 contextWindow；
 * 3. length 截断型溢出：服务端把超长输入截到刚好塞满窗口，stopReason="length" 且 output=0、
 *    输入占满窗口的 99% 以上。
 *
 * isRecoverableLength 则用于区分「正常的 length 截断」与「疑似因上下文压力提前截断」：
 * 输出明显小于模型输出上限时才值得做一次压缩重试。
 *
 * 与原仓库差异：不导出仅测试用的 getOverflowPatterns()（测试直接测 isContextOverflow）。
 */

import type { AssistantMessage } from "../types.ts";

const OVERFLOW_PATTERNS = [
	/prompt (?:is )?too long/i,
	/prompt exceeds max length/i,
	/(?<![a-z0-9_])request_too_large(?![a-z0-9_])/i,
	/decoded body exceeds \d+ bytes/i,
	/input is too long for requested model/i,
	/exceeds the context window/i,
	/exceeds (?:the )?(?:model'?s )?maximum context length(?: of [\d,]+ tokens?|\s*\([\d,]+\))/i,
	/context window exceeded/i,
	/input token count.*exceeds the maximum/i,
	/maximum prompt length is \d+/i,
	/reduce the length of the messages/i,
	/maximum context length is \d+ tokens/i,
	/exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i,
	/input \(\d+ tokens\) is longer than the model'?s context length \(\d+ tokens\)/i,
	/exceeds the limit of \d+/i,
	/exceeds the available context size/i,
	/greater than the context length/i,
	/context window exceeds limit/i,
	/exceeded model token limit/i,
	/too large for model with \d+ maximum context length/i,
	/prompt has [\d,]+ tokens?, but the configured context size is [\d,]+ tokens?/i,
	/model_context_window_exceeded/i,
	/prompt too long; exceeded (?:max )?context length/i,
	/range of input length should be/i,
	/context[_ ]length[_ ]exceeded/i,
	/too many tokens/i,
	/token limit exceeded/i,
	// 413 一律视为请求体超限（只匹配错误开头，避免误伤正文里出现的 413）。
	/^(?:[\w -]+ API error \(413\):|413(?:\s|:|$))/i,
];

const CEREBRAS_BODYLESS_OVERFLOW_PATTERN = /^4(?:00|13)\s*(?:status code)?\s*\(no body\)/i;

/** 已知非溢出错误（限流、服务不可用前缀），即便同时命中溢出词也排除。 */
const NON_OVERFLOW_PATTERNS = [/^(Throttling error|Service unavailable):/i, /rate limit/i, /too many requests/i];

/**
 * 判断 assistant 消息是否表示上下文溢出。
 * @param contextWindow 模型上下文窗口；用于识别静默溢出与 length 截断型溢出。
 */
export function isContextOverflow(message: AssistantMessage, contextWindow?: number): boolean {
	// 情况 1：错误文本匹配溢出措辞（排除限流等非溢出错误）。
	if (message.stopReason === "error" && message.errorMessage) {
		const isNonOverflow = NON_OVERFLOW_PATTERNS.some((pattern) => pattern.test(message.errorMessage!));
		if (!isNonOverflow) {
			if (OVERFLOW_PATTERNS.some((pattern) => pattern.test(message.errorMessage!))) return true;
			if (message.provider === "cerebras" && CEREBRAS_BODYLESS_OVERFLOW_PATTERN.test(message.errorMessage)) return true;
		}
	}

	// 情况 2：静默溢出：成功返回，但输入 token 已超过上下文窗口。
	if (contextWindow && message.stopReason === "stop") {
		const inputTokens = message.usage.input + message.usage.cacheRead;
		if (inputTokens > contextWindow) return true;
	}

	// 情况 3：length 截断型溢出：输入占满窗口且没有任何输出空间。
	if (contextWindow && message.stopReason === "length" && message.usage.output === 0) {
		const inputTokens = message.usage.input + message.usage.cacheRead;
		if (inputTokens >= contextWindow * 0.99) return true;
	}

	return false;
}

/**
 * 判断一次 length 截断是否「疑似上下文压力导致」：
 * 输出 token 数小于模型原本允许的输出上限时，值得做一次压缩并重试。
 * @param desiredMaxOutput 压缩前请求实际使用的输出上限。
 */
export function isRecoverableLength(message: AssistantMessage, desiredMaxOutput: number): boolean {
	return message.stopReason === "length" && desiredMaxOutput > 0 && message.usage.output < desiredMaxOutput;
}
