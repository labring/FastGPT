# 工作流多分支并发交互与热冷双态并行执行设计方案

> 状态：已落地 Final-State A（DB 单真相源 Durable Inbox + 0-状态 Redis 门铃 + 前端纯 `chatRecords` 派生）
>
> 关联文档：[交互断点深度重构设计](./interactive-checkpoint-refactor.md)、[对话停止架构设计](../chat/stop.md)、[工作流 Runtime 逻辑](./runtime.md)

---

## 一、背景、问题与架构选型

### 1.1 现状问题（基于主干代码核查）

在 `#9034` 将在线对话迁入 Run 级 BullMQ（`workflowRealtime` + `WorkflowStreamMux`）之后，多请求并发与单工作流无交互分支并发已完全打通；但**一旦并行分支包含交互节点（`formInput` / `userSelect` / `agentAsk` / `workflowBuilderPreview` / `paymentPause`）**，主干仍存在 4 处结构性退化：

1. **分支 1 撞交互必须干等分支 2 跑完才能弹卡**：[WorkflowQueue](../../../../packages/service/core/workflow/dispatch/queue.ts) 命中交互节点后仅将中断暂存于内存 `suspendedInterrupts`，直到整图完全静止（`runningNodePromises.size === 0`）才在 `finalizeSuspension()` 发送卡片与落盘断点。若分支 2 正在运行 30s LLM/HTTP，用户必须干等 30s 才能看到分支 1 的表单，人工填表与机器执行完全无法重叠。
2. **双线双交互被强制串行**：`finalizeSuspension()` 仅向客户端发射队首 1 张 `finalInterrupts[0]`；下一轮恢复时 [WorkflowCheckpointContext](../../../../packages/service/core/workflow/checkpoint/context.ts) 仅支持单个 `answeringInterrupt`，`restoreFromDagCursor()` 只派发单分支，其余分支作为 `carryoverPausedNodes` 原地冻结。
3. **交互答案耦合共享 `props.query` 与旧版断点缺少版本防漂移**：[formInput.ts](../../../../packages/service/core/workflow/dispatch/interactive/formInput.ts) 与 [userSelect.ts](../../../../packages/service/core/workflow/dispatch/interactive/userSelect.ts) 直接解析共享 `props.query`，无法同时消费多个分支各自的答卷；`chat_checkpoints` 未记录 `appVersionId`，画布改版后陈年断点可能命中已变动的节点结构。
4. **前端交互渲染割裂且与气泡流式输出打架**：`agentAsk` / `workflowBuilderPreview` 已抽至 [ChatBox](../../../../projects/app/src/components/core/chat/ChatContainer/ChatBox/index.tsx) 底部 Composer，而 `userInput` / `userSelect` / `paymentPause` 仍嵌在 [AIResponseBox](../../../../projects/app/src/components/core/chat/components/AIResponseBox/index.tsx) 气泡内，靠 [findActivePendingInteractive](../../../../projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard.ts) 反扫末尾消息猜唯一待办卡；并行流式吐字与多卡并发时会导致表单被顶出屏幕、滚动抖动和 `react-hook-form` 状态冲突。

### 1.2 核心架构选型（为什么不做节点级 MQ，也不在 Redis 维护双真相源状态机）

对标 Dify、LangGraph、n8n、Temporal/Restate 与 DBOS 后，确认**不做全节点 Node-per-Job MQ**（避免纯内存轻节点每跳增加 10–50ms 序列化/队列延迟），也不在 Redis 维护多键 Lua 控制面状态机（消除 Redis 故障/应答丢失时的双真相源脑裂），采用：

> **「Run 级 BullMQ 跨机扩展 + 进程内 `<1ms` DAG 并发 + DB 单真相源 Durable Inbox + 0-状态 Redis 门铃 + 前端纯 `chatRecords` 派生 `PendingInterruptDock`」**

### 1.3 明确不做（Out of Scope）

1. ❌ 全节点 Node-per-Job MQ；
2. ❌ `parallelRun` 的跨机 `FlowProducer` 子任务扇出（沿用 Worker 内 `batchRun`）；
3. ❌ 交互节点级定时超时（BullMQ Delayed Job）；
4. ❌ 并行分支同时向主对话流式吐字的多轨 SSE 改造（并行分支默认关闭直出主回答流、汇合节点统一输出）。

