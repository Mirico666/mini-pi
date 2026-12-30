/**
 * 会话树与 JSONL 持久化（对应原仓库 `coding-agent/src/core/session-manager.ts` 的 M4+M5 子集）。
 *
 * 核心设计（与原仓库一致）：
 * - 每条会话是一个 append-only 的 JSONL 文件：第一行是 header，后面每行是一个带
 *   `id` / `parentId` / `timestamp` 的 entry（message 或 compaction），用 parentId 组成树；
 * - `leafId` 指向当前分支的末端；append 在 leaf 下挂子节点并推进 leaf；
 * - 内存中维护 `byId` 索引；写文件时懒创建：只有出现 user/assistant 消息才落盘；
 * - `buildSessionContext()` 从 leaf 沿 parentId 回溯到根，按最新 compaction 裁剪后
 *   还原为模型消息（摘要消息 + firstKeptEntryId 之后的尾部）。
 *
 * M5 新增：CompactionEntry / ContextEditEntry（仅省略语义）/ appendCompaction / appendContextEdit /
 * getBranch / buildSessionProjection / getLatestCompactionEntry；buildContextEntries 变为 compaction 感知。
 * buildSessionProjection 会把被 context_edit 指向的目标条目投影为空（恢复重试前丢弃失败尝试）。
 *
 * 推迟到 M6 的机制（原仓库有、当前 CLI 没有入口）：
 * - 非对话条目（usage / custom / label / session_info）及其读取方法；
 * - 树与分支操作（getTree / getChildren / getEntry / getLeafId / getHeader / branch / resetLeaf /
 *   createBranchedSession）；/tree /fork /clone 交互命令在 M6 6.5；
 * - 内存模式 inMemory()、按显式 id 建会话（NewSessionOptions、assertValidSessionId）；
 * - v1→v2→v3 旧格式迁移、context_edit 的替换语义（replacement 内容改写）、session 列表（list/listAll/findById）；
 * - header 发现用 `readFileSync` 简化实现（原文用分块 readSync + 字节上限）。
 */

import type { AgentMessage } from "@mini-pi/agent";
import { getCurrentSystemMessage, type SystemMessage, uuidv7 } from "@mini-pi/ai";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getAgentDir } from "../config.ts";
import { normalizePath, pathsEqual, resolvePath } from "../utils/paths.ts";
import { createCompactionSummaryMessage } from "./messages.ts";

export const CURRENT_SESSION_VERSION = 3;

export interface SessionHeader {
	type: "session";
	version?: number;
	id: string;
	timestamp: string;
	cwd: string;
}

export interface SessionEntryBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

/** 对话消息条目：message 可以是 system / user / assistant / toolResult。 */
export interface SessionMessageEntry extends SessionEntryBase {
	type: "message";
	message: AgentMessage;
}

/** 压缩条目：summary 替代 firstKeptEntryId 之前的旧消息，第一次写入后即为 leaf 的子节点。 */
export interface CompactionEntry<T = unknown> extends SessionEntryBase {
	type: "compaction";
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** 默认压缩记录读写过的文件列表，扩展可自定义结构。 */
	details?: T;
	/** 压缩边界处完整的 prompt 与工具状态，用于压缩后回放 system 消息。 */
	systemMessage?: SystemMessage;
}

/**
 * 上下文编辑条目：让目标条目在模型投影中不可见，或改写其内容。
 * 当前只实现「省略」（replacement 恒为 null）：重试 / 溢出恢复前丢弃失败的 assistant 尝试及其工具结果。
 * 原仓库的 replacement 内容替换推迟到 M6（没有调用方）。
 */
export interface ContextEditEntry extends SessionEntryBase {
	type: "context_edit";
	targetId: string;
	/** 恒为 null：表示从上下文省略目标条目。字段保留是为了与原仓库 JSONL 形状兼容。 */
	replacement: null;
}

/** 当前阶段支持的会话条目：消息、压缩与上下文省略（其余非对话条目推迟到 M6）。 */
export type SessionEntry = SessionMessageEntry | CompactionEntry | ContextEditEntry;

/** 文件中的一行：header 或普通 entry。 */
export type FileEntry = SessionHeader | SessionEntry;

/** 投影后的单条会话条目：源条目 + 它对模型可见的消息（压缩/状态条目可能为空）。 */
export interface ProjectedSessionEntry {
	sourceEntry: SessionEntry;
	messages: AgentMessage[];
}

