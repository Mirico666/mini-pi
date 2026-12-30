# 阶段五：上下文工程（M5，对应原仓库 `packages/ai/src/utils/{retry,overflow,provider-retry}.ts`、`packages/coding-agent/src/core/{messages,compaction/*,session-manager,agent-session}.ts`）

> 唯一事实依据：`D:/study_ai/pi`。
> 原则：只保留 CLI 主流程（`cli.ts` 的 `prompt` / `--compact`）实际走到的代码；重试、溢出识别、压缩、
> 上下文投影与 `AgentSession` 会话循环的设计与公开接口按原仓库实现，当前走不到的机制（分支摘要、
> context_edit 替换语义、thinkingLevel/model 变更条目、扩展钩子等）推迟到 M6（详见「与原实现的差异」
> 与「遗留到后续阶段」）。

## 核心链路学习重点（先看这里）

> 这一节只回答「哪些是主链路的核心、哪些是辅助胶水」，便于按优先级读代码。
> 符号逐项对照见下一节，逐行走查见「M5 新增功能的调用链路」。

### 核心文件 / 方法 / 结构（主链路必读）

| 文件 | 核心结构 / 方法 | 为什么是核心 |
|---|---|---|
| `packages/ai/src/utils/retry.ts` | `RetryPolicy`、`retryDelayMs`、`retryAssistantCall`、`isRetryableAssistantError` | assistant 调用级重试：按错误文本区分瞬态 / 确定性错误，指数退避有上限且可被 abort 中断 |
| `packages/ai/src/utils/overflow.ts` | `isContextOverflow`、`isRecoverableLength` | 三种溢出信号（报错 / 静默 / length 截断）与「正常 length 截断」的区分，是自动压缩的触发依据 |
| `packages/ai/src/utils/provider-retry.ts` | `retryProviderRequest` | provider 请求级重试：按 HTTP 状态码与 `Retry-After` 重试 fetch；abort 可中断 |
| `packages/coding-agent/src/core/messages.ts` | `convertToLlm`、`CompactionSummaryMessage`、`createCompactionSummaryMessage`、`COMPACTION_SUMMARY_PREFIX/SUFFIX` | AgentMessage（含会话专用角色）到模型 `Message` 的转换：压缩摘要变成带前缀后缀的 user 消息 |
| `packages/coding-agent/src/core/compaction/utils.ts` | `extractFileOpsFromMessage`、`computeFileLists`、`formatFileOperations`、`serializeConversation`、`SUMMARIZATION_SYSTEM_PROMPT` | 摘要输入序列化（剥 thinking、截断超长工具结果）与读写文件追踪 |
| `packages/coding-agent/src/core/compaction/compaction.ts` | `prepareCompaction`、`estimateContextTokens`、`shouldCompact`、`compact`；内部 `findProjectedCutPoint`、`estimateProjectedContextTokens`、`generateSummary`、`completeSummarization` | 压缩的全部纯逻辑：切点选择、token 估算、拆分 turn、摘要生成与文件列表拼接 |
| `packages/coding-agent/src/core/session-manager.ts` | `CompactionEntry`、`ContextEditEntry`、`getLatestCompactionEntry`、`sessionEntryToContextMessages`、`buildContextEntries`、`buildSessionProjection`、`buildSessionContext`、`SessionManager.appendCompaction` / `appendContextEdit` / `getBranch` | 压缩 / 省略条目落盘与 compaction 感知的上下文重建（最新摘要排最前 + 保留区 + 之后条目） |
| `packages/coding-agent/src/core/agent-session.ts` | `AgentSession`：`prompt` / `compact` / `abort`、`_handleAgentEvent`、`_handlePostAgentRun`、`_checkCompaction`、`_runAutoCompaction`、`_refreshFinalizedContext`、`_omitRecoveryAttempt`、`_prepareRetry` | 会话循环总调度：消息落盘、重试、溢出恢复、阈值压缩、手动压缩、上下文刷新 |
| `packages/coding-agent/src/cli.ts` | `--compact`、`AgentSession` 订阅（`compaction_end` / `auto_retry_start` 提示）、`convertToLlm` 注入 | 把 M5 能力接入 print CLI 的唯一入口 |

阅读顺序：`messages.ts`（convertToLlm）→ `retry.ts` / `overflow.ts` / `provider-retry.ts`（分类与重试规则）→ `compaction/utils.ts` → `compaction/compaction.ts`（切点、估算、摘要）→ `session-manager.ts`（compaction / context_edit 条目与投影）→ `agent-session.ts`（把上述串成循环）→ `cli.ts`。

### 辅助 / 胶水代码（了解作用即可，不影响主流程理解）

| 文件 | 方法 / 符号 | 作用 |
|---|---|---|
| `packages/ai/src/utils/retry.ts` | `buildProviderErrorPattern`、`NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`、`RETRYABLE_PROVIDER_ERROR_PATTERN`、`sleep`、`RetrySleepAbortError` | 错误文本正则表与可中断等待 |
| `packages/ai/src/utils/overflow.ts` | `OVERFLOW_PATTERNS`、`CEREBRAS_BODYLESS_OVERFLOW_PATTERN`、`NON_OVERFLOW_PATTERNS` | 各家供应商的溢出 / 非溢出措辞表 |
| `packages/ai/src/utils/provider-retry.ts` | `ProviderRetryOptions`、`ProviderError`、`isProviderError`、`isRetryableProviderError`、`validateServerRetryDelayMs`、`getRetryDelayMs`、`abortableSleep`、`createAbortError` | 状态码分类、服务端延迟校验、退避计算 |
| `packages/coding-agent/src/core/compaction/utils.ts` | `FileOperations`、`createFileOps`、`addFileOp`、`truncateForSummary`、`TOOL_RESULT_MAX_CHARS` | 文件集合、截断工具结果（2000 字符） |
| `packages/coding-agent/src/core/compaction/compaction.ts` | `CompactionDetails`、`CompactionResult`、`CompactionSettings`、`DEFAULT_COMPACTION_SETTINGS`、`calculateContextTokens`、`ContextUsageEstimate`、`CutPointResult`、`CompactionPreparation`；内部 `getAssistantUsage`、`getLastAssistantUsageInfo`、`estimateTokens`、`estimateTextAndImageContentChars`、`ESTIMATED_IMAGE_CHARS`、`isCutPointMessage`、`isTurnStartMessage`、`isProjectedTurnStart`、`findProjectedTurnStartIndex`、`getMessagesFromProjectedEntryForCompaction`、`extractFileOperations`、`SUMMARIZATION_PROMPT`、`UPDATE_SUMMARIZATION_INSTRUCTIONS`、`UPDATE_SUMMARIZATION_PROMPT`、`TURN_PREFIX_SUMMARIZATION_PROMPT`、`getSummarizationFailure`、`generateTurnPrefixSummary` | token 估算、切点辅助、三套摘要提示词 |
| `packages/coding-agent/src/core/session-manager.ts` | `getSessionContextSettings`、`ProjectedSessionEntry`、`SessionProjection`、`SessionContext.model` | 从路径还原最近模型、携带来源条目的投影 |
| `packages/coding-agent/src/core/agent-session.ts` | `CompactionReason`、`AgentSessionEvent`、`AgentSessionEventListener`、`AgentSessionOptions`、`DEFAULT_RETRY_POLICY`、`sleep`、`_willRetryAfterAgentEnd`、`_isRetryableError`、`_isSameModel`、`_finishCancelledRetry`、`_findPersistedMessageEntryId`、`_runDefaultCompaction`、`_findLastAssistantMessage`、`_emit` | 事件类型、重试 / 压缩分支的辅助方法 |
| 测试 | `agent-session.test.ts` 的 `createTestSession`、`requestText`、`entriesSummary`、`textOf`；`compaction.test.ts` 的 `user` / `assistant` / `projectionOf` 等夹具 | 自写测试夹具 |

