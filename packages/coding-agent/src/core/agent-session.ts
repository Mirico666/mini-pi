/**
 * AgentSession（对应原仓库 `core/agent-session.ts` 的 M5 子集）。
 *
 * 在低层 Agent 之上补齐一条完整主线的会话行为：
 * - 持久化：订阅 Agent 事件，把每条 message_end 追加到 SessionManager，并转发给会话订阅者；
 * - 重试（5.2）：运行结束后的 assistant 错误按瞬态错误分类，指数退避后调用 `agent.continue()`，
 *   并把失败尝试从模型上下文省略（原仓库通过 context_edit 实现）；
 * - 溢出识别与恢复（5.3 / 5.6）：上下文溢出或可恢复的 length 截断时，压缩一次后继续重试，
 *   且只允许一次恢复尝试（防死循环）；
 * - 自动压缩（5.6）：上下文 token 超过「窗口 - reserveTokens」时触发 threshold 压缩；
 * - 手动压缩（5.4）：`compact()` 按切点生成摘要并写入 compaction 条目（供 CLI `--compact`）；
 * - 上下文重建（5.5）：压缩或省略后把 Agent 的消息刷新为 SessionManager 的 compaction 感知投影。
 *
 * 与原仓库的差异（详见 `docs/stage-05-context.md`）：
 * - 没有扩展系统（无 session_before_compact / session_compact / agent_settled 等扩展事件）；
 * - 不保留 `_failedResponse`（只用于虚拟模型路由的原因标注）；
 * - `context_edit` 只实现省略（replacement=null），因此 `_checkCompaction` 中去掉
 *   `assistantRetainedForExplicitRecovery` / `assistantUsageMatchesProjection` 的编辑簿记，改用
 *   「失败消息是否仍在当前投影中」判断；
 * - 阈值压缩只在一次运行结束后与下一次 prompt 之前检查，未接入原仓库 prepareNextTurn 的轮内检查；
 * - 没有 steering/followUp 队列与空闲等待，`prompt()` 在运行中直接报错；
 * - `subscribe` 不返回退订函数（当前 CLI 与测试不需要中途退订）。
 */

import type { Agent, AgentEvent, AgentMessage } from "@mini-pi/agent";
import {
	type AssistantMessage,
	DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	type Model,
	type RetryPolicy,
	retryDelayMs,
} from "@mini-pi/ai";
import {
	calculateContextTokens,
	compact,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	estimateContextTokens,
	prepareCompaction,
	shouldCompact,
} from "./compaction/compaction.ts";
import { getLatestCompactionEntry, type SessionManager } from "./session-manager.ts";

export type CompactionReason = "manual" | "threshold" | "overflow";

/** 默认重试策略（对应原仓库 settings-defaults 的 retry 默认值）。 */
const DEFAULT_RETRY_POLICY: RetryPolicy = {
	enabled: true,
	maxRetries: 3,
	baseDelayMs: 2000,
	maxAgentDelayMs: DEFAULT_MAX_AGENT_RETRY_DELAY_MS,
};