/** 从 leaf 路径投影出的模型上下文：上下文消息 + 会话最后使用的模型。 */
export interface SessionProjection {
	entries: ProjectedSessionEntry[];
	messages: AgentMessage[];
	model: { provider: string; modelId: string } | null;
}

/** buildSessionContext() 的结果：从根到 leaf 路径上还原出的模型消息与最近模型。 */
export interface SessionContext {
	messages: AgentMessage[];
	model: { provider: string; modelId: string } | null;
}

function createSessionId(): string {
	return uuidv7();
}

/** 生成唯一的短 ID（8 位十六进制字符，带碰撞检查）。 */
function generateId(byId: { has(id: string): boolean }): string {
	for (let i = 0; i < 100; i++) {
		const id = randomUUID().slice(0, 8);
		if (!byId.has(id)) return id;
	}
	// 万一发生碰撞，回退为完整 UUID
	return randomUUID();
}

function parseSessionEntryLine(line: string): FileEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as FileEntry;
	} catch {
		// 跳过格式错误的行
		return null;
	}
}

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;

/**
 * 读取 JSONL 会话文件。
 *
 * 从原仓库 `loadEntriesFromFile` 原样复制：分块读取、跳过坏行、校验第一条有效行必须是
 * session header；如果最后一个有效记录缺少换行符，补一个 `\n` 以免后续 append 拼到同一行。
 * 不是合法 session 的文件返回空数组且不修改文件。
 */
export function loadEntriesFromFile(filePath: string): FileEntry[] {
	const resolvedFilePath = normalizePath(filePath);
	if (!existsSync(resolvedFilePath)) return [];

	const entries: FileEntry[] = [];
	let pending = "";
	const fd = openSync(resolvedFilePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		while (true) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;

			const text = decoder.write(buffer.subarray(0, bytesRead));
			// 只扫描新文本，因此比读取缓冲区更长的行不会在每次读取时被重复扫描。
			let lineStart = 0;
			let newlineIndex = text.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				const entry = parseSessionEntryLine(pending + text.slice(lineStart, newlineIndex));
				if (entry) entries.push(entry);
				pending = "";
				lineStart = newlineIndex + 1;
				newlineIndex = text.indexOf("\n", lineStart);
			}
			pending += text.slice(lineStart);
		}

		pending += decoder.end();
		const finalEntry = parseSessionEntryLine(pending);
		if (finalEntry) entries.push(finalEntry);
	} finally {
		closeSync(fd);
	}

	// 修复文件之前先校验 session header。
	if (entries.length === 0) return entries;
	const header = entries[0]!;
	if (header.type !== "session" || typeof (header as { id?: unknown }).id !== "string") {
		return [];
	}

	if (pending) appendFileSync(resolvedFilePath, "\n");
	return entries;
}

/** 解析一行 header 候选：空白/坏行返回 undefined 继续扫描，非 header 返回 null，header 返回自身。 */
function parseSessionHeaderCandidate(line: string): SessionHeader | null | undefined {
	if (!line.trim()) return undefined;
	const entry = parseSessionEntryLine(line);
	if (!entry) return undefined;
	if (entry.type !== "session" || typeof (entry as { id?: unknown }).id !== "string") return null;
	return entry;
}

/**
 * 简化版 header 读取：一次读入文本并按行找第一条有效 header。
 * 原仓库为超大文件做了分块与 1MB 扫描上限，当前阶段不需要。
 */
