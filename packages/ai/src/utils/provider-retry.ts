/**
 * Provider 请求级重试（对应原仓库 `packages/ai/src/utils/provider-retry.ts` 的 M5 子集）。
 *
 * 复刻 OpenAI/Anthropic SDK 的重试语义，但退避等待可被 AbortSignal 中断：
 * - 可重试：x-should-retry=true、无 status（网络/传输失败）、408/409/429/5xx；
 * - 429/503 等响应带 retry-after-ms / retry-after 时按服务端要求等待，
 *   超过 maxRetryDelayMs（默认 60 秒）直接失败而不是干等；
 * - 401/403/400 等确定性错误与 abort 不重试。
 *
 * 与原仓库差异：去掉 onErrorResponse / noRetryStatuses（当前只有 fetch 适配器，
 * 不需要把失败响应上报给 onResponse 或按适配器排除特定状态码）。
 */

const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

/** retryProviderRequest 认识的错误形状：带 status / headers 字段的 Error（fetch 包装层自行构造）。 */
interface ProviderRetryOptions {
	maxRetries?: number;
	maxRetryDelayMs?: number;
	signal?: AbortSignal;
}

interface ProviderError extends Error {
	status: number | undefined;
	headers: Headers | undefined;
}

function isProviderError(error: unknown): error is ProviderError {
	if (!(error instanceof Error) || !("status" in error) || !("headers" in error)) return false;
	return (
		(error.status === undefined || typeof error.status === "number") &&
		(error.headers === undefined || error.headers instanceof Headers)
	);
}

function isRetryableProviderError(error: ProviderError): boolean {
	const shouldRetry = error.headers?.get("x-should-retry");
	if (shouldRetry === "true") return true;
	if (shouldRetry === "false") return false;

	if (error.status === undefined) return true;
	return error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500;
}

function validateServerRetryDelayMs(delayMs: number, maxRetryDelayMs: number | undefined, providerErrorMessage: string): number {
	const maxDelayMs = maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxDelayMs > 0 && delayMs > maxDelayMs) {
		throw new Error(
			`Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxDelayMs / 1000)}s). ${providerErrorMessage}`,
		);
	}
	return delayMs;
}

function getRetryDelayMs(error: ProviderError, retryIndex: number, maxRetryDelayMs: number | undefined): number {
	const retryAfterMs = error.headers?.get("retry-after-ms");
	if (retryAfterMs) {
		const value = Number.parseFloat(retryAfterMs);
		if (Number.isFinite(value)) return validateServerRetryDelayMs(value, maxRetryDelayMs, error.message);
	}

	const retryAfter = error.headers?.get("retry-after");
	if (retryAfter) {
		const seconds = Number.parseFloat(retryAfter);
		const delayMs = Number.isNaN(seconds) ? Date.parse(retryAfter) - Date.now() : seconds * 1000;
		if (Number.isFinite(delayMs)) return validateServerRetryDelayMs(delayMs, maxRetryDelayMs, error.message);
	}

	// 没有服务端提示时：0.5s 起步指数退避（上限 8s），加最多 25% 抖动。
	const exponentialDelay = Math.min(0.5 * 2 ** retryIndex, 8) * 1000;
	return exponentialDelay * (1 - Math.random() * 0.25);
}

function createAbortError(): Error {
	const error = new Error("Request aborted");
	error.name = "AbortError";
	return error;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(createAbortError());
			return;
		}

		const onAbort = () => {
			clearTimeout(timeout);
			reject(createAbortError());
		};
		const timeout = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * 以最多 `maxRetries` 次重试执行一次 provider 请求。
 * 默认不重试（maxRetries=0），由调用方按配置显式开启。
 */
export async function retryProviderRequest<T>(request: () => Promise<T>, options: ProviderRetryOptions = {}): Promise<T> {
	const maxRetries = options.maxRetries ?? 0;
	let retriesRemaining = maxRetries;

	for (;;) {
		try {
			return await request();
		} catch (error) {
			if (options.signal?.aborted) throw createAbortError();
			if (retriesRemaining <= 0 || !isProviderError(error) || !isRetryableProviderError(error)) throw error;

			const retryIndex = maxRetries - retriesRemaining;
			retriesRemaining--;
			await abortableSleep(getRetryDelayMs(error, retryIndex, options.maxRetryDelayMs), options.signal);
		}
	}
}
