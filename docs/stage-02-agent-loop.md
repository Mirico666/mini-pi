# 阶段二：最小 Agent Loop（M2，对应原仓库 `packages/agent`）

> 唯一事实依据：`D:/study_ai/pi`。
> 原则：**从 0 到 1 逐步加功能，每一行代码都必须是当前 2.1–2.8 验收跑通所必需的**。
> `packages/agent/src` 保留原仓库的核心 loop / Agent 结构（函数体按原实现复制，只改包导入路径、加中文注释、
> 少量 `noUncheckedIndexedAccess` 的 `!`），但**不再整文件移植原文件里与当前验收无关的状态机**：
> 队列、turn 钩子、continue、runToolCall、prepareArguments、identity、thinkingLevel、默认 streamFn 等
> 全部删除并挂到后续阶段（M6 / 非主线）。所有差异逐项列在下文。

## 核心链路学习重点（先看这里）

> 这一节只回答「哪些是主链路的核心、哪些是辅助胶水」，便于按优先级读代码。
> 符号逐项对照见下一节，逐行走查见「M2 新增功能的调用链路」。

### 核心文件 / 方法 / 结构（主链路必读）

| 文件 | 核心结构 / 方法 | 为什么是核心 |
|---|---|---|
| `packages/agent/src/types.ts` | `AgentContext`、`AgentLoopConfig`、`AgentTool<TParameters, TDetails>`（`execute(toolCallId, params, signal, onUpdate)`）、`AgentToolResult`、`BeforeToolCallContext` / `BeforeToolCallResult`、`AfterToolCallContext` / `AfterToolCallResult`、`AgentEvent` 联合（agent / turn / message / tool_execution_*）、`AgentState`、`AgentMessage` | loop 的输入输出与对外事件契约，是理解 M2 的骨架 |
| `packages/agent/src/agent-loop.ts` | `runAgentLoop` → `runLoop`；`streamAssistantResponse`；`declareToolChanges`（+ `withToolChanges`）；`executeToolCalls` → `executeToolCallsSequential` / `executeToolCallsParallel`；`prepareToolCall` → `executePreparedToolCall` → `finalizeExecutedToolCall`；`failToolCallsFromTruncatedMessage`；`createToolResultMessage` | 核心循环：请求模型 → 收 assistant → 有 toolCall 就执行 → 结果回填 → 再请求；事件时序与工具钩子都在这里 |
| `packages/agent/src/agent.ts` | `Agent`（`prompt` / `abort` / `subscribe` / `state`）、`createMutableAgentState`、`runWithLifecycle`、`processEvents`、`handleRunFailure`、`finishRun` | 有状态封装：把 loop 事件落到 `AgentState` 并按订阅顺序派发；生命周期与 abort 收束在这里 |
| `packages/ai/src/utils/validation.ts` | `validateToolArguments`（内部 `getValidator`、`formatValidationPath`） | 工具参数按 pi-schema 编译校验并 coerce，是 loop 调工具前的唯一入口 |
| `packages/ai/src/utils/transcript.ts` | `normalizeContext`、`createInitialSystemMessage`、`getCurrentTools`、`getCurrentSystemMessage`、`getCurrentSystemPrompt`、`collapseSystemMessages`、`toToolDeclaration`、`declarationsEqual`、`getToolStateChanges` | 工具声明差异与 system 消息增量回放的规则来源；`declareToolChanges` 和 OpenAI 请求转换都依赖它 |

阅读顺序：`types.ts` 的 `AgentEvent` / `AgentLoopConfig` → `runAgentLoop` / `runLoop` → `streamAssistantResponse` → `executeToolCalls*` 与 prepare / execute / finalize → `Agent.prompt` → `runWithLifecycle` / `processEvents` → `transcript.ts` + `validation.ts`。

### 辅助 / 胶水代码（了解作用即可，不影响主流程理解）

| 文件 | 方法 / 符号 | 作用 |
|---|---|---|
| `packages/agent/src/agent-loop.ts`（其余） | `emitToolExecutionUpdate`、`emitToolExecutionEnd`、`createErrorToolResult`、`emitToolResultMessage`、`ToolUpdateSink`、`PreparedToolCall` / `ImmediateToolCallOutcome` / `ExecutedToolCallOutcome` / `FinalizedToolCallOutcome` | 事件发射与批处理中间态的类型胶水，读懂主函数后自然理解 |
| `packages/agent/src/agent.ts`（其余） | `defaultConvertToLlm`、`EMPTY_USAGE`、`DEFAULT_MODEL`、`normalizePromptInput`、`createContextSnapshot`、`createLoopConfig` | 输入归一化与配置装配 |
| `packages/ai/src/utils/transcript.ts`（内部） | `isSystemMessage`、`TranscriptMessages`（私有） | 类型守卫与内部消息数组类型 |
| `packages/ai/src/utils/text.ts` | `getSystemMessageText` | 把带 `sections` 的 system 消息渲染回文本（M3 请求前使用） |
| `packages/ai/src/providers/faux.ts` | M2 仅跟随 `normalizeContext` / `contentText` 调整 | 适配类型 |
| 测试 | `agent/test/helpers.ts` 的 `createModel` / `createUsage` / `createAssistantMessage` / `createUserMessage` / `identityConverter`；两个测试文件里的 `collect` / `fauxStream` / `baseConfig` / `unusedStreamFn` / `createTool` | 测试夹具（自写） |

