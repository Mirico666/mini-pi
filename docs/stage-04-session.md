# 阶段四：会话树与 JSONL 持久化（M4，对应原仓库 `packages/coding-agent/src/core/session-manager.ts`）

> 唯一事实依据：`D:/study_ai/pi`。
> 原则：只保留 CLI 主流程（`create` / `open` / `continueRecent` / `appendMessage` / `buildSessionContext`）实际用到的代码；
> 会话树的核心模型与写入 / 读取 / 恢复规则按原仓库设计实现。非对话条目、树 / 分支 API、内存模式等
> 当前 CLI 没有入口的机制推迟到 M6（详见「与原实现的差异」与「遗留到后续阶段」）。

## 核心链路学习重点（先看这里）

> 这一节只回答「哪些是主链路的核心、哪些是辅助胶水」，便于按优先级读代码。
> 符号逐项对照见下一节，逐行走查见「M4 新增功能的调用链路」。

### 核心文件 / 方法 / 结构（主链路必读）

| 文件 | 核心结构 / 方法 | 为什么是核心 |
|---|---|---|
| `packages/coding-agent/src/core/session-manager.ts`（条目类型） | `SessionHeader`、`SessionEntryBase`、`SessionMessageEntry`、`SessionEntry`、`FileEntry`、`SessionContext`、`CURRENT_SESSION_VERSION` | JSONL 文件结构与条目模型，读写两端共用 |
| 同上（写入主线） | `SessionManager`：`create` / `newSession`、`appendMessage`、`_appendEntry`、`_persist`、`_hasConversation`、`_rewriteFile` | append-only 与懒落盘规则：首次 user/assistant 才 `mkdir + openSync(wx)` 写全量，之后 `appendFileSync` 追加；写失败回滚内存与 leaf |
| 同上（读取与恢复） | 静态 `open` / `continueRecent`；`loadEntriesFromFile`、`_setSessionFile`、`_loadEntries`、`_buildIndex`、`getDefaultSessionDir`、`findMostRecentSession`、`sessionCwdMatches`；`buildSessionContext`、`buildSessionPath`、`sessionEntryToContextMessages` | 从文件重建索引与 leaf，并把根→叶路径上的 message 投影成模型消息 |
| `packages/ai/src/utils/uuid.ts` | `uuidv7` | 会话 id 与文件名规则的基础 |
| `packages/coding-agent/src/config.ts` | `ENV_AGENT_DIR`、`getAgentDir` | 默认目录 `~/.pi/agent/sessions/--<cwd>--` 的来源（支持 `PI_CODING_AGENT_DIR` 覆盖） |
| `packages/coding-agent/src/cli.ts` | `parseArgs`（`--continue` / `--resume`）、`main` 中的会话选择 → `buildSessionContext().messages` → `Agent.initialState.messages` → 初始 system 落盘 → `message_end` 追加 | M4 把持久化接入运行时的最小方式（M6 由 `AgentSession` 统一） |

阅读顺序：条目类型与 `FileEntry` → `appendMessage` / `_appendEntry` / `_persist`（写盘规则）→ `loadEntriesFromFile` / `open` / `_setSessionFile` / `_loadEntries` / `_buildIndex`（读盘）→ `buildSessionContext` / `buildSessionPath`（恢复）→ `continueRecent` / `findMostRecentSession`（按 cwd 找最近会话）→ `cli.ts` 集成。

### 辅助 / 胶水代码（了解作用即可，不影响主流程理解）

| 文件 | 方法 / 符号 | 作用 |
|---|---|---|
| `packages/coding-agent/src/core/session-manager.ts`（访问器） | `getCwd`、`getSessionDir`、`getEntries` | CLI 与内部使用的小接口（`getCwd` 供工具与 prompt） |
| 同上（内部与解析） | `createSessionId`、`generateId`、`parseSessionEntryLine`、`parseSessionHeaderCandidate`、`readSessionHeader`、`getSessionHeaderCwd`、`getDefaultSessionDirPath`、`buildEntryIndex`、`pathsEqual`（`utils/paths.ts`） | id 生成、JSONL 解析、header 读取、路径比较等支撑函数 |
| 测试 | `session-manager.test.ts` 的 `makeTempDir`、`makeUsage`、`userMsg`、`assistantMsg`、`msgEntry`、`textOf`、`readJsonl`、`sessionFiles`、`onlySessionFile`、`buildContextTexts`、`toolA` / `toolB` | 测试夹具（自写） |