/** 会话事件：Agent 事件（agent_end 附带 willRetry）加上压缩/重试生命周期事件。 */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "agent_end" }>
	| { type: "agent_end"; messages: AgentMessage[]; willRetry: boolean }
	| { type: "compaction_start"; reason: CompactionReason }
	| {
			type: "compaction_end";
			reason: CompactionReason;
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| { type: "auto_retry_start"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string };

export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

export interface AgentSessionOptions {
	agent: Agent;
	sessionManager: SessionManager;
	/** 压缩设置，覆盖默认值（enabled / reserveTokens / keepRecentTokens）。 */
	compaction?: Partial<CompactionSettings>;
	/** assistant 调用重试策略，覆盖默认值（enabled / maxRetries / baseDelayMs / maxAgentDelayMs）。 */
	retry?: Partial<RetryPolicy>;
}

/** 可中断的退避等待：signal 中止时以异常唤醒调用方。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error("Retry aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timeout);
			reject(new Error("Retry aborted"));
		};
		const timeout = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

export class AgentSession {
	readonly agent: Agent;
	readonly sessionManager: SessionManager;
	private readonly compactionSettings: CompactionSettings;
	private readonly retryPolicy: RetryPolicy;
	private readonly listeners = new Set<AgentSessionEventListener>();
	private isAgentRunActive = false;
	/** 最近一条 assistant 消息（message_end 时记录），供运行结束后判断重试与压缩。 */
	private lastAssistantMessage: AssistantMessage | undefined;
	private retryAttempt = 0;
	private overflowRecoveryAttempted = false;
	private retryAbortController: AbortController | undefined;
	private manualCompactionAbortController: AbortController | undefined;
	private autoCompactionAbortController: AbortController | undefined;

	constructor(options: AgentSessionOptions) {
		this.agent = options.agent;
		this.sessionManager = options.sessionManager;
		this.compactionSettings = { ...DEFAULT_COMPACTION_SETTINGS, ...options.compaction };
		this.retryPolicy = { ...DEFAULT_RETRY_POLICY, ...options.retry };

		this.agent.subscribe(this._handleAgentEvent);

		// 新会话：把 Agent 开头的 system 消息写入会话（只写内存，第一条 user 消息出现才会落盘），
		// 这样 resume 时能通过 transcript 还原出同样的 system prompt 与工具声明。
		const initialSystemMessage = this.agent.state.messages[0];
		if (this.sessionManager.getEntries().length === 0 && initialSystemMessage?.role === "system") {
			this.sessionManager.appendMessage(initialSystemMessage);
		}
	}

	/** 订阅会话事件（Agent 事件 + 压缩/重试事件）。 */
	subscribe(listener: AgentSessionEventListener): void {
		this.listeners.add(listener);
	}

	private _emit(event: AgentSessionEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	/**
	 * 发送一条用户消息并跑完整个会话循环：
	 * 运行结束 → 重试 / 溢出恢复压缩 / 阈值压缩 → 需要时 `agent.continue()` 继续，直到真正结束。
	 */
	async prompt(text: string): Promise<void> {
		if (this.isAgentRunActive) {
			throw new Error("AgentSession is already processing. Wait for completion.");
		}

		// 发送前检查上次遗留的 assistant 响应（例如被中止的响应或离线期间跨过阈值）。
		// 这里不调用 agent.continue()：新的用户消息会在其后追加并触发新的请求。
		const lastAssistant = this._findLastAssistantMessage();
		if (lastAssistant) {
			await this._checkCompaction(lastAssistant, false);
		}

		this.isAgentRunActive = true;
		try {
			await this.agent.prompt(text);
			while (await this._handlePostAgentRun()) {
				await this.agent.continue();
			}
		} finally {
			this.isAgentRunActive = false;
		}
	}

	/**
	 * 手动压缩会话上下文（CLI `--compact`）：先中止进行中的操作，按切点生成摘要并写入 compaction 条目。
	 * 与自动压缩不同，手动压缩不会重试或继续被中断的回复。
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		this.abort();
		this.manualCompactionAbortController = new AbortController();
		this._emit({ type: "compaction_start", reason: "manual" });

		try {
			const model = this.agent.state.model;
			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, this.compactionSettings);
			if (!preparation) {
				const lastEntry = pathEntries[pathEntries.length - 1];
				if (lastEntry?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			const result = await this._runDefaultCompaction(
				preparation,
				model,
				customInstructions,
				this.manualCompactionAbortController.signal,
			);
			if (this.manualCompactionAbortController.signal.aborted) {
				throw new Error("Compaction cancelled");
			}

			this.sessionManager.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details);
			this._refreshFinalizedContext();
			this._emit({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false });
			return result;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const aborted = this.manualCompactionAbortController.signal.aborted;
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: undefined,
				aborted,
				willRetry: false,
				...(errorMessage === undefined ? {} : { errorMessage }),
			});
			throw error;
		} finally {
			this.manualCompactionAbortController = undefined;
		}
	}

	/** 中止当前 Agent 运行、退避等待以及（自动/手动）压缩。 */
	abort(): void {
		this.agent.abort();
		this.retryAbortController?.abort();
		this.autoCompactionAbortController?.abort();
		this.manualCompactionAbortController?.abort();
	}

	// =========================================================================
	// Agent 事件：转发、持久化与状态记录
	// =========================================================================

	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		// 新的用户输入开启新一轮，重置「溢出恢复只允许一次」的标记。
		if (event.type === "message_start" && event.message.role === "user") {
			this.overflowRecoveryAttempted = false;
		}

		this._emit(
			event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event,
		);

		if (event.type === "message_end") {
			if (
				event.message.role === "system" ||
				event.message.role === "user" ||
				event.message.role === "assistant" ||
				event.message.role === "toolResult"
			) {
				this.sessionManager.appendMessage(event.message);
			}

			if (event.message.role === "assistant") {
				const assistantMsg = event.message;
				this.lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this.overflowRecoveryAttempted = false;
				}
				// 成功的响应立即清零重试计数，避免跨多次 LLM 调用累积。
				if (assistantMsg.stopReason !== "error" && this.retryAttempt > 0) {
					this._emit({ type: "auto_retry_end", success: true, attempt: this.retryAttempt });
					this.retryAttempt = 0;
				}
			}
		}
	};

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		const policy = this.retryPolicy;
		if (!policy.enabled || this.retryAttempt >= policy.maxRetries) {
			return false;
		}
		for (let i = event.messages.length - 1; i >= 0; i--) {
			const message = event.messages[i]!;
			if (message.role === "assistant") {
				return this._isRetryableError(message);
			}
		}
		return false;
	}

	// =========================================================================
	// 运行后处理：重试与自动压缩
	// =========================================================================

	private async _handlePostAgentRun(): Promise<boolean> {
		const message = this.lastAssistantMessage;
		this.lastAssistantMessage = undefined;
		if (!message) return false;

		if (this._isRetryableError(message) && (await this._prepareRetry(message))) {
			return true;
		}

		if (message.stopReason === "error" && this.retryAttempt > 0) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this.retryAttempt,
				finalError: message.errorMessage,
			});
			this.retryAttempt = 0;
		}

		if (await this._checkCompaction(message)) {
			return true;
		}
		return false;
	}

	/** 上下文溢出不算可重试错误：它由压缩恢复处理，不参与退避重试。 */
	private _isRetryableError(message: AssistantMessage): boolean {
		const contextWindow = this._isSameModel(message) ? this.agent.state.model.contextWindow : 0;
		return !isContextOverflow(message, contextWindow) && isRetryableAssistantError(message);
	}

	private _isSameModel(message: AssistantMessage): boolean {
		const model = this.agent.state.model;
		return message.provider === model.provider && message.model === model.id;
	}

	/**
	 * 为可重试错误安排一次指数退避重试。
	 * @returns true 表示调用方应 `agent.continue()`；false 表示放弃（禁用/次数耗尽/被中止）。
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const policy = this.retryPolicy;
		if (!policy.enabled) return false;

		this.retryAttempt++;
		if (this.retryAttempt > policy.maxRetries) {
			// 保留已完成的尝试次数，交给 _handlePostAgentRun 发出最终失败事件。
			this.retryAttempt--;
			return false;
		}

		const delayMs = retryDelayMs(policy, this.retryAttempt);
		this._emit({
			type: "auto_retry_start",
			attempt: this.retryAttempt,
			maxAttempts: policy.maxRetries,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
		});

		// 先省略失败的尝试，重试请求就不会再看到这条错误响应；continue 也需要最后一条不是 assistant。
		this._omitRecoveryAttempt(message);

		this.retryAbortController = new AbortController();
		try {
			await sleep(delayMs, this.retryAbortController.signal);
		} catch {
			this._finishCancelledRetry();
			return false;
		} finally {
			this.retryAbortController = undefined;
		}
		return true;
	}

	private _finishCancelledRetry(): void {
		if (this.retryAttempt === 0) return;
		const attempt = this.retryAttempt;
		this.retryAttempt = 0;
		this._emit({ type: "auto_retry_end", success: false, attempt, finalError: "Retry cancelled" });
	}

	/** 把目标消息（失败尝试及其关联的工具结果）写入 context_edit 省略条目，并刷新 Agent 的消息列表。 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		const messages = this.agent.state.messages;
		const index = messages.findIndex((item) => item === message);
		const toolResults: AgentMessage[] = [];
		for (const item of index < 0 ? [] : messages.slice(index + 1)) {
			if (item.role === "assistant") break;
			if (item.role === "toolResult" && toolCallIds.has(item.toolCallId)) toolResults.push(item);
		}
		for (const target of [message, ...toolResults]) {
			const entryId = this._findPersistedMessageEntryId(target);
			if (!entryId) {
				throw new Error("Cannot omit recovery attempt because a message has no source entry");
			}
			this.sessionManager.appendContextEdit(entryId);
		}
		this._refreshFinalizedContext();
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const branch = this.sessionManager.getBranch();
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i]!;
			if (entry.type === "message" && entry.message === message) return entry.id;
		}
		return undefined;
	}

	// =========================================================================
	// 自动压缩
	// =========================================================================

	/**
	 * 判断一次 assistant 响应之后是否需要压缩：
	 * 1. 溢出且可重试：省略失败尝试 → 压缩 → 调用方继续重试（只允许一次恢复尝试）；
	 * 2. 溢出但响应成功（静默溢出）：压缩，不重试；
	 * 3. 未溢出但超过阈值：压缩，不重试。
	 * @returns 调用方是否应 `agent.continue()`
	 */
	private async _checkCompaction(assistantMessage: AssistantMessage, skipAbortedCheck = true): Promise<boolean> {
		const settings = this.compactionSettings;
		if (!settings.enabled) return false;
		if (skipAbortedCheck && assistantMessage.stopReason === "aborted") return false;

		const model = this.agent.state.model;
		const sameModel = this._isSameModel(assistantMessage);
		const contextWindow = model.contextWindow;

		// 早于最近一次压缩的 assistant 响应反映的是旧上下文，不能用来触发新的压缩。
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) return false;

		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantIsProjected = currentProjection.messages.includes(assistantMessage);
		const contextOverflow = sameModel && assistantIsProjected && isContextOverflow(assistantMessage, contextWindow);
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, model.maxTokens);

		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// 响应本身成功（例如静默溢出）：压缩但不重试，无法从已完成的 assistant 消息 continue。
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this.overflowRecoveryAttempted) {
				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				this._emit({
					type: "compaction_end",
					reason: "overflow",
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage,
				});
				return false;
			}

			this.overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			return await this._runAutoCompaction("overflow", willRetry);
		}

		// 阈值检查：error 或 usage 全 0 的响应拿不到有效用量，退回按消息估算。
		let contextTokens: number;
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			if (estimate.lastUsageIndex !== null) {
				// 被保留的压缩前消息带有旧的大用量，若拿它触发压缩会在刚压缩完后立刻重复压缩。
				const usageMsg = messages[estimate.lastUsageIndex]!;
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					usageMsg.timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}

		if (shouldCompact(contextTokens, contextWindow, settings)) {
			return await this._runAutoCompaction("threshold", false);
		}
		return false;
	}

	/**
	 * 执行 threshold / overflow 自动压缩并写入 compaction 条目。
	 * 失败或中止只发出 compaction_end 事件并返回 false（不抛出，避免打断主流程）。
	 */
	private async _runAutoCompaction(reason: "overflow" | "threshold", willRetry: boolean): Promise<boolean> {
		const model = this.agent.state.model;
		let abortController: AbortController | undefined;
		let started = false;

		try {
			const pathEntries = this.sessionManager.getBranch();
			const preparation = prepareCompaction(pathEntries, this.compactionSettings);
			if (!preparation) return false;

			abortController = new AbortController();
			this.autoCompactionAbortController = abortController;
			started = true;
			this._emit({ type: "compaction_start", reason });
			abortController.signal.throwIfAborted();

			const result = await this._runDefaultCompaction(preparation, model, undefined, abortController.signal);
			abortController.signal.throwIfAborted();

			this.sessionManager.appendCompaction(result.summary, result.firstKeptEntryId, result.tokensBefore, result.details);
			this._refreshFinalizedContext();
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
			return willRetry;
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = abortController?.signal.aborted === true;
			if (started) {
				const errorMessage = aborted
					? undefined
					: reason === "overflow"
						? `Context overflow recovery failed: ${message}`
						: `Auto-compaction failed: ${message}`;
				this._emit({
					type: "compaction_end",
					reason,
					result: undefined,
					aborted,
					willRetry: false,
					...(errorMessage === undefined ? {} : { errorMessage }),
				});
			}
			return false;
		} finally {
			if (this.autoCompactionAbortController === abortController) {
				this.autoCompactionAbortController = undefined;
			}
		}
	}

	/** 生成内置压缩摘要：解析当前模型的 API key，并在摘要调用上应用同一套重试策略。 */
	private async _runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
	): Promise<CompactionResult> {
		const apiKey = await this.agent.getApiKey?.(model.provider);
		return compact(
			preparation,
			model,
			apiKey,
			customInstructions,
			signal,
			this.agent.streamFunction,
			this.retryPolicy,
		);
	}

	/** 把 Agent 的消息列表刷新为 SessionManager 当前的 compaction 感知投影。 */
	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		this.agent.state.messages = projection.messages;
	}

	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i]!;
			if (message.role === "assistant") return message;
		}
		return undefined;
	}
}