---

## 二、总体架构与 3 层切分

```mermaid
flowchart TD
    Client["Web / API 客户端"] -->|"普通发消息"| Completions["POST /api/v2/chat/completions"]
    Client -->|"按 interruptId 提交单卡或多卡"| SubmitApi["POST /api/core/chat/interrupt/submit"]
    Client -->|"放弃未决交互"| CancelApi["POST /api/core/chat/interrupt/cancel"]
    Client <-->|"SSE 实时流 / 断线续流"| ResumeApi["GET /api/core/chat/resume (WorkflowStreamMux)"]

    SubmitApi -->|"单文档 version CAS 写 activeRun.queuedAnswers"| DB["MongoDB: chat_checkpoints / chatitems"]
    SubmitApi -.->|"0-状态 fire-and-forget 门铃"| Doorbell["Redis Pub/Sub wf:cmd:runId"]
    SubmitApi -->|"activeRun 已封口/无在途运行 -> 冷唤醒"| RealtimeQ["BullMQ: workflowRealtime"]
    Completions --> RealtimeQ

    RealtimeQ --> Worker["WorkflowQueue (进程内并发 + 多 interruptId 映射)"]
    Doorbell -.->|"毫秒级唤醒 (+ 1000ms 本地兜底定时器)"| Worker
    Worker <-->|"单文档 CAS 登记/消费/封口 activeRun"| DB
    Worker -->|"命中交互立刻早推卡 & 热答卷实时回推 submitted 卡"| StreamRedis["Stream Redis (wf:stream:runId:epoch)"]
    StreamRedis <--> ResumeApi
```

1. **后端多中断契约与冷态并发恢复**
2. **后端热冷双态引擎（DB 单真相源 Durable Inbox + 0-状态 Redis 门铃 + 原地热唤醒）**
3. **前端 UI 动静分离（统一 `PendingInterruptDock` + 气泡纯只读化 + 纯 `chatRecords` 派生）**

---

## 三、后端多中断契约与冷态并发恢复

### 3.1 共享类型与持久化演进（纯向后兼容只增字段）

1. **`PendingInterruptEntry`**（`packages/global/core/workflow/checkpoint/type.ts`）：
   - 新增可选展示字段 `nodeName?: string`（用于在底部交互区顶栏与已结束回执上标识来源节点）。
   - 新增结构化答卷契约：
     - `WorkflowInterruptAnswerPayloadSchema = z.union([z.string(), z.record(z.string(), z.unknown())])`
     - `WorkflowInterruptAnswerItemSchema = z.object({ interruptId: z.string().min(1), payload: WorkflowInterruptAnswerPayloadSchema.optional() })`
2. **`ClientInteractiveCard` / `PersistedInteractiveCard`**（`packages/global/core/workflow/template/system/interactive/type.ts`）：
   - `ClientInteractiveCardMetaShape` 新增可选 `nodeName?: string`；`buildClientInteractiveCardFromInterrupt` 与 `buildPersistedInteractiveCardFromInterrupt` 自动透传 `entry.nodeName`。
3. **`chat_checkpoints` 仓储**（`packages/dal/db/repos/chatCheckpoint/`）：
   - 新增可选字段 `appVersionId?: string`、`version?: number`、`activeRun?: ChatCheckpointActiveRun`（均兼容老文档缺省值，复用既有唯一索引 `fg_chat_ckpt_chat_u`，零新增索引）；
   - `chatCheckpointService.resolveForResume` 在同时存在 `active.appVersionId` 与当前 `expectedAppVersionId` 且两者不等时抛出明确 `UserError(WORKFLOW_INTERRUPT_VERSION_CHANGED_ERROR)`，防止画布改版导致陈年断点漂移。
4. **`wf:input:{runId}` 传输载荷**（`packages/dal/redis/workflow/runPayload.ts`）：
   - `workflowRunInputCommonFields` 新增可选 `interruptAnswers?: WorkflowInterruptAnswerItem[]`（保留 `answeringInterrupt` 兼容旧单卡路径与滚动升级；`packages/service/core/chat/interactiveCard.ts` 中的 `formatInterruptAnswersText` 对单卡 `{ value }` 选择载荷解包纯文本保障单卡双向兼容；多卡批量提交场景滚动升级遵循 **Worker 先于 API 发布**顺序），并在传输前对 `interruptAnswers` 执行私有文件 URL 剥离与授权清单校验。