## 一、本阶段做了什么（4.1–4.6；4.7 / 4.8 推迟）

| 步骤 | 内容 | 落地位置 | 验收结果 |
|---|---|---|---|
| 4.1 | 条目类型：header、entry 基类（id / parentId / timestamp / type）、message 条目 | `core/session-manager.ts` | `message` 条目可构造、append 后形成同一条 parentId 链；`session_info` / `label` / `custom` 推迟到 M6 |
| 4.2 | `SessionManager` 写：目录 / 文件名规则、append、维护当前 leaf | `core/session-manager.ts`、`config.ts` | 文件名 `<时间戳>_<uuidv7>.jsonl`；只有 system 消息时不落盘，首条 user/assistant 消息时才创建文件；之后按行追加 |
| 4.3 | 读与建树：加载 JSONL → 父子链 → 定位叶子 → 根到叶路径 | `core/session-manager.ts` | 坏行跳过、缺失末尾换行补齐、非 session 文件不改动；`open` 后续 append 挂在旧叶子下 |
| 4.4 | `buildSessionContext`：只把当前 leaf 路径上的对话消息还原为模型消息 | `core/session-manager.ts` | 支持显式 leafId、找不到回退最后条目、孤儿节点只回溯自身 |
| 4.5 | system 增量：`sections` / `toolsAdded` / `toolsRemoved` 的写入与 replay | `core/session-manager.ts`、`cli.ts`、`ai/utils/uuid.ts` | system 条目原样落盘；重新打开后 `getCurrentSystemMessage` / `getCurrentTools` 能还原合并后的 sections 与当前工具集 |
| 4.6 | `--continue` / `--resume`：重启进程恢复最后一个叶子并继续 | `cli.ts`、`session-manager.ts` | 本地 mock OpenAI 冒烟：三次运行分别带 `--continue`、`--resume <file>`，请求中的消息逐轮累积且 file entries 连续 |
| 4.7 | 分支：`/tree`、`/fork`、`/clone`，切换叶子不影响另一条分支 | — | **推迟到 M6 6.5**（本轮收窄删除 `branch` / `resetLeaf` / `getBranch` / `getTree` / `getChildren` / `createBranchedSession` 与对应测试） |
| 4.8 | 非对话条目（label / usage / custom / session_info）落盘但不进入模型上下文 | — | **推迟到 M6**（条目类型与对应方法已删除）；当前验收 resume 后上下文完全一致 |

验证命令：`npm run check` → 15 个测试文件、98 个用例全部通过（M4 新增 10 个用例）。

CLI 冒烟（临时 mock OpenAI 服务，不提交脚本）：
- 第 1 次全新运行：输出 `reply-1`，文件行类型 `session,message,message,message`（system/user/assistant）。
- 第 2 次 `--continue`：输出 `reply-2`，请求消息角色 `system,user,assistant,user`，tools 4 个。
- 第 3 次 `--resume <file>`：输出 `reply-3`，请求消息角色 `system,user,assistant,user,assistant,user`；最终文件 8 行连续 entry。

## 二、功能触发入口与命令

> M4 在 M3 print CLI 上加入会话持久化：`--continue` / `--resume` 选择已有会话，其余运行自动写 JSONL。
> 本节按 **M4 形态** 列入口（当时还没有 M5 的 `--compact`，`--model` 缺省仍是 `PI_MODEL ?? "gpt-4o-mini"`）。
> 命令在仓库根目录执行。

### 2.1 命令行参数速查（仅列 M4 新增 / 变化项）

| 参数 / 环境变量 | 作用 | 说明 |
|---|---|---|
| `--continue` | 恢复当前 cwd 最近的会话继续 | 等价 `SessionManager.continueRecent(cwd)`；默认目录 `~/.pi/agent/sessions/--<cwd>--/` 按 mtime 找最近 `.jsonl`；无会话时退化为新建 |
| `--resume <session.jsonl>` | 打开指定会话文件继续 | 必须带路径（缺路径抛 `--resume requires a session file path`）；与 `--continue` 互斥（同时传抛 `--resume and --continue cannot be used together`） |
| `--cwd <dir>` | 新会话的工作目录；对 `--resume` 是 header cwd 的覆盖 | 不传 `--cwd` 时恢复会话用 header 中记录的 cwd |
| `PI_CODING_AGENT_DIR` | 覆盖 agent 根目录（默认 `~/.pi/agent`） | 会话文件位于 `<agentDir>/sessions/--<cwd>--/<ISO 时间戳>_<uuidv7>.jsonl` |
| `--json` / `--model` / `--base-url` / `--api-key` / `--max-tokens` / `<prompt>` / stdin | 同 M3 | `--max-tokens` 在 M4 仍未透传给 `stream` |

