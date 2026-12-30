# 阶段一：M1 模型层（对应原仓库 `packages/ai` 的最小核心子集）

> 范围：完成 `ROADMAP.md` 的 M0（0.1–0.3）与 M1（1.1–1.6）。
> 唯一事实依据：`D:/study_ai/pi/packages/ai`。本工程：`D:/study_ai/mini-pi`。
> 目标：把「消息放进去 → 统一事件流出来 → 得到 `AssistantMessage`」这条协议跑通，
> 并提供一个完全可控的脚本化模型，供后续阶段测试使用。
>
> 2026-12-26 重建：删掉了上一版里没有任何生产调用方的 OpenAI 兼容适配器、SSE 解码、工具参数 JSON 解析
> 及其测试，只保留「类型契约 → 事件流 → 假模型」的最小闭环。
> 真实 provider 适配推迟到 M3（接入真实模型端点时作为独立一步补回）。完整裁剪过程见文末附录。

## 核心链路学习重点（先看这里）

> 这一节只回答「哪些是主链路的核心、哪些是辅助胶水」，便于按优先级读代码。
> 符号逐项对照见下一节「文件与函数对照」，逐行走查见「M1 功能的调用链路」。

### 核心文件 / 方法 / 结构（主链路必读）

| 文件 | 核心结构 / 方法 | 为什么是核心 |
|---|---|---|
| `packages/ai/src/types.ts` | `Message` 联合、`SystemMessage` / `UserMessage` / `AssistantMessage` / `ToolResultMessage`、`TextContent` / `ToolCall`、`Usage`、`Model`、`Context`、`StreamOptions`、`StreamFunction`、`AssistantMessageEvent` | 整个项目的消息协议与流事件协议，后面所有阶段都以这份契约为准 |
| `packages/ai/src/utils/event-stream.ts` | `EventStream<T, R>`（`push` / `end` / `result()` / `[Symbol.asyncIterator]`、内部 `FifoQueue`）；`AssistantMessageEventStream`（覆写 `push` / `end` 回填 `durationMs`、`isComplete` / `extractResult`）；`createAssistantMessageEventStream` | 把「生产者 push 事件、消费者 for-await 或 result()」统一起来的异步流设施；M2 的 `runAgentLoop` / `Agent` 复用同一份 |
| `packages/ai/src/providers/faux.ts` | `createFauxCore()`（返回 `stream` / `streamSimple` / `setResponses` / `state`）、`streamWithDeltas`、`fauxText` / `fauxToolCall` / `fauxAssistantMessage` | 唯一模型实现；`streamWithDeltas` 是「一条完整消息如何拆成协议事件」的活文档（`start → *_start → *_delta → *_end → done/error`） |

阅读顺序：`types.ts` 协议类型 → `event-stream.ts`（先 `EventStream` 再 `AssistantMessageEventStream`）→ `faux.ts` 的 `stream` → `streamWithDeltas`。

### 辅助 / 胶水代码（了解作用即可，不影响主流程理解）

| 文件 | 方法 / 符号 | 作用 |
|---|---|---|
| `packages/ai/src/providers/faux.ts`（其余） | `DEFAULT_MODEL`、`CHARS_PER_TOKEN`、`estimateTokens`、`assistantContentToText`、`toolResultToText`、`messageToText`、`withUsageEstimate`、`cloneMessage`、`normalizeFauxAssistantContent`、`splitIntoChunks`、`createErrorMessage`、`createAbortedMessage` | 测试脚本模型内部：usage 估算、文本抽取、每 4 字符分片、abort / 错误消息构造 |
| `packages/ai/src/utils/text.ts` | `contentText` | 从字符串或内容块数组拼出纯文本，供 transcript 与 usage 估算使用 |
| `packages/ai/src/index.ts` | 导出列表 | 包入口，仅 re-export |
| 测试 | `event-stream.test.ts` 的 `makeAssistant`、`faux.test.ts` 的 `collect` / `createFaux` | 测试夹具（自写） |