## 一、本阶段做了什么（5.1–5.6、5.8；5.7 分支摘要推迟）

| 步骤 | 内容 | 落地位置 | 验收结果 |
|---|---|---|---|
| 5.1 | `convertToLlm`：`compactionSummary` 转成带 `COMPACTION_SUMMARY_PREFIX` / `SUFFIX` 的 user 消息，其余原生角色原样透传，未知角色过滤 | `core/messages.ts`、`cli.ts` 注入 Agent | `messages.test.ts` 通过；阈值压缩后下一轮请求文本出现摘要前后缀（`agent-session.test.ts`） |
| 5.2 | 错误分类与退避重试：assistant 调用级 `retryAssistantCall` + provider 请求级 `retryProviderRequest`；`AgentSession` 运行结束后按策略 `agent.continue()`，失败尝试写 `context_edit` 省略 | `ai/utils/retry.ts`、`provider-retry.ts`、`openai-completions.ts`、`agent-loop.ts` / `agent.ts`（continue）、`agent-session.ts` | `retry.test.ts`(6)、`provider-retry.test.ts`(6)、`openai-completions.test.ts` +1；`agent.test.ts` 的 continue 用例；`agent-session.test.ts` 的重试用例（退避后成功 / 次数耗尽 / 401 不重试） |
| 5.3 | 溢出识别：报错文本匹配、静默溢出（`input + cacheRead > contextWindow`）、length 截断型溢出；`isRecoverableLength` 区分正常截断 | `ai/utils/overflow.ts`、`agent-session.ts` | `overflow.test.ts`(4)；溢出恢复用例 |
| 5.4 | 手动压缩 `--compact [instructions]`：切点规则（不切 toolResult、拆 turn 时分离前缀）、摘要提示（首次 / 增量 / turn 前缀）、写 `compaction` 条目（带 `systemMessage`、`details`）、文件追踪（`readFiles` / `modifiedFiles`） | `compaction/utils.ts`、`compaction/compaction.ts`、`session-manager.ts`（`CompactionEntry` / `appendCompaction`）、`cli.ts`、`agent-session.ts` 的 `compact()` | `compaction.test.ts`(10)；`session-manager.test.ts` +3；CLI 冒烟 `--resume <file> --compact` 输出摘要并落盘 compaction 条目 |
| 5.5 | 重建上下文：`buildContextEntries` 把最新 compaction 排最前，接 `firstKeptEntryId` 起的保留条目（跳过保留区旧 system）与 compaction 之后条目；`buildSessionProjection` 额外应用 `context_edit` 省略并携带来源；`SessionContext` 增加 `model`；压缩 / 省略后刷新 `agent.state.messages` | `session-manager.ts`、`agent-session.ts` 的 `_refreshFinalizedContext`、`cli.ts` | 恢复后 `buildSessionContext().messages` 为 `system + compactionSummary + 保留尾部`；下一轮请求使用摘要上下文 |
| 5.6 | 自动压缩：`shouldCompact`（`contextTokens > contextWindow - reserveTokens`）触发 threshold 压缩；溢出时先省略失败尝试、压缩后再 `agent.continue()` 重试；`overflowRecoveryAttempted` 只允许一次恢复；压缩失败发出 `compaction_end` 错误并停止，不写 compaction | `agent-session.ts`（`_handlePostAgentRun` / `_checkCompaction` / `_runAutoCompaction`） | `agent-session.test.ts`：阈值压缩、溢出恢复（成功 / 二次溢出立即失败 / 摘要失败回退） |
| 5.7 | 分支摘要与文件追踪 | — | 文件追踪随 5.4 实现；`branch_summary` 条目与分支摘要生成 **推迟到 M6 6.5**（依赖树 / 分支 API） |
| 5.8 | 阶段文档 `docs/stage-05-context.md` | 本文档 | — |

验证命令：`npm run check` → 21 个测试文件、136 个用例全部通过（M5 新增 6 个测试文件共 32 个用例：`ai` 16 + `coding-agent` 16；既有文件新增 6 个：`session-manager` +3，`agent` / `truncate` / `openai-completions` 各 +1）。

CLI 冒烟（临时 mock OpenAI 服务，不提交脚本；模型默认 `contextWindow: 128000 / maxTokens: 16384`，默认压缩设置为
`keepRecentTokens: 20000 / reserveTokens: 16384`）：
- 首次 prompt（mock 返回约 10 万字符文本）：输出正常，会话行为 `message(system), message(user), message(assistant)`。
- `--resume <file> --compact "keep key points"`：stderr 输出 `[compaction:manual] compacted (26007 tokens before)`；
  摘要因切点落在 assistant 中间按 split turn 合并（`No prior history.\n\n---\n\n**Turn Context (split turn):**\n\n...`）；
  文件中追加 `compaction` 条目，带 `systemMessage`、`firstKeptEntryId`、`tokensBefore`；摘要请求额外包含
  `Additional focus: keep key points`。
- `--resume <file> "follow up"`：下一次请求的消息为 `system → user(带压缩前后缀的摘要) → assistant(保留尾部) → user(follow up)`。

## 二、功能触发入口与命令

> M5 的能力都通过 `packages/coding-agent/src/cli.ts` 触发；下表列出每一项的触发入口 / 命令、自动触发条件
> 与观察方式。命令前缀统一为 `npx tsx packages/coding-agent/src/cli.ts`，需要 `OPENAI_API_KEY`（或
> `--api-key`）；会话文件目录默认 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 覆盖。

### 2.1 命令行参数速查

| 参数 | 作用 | 相关步骤 |
|---|---|---|
| `<prompt>` 位置参数（或 stdin） | 发送一次用户消息并跑完自动重试 / 自动压缩循环 | 5.1、5.2、5.3、5.5、5.6 |
| `--compact [instructions]` | 手动压缩当前会话，`instructions` 作为 `Additional focus:` 附在摘要提示词后 | 5.4 |
| `--resume <session.jsonl>` | 打开指定会话文件（按 compaction 投影重建上下文） | 5.4、5.5 |
| `--continue` | 恢复当前 cwd 最近的会话（同上） | 5.4、5.5 |
| `--json` | 逐行输出全部会话事件（`compaction_*` / `auto_retry_*` / 带 `willRetry` 的 `agent_end` 等） | 观察所有步骤 |
| `--model <id>` | 指定模型 id；缺省优先级 `--model` > 会话最后 assistant 的 `model` > `PI_MODEL` > `gpt-4o-mini` | 5.5 |
| `--base-url <url>` / `--api-key <key>` / `--cwd <dir>` / `--max-tokens <n>` | 供应商地址 / 密钥 / 工作目录 / 响应上限（M3 已有） | — |

常用命令示例：

```bash
# 普通对话（新建会话）
OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts "列出当前目录文件"

# 恢复指定会话后手动压缩（摘要输出到 stdout，提示输出到 stderr）
OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> --compact "保留 API 细节"

# 恢复同一个会话继续提问（验证压缩后的上下文重建：system + 摘要 + 保留尾部 + 新问题）
OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> "继续"

# 用 --json 观察压缩 / 重试 / willRetry 事件
OPENAI_API_KEY=... npx tsx packages/coding-agent/src/cli.ts --resume <session.jsonl> --json "继续"

# 指定本地兼容服务（如自建 mock）
OPENAI_API_KEY=test npx tsx packages/coding-agent/src/cli.ts --base-url http://127.0.0.1:PORT/v1 "你好"
```

