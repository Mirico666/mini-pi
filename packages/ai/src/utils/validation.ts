/**
 * 工具参数校验：用 JSON Schema 校验模型给出的工具调用参数。
 *
 * 取自原仓库 `packages/ai/src/utils/validation.ts` 的同名文件，并删除当前无调用方的
 * `validateToolCall`；其余代码原样搬运，导入路径指向本地包。
 * 它依赖 `@earendil-works/pi-schema`（原仓库的独立基础包，已在 mini-pi 中作为普通依赖安装），
 * 编译器不用 eval，可在浏览器 / 受限环境运行；coerce: true 负责把模型常见的
 * `"42"`、单个值当数组、可选字段 null 等宽松写法规范成 schema 期望的类型。
 */

import { type CoercingValidator, compile } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import type { Tool, ToolCall } from "../types.ts";

// 每个 schema 对象只编译一个校验器：工具 schema 生命周期很长，因此 WeakMap 会随工具一起释放条目。
const validatorCache = new WeakMap<object, CoercingValidator>();

function getValidator(schema: Tool["parameters"]): CoercingValidator {
	const cached = validatorCache.get(schema);
	if (cached) {
		return cached;
	}
	// 指向不存在目标的 $ref（例如 MCP 服务器 schema 里的悬空定义）只会拒绝位于该位置的值，
	// 而不会让该工具的所有调用都失败。
	const validator = compile(schema, { formats, coerce: true, unresolvedRefs: "reject" });
	validatorCache.set(schema, validator);
	return validator;
}

/** 把 pi-schema 的错误路径（JSON Pointer）转成模型看到的点分路径：`/edits/0/oldText` -> `edits.0.oldText`。 */
function formatValidationPath(pointer: string): string {
	if (pointer === "") return "root";
	return pointer
		.slice(1)
		.split("/")
		.map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
		.join(".");
}

/**
 * 按工具的 JSON Schema 校验工具调用参数（支持任意 JSON Schema：pi-schema 构造器、TypeBox、普通对象）。
 * 参数会先做类型强制转换（pi-schema 的 `parse()`）：模型经常把数字写成 `"42"`、把单个值当成数组，
 * 或把省略的可选字段传成 `null`。
 * @param tool 带 JSON Schema 的工具定义
 * @param toolCall 来自 LLM 的工具调用
 * @returns 校验后（并可能经过类型转换）的参数
 * @throws 校验失败时抛出带格式化信息的 Error
 */
export function validateToolArguments(tool: Tool, toolCall: ToolCall): any {
	if (toolCall.argumentsError) {
		throw new Error(`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}`);
	}
	// 复制一份，避免工具修改参数时改到 transcript 里的工具调用。
	const result = getValidator(tool.parameters).parse(structuredClone(toolCall.arguments));
	if (result.ok) {
		return result.value;
	}

	const errors = result.errors.map((error) => `  - ${formatValidationPath(error.path)}: ${error.message}`).join("\n");

	const errorMessage = `Validation failed for tool "${toolCall.name}":\n${errors}\n\nReceived arguments:\n${JSON.stringify(toolCall.arguments, null, 2)}`;

	throw new Error(errorMessage);
}
