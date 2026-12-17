# 工作流多分支并发交互与热冷双态并行执行设计方案

> 状态：定稿实施中（单 PR、3 层 Commit 交付，基于 `upstream/main` `70470d6dff` 及 `#9034` Run 级 BullMQ 底座）
>
> 关联文档：[交互断点深度重构设计](./interactive-checkpoint-refactor.md)、[对话停止架构设计](../chat/stop.md)、[工作流 Runtime 逻辑](./runtime.md)

---

## 一、背景、问题与架构选型

### 1.1 现状问题（基于主干代码核查）

在 `#9034` 将在线对话迁入 Run 级 BullMQ（`workflowRealtime` + `WorkflowStreamMux`）之后，多请求并发与单工作流无交互分支并发已完全打通；但**一旦并行分支包含交互节点（`formInput` / `userSelect` / `agentAsk` / `workflowBuilderPreview` / `paymentPause`）**，主干仍存在 4 处结构性退化：

1. **分支 1 撞交互必须干等分支 2 跑完才能弹卡**：[WorkflowQueue](../../../packages/service/core/workflow/dispatch/queue.ts) 命中交互节点后仅将中断暂存于内存 `suspendedInterrupts`，直到整图完全静止（`runningNodePromises.size === 0`）才在 `finalizeSuspension()` 发送卡片与落盘断点。若分支 2 正在运行 30s LLM/HTTP，用户必须干等 30s 才能看到分支 1 的表单，人工填表与机器执行完全无法重叠。
2. **双线双交互被强制串行**：`finalizeSuspension()` 仅向客户端发射队首 1 张 `finalInterrupts[0]`；下一轮恢复时 [WorkflowCheckpointContext](../../../packages/service/core/workflow/checkpoint/context.ts) 仅支持单个 `answeringInterrupt`，`restoreFromDagCursor()` 只派发单分支，其余分支作为 `carryoverPausedNodes` 原地冻结。
3. **交互答案耦合共享 `props.query` 与旧版断点缺少版本防漂移**：[formInput.ts](../../../packages/service/core/workflow/dispatch/interactive/formInput.ts) 与 [userSelect.ts](../../../packages/service/core/workflow/dispatch/interactive/userSelect.ts) 直接解析共享 `props.query`，无法同时消费多个分支各自的答卷；`chat_checkpoints` 未记录 `appVersionId`，画布改版后陈年断点可能命中已变动的节点结构。
4. **前端交互渲染割裂且与气泡流式输出打架**：`agentAsk` / `workflowBuilderPreview` 已抽至 [ChatBox](../../../projects/app/src/components/core/chat/ChatContainer/ChatBox/index.tsx) 底部 Composer，而 `userInput` / `userSelect` / `paymentPause` 仍嵌在 [AIResponseBox](../../../projects/app/src/components/core/chat/components/AIResponseBox/index.tsx) 气泡内，靠 [findActivePendingInteractive](../../../projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard.ts) 反扫末尾消息猜唯一待办卡；并行流式吐字与多卡并发时会导致表单被顶出屏幕、滚动抖动和 `react-hook-form` 状态冲突。

### 1.2 核心架构选型（为什么不做节点级 MQ）

对标 Dify、LangGraph、n8n 与 Restate/DBOS 后，确认**不做全节点 Node-per-Job MQ**（避免 18 类纯内存轻节点每跳增加 10–50ms 序列化/队列延迟），采用：

> **「Run 级 BullMQ 跨机扩展 + 进程内 `<1ms` DAG 并发 + 热冷双态交互并行 + 前端动静分离 `PendingInterruptDock`」**

### 1.3 明确不做（Out of Scope）

1. ❌ 全节点 Node-per-Job MQ；
2. ❌ `parallelRun` 的跨机 `FlowProducer` 子任务扇出（沿用 Worker 内 `batchRun`）；
3. ❌ 交互节点级定时超时（BullMQ Delayed Job）；
4. ❌ 并行分支同时向主对话流式吐字的多轨 SSE 改造（并行分支默认关闭直出主回答流、汇合节点统一输出）。

---

## 二、总体架构与 3 层 Commit 切分