常用命令（用 `PI_CODING_AGENT_DIR` 隔离会话目录，便于观察）：

```bash
export PI_CODING_AGENT_DIR=/tmp/pi-sessions

# 1) 新建会话并落盘
OPENAI_API_KEY=... npm run cli -- "first question"

# 2) 恢复当前 cwd 最近的会话
OPENAI_API_KEY=... npm run cli -- --continue "follow up"

# 3) 恢复指定会话文件
SESSION=$(find /tmp/pi-sessions -name '*.jsonl' | head -1)
OPENAI_API_KEY=... npm run cli -- --resume "$SESSION" "third question"

# 4) 查看落盘内容（每行一个 SessionEntry）
cat "$SESSION"
```

### 2.2 各功能点的触发入口与观察方式

| 功能点 | 触发入口 | 观察 / 验证方式 |
|---|---|---|
| 新建会话 | CLI 不带 `--resume` / `--continue`；库：`SessionManager.create(cwd, sessionDir?)` | 文件路径已确定但未创建；出现首条 user/assistant 消息才创建文件 |
| 打开指定会话 | `--resume <session.jsonl>`；库：`SessionManager.open(path, sessionDir?, cwdOverride?)` | 加载 JSONL，leaf = 最后一条非 header 条目；后续追加挂在该叶子下 |
| 续最近的会话 | `--continue`；库：`SessionManager.continueRecent(cwd, sessionDir?)` | 在默认会话目录按 mtime 倒序找最近 `.jsonl`；无匹配则新建 |
| 消息写入 JSONL（懒落盘） | 自动：CLI 每次 `message_end` 调 `sessionManager.appendMessage(event.message)`；新会话初始 system 消息由 CLI 在开头手动 append（只进内存） | 只有 system 时不落盘；首条 user 消息触发 `mkdir + openSync(wx)` 写 header 与全部内存条目，之后每行 `appendFileSync`；`cat <session>.jsonl` 可见 `session` header 与 `message` 条目 |
| 恢复上下文 | 自动：CLI 启动时调 `sessionManager.buildSessionContext().messages` 作为 `Agent.initialState.messages` | `--resume` / `--continue` 后首轮请求带历史消息；不会重复插入 system |
| system 增量落盘与回放 | 自动：`declareToolChanges` 产生的 system 消息在 `message_end` 作为普通 `message` 条目落盘；恢复时由 transcript 合并 | `--continue` 后请求的 system prompt / tools 与上一轮一致；`session-manager.test.ts` 的 system replay 用例 |
| 会话文件位置 / 目录规则 | 默认 `<agentDir>/sessions/--<cwd 去掉前导斜杠并把 / \ : 换成 ->--/`；`PI_CODING_AGENT_DIR` 覆盖根目录 | `find "$PI_CODING_AGENT_DIR" -name '*.jsonl'`；文件名 `<ISO 时间戳，把 : 和 . 换成 ->_<uuidv7>.jsonl` |
| 会话管理器库入口 | `getCwd()`、`getSessionDir()`、`getEntries()`、`appendMessage(message)`、`buildSessionContext()`；独立函数 `loadEntriesFromFile(file)`、`findMostRecentSession(dir, cwd?)`、`getDefaultSessionDir(cwd)` | 单测 `session-manager.test.ts` 用临时目录直接验证 |

### 2.3 测试 / 验证命令

| 目的 | 命令 |
|---|---|
| 类型检查 + 全量测试 | `npm run check` |
| 只做类型检查 | `npm run typecheck` |
| 只跑会话管理器用例（懒落盘、open 恢复、resume、system replay、continueRecent 等） | `npx vitest run packages/coding-agent/test/session-manager.test.ts` |

> 本阶段没有 `/tree`、`/fork`、`/clone` 命令，也不支持 `--resume` 无参列出会话（都推迟到 M6）。
> M5 起 CLI 改由 `AgentSession` 接管持久化并新增 `--compact`，命令差异见阶段五第二节。

## 三、文件与函数对照（仅 M4 新增 / 修改）

> 图例同阶段一。M1–M3 已列过的文件与符号不再重复，这里只列 M4 新增 / 修改内容。

