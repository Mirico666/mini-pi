# 阶段三：最小编码 Agent 与工具（M3，对应原仓库 `packages/coding-agent` + `packages/ai` provider 子集）

> 唯一事实依据：`D:/study_ai/pi`。
> 原则：**每一行代码都必须是当前 3.1–3.10 验收跑通所必需的**。工具实现按原仓库函数体复制，
> 只改包导入路径、加中文注释、做 `noUncheckedIndexedAccess` 的 `!`，并删除当前验收用不到的机制
> （模糊匹配、旧格式兼容、结构化输出、扩展上下文、renderer、图片、额外 provider 选项等）。
> 所有删除项都列在下文「与原实现的差异」与「推迟到后续阶段」，不留在代码里做死代码。

## 核心链路学习重点（先看这里）

> 这一节只回答「哪些是主链路的核心、哪些是辅助胶水」，便于按优先级读代码。
> 符号逐项对照见下一节，逐行走查见「M3 新增功能的调用链路」。

### 核心文件 / 方法 / 结构（主链路必读）

| 文件 | 核心结构 / 方法 | 为什么是核心 |
|---|---|---|
| `packages/coding-agent/src/cli.ts` | `main`（组装 Model / tools / systemPrompt / Agent → 订阅事件 → `prompt`）、`parseArgs` | 把 M1–M3 串起来的入口，一次真实运行的完整装配过程都在这里 |
| `packages/coding-agent/src/core/tools/index.ts`、`core/tools/tool-definition-wrapper.ts`、`core/extensions/types.ts` | `createCodingToolDefinitions`、`createCodingTools`、`wrapToolDefinition`、`ToolDefinition`、`TypeBoxAgentTool` | 工具注册与 `ToolDefinition` → `AgentTool` 的适配层（schema 用 typebox） |
| `packages/coding-agent/src/core/system-prompt.ts` | `buildSystemPrompt`、`buildSystemPromptSections`、`buildRules`、`renderModel` | system prompt 五段（preamble / tools / rules / model / cwd）拼装规则，snippet / guideline 来自工具定义 |
| `packages/coding-agent/src/core/tools/read.ts` | `createReadToolDefinition`、`createReadTool`、`readLocalFileChunks`、`isStreamableRange`、`selectLinesFromStream` / `selectLinesFromBuffer`（配合 `path-utils.resolveReadPathAsync`、`truncate.ts`） | 工具实现范本：路径解析 → 流式/整文件选行 → 截断与续读提示 |
| `packages/coding-agent/src/core/tools/write.ts`、`edit.ts` + `edit-diff.ts` | `createWriteTool`；`validateEditInput`、`normalizeToLF`、`applyEditsToNormalizedContent`（精确唯一替换、重叠检查、无变化检查）、`generateEditDiff` / `getDiffWindows` / `formatDisplayDiff` | 写操作链路：`withFileMutationQueue` 串行化、edit 的匹配规则与 diff 摘要 |
| `packages/coding-agent/src/core/tools/bash.ts` | `createBashTool` / `createBashToolDefinition`、`createLocalBashOperations`、`resolveSpawnContext`、`resolveTimeoutMs`、`ShellTimeoutError`、`outputFileDetails` | 唯一长进程工具：spawn、超时/abort 杀进程树、输出累积与完整输出落盘 |
| `packages/coding-agent/src/core/tools/output-accumulator.ts` | `OutputAccumulator`（`append` / `finish` / `snapshot` / `closeTempFile` / `readFullOutput` / `getLastLineBytes`） | bash 尾部窗口与完整输出落盘的直接实现（bash 依赖） |
| `packages/ai/src/api/openai-completions.ts` | `stream`、`buildParams`、`convertMessages`、`convertTools`、`mapStopReason`、`parseChunkUsage` | 真实 provider 协议：请求体转换、SSE 解析、文本/工具调用事件、finish_reason 与错误映射 |
| `packages/ai/src/utils/sse.ts` | `SseDecoder`（`push` / `end`）、`ServerSentEvent` | 把响应字节流切成 SSE 事件 |
| `packages/ai/src/utils/json-parse.ts` | `parseToolCallArguments`（内部 `parseJsonWithRepair` / `repairJson`） | 工具参数 JSON 修复与解析，失败写 `argumentsError` |

阅读顺序：`cli.ts main` → `tools/index.ts` + `wrapToolDefinition` → `system-prompt.ts` → `openai-completions.ts stream`（对照 `sse.ts`）→ `read.ts`（工具范本）→ `edit.ts` / `edit-diff.ts` → `bash.ts` → `output-accumulator.ts`。

### 辅助 / 胶水代码（了解作用即可，不影响主流程理解）

| 文件 | 方法 / 符号 | 作用 |
|---|---|---|
| `packages/coding-agent/src/core/tools/truncate.ts` | `truncateHead`、`truncateTail`、`formatSize`、`splitLinesForCounting` 等 | 各处输出截断的纯函数工具集 |
| `packages/coding-agent/src/core/tools/path-utils.ts`、`utils/paths.ts` | `pathExists`、`resolveToCwd`、`resolveReadPathAsync`；`normalizePath`、`resolvePath`、`getPathComparisonKey` | 路径解析、存在性检查与比较的基础设施 |
| `packages/coding-agent/src/core/tools/file-mutation-queue.ts` | `withFileMutationQueue` | write / edit 同文件写入串行化锁 |
| `packages/coding-agent/src/utils/output-files.ts` | `createOutputFileStream`、`createOutputFilePath` | bash 完整输出临时文件（权限 0600） |
| `packages/coding-agent/src/utils/child-process.ts`、`utils/shell.ts` | `waitForChildProcess`；`getShellConfig`、`getShellEnv`、`killProcessTree`、`trackDetachedChildPid` / `untrackDetachedChildPid` | 子进程等待与跨平台 shell / 进程树处理 |
| `packages/coding-agent/src/config.ts` | `getBinDir` | 工具查找优先目录（M4 起变为 `getAgentDir()/bin`） |
| 各工具的 `*ToolSystemPromptContribution`、`*ToolInput`、`*ToolDetails` | `readToolSystemPromptContribution`、`writeToolSystemPromptContribution`、`editToolSystemPromptContribution` 等 | 工具给 system prompt 的 snippet / guideline 与输入、详情类型 |
| `packages/ai/src/utils/sanitize-unicode.ts` | `sanitizeSurrogates` | 清理孤立代理对 |
| `packages/ai/src/utils/json-parse.ts`（内部） | `repairJson`、`VALID_JSON_ESCAPES`、`isControlCharacter`、`escapeControlCharacter` | JSON 修复与转义细节 |
| `packages/ai/src/api/openai-completions.ts`（其余） | `ChatMessage`、`EMPTY_USAGE`、`ensureTextBlock` / `ensureToolCallBlock` / `finishBlock`（`stream` 内局部函数） | 本地类型与流式块状态维护的内部辅助 |
| 测试 | 各 `*.test.ts` 的 `text`、`createDirectTool`、`sseEvent` / `sseResponse` / `context`、`messageText` | 测试夹具（自写） |