### 2.2 各步骤的触发入口与观察方式

| 步骤 / 功能 | 触发入口（命令或自动条件） | 观察方式 |
|---|---|---|
| 5.1 `convertToLlm` | 无独立命令：`cli.ts` 构造 `Agent` 时注入 `convertToLlm`，所有 prompt 与摘要序列化都经过它 | 压缩后的会话再次 `--resume <file> "继续"`，请求上下文里摘要以带 `COMPACTION_SUMMARY_PREFIX` / `SUFFIX` 的 user 消息出现（见第一节「CLI 冒烟」） |
| 5.2 provider 请求级重试（`retryProviderRequest`） | **当前 CLI 未开启**：`StreamOptions.maxRetries` 默认 0，`cli.ts` 的 `streamFn` 未传该选项；库调用传 `stream(model, ctx, { maxRetries: N, maxRetryDelayMs? })`，或单测 `provider-retry.test.ts` / `openai-completions.test.ts` 直接验证 | 库调用传入 `maxRetries > 0` 后，可重试状态码（408/409/429/5xx / 无 status）按 `Retry-After` 或指数退避重发请求 |
| 5.2 assistant 调用级重试（会话循环） | 自动：`session.prompt(...)` 运行结束后最后一条 assistant 命中 `isRetryableAssistantError`（默认策略 `maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000`）；库调用可用 `AgentSessionOptions.retry` 覆盖 | 文本模式 stderr 输出 `[retry a/3] waiting Nms: <errorMessage>`；`--json` 输出 `auto_retry_start` / `auto_retry_end`（成功 `success:true`，耗尽 `success:false`）；会话文件出现被省略失败尝试的 `context_edit` 条目 |
| 5.2 摘要调用级重试 | 自动：`session.compact()` / 自动压缩生成摘要时，`completeSummarization` 的 `streamFn(...).result()` 外包 `retryAssistantCall(..., retryPolicy, signal)`，复用同一 `retry` 设置 | 摘要请求失败后若重试成功则无感；重试耗尽体现在 `compaction_end.errorMessage` |
| 5.3 溢出识别 | 自动：每次拿到 assistant 响应后由 `_checkCompaction` 调 `isContextOverflow` / `isRecoverableLength`；无独立命令 | 命中后进入 5.6 溢出恢复流程（见下两行）；`overflow.test.ts` 可单独验证三种溢出信号 |
| 5.4 手动压缩 | 命令：`--compact [instructions]`（通常配合 `--resume <file>` 或 `--continue`）；库入口：`AgentSession.compact(instructions?)` | 成功：stdout 打印摘要，stderr 打印 `[compaction:manual] compacted (N tokens before)`，会话文件追加 `type:"compaction"` 条目；`--json` 输出 `compaction_start` / `compaction_end`。连续压缩 / 会话太短会抛 `Already compacted` / `Nothing to compact (session too small)`，由 `main` 打印到 stderr 并退出 1 |
| 5.5 重建上下文 | 自动：打开 / 恢复会话时 `cli.ts` 调 `sessionManager.buildSessionContext()`；每次压缩或省略后由 `_refreshFinalizedContext` 刷新 `agent.state.messages` | 对已压缩会话执行 `--resume <file> "继续"`，下一轮请求为 `system → user(摘要) → 保留尾部 → 新问题`；省略场景见重试用例 |
| 5.6 阈值自动压缩 | 自动：`prompt()` 发送前（若已有 assistant）与运行结束后的 `_checkCompaction`，当 `contextTokens > contextWindow - reserveTokens` 时触发；CLI 模型固定 `contextWindow: 128000`、默认 `reserveTokens: 16384`，即用量超过 111616 tokens；库调用可用 `AgentSessionOptions.compaction` 调整 `enabled / reserveTokens / keepRecentTokens` | 文本模式 stderr 输出 `[compaction:threshold] compacted (N tokens before)`；`--json` 输出 `compaction_start{reason:"threshold"}` / `compaction_end{reason:"threshold", result, willRetry:false}` |
| 5.6 溢出恢复 | 自动：溢出响应且 `stopReason !== "stop"` 时省略失败尝试并 `_runAutoCompaction("overflow", true)`，随后 `agent.continue()` 重试；静默溢出（`stopReason === "stop"`）只压缩一次不重试 | stderr `[compaction:overflow] compacted (...)`（失败时为 `[compaction:overflow] Context overflow recovery failed...`）；同一用户输入只允许一次恢复，第二次溢出不发摘要请求、直接以错误事件结束并退出 1 |
| 5.7 分支摘要 | 未实现（推迟到 M6 6.5） | — |

> 自动触发项（5.2 / 5.3 / 5.5 / 5.6）不需要额外命令，任何一次 `<prompt>` 调用都会经过；要人工复现阈值压缩需让会话累计 token 超过 `contextWindow - reserveTokens`（或测试里用小的 `contextWindow` + `AgentSessionOptions.compaction` 覆盖）。`--compact` 与 `--json` 只改变“是否手动压缩”和“输出格式”，不改变触发逻辑。

## 三、文件与函数对照（仅 M5 新增 / 修改）

> 图例同阶段一。M1–M4 已列过的文件与符号不再重复，这里只列 M5 新增 / 修改内容。

### 3.1 新增文件

