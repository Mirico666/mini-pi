/**
 * M4 会话树与 JSONL 持久化测试（只覆盖 CLI 主流程用到的能力）。
 *
 * 覆盖：message 条目 append 链、读文件与建树、buildSessionContext 按路径还原、
 * JSONL 懒落盘与 resume、--continue 底层查找、system 增量 replay、Agent 恢复全流程。
 * 推迟到 M6 的非对话条目（usage/custom/label/session_info）、树/分支 API 与内存模式不在此测试范围。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Agent, type AgentMessage } from "@mini-pi/agent";
import {
	type AssistantMessage,
	createFauxCore,
	fauxAssistantMessage,
	getCurrentSystemMessage,
	getCurrentTools,
	type SystemMessage,
	type Tool,
	type Usage,
	type UserMessage,
} from "@mini-pi/ai";
import { resolvePath } from "../src/utils/paths.ts";
import {
	buildSessionContext,
	buildSessionProjection,
	findMostRecentSession,
	loadEntriesFromFile,
	SessionManager,
	type SessionEntry,
} from "../src/core/session-manager.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function makeUsage(): Usage {
	return {
		input: 1,
		output: 2,
		cacheRead: 3,
		cacheWrite: 4,
		totalTokens: 10,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function userMsg(text: string, timestamp = 1): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

function assistantMsg(text: string, timestamp = 2): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "mock",
		model: "mock",
		usage: makeUsage(),
		stopReason: "stop",
		timestamp,
	};
}

function msgEntry(id: string, parentId: string | null, message: UserMessage | AssistantMessage): SessionEntry {
	return { type: "message", id, parentId, timestamp: "2025-01-01T00:00:00Z", message };
}

function textOf(message: AgentMessage): string {
	if (message.role === "compactionSummary") return message.summary;
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");
}

function readJsonl(file: string): Array<Record<string, unknown>> {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** 会话目录里的 JSONL 文件（目录尚未创建时返回空数组）。 */
function sessionFiles(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((file) => file.endsWith(".jsonl"))
		.map((file) => join(dir, file));
}

function onlySessionFile(dir: string): string {
	const files = sessionFiles(dir);
	expect(files).toHaveLength(1);
	return files[0]!;
}

const toolA: Tool = { name: "a", description: "tool a", parameters: { type: "object", properties: {} } };
const toolB: Tool = { name: "b", description: "tool b", parameters: { type: "object", properties: {} } };

describe("M4 message 条目与 append（4.1 / 4.2）", () => {
	it("appendMessage 建立 parentId 链，buildSessionContext 按根到叶返回消息", () => {
		const root = makeTempDir("mini-pi-session-chain-");
		const session = SessionManager.create(join(root, "project"), join(root, "sessions"));

		const id1 = session.appendMessage(userMsg("first"));
		const id2 = session.appendMessage(assistantMsg("second"));
		const id3 = session.appendMessage(userMsg("third"));

		const entries = session.getEntries();
		expect(entries.map((e) => e.id)).toEqual([id1, id2, id3]);
		expect(entries.map((e) => e.parentId)).toEqual([null, id1, id2]);
		expect(entries.every((e) => e.type === "message")).toBe(true);
		expect(session.buildSessionContext().messages.map(textOf)).toEqual(["first", "second", "third"]);
	});
});

