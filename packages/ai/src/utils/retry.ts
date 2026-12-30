/**
 * 助手调用重试（对应原仓库 `packages/ai/src/utils/retry.ts` 的 M5 子集）。
 *
 * 职责：
 * - isRetryableAssistantError：按错误文本判断一次失败的 assistant 响应是否属于瞬态错误
 *   （限流、服务端 5xx、网络断开、流中断等），配额/计费/鉴权类错误不重试；
 * - retryDelayMs：指数退避，`baseDelayMs * 2^(attempt-1)`，默认上限 60 秒；
 * - retryAssistantCall：对「产出一条 AssistantMessage」的调用做有界重试，abort 立即终止。
 *
 * 与原仓库差异：去掉 RetryCallbacks（当前没有 UI 事件订阅方），其余规则保持一致。
 */

import type { AssistantMessage } from "../types.ts";

function buildProviderErrorPattern(patterns: readonly string[]): RegExp {
	return new RegExp(patterns.join("|"), "i");
}

/** 明确的账户/配额/账单类 429：不是瞬态限流，重试也不会成功。 */
const NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN = buildProviderErrorPattern([
	"GoUsageLimitError",
	"FreeUsageLimitError",
	"Monthly usage limit reached",
	"available balance",
	"insufficient_quota",
	"out of budget",
	"quota exceeded",
	"billing",
	"subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_workplace_individual_usage_limit_exceeded",
	'"code"\\s*:\\s*"?1308(?![0-9])',
	"reached (?:your monthly|today's) .*?(?:allowance|limit)",
	"Monthly Google AI Ultra allowance reached",
	"is not available on the Google AI Ultra plan",
]);

/** 可重试的瞬态错误：过载、限流、5xx、网络/传输失败、流提前结束、服务端建议重试。 */
const RETRYABLE_PROVIDER_ERROR_PATTERN = buildProviderErrorPattern([
	"overloaded",
	"server_busy",
	"servers are currently busy",
	"currently experiencing high demand",
	"model is at capacity",
	"admission ceiling",
	"rate.?limit",
	"too many requests",
	"^throttling error:",
	"rate increased too quickly",
	"(?<![a-z0-9])(?:429|500|502|503|504|520|524|525)(?![a-z0-9])",
	"service.?(?:is.?)?(?:temporarily.?)?unavailable",
	"provider.?(?:is.?)?temporarily.?unavailable",
	"server.?error",
	"internal.?error",
	"provider.?returned.?(?:an.?)?error",
	'"type"\\s*:\\s*"api_error"',
	"exceeded request buffer limit while retrying upstream",
	"unable to forward upstream",
	"upstream.?request.?failed",
	"upstream_stream_read_error",
	"stream was interrupted",
	"http/?2 stream failed",
	"upstream.?sse.?stream.?failed",
	"network.?error",
	"connection.?error",
	"connection.?refused",
	"connection.?lost",
	"connection.?closed",
	"other side closed",
	"fetch failed",
	"request to \\S+ failed, reason:",
	"getaddrinfo",
	"(?<![a-z0-9_])(?:ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE)(?![a-z0-9_])",
	"connection reset by peer",
	"ENOTFOUND",
	"EAI_AGAIN",
	"upstream.?connect",
	"reset before headers",
	"socket hang up",
	"socket connection was closed",
	"timed? out",
	"timeout",
	"terminated",
	"websocket.?closed",
	"websocket.?error",
	"websocket.?connection.?limit.?reached",
	"ended without",
	"stream ended before message_stop",
	"stream ended before a terminal response event",
	"http2 request did not get a response",
	"provider finish_reason: error",
	"provider stopped with: error",
	"provider stopped with: malformed_response",
	"returned an empty response",
	"stopped before completing the response",
	"stream disconnected before completion",
	"cut short after the reply had begun",
	"ended the response before it was complete",
	"connection to the provider was reset",
	"reported a failure while generating the response",
	"pending stream has been canceled",
	"retry delay",
	"you can retry your request",
	"try your request again",
	"please retry your request",
	"repeat the request later",
	"ResourceExhausted",
	"subscription_sharing_usage_unavailable",
	"subscription_sharing_user_unavailable",
]);

/** 重试策略：有界次数 + 指数退避；`maxAgentDelayMs` 上限默认 60 秒。 */
export interface RetryPolicy {
	enabled: boolean;
	/** 最大重试次数（0 表示不重试）；首次调用不计入重试次数。 */
	maxRetries: number;
	/** 退避基数（毫秒），第 n 次重试等待 `baseDelayMs * 2^(n-1)`（未计抖动）。 */
	baseDelayMs: number;
	/** 智能体层单次退避上限（毫秒），默认 60 秒。 */
	maxAgentDelayMs?: number;
}

export const DEFAULT_MAX_AGENT_RETRY_DELAY_MS = 60_000;

export function retryDelayMs(policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">, attempt: number): number {
	const delay = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
	const safeDelay = Number.isSafeInteger(delay) ? delay : Number.MAX_SAFE_INTEGER;
	return Math.min(safeDelay, policy.maxAgentDelayMs ?? DEFAULT_MAX_AGENT_RETRY_DELAY_MS);
}

class RetrySleepAbortError extends Error {
	constructor() {
		super("Aborted");
	}
}

/** 可中断的退避等待：signal 中止时以内部专用错误唤醒调用方。 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new RetrySleepAbortError());
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new RetrySleepAbortError());
		};
		const timeout = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * 对产出 AssistantMessage 的调用做有界重试。
 *
 * - 成功或 aborted 立即返回；
 * - 错误按 isRetryableAssistantError 分类，不可重试或次数耗尽立即返回最终错误消息；
 * - 退避期间被 abort 时，把最终错误消息归一化为 stopReason="aborted" 返回；
 * - policy 未启用时等价于直接调用 produce()。
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
): Promise<AssistantMessage> {
	const maxAttempts = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	for (;;) {
		const response = await produce();

		// abort 是终态，绝不重试。
		if (response.stopReason === "aborted") return response;

		// 非错误响应直接返回。
		if (response.stopReason !== "error") return response;

		// 不可重试、或重试预算已耗尽：返回最终错误消息。
		if (attempt >= maxAttempts || !isRetryableAssistantError(response)) return response;

		attempt++;
		const delayMs = retryDelayMs(policy!, attempt);
		try {
			await sleep(delayMs, signal);
		} catch (error) {
			if (error instanceof RetrySleepAbortError) {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
	}
}

/**
 * 判断一次失败的 assistant 响应是否像瞬态 provider/传输错误，供调用方决定是否重试。
 * 只做分类，不执行重试策略。
 */
export function isRetryableAssistantError(message: AssistantMessage): boolean {
	if (message.stopReason !== "error" || !message.errorMessage) return false;
	const errorMessage = message.errorMessage;
	if (NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN.test(errorMessage)) return false;
	return RETRYABLE_PROVIDER_ERROR_PATTERN.test(errorMessage);
}
