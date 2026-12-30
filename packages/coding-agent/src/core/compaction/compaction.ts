/**
 * 上下文压缩的核心纯逻辑（对应原仓库 `core/compaction/compaction.ts` 的 M5 子集）。
 *
 * 流程：
 * 1. `prepareCompaction(pathEntries, settings)`：从当前分支路径构建投影，按 `keepRecentTokens`
 *    从后往前累加估算 token，选出保留区的起点（切点不落在 toolResult 上）；切点落在 turn 中间时
 *    返回 `isSplitTurn` 与 `turnPrefixMessages`；同时收集要摘要的消息、上一次摘要和读写文件记录。
 * 2. `compact(preparation, ...)`：调用模型生成结构化摘要（首次/增量更新/拆分 turn 各自的提示词），
 *    合并后追加文件列表，返回 `CompactionResult` 交给 SessionManager 写成 compaction 条目。
 *
 * 与原仓库的差异（均已记录在 `docs/stage-05-context.md`）：
 * - 只保留消息 / compaction / context_edit 三种条目，没有 bashExecution / custom / branchSummary；
 * - 摘要调用的 usage 不回传（原仓库用于统计与计费），`CompactionResult` 不含 usage / estimatedTokensAfter；
 * - 不保留仅供测试的独立 `findCutPoint`，切点规则通过 `prepareCompaction` 的保留区/拆分结果覆盖；
 * - `estimateTokens` 只处理本项目的消息角色，不处理嵌套工具调用等扩展消息。
 */

import type { AgentMessage, StreamFn } from "@mini-pi/agent";
import {
	type AssistantMessage,
	contentText,
	getCurrentSystemMessage,
	type Model,
	normalizeContext,
	type RetryPolicy,
	retryAssistantCall,
	type Usage,
} from "@mini-pi/ai";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionProjection,
} from "../session-manager.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.ts";

// ============================================================================
// 类型与默认值
// ============================================================================

/** 写入 CompactionEntry.details 的文件追踪信息。 */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
}

/** `compact()` 的结果；SessionManager 负责补上条目 id 与 parentId。 */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	details?: T;
}

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

// ============================================================================
// Token 估算
// ============================================================================

/** 计算一次响应的上下文占用 token：优先用 totalTokens，否则累加各分量。 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/** 读取 assistant 消息的有效 usage；aborted / error / 全 0 的响应不算有效用量。 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role !== "assistant") return undefined;
	if (
		msg.stopReason !== "aborted" &&
		msg.stopReason !== "error" &&
		msg.usage &&
		calculateContextTokens(msg.usage) > 0
	) {
		return msg.usage;
	}
	return undefined;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]!);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	/** 最近一次有效 usage 所在的消息下标；没有有效 usage 时为 null。 */
	lastUsageIndex: number | null;
}

/**
 * 估算上下文 token：以最近一次有效 assistant usage 为准，加上其后追加消息的估算值。
 * 没有有效 usage 时退回全部消息的字符估算。
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return { tokens: estimated, lastUsageIndex: null };
	}

	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]!);
	}

	return {
		tokens: calculateContextTokens(usageInfo.usage) + trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

/**
 * 估算压缩后投影的上下文 token。若最近一次有效 usage 来自最近一次压缩/省略之前，
 * 该 usage 已经不能代表当前上下文，改为直接按当前投影消息估算。
 */
function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		let projectedMessageIndex = 0;
		let usageEntryId: string | undefined;
		for (const entry of projection.entries) {
			const nextMessageIndex = projectedMessageIndex + entry.messages.length;
			if (estimate.lastUsageIndex < nextMessageIndex) {
				usageEntryId = entry.sourceEntry.id;
				break;
			}
			projectedMessageIndex = nextMessageIndex;
		}

		const usageEntryIndex = usageEntryId
			? branchEntries.findIndex((entry) => entry.id === usageEntryId)
			: -1;
		let latestInvalidatingEntryIndex = -1;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i]!;
			if (entry.type === "context_edit" || entry.type === "compaction") {
				latestInvalidatingEntryIndex = i;
				break;
			}
		}
		if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;
	}

	const currentSystem = getCurrentSystemMessage(projection.messages);
	let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
	for (const message of projection.messages) {
		if (message.role !== "system") tokens += estimateTokens(message);
	}
	return { tokens, lastUsageIndex: null };
}

