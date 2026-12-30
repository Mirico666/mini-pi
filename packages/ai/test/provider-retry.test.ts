/**
 * M5 provider 请求级重试（步骤 5.2）：状态码分类、Retry-After、上限、abort。
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { retryProviderRequest } from "../src/utils/provider-retry.ts";

class FakeProviderError extends Error {
	status: number | undefined;
	headers: Headers | undefined;

	constructor(message: string, status?: number, headers?: Record<string, string>) {
		super(message);
		this.name = "FakeProviderError";
		this.status = status;
		this.headers = headers ? new Headers(headers) : undefined;
	}
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("retryProviderRequest（5.2）", () => {
	it("5xx/429/网络错误可重试，重试成功返回结果", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const promise = retryProviderRequest(
			async () => {
				calls++;
				if (calls === 1) throw new FakeProviderError("HTTP 500", 500);
				if (calls === 2) throw new FakeProviderError("fetch failed");
				return "ok";
			},
			{ maxRetries: 2 },
		);
		await vi.advanceTimersByTimeAsync(5_000);
		await expect(promise).resolves.toBe("ok");
		expect(calls).toBe(3);
	});

	it("429 按 Retry-After 等待（retry-after 秒数）", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const promise = retryProviderRequest(
			async () => {
				calls++;
				if (calls === 1) throw new FakeProviderError("HTTP 429", 429, { "retry-after": "2" });
				return "ok";
			},
			{ maxRetries: 1 },
		);
		let settled = false;
		void promise.then(
			() => {
				settled = true;
			},
			() => {},
		);

		await vi.advanceTimersByTimeAsync(1_999);
		expect(settled).toBe(false);
		expect(calls).toBe(1);

		await vi.advanceTimersByTimeAsync(1);
		await expect(promise).resolves.toBe("ok");
		expect(calls).toBe(2);
	});

	it("优先读取 retry-after-ms", async () => {
		vi.useFakeTimers();
		let calls = 0;
		const promise = retryProviderRequest(
			async () => {
				calls++;
				if (calls === 1) {
					throw new FakeProviderError("HTTP 429", 429, { "retry-after": "120", "retry-after-ms": "5" });
				}
				return "ok";
			},
			{ maxRetries: 1 },
		);
		await vi.advanceTimersByTimeAsync(4);
		expect(calls).toBe(1);
		await vi.advanceTimersByTimeAsync(1);
		await expect(promise).resolves.toBe("ok");
	});

	it("401 与 x-should-retry=false 不重试；x-should-retry=true 覆盖状态码", async () => {
		let unauthorizedCalls = 0;
		await expect(
			retryProviderRequest(
				async () => {
					unauthorizedCalls++;
					throw new FakeProviderError("HTTP 401", 401);
				},
				{ maxRetries: 3 },
			),
		).rejects.toThrow("HTTP 401");
		expect(unauthorizedCalls).toBe(1);

		vi.useFakeTimers();
		let stopCalls = 0;
		const stopPromise = retryProviderRequest(
			async () => {
				stopCalls++;
				throw new FakeProviderError("HTTP 500", 500, { "x-should-retry": "false" });
			},
			{ maxRetries: 3 },
		);
		await expect(stopPromise).rejects.toThrow("HTTP 500");
		expect(stopCalls).toBe(1);

		let forcedCalls = 0;
		const forcedPromise = retryProviderRequest(
			async () => {
				forcedCalls++;
				if (forcedCalls === 1) throw new FakeProviderError("HTTP 400", 400, { "x-should-retry": "true" });
				return "ok";
			},
			{ maxRetries: 1 },
		);
		await vi.advanceTimersByTimeAsync(5_000);
		await expect(forcedPromise).resolves.toBe("ok");
		expect(forcedCalls).toBe(2);
	});

	it("服务端要求的等待超过 maxRetryDelayMs 时直接失败", async () => {
		let calls = 0;
		await expect(
			retryProviderRequest(
				async () => {
					calls++;
					throw new FakeProviderError("HTTP 429", 429, { "retry-after": "120" });
				},
				{ maxRetries: 2, maxRetryDelayMs: 60_000 },
			),
		).rejects.toThrow("Server requested 120s retry delay (max: 60s)");
		expect(calls).toBe(1);
	});

	it("退避等待期间 abort 立即失败", async () => {
		vi.useFakeTimers();
		const controller = new AbortController();
		let calls = 0;
		const promise = retryProviderRequest(
			async () => {
				calls++;
				throw new FakeProviderError("HTTP 429", 429, { "retry-after": "10" });
			},
			{ maxRetries: 1, signal: controller.signal },
		);
		const rejection = expect(promise).rejects.toMatchObject({ name: "AbortError", message: "Request aborted" });
		await vi.advanceTimersByTimeAsync(100);
		controller.abort();
		await rejection;
		expect(calls).toBe(1);
	});
});