## 一、本阶段做了什么（3.1–3.10，3.7 推迟）

| 步骤 | 内容 | 落地位置 | 验收结果 |
|---|---|---|---|
| 3.1 | 工具注册表 + system prompt 组装 | `coding-agent/src/core/tools/index.ts`、`core/system-prompt.ts`、`core/extensions/types.ts`、`tools/tool-definition-wrapper.ts` | `createCodingToolDefinitions` / `createCodingTools` 产出 read/bash/edit/write 四个工具；`buildSystemPrompt` 组装 preamble/tools/rules/model/cwd 五段 |
| 3.2 | 输出截断 | `core/tools/truncate.ts` | `truncateHead` / `truncateTail` 行、字节、首行超限、尾行部分保留全部用例通过 |
| 3.3 | `read` | `core/tools/read.ts` | 整文件读取、offset/limit、续读提示、2000 行截断、首行超字节上限提示、越界、缺失文件、abort |
| 3.4 | `write` | `core/tools/write.ts` | 自动建父目录、覆盖写入、abort 不写入 |
| 3.5 | `edit` | `core/tools/edit.ts` + `edit-diff.ts` | 精确唯一替换、多段不重叠替换、重复/找不到/空串/空 edits/重叠/无变化报错、diff 摘要 |
| 3.6 | `bash` | `core/tools/bash.ts`、`output-accumulator.ts`、`utils/{shell,child-process,output-files}.ts` | cwd/stdout、非零退出码 `isError`、超时杀进程、abort 杀进程、尾截断+完整输出文件保存 |
| 3.7 | `ls` / `find` / `grep` | — | **推迟到 M6**：纯主流程收窄时删除 `core/tools/{ls,find,grep}.ts`、`utils/tools-manager.ts` 及 `search` / `grep` 测试 |
| 3.8 | OpenAI 兼容适配器 | `ai/src/api/openai-completions.ts` + `ai/src/utils/{sse,json-parse,sanitize-unicode}.ts` | mock fetch 覆盖文本 SSE（跨 chunk）、工具调用分片、非法参数 `argumentsError`、HTTP 错误、`content_filter`、abort、请求体/消息转换 |
| 3.9 | print CLI | `coding-agent/src/cli.ts` | 本地 mock OpenAI 服务冒烟：请求带 system prompt 与 4 个工具，流式文本输出 `hello from mock` |
| 3.10 | 端到端验收 | `coding-agent/test/agent-tools.test.ts` + 各工具测试 | 假模型驱动 `bash(失败) → read → edit → bash(通过) → 最终回答`，真实文件被修复 |

验证命令：`npm run check` → 15 个测试文件、98 个用例全部通过。

## 二、功能触发入口与命令

> M3 首次出现 print CLI（`packages/coding-agent/src/cli.ts`，根目录提供 `npm run cli -- ...`）。
> 本节按 **M3 形态** 列入口与参数：当时还没有 `--continue` / `--resume`（M4 增加）和 `--compact`（M5 增加）。
> 命令在仓库根目录执行。

### 2.1 命令行参数速查

| 参数 / 环境变量 | 作用 | 默认值 |
|---|---|---|
| `<prompt>` 位置参数 | 用户消息（多个位置参数以空格拼接） | — |
| stdin（非 TTY） | 没有 prompt 且 stdin 不是终端时，读入全部 stdin 作为 prompt；无 prompt 且是 TTY 时打印用法并退出 1 | — |
| `--model <id>` | 模型 id | `PI_MODEL`，缺省 `gpt-4o-mini` |
| `--base-url <url>` | OpenAI 兼容服务地址 | `OPENAI_BASE_URL`，缺省 `https://api.openai.com/v1` |
| `--api-key <key>` | API Key（与 `OPENAI_API_KEY` 二选一） | `OPENAI_API_KEY`；两者都为空时报错退出 1 |
| `--max-tokens <n>` | 响应上限 | `PI_MAX_TOKENS`。注意：M3 / M4 只解析并保存该值，`streamFn` 尚未传给 `stream`；M5 起才作为 `stream` 的 `maxTokens` 传入 |
| `--cwd <dir>` | 工作目录（工具 cwd、system prompt 的 cwd 段） | `process.cwd()` |
| `--json` | 每个 Agent 事件输出一行 JSON | 关闭（默认流式打印文本 `text_delta`） |

常用命令：

```bash
# 真实端点（需至少提供 OPENAI_API_KEY 或 --api-key）
OPENAI_API_KEY=... npm run cli -- "读一下 README.md"

# 指向本地 OpenAI 兼容服务（如 mock 服务）
OPENAI_API_KEY=test npm run cli -- --base-url http://127.0.0.1:PORT/v1 "列出当前目录文件"

# 逐行输出 AgentEvent
OPENAI_API_KEY=... npm run cli -- --json "运行 npm test"

# 指定模型 / 工作目录，或经 stdin 输入
OPENAI_API_KEY=... npm run cli -- --model gpt-4o-mini --cwd ./sub "hi"
echo "读取 package.json" | OPENAI_API_KEY=... npm run cli --
```

### 2.2 各功能点的触发入口与观察方式

| 功能点 | 触发入口 | 观察 / 验证方式 |
|---|---|---|
| print CLI 全链路 | `npm run cli -- [参数] <prompt>`（等价于 `npx tsx packages/coding-agent/src/cli.ts ...`） | 默认流式打印助手文本，`stopReason` 为 `error` / `aborted` 时打印到 stderr；`--json` 逐行输出 Agent 事件；结束时有 `agent.state.errorMessage` 则打印并退出 1 |
| read / bash / edit / write 工具 | **无斜杠命令**：由模型在响应里返回 `toolCall` 自动触发（prompt 里描述任务即可，例如「读取 README.md」「运行测试」「把 a 改成 b」），loop 走 M2 的 `prepareToolCall → executePreparedToolCall → finalizeExecutedToolCall` | 工具结果作为 `toolResult` 消息回填并继续下一轮；单测见 `read/write/edit/bash.test.ts`，端到端见 `agent-tools.test.ts` |
| 工具注册表 / system prompt | CLI 自动调用 `createCodingToolDefinitions(cwd)`、`createCodingTools(cwd)`、`buildSystemPrompt({ cwd, selectedTools, toolSnippets, toolGuidelines, model })`；库调用可直接用这些函数 | 发出的请求带 system prompt 五段（preamble / tools / rules / model / cwd）与 4 个工具声明；`system-prompt.test.ts` 直接断言文本 |
| 输出截断 | 自动：`read` 调 `truncateHead`，`bash` 的 `OutputAccumulator` 调 `truncateTail`；纯函数可单独调用 | `truncate.test.ts` 覆盖行 / 字节 / 首行超限 / 尾行部分保留 |
| OpenAI 兼容适配器 | CLI 的 `streamFn` 调 `stream(model, context, options)`；库调用直接传 `model`（`api: "openai-completions"`）与 `context` | 需要 `--base-url` / `--api-key` 或环境变量；mock fetch 用例见 `openai-completions.test.ts`（文本 SSE、工具参数分片、`argumentsError`、HTTP 错误、`content_filter`、abort、请求体转换） |
| 工具参数 JSON 修复 | 自动：适配器在 SSE 结束时调 `parseToolCallArguments`；失败写 `argumentsError`，下一轮 `prepareToolCall` 校验时转成错误 `toolResult` | 适配器单测 + 工具端到端覆盖 |
| 端到端修复流程（3.10） | `npx vitest run packages/coding-agent/test/agent-tools.test.ts`（faux 脚本：bash 失败 → read → edit → bash 通过 → 最终回答） | 无需网络；断言工具结果顺序、`isError`、最终回答与文件内容 |

