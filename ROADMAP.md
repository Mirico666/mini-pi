# mini-pi 复现路线图（0 → 1 · 核心链路版）

> 唯一事实依据：`D:/study_ai/pi`。本路线图只覆盖「一条主线」，把原项目拆成可以一天消化多个的**微步骤**，每步都能单独运行、单独验收。
>
> 规则：
> 1. 每一步只引入**一个**新机制（约 1 个源码文件或 1 组测试），跑通验收再走下一步。
> 2. 每步写代码前先读原仓库对应文件/测试，写完全量中文注释。
> 3. 每完成一个里程碑，在 `docs/stage-0N-<name>.md` 写：新增/修改文件、新增函数、新增行为、**与原实现的差异**。
> 4. 测试一律用脚本化假模型（`faux`），不打真实 token；真实 endpoint 只做可选冒烟。
> 5. 不做 UI 美化、不做多厂商兼容、不做非主线；需要砍掉的地方必须写进差异文档。

## 核心链路（主线只服务这条链）

```text
用户输入
  → Message / Content 类型
  → 模型请求（SSE 流）
  → 统一事件流（text / toolCall delta）
  → AssistantMessage
  → 提取 toolCall → 执行工具（校验、错误边界）
  → ToolResultMessage 回填
  → 再请求 …… 直到没有 toolCall
  → Session JSONL 落盘（可 resume；分支/交互见 M6）
  → 上下文重建 → 压缩 / 重试 → 继续下一轮
```

## 里程碑总览

| 里程碑 | 主题 | 对应原仓库 | 微步骤数 |
|---|---|---|---|
| M0 | 工程脚手架 | 根 `package.json` / `tsconfig` / `vitest` | 3 |
| M1 | 模型层：消息类型 → 事件流 | `packages/ai` | 7 |
| M2 | 最小 Agent Loop | `packages/agent` | 9 |
| M3 | 最小编码 Agent 与工具 | `packages/coding-agent/src/core/tools` | 11 |
| M4 | 会话树与 JSONL 持久化 | `packages/coding-agent/src/core/session-manager.ts` | 9 |
| M5 | 上下文工程 | `docs/compaction.md`、`utils/retry` | 8 |
| M6 | 韧性、交互与扩展 | `agent-session.ts`、`extensions/` | 9 |

主线共 56 个微步骤。M7（tool-search / codemode / MCP / durable / chord / p4）**不属于 0→1 主线**，只在全部完成后按需选读。

---

## M0 工程脚手架（3 步）

- 0.1 建 npm workspaces：根 `package.json`、`tsconfig.json`、`vitest.config.ts`、`.gitignore`、`packages/ai/package.json`。
  - 验收：`npm install` 成功。
- 0.2 跑通空检查：`npm run typecheck`、`npm test`（无测试时 pytest 风格退出 0 或提示）。
  - 验收：两条命令不报环境错误。
- 0.3 建 `docs/` 与差异记录模板；确定「每步先读原文件再写」的工作方式。
  - 验收：能说出下一步要读的原文件路径。

## M1 模型层：消息类型 → 事件流（7 步，对应 `packages/ai` 核心子集）

本阶段只验证「消息放进去 → 统一事件流出来」的协议本身，模型实现用脚本化假模型 `faux`；
真实 provider 适配（OpenAI 兼容 fetch、SSE 解码、工具参数文本解析）推迟到 M3 接入真实模型端点时作为独立一步补上。

- 1.1 消息与内容块类型（`src/types.ts`）：`TextContent`、`ToolCall`、`SystemMessage`、`UserMessage`、`AssistantMessage`、`ToolResultMessage`、`Message`、`Usage`、`Model`、`Context`。
  - 验收：能构造含 text + toolCall 的 assistant 消息并通过类型检查。