```mermaid
flowchart TD
    Client["Web / API 客户端"] -->|"普通发消息"| Completions["POST /api/v2/chat/completions"]
    Client -->|"按 interruptId 提交单卡或多卡"| SubmitApi["POST /api/core/chat/interrupt/submit"]
    Client -->|"放弃未决交互"| CancelApi["POST /api/core/chat/interrupt/cancel"]
    Client <-->|"SSE 实时流 / 断线续流"| ResumeApi["GET /api/core/chat/resume (WorkflowStreamMux)"]

    SubmitApi -->|"Lua 原子路由: RUNNING -> 热唤醒"| CmdChannel["Redis wf:cmd:runId + wf:int:runId:cmds"]
    SubmitApi -->|"Lua 原子路由: PAUSED -> 冷唤醒"| RealtimeQ["BullMQ: workflowRealtime"]
    Completions --> RealtimeQ

    RealtimeQ --> Worker["WorkflowQueue (进程内并发 + 多 interruptId 映射)"]
    CmdChannel -->|"hotResumeWakeupPromise 原地唤醒"| Worker
    Worker -->|"命中交互立刻早推卡"| StreamRedis["Stream Redis (wf:stream:runId:epoch)"]
    StreamRedis <--> ResumeApi
    Worker -->|"全分支静止 -> Lua 切 CLOSING -> 落盘释租"| DB["MongoDB: chat_checkpoints / chatitems"]
```

PR 内严格按 3 个清晰 Commit 递进落地：

1. **Commit 1 — 后端多中断契约与冷态并发恢复**
2. **Commit 2 — 后端热冷双态引擎（早推卡 + Redis Lua 栅栏 + 原地热唤醒）**
3. **Commit 3 — 前端 UI 动静分离（统一 `PendingInterruptDock` + 气泡纯只读化）**

---

## 三、Commit 1：后端多中断契约与冷态并发恢复

### 3.1 共享类型与持久化演进（纯向后兼容只增字段）

1. **`PendingInterruptEntry`**（`packages/global/core/workflow/checkpoint/type.ts`）：
   - 新增可选展示字段 `nodeName?: string`（用于在 Dock 多卡 Tab 与气泡胶囊上标识来源节点）。
   - 新增结构化答卷契约：
     - `WorkflowInterruptAnswerPayloadSchema = z.union([z.string(), z.record(z.string(), z.unknown())])`
     - `WorkflowInterruptAnswerItemSchema = z.object({ interruptId: z.string().min(1), payload: WorkflowInterruptAnswerPayloadSchema })`
2. **`ClientInteractiveCard` / `PersistedInteractiveCard`**（`packages/global/core/workflow/template/system/interactive/type.ts`）：
   - `ClientInteractiveCardMetaShape` 新增可选 `nodeName?: string`；`buildClientInteractiveCardFromInterrupt` 与 `buildPersistedInteractiveCardFromInterrupt` 自动透传 `entry.nodeName`。
3. **`chat_checkpoints` 仓储**（`packages/dal/db/repos/chatCheckpoint/`）：
   - `ChatCheckpointDomainReadSchema` / `UpsertChatCheckpointWriteSchema` / `ChatCheckpointMongoSchema` 新增可选字段 `appVersionId?: string`（老文档为 `undefined`，零迁移成本）；
   - `chatCheckpointService.resolveForResume` / `resolveMultipleForResume` 在同时存在 `active.appVersionId` 与当前 `expectedAppVersionId` 且两者不等时，抛出明确 `UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR)`，防长期不交互后画布改版导致的陈年断点漂移。
4. **`wf:input:{runId}` 传输载荷**（`packages/dal/redis/workflow/runPayload.ts`）：
   - `workflowRunInputCommonFields` 新增可选 `interruptAnswers?: WorkflowInterruptAnswerItem[]`（同步保留 `answeringInterrupt` 兼容旧单卡路径与滚动升级），并在 `sanitizeWorkflowRunInputForTransport` 中对 `interruptAnswers` 执行私有文件 URL 剥离。

### 3.2 运行时多中断上下文与引擎冷恢复