| 本工程文件 | 原项目对应 | 本工程符号 | 原项目对应 | 状态与差异 |
|---|---|---|---|---|
| `packages/ai/src/utils/retry.ts` | 同名 | `RetryPolicy`、`DEFAULT_MAX_AGENT_RETRY_DELAY_MS`、`retryDelayMs`、`retryAssistantCall`、`isRetryableAssistantError` | 同名 | 原样搬运（去 `RetryCallbacks`）；错误文本正则表保留，只补中文注释 |
| 同上 | 同上 | 内部：`buildProviderErrorPattern`、`NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`、`RETRYABLE_PROVIDER_ERROR_PATTERN`、`sleep`、`RetrySleepAbortError` | 同名 | 相同规则；`sleep` 用内部错误类型区分 abort 与其它异常 |
| `packages/ai/src/utils/overflow.ts` | 同名 | `isContextOverflow`、`isRecoverableLength`；内部 `OVERFLOW_PATTERNS`、`CEREBRAS_BODYLESS_OVERFLOW_PATTERN`、`NON_OVERFLOW_PATTERNS` | 同名 | 原样搬运；不导出仅测试用的 `getOverflowPatterns()` |
| `packages/ai/src/utils/provider-retry.ts` | 同名 | `retryProviderRequest`；内部 `ProviderRetryOptions`、`ProviderError`、`isProviderError`、`isRetryableProviderError`、`validateServerRetryDelayMs`、`getRetryDelayMs`、`abortableSleep`、`createAbortError`、`DEFAULT_MAX_RETRY_DELAY_MS` | 同名 | 保留重试规则与退避；去掉 `onErrorResponse` / `noRetryStatuses` |
| `packages/coding-agent/src/core/messages.ts` | 同名 | `COMPACTION_SUMMARY_PREFIX`、`COMPACTION_SUMMARY_SUFFIX`、`CompactionSummaryMessage`、`createCompactionSummaryMessage`、`convertToLlm` | 同名 | 只保留 `compactionSummary` 一种会话专用角色与 `convertToLlm`；其它自定义消息角色（`bashExecution` / `custom` / `branchSummary` 等）未移植 |
| `packages/coding-agent/src/core/compaction/utils.ts` | 同名 | `FileOperations`、`createFileOps`、`extractFileOpsFromMessage`、`computeFileLists`、`formatFileOperations`、`serializeConversation`、`SUMMARIZATION_SYSTEM_PROMPT`；内部 `addFileOp`、`truncateForSummary`、`TOOL_RESULT_MAX_CHARS` | 同名 | 收窄：只识别 `read` / `write` / `edit` 工具调用（无 nestedCalls / bash / grep 等）；其余函数原样 |
| `packages/coding-agent/src/core/compaction/compaction.ts` | 同名 | `CompactionDetails`、`CompactionResult`、`CompactionSettings`、`DEFAULT_COMPACTION_SETTINGS`、`calculateContextTokens`、`ContextUsageEstimate`、`estimateContextTokens`、`shouldCompact`、`CutPointResult`、`CompactionPreparation`、`prepareCompaction`、`compact` | 同名 | 原样搬运核心算法；`CompactionResult` 不含 `usage` / `estimatedTokensAfter`；不单测 `findCutPoint`（改为经 `prepareCompaction` 验证）；`estimateTokens` 只处理本项目消息角色 |
| 同上 | 同上 | 内部：`getAssistantUsage`、`getLastAssistantUsageInfo`、`estimateProjectedContextTokens`、`estimateTokens`、`estimateTextAndImageContentChars`、`ESTIMATED_IMAGE_CHARS`、`isCutPointMessage`、`isTurnStartMessage`、`isProjectedTurnStart`、`findProjectedTurnStartIndex`、`findProjectedCutPoint`、`getMessagesFromProjectedEntryForCompaction`、`extractFileOperations`、`SUMMARIZATION_PROMPT`、`UPDATE_SUMMARIZATION_INSTRUCTIONS`、`UPDATE_SUMMARIZATION_PROMPT`、`TURN_PREFIX_SUMMARIZATION_PROMPT`、`getSummarizationFailure`、`completeSummarization`、`generateSummary`、`generateTurnPrefixSummary` | 同名 | 原样摘取；`completeSummarization` 走 `normalizeContext` + `streamFn` + `retryAssistantCall`，不传 `reasoning` 等选项 |
| `packages/coding-agent/src/core/agent-session.ts` | 同名（原仓库 2000+ 行） | `CompactionReason`、`AgentSessionEvent`、`AgentSessionEventListener`、`AgentSessionOptions`、`AgentSession`：`subscribe`、`prompt`、`compact`、`abort`；内部 `_handleAgentEvent`、`_willRetryAfterAgentEnd`、`_handlePostAgentRun`、`_isRetryableError`、`_isSameModel`、`_prepareRetry`、`_finishCancelledRetry`、`_omitRecoveryAttempt`、`_findPersistedMessageEntryId`、`_checkCompaction`、`_runAutoCompaction`、`_runDefaultCompaction`、`_refreshFinalizedContext`、`_findLastAssistantMessage`、`_emit`、`DEFAULT_RETRY_POLICY`、`sleep` | 同名 | 收窄到一条主线：持久化 + 重试 + 溢出恢复 + 阈值 / 手动压缩；无扩展系统、无 steering/followUp 队列、无 `_failedResponse`、无 `prepareNextTurn` 轮内检查（见「与原实现的差异」） |
| `packages/ai/test/retry.test.ts` | 原仓库对应 `test/retry.test.ts` 中与 `retryAssistantCall` / `isRetryableAssistantError` / `retryDelayMs` 相关用例 | 6 个用例 | — | `[新增]` 按收窄后接口重写；不含 `RetryCallbacks` 相关断言 |
| `packages/ai/test/overflow.test.ts` | 原仓库 `test/overflow.test.ts` 子集 | 4 个用例 | — | `[新增]` 三种溢出信号 + recoverable length |
| `packages/ai/test/provider-retry.test.ts` | 原仓库 `test/provider-retry.test.ts` 子集 | 6 个用例 | — | `[新增]` 状态码 / `x-should-retry` / `Retry-After` / 上限 / abort |
| `packages/coding-agent/test/messages.test.ts` | 无同名单文件（从原仓库 messages 测试摘取） | 1 个用例 | — | `[新增]` `convertToLlm` 角色转换与过滤 |
| `packages/coding-agent/test/compaction.test.ts` | 原仓库 `test/compaction.test.ts` 子集 | 10 个用例 | — | `[新增]` token 估算 / 阈值、切点规则、增量压缩、`compact` 的 split turn / thinking / 截断 / 报错 |
| `packages/coding-agent/test/agent-session.test.ts` | 原仓库 `test/agent-session-compaction.test.ts`、`agent-session-retry.test.ts` 子集 | 5 个用例 | — | `[新增]` 手动压缩、阈值压缩、溢出恢复、重试、压缩失败回退 |

### 3.2 修改文件