## 一、文件与函数对照（仅 M1 新增 / 修改）

> 图例：**同名** = 原项目有同名文件 / 符号；**收窄** = 同名但只保留当前阶段用到的字段或分支；
> **`[新增]`** = 原项目没有（本工程自写）。

### 1.1 工程与包文件

| 本工程文件 | 原项目对应 | 内容 | 状态 |
|---|---|---|---|
| `package.json`、`package-lock.json`、`tsconfig.json`、`vitest.config.ts`、`.gitignore` | 原仓库根配置面向完整生产工程 | M0：workspace、TS 严格配置、vitest | `[新增]`（本工程自建脚手架） |
| `ROADMAP.md`、`docs/stage-01-model-layer.md` | 无 | 路线图与阶段记录 | `[新增]` |
| `packages/ai/package.json` | `packages/ai/package.json` | `@mini-pi/ai` 包声明 | 重写（包名改为 `@mini-pi/ai`，依赖裁剪） |

### 1.2 源文件与函数

| 本工程文件 | 原项目对应文件 | 本工程符号 | 原项目对应 | 状态 |
|---|---|---|---|---|
| `packages/ai/src/types.ts` | 同名 | `StopReason`、`Api`、`TextContent`、`ToolCall`、`SystemMessage`、`UserMessage`、`AssistantMessage`、`ToolResultMessage`、`Message`、`Usage`、`Model`、`Context`、`StreamOptions`、`StreamFunction`、`AssistantMessageEvent` | 同名 | 同名，字段收窄 |
| 同上 | 同上 | `AssistantContentBlock` | 无（原项目直接写联合类型） | `[新增]` 本地类型别名 |
| `packages/ai/src/utils/event-stream.ts` | 同名 | `FifoQueue`（内部）、`EventStream`（`push`/`end`/`asyncIterator`/`result`）、`AssistantMessageEventStream`（`push`/`end`、`durationMs` 回填）、`createAssistantMessageEventStream` | 同名 | 同名，逻辑一致（仅中文注释） |
| `packages/ai/src/utils/text.ts` | 同名 | `contentText` | 同名 | 同名，收窄 |
| `packages/ai/src/providers/faux.ts` | 同名 | `FauxContentBlock`、`fauxText`、`fauxToolCall`、`normalizeFauxAssistantContent`、`fauxAssistantMessage`、`estimateTokens`、`assistantContentToText`、`toolResultToText`、`messageToText`、`withUsageEstimate`、`cloneMessage`、`createErrorMessage`、`createAbortedMessage`、`streamWithDeltas`、`createFauxCore`（返回 `stream`、`streamSimple`、`getModel`、`setResponses`、`state`） | 同名（`createFauxCore` / `fauxToolCall` 等签名有裁剪） | 同名，简化（`fauxToolCall` 的 id 改为必传；`createFauxCore` 无参） |
| 同上 | 同上 | `DEFAULT_MODEL`、`CHARS_PER_TOKEN`、`splitIntoChunks` | 无（原项目用 `DEFAULT_MODEL_ID/NAME/BASE_URL` 等常量与可配置的 `splitStringByTokenSize`） | `[新增]` 本地常量 / 分片函数 |
| `packages/ai/src/index.ts` | 同名 | 导出 `types`、`utils/event-stream`、`utils/text`、`providers/faux` | 同名 | 收窄导出列表（M1 阶段） |
| `packages/ai/test/event-stream.test.ts` | 同名 | 9 个用例；`makeAssistant` 本地辅助 | 同名文件、原用例集合更大 | 改写；`makeAssistant` `[新增]` |
| `packages/ai/test/faux.test.ts` | 无同名文件（原主题在 `faux-provider.test.ts`） | 6 个用例 + 本地 `collect`、`createFaux` 辅助 | 无 | `[新增]` 整个测试文件 |