### 2.3 测试 / 验证命令

| 目的 | 命令 |
|---|---|
| 类型检查 + 全量测试 | `npm run check` |
| 只做类型检查 | `npm run typecheck` |
| 工具与截断单测 | `npx vitest run packages/coding-agent/test/truncate.test.ts packages/coding-agent/test/read.test.ts packages/coding-agent/test/write.test.ts packages/coding-agent/test/edit.test.ts packages/coding-agent/test/bash.test.ts` |
| system prompt 用例 | `npx vitest run packages/coding-agent/test/system-prompt.test.ts` |
| 端到端用例 | `npx vitest run packages/coding-agent/test/agent-tools.test.ts` |
| OpenAI 适配器用例 | `npx vitest run packages/ai/test/openai-completions.test.ts` |

## 三、文件与函数对照（仅 M3 新增 / 修改）

> 图例同阶段一。M1/M2 已列过的文件不再重复，这里只列 M3 的 `coding-agent`、M3 的 `packages/ai` 适配器链路及其测试。

### 3.1 `packages/coding-agent`：源文件与函数

| 本工程文件 | 原项目对应 | 本工程符号 | 原项目对应 | 状态与差异 |
|---|---|---|---|---|
| `packages/coding-agent/package.json` | 同名 | - | - | 重写：`@mini-pi/coding-agent`，依赖 `@mini-pi/ai`、`@mini-pi/agent`、`diff@8.0.4`、`minimatch@11.0.9`、`typebox@1.3.27`；删除 `cross-spawn` |
| `src/config.ts` | 同名 | `getBinDir` | 同名 | 收窄：只留 `getBinDir()` |
| `src/index.ts` | 同名 | -（导出 `core/system-prompt.ts`、`core/tools/index.ts`） | 同名 | 收窄导出列表 |
| `src/cli.ts` | 原文件仅为 6 行启动入口（`setupCli()` + `main()`） | `PrintArgs`、`parseArgs`、`readStdin`、`main` | 无同名实现（原 `main` 在 `main.ts` / print mode 中） | **整个文件 `[新增]`**：自写 print CLI（`--json` / `--cwd` / `--model` / `--base-url` / `--api-key` / `--max-tokens` + env + stdin） |
| `src/core/extensions/types.ts` | 同名 | `ToolDefinition` | 同名 | 收窄：泛型 3→2（去 `TState`），字段只留 9 个；删除扩展宿主 / renderer / context 类型 |
| `src/core/system-prompt.ts` | 同名 | `BuildSystemPromptOptions`、`SystemPromptModel`、`SystemPromptSections`、`buildSystemPrompt`；内部 `buildRules`、`renderModel`、`buildSystemPromptSections` | 同名（`buildSystemPromptSections` 原为导出） | 收窄：options 只留 `selectedTools`/`toolSnippets`/`toolGuidelines`/`model`/`cwd`；只生成 preamble/tools/rules/model/cwd 五段 |
| `src/core/tools/index.ts` | 同名 | `createCodingToolDefinitions`、`createCodingTools` | 同名 | 收窄：去 `ToolsOptions`；只返回 read/bash/edit/write |
| `src/core/tools/tool-definition-wrapper.ts` | 同名 | `TypeBoxAgentTool`、`wrapToolDefinition` | 同名 | 收窄：去 `ctxFactory` / `TState` / `outputSchema` / `prepareArguments` |
| `src/core/tools/truncate.ts` | 同名 | `DEFAULT_MAX_LINES`、`DEFAULT_MAX_BYTES`、`TruncationResult`、`TruncationOptions`、`splitLinesForCounting`、`isBlankLine`、`formatSize`、`truncateHead`、`truncateTail`、`truncateStringToBytesFromEnd` | 同名 | 裁剪：删除 grep 专用的 `GREP_MAX_LINE_LENGTH` / `truncateLine` / `sliceHead` / `sliceTail` 与代理对辅助 |
| `src/core/tools/path-utils.ts` | 同名 | `pathExists`、`resolveToCwd`、`resolveReadPathAsync`；内部 `NARROW_NO_BREAK_SPACE`、`tryMacOSScreenshotPath`、`tryNFDVariant`、`tryCurlyQuoteVariant` | 同名 | 裁剪：只留当前工具用到的路径辅助 |
| `src/core/tools/file-mutation-queue.ts` | 同名 | `withFileMutationQueue`；内部 `fileMutationQueues`、`isMissingPathError`、`getMutationQueueKey` | 同名 | 原样搬运（diff 0） |
| `src/core/tools/output-accumulator.ts` | 同名 | `OutputAccumulatorOptions`、`OutputSnapshot`、`FullOutput`、`byteLength`、`OutputAccumulator`（`append` / `finish` / `snapshot` / `closeTempFile` / `readFullOutput` / `getLastLineBytes`） | 同名 | 原样搬运（逻辑一致，仅行尾/注释差异） |
| `src/core/tools/edit-diff.ts` | 同名 | `normalizeToLF`、`MatchedEdit`、`TextReplacement`、`applyReplacements`、`Edit`、`AppliedEditsResult`、`getNotFoundError`、`getDuplicateError`、`getEmptyOldTextError`、`getNoChangeError`、`applyEditsToNormalizedContent`、`countLines`、`countLineFeeds`、`formatDisplayDiff`、`EditDiff`、`DIFF_WINDOW_MARGIN_LINES`、`generateEditDiff`、`DiffWindow`、`lineStartBefore`、`getDiffWindows` | 同名 | 收窄：只做精确匹配 + diff 摘要；删模糊匹配 / BOM/CRLF 保留 / unified patch / computeEditDiff |
| `src/core/tools/read.ts` | 同名 | `createReadToolDefinition`、`createReadTool`、`readToolSystemPromptContribution`、`ReadToolInput`、`ReadToolDetails`；内部 `readLocalFileChunks`、`SelectedLines`、`isStreamableRange`、`selectLinesFromBuffer`、`selectLinesFromStream` | 同名 | 收窄：去图片分支 / `ReadOperations` / options / `ExtensionContext` / 结构化输出 / renderer |
| `src/core/tools/write.ts` | 同名 | `createWriteToolDefinition`、`createWriteTool`、`writeToolSystemPromptContribution`、`WriteToolInput` | 同名 | 收窄：直接 `fsMkdir` + `fsWriteFile`；去 `WriteOperations` / options / ctx / renderer |
| `src/core/tools/edit.ts` | 同名 | `createEditToolDefinition`、`createEditTool`、`editToolSystemPromptContribution`、`EditToolInput`、`EditToolDetails`；内部 `editSchema`、`replaceEditSchema`、`validateEditInput` | 同名 | 收窄：只做精确唯一替换；去 `prepareArguments` / `EditOperations` / options / BOM 与 CRLF 处理 |
| `src/core/tools/bash.ts` | 同名 | `createBashToolDefinition`、`createBashTool`、`BashToolInput`、`BashToolDetails`；内部 `bashSchema`、`resolveTimeoutMs`、`createLocalBashOperations`、`resolveSpawnContext`、`ShellTimeoutError`、`outputFileDetails`、`BASH_UPDATE_THROTTLE_MS`、`MAX_TIMEOUT_MS`、`MAX_TIMEOUT_SECONDS` | 同名（`BashOperations` / `createLocalBashOperations` 原为导出，现私有且收窄） | 收窄：去 shell 工具工厂 / `structuredContent` / spawn hook / Pi 环境注入 |
| `src/utils/child-process.ts` | 同名 | `waitForChildProcess`、`EXIT_STDIO_GRACE_MS` | 同名 | 裁剪：只留 bash 等待函数 |
| `src/utils/output-files.ts` | 同名 | `createOutputFileStream`、`OutputFileResult`、`OutputFileStream`、`createOutputFilePath`、`OUTPUT_FILE_MODE` | 同名 | 裁剪：删除无调用方的 `writeOutputFile` |
| `src/utils/paths.ts` | 同名 | `PathInputOptions`、`getPathComparisonKey`、`normalizePath`、`resolvePath`；内部 `UNICODE_SPACES`、`getPlatformPathApi`、`normalizeWindowsShellPath` | 同名（`normalizeWindowsShellPath` 原为导出） | 裁剪：保留 5 个选项字段（`trim` / `expandTilde` / `homeDir` / `stripAtPrefix` / `normalizeUnicodeSpaces`） |
| `src/utils/shell.ts` | 同名 | `ShellConfig`、`getShellConfig`、`getShellEnv`、`trackDetachedChildPid`、`untrackDetachedChildPid`、`killProcessTree`、`SHELL_COMMAND_ENV_VAR`、`WINDOWS_ENV_COMMAND_RUNNER`、`GIT_FOR_WINDOWS_SHELL_SUFFIX`；内部 `isLegacyWslBashPath`、`getBashShellConfig`、`isWindowsBashPath`、`shellPathExists`、`findExecutableOnPath`、`findGitBashOfGitOnPath`、`trackedDetachedChildPids`、`getTaskkillPath` | 同名 | 裁剪：删除 Windows PowerShell 相关（`POWERSHELL_ARGS` / `getPowerShellConfig` 等）与 `sanitizeBinaryOutput` |