| 本工程文件 | 原项目对应 | 本阶段修改内容 | 状态 |
|---|---|---|---|
| `packages/ai/src/types.ts` | 同名 | `StreamOptions` 增加 `maxRetries?`、`maxRetryDelayMs?` | provider 请求级重试配置 |
| `packages/ai/src/index.ts` | 同名 | 新增导出 `utils/retry.ts`、`utils/overflow.ts`、`utils/provider-retry.ts` | 收窄导出（M1–M4 子集基础上追加） |
| `packages/ai/src/api/openai-completions.ts` | 同名 | 新增 `ProviderRequestError`（带 status / headers）；fetch 调用包进 `retryProviderRequest(..., { maxRetries, maxRetryDelayMs, signal })`，非 ok 响应抛带状态码的错误，网络失败抛无 status 的错误 | 请求层接入重试；未实现 `onErrorResponse` / `noRetryStatuses` |
| `packages/ai/test/openai-completions.test.ts` | 原仓库同名子集 | 新增「HTTP 500 + maxRetries 按 Retry-After 重试后成功，401 不重试」用例（8 个用例） | `[新增]` 1 个用例 |
| `packages/agent/src/agent-loop.ts` | 同名 | 新增 `runAgentLoopContinue(context, config, emit, signal, streamFn)`：不添加新消息，直接进入 `runLoop`；空上下文与末条为 assistant 时报错 | 补回 M2 推迟的续跑入口 |
| `packages/agent/src/agent.ts` | 同名 | 新增 `continue()` 与内部 `runContinuation()`；`continue` 校验最后一条不是 assistant 且不是空上下文 | 补回 M2 推迟的 `continue`；仍无 `reset` / `waitForIdle` |
| `packages/agent/test/agent.test.ts` | 原仓库同名子集 | 新增「continue 从当前 transcript 续跑一轮；最后一条是 assistant 或上下文为空时拒绝」（10 个用例）；自定义 `convertToLlm` 测试改返回类型为 `Message[]` | +1 个用例 |
| `packages/coding-agent/src/core/session-manager.ts` | 同名 | 新增 `CompactionEntry`、`ContextEditEntry`、`ProjectedSessionEntry`、`SessionProjection`；`SessionEntry` 改为三者的联合；`SessionContext` 增加 `model`；新增 `getLatestCompactionEntry`、`getSessionContextSettings`、`buildSessionProjection`、`buildContextEntries`；`sessionEntryToContextMessages` 支持 compaction（回放 `systemMessage` + 摘要消息）与 context_edit（不产出消息）；`SessionManager` 新增 `appendCompaction`、`appendContextEdit`、`getBranch`、`buildSessionProjection`；`buildSessionContext` 改为返回 `{ messages, model }` | 补回 M4 推迟的压缩 / 投影；`context_edit` 只实现省略（`replacement: null`） |
| `packages/coding-agent/src/core/tools/truncate.ts` | 同名 | 补回 `sliceHead(text, maxUnits)`（不拆代理对）及 `isHighSurrogate` / `isLowSurrogate` | 补回 M3 删掉的函数，供摘要截断使用 |
| `packages/coding-agent/src/core/agent-session.ts` | 同名 | `[新增]` 见 3.1 | M5 新增核心文件 |
| `packages/coding-agent/src/cli.ts` | 原 print CLI | `PrintArgs` 增加 `compact`，`parseArgs` 增加 `--compact`，`model` 默认改为 `undefined`；无 prompt 且无 `--compact` 时打印用法；`streamFn` 透传 `maxTokens`；恢复上下文改用 `buildSessionContext()` 并把 `model` 作为默认模型 id；Agent 注入 `convertToLlm`；用 `new AgentSession({ agent, sessionManager })` 取代原先手写的初始 system 落盘与 `message_end` 持久化；订阅输出 `compaction_end` / `auto_retry_start` 提示；`--compact` 调 `session.compact(args.prompt \|\| undefined)` 并打印摘要 | 接入 M5 运行时 |
| `packages/coding-agent/src/index.ts` | 同名 | 新增导出 `core/agent-session.ts`、`core/compaction/compaction.ts`、`core/messages.ts` | 收窄导出 |
| `packages/coding-agent/test/session-manager.test.ts` | 原仓库对应子集 | `textOf` / 断言适配 `AgentMessage` 与 `SessionEntry` 联合；新增「M5 压缩条目与上下文省略（5.4 / 5.5）」describe（3 个用例：appendCompaction 写 systemMessage / details 落盘恢复、保留区间旧 compaction 投影为空、appendContextEdit 省略与恢复） | 10 → 13 个用例 |
| `packages/coding-agent/test/truncate.test.ts` | 原仓库对应子集 | 新增 `sliceHead` 不拆代理对的用例（8 个用例） | +1 个用例 |
| `packages/coding-agent/test/agent-tools.test.ts` | 原仓库对应子集 | `messageText` 参数类型改为 `AgentMessage`（`compactionSummary` 返回 `summary`） | 仅类型适配 |
| `packages/coding-agent/test/bash.test.ts` | 原仓库对应子集 | `afterEach` 的 `rm` 增加 `maxRetries` / `retryDelay`，规避 Windows 上被杀子进程延迟释放 cwd 导致的 EBUSY 偶发 | 测试稳定性，非功能改动 |

### 3.3 删除 / 简化说明（本阶段没有移植的原项目代码）

- **重试**：`RetryCallbacks`（`onRetry` 等回调；当前没有 UI 订阅方）、`retry-provider` 的 `onErrorResponse` / `noRetryStatuses`（适配器相关选项）、`classify` 独立函数。
- **溢出**：仅测试用的 `getOverflowPatterns` 导出；其它供应商（Bedrock / Gemini 等）专用判断若原表已有则保留为文本正则，未单独建模。
- **AgentSession**：扩展系统（`ExtensionRunner`、`session_before_compact` / `session_compact` / `agent_settled` 等事件）、`CompactionSummary` 生成中的扩展钩子、`_failedResponse` 与虚拟模型路由、`_assistantRetainedForExplicitRecovery` / `_assistantUsageMatchesProjection` 等编辑簿记、steering / followUp 队列与 `prompt()` 的排队语义、`waitForIdle` / `reset`、`prepareNextTurn` 的轮内阈值检查、`summarization_retry_*` 事件、`thinkingLevel` 管理与模型切换、`_isCompactionRetry` 等细微状态位、扩展 `AgentSessionEvent` 的 `message_update` 细化字段。`prompt()` 在运行中再次调用直接抛错（原仓库会自动入队）。
- **压缩**：`branch_summary` 分支摘要（`branchWithSummary` / `BRANCH_SUMMARY_PROMPT` / `BranchSummaryEntry`）；`CompactionResult` 的 `usage` / `estimatedTokensAfter`；`formatFileOperations` 的 bash 文件操作；`extractFileOpsFromMessage` 的 nested tool calls / 扩展消息类型；独立导出的 `findCutPoint`。
- **会话条目**：`BranchSummaryEntry`、`CustomMessageEntry`、`ThinkingLevelChangeEntry`、`ModelChangeEntry`、`CustomEntry`、`LabelEntry`、`UsageEntry`、`SessionInfoEntry`；`context_edit` 只保留 `replacement: null` 的省略语义，未实现替换文本 / 替换消息。
- **消息角色**：`BashExecutionMessage`、`CustomMessage`、`BranchSummaryMessage`、`CompactionSummary` 以外的自定义消息；`convertToLlm` 仅处理 `compactionSummary`。
- **设置**：`settings.json` 的压缩 / 重试配置读取、`thinkingLevel`、`model_overrides`；`DEFAULT_COMPACTION_SETTINGS` / `DEFAULT_RETRY_POLICY` 为内置默认值，测试与库调用通过 `AgentSessionOptions` 覆盖。
- **CLI**：交互式 `/compact` 命令、压缩时的 spinner / 扩展 UI、`--compact` 之外的手动上下文操作。

## 四、M5 新增功能的调用链路

> 只描述 M5 新增 / 改动的链路；`parseArgs → 工具 / system prompt → new Agent` 见阶段三，
> `SessionManager` 的 JSONL 读写见阶段四。

### 4.1 总览

```text
cli.ts main()
 ├─ 选择会话（M4 链路）→ sessionContext = sessionManager.buildSessionContext()
 ├─ modelId = --model ?? sessionContext.model?.modelId ?? PI_MODEL ?? "gpt-4o-mini"
 ├─ new Agent({ initialState.messages = sessionContext.messages, convertToLlm, streamFn })
 └─ new AgentSession({ agent, sessionManager })
      ├─ 订阅 Agent 事件 _handleAgentEvent
      └─ 新会话且首条为 system → sessionManager.appendMessage(system)

 --compact 分支：AgentSession.compact(instructions)
   → abort → prepareCompaction(getBranch(), settings)
   → _runDefaultCompaction → compact(...) → streamFn 摘要请求 → appendCompaction
   → _refreshFinalizedContext()

 普通分支：AgentSession.prompt(text)
   ├─ 发送前：_checkCompaction(最后一条 assistant, skipAbortedCheck=false)
   ├─ agent.prompt(text)
   └─ while (await _handlePostAgentRun()) await agent.continue()
        ├─ _isRetryableError(message) → _prepareRetry → 省略失败尝试 → sleep → true
        ├─ 重试耗尽 / 不可重试：发 auto_retry_end(success=false)
        └─ _checkCompaction(message)
             ├─ contextOverflow / recoverableLength → 省略 + _runAutoCompaction("overflow", willRetry)
             ├─ shouldCompact(...) → _runAutoCompaction("threshold", false)
             └─ 压缩成功 → appendCompaction → _refreshFinalizedContext → 返回 willRetry
```

### 4.2 手动压缩链路