### 1.3 本阶段没有移植的原项目代码

`packages/ai/src/cli.ts`（原项目为 provider OAuth 登录 CLI，依赖鉴权与 provider 注册表）、真实 provider 适配器 `api/openai-completions.ts`、`utils/sse.ts`、`utils/json-parse.ts`、`utils/identity.ts`、`utils/streaming-json.ts`、模型目录 / 鉴权 / 多厂商等全部未实现（适配器与解析在 M3 补回；阶段二、三只记录各自后续改动，不重复本节）。

## 二、本阶段实现的功能点

1. 统一消息类型与内容块（text / toolCall）及 `SystemMessage`、`UserMessage`、`AssistantMessage`、`ToolResultMessage`、`Usage`、`Model`、`Context`。
2. 统一流事件协议（`start` / `text_*` / `toolcall_*` / `done` / `error`）与 `StreamFunction`。
3. 通用 `EventStream`（队列与等待者衔接、异步迭代、`result()`）与 `AssistantMessageEventStream`（`done/error` 解析、`durationMs` 计时三条规则）。
4. 脚本化假模型：队列脚本、每 4 字符分片输出文本与工具调用参数、usage 估算、abort、空队列与脚本错误。

## 三、功能触发入口与命令

> M1 只有 `@mini-pi/ai` 库入口与 vitest 用例，没有 CLI、没有真实网络调用；本节给出每项功能的
> 调用入口与验证命令，命令都在仓库根目录 `D:/study_ai/mini-pi` 执行。

### 3.1 库入口速查

| 功能点 | 触发入口 | 说明 |
|---|---|---|
| 脚本化假模型 | `const faux = createFauxCore()`；`faux.setResponses([...])`；`faux.stream(faux.getModel(), normalizeContext({ messages }), { signal? })`（或 `faux.streamSimple`） | 同步返回 `AssistantMessageEventStream`；每次 `stream` 消耗队列一条响应（`faux.state.callCount` 计数）；队列为空返回 `No more faux responses queued` 错误事件。`stream` 的 context 是带品牌的 `TranscriptContext`，用 `normalizeContext` 生成（M2 起签名如此） |
| 构造脚本响应 | `fauxAssistantMessage(content, { stopReason?, errorMessage?, timestamp? })`；`content` 可用 `fauxText(text)`、`fauxToolCall(name, arguments, id)` 或数组 | 工具调用用 `{ stopReason: "toolUse" }` + `fauxToolCall`；错误响应用 `{ stopReason: "error", errorMessage }`；`aborted` 模拟中止 |
| 消费事件流 | `for await (const event of stream)` 逐条消费；或 `await stream.result()` 只等最终消息 | 终态只有 `done`（`reason: stop \| length \| toolUse`）或 `error`（`reason: error \| aborted`）；`result()` 与终态事件是同一个 `AssistantMessage` |
| 事件流基础设施 | `createAssistantMessageEventStream()`；或直接 `new EventStream(...)`（用法见 `packages/ai/test/event-stream.test.ts` 的 `makeAssistant`） | 手动 `push` / `end`，验证队列、等待者、`durationMs` 回填三条规则 |
| 中止 | `const controller = new AbortController()`；`controller.abort()`；把 `controller.signal` 作为第三个参数传入 `stream(..., { signal })` | 在下一个分片检查点产出 `error` 事件（`reason: "aborted"`），最终消息 `stopReason: "aborted"` |

最小调用示例（库调用，无 CLI）：

```ts
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxText,
	normalizeContext,
} from "@mini-pi/ai";

const faux = createFauxCore();
faux.setResponses([fauxAssistantMessage([fauxText("hello")])]);

const context = normalizeContext({
	messages: [{ role: "user", content: "hi", timestamp: 1 }],
});
const stream = faux.stream(faux.getModel(), context);
for await (const event of stream) console.log(event.type);
const final = await stream.result();
console.log(final.stopReason, faux.state.callCount);
```