### 3.1 新增文件

| 本工程文件 | 原项目对应 | 本工程符号 | 原项目对应 | 状态与差异 |
|---|---|---|---|---|
| `packages/ai/src/utils/uuid.ts` | 同名 | `uuidv7`；内部 `MAX_UUID_V7_TIMESTAMP`、`MAX_SEQUENCE`、`lastOrdinaryTimestamp`、`sequence` | 同名 | 原样搬运（只补中文注释与 `noUncheckedIndexedAccess` 的 `!`）；供会话 ID 生成使用 |
| `packages/coding-agent/src/core/session-manager.ts` | 同名（原 2055 行，当前 542 行） | `CURRENT_SESSION_VERSION`、`SessionHeader`、`SessionEntryBase`、`SessionMessageEntry`、`SessionEntry`、`FileEntry`、`SessionContext` | 同名 | 收窄：只保留 message 一种条目与 header；`SessionHeader` 去掉 `parentSession`；`SessionContext` 只留 `messages`；`UsageEntry` / `CustomEntry` / `LabelEntry` / `SessionInfoEntry` / `SessionTreeNode` / `NewSessionOptions` 删除（M6） |
| 同上 | 同上 | `loadEntriesFromFile`、`findMostRecentSession`、`getDefaultSessionDir`、`sessionEntryToContextMessages`、`buildSessionContext` | 同名 | `loadEntriesFromFile` 原样搬运；`findMostRecentSession` / `getDefaultSessionDir` 保留但去掉了 header 扫描上限细节；`sessionEntryToContextMessages` / `buildSessionContext` 收窄为仅 message 条目（无 compaction / custom_message / branch_summary） |
| 同上 | 同上 | 内部：`createSessionId`、`generateId`、`parseSessionEntryLine`、`parseSessionHeaderCandidate`、`readSessionHeader`、`getSessionHeaderCwd`、`sessionCwdMatches`、`getDefaultSessionDirPath`、`buildEntryIndex`、`buildSessionPath` | 同名 | `readSessionHeader` 简化为 `readFileSync` 按行找 header（原文为分块 + 1MB 扫描上限）；其余原样 / 摘取 |
| 同上 | 同上 | `SessionManager`：`newSession`、`getCwd`、`getSessionDir`、`appendMessage`、`buildSessionContext`、`getEntries`；静态 `create`、`open`、`continueRecent` | 同名 | 只保留 CLI 主流程用到的公开面；无 `isPersisted` / `setSessionFile` / 访问器 / 非对话条目 / 树分支方法；无恒为 true 的 `persist` 字段；`create` 不收 options、`open` 不做旧版本迁移 |
| 同上 | 同上 | 内部：`_setSessionFile`、`_loadEntries`、`_buildIndex`、`_rewriteFile`、`_hasConversation`、`_persist`、`_appendEntry` | 同名 | `_loadEntries` 只取 header 并 `_buildIndex`（无旧版本迁移）；`_buildIndex` 只建 `byId` 与 `leafId`（无 label 表） |
| `packages/coding-agent/test/session-manager.test.ts` | 原仓库对应 `test/session-manager/{tree-traversal,save-entry,load-entries,file-operations,labels}.test.ts` 等 | 10 个用例；本地辅助 `makeTempDir`、`makeUsage`、`userMsg`、`assistantMsg`、`msgEntry`、`textOf`、`readJsonl`、`sessionFiles`、`onlySessionFile`、`buildContextTexts`、`toolA` / `toolB` | 无同名单文件 | `[新增]` 整个测试文件（按 M4 收窄后的主流程重写 / 挑选） |

### 3.2 修改文件

| 本工程文件 | 原项目对应 | 本阶段修改内容 | 状态 |
|---|---|---|---|
| `packages/ai/src/index.ts` | 同名 | 新增导出 `utils/uuid.ts`（`uuidv7`） | 收窄导出（M1–M3 子集基础上追加） |
| `packages/coding-agent/src/config.ts` | 同名 | 新增 `ENV_AGENT_DIR`（`PI_CODING_AGENT_DIR`）、`getAgentDir()`；`getBinDir()` 改为 `join(getAgentDir(), "bin")`（与原文一致，M3 曾简化为 `~/.pi/bin`） | 与原文对齐一部分；其余配置路径仍推迟 |
| `packages/coding-agent/src/utils/paths.ts` | 同名 | 新增 `pathsEqual(left, right)`（原文同名函数，基于 `getPathComparisonKey`） | 补回 M3 推迟的函数 |
| `packages/coding-agent/src/index.ts` | 同名 | 新增导出 `core/session-manager.ts` | 收窄导出 |
| `packages/coding-agent/src/cli.ts` | 原 print CLI `[新增]` 文件 | `PrintArgs` 增加 `continue` / `resume`、`cwd` 改为 `string \| undefined`；`parseArgs` 解析 `--continue`、`--resume <file>`（互斥、缺路径报错）；`main` 增加会话管理器选择、恢复消息、初始 system 落盘、`message_end` 追加持久化；`streamFn` 未使用的首参改 `_model` | 在 M3 自写 CLI 基础上扩展；`/tree` `/fork` `/clone` 命令未加入 |