- 1.2 事件契约（`src/types.ts`）：`StopReason`、`StreamOptions`、`StreamFunction`、`AssistantMessageEvent`（`start / text_* / toolcall_* / done / error`）。
  - 验收：类型层面可构造 `start → text_* → toolcall_* → done` 与 `error`。
- 1.3 事件流（`src/utils/event-stream.ts`）：`EventStream` 队列 + `push/end/result/asyncIterator`；`AssistantMessageEventStream` 的 `done/error` 解析与 `durationMs` 计时规则（含「timestamp 早于 stream 则不计时」）。
  - 验收：推送 N 条再 `end`，消费者按序拿到 N 条；计时三条规则各一个用例。
- 1.4 假模型 v1（`src/providers/faux.ts`）：`fauxAssistantMessage`、`fauxText`、`createFauxCore`、`getModel()`、`setResponses`、`streamSimple` 文本事件；固定每 4 字符一片；usage 按字符数 / 4 估算。
  - 验收：一条文本脚本产出 `start → text_start → text_delta+ → text_end → done`。
- 1.5 假模型 v2（同文件）：`fauxToolCall(name, args, id)` + `toolCall` 块（`toolcall_start/delta/end`）、abort → `error(reason=aborted)`、空队列 → `error`、脚本 error 消息。
  - 验收：text + toolCall 混合顺序正确；abort 后 `result()` 为 aborted 消息。
- 1.6 阶段文档 `docs/stage-01-model-layer.md`（文件/函数/差异）。

**M1 暂不做 / 推迟**：真实 provider 适配（OpenAI 兼容 fetch、SSE 解码、工具参数 JSON 解析）放到 M3；多厂商适配、模型目录/鉴权、`TranscriptContext` 与 system sections 回放、跨模型 `transformMessages`、`partial-json`、reasoning/thinking、费用与 usage 缓存拆分、`temperature` / `toolChoice`、hooks、prompt cache、OpenRouter 计费都不进主线。

## M2 最小 Agent Loop（9 步，对应 `packages/agent`）

> 实现说明：只保留 2.1–2.8 验收跑通必需的代码。`packages/agent/src/{types,agent-loop,agent,index}.ts`
> 从原仓库对应文件裁剪而来：预期内的 loop 主链路、工具批次与钩子按原函数体复制（只改导入路径/中文注释/
> 少量 `!`）；steering/followUp 队列、prepareRequest/prepareNextTurn/finishTurn/terminate、
> agentLoopContinue、runToolCall、prepareArguments、thinkingLevel/reasoning、identity、sessionId、
> 默认 streamFn（`stream-fn.ts`）、`reset`/`waitForIdle` 等当前无调用方的机制已删除并挂到 M6/非主线；
> `agentLoop` 的 `EventStream` 包装与 `validateToolCall` 也按纯主流程收窄删除（测试直接用 `runAgentLoop`）；
> `proxy.ts` 未移植。被删清单与差异见 `docs/stage-02-agent-loop.md`。

- 2.1 `AgentTool` 接口 + `validateToolArguments`（JSON Schema 子集）+ `echo` 玩具工具。
  - 验收：合法参数通过；缺必填/类型错返回可读错误。
- 2.2 Loop v0：`runAgentLoop` 单轮无工具（system + user → streamFn → 收集 assistant → 结束事件）。
  - 验收：事件顺序 `agent_start → turn_start → message_* → turn_end → agent_end`。
- 2.3 单轮工具执行：提取 toolCall → 校验 → `execute` → 追加 `toolResult`。
  - 验收：工具收到正确参数；结果进入 messages。
- 2.4 多轮续跑：有 toolResult 就继续下一轮请求，直到本轮没有 toolCall（原仓库无 `maxTurns`）。
  - 验收：脚本化「要工具 → 最终回答」两轮跑通。
- 2.5 并行工具批次与 `executionMode: "sequential"`：结果按请求顺序回填。
  - 验收：两个慢工具并发总耗时小于串行；带 sequential 时严格串行。