### 3.2 测试 / 验证命令

| 目的 | 命令 |
|---|---|
| 类型检查 + 全量测试（本阶段为 2 个测试文件 15 个用例） | `npm run check` |
| 只做类型检查 | `npm run typecheck` |
| 只跑事件流用例 | `npx vitest run packages/ai/test/event-stream.test.ts` |
| 只跑假模型用例 | `npx vitest run packages/ai/test/faux.test.ts` |

> 本阶段没有启动 CLI 的命令（M1 明确不移植原仓库 `packages/ai/src/cli.ts` 的 OAuth 登录 CLI）；
> `npm run cli` 到 M3 才有。

## 四、M1 功能的调用链路

> 本阶段只引入「脚本化假模型 → 事件流 → 最终 `AssistantMessage`」这一条链路。
> 真实 provider（M3）与 transcript 归一化（M2）不在本阶段，下面只写 M1 自身机制；凡后续阶段改了签名的地方会单独注明。

### 4.1 准备脚本：从内容块到 `AssistantMessage`

```text
fauxText(text)                      → { type: "text", text }
fauxToolCall(name, args, id)        → { type: "toolCall", id, name, arguments }
fauxAssistantMessage(content, opts)
  → normalizeFauxAssistantContent
        string → [fauxText(string)]
        单个块 → [block]
        数组   → 原样
  → { role: "assistant", content, api/provider/model 取自 DEFAULT_MODEL, usage: DEFAULT_USAGE,
      stopReason: opts.stopReason ?? "stop", errorMessage?, timestamp: opts.timestamp ?? Date.now() }
createFauxCore()
  → 持有 pendingResponses 与 state.callCount，返回
    { api, provider, model, stream, streamSimple, getModel, state, setResponses }
setResponses(responses)             → 覆盖整个脚本队列
```

### 4.2 一次 `stream` 调用

```text
stream(requestModel, context, streamOptions)
  ├─ createAssistantMessageEventStream()        // 同步返回流对象，调用方可立即消费
  ├─ step = pendingResponses.shift(); state.callCount++
  └─ queueMicrotask(async () => { ... })         // 响应工作全部放到微任务
       ├─ step 不存在
       │    → createErrorMessage("No more faux responses queued", default api/provider, requestModel.id)
       │    → outer.push({ type: "error", reason: "error", error: message })
       │    → outer.end(message)
       └─ step 存在
            ├─ message = cloneMessage(step, DEFAULT_MODEL.api, DEFAULT_MODEL.provider, requestModel.id)
            │      // structuredClone 隔离脚本响应，避免本次流修改下次复用的模板
            ├─ message = withUsageEstimate(message, context)
            │      ├─ input  = estimateTokens(context.messages.map(m => `${m.role}:${messageToText(m)}`).join("\n\n"))
            │      │      messageToText: user/assistant/system/toolResult → contentText / assistantContentToText / toolResultToText
            │      ├─ output = estimateTokens(assistantContentToText(message.content))
            │      └─ estimateTokens(text) = ceil(text.length / CHARS_PER_TOKEN)（固定 4 字符 ≈ 1 token）
            └─ streamWithDeltas(outer, message, streamOptions?.signal)
```

`streamSimple` 只是 `stream` 的直通包装；M2 起 `context` 的类型从 `Context` 变为 `TranscriptContext`（M2 新增），逻辑不变。

### 4.3 `streamWithDeltas`：把一条完整消息拆成协议事件