### 3.2 `packages/coding-agent`：测试

| 本工程文件 | 原项目对应 | 本工程符号 / 内容 | 状态 |
|---|---|---|---|
| `test/truncate.test.ts` | 无 | 7 个用例 | `[新增]` |
| `test/read.test.ts` | 无 | 7 个用例 + 本地辅助 `text` | `[新增]` |
| `test/write.test.ts` | 无 | 3 个用例 + 本地辅助 `text` | `[新增]` |
| `test/edit.test.ts` | 无 | 6 个用例 + 本地辅助 `text`、`createDirectTool` | `[新增]` |
| `test/bash.test.ts` | 无 | 5 个用例 + 本地辅助 `text` | `[新增]` |
| `test/system-prompt.test.ts` | 同名 | 4 个用例 | 改写 |
| `test/agent-tools.test.ts` | 无 | 1 个端到端用例 + 本地辅助 `messageText` | `[新增]` |

### 3.3 `packages/ai`：M3 真实 provider 链路

| 本工程文件 | 原项目对应 | 本工程符号 | 原项目对应 | 状态与差异 |
|---|---|---|---|---|
| `src/api/openai-completions.ts` | 同名 | `OpenAICompletionsOptions`、`stream`；内部 `convertTools`、`convertMessages`、`buildParams`、`mapStopReason`、`parseChunkUsage` | 同名 | 同名，最小协议子集（fetch + `SseDecoder` + 字符串累积工具参数；不解析 thinking / cache / compat / 重试） |
| 同上 | 同上 | `ChatMessage`、`EMPTY_USAGE` | 无 | `[新增]` 本地简化类型 / 常量 |
| `src/utils/sse.ts` | 同名 | `ServerSentEvent`、`SseDecoder` | 同名 | 原样搬运（diff 0） |
| `src/utils/json-parse.ts` | 同名 | `repairJson`、`parseJsonWithRepair`、`parseToolCallArguments`；内部 `VALID_JSON_ESCAPES`、`isControlCharacter`、`escapeControlCharacter` | 同名 | 裁剪：删除 `parseStreamingJson`（移除 `partial-json` 依赖） |
| `src/utils/sanitize-unicode.ts` | 同名 | `sanitizeSurrogates` | 同名 | 原样搬运（diff 0） |
| `test/openai-completions.test.ts` | 无 | 7 个用例 + 本地辅助 `sseEvent`、`sseResponse`、`context` | 无 | `[新增]` 自写测试 |
| `src/index.ts` | 同名 | 新增导出 `utils/sse`、`utils/json-parse`、`api/openai-completions`；移除 `streaming-json` 导出 | 同名 | 收窄导出 |
| `packages/ai/package.json` | 同名 | - | - | 删除 `partial-json` 依赖 |
| 根 `package.json` | 原仓库根配置 | - | - | 新增脚本 `"cli": "tsx packages/coding-agent/src/cli.ts"`；devDependencies 删除 `@types/cross-spawn` |

### 3.4 删除文件

| 本工程删除的文件 | 原项目对应 | 删除原因 |
|---|---|---|
| `packages/coding-agent/src/utils/text.ts` | 同名 | `splitBom` / `stripBom` 无调用方（read/edit 的 BOM/CRLF 分支已删） |
| `packages/ai/src/utils/streaming-json.ts` | 同名 | `ToolCallArgumentsStream` 不再使用，改为字符串累积 + `parseToolCallArguments` |
| `packages/coding-agent/src/core/tools/ls.ts` | 同名 | 不在 `createCodingTools` 注册表；纯主流程收窄后推迟到 M6 |
| `packages/coding-agent/src/core/tools/find.ts` | 同名 | 同上 |
| `packages/coding-agent/src/core/tools/grep.ts` | 同名 | 同上 |
| `packages/coding-agent/src/utils/tools-manager.ts` | 同名 | 仅被 find / grep 使用，随二者删除并推迟到 M6 |
| `packages/coding-agent/test/search.test.ts`、`test/grep.test.ts` | 无 | 随 ls / find / grep 工具删除 |

## 四、M3 新增功能的调用链路

> 本阶段新增四条链路：print CLI 启动、工具注册与 system prompt、OpenAI 适配器、各工具执行。
> M1 的事件流、M2 的 loop 见阶段一/二；M4 在 CLI 首尾插入的会话读写不在本节重复（见阶段四 4.1）。

### 4.1 print CLI 启动链路（M3 形态）