### 3.3 删除 / 简化说明（本阶段没有移植的原项目代码）

- **条目与上下文类型**：`UsageEntry`、`CustomEntry`、`LabelEntry`、`SessionInfoEntry`、`SessionTreeNode`、`NewSessionOptions`、`ThinkingLevelChangeEntry`、`ModelChangeEntry`、`CompactionEntry`、`BranchSummaryEntry`、`CustomMessageEntry`、`ContextEditEntry`、`ProjectedSessionEntry`、`SessionProjection`、`SessionInfo`、`ReadonlySessionManager`、`SessionListProgress`、`SessionFileCandidate`。
- **非对话条目与标签**：`appendUsage` / `appendCustomEntry` / `appendSessionInfo` / `getSessionName` / `appendLabelChange` / `getLabel`，以及 `labelsById` / `labelTimestampsById`。
- **树与分支访问器**：`getLeafId` / `getLeafEntry` / `getEntry` / `getChildren` / `getTree` / `branch` / `resetLeaf` / `getBranch` / `createBranchedSession`、`getHeader` / `getSessionId` / `getSessionFile` / `isPersisted` / `setSessionFile`。
- **内存模式与显式 id**：`inMemory`、`NewSessionOptions`（`id` / `parentSession`）、`assertValidSessionId`、`SessionManager.create` 第三参、`newSession(options)` 分支；`SessionManager` 去掉恒为 true 的 `persist` 字段。
- **迁移与旧格式**：`migrateV1ToV2`、`migrateV2ToV3`、`migrateToCurrentVersion`、`migrateSessionEntries`、`parseSessionEntries`、`getLatestCompactionEntry`（当前只读写 version 3）。
- **压缩 / 分支摘要感知的上下文**：`getSessionContextSettings`、`projectContextEntry`、`buildSessionProjection`、`buildContextEntries`，以及 `sessionEntryToContextMessages` 中 `custom_message` / `branch_summary` / `compaction` 分支；`SessionContext` 的 `thinkingLevel` / `model` 字段。
- **session 发现与列表**：`buildSessionInfo`、`mapWithConcurrency`、`sortSessionInfos`、`buildSessionInfosWithConcurrency`、`listSessionsFromDir`、静态 `list` / `listAll` / `findById` / `forkFrom`。
- **SessionManager 方法**：`getCustomSessionDir`、`usesDefaultSessionDir`、`appendThinkingLevelChange`、`appendModelChange`、`appendCompaction`、`appendCustomMessageEntry`、`appendContextEdit`、`branchWithSummary`。
- **header 扫描细节**：`SESSION_HEADER_READ_BUFFER_SIZE`、`MAX_SESSION_HEADER_SCAN_BYTES`、`SessionHeaderScanLimitError`、`readSessionHeaderForDiscovery`、超大 header 预加载回退。
- **原文简化点**：`readSessionHeader` 用 `readFileSync` 整文件按行查找（原文分块读取并限制 1MB）；`config.ts` 的 `getSessionsDir()` 未保留，会话根目录由 `getDefaultSessionDirPath` 直接拼 `getAgentDir()/sessions/...`。

## 四、M4 新增功能的调用链路

> 只描述 M4 新增 / 改动的链路；M3 已有的 `parseArgs → createCodingToolDefinitions / buildSystemPrompt →
> new Agent → agent.prompt → 事件订阅` 见阶段三文档。

### 4.1 总览