## 一、本阶段做了什么（2.1–2.8）

| 步骤 | 内容 | 落地位置 | 验收结果 |
|---|---|---|---|
| 2.1 | `AgentTool` 接口 + 工具参数校验 | `packages/agent/src/types.ts`、`packages/ai/src/utils/validation.ts` | 合法参数通过并 coerce；缺失/类型错/`argumentsError` 报可读错误 |
| 2.2 | Loop v0：单轮无工具 | `agent-loop.ts` 的 `agentLoop` / `runAgentLoop` / `runLoop` / `streamAssistantResponse` | 事件顺序 `agent_start → turn_start → message_start/end(user) → message_start → message_update* → message_end(assistant) → turn_end → agent_end`；返回 `[user, assistant]` |
| 2.3 | 单轮工具执行 | `executeToolCalls`、`prepareToolCall`、`executePreparedToolCall`、`finalizeExecutedToolCall`、`createToolResultMessage` | 校验后的参数交给 `execute`，`toolResult` 以 `message_start/end` 回填并继续下一轮 |
| 2.4 | 多轮续跑 | `runLoop` 内层循环 | 脚本「要工具 → 最终回答」两轮跑通；终止条件是「没有 toolCall」（原仓库无 `maxTurns`） |
| 2.5 | 并行 / 串行批次与回填顺序 | `executeToolCallsParallel` / `executeToolCallsSequential` | 默认并行：`tool_execution_end` 按完成顺序，`toolResult` 消息按源顺序；任一工具 `executionMode:"sequential"` 或 `config.toolExecution:"sequential"` 时整批串行 |
| 2.6 | 错误边界与 abort | `prepareToolCall`、`executePreparedToolCall`、`failToolCallsFromTruncatedMessage` | 未知工具 / 校验失败 / `argumentsError` / 工具抛错 / `isError:true` / `length` 截断 / abort 全部转成错误 `toolResult` 或 `aborted` 消息，不崩溃且循环终止 |
| 2.7 | `beforeToolCall` / `afterToolCall` | `prepareToolCall`、`finalizeExecutedToolCall` | 拦截后不执行并给出原因；`afterToolCall` 可替换 content/details/isError |
| 2.8 | `Agent` 状态包装 | `agent.ts`（`Agent`、`createMutableAgentState`） | 连续两次 `prompt` 状态递增；`subscribe` 收到全部事件；`state.messages` / `tools` / `abort` 行为正确 |

### 本阶段刻意保留的原实现机制（当前链路必需）

- `declareToolChanges`：每次请求前用 `getCurrentTools` / `getToolStateChanges` / `toToolDeclaration`
  比较「可执行工具集」和「transcript 已声明工具」，把差异写成 system 消息的 `toolsAdded` / `toolsRemoved`，
  让模型知道工具集变化。

### 已删除、推迟到后续阶段的原实现机制

| 机制 | 原仓库位置 | 推迟到 | 原因 |
|---|---|---|---|
| `agentLoopContinue` / `runAgentLoopContinue` / `Agent.continue()` | `agent-loop.ts` / `agent.ts` | M4/M6 | 当前只有 `prompt` 一条入口，无恢复/续跑调用方 |
| `agentLoop`（`EventStream` 薄包装）/ `createAgentStream` | `agent-loop.ts` | M6 / 按需 | CLI 只用 `Agent`（内部 `runAgentLoop`）；测试直接驱动 `runAgentLoop` |
| steering / followUp 队列（`PendingMessageQueue`、`steer`、`followUp`、`steeringMode`、`followUpMode`、`peekQueuedMessages`、`clear*Queues`、`getSteeringMessages`、`getFollowUpMessages`） | `agent.ts` / `agent-loop.ts` / `types.ts` | M6（6.1–6.2 队列语义） | 交互层尚未存在，当前 loop 只处理一次 prompt |
| `prepareRequest` / `prepareNextTurn` / `finishTurn` / `terminate` / `runLoop` 的 turn 状态机钩子 | `agent-loop.ts` / `types.ts` | M6（6.4 turn 钩子） | 无扩展与换模型调用方 |
| `runToolCall` / `RunToolCallOptions` / `ToolCallHooks` | `agent-loop.ts` | M7（嵌套工具调用/扩展） | 当前无嵌套调用方 |
| `AgentTool.prepareArguments`（旧参数兼容） | `types.ts` / `agent-loop.ts` / `prepareToolCall` | M6（扩展工具）/ 非主线 | 当前工具均用当前 schema，无旧格式 |
| `ThinkingLevel` / `AgentState.thinkingLevel` / reasoning 透传 | `types.ts` / `agent.ts` | M5/M6（推理模型接入） | faux 与最小 OpenAI 适配器不产出 thinking |
| `identity`（`ClientIdentity` / `PI_ATTRIBUTION` / `mergeClientIdentity`） | `packages/ai/src/utils/identity.ts`、`agent.ts` | M3 之后的 provider 元数据/非主线 | 当前请求头固定 `Authorization` + `Content-Type`，无归属字段 |
| `sessionId` / `onPayload` / `onResponse` / `onProviderStreamEvent` 透传 | `types.ts` / `agent.ts` | M6（扩展事件闭环） | 会话与扩展层未实现 |
| `Agent.reset()` / `waitForIdle()` | `agent.ts` | M4/M6（会话重启/交互等待） | 测试与 CLI 都直接用 `prompt` 返回值等待 |
| `setDefaultStreamFn` / `getDefaultStreamFn`（`stream-fn.ts`） | `packages/agent/src/stream-fn.ts` | M3 已完成替代：调用方显式传 `streamFn` | 减少隐式全局状态；所有调用方（CLI/测试）都显式传入 |
| `proxy.ts` | `packages/agent/src/proxy.ts` | M7（服务端代理） | 不在核心链路且依赖 provider 基础设施 |