### 3.2 运行时多中断上下文与引擎冷恢复

1. **`WorkflowCheckpointContext`**（`packages/service/core/workflow/checkpoint/context.ts` & `type.ts`）：
   - 内部状态由单 `answeringInterrupt` 升级为 `answeringInterrupts: Map<string, AnsweringInterruptState>`（每个条目含 `{ entry, payload?, isStructuredAnswer?, consumed }`），同时保留 `answeringInterrupt` getter 兼容单卡调用方；
   - `isOnResumePath()` 只要当前 `scopePath` 位于 `answeringInterrupts` 中任意一条的祖先或自身路径即返回 `true`；
   - `consumeLeafInterrupt(expectedType, nodeId)` 精确匹配当前 `scopePath` + `sourceNodeId` + `prompt.type` 的未消费条目，标记 `consumed = true`，并返回 `{ interruptId, answerPayload, isStructuredAnswer }`（结构化恢复下缺省 payload 严禁回退读取共享 `props.query` 串味）；
   - 新增 `registerHotResumeAnswers(items, siblingPendingInterrupts)` 供运行期原地热唤醒，将对应根分支子树从 `draftScopes` 迁移到 `resumeReadableScopes` 并保留未决兄弟中断。
2. **叶子与容器消费者**：
   - `formInput.ts` / `userSelect.ts` 优先消费 `consumedInterrupt.answerPayload`，仅非结构化旧入口回退解析 `props.query`；
   - `agent/index.ts` 并行暂停工具列表匹配支持命中 `answeringInterrupts` 集合；
   - `WorkflowQueue.restoreFromDagCursor()` 将匹配 `answeringInterrupts` 任意一项的暂停节点一次性全部投入 `activeRunQueue` 并发执行；
   - `WorkflowQueue.finalizeSuspension()` 保持 `WorkflowSuspendResult` 仅含 `{ pendingInterrupts, clientCard, scopes }`，并在根运行时为所有未早推的可见待办卡推送扁平 `ClientInteractiveCard` SSE 并挂载至 `chatAssistantResponse`；
   - `updateInteractiveChat` / `syncChatCheckpointInTx` 升级为按 `answeredInterrupts` 批量更新已提交卡片状态（`pending → submitted`，回填表单/选择值，移除已续费 `paymentPause` 卡），保留剩余未回答兄弟卡片仍为 `pending`。

### 3.3 新增独立接口（不污染公开 `/init` 契约）

1. **保持 `GET /api/core/chat/init` 与 `GET /api/core/chat/outLink/init` 零契约膨胀**：
   - 不向公开 `InitChatResponseSchema` 注入 `activeInterrupts`：冷态刷新由数据库 `chatRecords` 末尾 AI 消息直接承载全部 `pending` 卡片；热态刷新由 `chatGenerateStatus === 'generating'` 自动连接 `/api/core/chat/resume` 从第 0 帧回放所有早推 `interactive` 事件。
2. **`POST /api/core/chat/interrupt/submit`**（`packages/global/openapi/core/chat/interrupt/api.ts`）：
   - 鉴权复用 `authShareChatRequest` / `authChatCompletionHeaderRequest`；入参 `{ ...chatTarget, chatId, answers: [{ interruptId, payload? }].min(1), variables?, metadata? }`；
   - 热路径：检查 `activeLease` 与 DB `chat_checkpoints.activeRun`（若命中启动初始化或封口落库交接窗口则有界等待）→ 按权威条目校验归一化 + 文件归属剥离 + `checkEntryModeration` 入口审核 → 单文档 `version` CAS 写入 `activeRun.queuedAnswers` → 异步发 0-状态 Redis 门铃 `notifyWorkflowCommandWake` → 返回 `{ runId, epoch, streamMode: 'existing', acceptedInterruptIds }`；
   - 冷路径：抢占 `generationLease` → `preChatRound`（校验全部 `interruptId` + `appVersionId` + 入口审核）→ 复用共享 `buildAppChatWorkflowRunInput` 构造 `WorkflowAppChatRunInput` 并投递 `workflowRealtime` → 返回 `{ runId, epoch, streamMode: 'attach', acceptedInterruptIds }`。