```text
partial = { ...message, content: [], stopReason: "pending" }     // 边流边更新的载体
abort() = createAbortedMessage(partial) → push({type:"error", reason:"aborted", error}) → end(aborted)

1. signal?.aborted 已为 true → 直接 abort() 返回
2. push({ type: "start", partial: { ...partial } })
3. 按顺序遍历 message.content[index]：
   a. text 块
      - partial.content 追加空文本块
      - push text_start { contentIndex: index, partial }
      - splitIntoChunks(block.text)：每 4 字符一片（空文本得到 [""]）
          每片：检查 abort → (partial.content[index] as TextContent).text += chunk
                → push text_delta { contentIndex, delta: chunk, partial }
      - push text_end { contentIndex, content: block.text, partial }
   b. toolCall 块
      - partial.content 追加占位工具调用 { type:"toolCall", id, name, arguments: {} }
      - push toolcall_start { contentIndex: index, partial }
      - splitIntoChunks(JSON.stringify(block.arguments))
          每片：检查 abort → push toolcall_delta { contentIndex, delta: chunk, partial }
                // partial 里的 arguments 此时仍是 {}
      - 结束时把 partial.content[index].arguments 设为 block.arguments
      - push toolcall_end { contentIndex, toolCall: block, partial }
   c. 其他块（thinking）直接跳过
4. 收尾（stopReason 必须不是 pending，否则抛错由外层转成 error 事件）：
   - stopReason 为 error/aborted → push({ type:"error", reason, error: message }) → end(message)
   - 否则 → push({ type:"done", reason: stopReason, message }) → end(message)
```

外层 `queueMicrotask` 的 `try/catch` 会捕获 `streamWithDeltas` 抛出的错误：生成 `createErrorMessage`，`push error` 并 `end(message)`。每次 `push` 与 `end` 都会触发 `AssistantMessageEventStream` 的计时逻辑（`done/error` 或 `end(result)` 时回填 `durationMs`）。

### 4.4 事件流基础设施：`EventStream` / `AssistantMessageEventStream`

```text
调用方拿到流后：
  for await (const event of stream)    // 逐条消费事件
  或 await stream.result()             // 不消费事件，只等待最终结果
```

- **`EventStream.push(event)`**：流已结束时丢弃；若 `isComplete(event)` 为真，先置 `done = true` 并 `resolveFinalResult(extractResult(event))`；随后把事件交给最早的 waiter（`waiting.dequeue()`），没有 waiter 就进入 `queue`（`FifoQueue`）。
- **`EventStream.end(result?)`**：置 `done = true`；若传入 `result` 则解析最终结果；唤醒所有 waiter 并给它们 `{ done: true }`，让异步迭代正常退出。
- **`[Symbol.asyncIterator]`**：队列非空就 yield 出队事件；队列空且 `done` 就 return；否则挂一个 waiter 等到下一事件或结束。
- **`result()`**：返回在构造函数里创建的 `finalResultPromise`。
- **`AssistantMessageEventStream`** 的定制：
  - `isComplete`：`event.type === "done" || "error"`；`extractResult`：`done` 取 `event.message`，`error` 取 `event.error`（其余事件抛错）。
  - 构造时记录 `#startedAt = Date.now()` 与 `#startedAtMonotonic = performance.now()`。
  - 覆写 `push/end`：遇到最终消息时调用 `#time(message)`，仅在 `!done`、消息尚无 `durationMs`、且 `message.timestamp >= startedAt`（不是别处已开始、这里仅转发的消息）时，写入 `max(0, round(performance.now() - startedAtMonotonic))`。

### 4.5 事件协议与消费约定

```text
正常流：start → [ text_start → text_delta* → text_end | toolcall_start → toolcall_delta* → toolcall_end ]* → done
失败流：start → ... → error（abort 也走 error，reason=aborted）
```

- 终态只有 `done`（`reason` 为 `stop | length | toolUse`）或 `error`（`stopReason` 为 `error | aborted`）；`result()` 解析出的对象与最终事件携带的 `message` / `error` 是同一个引用。
- `text_delta` 只保证 `delta` 是新增片段；`toolcall_delta` 在 M1 仅提供 `JSON.stringify(arguments)` 的文本分片，真正的 `arguments` 在 `toolcall_end` 的 `toolCall` 上给出，`partial` 中在结束前保持 `{}`。
- 测试通过遍历流收集事件（`collect` 辅助）与 `await stream.result()` 断言终态；后续 M2 的 `streamAssistantResponse` 正是按上述事件顺序把它们转成 `AgentEvent`。