- 2.6 错误边界：未知工具、参数非法、工具抛错、结果 `isError`、`stopReason=length` 的截断调用全部判失败、abort 中止。
  - 验收：每类错误都变 toolResult 而不是崩溃，且循环终止。
- 2.7 `beforeToolCall` / `afterToolCall` 钩子：拦截给原因、改写结果。
  - 验收：拦截后工具未执行；改写后的 content 出现在结果里。
- 2.8 `Agent` 薄封装：`prompt`、`abort`、`subscribe`、`state.messages`。
  - 验收：连续两次 prompt 状态递增；订阅能收到全部事件。
- 2.9 阶段文档 `docs/stage-02-agent-loop.md`（文件/函数/差异）。

## M3 最小编码 Agent 与工具（11 步，对应 `packages/coding-agent/src/core/tools`）

> 实现说明：只保留 3.1–3.10 验收跑通必需的代码。`truncate` / `path-utils` / `file-mutation-queue` /
> `output-accumulator` / `edit-diff` / `read` / `write` / `edit` / `bash` 及
> `utils/{paths,child-process,output-files,shell}` 按原仓库函数体复制（改导入、中文注释、少量 `!`），
> 同时删掉当前验收无调用方的机制：UI renderer、图片读取、扩展上下文与 `*Operations`/`*ToolOptions` 注入、
> `structuredContent`、shell 工具工厂、edit 模糊匹配/Unicode 归一化/
> BOM+CRLF 保留/unified patch/`prepareArguments` 兼容、system prompt 的自定义段与 contextFiles、
> OpenAI 的 toolChoice/temperature/headers/streaming-json 与扩展回调、cross-spawn/partial-json 依赖等；
> 推迟项与差异逐条见 `docs/stage-03-coding-agent.md`。纯主流程收窄时又删除了 CLI 未注册的
> ls/find/grep 工具、`tools-manager.ts` 与 `search`/`grep` 测试，统一推迟到 M6。

- 3.1 工具注册表 + system prompt 组装（角色、cwd、工具清单）+ `createCodingTools`。
- 3.2 输出截断：`truncateHead` / `truncateTail` + 行号格式化。
- 3.3 `read`：offset/limit、长行截断、二进制检测、文件不存在报错。
- 3.4 `write`：自动建目录、覆盖写入、返回写入字节数。
- 3.5 `edit`：精确字符串唯一替换；0 次/多次匹配报错；返回 diff 摘要。
- 3.6 `bash`：cwd、超时、abort 杀进程、stdout/stderr/exitCode、输出截断。
- 3.7 `ls` / `find` / `grep`：**推迟到 M6**（纯主流程收窄时删除这三个工具、`tools-manager.ts` 及 `search` / `grep` 测试）。
- 3.8 OpenAI 兼容适配器：`src/utils/sse.ts`（`SseDecoder` + `sseEvents`）、工具参数 JSON 解析、fetch 请求体构造（含 `tools` / `maxTokens` / `apiKey`）、`delta.content` 与 `delta.tool_calls` 归一化成统一事件；用 mock fetch 覆盖文本流、工具调用分片、错误与 abort。
- 3.9 print 模式 CLI：读配置（baseUrl/apiKey/model）→ 组装工具 → 跑 loop → 输出文本或 JSON 事件流。
- 3.10 端到端验收（假模型脚本驱动）：bash 跑测试失败 → read 定位 → edit 修复 → 再跑测试通过。
- 3.11 阶段文档 `docs/stage-03-coding-agent.md`。

## M4 会话树与 JSONL 持久化（9 步）