3. **`POST /api/core/chat/interrupt/cancel`**（逃生口）：
   - 若会话处于 `generating`，先发 `setAgentRuntimeStop` 并按 `runId` 清理 DB `activeRun` 阻断新热提交，严格模式（`fallbackOnError: false`）有界等待在途 Worker 释租；
   - 持严格生成租约后在单 MongoDB 事务内物理删除 `chat_checkpoints` 并将承载 AI 消息上全部 `pending` 卡片置为 `expired`，无断点时幂等清理末尾残余卡片。

---

## 四、后端热冷双态引擎（DB 单真相源 Durable Inbox + 0-状态 Redis 门铃）

### 4.1 单文档嵌入式 `activeRun` 模型（`packages/dal/db/repos/chatCheckpoint/`）

运行期热中断控制面直接嵌入既有 `chat_checkpoints` 单文档（复用 `fg_chat_ckpt_chat_u` 唯一索引，**零新增索引、零 Redis 状态键、零 Lua 脚本**）：

```ts
activeRun?: {
  runId: string;
  activeInterrupts: PendingInterruptEntry[];
  consumedInterruptIds: string[];
  queuedAnswers: Array<{ interruptId: string; payload?: WorkflowInterruptAnswerPayload; submittedAt: Date }>;
};
version?: number; // 乐观锁版本（兼容存量缺省字段按 0 处理）
```

- **物理隔离冷热数据**：冷恢复运行调用 `initActiveRun` 时仅写入 `activeRun` 与递增 `version`，绝不覆写既有冷断点 `scopes` / `pendingInterrupts`；全新运行仅在首次早推中断时由 `registerActiveRunInterrupt` 懒创建 `pendingInterrupts: []` 的临时外壳，非交互运行**零额外 DB 写入**。
- **崩溃天然安全**：冷断点恢复逻辑 `resolveForResume` 要求 `pendingInterrupts.length > 0`，绝不会把崩溃残留的全新运行临时外壳误判为冷断点；封口（`trySealActiveRun`）与清理（`clearActiveRun`）会自动物理删除 `pendingInterrupts.length === 0` 的临时外壳，对存在冷断点的文档则仅 `$unset: { activeRun: 1 }` 完整保留冷断点。

### 4.2 单文档 `version` CAS 线性化原语

1. **`initActiveRun`**：冷恢复存在 carryover 兄弟待办时初始化 `activeRun`（预填 `activeInterrupts` 与 `initialConsumedIds`）。
2. **`registerActiveRunInterrupt`**：CAS 追加早推待办（已消费返回 `false`；`allowBootstrap=false` 时防止被取消/封口的运行复活 `activeRun`）。
3. **`enqueueActiveRunAnswers`**：API 侧单文档 CAS 原子校验全有或全无（排除重复/已消费/非法 ID），从 `activeInterrupts` 移入 `consumedInterruptIds` 并持久化写入 `queuedAnswers`。
4. **`ackQueuedAnswers`**：Worker 将答卷应用到内存后按 `interruptIds` 精确移除 `queuedAnswers`。
5. **`trySealActiveRun`**：Worker 静止收口栅栏——若 `queuedAnswers` 非空只读返回 `{ status: 'has_pending_answers', answers }`；否则 CAS 移除 `activeRun`（或删空壳）返回 `{ status: 'sealed' }`。与 `enqueueActiveRunAnswers` 共享同一 `version` 锁，数学保证二者严格线性化（零丢单、零双执行）。
6. **`clearActiveRun`**：取消或异常中止时按 `runId` 精确清理 `activeRun`，不误伤后续新运行。

### 4.3 0-状态 Redis 门铃与 `WorkflowCommandMux`（`packages/service/core/workflow/interrupt/hotChannel.ts`）