## 五、与原实现的差异（必须显式了解）

1. **只实现 `pi-ai` 的核心子集**：没有模型目录、`Models` / `createProvider`、鉴权与凭据存储、多厂商适配器、图片生成、分类器、`pi-models` 等。
2. **没有真实 provider 适配**：原仓库的 `api/openai-completions.ts`（fetch / SDK 请求、SSE 消费、wire 消息转换、finish_reason 映射、usage 读取）本阶段不实现；本阶段唯一的模型实现是 `faux`。适配器连同 SSE 解码、工具参数文本解析一起在 M3 第 8 步补回。
3. **没有 SSE 解码**：原仓库的 `SseDecoder` / `sseEvents`（以及 fetch 读 body 的封装）随适配器一起推迟到 M3。
4. **没有工具参数 JSON 解析与修复**：原 `parseToolCallArguments`、`repairJson`、`parseJsonWithRepair`、`partial-json` 流式前缀解析都没有；`faux` 直接产出 `arguments` 对象，`ToolCall` 上也没有 `argumentsError` 字段（M2 参数校验遇到非法参数时先作为校验错误处理）。
5. **没有 `TranscriptContext` 归一化**：原 provider 接收 `normalizeContext()` 产出的 `TranscriptContext`（systemPrompt 与 tools 折叠进首条 system 消息，后续 system 消息用 `sections` / `toolsAdded` / `toolsRemoved` 增量回放）。本阶段 `Context` 只有 `messages`，system 直接是一条 system 消息；归一化与增量回放留到 M4。
6. **没有 `transformMessages`**：原实现在发请求前做跨模型消息修复（thinking 签名降级、丢弃 error / aborted 回合、为没有结果的 toolCall 补合成结果、按模型重写 tool call id、图片降级）；本阶段不做。
7. **完全没有 thinking / reasoning**：没有 `ThinkingContent`、`thinking_*` 事件、`ThinkingLevel`、`reasoning` 字段。
8. **usage 与费用裁剪**：`Usage` 只有 `input` / `output` / `totalTokens`；没有缓存 token 拆分、reasoning token、`calculateCost` / 费率表 / OpenRouter 计费。
9. **`StreamOptions` 只有 `signal`**：没有 `apiKey`、`fetch`、`maxTokens`、`headers`、`temperature`、`toolChoice`、`onPayload` / `onResponse` / `onProviderStreamEvent`、`sessionId`。
10. **`Model` 只有 `id / name / api / provider`**：没有 `baseUrl`、`maxTokens`、`cost`、`contextWindow`、`input`、`reasoning`、`headers`、`compat`、`thinkingLevelMap` 等；`Api` 只有 `"faux" | (string & {})`。
11. **`Context` 只有 `messages`**：没有 `systemPrompt`、`tools` 字段；`Tool` 类型与工具声明发送也等 M3。
12. **消息类型精简**：`UserMessage.content` 只有 `string`（无文本块数组、无 `ImageContent`）；`ToolResultMessage` 没有 `details` / `durationMs`；没有 `DeferredHandle`、`NestedToolCalls`、`diagnostics`。
13. **`faux` 简化**：没有 `fauxProvider()`（依赖模型注册表）、没有动态响应工厂、没有 thinking、没有 `FauxModelDefinition` / `models` 数组（只建一个默认模型）；`getModel()` 不接受模型 id 查询；没有 `appendResponses` / `getPendingResponseCount`；`createFauxCore` 不接受自定义 api / provider；`fauxToolCall` 的 id 必传、不自动生成；分片固定每 4 字符一片（无 `tokenSize` 配置）；不模拟 prompt cache（input 直接按字符数 / 4 估算）、无 deferred 响应与 `tokensPerSecond` 限速；仅统计 `callCount`。
14. **错误信息未结构化**：没有原 `utils/error-body.ts` 的 `normalizeProviderError` / `formatProviderError`；假模型的错误只有 `errorMessage` 字符串。
15. **测试夹具自建**：`makeAssistant` 内联在 `event-stream.test.ts` 里，没有 mock fetch / SSE 响应体夹具（对应的适配器测试推迟到 M3）。
16. **没有离线演示 CLI**：原仓库 `packages/ai/src/cli.ts` 是 provider OAuth 登录 CLI（依赖鉴权与 provider 注册表），与 M1 核心链路无关，本阶段不移植；上一版自写的假模型事件流演示脚本已删除。

