# Agent 上下文与工具结果压缩系统设计（修订版）

状态：P0 / P1 / P2 全量实现与本地联调验收完成（含 `pro` 同步）

关联 Issue：[labring/FastGPT#8711](https://github.com/labring/FastGPT/issues/8711)

最后更新：2026-12-09

---

## 1. 背景与目标

FastGPT 当前的 Agent Loop 存在两套压缩链路：**单条工具结果压缩**（`compressToolResponse`）和**对话历史压缩**（`compressRequestMessages`）。随着工具返回体量增大与多轮复杂任务增多，现有机制暴露出以下系统性问题：

1. **工具结果有损压缩不可逆且存在大输出漏口**：超过模型上下文 `20%` 的 JSON 结果会被压成 `summarizeJsonStructure`（丢弃 `>100` 字符标量、全局去重后丢失字段与记录的归属关系、数组仅采样首尾 `[0]` 与 `[length - 1]`）；文本清理会直接删掉 URL、UUID、ISO 时间戳；超过 `50%` 还会并发调用主模型做分块 LLM 压缩，成本高、延迟大且仍会丢精确事实。此外，`read_files`（大文档解析）与子工具交互恢复路径目前直接跳过压缩，而压缩分支还会丢弃工具一并返回的 `image_url` parts。
2. **工具阈值仅按上下文比例计算，超大窗口下失真**：对 `1M` 上下文模型，`20%` 意味着单次工具返回可直出 `200K tokens`，既浪费积分又稀释模型注意力。
3. **历史消息压缩只有“一刀切全折叠”，缺少前置减负**：请求上下文达 `80%` 时，`compressRequestMessages` 会把全部非 `system/developer` 历史一次性压成单条 `<context_checkpoint>`，刚完成的最近 `1~2` 步也被折叠，容易引发“失忆”或重复调工具；已完成历史轮的 `reasoning_content` 与早期轮次的旧大工具结果/旧媒体未做前置清理。
4. **预算估算偏差与现网暗坑**：`tiktoken` 与不同模型厂商存在分词偏差，且未扣除 `maxResponse`/推理余量，多模态媒体在 `countGptMessagesTokens` 中仅按 `[image]`（3~4 tokens）计费；同时摘要请求自身无输入上限控制，一旦真发生上下文溢出，摘要调用本身会再次溢出导致无法自愈。

### 核心目标

构建一套**确定性优先、原文可按需无损回查、KV-Cache 友好、不依赖 Agent Sandbox、全链路兼容主仓与 `pro`** 的四级阶梯式上下文治理架构（**L1 → L2 → L3 → L4**）：

- **P0（落地 Issue #8711 与高危止血）**：双轨 Spill 存储（无 `chatId` 走内存、有 `chatId` 走 `S3PrivateBucket` gzip 信封 + 层级前缀 + `24h` TTL + 删除会话联动）、升级版保记录归属 JSON 预览、支持行号/grep/结构化且可并发的 `read_tool_output`、统一接入 `read_files`/子工具交互恢复/`pro` 入口，并顺手修复 4 处阻塞级现网暗坑。
- **P1（精准预算、思考清理、L2 与 L4）**：扣除 `maxResponse` + 受保护的上游 `prompt_tokens` 动态校准 + 独立媒体启发式权重；轮次边界确定性清理历史 `reasoning_content`；L2 滞回轻量剪枝（独立事件不伪造压缩卡片）；L4 同 `responseId` 静默单次溢出自愈与确定性紧急兜底；工具侧逐步取消破坏性正则与高成本分块 LLM 压缩。
- **P2（L3 安全加固版留尾滚动 Checkpoint）**：修复 `isContextCheckpointMessage` 与 `filterGPTMessageByMaxContext` 隐藏 Bug；摘要输入改紧凑纯文本并设硬上限；用**安全加固版自包含尾部快照 `contextCheckpointTail`** 实现留尾多轮回放（天然契合数据库四层 `_id >= checkpoint._id` 截断，零 DB 迁移）。

---

## 2. 现状核查与现网暗坑清单

在敲定设计前，先记录经源码逐行核实的关键现状与必须同步修复的 4 处现网陷阱：

| 维度 | 现行代码位置 | 现状事实 |
| --- | --- | --- |
| **Tool Response 持久化** | `loop/base.ts:816-865`、`assistantResponses/eventCollector.ts:219` | `ChatItem` 中写入的是压缩后的 `toolFinalResponse`，原始大输出**完全未留存** |
| **Message 历史持久化与四层硬截断** | `chat/controller.ts:237-270`、`dispatch/utils/index.ts:259-320`、`global/core/chat/adapt.ts:74-117`、`pro/.../workflowBuilder/task/entity.ts:255-296` | 对话历史只追加不删除（人看全量），但**数据库查询层（含 `pro`）直接按 `_id >= 最新 checkpoint._id` 硬截断**，早于 checkpoint 的旧 `ChatItem` 不会加载到内存中 |
| **审核顺序与多模态** | `loop/index.ts:520`、`loop/base.ts:858-860` | 到达压缩逻辑的 `response` 已通过内容审核；但 `isCompressed === true` 时会直接用纯文本覆盖 `toolMessageContent`，**丢弃工具返回的 `image_url` parts** |
| **`pro` 子模块直调入口** | `pro/.../workflowBuilder/runner.ts:581-635`、`pro/.../chatAgentHelper/processor.ts` | `workflowBuilder/runner.ts` 绕过 `agent/` 与 `toolcall/` 直接调用 `runAgentLoopCoreWithSummary`；`chatAgentHelper` 携带 `chatId` 与 `ask_user` 跨轮恢复。因此必须在 `agentLoopCore` 共享层统一装配，避免 `pro` 漏接 |

### 必须同步修复的 4 个阻塞级现网暗坑

1. **防死循环签名按 `arguments.length` 判重，会杀死 `read_tool_output` 翻页**（`loop/base.ts:621,715-726`）：
   - 现行代码以 `${name}:${arguments.length}` 作为签名；连续 5 次翻页（如 `offset: 1000→2000→3000→4000→5000` 或 `tickets[0]→tickets[4]`）长度完全一致，第 6 次会被强置 `tool_choice: 'none'` 中断。
   - **修复**：改为基于规范化参数内容哈希（`${name}:${sha256(arguments)}`）判重。
2. **摘要请求自身无输入上限，L4 溢出场景会二次溢出**（`compress/index.ts:639-697`、`prompt.ts:99-162`）：
   - 现行 `formatMessagesForCheckpoint` 采用 `JSON.stringify(..., null, 2)` + XML 包装 + 系统提示词，会把已超窗的历史再膨胀 20%~30%，导致摘要模型先报超长并返回空文本、原样退回超长消息。
   - **修复**：改为紧凑纯文本 transcript，对摘要输入设硬上限（超限则分批滚动或先截旧项），并为 L4 补齐确定性紧急降级兜底。
3. **`isContextCheckpointMessage` 强依赖结尾标签**（`llm/utils.ts:155-177`）：
   - 现行逻辑要求 `content.endsWith('</context_checkpoint>')`，在末尾追加 `<active_tool_output_refs>` 或业务恢复块（如 `getCheckpointContext()`）会破坏识别，导致 checkpoint 在裁剪时被当普通消息丢弃。
   - **修复**：所有确定性附加块（`<active_plan>`、`<active_tool_output_refs>`、`checkpointContext`）统一置于 `<context_checkpoint>` 之前或统一外层包裹标签，并同步收敛 `isContextCheckpointMessage`。
4. **`filterGPTMessageByMaxContext` 静默丢弃 checkpoint 后前导非 `user` 尾部**（`llm/utils.ts:206-243`）：
   - 逆序分组循环仅在遇到 `role === 'user'` 时才提交分组，循环结束后未 flush 残余 `tmpChats`；当 L3 在工具中途切分出以 `assistant(tool_calls)` 开头的保留尾部时，该段尾部会被静默清空。
   - **修复**：循环结束后若 `tmpChats.length > 0` 执行 `messageGroups.unshift(tmpChats)`，且 L3 切分优先对齐 `user` 轮边界。

---

## 3. 核心设计原则

1. **单一事实源与无 Sandbox 依赖**：有 `chatId` 的会话统一使用 `S3PrivateBucket`（独立 `tool-spill/` 前缀，绝不混入 `chat/` 用户下载目录）+ `s3_ttls` Outbox；无 `chatId` 的纯无状态调用走有界内存 Store，零网络/DB 写。
2. **确定性手段优先于 LLM 压缩**：先靠轮次边界清理旧思考、L1 确定性预览+按需回查、L2 零成本剪枝解决大部分膨胀，尽可能避免触发高成本 LLM 摘要。
3. **Prompt KV-Cache 友好**：
   - 在新用户轮开始前即剥离已完成历史轮的 `reasoning_content`（不拖到 80% 才改写历史）；
   - 轮次执行中 `requestMessages` 保持严格 append-only，仅越过阈值线时批量收缩；
   - 有任意可触发 spill 工具（业务工具或 `read_files`）时固定注册 `read_tool_output`，不中途改 `tools` 前缀。
4. **模块分层与依赖注入**：`packages/service/core/ai/llm/compress/` 保持纯函数与无存储依赖；`agentLoop` 仅依赖抽象 `AgentToolOutputSpillStore` 端口，具体存储由 `agentLoopCore` / 业务层统一装配。
5. **Fail-Safe 写入、Fail-Closed 读取、全链路脱敏**：落盘失败/超限不阻断原工具调用；读取严格绑定服务端可信租户与会话身份；内部尾部快照与剪枝元数据对外部历史接口和匿名分享链接彻底剥离。

---

## 4. 总体架构：四级阶梯式上下文治理

```mermaid
flowchart TD
    NewTurn["新用户轮进入：边界清理已完成历史轮 reasoning_content（保留当前活跃轮思考）"] --> ToolRun["工具执行完成（业务工具 / read_files / 交互恢复，已过内容审核）"]
    ToolRun --> L1Check{"L1: 单条文本是否超写入预算？"}
    L1Check -->|"未超限 / 无损 json_minify"| AppendMsg["保留文本与图片 parts 追加到 requestMessages（append-only 保 KV-Cache）"]
    L1Check -->|"超限（有损压缩）"| SpillSave["原文落盘（无chatId走内存 / 有chatId走 S3 gzip信封 + 24h TTL）"]
    SpillSave -->|"成功"| PreviewRef["保记录归属预览/头尾预览 + rawOutputRef(spillId) + 保留原图 parts"]
    SpillSave -->|"失败/超配额"| DegradeRef["预览 + available=false + 保留原图 parts"]
    PreviewRef --> AppendMsg
    DegradeRef --> AppendMsg

    AppendMsg --> NextTurn["LLM 请求前：校准预算 = 文本校准 + 媒体启发式权重，扣减 maxResponse"]
    NextTurn --> BudgetCheck{"总估算 >= 有效输入阈值？"}
    BudgetCheck -->|"否"| CallLLM["发起 LLM 请求"]
    BudgetCheck -->|"是"| L2Prune["L2: 滞回剪枝至 55%~60%（旧大 tool 补落盘收拢 + 旧媒体卸载，独立事件不造假卡片）"]
    L2Prune --> L2Check{"剪枝后 <= 目标水位？"}
    L2Check -->|"是（0 LLM，直接放行）"| CallLLM
    L2Check -->|"否"| L3Compact["L3: 紧凑 transcript 分段摘要 + 保留 16%~20% 尾部 + 安全加固版 contextCheckpointTail"]
    L3Compact --> CallLLM

    CallLLM -->|"首字前报 context_length_exceeded（排除429/TPM）"| L4Check{"本轮已执行 L4 重试？"}
    L4Check -->|"否"| L4Recover["L4: 同 responseId 静默激进收缩（含确定性兜底）重试 1 次"]
    L4Recover --> CallLLM
    L4Check -->|"是"| ReturnErr["透出明确超长错误"]

    CallLLM -->|"模型并发调用 read_tool_output(spillId, ...)"| ReadTool["单轮 LRU + Promise 去重 → S3 1次GET解压校验 → 行号/grep/结构化有界返回"]
    ReadTool --> AppendMsg
```

### 四级治理能力总览

| 层级 | 触发时机 | 作用对象 | 核心策略 | LLM 成本 | 信息保真与收益 |
| --- | --- | --- | --- | --- | --- |
| **轮次边界预处理** | 每轮新 `user` 输入组装上下文前 | 已完成历史轮的 `reasoning_content` | 确定性剥离历史思考过程（保留当前活跃轮工具间思考） | 0 | 从第 2 轮起立省 30%~60% 输入 token，**0 次 KV-Cache 击穿** |
| **L1：写入期 Spill** | 单条 `tool response`（含 `read_files` / 交互恢复）超预算 | 新产生的单条工具输出 | 原文落双轨 Store（内存 / S3 gzip 信封 24h）；上下文放保归属预览 + `spillId`（保留原图）；按需并发只读回查 | 0（阶段 2 后） | 原文 100% 可无损回查，约 70% 简单查询看预览即答 |
| **L2：历史滞回剪枝** | 请求总预算达有效触发线 | 保护窗口外的旧大 `tool` 与旧媒体 | 一次性滞回剪枝至 `55%~60%`：旧大工具内容寻址补落盘收拢、卸载旧媒体；发独立剪枝事件 | 0 | 避免高频触发 L3；单轮突发或持久化水位均防反复重剪 |
| **L3：滚动分段 Checkpoint** | L2 后仍超安全水位 | 最旧的一段完整对话前缀 | 紧凑纯文本 transcript（带输入上限）仅压旧前缀；原样保留尾部 `16%~20%` 并以安全脱敏版 `contextCheckpointTail` 持久化 | 1 次摘要 | 近期工作记忆无损；零 DB 查层改造、兼容主仓与 `pro` 四层截断 |
| **L4：溢出静默自愈** | 上游真实返回上下文超长（排除 429/TPM） | 当前失败且未吐首字的请求 | 复用同一 `responseId` 静默执行激进 L2+L3（附确定性兜底）并受控重试 1 次 | 0~1 次 | 兜住分词偏差、无多余前端空白气泡、不死循环 |

---

## 5. 详细设计

### 5.1 权威预算、媒体权重与动态校准（`budget.ts`）

1. **有效输入上限（按真实 `maxResponse` 扣减输出余量）**：
   - 使用与 `computedMaxToken`（`ai/utils.ts`）及 `model.config.maxResponse` 对齐的真实输出预留，而非猜测 `maxContext * 0.1`：
     ```ts
     const reservedOutput = clamp(
       effectiveMaxTokens ?? model.config.maxResponse ?? Math.floor(maxContext * 0.1),
       1024,
       Math.floor(maxContext * 0.35)
     );
     const headroom = Math.min(8192, Math.floor(maxContext * 0.05));
     const effectiveInputLimit = Math.max(
       COMPRESSION_MIN_TOKEN_LIMIT,
       Math.min(Math.floor(maxContext * 0.8), maxContext - reservedOutput - headroom)
     );
     ```
   - `l2TriggerTokens` = `effectiveInputLimit`；
   - `l2TargetTokens` = `Math.floor(effectiveInputLimit * 0.68)`（滞回目标约 `55%~60%` 窗口，一次性拉开足够缓冲空间）；
   - `l3RetainTailTokens` = `Math.max(2048, Math.floor(effectiveInputLimit * 0.2))`；
   - `l3SummaryInputHardCap` = `Math.floor(effectiveInputLimit * 0.85)`（保证送给摘要模型的请求绝不自身超窗）。
2. **独立媒体启发式预算权重（不改动 `countGptMessagesTokens` 计费函数）**：
   - `budget.ts` 在本地文本计数之外，按媒体类型叠加保守估算（例如 `image_url` ≈ `1000` tokens、`input_audio` ≈ `1500` tokens、`video_url` ≈ `3000` tokens），确保 L2 卸载旧媒体后预算估算真实下降。
3. **受保护的上游 `prompt_tokens` 动态校准**：
   - 仅在 `rawUsage?.prompt_tokens > 0`、未触发 `maxContinuations` 续写累加、且本轮无新增未校准媒体的纯文本轮次，更新 `textCalibrationRatio = clamp(rawUsage.prompt_tokens / localEstimatedTokens, 0.7, 1.8)`；每次 L2/L3 改写消息后重置锚点重新累计。
4. **单条 Tool Response 双封顶预算**：
   - 阶段 1（兼容基线）：保持现有 `20%` / `50%` 触发线，新增有损落盘；
   - 阶段 2（正式收敛）：改为 `min(Math.floor(maxContext * 0.15), 16000)`，彻底避免大窗口模型被单次大 JSON 撑爆。

---

### 5.2 L1：Tool Response 写入期 Spill 与按需只读回查（Issue #8711）

```mermaid
sequenceDiagram
    participant LLM as LLM / Agent
    participant Loop as FastAgent Loop + Compress
    participant Store as Spill Store (单轮LRU + S3 gzip信封)
    participant Tool as 上游业务工具 (call=1)

    LLM->>Tool: 1. list_tickets()（总调用计数 = 1）
    Tool-->>Loop: 2. 返回 4 条工单大 JSON（已过审核，T-300: open + 长正文）
    Loop->>Store: 3. 判定有损 → 原文打包 gzip 信封落 S3（TTL 24h，层级前缀）→ sp_9a
    Loop-->>LLM: 4. 回填保归属结构预览 + rawOutputRef(spillId=sp_9a)（保留原图 parts）
    LLM->>Store: 5. read_tool_output(sp_9a, path=tickets, where=[id=T-300], fields=[status,body])
    Store-->>LLM: 返回 T-300: status=open + body 首句（单次有界截断）
    Note over Tool: 上游数据源随后变更：T-300 → closed + 新正文
    LLM->>Store: 6. 再次凭 sp_9a 回查（命中单轮 LRU + Promise 去重，不调上游）
    Store-->>LLM: 仍返回原快照 open + 原首句（上游调用恒为 1）
```

#### 5.2.1 压缩纯函数与保记录归属的确定性预览

`compressToolResponse` 保持纯函数，扩展返回 `{ compressed, compressionKind, isLossy, sourceFormat, usage?, requestIds? }`（无损 `json_minify` 时 `isLossy = false`，不落盘）。

- **升级 JSON 预览**：替代现行全局扁平去重的 `summarizeJsonStructure`，改为**保记录归属的截断预览**——保留顶层 schema、数组总长度，以及首 `5` 条 + 尾 `1` 条记录的字段值预览（短标量原样绑定在各自记录内，超长字符串截断并标注总字符数与访问路径）。实测大部分针对首尾记录或聚合计数的提问看预览即可直接作答，减少约 70% 无谓回查。
- **保留工具多模态图片**：修复 `loop/base.ts:858-860`，工具结果文本被压缩后仅替换 text part，完整保留原有的 `image_url` parts。
- **统一覆盖全部大输出入口**：将 **`read_files`（大文档解析）** 与 **子工具交互恢复（`childrenInteractiveParams`）** 一并纳入 L1 压缩与落盘；同时在 `agentLoopCore` 共享层统一提供 `toolOutputSpill` 装配，确保 Workflow Agent、ToolCall 与 **`pro` 的 `workflowBuilder`、`chatAgentHelper`** 全部一致接入。
- **阶段 2 去 LLM 化**：L1 稳定后，超限工具结果统一走“保归属 JSON 预览 / 文本头尾预览 + 落盘”，取消破坏性正则清洗（不再误删 URL/UUID/时间戳）与高成本的 `compressLargeContent` 分块 LLM 压缩。

#### 5.2.2 双轨存储：`InMemory` + `S3PrivateBucket` gzip 信封与独立层级前缀

1. **按场景自动分流**：
   - **无 `chatId` 的纯无状态调用** → 直接使用 `InMemoryToolOutputSpillStore`（受相同字节与条数硬上限），**零 S3 与 DB 写开销**。
   - **有 `chatId` 的持久会话**（含 Workflow Agent、ToolCall、Pro `workflowBuilder`、`chatAgentHelper` 等支持多轮追问或 `ask_user` 跨请求恢复的入口）→ 使用 `S3ToolOutputSpillSource`（继承 `S3PrivateBucket`）。
2. **gzip JSON 信封（解决 2 次 RTT 与多厂商 Header 编码问题）**：
   - 对象体统一写入 `gzip(JSON.stringify({ v: 1, meta: { teamId, sourceType, sourceId, chatId, toolName, callId, format, byteLength, charLength, createdAt, expiresAt }, content }))`。
   - **三大收益**：① 1 次 S3 GET 同时拿到完整元数据与正文（免去 `HEAD + GET`）；② JSON/日志文本压缩率达 **80%~90%**；③ 元数据不放 HTTP Header，彻底避开 AWS S3 / OSS / COS 适配器对中文工具名不做 ASCII 编码导致的报错。
3. **独立层级前缀 + 权限隔离 + 会话删除联动**：
   - 对象 Key 设为独立顶层前缀：`tool-spill/${encodeSegment(sourceType)}/${encodeSegment(sourceId)}/${encodeSegment(chatId)}/${spillId}`。
   - **严禁放入 `chat/` 前缀**：`chat/` 前缀受 `isAuthorizedChatFileS3Key` 用户文件下载鉴权控制，放进去会让关闭 `showRunningStatus` 的分享用户越权下载内部原始工具报文。
   - **服务端可信校验**：`sourceType/sourceId/chatId/teamId` 全部取自服务端可信上下文，读取解压后二次校验 `envelope.meta` 归属字段（`teamId`/`sourceType`/`sourceId`/`chatId`/`spillId`），跨租户/跨会话按未命中返回；`expiresAt` 仅用于驱动 `s3_ttls` 后台异步清理，底层对象尚未被回收时仍允许同会话读取原文（单轮缓存到期时回源确认对象是否仍在）。
   - **幂等 TTL 与联动清理**：默认 TTL **24 小时**（覆盖跨天多轮追问与暂停恢复），TTL 写入统一调用现成的 `S3TtlRepoToken.extendExpirationUpsert`（`$max` 幂等续期，避免 `create` 产生重复记录提前误删）；并在 `deleteChatResourcesBySource` 同一事务中挂接 `scheduleS3Deletion({ bucketName: 'private', prefix, delayMs: 0, tx })`，同时覆盖单会话删除与整 App 删除清理。
4. **内容寻址 `spillId` 与单轮读穿缓存**：
   - L1/L2 统一采用确定性内容寻址：`sp_${sha256(toolCallId + '\0' + content).slice(0, 24)}`（防止某些网关跨轮复用 `call_0` 覆盖旧快照，同时天然支持 L2 补落盘幂等复用）。
   - 单次 `runFastAgentMainLoop` 内挂有界 LRU（最多 `4` 条 / `<= 10 MiB`）+ **同 `spillId` in-flight Promise 去重**（并发读取同一快照只下载与解压一次）。

#### 5.2.3 统一只读系统工具 `read_tool_output`

```ts
export const READ_TOOL_OUTPUT_TOOL_NAME = 'read_tool_output';

export const ReadToolOutputParamsSchema = z.object({
  spillId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
  /** JSON 路径（仅安全属性名与数组下标，如 "tickets"、"data.items[2].body"） */
  path: z.string().max(256).optional(),
  /** 数组多条件确定性筛选（支持嵌套字段路径，禁止正则/表达式） */
  where: z
    .array(
      z.object({
        field: z.string().min(1).max(128),
        equals: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
        contains: z.string().max(256).optional()
      })
    )
    .max(8)
    .optional(),
  /** 字段投影 */
  fields: z.array(z.string().min(1).max(128)).max(20).optional(),
  /** 数组分页 */
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(10),
  /** 文本或字符串字段的行号分页（优先于字符偏移，单行超长时自动退化到 charOffset） */
  startLine: z.number().int().min(1).optional(),
  lineCount: z.number().int().min(1).max(200).optional(),
  charOffset: z.number().int().min(0).optional(),
  /** grep 风格字面量子串检索（非正则，返回命中行号与上下文行） */
  search: z.string().min(1).max(200).optional(),
  contextLines: z.number().int().min(0).max(5).default(1),
  /** 单次返回总字符预算硬上限 */
  maxChars: z.number().int().min(200).max(12000).default(4000)
});
```

关键工程护栏：
- **允许并发执行**：`read_tool_output` 是纯只读工具，放行 `canBatchTool = true` 参与批量并发调用（配同 `spillId` Promise 去重），大幅降低多字段核验轮次延迟。
- **修复翻页防死循环误杀**：将 `loop/base.ts:716-718` 签名改为参数内容哈希。
- **注册条件与 UI 可见性**：只要 `toolCatalog.runtimeTools.length > 0 || Boolean(toolCatalog.readFileTool)` 即静态注册（保 KV-Cache 且不漏掉纯文档阅读 Agent）；前端按普通系统工具卡片展示参数与结果（对齐 `read_files` / `dataset_search`，已由用户确认不隐藏）；同步接入 `filterAgentLoopCoreHistoryTools` 与 `moderateFastAgentToolResult`，返回 `skipResponseCompress: true` 杜绝递归。
- **有 Sandbox 时的可选增强（后续可扩展）**：当节点已启用 `sandboxClient` 时，支持将指定 `spillId` 按需物化为沙盒内只读文件，便于模型直接用 `jq` / `python3` 一轮完成复杂聚合统计。
- **显式降级与错误码**：落盘失败/超 `10 MiB`/超单轮配额（`20 条 / 50 MiB`）时主工具正常返回摘要并附 `rawOutputRef: { available: false, reason }`；读取异常明确返回 `SNAPSHOT_EXPIRED_OR_NOT_FOUND`、`PATH_NOT_FOUND`（附 `availableKeys`）、`NOT_JSON_SNAPSHOT`、`SNAPSHOT_READ_FAILED`。

---

### 5.3 轮次边界思考清理与 L2 历史滞回剪枝

#### 5.3.1 轮次边界清理已完成历史轮的 `reasoning_content`

- **时机**：在进入新一轮 `user` 提问、组装请求上下文时（而非拖到 80% 才动），确定性剥离最后一个 `user` 消息之前的全部历史 `assistant.reasoning_content`；**当前活跃轮工具调用之间的 interleaved thinking 完整保留**。
- **收益**：从第 2 轮起即直接节省 30%~60% 输入 token，且保持整个活跃轮前缀完全稳定（**0 次 KV-Cache 击穿**）。需结合 AI Proxy 实测确认不同思考模型对删除字段 vs 置空串的兼容要求。

#### 5.3.2 L2 历史滞回剪枝（旧大 Tool + 旧媒体）

1. **保护窗口**：保护所有 `system/developer` 与尾部最近 `2` 轮完整交互（且不少于 `l3RetainTailTokens`）。
2. **滞回剪枝至 `55%~60%` 窗口（`l2TargetTokens`）**：
   - 从旧到新扫描保护窗口之外的旧 `tool` 消息（涵盖普通工具、`read_files`、旧 `sandbox`、旧 `dataset_search`）：已有 `spillId` 直接收拢为单行占位；原本直出的旧大结果先以确定性内容寻址 `spillId` 补落盘再收拢；
   - 卸载保护窗口外的早期 `image_url` / `input_audio` / `video_url` part 为紧凑文件名占位（配合 `budget.ts` 独立媒体权重真实回落估算值）。
3. **独立事件类型**：通过独立 `after_context_prune` 事件上报观测指标，**绝不复用 `after_message_compress` 伪造 0 token LLM 压缩卡片**。
4. **跨用户轮防反复击穿缓存（二选一明确语义）**：
   - **方案 A（推荐）**：持久化一份极轻量隐藏剪枝映射（`{ prunedToolCalls: Record<callId, spillId> }`，`< 1 KB`，`hideInUI: true` 且对外部聊天历史 API 剥离），下一轮从 DB 重建历史直接应用，从 `58%` 起跑零重剪；
   - **方案 B（更简）**：将纯内存 L2 明确限定为**单轮多步突发阻尼器**，若新用户轮一开始即超触发线，直接升格执行持久化的 L3 摘要。

---

### 5.4 L3：安全加固版滚动分段 Checkpoint（替代 `coveredUntil`）

由于 `ChatItem` 读库查询层（主仓 `controller.ts` + `pro` `workflowBuilder/task/entity.ts`）均按 `_id >= 最新 checkpoint._id` 硬截断，放弃跨文档回溯的 `coveredUntil` 指针，改为**自包含尾部快照 `contextCheckpointTail`**，天然契合全部四层截断逻辑：

```mermaid
flowchart TD
    subgraph Persist["持久化层（对话只追加不删；大工具原文落独立 S3 前缀）"]
        DB["ChatItem 数据库：Turn 1..4（前端完整展示）｜ Turn 5..6 ｜ 最新 AI value 含 { contextCheckpoint, contextCheckpointTail }"]
        S3["S3PrivateBucket (tool-spill/..., TTL 24h, gzip信封)：sp_1 / sp_2 + 删会话事务联动清理"]
    end

    DB -->|"外部聊天列表 / 匿名分享接口"| Strip["API 脱敏层：彻底剥离 contextCheckpointTail 与内部快照字段（防数据泄漏）"]
    DB -->|"下一轮恢复（_id >= checkpoint._id 自动命中）"| Replay["adapt.ts 回放投影：按 reserveTool / reserveReason 过滤恢复尾部"]
    Replay -->|"旧记录（无 Tail）"| Legacy["100% 沿用现行切分（零 DB 迁移）"]
    Replay -->|"新记录（含 Tail）"| NewCtx["System + [activePlan + activeSpillRefs + checkpoint] + 尾部近期历史 + 新消息"]
    S3 -.->|"模型按需并发调 read_tool_output"| NewCtx
```

#### L3 的 5 项硬性工程护栏

1. **原子分组与 `user` 边界优先**：以 `user` 轮和 `assistant(tool_calls) + 全部对应 tool` 作为不可拆原子单元，优先在 `user` 边界切分 `prefixToCompact` 与 `retainedTail`；同时修复 `filterGPTMessageByMaxContext` 丢弃前导非 `user` 尾部的 Bug。
2. **紧凑摘要输入与硬上限**：将 `formatMessagesForCheckpoint` 从缩进 JSON+XML 改为紧凑纯文本 transcript（省 15%~30% token），并对 `prefixToCompact` 施加 `l3SummaryInputHardCap` 上限，杜绝摘要模型自身溢出。
3. **确定性状态规范拼装**：`<active_plan>`、`<active_tool_output_refs>`、`getCheckpointContext()` 统一置于规范位置并与 `isContextCheckpointMessage` 判定保持一致，避免破坏 checkpoint 识别。
4. **`contextCheckpointTail` 4 项安全与体积护栏**：
   - **接口脱敏**：在 `getRecords_v2`、`getPaginationRecords` 及 `sanitizeOutLinkChatHistoryItem` 中强制剥离 `contextCheckpointTail`，严禁向浏览器或匿名分享链接暴露隐藏工具报文与 `inputContext`；
   - **按调用方能力投影**：`chats2GPTMessages` 根据 `reserveTool`、`reserveReason`、`restoreAgentContext` 过滤回放内容，不把 `tool_calls` 注入无工具节点；
   - **同轮覆盖去重**：同一轮若多次触发 L3，`eventCollector.ts` 只保留最新一份 `contextCheckpointTail`；
   - **体积硬上限**：单份 `contextCheckpointTail` 限制 `<= 128 KiB`，存储前剥离 inline base64（仅留 URL/占位），超限时只存最近完整轮。
5. **不引入独立摘要模型路由**：L1+L2 上线后 L3 频次显著下降，独立路由牵扯团队模型权限、`userKey` 与计费口径，ROI 过低，明确不做。

---

### 5.5 L4：上下文溢出同 ID 静默自愈兜底

1. **精准溢出识别（`overflow.ts`）**：复用 `embedding/error.ts` 的错误信号提取与 `cause` 链解包（覆盖 `UserConfigError`），构建 LLM 专用规则：
   - 完整匹配 OpenAI / Anthropic（含 `prompt is too long`）/ Gemini / DeepSeek / 通义 / vLLM / OneAPI 等上下文超长文案与错误码；
   - **显式排除** `status === 429`、`tokens per min`、`TPM`、`rate limit` 与 `max_tokens` 输出参数非法，绝不把限流误判为上下文溢出。
2. **同 `responseId` 静默重试 1 次**：
   - 仅在 `overflowRetryCount < 1` 且 `firstTokenTime === undefined && !answer && !reasoning && !toolCalls.length` 时触发，**复用当前 `runTimes` 与 `responseId` 在内部静默重试**，避免触发多余的 `onLLMRequestStart` / SSE `startNewAnswerBlock` 导致前端出现空白气泡；
   - 触发时先执行激进 L2+L3（清全部旧工具与旧媒体、缩减尾部），若摘要模型仍超限或失败，走**确定性紧急降级兜底**（仅保留 `system` + 既有 checkpoint + `activePlan` + 活跃 `spillId` 清单 + 最新 `user` 输入）保证必收敛。

---

## 6. 模块拆分与代码改动边界

| 目录 / 文件 | 职责 | 所属阶段 |
| --- | --- | --- |
| `packages/service/core/ai/llm/compress/budget.ts` | `maxResponse` 有效预算、双封顶、独立媒体权重、受保护 `prompt_tokens` 校准 | P1 |
| `packages/service/core/ai/llm/compress/toolResponse.ts` | `compressionKind`/`isLossy`、保记录归属 JSON 预览、文本头尾预览 | P0 / P1 |
| `packages/service/core/ai/llm/compress/prune.ts` | 轮次边界清旧 `reasoning_content`、L2 滞回剪枝（旧 tool 补落盘 + 旧媒体卸载） | P1 |
| `packages/service/core/ai/llm/compress/checkpoint.ts` | L3 紧凑 transcript 摘要（带输入硬上限）、原子分组切分、规范标签拼装 | P2 |
| `packages/service/core/ai/llm/compress/overflow.ts` | L4 多厂商溢出识别（排除 429/TPM）与确定性兜底裁剪 | P1 |
| `packages/service/common/s3/sources/toolOutputSpill/` | `S3ToolOutputSpillSource`（gzip 信封 + 层级前缀 + `extendExpirationUpsert` + 24h TTL）与 `InMemoryToolOutputSpillStore` | P0 |
| `packages/service/core/chat/delete.ts` | 在 `deleteChatResourcesBySource` 事务内挂接 `tool-spill/` 前缀删除 | P0 |
| `packages/service/core/ai/llm/agentLoop/domain/systemTool/toolOutput/` | `AgentToolOutputSpillStore` 端口、行号/grep/结构化 `read_tool_output` 查询引擎、`attachSpillReference` | P0 |
| `packages/service/core/ai/llm/agentLoop/provider/fastAgent/` | L1 落盘（含图片保留、`read_files`/交互恢复）、单轮 LRU+Promise 去重、并发 `read_tool_output`、修复 `loop/base.ts:716` 签名、L2/L3/L4 接入 | P0 / P1 / P2 |
| `packages/service/core/ai/llm/utils.ts` | 修复 `isContextCheckpointMessage` 标签识别与 `filterGPTMessageByMaxContext` 丢前导尾部 Bug | P2 |
| `packages/service/core/workflow/dispatch/ai/agentLoopCore/` + `pro` 适配 | 在 `agentLoopCore` 共享层统一装配 `toolOutputSpill`，同步覆盖 Agent、ToolCall、`pro` `workflowBuilder` 与 `chatAgentHelper` | P0 |
| `packages/global/core/chat/type.ts`、`adapt.ts` 及聊天记录 API | 新增 `contextCheckpointTail`（`<=128 KiB`）、`adapt.ts` 按参数投影回放、在 `getRecords_v2`/`getPaginationRecords`/`sanitizeOutLinkChatHistoryItem` 强制剥离 | P2 |

---

## 7. 历史兼容、跨仓（`pro`）与滚动升级

- **数据库零迁移**：不新增 MongoDB/OceanBase 集合或索引；复用 `s3_ttls` 的 `extendExpirationUpsert`；`ChatItem` 仅增加可选内部字段 `contextCheckpointTail`，老记录完全无需迁移。
- **跨仓（`pro`）同步约束**：
  - 实施前需拉取精确锁定 commit 的 `pro` 子模块复核 `workflowBuilder/runner.ts` 与 `chatAgentHelper/processor.ts`；
  - 通过在 `agentLoopCore` 提供统一工厂方法装配 `toolOutputSpill`，避免 `pro` 遗漏；L3 `contextCheckpointTail` 天然兼容 `pro` `workflowBuilder/task/entity.ts` 的 `_id >= checkpoint._id` 截断查询。
- **滚动升级与回滚安全**：旧版回滚时自动忽略未注册的系统工具与可选 `contextCheckpointTail` 字段，不影响会话续跑。

---

## 8. 验证与验收测试矩阵

### P0 验收用例（Issue #8711 + 高危修复）

1. **`T-300` 工单快照一致性与单次上游调用**（覆盖 `m8500321`）：4 条工单 JSON 压缩返回保归属预览 + `spillId`；`read_tool_output` 精准查 `T-300` 的 `status` 与 `body` 首句；上游数据变更后再次回查仍返回原快照值，上游调用次数恒为 `1`。
2. **连续 6+ 次翻页不被误杀**：`offset` / `startLine` / `path` 等长参数连续翻页 8 次不被 `consecutiveSameToolRequestTimes` 中断。
3. **多模态图片不丢失**：工具同时返回超大 JSON 与 `image_url` 时，压缩后保留 `image_url` part。
4. **`read_files` 与交互恢复纳入 L1**：纯文档阅读 Agent（无 `runtimeTools`）正确注册 `read_tool_output` 并可按行号/关键词回查大文档；子工具交互恢复大结果同样支持落盘回查。
5. **双轨存储与安全隔离**：无 `chatId` 零 S3 写；有 `chatId` 写入 gzip 信封、中文工具名无 Header 报错、1 次 GET 读取；跨 `teamId`/`chatId`、非法 `spillId` 均拒绝；删除会话/App 触发 `tool-spill/` 前缀清理；`isAuthorizedChatFileS3Key` 拒绝 `tool-spill/` 路径。
6. **并发与降级**：多条 `read_tool_output` 并发调用且同 `spillId` 仅触发 1 次 S3 GET；S3 异常/超 `10 MiB`/超配额时主工具正常返回摘要 + `available: false`；过期返回 `SNAPSHOT_EXPIRED_OR_NOT_FOUND`。

### P1 / P2 验收用例

7. **轮次边界思考清理与 L2**：第 2 轮起历史 `reasoning_content` 剥离、当前轮工具间思考完整保留；L2 卸载旧图后预算真实下降且不产生 0 token 假压缩卡片；内容寻址补落盘幂等复用且不覆盖同 `call_0` 历史快照。
8. **L4 静默溢出自愈**：`prompt is too long` / `context_length_exceeded` 在首字前复用 `responseId` 静默重试 1 次成功（无多余 SSE 回答块）；`429 / TPM` 限流绝不误触发 L4；摘要超限时走确定性兜底必收敛。
9. **L3 `contextCheckpointTail` 安全与回放**：`getRecords_v2` / `getPaginationRecords` / 匿名分享响应中彻底不含 `contextCheckpointTail`；`reserveTool: false` 不注入 `tool_calls`；前导 `assistant(tool_calls)` 尾部经 `filterGPTMessageByMaxContext` 不被丢弃；无 `contextCheckpointTail` 的老记录 100% 兼容。

---

## 9. 分阶段实施待办（TODO）

### 阶段 1（P0 — Issue #8711 闭环与高危止血）

- [x] `compress/`：`compressToolResponse` 返回 `compressionKind`/`isLossy`/`sourceFormat`，升级保记录归属 JSON 预览。
- [x] `common/s3/sources/toolOutputSpill/` + `core/chat/delete.ts`：实现双轨 Store（内存 + S3 gzip 信封 + 层级前缀 + `24h` TTL `extendExpirationUpsert` + 会话/App 删除联动）。
- [x] `agentLoop/domain/systemTool/toolOutput/`：实现行号/grep/结构化 `read_tool_output`、`attachSpillReference` 与系统工具卡片展示适配。
- [x] `agentLoop/provider/fastAgent/`：接入 L1 落盘、单轮 LRU + Promise 去重、`canBatchTool` 并发、修复 `loop/base.ts:716` 参数哈希签名与 `loop/base.ts:858` 丢图 Bug，纳入 `read_files` 与交互恢复。
- [x] `agentLoopCore/` + `pro`（拉取精确 submodule commit 复核）：在共享层统一装配 `toolOutputSpill`，覆盖 Agent、ToolCall、`workflowBuilder` 与 `chatAgentHelper`。
- [x] 补齐 P0 全部单测与 `T-300` / 连续翻页 / 跨租户隔离验收测试。

### 阶段 2（P1 — 精准预算、思考清理、L2 与 L4）

- [x] 拆分 `compress/` 为 `budget.ts`、`toolResponse.ts`、`prune.ts`、`overflow.ts`。
- [x] 上线 `maxResponse` 有效预算、独立媒体启发式权重、受保护的 `rawUsage.prompt_tokens` 动态校准。
- [x] 上线工具双封顶（`min(15%, 16K)`），逐步下线破坏性正则与工具分块 LLM 压缩。
- [x] 上线轮次边界历史 `reasoning_content` 清理（实测 AI Proxy 各渠道兼容）与 L2 滞回剪枝（独立事件 + 跨轮策略闭环）。
- [x] 上线 L4 同 `responseId` 静默重试（排除 429/TPM）与确定性紧急兜底。

### 阶段 3（P2 — L3 自包含滚动 Checkpoint）

- [x] 修复 `llm/utils.ts` 中 `isContextCheckpointMessage` 与 `filterGPTMessageByMaxContext` 两处隐藏 Bug。
- [x] 拆分 `checkpoint.ts`：摘要输入改紧凑纯文本并设 `l3SummaryInputHardCap`。
- [x] 实现安全加固版 `contextCheckpointTail`（Schema + `adapt.ts` 按能力投影 + `eventCollector.ts` 同轮去重与 `128 KiB` 上限 + 外部历史 API 与匿名分享脱敏剥离）。
- [x] 补齐 L3 多轮回放、权限脱敏与老历史兼容性回归测试。