1. `cli.ts` 的 `--compact` 调 `session.compact(prompt || undefined)`；`AgentSession.compact` 先 `abort()`（停掉运行 / 等待 / 自动压缩），再建 `manualCompactionAbortController` 并发 `compaction_start{reason:"manual"}`。
2. `const pathEntries = this.sessionManager.getBranch()` 取根→叶原始条目；`prepareCompaction(pathEntries, this.compactionSettings)` 准备压缩：
   - 路径末尾已是 `compaction` → 返回 `undefined`（`compact` 抛 `Already compacted`）；
   - `buildSessionProjection(pathEntries)` 得到投影条目；找到最新 compaction 作为增量起点 `boundaryStart`；
   - `findProjectedCutPoint` 从末尾向前累加估算 token，达到 `keepRecentTokens` 停在合法切点（`user` / `assistant` / `compactionSummary`，绝不切在 `toolResult`）；
   - 切点不是 turn 起始（`user` / `compactionSummary`）时，`findProjectedTurnStartIndex` 找到该 turn 的 `user` 起点，`isSplitTurn=true`；
   - `historyEnd = isSplitTurn ? turnStartIndex : firstKeptEntryIndex`，`messagesToSummarize` 为增量起点到 `historyEnd` 的消息（过滤 system / compaction / context_edit），`turnPrefixMessages` 为被切开那一轮里切点之前的消息；
   - 两者都为空 → 返回 `undefined`（`compact` 抛 `Nothing to compact (session too small)`）；
   - `extractFileOperations` 合并上次 compaction `details` 的文件与本次待摘要消息里的工具调用；`tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens`。
3. `_runDefaultCompaction` 通过 `agent.getApiKey(model.provider)` 取 key 后调 `compact(...)`：
   - 非拆分 turn：`generateSummary(messagesToSummarize, ..., previousSummary, customInstructions)`，有 `previousSummary` 用 `UPDATE_SUMMARIZATION_PROMPT`，否则 `SUMMARIZATION_PROMPT`；`customInstructions` 以 `\n\nAdditional focus: ...` 附在提示词后；
   - 拆分 turn：`historyText` 为前文摘要（`messagesToSummarize` 非空时先为它生成摘要，否则沿用 `previousSummary` 或 `"No prior history."`）＋ `generateTurnPrefixSummary(turnPrefixMessages)`（`TURN_PREFIX_SUMMARIZATION_PROMPT`），合并为 `${historyText}\n\n---\n\n**Turn Context (split turn):**\n\n${turnPrefixText}`；
   - 摘要输入经 `convertToLlm` + `serializeConversation` 序列化（剥 thinking，`toolResult` 超过 2000 字符用 `sliceHead` 截断并附 `[... N more characters truncated]`）；
   - 摘要请求为独立单条 user 消息（`SUMMARIZATION_SYSTEM_PROMPT` 作 system），`streamFn(...).result()` 外包 `retryAssistantCall(..., retryPolicy, signal)`；响应 `stopReason` 为 `error` / `length` 或含 `toolCall` 时抛错；
   - `compact` 末尾 `computeFileLists` + `formatFileOperations` 拼出 `<read-files>` / `<modified-files>` 标签文本，返回 `CompactionResult{summary, firstKeptEntryId, tokensBefore, details}`。
4. `sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details)`：`systemMessage = getCurrentSystemMessage(buildSessionProjection().messages)` 捕获边界处的完整 system 状态并覆写 timestamp，写入 `type:"compaction"` 条目（`parentId = leafId`）。
5. `_refreshFinalizedContext()` 把 `agent.state.messages` 设为最新 `buildSessionProjection().messages`；`compaction_end{reason:"manual", result, aborted:false, willRetry:false}`；CLI 打印摘要。
6. 失败路径：`prepareCompaction` 抛错 / 摘要失败 / 被中止 → `compaction_end{result: undefined, errorMessage?}`（中止时 `aborted:true` 且无 `errorMessage`）后重新抛出；不写 compaction 条目。

### 4.3 自动压缩链路（threshold / overflow）

1. `session.prompt(text)`：先查 `_findLastAssistantMessage()`，若有则 `_checkCompaction(lastAssistant, false)`（上一次运行遗留的 assistant 响应可能已跨过阈值或被中止）。随后 `agent.prompt(text)`，再循环 `while (await _handlePostAgentRun()) await agent.continue()`。
2. 事件监听 `_handleAgentEvent`：
   - `message_start` 且角色 `user` → 重置 `overflowRecoveryAttempted = false`；
   - `agent_end` → 转发时附带 `willRetry: _willRetryAfterAgentEnd(event)`（策略启用、`retryAttempt < maxRetries`、最后一条 assistant 命中 `_isRetryableError`）；
   - `message_end` → `sessionManager.appendMessage(event.message)`（仅 system / user / assistant / toolResult）；记录 `lastAssistantMessage`；成功响应（`stopReason` 非 error / length）重置 `overflowRecoveryAttempted`，并若 `retryAttempt > 0` 发 `auto_retry_end{success:true}` 清零。
3. `_handlePostAgentRun`：取并清空 `lastAssistantMessage`；
   - `_isRetryableError`（`!isContextOverflow(message, contextWindow)` 且 `isRetryableAssistantError`）→ `_prepareRetry`：计数 `retryAttempt++`，超过 `maxRetries` 回退计数返回 false；否则发 `auto_retry_start`，`_omitRecoveryAttempt(message)`（把失败 assistant 及其 toolResult 写成 `context_edit` 条目并刷新投影）后 `sleep(delayMs)`（可被 `abort` 中断），返回 true 触发 `agent.continue()`；
   - 重试耗尽且 `retryAttempt > 0` 的错误 → `auto_retry_end{success:false, attempt, finalError}`，清零；
   - 最后 `_checkCompaction(message)`：`false` 结束循环。
4. `_checkCompaction(assistantMessage, skipAbortedCheck = true)`：
   - 设置禁用或（`skipAbortedCheck` 且 `stopReason === "aborted"`）→ false；
   - `getLatestCompactionEntry(branch)` 存在且 `assistantMessage.timestamp <= 条目 timestamp` → 早于最近压缩的旧响应，false；
   - `assistantIsProjected = buildSessionProjection().messages.includes(assistantMessage)`；只有同一模型且仍在投影中才检查溢出 / 可恢复截断：
     - `contextOverflow = isContextOverflow(assistantMessage, contextWindow)`；`recoverableLength = isRecoverableLength(assistantMessage, model.maxTokens)`；
     - 命中后：`willRetry = stopReason !== "stop"`。成功响应（静默溢出）直接 `_runAutoCompaction("overflow", false)`；需要重试时若 `overflowRecoveryAttempted` 已为 true → 只发 `compaction_end{reason:"overflow", result:undefined, aborted:false, willRetry:false, errorMessage: "Context overflow recovery failed after one compact-and-retry attempt..." / "Truncated response recovery failed..."}` 并返回 false；否则置 `true` → `_omitRecoveryAttempt(message)` → `_runAutoCompaction("overflow", true)`；
   - 否则做阈值检查：取 `calculateContextTokens(assistantMessage.usage)`；error 或用量为 0 时改用 `estimateContextTokens(agent.state.messages)`（若最近有效 usage 属于早于最近 compaction 的旧消息则直接返回 false，避免刚压缩完又压）；`shouldCompact(contextTokens, contextWindow, settings)` 成立时 `_runAutoCompaction("threshold", false)`。
