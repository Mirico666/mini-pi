import { describe, expect, it } from "vitest";
import { obj, str } from "@earendil-works/pi-schema";
import {
	collapseSystemMessages,
	createInitialSystemMessage,
	declarationsEqual,
	getCurrentSystemMessage,
	getCurrentSystemPrompt,
	getCurrentTools,
	getToolStateChanges,
	normalizeContext,
	toToolDeclaration,
} from "../src/index.ts";
import type { SystemMessage, Tool, TranscriptContext } from "../src/index.ts";

function makeTool(name: string, description = `${name} tool`, parameters = obj({ value: str() })): Tool {
	return { name, description, parameters };
}

describe("transcript 回放（M2）", () => {
	it("createInitialSystemMessage：prompt 与工具都为空时返回 undefined", () => {
		expect(createInitialSystemMessage(undefined, undefined)).toBeUndefined();
		expect(createInitialSystemMessage("", [])).toBeUndefined();

		const tool = makeTool("echo");
		expect(createInitialSystemMessage("hi", [tool])).toEqual({
			role: "system",
			content: "hi",
			toolsAdded: [tool],
			timestamp: 0,
		});
	});

	it("normalizeContext：把 systemPrompt / tools 折叠成前置 system 消息", () => {
		const tool = makeTool("echo");
		const context: TranscriptContext = normalizeContext({
			systemPrompt: "base prompt",
			tools: [tool],
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		});

		expect(context.messages).toHaveLength(2);
		const head = context.messages[0]!;
		expect(head.role).toBe("system");
		if (head.role === "system") {
			expect(head.content).toBe("base prompt");
			expect(head.toolsAdded).toEqual([tool]);
			expect(head.timestamp).toBe(0);
		}
		expect(context.messages[1]).toEqual({ role: "user", content: "hello", timestamp: 1 });
	});

	it("getCurrentSystemMessage：content 追加、sections 按名覆盖/null 删除、工具增删", () => {
		const first = makeTool("first");
		const second = makeTool("second");
		const messages: SystemMessage[] = [
			{
				role: "system",
				content: "base",
				sections: { a: "A1", b: "B1" },
				toolsAdded: [first],
				timestamp: 10,
			},
			{
				role: "system",
				content: "extra",
				sections: { b: "B2", a: null, c: "C1" },
				toolsAdded: [second],
				toolsRemoved: [{ name: "first" }],
				timestamp: 20,
			},
		];

		expect(getCurrentSystemMessage(messages)).toEqual({
			role: "system",
			content: "base\n\nextra",
			sections: { b: "B2", c: "C1" },
			toolsAdded: [second],
			timestamp: 10,
		});
		expect(getCurrentTools(messages).map((tool) => tool.name)).toEqual(["second"]);
		expect(getCurrentSystemPrompt(messages)).toBe("base\n\nextra\n\nB2\n\nC1");
	});

	it("getCurrentSystemMessage：没有任何 system 消息时返回 undefined", () => {
		const onlyUser = [{ role: "user", content: "hi", timestamp: 1 }];
		expect(getCurrentSystemMessage(onlyUser)).toBeUndefined();
		expect(getCurrentSystemPrompt([])).toBe("");
	});

	it("getToolStateChanges：相同集合无变化，新增/移除/改定义各按规则产出", () => {
		const first = makeTool("first");
		const second = makeTool("second");
		expect(getToolStateChanges([first], [first])).toEqual({ toolsAdded: [], toolsRemoved: [] });

		const added = getToolStateChanges([first], [first, second]);
		expect(added.toolsAdded.map((tool) => tool.name)).toEqual(["second"]);
		expect(added.toolsRemoved).toEqual([]);

		const changed = makeTool("first", "changed description");
		const diff = getToolStateChanges([first], [changed]);
		expect(diff.toolsAdded.map((tool) => tool.name)).toEqual(["first"]);
		expect(diff.toolsRemoved).toEqual([{ name: "first" }]);
	});

	it("toToolDeclaration 只保留声明字段，declarationsEqual 按序列化结果比较", () => {
		const tool = {
			name: "echo",
			description: "Echo",
			parameters: obj({ value: str() }),
			// 可执行/展示字段不属于声明，会被剥掉
			label: "Echo",
			execute: async () => undefined,
		} as unknown as Tool;
		const declaration = toToolDeclaration(tool);

		expect(declaration).toEqual({ name: "echo", description: "Echo", parameters: obj({ value: str() }) });
		expect(declaration).not.toHaveProperty("execute");
		expect(declaration).not.toHaveProperty("label");
		expect(declarationsEqual(tool, makeTool("echo", "Echo"))).toBe(true);
		expect(declarationsEqual(tool, makeTool("echo", "Other"))).toBe(false);
	});

	it("collapseSystemMessages 折叠对话中途的 system 消息", () => {
		const first = makeTool("first");
		const transcript = normalizeContext({
			messages: [
				{ role: "system", content: "later", sections: { s: "S" }, toolsAdded: [first], timestamp: 2 },
				{ role: "user", content: "hi", timestamp: 3 },
			],
		});

		const collapsed = collapseSystemMessages(transcript);
		expect(collapsed.messages).toHaveLength(2);
		expect(collapsed.messages[0]).toMatchObject({
			role: "system",
			content: "later",
			sections: { s: "S" },
			toolsAdded: [first],
		});
	});
});