describe("读 JSONL 与建树（4.3）", () => {
	it("loadEntriesFromFile 对不存在/空文件/无 header/坏 JSON 返回空数组", () => {
		const dir = makeTempDir("mini-pi-session-load-");
		expect(loadEntriesFromFile(join(dir, "nonexistent.jsonl"))).toEqual([]);

		const empty = join(dir, "empty.jsonl");
		writeFileSync(empty, "");
		expect(loadEntriesFromFile(empty)).toEqual([]);

		const noHeader = join(dir, "no-header.jsonl");
		writeFileSync(noHeader, '{"type":"message","id":"1"}\n');
		expect(loadEntriesFromFile(noHeader)).toEqual([]);

		const malformed = join(dir, "malformed.jsonl");
		writeFileSync(malformed, "not json\n");
		expect(loadEntriesFromFile(malformed)).toEqual([]);
	});

	it("loadEntriesFromFile 跳过坏行并补齐缺失的末尾换行", () => {
		const dir = makeTempDir("mini-pi-session-load2-");
		const file = join(dir, "mixed.jsonl");
		const content =
			'{"type":"session","version":3,"id":"abc","timestamp":"2025-01-01T00:00:00Z","cwd":"/tmp"}\n' +
			"not valid json\n" +
			'{"type":"message","id":"1","parentId":null,"timestamp":"2025-01-01T00:00:01Z","message":{"role":"user","content":"hi","timestamp":1}}';
		writeFileSync(file, content);

		const entries = loadEntriesFromFile(file);
		expect(entries).toHaveLength(2);
		expect(entries[0]!.type).toBe("session");
		expect(entries[1]!.type).toBe("message");
		// 原文件未以换行结尾，读取后补一个换行，避免后续 append 拼行
		expect(readFileSync(file, "utf8")).toBe(`${content}\n`);

		// 不是 session 的非空文件不做修改
		const invalid = join(dir, "invalid.jsonl");
		const invalidContent = '{"type":"message","id":"1"}';
		writeFileSync(invalid, invalidContent);
		expect(loadEntriesFromFile(invalid)).toEqual([]);
		expect(readFileSync(invalid, "utf8")).toBe(invalidContent);
	});

	it("open 读取 header cwd 与上下文；非空非法文件报错", () => {
		const dir = makeTempDir("mini-pi-session-open-");
		const file = join(dir, "manual.jsonl");
		writeFileSync(
			file,
			[
				{ type: "session", version: 3, id: "stored-session", timestamp: "2025-01-01T00:00:00Z", cwd: "/stored" },
				{ type: "message", id: "m1", parentId: null, timestamp: "2025-01-01T00:00:01Z", message: userMsg("hello") },
				{
					type: "message",
					id: "m2",
					parentId: "m1",
					timestamp: "2025-01-01T00:00:02Z",
					message: assistantMsg("hi"),
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n") + "\n",
		);

		const session = SessionManager.open(file, dir);
		// 路径按当前平台解析（Windows 下 /stored 会变成当前盘符路径）
		expect(session.getCwd()).toBe(resolvePath("/stored"));
		expect(session.getEntries().map((e) => e.id)).toEqual(["m1", "m2"]);
		expect(session.buildSessionContext().messages.map(textOf)).toEqual(["hello", "hi"]);

		// 续写后文件头仍是原来的 header
		session.appendMessage(userMsg("third"));
		const lines = readJsonl(file);
		expect(lines[0]).toMatchObject({ type: "session", id: "stored-session" });
		expect(lines.map((line) => line.type)).toEqual(["session", "message", "message", "message"]);

		const invalid = join(dir, "invalid.jsonl");
		writeFileSync(invalid, "not a session\n");
		expect(() => SessionManager.open(invalid, dir)).toThrow("not a valid mini-pi session");
	});
});

describe("buildSessionContext（4.4）", () => {
	it("独立函数支持指定 leafId；找不到时回退最后条目；孤儿节点只回溯自己", () => {
		const entries: SessionEntry[] = [
			msgEntry("1", null, userMsg("start")),
			msgEntry("2", "1", assistantMsg("response")),
			msgEntry("3", "2", userMsg("branch A")),
			msgEntry("4", "2", userMsg("branch B")),
		];

		expect(buildContextTexts(entries, "3")).toEqual(["start", "response", "branch A"]);
		expect(buildContextTexts(entries, "4")).toEqual(["start", "response", "branch B"]);
		// 不存在的 leafId 退回到最后一个条目
		expect(buildContextTexts(entries, "missing")).toEqual(["start", "response", "branch B"]);

		const orphan: SessionEntry[] = [
			msgEntry("1", null, userMsg("start")),
			msgEntry("2", "missing", assistantMsg("orphan")),
		];
		expect(buildContextTexts(orphan, "2")).toEqual(["orphan"]);
	});
});

// 独立函数 buildSessionContext 测试的文本辅助
function buildContextTexts(entries: SessionEntry[], leafId?: string): string[] {
	return buildSessionContext(entries, leafId).messages.map(textOf);
}

describe("JSONL 持久化、resume 与 continue（4.2 / 4.6 / 4.8）", () => {
	it("懒落盘：只有 system 消息不创建文件；首条 user 消息写入 header+全部条目，之后按行追加", () => {
		const root = makeTempDir("mini-pi-session-write-");
		const projectDir = join(root, "project");
		const sessionsDir = join(root, "sessions");

		const session = SessionManager.create(projectDir, sessionsDir);

		// 只有 system 条目时，内存中有条目但文件尚未创建
		const systemMsg: SystemMessage = { role: "system", content: "sys", timestamp: 0 };
		session.appendMessage(systemMsg);
		expect(session.getEntries()).toHaveLength(1);
		expect(sessionFiles(sessionsDir)).toEqual([]);

		// 第一条 user 消息触发落盘：header + 之前内存中的所有条目 + 本条 user
		const userId = session.appendMessage(userMsg("hello"));
		const file = onlySessionFile(sessionsDir);
		const lines1 = readJsonl(file);
		expect(lines1.map((line) => line.type)).toEqual(["session", "message", "message"]);
		expect(lines1[0]).toMatchObject({
			type: "session",
			version: 3,
			cwd: session.getCwd(),
		});
		expect(lines1[2]).toMatchObject({ id: userId, parentId: lines1[1]!.id });

		// 之后的条目直接追加一行，不重写旧内容
		const assistantId = session.appendMessage(assistantMsg("hi"));
		const lines2 = readJsonl(file);
		expect(lines2).toHaveLength(4);
		expect(lines2[3]).toMatchObject({ id: assistantId, parentId: userId });
		expect(lines2.slice(0, 3)).toEqual(lines1);
	});

	it("open 恢复相同条目与上下文；继续 append 挂在旧叶节点下", () => {
		const root = makeTempDir("mini-pi-session-resume-");
		const projectDir = join(root, "project");
		const sessionsDir = join(root, "sessions");

		const session = SessionManager.create(projectDir, sessionsDir);
		session.appendMessage({ role: "system", content: "sys", timestamp: 0 });
		session.appendMessage(userMsg("hello"));
		session.appendMessage(assistantMsg("hi"));

		const file = onlySessionFile(sessionsDir);
		const beforeCtx = session.buildSessionContext();
		expect(beforeCtx.messages.map(textOf)).toEqual(["sys", "hello", "hi"]);

		const reopened = SessionManager.open(file, sessionsDir);
		expect(reopened.getEntries()).toEqual(session.getEntries());
		expect(reopened.buildSessionContext()).toEqual(beforeCtx);

		// resume 后继续 append：parent 是旧叶节点，上下文延续
		const newUserId = reopened.appendMessage(userMsg("again"));
		expect(reopened.getEntries().at(-1)?.parentId).toBe(session.getEntries().at(-1)?.id);
		expect(newUserId).toBe(reopened.getEntries().at(-1)?.id);
		expect(reopened.buildSessionContext().messages.map(textOf)).toEqual(["sys", "hello", "hi", "again"]);
	});

	it("system 增量（sections / toolsAdded / toolsRemoved）落盘后能 replay 出当前 prompt 与工具集（4.5）", () => {
		const root = makeTempDir("mini-pi-session-system-");
		const projectDir = join(root, "project");
		const sessionsDir = join(root, "sessions");
		const session = SessionManager.create(projectDir, sessionsDir);

		const system1: SystemMessage = {
			role: "system",
			content: "base prompt",
			sections: { preamble: "BASE", rules: "R1" },
			toolsAdded: [toolA],
			timestamp: 1,
		};
		const system2: SystemMessage = {
			role: "system",
			content: "",
			sections: { rules: null, extra: "E" },
			toolsRemoved: [{ name: "a" }],
			toolsAdded: [toolB],
			timestamp: 3,
		};
		session.appendMessage(system1);
		session.appendMessage(userMsg("hello"));
		session.appendMessage(system2);
		session.appendMessage(assistantMsg("hi"));

		const reopened = SessionManager.open(onlySessionFile(sessionsDir), sessionsDir);
		const messages = reopened.buildSessionContext().messages;
		expect(messages.map((m) => m.role)).toEqual(["system", "user", "system", "assistant"]);
		// 原始 system 条目完整保留 sections / toolsAdded / toolsRemoved
		expect(messages[0]).toEqual(system1);
		expect(messages[2]).toEqual(system2);

		// 用 transcript replay 还原当前 prompt 与工具集
		const current = getCurrentSystemMessage(messages);
		expect(current?.content).toBe("base prompt");
		expect(current?.sections).toEqual({ preamble: "BASE", extra: "E" });
		expect(getCurrentTools(messages).map((tool) => tool.name)).toEqual(["b"]);
	});

	it("findMostRecentSession / continueRecent：按 mtime 与 cwd 过滤恢复最近会话，没有则新建", () => {
		const root = makeTempDir("mini-pi-session-continue-");
		const projectA = join(root, "project-a");
		const projectB = join(root, "project-b");
		const sessionsDir = join(root, "sessions");

		const sessionA = SessionManager.create(projectA, sessionsDir);
		sessionA.appendMessage(userMsg("from A"));
		const fileA = onlySessionFile(sessionsDir);

		const sessionB = SessionManager.create(projectB, sessionsDir);
		sessionB.appendMessage(userMsg("from B"));
		const fileB = sessionFiles(sessionsDir).find((file) => file !== fileA)!;
		expect(fileB).toBeDefined();

		const oldTime = new Date("2025-01-01T00:00:00Z");
		const newTime = new Date("2025-01-02T00:00:00Z");
		utimesSync(fileA, oldTime, oldTime);
		utimesSync(fileB, newTime, newTime);

		expect(findMostRecentSession(sessionsDir)).toBe(fileB);
		expect(findMostRecentSession(sessionsDir, projectA)).toBe(fileA);
		expect(findMostRecentSession(join(root, "missing"), projectA)).toBeNull();

		// 带自定义 sessionDir 时按 cwd 过滤：projectA 恢复 fileA 而不是更新的 fileB
		const resumedA = SessionManager.continueRecent(projectA, sessionsDir);
		expect(resumedA.getCwd()).toBe(resolvePath(projectA));
		expect(resumedA.buildSessionContext().messages.map(textOf)).toEqual(["from A"]);
		// 续写落在 fileA 上，fileB 不受影响
		resumedA.appendMessage(userMsg("more A"));
		expect(readJsonl(fileA)).toHaveLength(3);
		expect(readJsonl(fileB)).toHaveLength(2);

		// 没有匹配会话的项目新建空会话
		const projectC = join(root, "project-c");
		const fresh = SessionManager.continueRecent(projectC, sessionsDir);
		expect(fresh.getEntries()).toEqual([]);
		expect(fresh.buildSessionContext().messages).toEqual([]);
	});

	it("resume 流程（等价 CLI --resume）：恢复 Agent 上下文继续下一轮，再次打开消息序列一致", async () => {
		const root = makeTempDir("mini-pi-session-agent-");
		const projectDir = join(root, "project");
		const sessionsDir = join(root, "sessions");

		// 第一轮：新会话 + 初始 system 消息落盘 + faux 回复 a1
		const session1 = SessionManager.create(projectDir, sessionsDir);
		const faux1 = createFauxCore();
		faux1.setResponses([fauxAssistantMessage("a1")]);
		const model = faux1.getModel();
		const agent1 = new Agent({
			initialState: { systemPrompt: "sys", model, tools: [], messages: [] },
			streamFn: faux1.stream,
		});
		const initialSystem = agent1.state.messages[0];
		expect(initialSystem?.role).toBe("system");
		session1.appendMessage(initialSystem!);
		agent1.subscribe((event) => {
			if (event.type === "message_end") session1.appendMessage(event.message);
		});
		await agent1.prompt("q1");
		const file = onlySessionFile(sessionsDir);
		expect(session1.getEntries().map((e) => (e.type === "message" ? e.message.role : e.type))).toEqual(["system", "user", "assistant"]);

		// 第二轮：模拟新进程 --resume，用会话上下文重建 Agent 并继续 prompt
		const session2 = SessionManager.open(file, sessionsDir);
		const restored = session2.buildSessionContext().messages;
		expect(restored.map(textOf)).toEqual(["sys", "q1", "a1"]);
		const faux2 = createFauxCore();
		faux2.setResponses([fauxAssistantMessage("a2")]);
		const agent2 = new Agent({
			initialState: { systemPrompt: "sys", model, tools: [], messages: restored },
			streamFn: faux2.stream,
		});
		agent2.subscribe((event) => {
			if (event.type === "message_end") session2.appendMessage(event.message);
		});
		await agent2.prompt("q2");

		expect(session2.getEntries().map((e) => (e.type === "message" ? e.message.role : e.type))).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(session2.buildSessionContext().messages.map(textOf)).toEqual(["sys", "q1", "a1", "q2", "a2"]);

		// 第三次打开仍是相同上下文
		const session3 = SessionManager.open(file, sessionsDir);
		expect(session3.buildSessionContext().messages.map(textOf)).toEqual(["sys", "q1", "a1", "q2", "a2"]);
	});
});


describe("M5 压缩条目与上下文省略（5.4 / 5.5）", () => {
	it("appendCompaction 写入摘要与当前 system 回放，上下文重建为摘要 + 保留尾部，落盘后可恢复", () => {
		const root = makeTempDir("mini-pi-session-compaction-");
		const projectDir = join(root, "project");
		const sessionsDir = join(root, "sessions");
		const session = SessionManager.create(projectDir, sessionsDir);

		const system1: SystemMessage = {
			role: "system",
			content: "base prompt",
			sections: { preamble: "P" },
			timestamp: 1,
		};
		const system2: SystemMessage = { role: "system", content: "", sections: { rules: "R" }, timestamp: 2 };
		session.appendMessage(system1);
		session.appendMessage(userMsg("u1"));
		session.appendMessage(assistantMsg("a1"));
		const u2Id = session.appendMessage(userMsg("u2"));
		session.appendMessage(system2);
		const a2Id = session.appendMessage(assistantMsg("a2"));

		const compactionId = session.appendCompaction("SUMMARY", u2Id, 500, {
			readFiles: ["read.ts"],
			modifiedFiles: ["edit.ts"],
		});
		const compaction = session.getEntries().find((entry) => entry.id === compactionId);
		expect(compaction).toMatchObject({
			type: "compaction",
			parentId: a2Id,
			summary: "SUMMARY",
			firstKeptEntryId: u2Id,
			tokensBefore: 500,
			details: { readFiles: ["read.ts"], modifiedFiles: ["edit.ts"] },
		});
		if (compaction?.type !== "compaction") throw new Error("expected compaction entry");
		// 压缩边界处折叠出的完整 system 消息：content + 两个增量 section
		expect(compaction.systemMessage).toMatchObject({
			role: "system",
			content: "base prompt",
			sections: { preamble: "P", rules: "R" },
		});
		expect(compaction.systemMessage?.timestamp).toBe(new Date(compaction.timestamp).getTime());

		// 压缩后的新消息挂在 compaction 叶节点下
		session.appendMessage(userMsg("u3"));

		const context = session.buildSessionContext();
		expect(context.messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
			"user",
			"assistant",
			"user",
		]);
		expect(context.messages.map(textOf)).toEqual(["base prompt", "SUMMARY", "u2", "a2", "u3"]);
		// 保留区间里的旧 system 增量被跳过，只由 compaction.systemMessage 回放一条
		const systemMessages = context.messages.filter((message) => message.role === "system");
		expect(systemMessages).toHaveLength(1);
		expect(systemMessages[0]?.role === "system" ? systemMessages[0].sections : undefined).toEqual({
			preamble: "P",
			rules: "R",
		});
		expect(context.model).toEqual({ provider: "mock", modelId: "mock" });

		// 落盘后重新打开，压缩条目与重建上下文完全一致
		const file = onlySessionFile(sessionsDir);
		const lines = readJsonl(file);
		expect(lines.at(-2)).toMatchObject({ type: "compaction", summary: "SUMMARY", firstKeptEntryId: u2Id });
		const reopened = SessionManager.open(file, sessionsDir);
		expect(reopened.getEntries()).toEqual(session.getEntries());
		expect(reopened.buildSessionContext()).toEqual(context);
	});

	it("保留区间里的旧 compaction 条目投影为空，只有最新摘要生效", () => {
		const system: SystemMessage = { role: "system", content: "sys", timestamp: 1 };
		const entries: SessionEntry[] = [
			{ type: "message", id: "s", parentId: null, timestamp: "2025-01-01T00:00:00Z", message: system },
			msgEntry("u1", "s", userMsg("u1")),
			msgEntry("a1", "u1", assistantMsg("a1")),
			{
				type: "compaction",
				id: "c1",
				parentId: "a1",
				timestamp: "2025-01-01T00:00:10Z",
				summary: "S1",
				firstKeptEntryId: "u1",
				tokensBefore: 100,
			},
			msgEntry("u2", "c1", userMsg("u2")),
			msgEntry("a2", "u2", assistantMsg("a2")),
			{
				type: "compaction",
				id: "c2",
				parentId: "a2",
				timestamp: "2025-01-01T00:00:20Z",
				summary: "S2",
				firstKeptEntryId: "u1",
				tokensBefore: 200,
				systemMessage: { ...system, timestamp: 1 },
			},
		];

		const projection = buildSessionProjection(entries);
		expect(projection.messages.map((message) => message.role)).toEqual([
			"system",
			"compactionSummary",
			"user",
			"assistant",
			"user",
			"assistant",
		]);
		expect(projection.messages.map(textOf)).toEqual(["sys", "S2", "u1", "a1", "u2", "a2"]);
		const oldCompaction = projection.entries.find((entry) => entry.sourceEntry.id === "c1");
		expect(oldCompaction?.messages).toEqual([]);
	});

	it("appendContextEdit 省略目标条目并落盘；重新打开后省略仍生效且可继续追加", () => {
		const root = makeTempDir("mini-pi-session-edit-");
		const sessionsDir = join(root, "sessions");
		const session = SessionManager.create(join(root, "project"), sessionsDir);

		session.appendMessage({ role: "system", content: "sys", timestamp: 0 });
		session.appendMessage(userMsg("hello"));
		session.appendMessage(assistantMsg("ok"));
		const failedId = session.appendMessage(assistantMsg("failed attempt"));
		const editId = session.appendContextEdit(failedId);
		expect(session.getEntries().at(-1)).toMatchObject({
			type: "context_edit",
			id: editId,
			targetId: failedId,
			replacement: null,
		});
		expect(session.getBranch().at(-1)?.id).toBe(editId);
		expect(session.buildSessionContext().messages.map(textOf)).toEqual(["sys", "hello", "ok"]);

		const file = onlySessionFile(sessionsDir);
		expect(readJsonl(file).at(-1)).toMatchObject({
			type: "context_edit",
			id: editId,
			targetId: failedId,
			replacement: null,
		});
		const reopened = SessionManager.open(file, sessionsDir);
		expect(reopened.buildSessionContext().messages.map(textOf)).toEqual(["sys", "hello", "ok"]);

		reopened.appendMessage(userMsg("next"));
		expect(reopened.buildSessionContext().messages.map(textOf)).toEqual(["sys", "hello", "ok", "next"]);
	});
});