```text
cli.ts main()
 ├─ 选择会话
 │   ├─ --resume <file>  → SessionManager.open(file, undefined, args.cwd)
 │   ├─ --continue      → SessionManager.continueRecent(cwd)
 │   └─ 默认             → SessionManager.create(cwd)
 │                          → newSession()：uuidv7 sessionId + header + 文件名；leafId=null；flushed=false
 ├─ cwd = sessionManager.getCwd()               // 恢复时优先用 header 里记录的 cwd
 ├─ 组装 tools / system prompt（M3 链路，cwd 取自会话）
 ├─ existingMessages = sessionManager.buildSessionContext().messages
 ├─ new Agent({ initialState: { systemPrompt, model, tools, messages: existingMessages } })
 ├─ 新会话且 existingMessages 为空 → appendMessage(agent.state.messages[0])  // 初始 system 只进内存
 └─ agent.subscribe(event =>)
      └─ message_end → sessionManager.appendMessage(event.message)
             └─ appendMessage → _appendEntry → _persist
                  ├─ 首次出现 user/assistant：mkdir + openSync(wx) 写 header 与全部内存条目
                  └─ 已落盘后：appendFileSync 追加当前条目一行
```

### 4.2 三条会话入口的内部链路

| 入口 | 调用链 | 结果 |
|---|---|---|
| 新建 `SessionManager.create(cwd, sessionDir?)` | `new SessionManager(cwd, sessionDir, undefined)` → `newSession()`：`createSessionId()`（uuidv7）生成 `sessionId`，写 `SessionHeader`（`version=3`），拼 `<ISO 时间戳去 : .>_<sessionId>.jsonl`，清空索引 | 文件路径已定但未创建；首条 user/assistant 前不落盘 |
| 恢复 `SessionManager.open(path, sessionDir?, cwdOverride?)` | `resolvePath(path)` → 未传 cwdOverride 时 `readSessionHeader(path)` 取 `header.cwd` → `new SessionManager(cwd, …, sessionFile)` → `_setSessionFile` → `loadEntriesFromFile` → `_loadEntries`（取 header、保留 `fileEntries`） → `_buildIndex`（重建 `byId`、`leafId`=最后一条非 header 条目） → `flushed=true`；空文件建 header 并写入；非 session 文件抛错 | 复用已有文件，后续 append 接到最后叶子 |
| 续最近 `SessionManager.continueRecent(cwd, sessionDir?)` | `getDefaultSessionDir(cwd)`（`~/.pi/agent/sessions/--<cwd 转义>--`，不存在则创建） → `findMostRecentSession(dir[, cwd])`：读 `.jsonl` 按 `mtimeMs` 倒序，逐个 `readSessionHeader`；仅在自定义 `sessionDir` 时再用 `sessionCwdMatches` 比较 header cwd → 命中则 `new SessionManager(…, mostRecent)` 走 `_setSessionFile`；否则 `newSession()` | 无会话时退化为新建 |

### 4.3 消息写入链（从 Agent 事件到 JSONL）

1. `cli.ts` 在 `agent.subscribe` 里监听 `message_end`，调用 `sessionManager.appendMessage(event.message)`。
2. `appendMessage` 生成 `SessionMessageEntry`（`generateId(byId)` 8 位 hex，冲突退回完整 UUID；`parentId = leafId`；`timestamp = now`），交给 `_appendEntry`。
3. `_appendEntry`：先 `fileEntries.push`、`byId.set`、`leafId = entry.id`，再调用 `_persist(entry)`。
4. `_persist`：
   - `flushed=false`：只有 `_hasConversation()`（存在 user/assistant message entry）时才落盘，`mkdirSync` 后 `openSync(file, "wx")` 把内存中的 header 与全部条目顺序写一遍，`flushed=true`。所以新会话写初始 system 消息时（只有 system，没有 user/assistant）文件不会出现。
   - `flushed=true`：`appendFileSync` 追加 `JSON.stringify(entry) + "\n"` 一行。
   - 首条 user 消息触发首写时，`fileEntries` 里已经有 header、初始 system、这条 user，于是一次性写入；assistant、system 增量、toolResult 随后各追一行。
5. 写盘抛错时 `_appendEntry` 回滚内存：`fileEntries.pop()`、`byId.delete(entry.id)`、`leafId = previousLeafId`，再抛出。
6. system 增量走同一链路：`agent-loop` 的 `declareToolChanges` 产生带 `sections` / `toolsAdded` / `toolsRemoved` 的 system 消息，`message_end` 时作为普通 `message` 条目落盘；恢复后由 `getCurrentSystemMessage` / `getCurrentTools` 合并（OpenAI 适配器请求时同样调用 `collapseSystemMessages` / `getCurrentTools`）。

### 4.4 恢复上下文的链路