## 二、功能触发入口与命令

> M2 没有 CLI（`packages/coding-agent/src/cli.ts` 到 M3 才加入），入口是 `@mini-pi/agent` 的库 API 与
> vitest 用例；全部行为可由 `faux` 假模型或自定义 `streamFn` 驱动，不需要网络。命令在仓库根目录执行。

### 2.1 库入口速查

| 功能点 | 触发入口 | 说明 |
|---|---|---|
| 启动一次运行（高层 `Agent`） | `const agent = new Agent({ initialState?, convertToLlm?, transformContext?, streamFn, getApiKey?, beforeToolCall?, afterToolCall?, toolExecution? })`；`agent.subscribe(listener)`；`await agent.prompt(input)` | `input` 可为字符串、单条 `AgentMessage` 或数组；同一时间只能跑一个 `prompt`（运行中再次调用抛 `Agent is already processing a prompt. Wait for completion.`）；`agent.state` 查看 `messages` / `tools` / `errorMessage` 等；`subscribe` 按订阅顺序逐个 await 事件监听器 |
| 直接驱动循环（低层） | `runAgentLoop(prompts, context, config, emit, signal, streamFn)` | `context` 为 `AgentContext`（`{ messages, tools }`），`config` 为 `AgentLoopConfig`（`model`、`convertToLlm`、可选 `transformContext` / `getApiKey` / `toolExecution` / `beforeToolCall` / `afterToolCall`）；`emit(event)` 收集事件；现成用法见 `agent-loop.test.ts` 的 `runLoopToCompletion` |
| 工具执行 | 模型响应含 `toolCall` 块时由 loop 自动进入 `executeToolCalls` → `prepareToolCall` → `executePreparedToolCall` → `finalizeExecutedToolCall` | 工具实现为 `AgentTool.execute(toolCallId, params, signal, onUpdate)`；`onUpdate(partial)` 触发 `tool_execution_update`；返回 `{ content, details?, isError? }`；无独立命令 |
| 工具参数校验 | loop 在 `prepareToolCall` 内自动调 `validateToolArguments(tool, toolCall)`；也可在单测中直接调用 | 按 `tool.parameters`（pi-schema）编译并 `coerce: true`；校验失败 / `argumentsError` 转成错误 `toolResult`，不执行工具 |
| 串行 / 并行执行 | `new Agent({ toolExecution: "sequential" })`（或 `AgentLoopConfig.toolExecution`），或单个工具设 `executionMode: "sequential"` | 默认并行：`tool_execution_end` 按完成顺序、`toolResult` 消息按源顺序；串行时逐个执行完再下一个 |
| 工具前后钩子 | `new Agent({ beforeToolCall, afterToolCall })`（或 `AgentLoopConfig` 同名字段） | `beforeToolCall(context, signal)` 返回 `{ block: true, reason?: string }` 阻止执行并给出错误结果；`afterToolCall(context, signal)` 返回 `{ content?, details?, isError? }` 覆盖工具结果；hook 抛错也转成错误结果 |
| 工具声明差异 | `declareToolChanges` 在每次 `runAgentLoop` 开头自动运行，无显式开关 | 比较 `getCurrentTools(messages)` 与 `context.tools` 的声明，把 `toolsAdded` / `toolsRemoved` 写入新的或末尾 pending system 消息；纯函数 `getToolStateChanges` / `declarationsEqual` 可单测（`transcript.test.ts`） |
| 中止 | `agent.abort()`（高层）；低层把 `AbortController.signal` 传给 `runAgentLoop` | 工具收到 `signal.aborted` 后返回错误结果 `Operation aborted`，流返回 `aborted` 消息，循环以 `agent_end` 收束 |
| 假模型驱动 | `const faux = createFauxCore()`；`faux.setResponses([...])`；把 `faux.stream` 作为 `streamFn` | 带工具的脚本：`fauxAssistantMessage([fauxToolCall("echo", { text: "hi" }, "c1")], { stopReason: "toolUse" })` 后接 `fauxAssistantMessage([fauxText("done")])` |

最小调用示例：

```ts
import { Agent } from "@mini-pi/agent";
import { createFauxCore, fauxAssistantMessage, fauxText } from "@mini-pi/ai";

const faux = createFauxCore();
faux.setResponses([fauxAssistantMessage([fauxText("hello")])]);

const agent = new Agent({
	initialState: { model: faux.getModel(), tools: [], messages: [] },
	streamFn: faux.stream,
});
agent.subscribe((event) => console.log(event.type));
await agent.prompt("hi");
console.log(agent.state.messages.map((m) => m.role)); // ["user", "assistant"]（未传 systemPrompt/tools 时不生成 system 消息）
```

### 2.2 测试 / 验证命令