```text
cli.ts main()
  ├─ args = parseArgs(process.argv.slice(2))
  │    PrintArgs：json / cwd / model / baseUrl / apiKey / maxTokens / prompt
  │    默认值来自 PI_MODEL / OPENAI_BASE_URL / OPENAI_API_KEY / PI_MAX_TOKENS；位置参数拼成 prompt
  ├─ prompt 为空：
  │     stdin 是 TTY → 打印用法并 exit(1)
  │     否则 → await readStdin() 读入全部 stdin
  ├─ apiKey 为空 → 报错并 exit(1)
  ├─ cwd = args.cwd ?? process.cwd()
  ├─ 构造 Model<"openai-completions">
  │    { id/name: args.model, api:"openai-completions", provider:"openai", baseUrl, input:["text"], ... }
  ├─ 工具与提示词
  │    definitions = createCodingToolDefinitions(cwd)
  │    tools       = createCodingTools(cwd)
  │    遍历 definitions 收集 toolSnippets / toolGuidelines
  │    systemPrompt = buildSystemPrompt({ cwd, selectedTools, toolSnippets, toolGuidelines,
  │                                       model: { id, name, provider } })
  ├─ agent = new Agent({
  │       initialState: { systemPrompt, model, tools },
  │       streamFn: (_model, context, options) => stream(model, context, options),
  │       getApiKey: () => args.apiKey,
  │   })
  ├─ agent.subscribe(event => ...)
  │    --json → 每个事件一行 JSON 后 return
  │    否则 message_update.assistantMessageEvent.type === "text_delta" → process.stdout.write(delta)
  │         message_end 且 assistant → 记录最终文本；stopReason 为 error/aborted 时输出到 stderr
  ├─ await agent.prompt(args.prompt)
  └─ 非 --json 时补一个换行；agent.state.errorMessage 存在 → 输出并 exit(1)
```

M4 在当前 `cli.ts` 中还有两处插入：启动前根据 `--continue` / `--resume` 构造 `SessionManager` 并把 `cwd` 换成 `sessionManager.getCwd()`，以及 `initialState.messages` / `message_end` 的会话读写；详见阶段四 4.1。

### 4.2 工具注册与 system prompt 链路

```text
createCodingToolDefinitions(cwd)            // 给 prompt 提供 snippet/guideline 的元数据
  ├─ createReadToolDefinition(cwd)
  ├─ createBashToolDefinition(cwd)
  ├─ createEditToolDefinition(cwd)
  └─ createWriteToolDefinition(cwd)

createCodingTools(cwd)                      // 给 Agent 的可执行工具
  ├─ createReadTool(cwd)   = wrapToolDefinition(createReadToolDefinition(cwd))
  ├─ createBashTool(cwd)   = wrapToolDefinition(createBashToolDefinition(cwd))
  │                           + 把 definition.promptSnippet / promptGuidelines 挂到工具上
  ├─ createEditTool(cwd)
  └─ createWriteTool(cwd)

wrapToolDefinition(definition) → AgentTool
  { name, label, description, parameters, constrainedSampling, executionMode,
    execute: (id, params, signal, onUpdate) => definition.execute(id, params, signal, onUpdate) }
```

工具参数 schema 用 `typebox` 定义；system prompt 的贡献来自各工具的 `*ToolSystemPromptContribution`（`snippet` + `guidelines`）。

```text
buildSystemPrompt(input)
  → sections = buildSystemPromptSections(input)
       selectedTools = input.selectedTools ?? ["read","bash","edit","write"]
       toolSnippets / toolGuidelines 默认 {}
       preamble  = 固定的编码助手说明
       tools     = selectedTools 中只有 snippet 的工具逐行 "- name: snippet"；
                   没有则 "(none)"；末尾固定加 "\n\nAdditional tools may be available."
       rules     = buildRules(selectedTools, toolGuidelines)
                     · 当有 bash 且没有 grep/find/ls 时加 "Use bash for file operations like ls, rg, find"
                     · 按 selectedTools 顺序收集 toolGuidelines，trim + 去重
                     · 固定加 "Be concise in your responses" 与 "Show file paths clearly when working with files"
                     · 每行前缀 "- "
       model     = 只有传了 model 才生成：name === id 用 "provider: X" 否则 "id: X, provider: Y"
       cwd       = input.cwd 把反斜杠换成 "/"
       sections  = { preamble: 原文 } + 其余每段包成 `<name>\n内容\n</name>`
  → getSystemMessageText({ role:"system", content:"", sections, timestamp:0 })
```

生成的字符串进入 `Agent.initialState.systemPrompt` → `createInitialSystemMessage` 把它作为 system 消息的 `content` 并附带 `toolsAdded`；OpenAI 适配器再通过 `collapseSystemMessages` + `getSystemMessageText` 送回请求。也就是说 prompt 文本只有这一条来源，M3 不走 transcript 的 per-section 增量。

### 4.3 OpenAI 适配器请求 / 流事件链路

```text
stream(model, context: TranscriptContext, options)
  ├─ new AssistantMessageEventStream() 同步返回；异步 IIFE 驱动生产
  └─ 初始 output: AssistantMessage { content: [], api, provider, model, usage: EMPTY_USAGE,
                                     stopReason: "pending", timestamp }
       ├─ apiKey = options?.apiKey；缺失 → throw "No API key for provider: <provider>"
       ├─ params = buildParams(model, context, options)
       │    ├─ convertMessages(context)
       │    │    ├─ collapseSystemMessages(context)
       │    │    │     → getCurrentSystemMessage 回放所有 system 消息（content 追加、sections 合并、工具按增删还原）
       │    │    │     → 只保留折叠后的 head system + 其余非 system 消息
       │    │    ├─ head system → getSystemMessageText → 非空才加 sanitizeSurrogates
       │    │    │     → 单条 { role:"system", content }
       │    │    ├─ user：字符串或文本块数组只取非空 text 块用 "\n" 拼接并清洗后发送
       │    │    ├─ assistant：非空 text 块拼成 content（无文本则 null），
       │    │    │     toolCall 块 → tool_calls[]，arguments = JSON.stringify(tc.arguments)；
       │    │    │     content 与 tool_calls 都空时跳过
       │    │    └─ toolResult → { role:"tool", tool_call_id: msg.toolCallId, content: contentText(msg.content) }
       │    ├─ tools = getCurrentTools(context.messages) → convertTools 成 { type:"function", function:{name,description,parameters} }
       │    └─ params = { model: model.id, messages, stream:true, stream_options:{include_usage:true} }
       │                maxTokens = options?.maxTokens ?? model.maxTokens；>0 才加 max_tokens
       │                有工具才加 tools
       ├─ fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
       │       method:"POST", headers:{ "Content-Type":"application/json", Authorization:`Bearer ${apiKey}` },
       │       body: JSON.stringify(params), signal: options?.signal })
       │    !response.ok → text() 取 body → throw `HTTP <status>: <前 4000 字符>`
       ├─ stream.push({ type:"start", partial: output })
       ├─ for await (sse of readSseEvents(response, signal))：
       │    readSseEvents：response.body.getReader() → SseDecoder.push(value) 逐块产出 ServerSentEvent，
       │                   读到末尾 SseDecoder.end()；每次 read 前检查 signal.aborted
       │    data 为空或 "[DONE]" → 跳过；JSON.parse 失败的行也跳过
       │    ├─ chunk.usage → output.usage = parseChunkUsage(chunk.usage)
       │    │      （prompt_tokens 拆出 cached/cache_write，completion token 读取，cost 置 0）
       │    ├─ choice = chunk.choices?.[0]；无则跳过
       │    ├─ choice.finish_reason → mapStopReason
       │    │      stop/end→stop；length→length；function_call/tool_calls→toolUse；
       │    │      content_filter/network_error/未知→error + errorMessage；记录 hasFinishReason
       │    └─ delta：
       │         ├─ delta.content 非空字符串
       │         │    → ensureTextBlock：首次创建 { type:"text", text:"" } 并 push text_start
       │         │    → block.text += delta.content；push text_delta { contentIndex, delta, partial: output }
       │         └─ delta.tool_calls[]：
       │              → ensureToolCallBlock：按 delta.index 复用或创建 { type:"toolCall", id, name, arguments:{} }，
       │                首次 push toolcall_start；补齐 id/name
       │              → 把 function.arguments 字符串追加进 toolCallArgsText（以块对象为键），
       │                同时 push toolcall_delta（partial 中 arguments 仍为 {}）
       ├─ SSE 结束：for block of [...output.content] → finishBlock(block)
       │    text     → push text_end { contentIndex, content: block.text }
       │    toolCall → 取出并删除 toolCallArgsText；parseToolCallArguments(argsText)
       │                 设置 block.arguments 与可选 block.argumentsError；
       │                 push toolcall_end { contentIndex, toolCall: block }
       ├─ 收尾校验
       │    signal.aborted → throw "Request was aborted"
       │    没有 finish_reason → 有 toolCall 则 stopReason="toolUse"，否则 "stop"
       │    stopReason === "error" → throw errorMessage
       │    push { type:"done", reason: stopReason, message: output } → stream.end()
       └─ catch(error)
            stopReason = signal.aborted ? "aborted" : "error"
            errorMessage = error.message
            push { type:"error", reason: stopReason, error: output } → stream.end()
```