```text
SessionManager.buildSessionContext()
  → buildSessionContext(getEntries(), this.leafId, this.byId)
  → buildSessionPath(entries, leafId, byId)
        leaf = leafId 指定条目，否则 entries 最后一项
        while current: path.push(current); current = byId.get(current.parentId)
        path.reverse()                       // 根 → 叶
  → path.flatMap(sessionEntryToContextMessages)
        每条 message 条目映射为它的 message
  → SessionContext { messages }
```

- `cli.ts` 把这份 `messages` 作为 `Agent` 的 `initialState.messages`；`createMutableAgentState` 仅在 `messages[0]` 不是 system 时才补初始 system，因此带 system 的持久化会话恢复后不会重复插入 system 提示。
- 恢复后的 system prompt 与工具声明来自历史中的 system 消息，而不是重新计算；当前会话格式里只有 message 条目，所有路径上的条目都会按顺序成为模型消息。

## 五、核心行为说明

1. **JSONL 结构**：第一行 `SessionHeader`：`{ type: "session", version: 3, id, timestamp, cwd }`；后续每行一个 `SessionMessageEntry`：`{ type: "message", id, parentId, timestamp, message }`。`id` 为 8 位 hex（碰撞检查，失败退回完整 UUID）；会话 `id` 为 UUIDv7。
2. **目录与文件名**：默认目录 `getAgentDir()/sessions/--<cwd 去掉开头斜杠、把 / \ : 换成 ->--`；文件名 `<ISO 时间戳，把 : 和 . 换成 ->_<sessionId>.jsonl`。支持 `PI_CODING_AGENT_DIR` 覆盖 agent 目录。
3. **懒落盘**：`newSession` 只生成 header 与文件路径；`_persist` 在 `flushed=false` 时检查 `_hasConversation()`（存在 user/assistant 消息），不满足则只在内存；首次满足时 `mkdir` + `openSync(..., "wx")` 写入 header 与内存中所有条目；之后每次 `_appendEntry` 走 `appendFileSync` 追加一行。写入失败会把本条从 `fileEntries` / `byId` 回滚并恢复 leaf。
4. **append 与 leaf**：每次 `appendMessage` 生成 `parentId = leafId` 的新 entry，入内存后 `leafId = entry.id`；加载时 `leafId` 取最后一条非 header entry。`buildSessionContext` 从 `leafId` 沿 `parentId` 回溯到根。
5. **恢复**：`SessionManager.open(path, sessionDir?, cwdOverride?)` 读取 header 的 cwd（除非显式覆盖），`_loadEntries` 重建 `byId` 与 `leafId`（最后一条非 header entry）；`buildSessionContext` 用 `buildSessionPath` 从 leaf 沿 `parentId` 回溯到根再 reverse，映射每个 `message` 条目为消息。历史 entry 只追加不修改。
6. **system 增量持久化**：CLI 新建会话时先把 `agent.state.messages[0]`（`createInitialSystemMessage` 生成的初始 prompt + `toolsAdded`）写入 session；Agent 循环后续产生的 system 消息（`declareToolChanges` 等）在 `message_end` 时按普通 message entry 落盘，保持原有 `sections` / `toolsAdded` / `toolsRemoved` 字段。恢复后用 `getCurrentSystemMessage` / `getCurrentTools` replay 出合并后的 sections 与当前工具集（OpenAI 适配器本身也调用 `collapseSystemMessages` / `getCurrentTools`）。
7. **resume / continue**：`--continue` 用 `continueRecent(cwd)` 在默认目录（或自定义 `sessionDir`）中按 mtime 找最近且 header cwd 匹配的会话；`--resume <file>` 调 `open(file)`；恢复后把 `buildSessionContext().messages` 作为 `Agent` 的 `initialState.messages`，订阅的 `message_end` 继续追加到同一文件。无匹配时新建会话。

## 六、与原实现的差异

### 1. `session-manager.ts` 的裁剪范围