5. `_runAutoCompaction(reason, willRetry)`：`prepareCompaction(getBranch(), settings)` 无结果直接返回 false（不发事件）；否则建 `autoCompactionAbortController`、发 `compaction_start{reason}`、`_runDefaultCompaction`、`appendCompaction`、`_refreshFinalizedContext`、发 `compaction_end{reason, result, aborted:false, willRetry}` 并返回 `willRetry`。任何异常（摘要失败 / 中止）只在已发 `compaction_start` 时补发 `compaction_end{result:undefined, aborted, errorMessage?}`（overflow 用 `Context overflow recovery failed: ...`，threshold 用 `Auto-compaction failed: ...`），返回 false 不再 continue。
6. 防死循环：一次用户输入内 `overflowRecoveryAttempted` 只允许一次溢出恢复尝试（新 `user` 消息或成功响应重置）；摘要失败不写 compaction 且返回 false；阈值压缩在 `assistantIsFromBeforeCompaction` / 旧 usage 检查下不会立刻重压；`compact()` 拒绝连续压缩（`Already compacted`）。

### 4.4 重试链路

| 层 | 入口 | 规则 |
|---|---|---|
| provider 请求级 | `retryProviderRequest(request, { maxRetries, maxRetryDelayMs, signal })`，由 `openai-completions.stream` 包裹 `fetch` | `x-should-retry` 优先；无 status（网络失败）或 408/409/429/5xx 可重试；429/503 等带 `retry-after-ms` / `retry-after` 按服务端等待，超过 `maxRetryDelayMs`（默认 60s）直接失败；否则 `min(0.5 * 2^retryIndex, 8)s × (1 - 0~25% 抖动)`；abort 立即抛 `AbortError`。默认 `maxRetries = 0`（不重试） |
| assistant 调用级 | `retryAssistantCall(produce, policy, signal)`：用于摘要调用（`completeSummarization`）；会话循环由 `AgentSession._prepareRetry` 复用同一套 `RetryPolicy` 与 `isRetryableAssistantError` | 只对 `stopReason === "error"` 且命中瞬态正则（过载 / 限流 / 5xx / 网络 / 流中断等）重试；配额 / 计费 / 鉴权类先排除；`aborted` 不重试；退避 `baseDelayMs * 2^(attempt-1)` 上限 `maxAgentDelayMs`（默认 60s）；等待被 abort 时 `retryAssistantCall` 返回 `stopReason:"aborted"` 的最终消息，`AgentSession` 发 `auto_retry_end{success:false, finalError:"Retry cancelled"}` |
| 会话循环 | `AgentSession._handlePostAgentRun` + `agent.continue()` | 每次工具调用轮次结束后检查最后一条 assistant；成功响应清零重试计数；次数耗尽发 `auto_retry_end`；`agent_end` 事件附带 `willRetry` 预告是否会继续重试 |

## 五、核心行为说明

1. **`convertToLlm`**：`compactionSummary` 转为 `{ role: "user", content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + summary + COMPACTION_SUMMARY_SUFFIX }], timestamp }`；`system` / `user` / `assistant` / `toolResult` 原样返回；其它角色（未知消息）被过滤。CLI 与 `AgentSession` 测试都把 `convertToLlm` 注入 `Agent`，`agent-loop` 在每次请求前调用它。
2. **溢出与可恢复截断**：`isContextOverflow` 覆盖三种信号——错误文本命中溢出措辞（先排除限流 / 服务不可用前缀，Cerebras 无 body 的 400/413 单独匹配）、成功响应但 `usage.input + cacheRead > contextWindow`（静默溢出）、`stopReason="length"` 且 `usage.output === 0` 且输入达到窗口 99%（服务端把输入截到刚好塞满）。`isRecoverableLength` 仅在 `stopReason="length"`、`desiredMaxOutput > 0` 且 `usage.output < desiredMaxOutput` 时返回 true——输出明显小于请求上限说明截断可能由上下文压力引起，值得压缩后重试。
3. **错误分类**：`isRetryableAssistantError` 只对 `stopReason="error"` 且带 `errorMessage` 的响应生效；先匹配非瞬态表（配额、billing、订阅限额、`insufficient_quota` 等）直接返回 false，再匹配瞬态表（overloaded、429/5xx、网络错误、流中断、空响应等）。同一套文本也用于 `AgentSession._isRetryableError`，但溢出错误先被 `isContextOverflow` 排除，交给压缩恢复。
4. **Token 估算与阈值**：`estimateTokens(message)` 按内容文本长度 `/4` 向上取整（图片按 `ESTIMATED_IMAGE_CHARS = 4800` 字符估算）；`calculateContextTokens(usage)` 优先 `totalTokens`，否则累加 input / output / cacheRead / cacheWrite；`estimateContextTokens(messages)` 取最后一条有效 usage（非 aborted / error 且 token > 0），加上其后消息的估算值，没有有效 usage 时估算全部消息，返回 `{tokens, lastUsageIndex}`。`shouldCompact` = `enabled && contextTokens > contextWindow - reserveTokens`（默认 `reserveTokens = 16384`、`keepRecentTokens = 20000`）。
5. **切点规则**：`findProjectedCutPoint` 只在投影条目上选切点；从末尾向前累加 token 到 `keepRecentTokens` 后，取当前位置及之后最近的合法切点（`user` / `assistant` / `compactionSummary`，toolResult 不可切）；若尾部 toolResult 自身就超过预算，退回到包含它的 assistant 条目而不是会话起点；切点前紧邻的无消息条目（如被省略的 context_edit）会被跳过但不跨过 compaction。切点不是 `user` / `compactionSummary` 时视为拆分 turn：`turnStartIndex` 指向该 turn 的 `user` 起点，前缀消息单独生成「Turn Context」摘要。
6. **增量压缩与文件追踪**：路径上已有 compaction 时，投影把旧 compaction 的保留尾部拼成连续条目，`boundaryStart` 取最新 compaction 之后，摘要提示词切换为更新模式并把上次摘要放进 `<previous-summary>`；文件追踪从上次 `details` 继承 `readFiles`/`modifiedFiles`，再扫描本次待摘要消息（以及拆分 turn 的前缀）中 `read` / `write` / `edit` 工具调用（只认 assistant 消息的 toolCall，不改文件系统），摘要末尾追加 `<read-files>` / `<modified-files>`。
7. **compaction 条目与上下文重建**：`appendCompaction` 写入 `{type:"compaction", summary, firstKeptEntryId, tokensBefore, details?, systemMessage?}`，`systemMessage` 为压缩边界处 `getCurrentSystemMessage` 的结果（timestamp 覆写为条目时间）。`buildContextEntries` 取 leaf 路径上最新 compaction 放最前，接 `firstKeptEntryId` 起的保留条目（跳过保留区里的旧 system，由 `systemMessage` 回放）与 compaction 之后的全部条目；`buildSessionProjection` 再把保留区间里被取代的旧 compaction 投影为空、被 `context_edit` 指向的条目投影为空，得到带 `sourceEntry` 的 `entries`、`messages` 与最近 `model`。`sessionEntryToContextMessages`：message 原样（content 为 null 时兜底为空值）；compaction 投影为 `[systemMessage?, createCompactionSummaryMessage(summary, tokensBefore, timestamp)]`；context_edit 投影为空。
8. **context_edit 省略**：`appendContextEdit(targetId)` 写入 `{type:"context_edit", targetId, replacement: null}`；投影时路径上所有 context_edit 的目标条目都从上下文中消失（只影响模型上下文，不删历史文件）。用在两处：重试前省略失败尝试（失败 assistant 及其 toolResult，使 `agent.continue()` 合法且重试请求不再看到错误响应）、溢出恢复前省略触发溢出的 assistant。
9. **压缩失败与恢复失败**：摘要响应 `stopReason="error"` → `Summarization failed: ...`；`length` → `Summarization failed: generation hit the token cap and the summary is incomplete`；含 `toolCall` → `... attempted to call a tool`。自动压缩捕获后只发 `compaction_end` 错误事件、不写 compaction、不继续；溢出恢复第二次仍溢出时直接发 `errorMessage` 事件并停止，保留最后一次错误响应。
10. **CLI 事件输出**：`--json` 逐行打印所有会话事件（含 `compaction_start/end`、`auto_retry_start/end`、带 `willRetry` 的 `agent_end`）；文本模式流式打印 `text_delta`，`compaction_end` / `auto_retry_start` / 错误响应打印到 stderr；`--compact` 成功时 stdout 打印摘要文本，失败时 `compact()` 抛出，由 `main` 的 catch 打印错误到 stderr 并退出 1；普通 prompt 结束若 `agent.state.errorMessage` 存在也退出 1。

