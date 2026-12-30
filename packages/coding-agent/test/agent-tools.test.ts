import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Agent, type AgentMessage } from "@mini-pi/agent";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall } from "@mini-pi/ai";
import {
	buildSystemPrompt,
	createCodingToolDefinitions,
	createCodingTools,
} from "../src/index.ts";

function messageText(message: AgentMessage): string {
	if (message.role === "compactionSummary") return message.summary;
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n");
}

describe("端到端：假模型驱动编码工具完成修复（步骤 3.10）", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "mini-pi-e2e-"));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("bash 跑测试失败 → read 定位 → edit 修复 → bash 通过 → 最终回答", async () => {
		await writeFile(
			join(dir, "check.js"),
			'const x = 1;\nif (x !== 2) {\n  console.error("FAIL: x is " + x);\n  process.exit(1);\n}\nconsole.log("PASS");\n',
		);

		const definitions = createCodingToolDefinitions(dir);
		const tools = createCodingTools(dir);
		const toolSnippets: Record<string, string> = {};
		const toolGuidelines: Record<string, string[]> = {};
		for (const definition of definitions) {
			if (definition.promptSnippet) toolSnippets[definition.name] = definition.promptSnippet;
			if (definition.promptGuidelines) toolGuidelines[definition.name] = definition.promptGuidelines;
		}
		const systemPrompt = buildSystemPrompt({
			cwd: dir,
			selectedTools: tools.map((tool) => tool.name),
			toolSnippets,
			toolGuidelines,
		});

		const faux = createFauxCore();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", { command: "node check.js" }, "c1")], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxToolCall("read", { path: "check.js" }, "c2")], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"edit",
						{ path: "check.js", edits: [{ oldText: "const x = 1;", newText: "const x = 2;" }] },
						"c3",
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxToolCall("bash", { command: "node check.js" }, "c4")], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxText("已修复 check.js：x 改为 2，测试通过。"), { stopReason: "stop" }),
		]);

		const agent = new Agent({
			initialState: { systemPrompt, model: faux.getModel(), tools, messages: [] },
			streamFn: faux.stream,
		});
		const events: string[] = [];
		agent.subscribe((event) => {
			events.push(event.type);
		});

		await agent.prompt("check.js 的测试失败了，修好它");

		const toolResults = agent.state.messages.filter((message) => message.role === "toolResult");
		expect(toolResults).toHaveLength(4);
		expect(toolResults[0]!.toolName).toBe("bash");
		expect(toolResults[0]!.isError).toBe(true);
		expect(messageText(toolResults[0]!)).toContain("FAIL: x is 1");
		expect(messageText(toolResults[0]!)).toContain("Command exited with code 1");
		expect(toolResults[1]!.toolName).toBe("read");
		expect(messageText(toolResults[1]!)).toContain("const x = 1;");
		expect(toolResults[2]!.toolName).toBe("edit");
		expect(messageText(toolResults[2]!)).toBe("Successfully replaced 1 block(s) in check.js.");
		expect(toolResults[3]!.toolName).toBe("bash");
		expect(toolResults[3]!.isError).toBe(false);
		expect(messageText(toolResults[3]!)).toContain("PASS");

		const last = agent.state.messages.at(-1)!;
		expect(last.role).toBe("assistant");
		expect(messageText(last)).toContain("已修复 check.js");
		expect(await readFile(join(dir, "check.js"), "utf-8")).toContain("const x = 2;");
		expect(events).toContain("tool_execution_end");
		expect(events.at(-1)).toBe("agent_end");
	});
});