1. **`WorkflowCheckpointContext`**（`packages/service/core/workflow/checkpoint/context.ts` & `type.ts`）：
   - 内部状态由单 `answeringInterrupt` + `answeringConsumed` 升级为 `answeringInterrupts: Map<string /* interruptId */, AnsweringInterruptState>`（每个条目含 `{ entry, payload?, consumed }`），同时保留 `answeringInterrupt` getter（指向首个未消费项/首项）以向后兼容单卡调用方；
   - `isOnResumePath()` 只要当前 `scopePath` 位于 `answeringInterrupts` 中任意一条的祖先或自身路径即返回 `true`；
   - `consumeLeafInterrupt(expectedType, nodeId)` 精确匹配当前 `scopePath` + `sourceNodeId` + `prompt.type` 的未消费条目，标记 `consumed = true`，并返回 `{ interruptId, answerPayload }`；
   - 新增运行时方法 `registerHotResumeAnswers(items)`（供 Commit 2 原地热唤醒使用，将 `draftScopes` 中对应根分支子树迁移到 `resumeReadableScopes` 并写入 `answeringInterrupts`）。
2. **叶子与容器消费者**：
   - `formInput.ts` / `userSelect.ts` 优先消费 `consumedInterrupt.answerPayload`（对象或字符串），仅当 `answerPayload === undefined` 时回退解析 `props.query`（100% 兼容 `/v1`、`/v2` 旧单卡提交）；
   - `agent/index.ts` 并行暂停工具列表匹配支持命中 `answeringInterrupts` 集合；
   - `WorkflowQueue.restoreFromDagCursor()` 遍历 `priorDagCursor.pausedNodes`，凡匹配 `answeringInterrupts` 任意一项的暂停节点全部进入 `dispatchedPausedNodes` + `resumedNodeIds`，**启动时一次性全部投入 `activeRunQueue` 并发执行**；
   - `WorkflowQueue.finalizeSuspension()`：
     - `WorkflowSuspendResult` 新增 `clientCards: ClientInteractiveCard[]`（保留 `clientCard = clientCards[0]` 兼容旧调用方）；
     - 除已提前发出的卡片外，为 `finalInterrupts` 中全部平级待处理中断（遇 `priority === 0` 欠费暂停时仅优先呈现欠费卡）生成扁平 `ClientInteractiveCard` 并挂载到 `chatAssistantResponse`（按 `interruptId` 去重，绝不重复挂载）；
     - `updateInteractiveChat` / `syncChatCheckpointInTx` 升级为按 `answeredInterrupts` 批量更新已提交卡片状态（`pending → submitted`，回填表单/选择值，移除已续费 `paymentPause` 卡），保留剩余未回答兄弟卡片仍为 `pending`。

### 3.3 新增独立接口与初始化增强

1. **`GET /api/core/chat/init` 与 `GET /api/core/chat/outLink/init`**：
   - 响应 `InitChatResponseSchema` 新增可选 `activeInterrupts?: ClientInteractiveCard[]`：从 `chatCheckpointService.findByChat` 投影权威活跃中断列表（若当前处于热运行态则合并 `wf:int:{runId}:active` 中的早推待办卡）。
2. **`POST /api/core/chat/interrupt/submit`**（`packages/global/openapi/core/chat/interrupt/api.ts`）：
   - 鉴权复用 `authChatTargetCrud`（同时支持登录成员 App/Skill 会话与 `outLinkAuthData` 分享外链会话）；
   - 入参：`{ ...chatTarget, chatId, answers: [{ interruptId, payload }].min(1), variables?, metadata? }`；
   - 行为：
     - 入口内容审核（对 `answers` 文本内容做 `checkEntryModeration`）；
     - 先尝试热路由（Commit 2 接入；若无活跃运行或热通道不可用直接走冷路径）；
     - 冷路径：抢占 `generationLease` → `resolveMultipleForResume`（校验全部 `interruptId` 合法有效 + `appVersionId` 未漂移）→ 组装 `WorkflowAppChatRunInput`（含 `activeCheckpoint` + `interruptAnswers`）→ 交接租约并投递 `workflowRealtime` BullMQ（内存水位降级或 loopback 时后台本地执行并维持租约）→ 返回 `{ runId, epoch, streamMode: 'attach', acceptedInterruptIds }`；
     - 客户端收到 `streamMode: 'attach'` 后立即通过既有 `GET /api/core/chat/resume` 接入 `WorkflowStreamMux` 消费实时流（零丢首帧）。
3. **`POST /api/core/chat/interrupt/cancel`**（逃生口）：
   - 鉴权同上；在单事务内将 `chat_checkpoints` 对应 `aiChatItemDataId` 上所有 `pending` 交互卡原子置为 `expired`，物理删除 `chat_checkpoints` 记录（若存在运行中会话同步发送停止信号），返回 `{ cancelled: boolean, expiredInterruptIds: string[] }`。