> 实现说明：只保留 4.1–4.6 的 CLI 主流程必需代码（4.7 分支与 4.8 非对话条目推迟到 M6）。`core/session-manager.ts`
> 按原仓库核心设计（append-only JSONL 树、id/parentId、leaf、懒落盘、按路径还原上下文）实现，并收窄到
> 只保留 `message` 条目与 CLI 主流程用到的公开方法：`create` / `open` / `continueRecent` / `getCwd` / `appendMessage` /
> `buildSessionContext`（内部经 `getEntries`），以及内部写入/读取链路。原文的 usage / custom / label / session_info 条目、
> 树与分支 API（`getTree` / `getChildren` / `branch` / `resetLeaf` / `createBranchedSession`）、`inMemory`、
> `NewSessionOptions` / `assertValidSessionId`、旧版本迁移、`SessionProjection` / `context_edit`、
> `list` / `listAll` / `findById` / `forkFrom`、header 分块扫描上限等未移植（M5/M6 或按需）。
> `config.ts` 补 `getAgentDir`（支持 `PI_CODING_AGENT_DIR`），`utils/paths.ts` 补 `pathsEqual`，
> `packages/ai` 新增 `utils/uuid.ts`（`uuidv7`）。`cli.ts` 接入最小持久化并新增 `--continue` / `--resume <file>`；
> 详细文件/函数/差异与简化点见 `docs/stage-04-session.md`。

- 4.1 条目类型：header、entry 基类（id/parentId/timestamp/type）、message 条目（`session_info` / `label` / `custom` 推迟到 M6）。
- 4.2 `SessionManager` 写：目录/文件名规则、append、维护当前叶子。
- 4.3 读与建树：加载 JSONL → 父子树 → 定位叶子 → 根到叶路径。
- 4.4 `buildSessionContext`：只把路径上的对话消息还原为模型 messages。
- 4.5 system 增量：`sections`、`toolsAdded/toolsRemoved` 的写入与 replay。
- 4.6 `--continue` / `--resume`：重启进程恢复最后一个叶子并继续。
- 4.7 分支：`/tree`、`/fork`、`/clone`、切换叶子不影响另一条分支——**推迟到 M6**（纯主流程收窄时删除树/分支底层 API 与测试；交互命令 UI 见 6.5）。
- 4.8 非对话条目（label/usage/custom/session_info）落盘但不进入模型上下文——**推迟到 M6**；当前验收 resume 后上下文完全一致。
- 4.9 阶段文档 `docs/stage-04-session.md`。

## M5 上下文工程（8 步）

> 实现说明：只保留 5.1–5.6、5.8 验收跑通必需的代码（5.7 分支摘要推迟到 M6 6.5，文件追踪随 5.4 已实现）。
> `packages/ai` 新增 `utils/{retry,overflow,provider-retry}.ts`（错误分类 / 溢出识别 / fetch 层重试），
> `openai-completions.ts` 接入 `retryProviderRequest`；`packages/agent` 补回 `runAgentLoopContinue` 与
> `Agent.continue()`；`coding-agent` 新增 `core/messages.ts`（`convertToLlm`）、`core/compaction/{utils,compaction}.ts`
> （切点、token 估算、摘要生成、文件追踪）与 `core/agent-session.ts`（会话循环：持久化 / 重试 / 溢出恢复 /
> 阈值与手动压缩）；`session-manager.ts` 补回 `CompactionEntry`、`ContextEditEntry`（仅省略语义）、
> `buildSessionProjection` 与 compaction 感知的 `buildSessionContext`；`cli.ts` 改用 `AgentSession` 并新增
> `--compact`。收窄掉的机制（扩展钩子、steering / followUp 队列、`_failedResponse`、`context_edit` 替换语义、
> `branch_summary`、`settings.json` 读取、`prepareNextTurn` 轮内检查等）与逐条差异见 `docs/stage-05-context.md`。