| 方面 | 原仓库 | M4 当前 |
|---|---|---|
| 条目类型 | message / usage / custom / label / session_info / model_change / thinking_level_change / compaction / branch_summary / custom_message / context_edit | 只保留 message |
| 会话上下文 | `buildSessionProjection` + `buildContextEntries` 处理 compaction 裁剪、`systemMessage`、context_edit 覆盖，并返回 `messages/thinkingLevel/model` | `buildSessionContext` 直接投影根→叶路径的 message 条目，只返回 `messages` |
| 非对话条目与标签 | `appendUsage` / `appendCustomEntry` / `appendSessionInfo` / `getSessionName` / `appendLabelChange` / `getLabel`，`labelsById` / `labelTimestampsById` | 删除（推迟到 M6） |
| 树与分支 | `getTree` / `getChildren` / `getEntry` / `getLeafId` / `getHeader` / `branch` / `resetLeaf` / `getBranch` / `createBranchedSession` | 删除（推迟到 M6 6.5） |
| 内存模式与构造选项 | `inMemory` / `NewSessionOptions(id, parentSession)` / `assertValidSessionId` / `create` 第三参 / `SessionHeader.parentSession` | 删除（CLI 只用落盘会话） |
| 迁移 | v1→v2（补 id/parentId、firstKeptEntryIndex）、v2→v3（hookMessage→custom） | 无；只写 / 读 version 3 |
| 发现与列表 | `list` / `listAll` / `findById` / `forkFrom`、并发加载进度、header 1MB 扫描上限 | 只有 `findMostRecentSession`、`continueRecent`、`open`；`readFileSync` 简化 header 读取 |

### 2. CLI 集成方式的差异

- 原仓库由 `AgentSession` / 运行时统一管理会话、消息落盘与初始 system prompt；本工程还没有 `AgentSession`，M4 把最小持久化逻辑直接写在 `cli.ts`：选择 `SessionManager` → 恢复消息 → Agent 新建会话时手动把初始 system 消息追加到 session → 在 `message_end` 回调中追加消息。
- `--resume` 需要显式文件路径；原仓库的 `--resume` 可不带路径弹出 session 选择器（依赖 M6 的列表 / 交互 UI）。`--continue` 含义与原文一致：恢复当前 cwd 最近的会话。
- `/tree`、`/fork`、`/clone` 的交互命令 UI 与底层树 / 分支 API 均未实现，一起推迟到 M6 6.5 补回。
- 原 CLI 的会话格式输出、session JSONL 额外字段（模型 / 思考级别变更、compaction、branch_summary、label / usage / custom / session_info）在 M4 不会产生。

### 3. `config.ts` / `paths.ts` / `ai` 包的变化

- `getBinDir()` 从 M3 简化版 `~/.pi/bin` 改为 `getAgentDir()/bin`（默认 `~/.pi/agent/bin`），并新增 `ENV_AGENT_DIR`、`getAgentDir()`；会话目录由 `getDefaultSessionDirPath` 直接拼 `getAgentDir()/sessions/...`（不单独保留 `getSessionsDir()`），与原文路径规则一致。
- `paths.ts` 补回 `pathsEqual`（原文已有），仅用于会话 cwd 比较与 `continueRecent` 过滤。
- `packages/ai` 新增 `utils/uuid.ts`（`uuidv7` 原样搬运）并在 `index.ts` 导出；会话 ID 与原仓库一致使用 UUIDv7。

### 4. 测试范围

原仓库 `test/session-manager/` 有 8 个测试文件（含 200k 条目深链、超长文件、并发 / 取消列表、迁移、自定义 session id 等）；M4 用 10 个用例覆盖当前主流程子集（append 链、load 坏行 / 补换行、open 恢复与续写、buildSessionContext 路径规则、懒落盘、resume、system replay、continueRecent、Agent 恢复全流程）。树 / 分支、非对话条目与内存模式的用例随功能删除。

## 七、遗留到后续阶段

- M5：`CompactionEntry`、`appendCompaction`、`buildContextEntries` / `buildSessionProjection` 压缩裁剪、`SessionContext.thinkingLevel/model`；
- M6：`AgentSession` 统一运行时（由它负责消息持久化 / 恢复，替换 CLI 内的临时逻辑）、交互 CLI 的 `/tree` `/fork` `/clone` 命令与 session 选择器、`--resume` 无参列表；补回本轮删除的非对话条目（usage / custom / label / session_info 及 `getTree` / `getChildren` / `getEntry` / `getLeafId` / `getHeader` / `branch` / `resetLeaf` / `getBranch` / `createBranchedSession`）、`inMemory`、`NewSessionOptions` / `assertValidSessionId`、`getSessionsDir`、`custom_message` / `branch_summary` / `context_edit` 条目与扩展相关持久化；
- 非主线（按需）：v1/v2 旧会话迁移、`list` / `listAll` / `findById` / `forkFrom`、超大 header 的 1MB 扫描上限与分块发现优化。