/** 是否达到自动压缩阈值：上下文 token 超过「窗口 - 预留输出」。 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

const ESTIMATED_IMAGE_CHARS = 4800;

function estimateTextAndImageContentChars(content: string | ReadonlyArray<{ type: string; text?: string }>): number {
	if (typeof content === "string") {
		return content.length;
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/** 按 chars/4 粗略估算一条消息的 token（偏保守）。 */
function estimateTokens(message: AgentMessage): number {
	let chars = 0;

	switch (message.role) {
		case "system": {
			chars = estimateTextAndImageContentChars(message.content);
			if (message.sections) {
				for (const section of Object.values(message.sections)) {
					if (section) chars += section.length;
				}
			}
			if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
			return Math.ceil(chars / 4);
		}
		case "user": {
			chars = estimateTextAndImageContentChars(message.content);
			return Math.ceil(chars / 4);
		}
		case "assistant": {
			for (const block of message.content) {
				if (block.type === "text") {
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + JSON.stringify(block.arguments).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "toolResult": {
			chars = estimateTextAndImageContentChars(message.content);
			return Math.ceil(chars / 4);
		}
		case "compactionSummary": {
			chars = message.summary.length;
			return Math.ceil(chars / 4);
		}
	}
}

// ============================================================================
// 切点识别
// ============================================================================

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "compactionSummary":
			return true;
		case "system":
		case "toolResult":
			return false;
	}
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "compactionSummary":
			return true;
		case "system":
		case "assistant":
		case "toolResult":
			return false;
	}
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction" || entry.sourceEntry.type === "context_edit") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(
	entries: ProjectedSessionEntry[],
	entryIndex: number,
	startIndex: number,
): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i]!)) return i;
	}
	return -1;
}

export interface CutPointResult {
	/** 保留区第一条目的下标。 */
	firstKeptEntryIndex: number;
	/** 被拆开的 turn 的起始 user 消息下标；不拆分时为 -1。 */
	turnStartIndex: number;
	/** 切点是否落在 turn 中间（切点不是 user 消息）。 */
	isSplitTurn: boolean;
}

/**
 * 在投影后的条目上找切点：从后往前累加 token，达到 `keepRecentTokens` 后停在最近的
 * user / assistant 消息上（绝不切在 toolResult，它必须紧跟发起它的工具调用）。
 */
function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i]!;
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]!;
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i]!.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			// 优先选当前条目或之后最近的合法切点；尾部 toolResult 自身就超预算时，
			// 退回到它前面的 assistant 工具调用，而不是整个会话的起点。
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1]!;
			break;
		}
	}

	// 跳过切点前紧邻的、不产生模型消息的条目（context_edit 等），但不跨过 compaction。
	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1]!;
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}

	const startsTurn = isProjectedTurnStart(entries[cutIndex]!);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

// ============================================================================
// 压缩准备
// ============================================================================

export interface CompactionPreparation {
	/** 保留区第一条目的 id。 */
	firstKeptEntryId: string;
	/** 将被摘要并丢弃的消息。 */
	messagesToSummarize: AgentMessage[];
	/** 拆分 turn 时，被切开那一轮里位于切点之前的消息。 */
	turnPrefixMessages: AgentMessage[];
	/** 切点是否落在 turn 中间。 */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** 上一次压缩的摘要，用于增量更新；没有则为 undefined。 */
	previousSummary?: string;
	/** 从待摘要消息与上次压缩 details 中收集到的文件操作。 */
	fileOps: FileOperations;
	settings: CompactionSettings;
}

/**
 * 从压缩投影里取出参与摘要的消息。
 * compaction 条目与 system 消息不参与（system 由 compaction 的 systemMessage 负责回放）。
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction" || entry.sourceEntry.type === "context_edit") return [];
	return entry.messages.filter((message) => message.role !== "system");
}

/** 汇总文件操作：上次压缩 details 里记录的文件 + 本次待摘要消息里的工具调用。 */
function extractFileOperations(messages: AgentMessage[], previousCompaction: CompactionEntry | null): FileOperations {
	const fileOps = createFileOps();
	if (previousCompaction?.details) {
		const details = previousCompaction.details as CompactionDetails;
		if (Array.isArray(details.readFiles)) {
			for (const file of details.readFiles) fileOps.read.add(file);
		}
		if (Array.isArray(details.modifiedFiles)) {
			for (const file of details.modifiedFiles) fileOps.edited.add(file);
		}
	}
	for (const message of messages) {
		extractFileOpsFromMessage(message, fileOps);
	}
	return fileOps;
}

/**
 * 准备一次压缩：决定保留区、待摘要消息与拆分 turn 的前缀。
 * 会话最后一个条目已是 compression 或没有可摘要内容时返回 undefined。
 */