4. **现有 `/v2/chat/completions` 与 `chatTest.ts`**：
   - 100% 保留原有单卡 `interruptId` 续跑兼容，并在 `ChatTestPropsSchema` / `CompletionsPropsSchema` 支持可选 `interruptAnswers` 以覆盖草稿测试多卡并发冷恢复；
   - `preChatRound` 在无 `interruptId` 的普通聊天消息下，若当前活跃断点仅含 `submit` 态交互且前端走独立提交端点，外部 OpenAI API 仍保持兼容（不传 `interruptId` 可继续沿用兼容逻辑，前端输入框在存在未决 `submit` 交互时通过 UI 引导操作 Dock 或放弃交互，避免误把普通聊天灌进表单）。

---

## 四、Commit 2：后端热冷双态引擎（早推卡 + Lua 栅栏 + 原地热唤醒）

### 4.1 单槽 Cluster 安全 Redis 键空间（`packages/dal/redis/workflow/interruptControl.ts`）

所有同一次 Run 的多键操作强制共用 hash tag `{runId}`（通过 `createRedisLogicalKey` 与 hash tag 约定构造，零 `CROSSSLOT`），Pub/Sub 频道名作为 `ARGV` 传入：

| 逻辑键 | 类型 | TTL | 职责 |
| :--- | :--- | :--- | :--- |
| `wf:int:{runId}:state` | String | `600s`（活跃续期），`CLOSING` 时 `60s` | Run 热状态：`RUNNING` / `CLOSING` |
| `wf:int:{runId}:active` | Hash | 与 state 同 TTL | 当前活跃待响应的早推中断（`field = interruptId`, `value = JSON(ActiveInterruptMeta)`） |
| `wf:int:{runId}:cmds` | Hash | 与 state 同 TTL | 热提交待消费答卷队列（`field = interruptId`, `value = JSON(HotInterruptCommand)`） |
| `wf:int:{runId}:consumed` | Set | 与 state 同 TTL | 本 Run 已消费的 `interruptId` 集合（防重复提交与双执行） |
| `wf:cmd:{runId}` | Pub/Sub | 无存储 | 轻量唤醒门铃（仅发 `wake`，正文始终从 `cmds` Hash 原子拉取） |

### 4.2 5 个原子 Lua 原语与状态不变量

1. **`initRun(runId)`**：`SET state "RUNNING" EX 600`。
2. **`registerActiveInterrupt(runId, interruptId, metaJson)`**：仅当 `state == "RUNNING"` 且 `SISMEMBER consumed interruptId == 0` 时 `HSET active interruptId metaJson`，续期 TTL。
3. **`submitHotAnswers(runId, answersJson, cmdChannel)`**：
   - 若 `state` 不存在 → 返回 `{ status: 'not_running' }`（转冷路径）；
   - 若 `state == 'CLOSING'` → 返回 `{ status: 'closing' }`（调用方短等收口释租后转冷路径）；
   - 若 `state == 'RUNNING'`：
     - 校验每条 `interruptId` 均存在于 `active` 且不在 `consumed` 且不在 `cmds`（否则返回 `already_submitted` / `invalid_interrupt`）；
     - 全部通过后原子写入 `HSET cmds interruptId itemJson`、`HDEL active interruptId`，并 `PUBLISH cmdChannel "wake"` → 返回 `{ status: 'hot_accepted', acceptedInterruptIds }`。
4. **`drainPendingCmds(runId)`**：仅当 `state == 'RUNNING'` 时原子弹出 `HGETALL cmds`、`DEL cmds`、将全部 `interruptId` 加入 `SADD consumed ...` 并返回给 Worker。
5. **`tryBeginClosing(runId)`**：
   - 若 `HLEN cmds > 0`：原子弹出全部 `cmds`、记入 `consumed`，**保持 `state == 'RUNNING'` 并返回 `{ status: 'has_pending_cmds', cmds }`**（彻底消灭“Worker 刚退出、用户刚提交”的丢唤醒竞态！）；
   - 若 `HLEN cmds == 0`：`SET state "CLOSING" EX 60` 并返回 `{ status: 'closing' }` → Worker 安心落盘 `chat_checkpoints` 并释放租约。

### 4.3 进程单例 `WorkflowCommandMux` 与 `WorkflowQueue` 早推卡 + 热唤醒