| 目的 | 命令 |
|---|---|
| 类型检查 + 全量测试 | `npm run check` |
| 只做类型检查 | `npm run typecheck` |
| 只跑循环用例（2.1–2.7） | `npx vitest run packages/agent/test/agent-loop.test.ts` |
| 只跑 `Agent` 状态包装用例（2.8） | `npx vitest run packages/agent/test/agent.test.ts` |
| 只跑参数校验 / transcript 用例 | `npx vitest run packages/ai/test/validation.test.ts packages/ai/test/transcript.test.ts` |

> 本阶段没有 CLI 命令；`Agent.continue()` / `runAgentLoopContinue` 在 M5 才补回，不属于 M2 入口。

## 三、文件与函数对照（仅 M2 新增 / 修改）

> 图例同阶段一。M1 已列过的文件与符号不再重复，这里只列 M2 新增文件、修改与删除。

### 3.1 新增文件

| 本工程文件 | 原项目对应 | 本工程符号 | 原项目对应 | 状态与差异 |
|---|---|---|---|---|
| `packages/agent/package.json` | 同名 | - | - | 重写：`@mini-pi/agent`，只留 workspace 依赖与 `@earendil-works/pi-schema@1.10.0` |
| `packages/agent/src/types.ts` | 同名 | `StreamFn`、`ToolExecutionMode`、`AgentToolCall`、`BeforeToolCallResult`、`AfterToolCallResult`、`BeforeToolCallContext`、`AfterToolCallContext`、`AgentLoopConfig`、`CustomAgentMessages`、`AgentMessage`、`AgentState`、`AgentToolResult`、`AgentToolCallOutcome`、`AgentToolUpdateCallback`、`AgentToolParams`、`IsAny`、`AgentTool`、`AgentContext`、`AgentEvent` | 同名 | 同名，字段收窄（`AgentTool` 去 `prepareArguments`；`AgentLoopConfig` 只留 `model/convertToLlm/transformContext/getApiKey/toolExecution/beforeToolCall/afterToolCall`）；删除的符号见 3.3 |
| `packages/agent/src/agent-loop.ts` | 同名 | `AgentEventSink`、`runAgentLoop`（导出）；内部 `runLoop`、`declareToolChanges`、`withToolChanges`、`NO_CHANGES`、`streamAssistantResponse`、`failToolCallsFromTruncatedMessage`、`executeToolCalls`、`executeToolCallsSequential`、`executeToolCallsParallel`、`PreparedToolCall`、`ImmediateToolCallOutcome`、`ExecutedToolCallOutcome`、`FinalizedToolCallOutcome`、`ToolCallHooks`、`ToolUpdateSink`、`FinalizedToolCallEntry`、`prepareToolCall`、`emitToolExecutionUpdate`、`executePreparedToolCall`、`finalizeExecutedToolCall`、`createErrorToolResult`、`emitToolExecutionEnd`、`createToolResultMessage`、`emitToolResultMessage` | 同名 | 同名，裁剪：`runAgentLoop` 显式接收 `streamFn`；`ToolCallHooks` 由导出改私有；删除 `agentLoop` / `createAgentStream` / `agentLoopContinue` / `runAgentLoopContinue` / `runToolCall` / `RunToolCallOptions` / `shouldTerminateToolBatch` / `prepareToolCallArguments` / `ExecutedToolCallBatch` / `DEFAULT_AGENT_IDENTITY` |
| `packages/agent/src/agent.ts` | 同名 | 导出 `AgentInitialState`、`AgentOptions`、`Agent`；内部 `defaultConvertToLlm`、`EMPTY_USAGE`、`DEFAULT_MODEL`、`MutableAgentState`、`createMutableAgentState`、`ActiveRun`；`Agent` 方法：`constructor`、`subscribe`、`state`、`signal`、`abort`、`prompt`、`normalizePromptInput`、`createContextSnapshot`、`createLoopConfig`、`finishRun` | 同名 | 同名，收窄（`AgentOptions.streamFn` 必传；无队列 / reset / continue / waitForIdle 等） |
| `packages/agent/src/index.ts` | 同名 | 导出 `agent.ts`、`agent-loop.ts`、`types.ts` | 同名 | 收窄导出列表 |
| `packages/agent/test/helpers.ts` | 无 | `createUsage`、`createModel`、`createAssistantMessage`、`createUserMessage`、`identityConverter` | 无 | `[新增]` 整个测试夹具文件 |
| `packages/agent/test/agent-loop.test.ts` | 同名 | 13 个用例；本地辅助 `runLoopToCompletion`（用 `runAgentLoop` 驱动并收集事件/消息）、`fauxStream`、`baseConfig`、`toolResultTexts`、`toolEventIds`、`toolResults` | 同名测试文件，原用例集合更大 | 改写；本地辅助 `[新增]` |
| `packages/agent/test/agent.test.ts` | 同名 | 9 个用例；本地辅助 `unusedStreamFn`、`fauxStream`、`createTool` | 同名测试文件 | 改写；本地辅助 `[新增]` |
| `packages/ai/src/utils/transcript.ts` | 同名 | `TranscriptContext`（re-export）、`createInitialSystemMessage`、`normalizeContext`、`getCurrentTools`、`getCurrentSystemMessage`、`getCurrentSystemPrompt`、`collapseSystemMessages`、`toToolDeclaration`、`declarationsEqual`、`ToolStateChanges`、`getToolStateChanges`；内部 `TranscriptMessages`、`isSystemMessage` | 同名 | 同名摘取；`TranscriptMessages` 由原 `export type` 改为私有；删除 `getInitialSystemMessage` / `withoutInitialSystemMessage` / `resolveTranscript` / `getDeclaredTools` / `hasToolRedefinitions` / `hasNonAdditiveToolChanges` / `findLastNonAdditiveToolChange` / `resolveTranscriptTools` / `TranscriptToolSupport` / `TranscriptTools` |
| `packages/ai/src/utils/validation.ts` | 同名 | `validateToolArguments`；内部 `validatorCache`、`getValidator`、`formatValidationPath` | 同名 | 原样搬运，删除当前无调用方的 `validateToolCall` |
| `packages/ai/test/transcript.test.ts` | 无 | 7 个用例 + 本地辅助 `makeTool` | 无 | `[新增]` 整个测试文件 |
| `packages/ai/test/validation.test.ts` | 同名 | 4 个用例 + 本地辅助 `echoTool`、`countTool`、`call` | 同名测试文件 | 改写；本地辅助 `[新增]` |
| `docs/stage-02-agent-loop.md` | 无 | - | - | `[新增]` |