function readSessionHeader(filePath: string): SessionHeader | null {
	let content: string;
	try {
		content = readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
	for (const line of content.split("\n")) {
		const candidate = parseSessionHeaderCandidate(line);
		if (candidate !== undefined) return candidate;
	}
	return null;
}

function getSessionHeaderCwd(header: SessionHeader): string | undefined {
	const cwd = (header as { cwd?: unknown }).cwd;
	return typeof cwd === "string" ? cwd : undefined;
}

function sessionCwdMatches(cwd: string | undefined, resolvedCwd: string): boolean {
	return cwd !== undefined && cwd !== "" && pathsEqual(resolvePath(cwd), resolvedCwd);
}

/**
 * 在会话目录中找最近修改的合法会话文件；传 `cwd` 时只匹配 header 中记录同一 cwd 的会话。
 * 从原仓库同名函数收窄：略去 header 扫描字节上限与异常细分。
 */
export function findMostRecentSession(sessionDir: string, cwd?: string): string | null {
	const resolvedSessionDir = normalizePath(sessionDir);
	const resolvedCwd = cwd ? resolvePath(cwd) : undefined;
	try {
		const files = readdirSync(resolvedSessionDir)
			.filter((file) => file.endsWith(".jsonl"))
			.map((file) => join(resolvedSessionDir, file))
			.map((path) => ({ path, mtime: statSync(path).mtimeMs }))
			.sort((a, b) => b.mtime - a.mtime);

		for (const { path } of files) {
			const header = readSessionHeader(path);
			if (header && (!resolvedCwd || sessionCwdMatches(getSessionHeaderCwd(header), resolvedCwd))) return path;
		}
		return null;
	} catch {
		// 目录访问和 stat 竞态导致无法发现最近会话。
		return null;
	}
}

/**
 * 计算某个 cwd 的默认会话目录。
 * 把 cwd 编码成 `~/.pi/agent/sessions/` 下的安全目录名。
 */
function getDefaultSessionDirPath(cwd: string, agentDir: string = getAgentDir()): string {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
	return join(resolvedAgentDir, "sessions", safePath);
}

export function getDefaultSessionDir(cwd: string, agentDir: string = getAgentDir()): string {
	const sessionDir = getDefaultSessionDirPath(cwd, agentDir);
	if (!existsSync(sessionDir)) {
		mkdirSync(sessionDir, { recursive: true });
	}
	return sessionDir;
}

function buildEntryIndex(entries: SessionEntry[], byId?: Map<string, SessionEntry>): Map<string, SessionEntry> {
	if (byId) return byId;
	const index = new Map<string, SessionEntry>();
	for (const entry of entries) {
		index.set(entry.id, entry);
	}
	return index;
}

/** 从 leaf（或指定 entry）沿 parentId 回溯到根，返回根→叶顺序的条目路径。 */
function buildSessionPath(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const index = buildEntryIndex(entries, byId);
	let leaf: SessionEntry | undefined;
	if (leafId === null) {
		return [];
	}
	if (leafId) {
		leaf = index.get(leafId);
	}
	leaf ??= entries[entries.length - 1];
	if (!leaf) {
		return [];
	}

	const path: SessionEntry[] = [];
	let current: SessionEntry | undefined = leaf;
	while (current) {
		path.push(current);
		current = current.parentId ? index.get(current.parentId) : undefined;
	}
	path.reverse();
	return path;
}

/** 取路径上最后一个 compaction 条目（用于判断某条 assistant 响应是否早于最近一次压缩）。 */
export function getLatestCompactionEntry(entries: SessionEntry[]): CompactionEntry | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i]!;
		if (entry.type === "compaction") return entry;
	}
	return null;
}

/** 从路径上的 assistant 消息还原最后使用的模型（thinkingLevel 随 thinking 支持一起推迟）。 */
function getSessionContextSettings(path: SessionEntry[]): Pick<SessionContext, "model"> {
	let model: SessionContext["model"] = null;
	for (const entry of path) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			model = { provider: entry.message.provider, modelId: entry.message.model };
		}
	}
	return { model };
}