`parseToolCallArguments`（`json-parse.ts`）先经 `repairJson` / `parseJsonWithRepair` 修复并 JSON.parse；失败时返回 `argumentsError` 而不抛错。`streamAssistantResponse`（M2）消费以上事件并转换为 `message_start` / `message_update` / `message_end`。

### 4.4 工具执行链路（从 loop 的 `prepareToolCall` 进入）

所有工具都经 M2 的 `prepareToolCall → executePreparedToolCall → finalizeExecutedToolCall` 调用；进入 `execute` 前的 `params` 已由 `validateToolArguments` 用 TypeBox schema 校验并 coerce。各工具内部链路：

- **write**（`createWriteTool`）
  ```text
  resolveToCwd(path, cwd)
    → withFileMutationQueue(absolutePath, async () => {
        abort 检查
        fsMkdir(dirname(absolutePath), { recursive: true })
        fsWriteFile(absolutePath, content, "utf-8")
        → { content:[text "Successfully wrote to <path>"], details: undefined }
      })
  ```
- **edit**（`createEditTool`）
  ```text
  validateEditInput(input)（edits 必须非空）
    → absolutePath = resolveToCwd(path, cwd)
    → withFileMutationQueue(absolutePath, async () => {
        fsAccess(absolutePath, R_OK | W_OK)              // 失败 → Could not edit file: <path>. ...
        fsReadFile(absolutePath) → utf-8
        content = normalizeToLF(rawContent)
        { baseContent, newContent, replacements } = applyEditsToNormalizedContent(content, edits, path)
            // 精确匹配、唯一性、非重叠、oldText 非空、必须有变化
        editDiff = generateEditDiff(baseContent, newContent, replacements)   // 写盘前先算 diff
        fsWriteFile(absolutePath, newContent, "utf-8")
        → content "Successfully replaced N block(s) in <path>."，details = { diff, firstChangedLine? }
      })
  ```
  每次 `await` 之后都 `throwIfAborted()`；不使用 abort 事件直接 reject，避免队列锁提前释放。
- **read**（`createReadTool`）
  ```text
  Promise 包装 + abort listener（Signal 已 abort 立即 reject）
    → resolveReadPathAsync(path, cwd)
        = resolveToCwd 后依次尝试原路径、macOS 窄空格变体、NFD 变体、弯引号变体，返回首个存在的路径
    → fsAccess(absolutePath, R_OK)
    → startLine = Math.max(0, (offset ?? 1) - 1)；limit 保持用户值
    → isStreamableRange(offset, limit)
         true  → readLocalFileChunks(absolutePath)（createReadStream 分块）
                  → selectLinesFromStream(chunks, startLine, limit, signal)
         false → selectLinesFromBuffer(await fsReadFile(absolutePath), startLine, limit)
       两条路径都返回 { totalFileLines, truncation: truncateHead(选定行), firstLineBytes }
    → startLine >= totalFileLines → 抛 "Offset N is beyond end of file"（M total lines total）
    → 输出文本分支：
         firstLineExceedsLimit → "[Line L is X, exceeds 50KB limit. Use bash: sed -n 'Lp' <path> | head -c ...]"
         truncated             → truncation.content + continuation 提示（行数/字节两种文案）
         用户 limit 提前结束   → 追加 "[N more lines in file. Use offset=... to continue.]"
         否则                  → truncation.content 原样
    → { content:[{type:"text",text}], details: { truncation } | undefined }
  ```
- **bash**（`createBashTool`）
  ```text
  createBashToolDefinition(cwd)
    ├─ resolveSpawnContext(command, cwd)
    │    → getShellEnv 拷贝并删除 PI_SESSION_ID / PI_SESSION_FILE / PI_PROVIDER / PI_MODEL / PI_REASONING_LEVEL
    ├─ new OutputAccumulator({ tempFilePrefix: "pi-bash" })
    ├─ execute：
    │    ├─ onUpdate 存在时：节流（BASH_UPDATE_THROTTLE_MS）emit 当前 snapshot（截断信息 + 完整输出文件路径）
    │    ├─ ops.exec(command, cwd, { onData: handleData, signal, timeout, env })
    │    │    （createLocalBashOperations）
    │    │      ├─ resolveTimeoutMs(timeout)；预检 signal.aborted
    │    │      ├─ getShellConfig()；fsAccess(cwd, F_OK)
    │    │      ├─ spawn(shell, args, { cwd, detached, env / 命令经 argv|stdin|env 传递, stdio, windowsHide })
    │    │      ├─ trackDetachedChildPid(child.pid)
    │    │      ├─ 超时定时器 → killProcessTree(pid)；abort listener → killProcessTree(pid)
    │    │      ├─ child.stdout/stderr data → onData → output.append(data) + 节流更新
    │    │      ├─ waitForChildProcess(child) → exitCode
    │    │      │    signal.aborted → throw "aborted"
    │    │      │    timedOut → throw ShellTimeoutError(timeout, shellExit?)（消息 "timeout:<secs>"）
    │    │      │    无退出码 → 按信号 128+signal / 1 处理
    │    │      └─ finally：untrackDetachedChildPid、清定时器、移除 abort listener
    │    ├─ 结束后 finishOutput()：output.finish() → emit 最后一次更新 → output.closeTempFile()
    │    │    → snapshot({ persistIfTruncated: true })
    │    ├─ formatOutput：OutputAccumulator 内部用 truncateTail 保留尾部；
    │    │    被截断时追加 "[Showing last ... of line ... / Showing lines A-B of N ... Full output: <path>]"
    │    │    details = { truncation, fullOutputPath? , fullOutputError? }
    │    ├─ exec 抛错：
    │    │    "aborted" → throw "…Command aborted"（带已有输出）
    │    │    "timeout:..." → throw "Command timed out after N seconds..."（带已有输出）
    │    └─ exitCode !== 0 → { content, details, isError: true }（文本追加 "Command exited with code N"）
    │       否则 → { content, details }
  ```