### 3.2 修改文件

| 本工程文件 | 原项目对应 | 本阶段修改内容 | 状态 |
|---|---|---|---|
| `packages/ai/src/types.ts` | 同名 | 补当前 M2 类型字段：`SystemMessage.sections/toolsAdded/toolsRemoved`、`ToolCall.argumentsError`、`Tool`、`ToolReference`、`TranscriptContext`、`ConstrainedSamplingConfig`、`ModelCost`、`ThinkingContent`、`ImageContent`、`Usage` 的 cache/cost、`Model` 必需字段；`StreamOptions` 只留 `signal/apiKey/maxTokens`，`SimpleStreamOptions = StreamOptions`；去掉 `AssistantMessage.thinkingLevel`。新增的类型符号均为原项目同名符号 | 同名 / 收窄 |
| `packages/ai/src/utils/text.ts` | 同名 | `contentText` 支持 `string \| 内容块数组`；补 `getSystemMessageText`（原项目同名） | 同名，修改 + 补函数 |
| `packages/ai/src/providers/faux.ts` | 同名 | 适配类型字段与 `normalizeContext` 构造上下文、`contentText` 提取文本；不新增函数（`splitIntoChunks` 等已在 M1 列出） | 同名，修改 |
| `packages/ai/src/index.ts` | 同名 | M2 新导出 `utils/transcript`、`utils/validation`；移除已删除的 `identity.ts`、`streaming-json.ts` 导出 | 收窄导出 |
| `packages/ai/test/event-stream.test.ts` | 同名 | `makeAssistant` 的 usage 补 `cacheRead/cacheWrite/cost` 字段 | 改写 |
| `packages/ai/test/faux.test.ts` | `[新增]`（M1 自写文件） | 上下文改用 `normalizeContext`，usage 断言改 `toMatchObject` | 修改（自写文件） |
| `package.json`、`package-lock.json` | 原仓库根配置 | 根依赖清理：删除未使用的 `@types/cross-spawn`（`partial-json` / `cross-spawn` 的删除见 M3） | 重写 / 更新 |

### 3.3 删除 / 推迟的原项目代码

- `packages/agent/src/stream-fn.ts`（原项目同名文件）：默认 streamFn 全局注册删除，`AgentOptions.streamFn` 改为必传。
- `packages/ai/src/utils/identity.ts`（原项目同名文件）：`ClientIdentity` / `PI_ATTRIBUTION` / `mergeClientIdentity` 当前请求头不发送归属字段。
- `packages/agent/src/types.ts` 删除：`QueueMode`、`AgentTurnContext`、`AgentTurnDecision`、`FinishTurn`、`AgentLoopTurnUpdate`、`PrepareRequestContext`、`AgentRequestUpdate`、`PrepareRequest`、`PrepareNextTurnContext`、`ThinkingLevel`。
- `packages/agent/src/agent-loop.ts` 删除：见 3.1 该行「状态与差异」列；`packages/agent/src/agent.ts` 删除：`QueueMode` re-export、`PendingMessageQueue`、`steeringMode` / `followUpMode`、`steer` / `followUp`、`clearSteeringQueue` / `clearFollowUpQueue` / `clearAllQueues`、`hasQueuedMessages` / `peekQueuedMessages`、`waitForIdle`、`reset`、`continue` 等。

## 四、M2 新增功能的调用链路

> 本阶段只写 M2 引入的 loop、工具执行钩子与 `Agent` 包装链路；M1 的 `stream` / 事件流见阶段一文档。
> 说明：CLI 只通过 `Agent` 驱动；测试用 `runAgentLoop` 直接驱动循环（`agent-loop.test.ts` 内的 `runLoopToCompletion` 辅助）。

### 4.1 入口

```text
new Agent(options) → createMutableAgentState(options.initialState)
agent.prompt(input)
  ├─ activeRun 已存在 → 抛 "Agent is already processing a prompt. Wait for completion."
  ├─ normalizePromptInput(input)
  │     字符串 → user 消息 { role:"user", content:[{type:"text",text}], timestamp }
  │     单条消息 → [input]；数组 → 原样
  └─ runPromptMessages(messages)
        → runWithLifecycle(executor)
              executor(signal) = runAgentLoop(messages, createContextSnapshot(), createLoopConfig(),
                                              event => processEvents(event), signal, streamFunction)
```