## 六、与原实现的差异

### 1. `agent-session.ts` 的收窄范围

| 方面 | 原仓库 | M5 当前 |
|---|---|---|
| 运行循环 | `prompt()` 运行中自动入队（steering / followUp），支持 `waitForIdle`、`reset`；`_handlePostAgentRun` + 扩展钩子 | 运行中再次 `prompt()` 直接抛错；无队列、无 `waitForIdle`、无 `reset` |
| 压缩检查时机 | 除运行结束 / 下次 prompt 前，还通过 `prepareNextTurn` 在工具轮次之间检查阈值 | 只在运行结束与下一次 `prompt()` 之前检查 |
| 编辑 / 恢复簿记 | `_failedResponse`、`_assistantRetainedForExplicitRecovery`、`_assistantUsageMatchesProjection`、`_isCompactionRetry` 等状态位；`_findPersistedMessageEntryId` + 投影判断 | 没有 `_failedResponse`；用 `assistantIsProjected`（当前投影是否包含该消息）判断；`overflowRecoveryAttempted` 一次标志防死循环 |
| 扩展系统 | `ExtensionRunner` 触发的 `session_before_compact` / `session_compact` / `agent_settled` / `auto_compaction_*` 等事件 | 无扩展系统；事件类型只有 Agent 事件 + `compaction_start/end` + `auto_retry_start/end` |
| 订阅 | `subscribe()` 返回退订函数；事件带 `type` 细分 | `subscribe()` 返回 void |
| 模型 / 思考级别 | `setModel`、`thinkingLevel`、`model_change` / `thinking_level_change` 条目 | 只用 `agent.state.model`；`SessionContext` 只还原 `model`（来自最后一条 assistant），无 thinkingLevel |

### 2. 压缩逻辑的差异

- `CompactionResult` 不含 `usage` / `estimatedTokensAfter`（原仓库用于计费与统计）；摘要调用的 usage 不回传。
- `compactionSettings` 只能通过 `AgentSessionOptions.compaction` 覆盖；没有 `settings.json` 读取，因此 CLI 始终使用 `DEFAULT_COMPACTION_SETTINGS`（`keepRecentTokens = 20000` 意味着短会话 `--compact` 会报 `Nothing to compact (session too small)`，与原仓库用默认设置时的行为一致）。
- 未实现 `branch_summary` 分支摘要（5.7 推迟到 M6 6.5）；`extractFileOpsFromMessage` 不识别 bash / 嵌套工具调用等扩展消息。
- `estimateTokens` 只处理本项目 `AgentMessage` 联合（system / user / assistant / toolResult / compactionSummary），图片按固定 4800 字符估算。
- 摘要请求不传 `reasoning` / `maxTokens` 等额外选项，只传 `{ signal, apiKey }`。

### 3. `session-manager.ts` / `messages.ts` 的差异

- 条目只新增了 `compaction` 与 `context_edit`（且 `replacement` 恒为 `null`，只是省略）；`branch_summary`、`custom_message`、`model_change`、`thinking_level_change`、`custom`、`label`、`usage`、`session_info` 条目仍未移植。
- `context_edit` 的替换语义（`replacement` 为消息时覆盖目标条目投影）未实现；投影对所有 context_edit 一律按省略处理。
- `convertToLlm` 只认识 `compactionSummary` 一种会话专用角色；其余未知角色过滤。
- `SessionContext.thinkingLevel` 未实现，仅 `model`。

### 4. 重试与溢出的差异

- `retry.ts` 去掉了 `RetryCallbacks`（`onRetry` 等），保留 `RetryPolicy` / `isRetryableAssistantError` / `retryDelayMs` / `retryAssistantCall`；`AgentSession` 自己发 `auto_retry_start/end` 事件而不通过回调。
- `provider-retry.ts` 去掉 `onErrorResponse` 与 `noRetryStatuses`，只保留 fetch 适配器需要的状态码分类、`Retry-After` 与可中断退避。
- `overflow.ts` 不导出 `getOverflowPatterns`（仅测试用的辅助），测试直接测 `isContextOverflow`。

### 5. CLI 的差异

- 用 `AgentSession` 取代 M4 在 `cli.ts` 里手写的「初始 system 落盘 + `message_end` 追加」逻辑；会话循环（重试 / 压缩 / continue）统一由 `AgentSession` 驱动。
- 只增加 `--compact [instructions]` 选项与对应事件提示；没有交互式 `/compact`、`/tree`、`/fork`、`/clone` 命令，也没有压缩 spinner 与设置读取。
- 恢复时的默认模型 id 优先级：`--model` > 会话最后 assistant 的 `model` > `PI_MODEL` > `gpt-4o-mini`。

### 6. 测试范围

原仓库 `test/` 下与 M5 相关的测试文件远多于本阶段（含扩展钩子、压缩重试事件、branch summary、settings 合并、大面积 agent-session 集成用例等）；M5 用 6 个新测试文件 + 38 个用例覆盖当前主流程子集。`bash.test.ts` 的 `rm` 重试仅为 Windows 上清理临时目录的稳定性处理。

## 七、遗留到后续阶段

- M5 5.7 分支摘要：`branch_summary` 条目、`branchWithSummary`、`BRANCH_SUMMARY_PROMPT` 与生成的摘要消息类型（依赖 M6 6.5 的树 / 分支 API）。
- M6 `AgentSession` 补全：steering / followUp 队列与 `clearQueue` / `waitForIdle`、`abort` 一致性（压缩中中断）、`prepareRequest` / `prepareNextTurn` / `finishTurn` / `terminate`（含工具轮次间的阈值检查）、交互 CLI 命令（`/tree` `/fork` `/clone` 与 `/compact`）、扩展宿主与事件闭环（`session_before_compact` / `session_compact` / `agent_settled` 等）、`settings.json` 读取（`compaction` / `retry` / `thinkingLevel` / `model_overrides`）、`summarization_retry_*` 事件。
- 会话条目与投影：`context_edit` 的替换语义、`model_change` / `thinking_level_change` / `custom` / `custom_message` / `label` / `usage` / `session_info` 条目、`SessionContext.thinkingLevel`、旧会话迁移（v1/v2）。
- 非主线（按需）：`RetryCallbacks`、`getOverflowPatterns` 导出、摘要 usage 统计 / `estimatedTokensAfter`、更多供应商专属溢出措辞与 provider 适配器。