### 4.5 公共辅助工具在链路中的位置

- **`truncate.ts`**：`truncateHead` 用于 read 输出；`truncateTail` 用于 bash 的 `OutputAccumulator` 尾部窗口；`splitLinesForCounting`、`formatSize` 等在内部被这些函数调用。
- **`file-mutation-queue.ts`**：`withFileMutationQueue(absolutePath, fn)` 按 `getMutationQueueKey`（Windows 大小写折叠）串行化同一文件的 write/edit；队列锁持续到 fn 的 Promise settle。
- **`output-accumulator.ts` / `output-files.ts`**：`OutputAccumulator.append` 增量解码；超限时 `createOutputFileStream` 写临时文件，`finish` / `snapshot({ persistIfTruncated: true })` / `closeTempFile` 完成后给出 `fullOutputFile`（`saved` 带 path 或 `failed` 带 error）；由 bash 转成文本与 `BashToolDetails`。
- **`path-utils.ts` / `utils/paths.ts`**：所有工具先用 `resolveToCwd`（内部 `resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true })`）解析路径；`read` 额外用 `resolveReadPathAsync` 做兼容变体查找（内部用 `pathExists`）。
- **`utils/child-process.ts` / `utils/shell.ts`**：bash 执行使用 `waitForChildProcess` 等待退出（处理继承 stdio 句柄不释放的情况）；`getShellConfig` 选择平台 shell（POSIX / Windows bash / Git Bash），`getShellEnv` 组装环境，`trackDetachedChildPid` / `untrackDetachedChildPid` 记录子进程，`killProcessTree` 在超时/abort 时杀整个进程树（Windows 用 taskkill，POSIX 杀进程组）。

### 4.6 端到端串起来（步骤 3.10）

`agent-tools.test.ts` 的链路：

```text
createCodingToolDefinitions / createCodingTools → buildSystemPrompt
faux.setResponses([ bash(失败) → read → edit → bash(通过) → 最终文本 ])
Agent({ initialState:{ systemPrompt, model: faux.getModel(), tools, messages:[] }, streamFn: faux.stream })
agent.prompt("check.js 的测试失败了，修好它")
  → runAgentLoop → streamAssistantResponse(faux.stream) → 收到 toolUse → executeToolCalls
  → prepareToolCall(validateToolArguments) → bash/read/edit 的 execute → toolResult 回填
  → 下一轮 … → 最后一轮无 toolCall → agent_end
断言 toolResult 顺序与 isError、最终回答、文件内容与 agent_end 为最后一个事件
```

## 五、核心行为说明

1. **工具 schema 与校验**：工具用 `typebox` 写 JSON Schema，`validateToolArguments`（M2）用
   `@earendil-works/pi-schema` 编译并 `coerce: true`。
2. **read 的选行**：`resolveReadPathAsync` 解析路径；`offset` 为 1-indexed；可流式范围走
   `readLocalFileChunks` + `selectLinesFromStream`（只缓存会展示的行），异常范围回退整文件切片；
   首行超 50KB 给出 `bash: sed -n ...` 回退提示；2000 行/50KB 截断给出 `Use offset=N to continue.`。
3. **edit 的匹配**：先 `normalizeToLF` 再在规范化内容上做**唯一精确匹配**；多个 edit 都基于原文匹配、
   逆序应用，重叠报错；替换后内容不变报错；`generateEditDiff` 在写文件前计算；写回规范化后的内容（LF）。
4. **bash 的输出**：`OutputAccumulator` 增量解码 UTF-8、只保留尾部窗口；超限时把完整输出落到临时文件
   （`output-files.ts`，权限 0600），文本给出 `Showing lines ...` 与 `Full output: <path>`；
   非零退出码返回 `isError: true`；超时与 abort 抛错并由 Agent 转成错误 toolResult。
5. **并发写保护**：write / edit 都走 `withFileMutationQueue`，按真实路径（Windows 大小写折叠）串行化同一文件操作。
6. **OpenAI 协议的流映射**：`delta.content` → `text_start / text_delta / text_end`；
   `delta.tool_calls` → `toolcall_start / toolcall_delta / toolcall_end`，参数分片只是文本累积，
   结束时 `parseToolCallArguments` 解析为 `arguments` / 写入 `argumentsError`；
   `finish_reason` 映射 stop/length/toolUse/error；usage 由 `parseChunkUsage` 拆分 cache 字段；
   所有错误（HTTP、网络、abort）编码为 `error` 事件并产出最终 `AssistantMessage`。
7. **print CLI**：把 `buildSystemPrompt` 文本放进 `initialState.systemPrompt`；工具声明由 `Agent`
   写入 system 消息的 `toolsAdded`；订阅 `message_update` 流式打印文本，`--json` 逐行打印 Agent 事件对象。
8. **system prompt**：默认 5 段 `preamble / tools / rules / model / cwd`；仅当选中 bash 且没有
   grep/find/ls 时给出 bash 文件操作规则；工具 snippet/guideline 来自工具定义。

## 六、与原实现的差异

### 1. 工具能力的裁剪（当前验收必需行为之外全部删除）