`createContextSnapshot()` 拷贝 `state.messages` 与 `state.tools`；`createLoopConfig()` 把 `model`、`toolExecution`、`beforeToolCall`、`afterToolCall`、`convertToLlm`、`transformContext`、`getApiKey` 装进 `AgentLoopConfig`。

### 4.2 `runAgentLoop` → `runLoop` 主循环

```text
runAgentLoop(prompts, context, config, emit, signal, streamFn)
  ├─ initialMessages = declareToolChanges(context, prompts)   // 可能插入一条 system 工具声明，并包含原始 prompts
  ├─ newMessages = [...initialMessages]
  ├─ currentContext = { ...context, messages: [...context.messages, ...initialMessages] }
  ├─ emit agent_start
  ├─ emit turn_start
  ├─ for message of initialMessages: emit message_start; emit message_end
  └─ runLoop(currentContext, newMessages, config, signal, emit, streamFn)
        │  首轮的 turn_start 已在上面发过，之后每轮由 runLoop 自己发
        └─ while (true)
             ├─ 非首轮：emit turn_start
             ├─ assistant = await streamAssistantResponse(currentContext, config, signal, emit, streamFn)
             ├─ newMessages.push(assistant)
             ├─ stopReason 为 error / aborted
             │    → emit turn_end { message: assistant, toolResults: [] }
             │    → emit agent_end { messages: newMessages }
             │    → return
             ├─ toolCalls = assistant.content.filter(block.type === "toolCall")
             ├─ 若有 toolCalls：
             │    toolResults =
             │      stopReason === "length" ? failToolCallsFromTruncatedMessage(toolCalls, emit)
             │                              : executeToolCalls(currentContext, assistant, config, signal, emit)
             │    for result: currentContext.messages.push(result); newMessages.push(result)
             ├─ emit turn_end { message: assistant, toolResults }
             └─ 没有 toolCalls → emit agent_end { messages: newMessages } → return
                 有 toolCalls → 下一轮循环（下一轮开头 emit turn_start）
```

终止条件只有三个：assistant 返回 `error/aborted`、assistant 没有 `toolCall`、或流过程抛错由上层处理；没有 `maxTurns`。

### 4.3 请求前：`declareToolChanges`（工具声明差异）

```text
declareToolChanges(context, pendingMessages)
  1. 从后往前找 pendingMessages 中最后一条 system 消息（systemIndex）
  2. baseline = 若有 pending，则把该 system 的 toolsAdded/toolsRemoved 先去掉（withToolChanges(pending, NO_CHANGES)）；
     否则 baseline = pendingMessages
  3. current  = getCurrentTools([...context.messages, ...baseline])
     desired  = (context.tools ?? []).map(toToolDeclaration)       // 去掉可执行字段，只留模型可见声明
     changes  = getToolStateChanges(current, desired)
                对每个工具用 declarationsEqual 比较（两边都 JSON 往返规范后比较字符串）
                新增或声明变化的工具进 toolsAdded；移除或变化的工具名进 toolsRemoved（变化 = 先移除再添加）
  4. 若存在 pending system：
       无变化且该 system 本来也没有 toolsAdded/toolsRemoved → 原样返回 pendingMessages
       否则把 changes 通过 withToolChanges 写回该 system，返回复制后的列表
  5. 若不存在 pending system：
       无变化 → 原样返回
       有变化 → 新建 { role:"system", content:"", timestamp }，写入 toolsAdded/toolsRemoved，
                插在第一条非 system 的 pending 消息之前（全是 system 就放末尾）
```

`withToolChanges` 会删除原来的两个字段，只在非空时写回 `toolsAdded` / `toolsRemoved`。声明之外，实际可执行的工具仍是 `context.tools`。

### 4.4 单轮请求：`streamAssistantResponse`

```text
streamAssistantResponse(context, config, signal, emit, streamFn)
  ├─ messages = config.transformContext ? await config.transformContext(context.messages, signal) : context.messages
  ├─ llmMessages = await config.convertToLlm(messages)
  │     默认 defaultConvertToLlm：只保留 system / user / assistant / toolResult
  ├─ llmContext = normalizeContext({ messages: llmMessages })
  ├─ apiKey = (await config.getApiKey?.(config.model.provider)) || config.apiKey
  ├─ response = await streamFunction(config.model, llmContext, { ...config, apiKey, signal })
  │     result = () => response.result()
  ├─ for await (const event of response)：
  │    start
  │      → partialMessage = event.partial
  │      → context.messages.push(partialMessage)；addedPartial = true
  │      → emit message_start（浅拷贝 partialMessage）
  │    text_* / thinking_* / toolcall_*
  │      → partialMessage = event.partial；替换 context.messages 最后一项
  │      → emit message_update { assistantMessageEvent: event, message: 浅拷贝(partialMessage) }
  │    done / error
  │      → finalMessage = await result()
  │      → addedPartial ? 替换最后一项 : push（并补发 message_start）
  │      → emit message_end { finalMessage }
  │      → 返回 finalMessage
  └─ 流正常结束但没有 done/error 事件时：同样取 result()、补齐/替换最后一项并补发 message_start、message_end，返回 finalMessage
```