## 六、验收结果

- `npm run check`：`tsc --noEmit` 0 错误；vitest 2 个测试文件 15 个用例全部通过（event-stream 9、faux 6）。
- 不涉及网络与真实模型调用。

## 七、交给 M2（最小 Agent Loop）的接口说明

- 循环使用 `StreamFunction`：`streamFn(model, context, options) => AssistantMessageEventStream`；`options` 目前只有 `{ signal? }`。
- 终态只有两种：`done`（`stopReason` 为 `stop | length | toolUse`）或 `error`（`stopReason` 为 `error | aborted`）；`result()` 与终态事件里的消息是同一个对象。
- **`partial` 是实时引用**：`*_delta` / `toolcall_start` 事件里的 `partial` 会在后续变化，不要把它当快照长期保存。
- 工具调用参数在 `toolcall_end.toolCall.arguments` 给出（`faux` 里直接是完整对象）；一个 `AssistantMessage.content` 里可以同时有 text 和多个 toolCall。
- 测试用 `createFauxCore()` + `setResponses([...])`，脚本消息用 `fauxAssistantMessage([fauxText(...), fauxToolCall(name, args, id)], { stopReason: "toolUse" })`；分片固定每 4 字符一片，不需要真实网络。
- 循环如果是「有 toolResult 就继续下一轮」，直接用 `Context = { messages: [...历史, ...toolResult] }` 再次调用 `streamSimple` 即可；`faux` 的 usage 估算已经会统计 toolResult 消息。
- 等 M3 接入真实 provider 后，`Context` 会追加 `tools`，`StreamOptions` 会追加 `apiKey` / `fetch` / `maxTokens`，循环主体无需改动。

## 附录：重建时删掉的旧内容

上一版（含适配器）共 2516 行、41 个用例；重建时整文件删除：

| 文件 | 行数 | 删除原因 |
|---|---:|---|
| `src/api/openai-completions.ts` | 459 | 没有任何生产调用方（`cli` 与测试只用 `faux`）；M1 不接真实端点，推迟到 M3 |
| `test/openai-completions.test.ts` | 537 | 随适配器一起删除 |
| `src/utils/sse.ts` | 118 | 仅被适配器调用 |
| `test/sse.test.ts` | 78 | 仅测试 `SseDecoder` |
| `src/utils/json-parse.ts` | 30 | 仅被适配器调用 |
| `test/json-parse.test.ts` | 32 | 随 `json-parse` 一起删除 |
| `test/helpers.ts` | 31 | `makeModel` 只用于适配器测试，`makeAssistant` 内联回测试文件 |
| `docs/stage-01-model-layer.md`（旧版） | 130 | 按重建后的状态整篇重写 |

同时从 `types.ts` 去掉只服务适配器的字段：`baseUrl`、`maxTokens`、`apiKey`、`fetch`、`Tool`、`Context.systemPrompt`、`Context.tools`、`StreamOptions.maxTokens` 等，以及 `utils/text.ts` 的 `sanitizeSurrogates`（仅适配器调用）。