- **零连接爆炸**：新增 `packages/service/core/workflow/interrupt/hotChannel.ts`，进程单例 `WorkflowCommandMux` 复用 1 条共享动态订阅连接（与 `WorkflowStreamMux` 完全同构：仅 `SUBSCRIBE` 本机活跃运行的 `wf:cmd:{runId}`，配 `1000ms` 兜底 `drainPendingCmds` 补拉，退出立即 `UNSUBSCRIBE`）。
- **早推卡**：`WorkflowQueue` 在节点返回业务交互（`userInput` / `userSelect` / `agentAsk` / `workflowBuilderPreview`，含容器冒泡的 `suspended`；`paymentPause` 优先级为 0 仍按原有收敛策略处理）时：
  - 若热通道已激活且非调试模式：立即调 `registerActiveInterrupt` 并发射 `workflowSseEvent.interactive(clientCard)`（记入 `earlyEmittedInterruptIds` 避免 `finalizeSuspension` 重复发送），卡片立即进入 `wf:stream:{runId}:{epoch}`，客户端刷新自动追平！
- **原地热唤醒**：
  - `WorkflowQueue.startProcessing()` 等待集合新增 `hotResumeWakeupPromise`；
  - 收到热答卷批次后，立即调用 `applyHotInterruptAnswers(cmds)`：
    1. 校验每条命令归属当前队列 `suspendedPausedNodes` 或 `carryoverPausedNodes`；
    2. 将提交卡片立即更新回写（发出状态同步事件 / 记录到 `resolvedHotInterrupts` 供最终落库同步到 `chatitems.value`）；
    3. 调 `checkpointContext.registerHotResumeAnswers(...)` 局部搬移 `draftScopes` 到 `resumeReadableScopes`；
    4. 将对应 `rootEntryNodeId` 从 `suspendedPausedNodes` 移回 `dispatchedPausedNodes` + `resumedNodeIds`，回填消费前入边，调用 `addActiveNode(rootEntryNodeId)`！
  - 当 `activeRunQueue.size === 0 && runningNodePromises.size === 0` 且存在 `suspendedPausedNodes` 时，先经 `tryBeginClosing` 过 Lua 栅栏：若有刚到的答卷则立刻 `applyHotInterruptAnswers` 继续主循环，否则安全跳出循环进入 `finalizeSuspension()`。
- **零连带降级兜底**：任何 Redis 异常或本机 Loopback 降级时，热通道自动静默关闭（`disabled`），`WorkflowQueue` 零报错退回 Commit 1 的冷恢复路径。

---

## 五、Commit 3：前端 UI 动静分离（统一 `PendingInterruptDock` + 只读气泡）

### 5.1 活跃待办区：`PendingInterruptDock`

新建独立组件目录 `projects/app/src/components/core/chat/ChatContainer/ChatBox/Input/PendingInterruptDock/`：

1. **权威状态来源**：
   - `ChatBox` 维护独立派生的活跃交互列表 `activeInterrupts: ClientInteractiveCard[]`，合并自 `chatBoxData.activeInterrupts`（`/init` 加载）、实时 SSE 增量 `interactive` 事件、以及本地乐观提交/取消状态（兼容 `chatTest` 等未走 `/init` 的场景从最新 AI 消息回落提取）。
2. **统一承接 5 类交互**：
   - `userInput`（表单，使用稳定 `key={card.interruptId}` 彻底隔离 `react-hook-form` 实例）；
   - `userSelect`（选项单选）；
   - `paymentPause`（余额不足继续）；
   - `agentAsk`（复用 `AgentAskComposer`）；
   - `workflowBuilderPreview`（复用 `WorkflowBuilderPreviewComposer`）。