export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
): CompactionPreparation | undefined {
	if (pathEntries.length > 0 && pathEntries[pathEntries.length - 1]!.type === "compaction") {
		return undefined;
	}

	const projection = buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries;
	// 最新 compaction 投影在最前；保留区里的旧 compaction 原始条目投影为空，这里只认有摘要的那个。
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let previousCompaction: CompactionEntry | null = null;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousCompaction = projectedEntries[prevCompactionIndex]!.sourceEntry as CompactionEntry;
		previousSummary = previousCompaction.summary;
		// 投影已经把上次压缩保留的尾部拼成连续条目，从摘要之后开始考虑增量压缩。
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens;
	const cutPoint = findProjectedCutPoint(projectedEntries, boundaryStart, boundaryEnd, settings.keepRecentTokens);

	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesFromProjectedEntryForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesFromProjectedEntryForCompaction)
		: [];

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	const fileOps = extractFileOperations(messagesToSummarize, previousCompaction);
	if (cutPoint.isSplitTurn) {
		for (const message of turnPrefixMessages) {
			extractFileOpsFromMessage(message, fileOps);
		}
	}

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

// ============================================================================
// 摘要生成
// ============================================================================

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/**
 * 摘要响应不可安全持久化时返回错误信息：
 * - error：请求失败；
 * - length：输出被 token 上限截断，摘要不完整，不能当检查点。
 */
function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	return undefined;
}

/**
 * 所有摘要调用共用的入口：构造单条 user 消息的独立请求，并交给 retryAssistantCall 做瞬态重试。
 * 摘要不携带会话上下文，模型只看到序列化后的对话文本。
 */
async function completeSummarization(
	promptText: string,
	model: Model<any>,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	retry: RetryPolicy | undefined,
): Promise<AssistantMessage> {
	const context = normalizeContext({
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	});
	const produce = async (): Promise<AssistantMessage> => (await streamFn(model, context, { signal, apiKey })).result();
	return retryAssistantCall(produce, retry, signal);
}

/** 生成（或增量更新）一段对话的摘要。 */
async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
	customInstructions: string | undefined,
	previousSummary: string | undefined,
	streamFn: StreamFn,
	retry: RetryPolicy | undefined,
): Promise<string> {
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);

	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const response = await completeSummarization(promptText, model, apiKey, signal, streamFn, retry);
	const failure = getSummarizationFailure(response, "Summarization");
	if (failure) throw new Error(failure);
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Summarization attempted to call a tool");
	}
	return contentText(response.content);
}

/** 拆分 turn 时，为切点之前那半轮对话生成独立的「Turn Context」摘要。 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	retry: RetryPolicy | undefined,
	customInstructions: string | undefined,
): Promise<string> {
	const llmMessages = convertToLlm(messages);
	const conversationText = serializeConversation(llmMessages);
	let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	if (customInstructions) {
		promptText = `${promptText}\n\nAdditional focus: ${customInstructions}`;
	}

	const response = await completeSummarization(promptText, model, apiKey, signal, streamFn, retry);
	const failure = getSummarizationFailure(response, "Turn prefix summarization");
	if (failure) throw new Error(failure);
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Turn prefix summarization attempted to call a tool");
	}
	return contentText(response.content);
}

// ============================================================================
// 主入口
// ============================================================================

/**
 * 按准备好的切分生成压缩摘要。
 * 拆分 turn 时分别生成历史摘要与 turn 前缀摘要并合并；最后附加读写文件列表。
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	customInstructions: string | undefined,
	signal: AbortSignal | undefined,
	streamFn: StreamFn,
	retry?: RetryPolicy,
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
	} = preparation;

	let summary: string;
	if (isSplitTurn && turnPrefixMessages.length > 0) {
		let historyText = previousSummary ?? "No prior history.";
		if (messagesToSummarize.length > 0) {
			historyText = await generateSummary(
				messagesToSummarize,
				model,
				apiKey,
				signal,
				customInstructions,
				previousSummary,
				streamFn,
				retry,
			);
		}
		const turnPrefixText = await generateTurnPrefixSummary(
			turnPrefixMessages,
			model,
			apiKey,
			signal,
			streamFn,
			retry,
			customInstructions,
		);
		summary = `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixText}`;
	} else {
		summary = await generateSummary(
			messagesToSummarize,
			model,
			apiKey,
			signal,
			customInstructions,
			previousSummary,
			streamFn,
			retry,
		);
	}

	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		details: { readFiles, modifiedFiles } as CompactionDetails,
	};
}