/** 把选中的单条会话条目投影为模型消息：message 原样投影，compaction 投影为 system 回放 + 摘要消息。 */
export function sessionEntryToContextMessages(entry: SessionEntry): AgentMessage[] {
	if (entry.type === "message") {
		const message = entry.message;
		// 会话文件按 JSON 直接解析，旧版或手工编辑的文件可能带 null/缺失 content；在此兜底。
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (entry.type === "compaction") {
		const summary = createCompactionSummaryMessage(entry.summary, entry.tokensBefore, entry.timestamp);
		return entry.systemMessage ? [entry.systemMessage, summary] : [summary];
	}
	// context_edit 只修改目标条目的投影，自身不产生消息。
	return [];
}

/**
 * 构建 compaction 感知的当前条目列表。
 *
 * 沿 leaf 路径回溯：若路径上有 compaction 条目，最新一次 compaction 自身排在最前，
 * 随后是 firstKeptEntryId 开始的保留条目（跳过保留区间里的旧 system 消息，它们由
 * compaction.systemMessage 回放）以及 compaction 之后的所有条目；被摘要的旧条目被省略。
 */
function buildContextEntries(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionEntry[] {
	const path = buildSessionPath(entries, leafId, byId);
	let compaction: CompactionEntry | null = null;

	for (const entry of path) {
		if (entry.type === "compaction") {
			compaction = entry;
		}
	}

	if (!compaction) return path;

	const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
	if (compactionIdx < 0) return path;

	const contextEntries: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = path[i]!;
		if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {
			contextEntries.push(entry);
		}
	}
	for (let i = compactionIdx + 1; i < path.length; i++) {
		contextEntries.push(path[i]!);
	}
	return contextEntries;
}

/** 构建保留来源信息的、compaction 感知的模型上下文投影。 */
export function buildSessionProjection(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionProjection {
	const path = buildSessionPath(entries, leafId, byId);
	const { model } = getSessionContextSettings(path);
	const contextEntries = buildContextEntries(entries, leafId, byId);
	// 上下文内所有 context_edit 的目标条目都不再投影（跨多次省略以最后一次为准，全部视为省略）。
	const omittedIds = new Set<string>();
	for (const entry of contextEntries) {
		if (entry.type === "context_edit") omittedIds.add(entry.targetId);
	}
	const projectedEntries = contextEntries.map((sourceEntry, index): ProjectedSessionEntry => ({
		sourceEntry,
		// 保留区间里可能包含更早的 compaction 原始条目，但它已被最新 compaction 取代，不重复产出摘要。
		messages:
			sourceEntry.type === "compaction" && index > 0
				? []
				: omittedIds.has(sourceEntry.id)
					? []
					: sessionEntryToContextMessages(sourceEntry),
	}));
	return {
		entries: projectedEntries,
		messages: projectedEntries.flatMap((entry) => entry.messages),
		model,
	};
}

/** 从 canonical 投影构建会话上下文（即发给 LLM 的消息与恢复出的模型）。 */
export function buildSessionContext(
	entries: SessionEntry[],
	leafId?: string | null,
	byId?: Map<string, SessionEntry>,
): SessionContext {
	const { messages, model } = buildSessionProjection(entries, leafId, byId);
	return { messages, model };
}

/**
 * 以 JSONL 文件中的 append-only 树来管理对话会话。
 *
 * 每个会话条目都有 id 和 parentId，构成树结构。"leaf"（叶节点）指针记录当前位置；
 * 追加条目会在当前叶节点下创建子节点。
 *
 * 使用 buildSessionContext() 获取解析后的、发给 LLM 的消息列表。
 */
export class SessionManager {
	/** 会话唯一标识（UUIDv7）：写入 header.id、拼进默认文件名 `<时间戳>_<id>.jsonl`；从文件加载时由 header.id 还原。 */
	private sessionId: string = "";
	/** 当前会话的 JSONL 文件绝对路径：`_persist` 首写/追加、`_rewriteFile` 的目标。新建时预先算出但文件未必存在（懒落盘）。 */
	private sessionFile: string | undefined;
	/** 会话目录：持久化时为自定义目录或 `~/.pi/agent/sessions/--<cwd转义>--`，新会话文件落在其中；构造时与自定义目录比较用于 continueRecent 的 cwd 过滤。 */
	private sessionDir: string;
	/** 会话绑定的工作目录（resolvePath 后的绝对路径）：写进 header.cwd，恢复时优先沿用旧 header 的 cwd，也通过 getCwd() 供 CLI 构建工具与 system prompt。 */
	private cwd: string;
	/**
	 * 懒落盘状态标记，初值/新会话均为 false：
	 * - false：文件里还没有任何内容。`_persist` 不追加，等 `_hasConversation()` 首次为真（出现 user/assistant 消息）
	 *   才用 `openSync(wx)` 把 header + 内存全部条目一次性写入，并置 true；
	 * - true：文件已存在，之后每次 `_persist` 只 `appendFileSync` 追加当前一条。
	 * 从已有文件加载完、空文件 `_rewriteFile` 后也会置 true。
	 */
	private flushed: boolean = false;
	/** 磁盘格式的全文内存镜像，形如 `[header, ...entries]`：加载时原样装入，append 时同步 push，`_rewriteFile` 时整个序列化回文件。 */
	private fileEntries: FileEntry[] = [];
	/** 条目索引 `entryId -> SessionEntry`（不含 header）：O(1) 查条目、沿 parentId 回溯分支、generateId 碰撞检查；加载后由 `_buildIndex` 重建。 */
	private byId: Map<string, SessionEntry> = new Map();
	/** 当前分支末端条目 id；null 表示空会话/尚无条目。append 以它为 parentId 并推进；加载时 `_buildIndex` 取最后一条非 header 条目；`buildSessionContext` 从它回溯到根。 */
	private leafId: string | null = null;

	/**
	 * @param customSessionDir 自定义会话目录；不传则使用当前 cwd 的默认目录。
	 *   目录会在第一次写入会话文件时创建。
	 */
	private constructor(cwd: string, customSessionDir: string | undefined, sessionFile: string | undefined) {
		this.cwd = resolvePath(cwd);
		const defaultSessionDir = getDefaultSessionDirPath(this.cwd);
		this.sessionDir = customSessionDir ? normalizePath(customSessionDir) : defaultSessionDir;

		if (sessionFile) {
			this._setSessionFile(sessionFile);
		} else {
			this.newSession();
		}
	}

	private _setSessionFile(sessionFile: string): void {
		this.sessionFile = resolvePath(sessionFile);
		if (existsSync(this.sessionFile)) {
			const entries = loadEntriesFromFile(this.sessionFile);

			// 如果文件为空，用合法的 session header 初始化它；如果文件非空但
			// 无法解析为 pi 会话，直接失败且不修改文件。
			if (entries.length === 0) {
				const explicitPath = this.sessionFile;
				if (statSync(explicitPath).size > 0) {
					throw new Error(`Session file is not a valid mini-pi session: ${explicitPath}`);
				}
				this.newSession();
				this.sessionFile = explicitPath;
				this._rewriteFile();
				this.flushed = true;
				return;
			}

			this._loadEntries(entries);
			this.flushed = true;
		} else {
			const explicitPath = this.sessionFile;
			this.newSession();
			this.sessionFile = explicitPath; // 保留显式传入的会话文件路径
		}
	}

	newSession(): string | undefined {
		this.sessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.sessionId,
			timestamp,
			cwd: this.cwd,
		};
		this.fileEntries = [header];
		this.byId.clear();
		this.leafId = null;
		this.flushed = false;

		const fileTimestamp = timestamp.replace(/[:.]/g, "-");
		this.sessionFile = join(this.getSessionDir(), `${fileTimestamp}_${this.sessionId}.jsonl`);
		return this.sessionFile;
	}

	private _loadEntries(entries: FileEntry[]): void {
		// loadEntriesFromFile 已保证第一条有效行是带 id 的 session header。
		const header = entries[0] as SessionHeader;
		this.fileEntries = entries;
		this.sessionId = header.id;
		this._buildIndex();
	}

	private _buildIndex(): void {
		this.byId.clear();
		this.leafId = null;
		for (const entry of this.fileEntries) {
			if (entry.type === "session") continue;
			this.byId.set(entry.id, entry);
			this.leafId = entry.id;
		}
	}

	private _rewriteFile(): void {
		if (!this.sessionFile) return;
		mkdirSync(dirname(this.sessionFile), { recursive: true });
		const fd = openSync(this.sessionFile, "w");
		try {
			for (const entry of this.fileEntries) {
				writeFileSync(fd, `${JSON.stringify(entry)}\n`);
			}
		} finally {
			closeSync(fd);
		}
	}

	getCwd(): string {
		return this.cwd;
	}

	/** 新会话创建会话文件时使用的目录。 */
	getSessionDir(): string {
		return this.sessionDir;
	}

	/**
	 * 只有当会话包含 user 或 assistant 消息时才会创建新的会话文件。
	 * 仅有初始化条目（system 消息）时只留在内存中，
	 * 这样打开后未对话就关闭不会留下文件。
	 */
	private _hasConversation(): boolean {
		return this.fileEntries.some(
			(e) => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"),
		);
	}

	_persist(entry: SessionEntry): void {
		if (!this.sessionFile) return;

		if (!this.flushed) {
			if (!this._hasConversation()) return;
			mkdirSync(dirname(this.sessionFile), { recursive: true });
			const fd = openSync(this.sessionFile, "wx");
			try {
				for (const e of this.fileEntries) {
					writeFileSync(fd, `${JSON.stringify(e)}\n`);
				}
			} finally {
				closeSync(fd);
			}
			this.flushed = true;
		} else {
			appendFileSync(this.sessionFile, `${JSON.stringify(entry)}\n`);
		}
	}

	private _appendEntry(entry: SessionEntry): void {
		const previousLeafId = this.leafId;
		this.fileEntries.push(entry);
		this.byId.set(entry.id, entry);
		this.leafId = entry.id;
		try {
			this._persist(entry);
		} catch (error) {
			// 保持内存与文件一致：未写入文件的条目不能成为后续条目的父节点，
			// 否则文件里会出现指向缺失父节点的条目。
			this.fileEntries.pop();
			this.byId.delete(entry.id);
			this.leafId = previousLeafId;
			throw error;
		}
	}

	/** 把消息作为当前叶节点的子节点追加，然后推进叶节点。返回条目 id。 */
	appendMessage(message: AgentMessage): string {
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			message,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/**
	 * 把压缩摘要作为当前叶节点的子节点追加，然后推进叶节点。返回条目 id。
	 * `systemMessage` 捕获压缩边界处完整的 prompt 与工具状态，重建上下文时回放在摘要之前。
	 */
	appendCompaction<T = unknown>(summary: string, firstKeptEntryId: string, tokensBefore: number, details?: T): string {
		const timestamp = new Date().toISOString();
		const systemMessage = getCurrentSystemMessage(this.buildSessionProjection().messages);
		const id = generateId(this.byId);
		const entry: CompactionEntry<T> = {
			type: "compaction",
			id,
			parentId: this.leafId,
			timestamp,
			summary,
			firstKeptEntryId,
			tokensBefore,
			...(details !== undefined ? { details } : {}),
			...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** 追加一条上下文省略条目（省略目标条目在模型上下文中的投影），推进叶节点并返回条目 id。 */
	appendContextEdit(targetId: string): string {
		const entry: ContextEditEntry = {
			type: "context_edit",
			id: generateId(this.byId),
			parentId: this.leafId,
			timestamp: new Date().toISOString(),
			targetId,
			replacement: null,
		};
		this._appendEntry(entry);
		return entry.id;
	}

	/** 从当前叶节点路径构建会话上下文（即发给 LLM 的内容）。 */
	buildSessionContext(): SessionContext {
		const { messages, model } = this.buildSessionProjection();
		return { messages, model };
	}

	/** 基于当前叶节点路径构建保留来源信息的、compaction 感知的投影。 */
	buildSessionProjection(): SessionProjection {
		return buildSessionProjection(this.getEntries(), this.leafId, this.byId);
	}

	/** 当前叶节点从根到叶的条目路径（压缩/省略前的原始条目序列）。 */
	getBranch(): SessionEntry[] {
		return buildSessionPath(this.getEntries(), this.leafId, this.byId);
	}

	/**
	 * 获取所有会话条目（不含 header），返回浅拷贝。
	 * 会话是 append-only 的：用 appendMessage() 添加条目，叶节点始终指向最新条目。
	 */
	getEntries(): SessionEntry[] {
		return this.fileEntries.filter((e): e is SessionEntry => e.type !== "session");
	}

	/**
	 * 创建一个新会话。
	 * @param cwd 工作目录（存入 session header）
	 * @param sessionDir 可选会话目录；省略时使用默认目录（~/.pi/agent/sessions/<encoded-cwd>/）。
	 */
	static create(cwd: string, sessionDir?: string): SessionManager {
		return new SessionManager(cwd, sessionDir, undefined);
	}

	/**
	 * 打开指定的会话文件。
	 * @param path 会话文件路径
	 * @param sessionDir 新会话使用的可选会话目录；省略时使用该会话 cwd 的默认目录
	 *   （~/.pi/agent/sessions/<encoded-cwd>/），与文件实际所在位置无关。
	 * @param cwdOverride 可选，用它覆盖 session header 中的 cwd。
	 */
	static open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager {
		const resolvedPath = resolvePath(path);
		let header: SessionHeader | null = null;
		if (cwdOverride === undefined && existsSync(resolvedPath)) {
			header = readSessionHeader(resolvedPath);
		}
		const cwd = cwdOverride ?? (header ? getSessionHeaderCwd(header) : undefined) ?? process.cwd();
		return new SessionManager(cwd, sessionDir, resolvedPath);
	}

	/**
	 * 继续最近的会话；如果没有则新建。
	 * @param cwd 工作目录
	 * @param sessionDir 可选会话目录；省略时使用默认目录（~/.pi/agent/sessions/<encoded-cwd>/）。
	 */
	static continueRecent(cwd: string, sessionDir?: string): SessionManager {
		const dir = sessionDir ? normalizePath(sessionDir) : getDefaultSessionDir(cwd);
		const filterCwd = sessionDir !== undefined && !pathsEqual(dir, getDefaultSessionDirPath(cwd));
		const mostRecent = findMostRecentSession(dir, filterCwd ? cwd : undefined);
		if (mostRecent) {
			return new SessionManager(cwd, sessionDir, mostRecent);
		}
		return new SessionManager(cwd, sessionDir, undefined);
	}
}