3. **布局与交互细节**：
   - **默认形态**：锚定在 `ChatInput` 上方（复用 `AgentAskComposer` 视觉体系），内容区限高 `maxH="45vh"` 内部滚动；
   - **多卡切换**：≥2 张并发 `pending` 卡时顶部显示紧凑横向 Tab 栏（展示 `card.nodeName || 节点类型兜底名` + 待处理/提交中状态点 + `1/N` 进度），支持单卡独立乐观提交（各自独立 `submittingIds` 锁，不互斥其他卡）以及「提交全部已填」批量提交；
   - **可操作性解耦 `isChatting`**：卡片填写与提交按钮仅由 `card.status === 'pending' && !isCardSubmitting` 控制（Step 3 兄弟分支仍在流式吐字时也能直接填写提交！）；
   - **防遮挡双手段**：顶部栏提供一键折叠成 1 行状态条（`待处理交互 (N) · 展开`）+ 桌面宽屏（`isPc`）一键切换右侧 Side Panel（与聊天流左右对照）；
   - **顶部逃生口**：提供「放弃交互」按钮，二次确认后调用 `POST /api/core/chat/interrupt/cancel`，清空 Dock 并将对应气泡胶囊置为已过期；
   - **防止普通输入误灌旧表单**：存在活跃 `submit` 类交互时禁用底部主输入（或清晰提示优先在上方交互面板操作 / 放弃交互），彻底避免普通聊天消息误提交给 `formInput`；
   - **热冷分流消费**：调用 `POST /api/core/chat/interrupt/submit` 后：
     - `streamMode === 'existing'`：更新该卡本地状态为 `submitted`，继续保持当前 SSE 流不断开；
     - `streamMode === 'attach'`：更新已提交卡为 `submitted`，立即触发既有 `resumeChat` 挂接新 `runId` SSE 流。

### 5.2 对话气泡区：`AIResponseBox` 纯只读化

- `AIResponseBox` 与 [ChatBox](../../../projects/app/src/components/core/chat/ChatContainer/ChatBox/index.tsx) 通过实例动作 `focusInterrupt(interruptId)` 联动：
  - **`status === 'pending'`**：气泡内不再渲染可编辑大表单或按钮组，统一渲染 1 行轻量可点击定位胶囊（原生 `<Button>`，含 `MyTooltip showOnlyWhenOverflow` 截断保护），点击即展开并切换 `PendingInterruptDock` 至对应 `interruptId` Tab；
  - **`status === 'submitted'` / `'expired'`**：原地只读展示结果回执（保留存量 4.18/4.19 历史表单、选项、追问、方案预览完整只读回显）。

### 5.3 i18n 全语言补齐

新增全部静态 i18n key 同步补齐 `LocaleList` 全部 6 种语言：`en`、`zh-CN`、`zh-Hant`、`ko-KR`、`tr-TR`、`ar`，禁止硬编码品牌名 `FastGPT`。

---

## 六、可观测验收场景

1. **双线双表单冷态并发恢复**：节点 A 分出分支 1（`formInput`）和分支 2（`userSelect`）汇合到节点 D；两张卡同时出现在 `PendingInterruptDock` Tab 栏，用户分次或批量提交后两条分支在 `WorkflowQueue` 同时恢复并汇合触发 D；刷新页面后气泡内只读展示两份已提交回执，且 `chat_checkpoints` 已物理删除。
2. **分支 1 早推卡 + 分支 2 慢执行热态并行**：节点 A 分出分支 1（`formInput`）和分支 2（长耗时节点）汇合到节点 D；分支 1 在 100ms 内早推卡片到 Dock，用户在分支 2 仍在运行时提交分支 1，`POST /api/core/chat/interrupt/submit` 返回 `streamMode: 'existing'`，分支 1 原地热唤醒并与分支 2 并发推进直至 D 汇合。
3. **热冷撞车边界（`RUNNING ↔ CLOSING`）**：Worker 在分支 2 结束准备退出切 `CLOSING` 的同一时刻收到热提交——Lua 栅栏拦截退出并原地继续执行分支 1；若在 `CLOSING` 之后到达则平稳转冷唤醒，零丢唤醒、零双执行。
4. **刷新追平早推卡与重复提交幂等**：早推卡发出后刷新浏览器，`/api/core/chat/resume` 从 `wf:stream:{runId}:{epoch}` 追平早推卡片，Dock 完整恢复待填状态；同 `interruptId` 并发提交 2 次仅生效 1 次。
5. **版本漂移保护与放弃交互**：暂停期间应用重新发布新版本，再次提交旧断点抛出明确版本变更提示；点击 Dock「放弃交互」后 `chat_checkpoints` 被物理清理，气泡胶囊标为已过期，用户可正常开启新对话。
6. **宽屏侧栏 / 折叠 / 流式不失焦**：上方分支 2 持续流式追加文本并自动滚底时，用户在底部 Dock 或右侧 Side Panel 的大表单中输入文字不失焦、不重置、不抖动。