`normalizeContext` 在当前调用里只收到 `{ messages }`，不会额外插入 system 消息；它是 M2 新增的 transcript 入口，保证 `streamFn` 收到 `TranscriptContext`。M3 的 OpenAI 适配器就是从这份 `llmContext` 通过 `collapseSystemMessages` + `getCurrentTools` 还原 system prompt 与工具。

### 4.5 工具批次：`executeToolCalls`

```text
executeToolCalls(currentContext, assistantMessage, config, signal, emit)
  ├─ toolCalls = assistant 中的 toolCall 块
  ├─ config.toolExecution === "sequential"
  │  或任一 toolCall 对应工具的 executionMode === "sequential" → executeToolCallsSequential
  └─ 否则 → executeToolCallsParallel（默认）
```

两条分支共用同一套「准备 → 执行 → 收尾」函数：

```text
prepareToolCall(currentContext, assistantMessage, toolCall, config, signal)
  1. signal.aborted 已为 true → immediate 错误 "Operation aborted"
  2. tools.find(name === toolCall.name) 不存在 → immediate 错误 "Tool <name> not found"
  3. validatedArgs = validateToolArguments(tool, toolCall)
       · 若 toolCall.argumentsError 存在 → 抛 Invalid arguments ...
       · getValidator(tool.parameters)：WeakMap 缓存按 schema 编译的 pi-schema validator（coerce: true）
       · 对 structuredClone(toolCall.arguments) 做 parse
       · 失败 → 抛带字段路径（/edits/0/oldText → edits.0.oldText）与 received arguments 的错误
  4. 若有 config.beforeToolCall：
       调用 (assistantMessage, toolCall, args, context) + signal
       hook 返回 block → immediate 错误（reason 或 "Tool execution was blocked"）
       hook 后 signal.aborted → immediate 错误 "Operation aborted"
  5. 返回 { kind: "prepared", toolCall, tool, args: validatedArgs }

executePreparedToolCall(prepared, signal, onUpdate)
  ├─ 记录 performance.now()
  ├─ 调用 tool.execute(toolCall.id, args, signal, partial => { 接受更新时把 onUpdate(partial) 的 Promise 收集起来 })
  ├─ 成功：result = 返回值；isError = result.isError === true；durationMs = 经过毫秒
  ├─ 抛错：result = createErrorToolResult(error message)，isError = true
  └─ finally：停止接受更新并 await 已收集的更新 Promise
        （onUpdate 最终 emit tool_execution_update { toolCallId, toolName, args, partialResult }）

finalizeExecutedToolCall(currentContext, assistantMessage, prepared, executed, config, signal)
  ├─ 若有 config.afterToolCall：
  │    调用并可用返回的 content / details / isError 覆盖原结果；hook 抛错 → 整个结果变成错误
  └─ 返回 { toolCall, result, isError, durationMs }

emitToolExecutionEnd(finalized)
  → emit tool_execution_end { toolCallId, toolName, result, isError, durationMs? }

createToolResultMessage(finalized)
  → { role:"toolResult", toolCallId, toolName, content: result.content ?? [], details: result.details,
      isError, durationMs?, timestamp: Date.now() }
emitToolResultMessage(message)
  → emit message_start → emit message_end
```

**串行执行顺序**（每个调用完整走完再处理下一个）：

```text
for toolCall:
  emit tool_execution_start
  prepareToolCall
     immediate → finalized = { toolCall, result, isError }（不执行任何工具）
     prepared  → executePreparedToolCall → finalizeExecutedToolCall
  emit tool_execution_end
  emit message_start / message_end（工具结果消息）
  messages.push(toolResultMessage)
```

**并行执行顺序**（准备按源顺序、执行并发、结果回填按源顺序）：

```text
第 1 步（按 assistant.content 中的源顺序）：
  for toolCall:
    emit tool_execution_start
    prepareToolCall
      immediate → 立即 emit tool_execution_end，把 finalized 占位放进 finalizedCalls
      prepared  → 把「执行 thunk」放进 finalizedCalls（此时不执行）
第 2 步：
  Promise.all(finalizedCalls.map(entry => typeof entry === "function" ? entry() : entry))
    每个 thunk 执行时：
      若 signal.aborted → finalized = 错误 "Operation aborted"（不执行工具）
      否则 executePreparedToolCall → finalizeExecutedToolCall → emit tool_execution_end
      thunk 完成顺序决定 tool_execution_end 的先后
第 3 步（按源顺序，不按完成顺序）：
  for finalized of orderedFinalizedCalls:
    toolResultMessage = createToolResultMessage(finalized)
    emit message_start / message_end
    messages.push(toolResultMessage)
```

**`length` 截断保护**：`failToolCallsFromTruncatedMessage(toolCalls, emit)` 不调用工具，逐个 `emit tool_execution_start` → `createErrorToolResult("... hit the output token limit, so its arguments may be truncated ...")` → `emitToolExecutionEnd` → `createToolResultMessage` → `emitToolResultMessage`。这样每个被截断的 `toolCall` 都有对应的错误结果消息，模型可以重发。

### 4.6 `Agent` 生命周期与状态更新链

```text
agent.prompt(input)
  → normalizePromptInput → runPromptMessages
  → runWithLifecycle(executor)
       1. 若已有 activeRun → 抛 "Agent is already processing."
       2. 新建 AbortController；创建 promise + resolve；写入 activeRun = { promise, resolve, abortController }
       3. state.isStreaming = true；state.streamingMessage = undefined；state.errorMessage = undefined
       4. try { await executor(signal) } catch (e) { await handleRunFailure(e, signal.aborted) }
       5. finally { finishRun() }
       finishRun(): isStreaming=false；streamingMessage=undefined；pendingToolCalls 清空；
                    activeRun.resolve()；activeRun=undefined
```