- **纯唤醒加速器**：API 在 `enqueueActiveRunAnswers` 成功后 fire-and-forget 发布 `streamRedisCacheAdapter.publish('wf:cmd:{runId}', 'wake')`；Worker 单例 `WorkflowCommandMux` 复用 1 条动态 Pub/Sub 连接订阅本机活跃 `runId`，并配备 `1000ms` 本地兜底定时器。
- **Redis 完全宕机仍 100% 正确**：即使 Redis Pub/Sub 订阅或发布完全失败，`WorkflowCommandMux` 仍保留本地 `1000ms` 兜底定时器定时唤醒 Worker 从 MongoDB Durable Inbox 拉取答卷，且静止收口时 `trySealActiveRun` 必然扫空 `queuedAnswers`。
- **早推卡与原地热唤醒**：`WorkflowQueue` 在 `priority === 1` 的 `submit` 类交互挂起时立即调 `registerActiveInterrupt` 并早推 `pending` SSE 卡片；收到热答卷后在主循环串行调用 `applyHotInterruptAnswers`，同步回推 `submitted` SSE 卡片并立即重新入队对应分支；若容器节点运行中先收到同根兄弟答卷则暂存 `bufferedHotAnswers` 待容器重挂起即刻消费。

---

## 五、前端 UI 动静分离（极简 `PendingInterruptDock` + 纯 `chatRecords` 派生）

### 5.1 活跃待办区：`PendingInterruptDock`

组件位于 `projects/app/src/components/core/chat/ChatContainer/ChatBox/Input/PendingInterruptDock/`：

1. **纯服务端记录派生（零本地黑名单、零伪造回执）**：
   - `ChatBox` 直接由 `findAllActivePendingInteractives(chatRecords)` 过滤掉 `paymentPause` 后派生 `dockInterruptCards`，不维护 `locallyClosedInterruptIds` 或 `/init` 差集猜测；
   - **热提交（`streamMode === 'existing'`）**：仅将该卡加入 `submittingInterruptIds` 锁定按钮防重复提交；Worker 热唤醒后通过 SSE 实时推送 `status: 'submitted'` 卡片更新 `chatRecords`，卡片自动移出交互区并渲染服务端回执；流收尾时执行一次 `refreshChatRecords()` 对齐 DB 最终态；
   - **冷提交（`streamMode === 'attach'`）**：保持表单挂载与草稿（仅锁提交态）并挂接 `/api/core/chat/resume`：
     - 若 `/resume` 返回权威 `completedRecords`，直接合并进 `chatRecords` 并解锁按钮；
     - 若实流 `[DONE]` 或流错误收尾（`finalStatus !== generating` 且无 `completedRecords`），调用 `ChatRecordContext.refreshChatRecords()` 回刷权威 DB 记录（期间不清空 `chatRecords`、不卸载 Dock，保留未提交兄弟卡或失败重试卡的表单草稿）；
     - 若中途网络断流（`finalStatus === generating`），不关闭、不伪造、不拉黑任何卡片，仅解锁等待后续自动重连；
   - **放弃交互与收起后发新消息**：
     - 点击 Dock 右上角轻量 `×` 图标按钮经 `useConfirm` 二次确认调用 `POST /api/core/chat/interrupt/cancel`，成功后刷新记录对齐 DB 的 `expired` 状态；
     - 点击 Dock 右上角 `v` 收起按钮直接隐藏 Dock（不保留多余折叠提醒条，组件仍通过 `display: none` 挂载保活未提交表单草稿），底部自然露出普通 `ChatInput`；若用户在冷暂停态（`!isChatting`）直接从 `ChatInput` 发送新消息，前端静默调用 `POST /api/core/chat/interrupt/cancel`（不弹确认框）将未决待办置为 `expired` 并删除断点，再以最新记录开启全新一轮对话（若取消失败则报错中止发送且保留输入；外部 `/v1` 与 `/v2` API 单卡文本恢复契约不受影响）。
2. **极简视觉对齐 `AgentAskComposer` 与类型职责清晰分离**：
   - **`userInput` / `userSelect`**：承接于底部单列 `PendingInterruptDock`（白底、`myGray.250` 细边框、`20px` 圆角、柔和阴影、`maxH="45vh"` 内部滚动）；单行极简顶栏仅展示左侧节点标题 + 右侧轻量 `< 1 / N >` 翻页器（仅 `N > 1` 显示）、`v` 收起图标按钮与 `×` 放弃按钮；前端回归纯粹逐卡单卡提交（后端 `POST /api/core/chat/interrupt/submit` 继续保留 `answers: [...]` 数组契约兼容 API 调用方），提交后自动切至下一张待办卡，跨页与收起/展开均保留未提交表单草稿；
   - **`agentAsk` / `workflowBuilderPreview`**：单卡时直接渲染原生独立 `AgentAskComposer` / `WorkflowBuilderPreviewComposer`，不加外层包裹或额外取消按钮；
   - **`paymentPause`**：不进入 `PendingInterruptDock`、不隐藏底部普通 `ChatInput`，维持气泡内原版「灰字提示 + `继续运行` 按钮」交互。

