import { describe, expect, it } from "vitest";
import { arr, int, obj, str } from "@earendil-works/pi-schema";
import { validateToolArguments } from "../src/index.ts";
import type { Tool, ToolCall } from "../src/index.ts";

const echoTool: Tool = {
	name: "echo",
	description: "Echo",
	parameters: obj({ value: str() }),
};

const countTool: Tool = {
	name: "count",
	description: "Count",
	parameters: obj({ count: int(), tags: arr(str()) }),
};

function call(name: string, args: Record<string, unknown>, extra: Partial<ToolCall> = {}): ToolCall {
	return { type: "toolCall", id: "call_1", name, arguments: args as ToolCall["arguments"], ...extra };
}

describe("工具参数校验（步骤 2.1）", () => {
	it("合法参数通过并返回解析后的对象（不修改原 toolCall.arguments）", () => {
		const toolCall = call("echo", { value: "hi" });
		const result = validateToolArguments(echoTool, toolCall);
		expect(result).toEqual({ value: "hi" });
		expect(result).not.toBe(toolCall.arguments);
	});

	it("coerce 开启：数字字符串可按整数 schema 通过，单个值可补成数组", () => {
		expect(validateToolArguments(countTool, call("count", { count: "42", tags: "only" }))).toEqual({
			count: 42,
			tags: ["only"],
		});
	});

	it("缺必填 / 类型错误时抛出带路径和原始参数的校验错误", () => {
		// pi-schema 的 openObject/obj 把未用 opt() 包裹的属性视为必填。
		expect(() => validateToolArguments(echoTool, call("echo", {}))).toThrow(
			/Validation failed for tool "echo":\n {2}- value: missing/,
		);
		expect(() => validateToolArguments(countTool, call("count", { count: "abc", tags: [] }))).toThrow(
			/Validation failed for tool "count"[\s\S]*- count: expected integer[\s\S]*Received arguments:/,
		);
	});

	it("argumentsError 优先抛出：参数 JSON 解析失败时直接报告原因", () => {
		expect(() =>
			validateToolArguments(echoTool, call("echo", {}, { argumentsError: "Unexpected end of JSON input" })),
		).toThrow('Invalid arguments for tool "echo": Unexpected end of JSON input');
	});

});