| 文件 | 保留 | 删除（推迟原因） |
|---|---|---|
| `edit-diff.ts` / `edit.ts` | `normalizeToLF`、精确匹配唯一替换、重叠/无变化校验、`generateEditDiff` + diff 窗口 | `normalizeForFuzzyMatch` / `fuzzyFindText`（Unicode 模糊匹配）、`widenReplacementsToLines`、BOM/CRLF 原样保留（`applyReplacementsToOriginal`、`getLineEndingAt`、`splitBom`）、`generateUnifiedPatch` / `computeEditDiff`、`prepareArguments` 旧格式兼容（新工具只用当前 schema） |
| `bash.ts` | 本地 bash `exec`、超时、abort 杀进程树、输出累积+落盘 | `BashToolOutput` / `structuredContent`、`createShellToolDefinition` / `ShellToolConfig`、Windows PowerShell 工具、`BashSpawnHook` / `commandPrefix` / `exposeSessionEnvironment`（扩展钩子，M6） |
| `read.ts` | 文本流式读取与截断 | 图片读取/缩放（`processImage`、mime 检测、`autoResizeImages`）、`ReadToolOutput` / `readOutputSchema` / `toReadOutput`、`ReadOperations` / `ReadToolOptions` 注入、`ExtensionContext` cwd 覆盖 |
| `write.ts` | 建目录、写入、变更队列 | `WriteOperations` / `WriteToolOptions` 注入、`ExtensionContext` |
| `ls.ts` / `find.ts` / `grep.ts` | — | 整个文件删除：当前 CLI 只注册 read/bash/edit/write，纯主流程收窄后推迟到 M6（连同 `tools-manager.ts` 与 `search` / `grep` 测试） |
| `system-prompt.ts` | preamble/tools/rules/model/cwd、`selectedTools`/`toolSnippets`/`toolGuidelines`/`model`/`cwd` | `customPrompt` / `forceSystemPrompt`、`hiddenTools`、`promptGuidelines`、`appendSystemPrompt`、`sections`、`contextFiles`、`normalizeBuildSystemPromptOptions`、`buildSystemPromptState`、`diffSystemPromptSections`、docs/skills 段 |
| `tools/index.ts` | `createCodingToolDefinitions` / `createCodingTools`（4 工具） | `createTool` / `createToolDefinition`、`createReadOnly*` / `createAll*`、`ToolName` / `allToolNames` / `ToolsOptions`、PowerShell 工具 |
| `extensions/types.ts` / `tool-definition-wrapper.ts` | 最小 `ToolDefinition` + `wrapToolDefinition(definition)` | `ExtensionContext` / `ExtensionToolContext` / `ReadonlySessionManager`、`renderShell`、`prepareArguments`、`outputSchema`、`ToolContextFactory`、`wrapToolDefinitions` |
| `utils/paths.ts` / `path-utils.ts` | 路径规范化、存在性、读路径解析 | `expandPath`、`resolveReadPath`（同步版）、`fileExists` 等无调用方导出 |
| `utils/child-process.ts` | `waitForChildProcess` | `spawnProcess` / `spawnProcessSync`（cross-spawn 封装） |
| `utils/shell.ts` | POSIX/Git Bash 配置、环境、进程树、PID 跟踪 | PowerShell 配置（`POWERSHELL_ARGS` / `getPowerShellConfig`）、`sanitizeBinaryOutput`、`killTrackedDetachedChildren`（当前无进程退出清理调用方） |
| `utils/text.ts` | - | 整个文件删除（`splitBom`/`stripBom` 无引用） |

说明：3.7 的 `ls` / `find` / `grep` 工具与测试已删除并推迟到 M6；`createCodingTools` 只返回 CLI 使用的
`read/bash/edit/write` 四个工具（原仓库的 `createReadOnlyTools` / `createAllTools` 也已推迟）。

### 2. 没有 UI renderer、图片、扩展系统

- 去掉 `renderers/*` 的 spread（依赖 `pi-tui` / Theme）。
- `read` 不含图片与 `imageUnsupportedByModel`。
- 没有扩展宿主：没有事件总线、命令/工具注册表、模型注册表、嵌套工具、dispose。

### 3. `ls` / `find` / `grep` 与 `tools-manager.ts` 推迟到 M6

当前 CLI 只注册 read/bash/edit/write，因此纯主流程收窄时删除了这三个工具、`tools-manager.ts`（原版本地查找 fd / rg，不下载）及 `search` / `grep` 测试；M6 补回。

### 4. `config.ts` 最小化

只保留 `getBinDir()`（M3 为 `~/.pi/bin`，M4 起改为 `getAgentDir()/bin`），供 `shell.ts` 的 `getShellEnv` 使用。

### 5. OpenAI 兼容适配器是「最小协议子集」

原 `api/openai-completions.ts` 有 1687 行；M3 当前实现 421 行：

| 方面 | 原仓库 | M3 |
|---|---|---|
| 传输 | `openai` SDK + 重试/超时/错误归一化 | 全局 `fetch` POST `/chat/completions`，无重试 |
| system 消息 | 对话中途 system 更新 / `toolsAdded` | `collapseSystemMessages` 折叠为一条前置 system prompt；工具取 `getCurrentTools` |
| reasoning / thinking | 解析 `reasoning_content` 等并回放 | 不解析 thinking |
| 工具协议 | function + grammar custom tools + cache_control | 标准 `type:"function"` tools |
| 参数 | `max_tokens`/`max_completion_tokens`、`toolChoice`、`temperature`、samplingParams | 只发 `model/messages/stream/stream_options/max_tokens/tools`；`options` 只读 `apiKey/signal/maxTokens` |
| 流式工具参数 | `ToolCallArgumentsStream` 产出 partial 对象 | 参数分片字符串累积，`toolcall_end` 时一次解析；`partial` 中 `arguments` 在结束前为 `{}` |
| usage / 费用 | cache write、reasoning tokens、OpenRouter 费用 | 保留 `parseChunkUsage` 字段拆分；cost 全 0 |
| 扩展钩子 | `onPayload` / `onResponse` / `onProviderStreamEvent`、identity headers、sessionId | 都没有；Header 只有 `Authorization` + `Content-Type` |
| 兼容开关 | `compat.*` 自动探测 | 无 compat 层 |
| 消息清洗 | tool id 规范化、跨模型 `transformMessages` | 原样使用 id；只做文本/工具/结果转换与代理对清洗 |
| 错误文本 | `normalizeProviderError` + `formatProviderError` | `HTTP <status>: <body 前 4000 字符>` 或异常 message |

### 6. print CLI 最小化

- 不写 JSONL 会话（M4）；不做 `--continue` / `--resume` / 交互模式（M4/M6）；
- 不读配置文件与模型目录，只读 env/参数；
- `--json` 输出的是 Agent 事件对象（每行一个 JSON），不是原仓库 print 模式的事件格式。

### 7. TypeScript 严格度带来的纯类型改动

`noUncheckedIndexedAccess` 下对确定存在的索引访问补了 `!`（`paths.ts` 1、`truncate.ts` 4、
`output-accumulator.ts` 3、`edit-diff.ts` 13、`json-parse.ts` 1、`read.ts` 的 `?? ""`），
运行时行为不变。

### 8. 依赖清理

- `packages/ai`：删除 `partial-json`；`packages/coding-agent`：删除 `cross-spawn`；根：删除 `@types/cross-spawn`。
- `package-lock.json` 由 `npm install` 更新。

## 七、遗留到后续阶段

- M4：SessionManager / JSONL 持久化、session 树、`--continue` / `--resume`、分支。
- M5：`convertToLlm` 完整策略、错误重试/退避、上下文溢出与 compact。
- M6：交互 CLI、队列/turn 钩子/扩展宿主/事件闭环、`prepareArguments` 兼容与 `structuredContent`（若扩展需要）、补回 `ls` / `find` / `grep` 工具与 `tools-manager.ts`。
- 非主线（按需）：fd/rg 自动下载、图片读取与缩放、PowerShell 工具、UI renderer、模糊匹配/Unicode 归一化、
  BOM/CRLF 原样保留、unified patch、完整 OpenAI compat / reasoning / toolChoice / temperature / streaming-json 层。