### 5.2 对话气泡区：`AIResponseBox` 极简占位与只读回执（`paymentPause` 除外）

- **`userSelect` / `userInput` 的 `status === 'pending'`**：渲染克制的中性灰占位胶囊（`InteractivePendingPill`，圆点 + 节点名 + 「待交互 · 点击展开」/非活跃态「待交互」），既避免纯工作流先弹交互时 AI 气泡出现空白，也作为收起 Dock 后点击直接展开并定位到 `< k / N >` 对应卡片的唯一自然入口；
- **`userSelect` / `userInput` 的 `status === 'submitted'` / `'expired'`**：原地只读展示结果回执或「交互已结束」状态（完整兼容存量历史消息）；
- **`agentAsk` / `workflowBuilderPreview` / `paymentPause`**：保持原生外观不变（`agentAsk` 气泡内不渲染占位胶囊，`workflowBuilderPreview` 渲染原生预览卡，`paymentPause` 沿用原版 `RenderPaymentPauseInteractive` 在气泡内直接操作）。

### 5.3 i18n 全语言补齐

新增全部静态 i18n key 同步补齐 `LocaleList` 全部 6 种语言：`en`、`zh-CN`、`zh-Hant`、`ko-KR`、`tr-TR`、`ar`，禁止硬编码品牌名 `FastGPT`。

---

## 六、可观测验收场景

1. **双线/多卡冷态并发恢复**：节点 A 分出多个并发交互分支汇合到节点 D；多张卡同时出现在底部 `PendingInterruptDock` 的 `< 1 / N >` 翻页器中，用户逐卡提交后全部表单草稿跨页保留，所有分支恢复汇合触发 D；实流 `[DONE]` 结束后自动 `refreshChatRecords()` 对齐 DB 终态回执且 `chat_checkpoints` 已物理删除。
2. **分支 1 早推卡 + 分支 2 慢执行热态并行**：分支 1 在 100ms 内早推卡片到底部 Dock（气泡内展示克制中性灰占位胶囊），用户在分支 2 仍在运行时提交分支 1，`POST /api/core/chat/interrupt/submit` 经 DB 单文档 CAS 写入 `activeRun.queuedAnswers` 并返回 `streamMode: 'existing'`，分支 1 原地热唤醒并发推进直至 D 汇合（即使 Redis Pub/Sub 不可用也由 1000ms 本地定时器从 DB Durable Inbox 可靠拉起）。
3. **热冷撞车线性化边界**：Worker 在分支 2 结束执行 `trySealActiveRun` 的同一时刻收到 API `enqueueActiveRunAnswers`——双方在 `chat_checkpoints` 同一 `version` 锁上严格线性化：API 先胜则 Worker 读回 `has_pending_answers` 原地续跑；Worker 先胜则 API 获 `not_running` 并短等释租后无缝转冷唤醒，零丢唤醒、零双执行。
4. **中途断流与刷新追平**：热态刷新页面由 `/resume` 从帧 0 回放早推卡；冷附着中途断流（`finalStatus === generating`）不误关卡片不丢草稿；同 `interruptId` 并发提交 2 次仅生效 1 次。
5. **版本漂移保护、放弃交互与收起后发新消息**：暂停期间应用重新发布新版本，再次提交旧断点抛出明确版本变更提示；点击 Dock 右上角 `×` 经二次确认放弃后 `chat_checkpoints` 物理清理、卡片置为 `expired`（气泡展示「交互已结束」），用户可立即开启新对话；点击 `v` 收起 Dock 直接露出普通 `ChatInput`（点气泡占位胶囊可重新展开定位对应卡且草稿不丢；若直接从 `ChatInput` 发送新消息则静默自动取消未决交互并开启新轮次）。
6. **长表单滚动与流式不失焦**：上方分支 2 持续流式追加文本并自动滚底时，用户在底部 Dock 的表单中输入文字不失焦、不重置、不抖动；长表单在 `45vh` 内滚动且可一键收起查看上文。