- 5.1 `convertToLlm` 纯函数（AgentMessage → 模型 Message）+ 过滤规则。
- 5.2 错误分类与退避重试（429/5xx/网络；429 读 Retry-After；auth 不重试；abort 可中断）。
- 5.3 上下文溢出识别与「length 截断」区分。
- 5.4 手动压缩 `/compact`：切点规则（不拆 user 回合）→ 摘要提示 → 写 `compaction` 条目（补回 `CompactionEntry` / `appendCompaction` / compaction-aware `buildContextEntries`）。
- 5.5 重建上下文：摘要 + `firstKeptEntryId` 之后的尾部消息（补 `buildSessionProjection` 与 `SessionContext.thinkingLevel/model`）。
- 5.6 自动压缩：接近阈值触发；溢出后先压缩再重试；压缩失败回退且防死循环。
- 5.7（可选）分支摘要与文件追踪——**分支摘要推迟到 M6 6.5**；文件追踪（`readFiles` / `modifiedFiles`）已在 5.4 实现。
- 5.8 阶段文档 `docs/stage-05-context.md`。

## M6 韧性、交互与扩展（9 步）

- 6.1 队列语义：在 `packages/agent` 补回 M2 裁剪掉的 `steer` / `followUp` 队列（`PendingMessageQueue`、`steeringMode` / `followUpMode` 的 `all` 与 `one-at-a-time`），并在 AgentSession 接入。
- 6.2 运行中继续输入：自动入队、`clearQueue`、`waitForIdle`。
- 6.3 abort 一致性：流式/工具/压缩中中断，历史仍是合法消息序列（流式/工具/未执行调用已覆盖，补压缩中断）。
- 6.4 turn 钩子：补回 M2 裁剪掉的 `prepareRequest` / `prepareNextTurn` / `finishTurn` / `terminate`：`turn_end` 可提前结束、`prepareNextTurn` 可换模型；同时补回 M5 推迟的 `prepareNextTurn` 轮内阈值压缩检查。
- 6.5 最小交互 CLI：readline 输入、Ctrl+C 中断、`/exit`、`/compact`、`/tree`、`/fork`、`/clone`、`--resume` 无参 session 选择器；同时补回 M4 推迟的非对话条目（usage/custom/label/session_info）、树与分支底层 API（`getTree` / `branch` / `resetLeaf` / `createBranchedSession` / `inMemory`）、M3 推迟的 `ls` / `find` / `grep` 工具与 `tools-manager.ts`，以及 M5 5.7 推迟的分支摘要（`branch_summary` 条目 / `branchWithSummary` / `BRANCH_SUMMARY_PROMPT`）与 `context_edit` 的替换语义。
- 6.6 扩展宿主：加载本地扩展模块、`pi.on`、`registerTool`、`registerCommand`、错误隔离与 dispose（按需补回 M2/M3 裁剪掉的 `ExtensionContext`、`prepareArguments`、`outputSchema`/`structuredContent`）。
- 6.7 事件闭环：`input → context → before_provider_request → tool_call → tool_result → session_before_compact → agent_settled`。
- 6.8 资源：斜杠命令、prompt templates、skills 渐进披露（`/skill:name`）、可信项目资源。
- 6.9 阶段文档 `docs/stage-06-resilience.md`。

## M7 非主线（可选，不进入 0→1）

按兴趣单点阅读/实现，不承诺顺序：tool-search 按需暴露、codemode（QuickJS 沙箱嵌套工具调用）、MCP 客户端、RPC 模式、`pi-durable` 任务检查点、`pi-chord` 对象契约、`apps/p4` 插件应用。

## 当前进度

- [x] M0 0.1–0.3
- [x] M1 1.1–1.6
- [x] M2 2.1–2.9（见 `docs/stage-02-agent-loop.md`）
- [x] M3 3.1–3.11（见 `docs/stage-03-coding-agent.md`）
- [x] M4 4.1–4.9（见 `docs/stage-04-session.md`）
- [x] M5 5.1–5.6、5.8（见 `docs/stage-05-context.md`；5.7 分支摘要推迟到 M6 6.5，文件追踪已实现）