**`handleRunFailure(error, aborted)`**（executor 抛错时的兜底）：

```text
生成一条 assistant 消息 { content:[{type:"text",text:""}], model/api/provider 取自 state.model,
                           usage: EMPTY_USAGE, stopReason: aborted ? "aborted" : "error",
                           errorMessage, timestamp }
→ processEvents(message_start) → processEvents(message_end)
→ processEvents(turn_end, toolResults: [])
→ processEvents(agent_end, messages: [failureMessage])
```

**`processEvents(event)`** 是 `Agent` 状态与订阅者的唯一入口：

```text
switch event.type：
  message_start / message_update → state.streamingMessage = event.message
  message_end                    → state.streamingMessage = undefined；state.messages.push(event.message)
  tool_execution_start           → 复制 pendingToolCalls 集合并加入 event.toolCallId
  tool_execution_end             → 复制集合并删除 event.toolCallId
  turn_end                       → 若 assistant 消息带 errorMessage，写入 state.errorMessage
  agent_end                      → state.streamingMessage = undefined
之后：
  signal = activeRun.abortController.signal（activeRun 不存在则抛 "Agent listener invoked outside active run"）
  for listener of listeners（按 subscribe 顺序 await）:
      await listener(event, signal)
```

- `state.systemPrompt` 是 getter：每次读取 `getCurrentSystemPrompt(messages)`（由 transcript 回放所有 system 消息得到）；`state.messages` / `state.tools` 的 setter 都会复制数组。
- `agent.abort()` 调用 `activeRun.abortController.abort()`；此后工具链与 `streamFn` 拿到的 `signal.aborted` 为 true，进而走上面各处的 `Operation aborted` / `aborted` 分支，loop 最终以 `agent_end` 收束。
- `subscribe(listener)` 返回取消订阅函数（从 `listeners` Set 删除）；事件按订阅顺序逐个 await，因此监听者的异步工作也算在本次 run 的完成时间内。

## 五、与原实现的差异

1. **包名/导入路径**：`@earendil-works/pi-ai` → `@mini-pi/ai`；新增本地包 `@mini-pi/agent`；
   `@earendil-works/pi-schema@1.10.0` 从 npm 安装（版本与原仓库一致）。
2. **注释**：源文件顶部有中文说明，其余保留原英文注释。
3. **`noUncheckedIndexedAccess` 适配**：`agent-loop.ts` 中对已确定存在的数组元素访问加了 `!`
   （如 `declareToolChanges` 的 `pendingMessages[i]!`、工具批次结果索引），运行时行为不变。
4. **按验收裁剪的状态机**：见上文「已删除、推迟到后续阶段的原实现机制」表。
   `AgentOptions.streamFn` 由「可省略 + 全局默认」收窄为必传（M3 CLI/测试均显式传），
   `StreamFn` 明确为 `(model, context, options?) => AssistantMessageEventStream`。
5. **`packages/ai` 类型收窄**：M2 不再为原仓库未使用的 provider 高级选项保留字段（见 3.2）。
   `transcript.ts` 只保留回放/差异计算所需函数；M3 适配器用 `normalizeContext` + `collapseSystemMessages`
   构造请求消息，用 `getCurrentTools` 取当前工具集。
6. **测试范围**：原仓库 `packages/agent/test` 有 6 个文件 6787 行（含 `proxy.test.ts`、`e2e.test.ts`、
   `agent-tool-typebox.test.ts`）。本阶段保留 2 个测试文件共 22 个用例（agent-loop 13 + agent 9），
   覆盖 2.1–2.8；被删除机制的用例也相应删除，随 M6 重新补回。

## 六、验证结果

- `npm run check`：类型检查 0 错误；**15 个测试文件、98 个用例全部通过**（M1+M2+M3+M4 全量）：
  - `packages/ai`：event-stream 9、faux 6、openai-completions 7、transcript 7、validation 4
  - `packages/agent`：agent-loop 13、agent 9
  - `packages/coding-agent`：truncate 7、read 7、write 3、edit 6、bash 5、system-prompt 4、
    agent-tools 1、session-manager 10
- 未连接真实模型端点；全部 loop 行为由 faux 与 mock `streamFn` 驱动。

## 七、给 M3 的接口说明

- `Agent`（`prompt` / `abort` / `subscribe` / `state`）或低层 `runAgentLoop` 都可直接复用；
- `AgentTool<TParameters, TDetails>` 的参数 schema 用 `@earendil-works/pi-schema` 的 `obj/str/int/arr` 构建，
  `execute(toolCallId, params, signal, onUpdate)` 返回 `{ content, details }`；
- `validateToolArguments`（含 coerce）用于参数校验；
- `normalizeContext` + `TranscriptContext`：provider 适配器（M3.8 OpenAI 兼容）用
  `collapseSystemMessages` + `getCurrentTools` 从 transcript 构造请求；
- M3 的 `ToolDefinition` 不包含 `prepareArguments` / `outputSchema` / `ExtensionContext`，
  `wrapToolDefinition(definition)` 只做字段转发。
