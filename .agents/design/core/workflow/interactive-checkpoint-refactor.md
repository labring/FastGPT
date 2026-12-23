# 工作流交互节点断点存储与执行引擎深度重构设计

> 状态：终稿（单 PR + 扁平 `ClientInteractiveCard` + `scopes[scopePath]` 架构，已吸收双轮红队复核）
>
> 关联文档：[交互节点开发指南](./interactive.md)、[多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md)、[Mongo 索引同步策略](../../common/mongo-index-sync-strategy.md)、[对话运行状态 Redis Lease 设计](../../bug/stream-resume-stale-reset.md)

---

## 1. 背景与现状根因

### 1.1 现状问题总览

当前 FastGPT 将 **聊天展示卡片（UI / 对话 transcript）** 与 **工作流执行断点（Engine runtime snapshot）** 混装在 `ChatItem.value[].interactive` 同一持久化字段中，且缺少统一的作用域断点抽象，引发以下已验证的结构性问题：

1. **客户端可伪造执行断点（严重安全边界漏洞）**：
   - `v1`/`v2` completions（`projects/app/src/pages/api/v1/chat/completions.ts:285-297`、`projects/app/src/pages/api/v2/chat/completions.ts:290-302`）、`chatTest.ts:186-196`、`pro/admin/src/pages/api/core/chat/chatHome.ts:177-258` 均从 `concatHistories(dbHistories, clientMessages)` 推导断点。
   - `ChatCompletionAssistantMessageParamSchema`（`packages/global/core/ai/llm/type.ts:233-239`）允许入参 `messages` 携带 `interactive: z.any()`，`normalizeCompletionMessages`（`packages/service/core/chat/completionMessage.ts:177`）原样放行非 `user` 消息，`GPTMessages2Chats`（`packages/global/core/chat/adapt.ts:1156-1161`）原样拷贝至 `value`。外部 API 或匿名分享链接调用方可通过构造 `messages[].interactive` 任意指定 `entryNodeIds`、`nodeOutputs`（经 `rewriteNodeOutputByHistories` 注入任意节点输出）和 `memoryEdges`（`filterOrphanEdges` 仅校验节点存在性，不校验边归属发布图）。
2. **断点运行态永久滞留 `ChatItem` 并向客户端/匿名分享链接泄漏**：
   - `updateInteractiveChat`（`packages/service/core/chat/saveChat.ts:858-902`）仅修改最内层叶子 `userSelectedVal` / `submitted`，从未剥离 `entryNodeIds`、`memoryEdges`、`nodeOutputs`、`skipNodeQueue`、`usageId`、`loopHistory`、`loopResult` 或递归 `childrenResponse`；`agentAsk`/`workflowBuilderPreview`（`saveChat.ts:709-715`）更不回写原 AI 消息，工作流内 `Agent` 节点触发的 `agentAsk` 同样永久残留运行态。
   - `paymentPause` 清理存在 fall-through 缺陷（`saveChat.ts:896-902`）：`chatItem.value.pop()` 后无条件执行 `chatItem.value[chatItem.value.length - 1].interactive = interactive`，单元素数组直接抛 `TypeError`，多元素数组将未标记 `continue` 的 `paymentPause` 写回前一项。
   - 仅非流式 JSON completions 通过 `formatCompletionResponseContent`（`projects/app/src/service/core/chat/utils.ts:104-133`）裁剪运行态；`getRecords_v2.ts:92-167`、`getPaginationRecords.ts:88-139`、`resume.ts:165-217`（`sanitizeOutLinkChatHistoryItem` / `transformPreviewHistories` 均不处理 `value[].interactive`）以及 SSE `SseResponseEventEnum.interactive`（`packages/service/core/workflow/dispatch/queue.ts:1673-1675`、`packages/service/core/workflow/dispatch/utils/index.ts:124-130`）均将完整 `nodeOutputs`（含内部 HTTP/DB 响应、未脱敏知识库切片、解密后的前置表单密码）和图拓扑直接下发给前端及匿名外链访客。
3. **文档膨胀与 $O(\text{depth})$ 重复快照**：
   - `LoopRun`（`packages/service/core/workflow/dispatch/loopRun/runLoopRun.ts:98,230`）、`ToolCall`（`packages/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/workflowToolRunner.ts:389-390`）及旧 `Loop`（`packages/service/core/workflow/dispatch/abandoned/runLoop.ts:98-101`）向内层 `runWorkflow` 透传完整父图 `runtimeNodes`/`runtimeEdges`，每层 `handleInteractiveResult`（`queue.ts:1644-1668`）都将全部非 `undefined` 的 `nodeOutputs` 和全量 `memoryEdges` 完整拷贝一遍。
   - 多轮串联交互（如 10 轮循环表单）全部追加在**同一条** `MongoChatItem` 文档内，叠加 $O(K^2)$ 增长的 `loopHistory`，逼近 MongoDB 16 MB BSON 单文档上限；Agent/ToolCall 工作流（`getMaxHistoryLimitFromNodes` 返回 `limit = 0`，`packages/global/core/workflow/runtime/utils.ts:67-74`）后续每轮对话都会把这些死断点全部读回内存。
4. **“末尾 ChatItem 推断断点”与多状态通道导致的连锁 Bug**：
   - **软删不同步**：`softDeleteChatItems`（`packages/service/core/chat/delete.ts:21-25`）写 `deleteTime`，`getChatItems`（`packages/service/core/chat/controller.ts:228`）过滤 `deleteTime: null`，但 `preChatRound`（`packages/service/core/chat/utils/prepare.ts:319-329`）、`resolveResponseChatItemId`（`packages/service/core/chat/interactiveResponseDataId.ts:50-59`）与 `updateInteractiveChat`（`saveChat.ts:717-721`）均遗漏 `deleteTime: null`。
   - **`isChildInteractive` 漏检完成态**：`getLastInteractiveValue`（`packages/global/core/workflow/runtime/utils.ts:236-238`）对 4 种容器包装直接返回不检叶子完成态；若 `mergeExistingAssistantResponses`（`saveChat.ts:821-848`）将本轮响应原位合并返回 `[]`，已完成子交互在下轮普通消息时被误重新触发。
   - **位置索引漂移**：`getLastInteractiveValue` 跳过末尾 `displayOnly` / 版本卡片（`runtime/utils.ts:219-222`），而 `updateInteractiveChat` 硬写 `chatItem.value[chatItem.value.length - 1]`（`saveChat.ts:901`），迫使 `pro/admin/src/service/core/ai/workflowBuilder/handler.ts:623-626` 手工 `splice`。
   - **OpenAI 多轮 `messages` 遮蔽**：带 `chatId` 且传 `[user1, assistant1, user2]` 时，`concatHistories` 把无 `interactive` 的 `assistant1` 排在末尾，静默破坏续跑。
   - **5 条割裂状态通道与容器碎片化**：运行状态分散在 `ChatItem.value[].interactive`、`ChatItem.memories`（`WORKFLOW_VARIABLE_CHECKPOINT_PREFIX` 与 `agentLoopMemory`）、`Chat.variables`、`ChatItem.value[].tools/toolResponses`、`chat_item_responses` 五处；4 种递归 `z.any()` 包装（`childrenInteractive` / `toolChildrenInteractive` / `loopRunInteractive` / `loopInteractive`）引发：`paymentPause` 打断 `Agent`/`ToolCall` 丢失首次入参、`WorkflowQueue` 与 `fastAgent` 并行中断单槽覆盖死锁、`dispatchPlugin` 暂停误报错误并清零计费、画布 `dispatchRunPlugin` 丢弃交互响应、`ToolCall` 在 `isResponseAnswerText=false` 或子应用内无 transcript 恢复、`userSelect.ts:149` / `formInput.ts:250` 硬编码 `histories.slice(0, -2)` 等系统性缺陷。

### 1.2 根因定性

所有问题同源：**缺少服务端独占的“扁平作用域断点表（`scopes[scopePath]`）”抽象，把客户端展示卡片、服务端执行游标与容器私有状态全部耦合在客户端可读写的递归 `ChatItem.value[].interactive` 载荷上。**

---

## 2. 设计目标与明确非目标

### 2.1 核心目标

1. **存储与安全硬隔离 + 零线协议破坏**：将 `ChatItem.value[].interactive` 收敛为**扁平、保留顶层 `type`/`params`** 的纯展示结构（对外出站 `ClientInteractiveCard` 仅含 `interruptId` 与 `status: 'pending' | 'submitted' | 'expired'`，库内 `PersistedInteractiveCard` 仅多内部 `parentToolCallId`，与已发布 `sdk/client` 及外部 SSE 消费者 100% 线兼容，零引擎运行态字段）；执行断点统一落入服务端独占的 `chat_checkpoints` 集合（Phase 1A 仅提供 MongoDB DAL 实现，与未迁出的 `chats`/`chatitems` 保持同事务方言一致，待会话表迁出时再同步补 Phase 1B OceanBase 实现）。
2. **极简在线生命周期（零 TTL、零 `consumed` 态、写侧权威收口）**：复用既有 Redis `generationLease`（`packages/service/core/chat/generationLease.ts`）提供会话级并发互斥，在获取租约后再读取权威断点；执行期间对断点只读不写。`chat_checkpoints` 仅在会话存在未完成交互时保留单条记录（由唯一索引 `fg_chat_ckpt_chat_u` 约束），一旦正常完成（`submit` / `query`）、用户停止生成、消息软删回滚或会话/应用删除即物理删除，生命周期由兜底消息清理统一管理，读侧无需查库对账。
3. **容器无关的扁平作用域表 `scopes[scopePath]`**：借鉴 LangGraph `checkpoint_ns` 思路，用通用的 `scopes: Record<string, ScopeCheckpoint>`（含通用 `DagCursor` 与容器自定 `nodeState`）彻底取代 4 种递归 `z.any()` 包装与集中式容器枚举。`packages/global` 与 `packages/dal` **零容器类型耦合**；每个容器在自身模块内维护极小本地 Zod Schema，直接读写 `checkpointContext.readNodeState(LocalSchema)` / `writeNodeState(state)`，暂停时直接写入共享 `checkpointDraft.scopes[scopePath]`，**零逐层套壳冒泡**。
4. **并行多中断排队与零前端大改**：支持 `WorkflowQueue`（`pendingInterrupts[]`）与 `fastAgent`（`queuedPausedTools` + 独立子作用域）并发多中断排队，服务端按优先级逐张呈现单张 `ClientInteractiveCard`（保留 `paymentPause` 优先级 `0` + 同层多节点合并）。
5. **单 PR 一步到位（1 个主仓 PR + 1 个 `pro/` 配套 PR）**：直接删除全部旧递归包装、`extractDeepestInteractive`、`getLastInteractiveValue`、`WORKFLOW_VARIABLE_CHECKPOINT_PREFIX`、前端旧兜底与死代码；不保留运行期旧断点双读迁移适配，仅在读边界保留只读 `toClientInteractiveCard()` 投影以兼容存量历史记录展示与模型回放。

### 2.2 明确非目标（严格排除，禁止引入）

1. **不做应用/插件版本锁定**：子应用（`appModule`）与插件（`pluginModule`）在暂停与恢复期间沿用主干现有版本加载逻辑，不记录或强制固定历史版本 ID。
2. **不做循环入参数组冻结**：`LoopRun` 不额外快照冻结循环输入数组，沿用主干现有解析变量读取行为。
3. **不做数据库二级租约 / 中间状态机 / 乐观锁 / 独立 TTL**：`chat_checkpoints` 不引入数据库级租约字段、执行中中间态、乐观锁版本号、数据库心跳定时器、`consumed` 历史重开态或独立 TTL 索引；会话级并发互斥完全复用既有 Redis `generationLease`，执行期间不修改断点文档，抛错自然保留活跃记录供用户重试。
4. **不做在途旧格式断点跨发布双读迁移**：不引入运行期旧断点转换适配器；发布后存量未提交的老交互在历史读边界统一投影为 `status: 'expired'`（只读已过期卡片并解锁输入框），用户刷新后重新发起即可。

---

## 3. 存储与控制面设计

### 3.1 客户端安全展示卡片：扁平 `ClientInteractiveCard`

定义于 `packages/global/core/workflow/template/system/interactive/type.ts`（browser-safe，禁止 `.strict()`）。

**线协议兼容关键设计**：保持 `type` 和 `params` 位于**顶层**（不套一层 `prompt`），与已发布的 `sdk/client/src/helpers/interactive.ts:104-108,245-279`、`sdk/client/src/core/sse.ts:244-252`、OpenAPI `examples.ts` 及所有第三方 SSE 消费者 **100% 线兼容**，同时彻底剥离所有引擎运行态字段：

```ts
export const InteractiveCardStatusWriteSchema = strictEnum(['pending', 'submitted', 'expired'], {
  reason: 'Interactive card status write transition and strict protocol boundary'
});
export const InteractiveCardStatusReadSchema = requiredFallbackEnum(
  ['pending', 'submitted', 'expired'],
  'expired'
);
export type InteractiveCardStatus = z.infer<typeof InteractiveCardStatusWriteSchema>;

export type InteractiveContinuationMode = 'submit' | 'query';

/** 叶子交互纯展示联合体（服务端 PendingInterruptEntry.prompt 与非流式 completions 复用）。 */
export const InteractivePromptPayloadSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema,            // { type: 'userSelect', params: { description, userSelectOptions, userSelectedVal? } }
  UserInputInteractiveSchema,             // { type: 'userInput', params: { description, inputForm: UserInputFormItemSchema[] } }（画布节点配置单独使用 FormInputConfigItemSchema）
  PaymentPauseInteractiveSchema,          // { type: 'paymentPause', params: { description? } }（兼容历史 null -> '' 预处理且保持可选）
  AgentAskInteractiveSchema,              // { type: 'agentAsk', params: { toolCallId, arguments } }
  WorkflowBuilderPreviewInteractiveSchema // { type: 'workflowBuilderPreview', params: { toolCallId, arguments } }
]);
export type InteractivePromptPayload = z.infer<typeof InteractivePromptPayloadSchema>;

/** 扁平附加到顶层 type / params 旁的极简控制元信息（零引擎运行态字段）。 */
const ClientInteractiveCardMetaShape = {
  interruptId: z.string().min(1).meta({ description: '服务端签发的不透明交互 ID' }),
  status: InteractiveCardStatusReadSchema.meta({ description: '卡片展示状态' })
};

/** 写入 SSE event=interactive 与历史 API 的唯一扁平客户端结构（userInput 额外声明已弃用只读兼容字段 params.submitted，由出站边界按 status !== 'pending' 派生，不落盘）。 */
export const ClientInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  ClientUserInputInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(ClientInteractiveCardMetaShape)
]);
export type ClientInteractiveCard = z.infer<typeof ClientInteractiveCardSchema>;

/** 库内 ChatItem.value[].interactive 持久化结构：仅比客户端多内部可选 parentToolCallId，出站剥离。 */
export const PersistedInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  UserInputInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(PersistedInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(PersistedInteractiveCardMetaShape)
]);
export type PersistedInteractiveCard = z.infer<typeof PersistedInteractiveCardSchema>;
```

**对 `ChatItem` 持久化写路径的收口（`packages/service/core/chat/saveChat.ts`）**：
- `updateInteractiveChat` 不再按 `chatItem.value[chatItem.value.length - 1]` 定位，也不再通过 `MongoChatItem.findOne({ ..., obj: AI }).sort({ _id: -1 })` 盲查：
  - 目标 `MongoChatItem` 精确按 `{ ...buildChatSourceQuery(chatSource), chatId, dataId: checkpoint.aiChatItemDataId, obj: ChatRoleEnum.AI, deleteTime: null }` 定位；
  - 在 `chatItem.value` 内按 `item.interactive?.interruptId === answeredInterruptId` 精确定位目标卡片（彻底消除末尾 `displayOnly` 或版本卡片错位）；
  - `userSelect` / `userInput`：仅更新该卡片的 `status = 'submitted'` 与 `params.userSelectedVal` / `params.inputForm[].value`（保留既有密码加密与 `normalizeChatFileStoreValues`）；
  - `paymentPause`：直接执行 `chatItem.value = chatItem.value.filter((item) => item.interactive?.interruptId !== answeredInterruptId)` 移除卡片，彻底根除 `saveChat.ts:896-902` `pop()` fall-through 崩溃与错写；
  - 若本轮续跑产生新的暂停或队列中弹出下一张并行中断，在 `chatItem.value` 末尾经 `attachClientInteractiveCard` 追加新的 `ClientInteractiveCard`（`mergeExistingAssistantResponses` 保持 `interactive` 项独立边界，直接追加在最后）。

### 3.2 容器无关的通用断点 Schema（`packages/global/core/workflow/checkpoint/{type.ts,utils.ts}`）

`type.ts` 仅定义与具体容器解耦的通用原子 Schema（`encodeEdgeStateKey` 与 `encodeScopeSegment` 独立放在 `checkpoint/utils.ts`，只依赖 `zod` 与 `@fastgpt/global/*`，**不迁移 `LoopRunHistoryItemSchema` / `WorkflowRuntimeSummarySchema` 到 `global`**，零物理集合/表名，完全满足 `fastgpt/dal-contract-purity` 与 `syntax.md` 禁止 re-export 约束）：

```ts
/**
 * 稀疏边状态映射：key 经 encodeEdgeStateKey 编码为
 * `${enc(source)}|${enc(sourceHandle)}|${enc(target)}|${enc(targetHandle)}`
 * 避免与 handleId 中的 `:` / `->` / `|` 冲突；缺省 'waiting' 不落库。
 */
export const SparseEdgeStateMapSchema = z.record(
  z.string(),
  strictEnum(['active', 'skipped'], {
    reason: 'Persisted workflow checkpoint DAG edge execution state'
  })
);
export type SparseEdgeStateMap = z.infer<typeof SparseEdgeStateMapSchema>;

/** 单个暂停节点的精确恢复状态（折叠原 entryNodeIds / entryModeByNodeId / consumedIncomingEdges / nodeResponseIdByNodeId）。 */
export const PausedNodeCursorSchema = z.object({
  /**
   * 显式区分暂停发生时机，根除 paymentPause 与容器续跑语义碰撞：
   * - 'pre_execute'：节点执行前暂停（checkTeamBlance 欠费暂停）→ 恢复时以全新节点进入
   * - 'mid_node'：节点内部暂停（交互叶子或容器）→ 恢复时消费子作用域状态或用户答案
   */
  entryMode: strictEnum(['pre_execute', 'mid_node'], {
    reason: 'Persisted workflow checkpoint paused node resume mode'
  }),
  /** 该暂停节点消费前的精确入边状态（统一生产与调试恢复，替代 queue.ts:1703 盲标 'active'）。 */
  consumedIncomingEdges: SparseEdgeStateMapSchema,
  /** 该节点的持久化响应记录 ID（用于恢复后增量关联同一节点详情）。 */
  nodeResponseId: z.string().optional()
});
export type PausedNodeCursor = z.infer<typeof PausedNodeCursorSchema>;

/** 单层 DAG 作用域游标：按 pausedNodes[nodeId] 归属保存，局部 carryover 无需反解析边键。 */
export const DagCursorSchema = z.object({
  pausedNodes: z.record(z.string(), PausedNodeCursorSchema),
  edgeStates: SparseEdgeStateMapSchema,
  /** 合并既有已恢复输出与本轮 executedNodeIds 新产出的增量输出表，绝不扫描未执行的外层父节点。 */
  nodeOutputs: z.array(NodeOutputItemSchema),
  skipNodeQueue: z.array(z.object({ id: z.string(), skippedNodeIdList: z.array(z.string()) }))
});
export type DagCursor = z.infer<typeof DagCursorSchema>;

/** 任意作用域节点的通用断点载荷：容器私有状态放在不透明字典 nodeState 中，由各容器本地 Zod Schema 校验。 */
export const ScopeCheckpointSchema = z.object({
  dag: DagCursorSchema.optional(),
  nodeState: z.record(z.string(), z.unknown()).optional()
});
export type ScopeCheckpoint = z.infer<typeof ScopeCheckpointSchema>;

/** 服务端轻量中断描述项（不包含任何嵌套运行态，所有运行态均扁平存于 scopes[scopePath]）。 */
export const PendingInterruptEntrySchema = z.object({
  interruptId: z.string().min(1),
  /** 产生该中断的精确作用域路径（如 "root/loop1/body/app2/child/select3" 或 "root"）。 */
  scopePath: z.string().min(1),
  /** 0 = paymentPause（始终最先服务，支持同层多节点合并），1 = 业务交互节点。 */
  priority: z.union([z.literal(0), z.literal(1)]),
  /** 拥有该中断的根图入口节点 ID；priority=0 且根层多节点欠费时恢复将派发全部 pre_execute 节点。 */
  rootEntryNodeId: z.string().min(1),
  sourceNodeId: z.string().min(1),
  parentToolCallId: z.string().optional(),
  prompt: InteractivePromptPayloadSchema
});
export type PendingInterruptEntry = z.infer<typeof PendingInterruptEntrySchema>;

/** 画布单步调试（debug.ts）无状态往返使用的内联断点载荷。 */
export const DebugCheckpointSchema = z.object({
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  /** 调试模式下本步需要继续执行的嵌套入口节点 ID 列表。 */
  debugResumeNodeIds: z.array(z.string()).optional()
});
export type DebugCheckpoint = z.infer<typeof DebugCheckpointSchema>;
```

### 3.3 服务端独占断点仓储：`chat_checkpoints`（Phase 1A DAL）

严格遵循 `AGENTS.md` 与 [多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md) 目录规范，落盘于 `packages/dal/db/repos/chatCheckpoint/`（同事务交互链路依赖的 `ChatRepository` / `ChatItemRepository` 均为 Phase 1A `mongo`-only，本阶段同步采用 Phase 1A `mongo`-only，待后续一同补充 Phase 1B `oceanbase/` 实现）：

```text
packages/dal/db/repos/chatCheckpoint/
├── repo.type.ts           # 【公开】ChatCheckpointDomainDTO、Write/Read Zod Schema、ChatCheckpointRepository 契约
├── repo.ts                # 【公开】defineRepoToken('ChatCheckpointRepository', { mongo })
└── mongo/                 # 【私有】不暴露于 packages/dal/package.json exports
    ├── schema.ts          # defineMongoCollection({ name: 'chat_checkpoints', datasource: 'main', indexes })
    └── repo.ts            # extends MongoRepositoryBase
```

注册清单（满足 `schema-drift-guard.test.ts` 与 `privateBoundary.mjs` 门禁）：
- `packages/dal/package.json` `exports` 新增 `"./db/repos/chatCheckpoint/repo"` 与 `"./db/repos/chatCheckpoint/repo.type"`；
- `packages/dal/db/repos/registry.ts` 将 `chatCheckpointMongoCollection` 加入 `coreMongoCollections`。

#### 领域模型（`packages/dal/db/repos/chatCheckpoint/repo.type.ts`）

仅导入 `zod`、`@fastgpt/global/*` 与 `../../parse`、`../../types`；实体主键 `_id` 统一采用 `@fastgpt/global/common/string/entityId` 24-hex `EntityId`。仅保留当前活跃断点记录，不保存 `status`、`answeredByDataId` 或 `expiresAt`：

```ts
export const ChatCheckpointDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: strictEnum(Object.values(ChatSourceTypeEnum), {
    reason: '断点归属会话源类型必须与枚举一致'
  }),
  sourceId: EntityIdSchema,
  chatId: z.string().min(1),
  aiChatItemDataId: z.string().min(1),
  usageId: optionalNullToUndefined(z.string().min(1)),
  /** 按 scopePath 索引的扁平作用域断点表（含各层 dag 游标与容器私有 nodeState）。 */
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  /** 按优先级排序的待处理中断队列（priority=0 的 paymentPause 始终排最前；队首即当前展示卡片）。 */
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  createdAt: PersistedDateSchema,
  updatedAt: PersistedDateSchema
});
export type ChatCheckpointDomainDTO = z.infer<typeof ChatCheckpointDomainReadSchema>;
```

#### MongoDB Schema 与托管索引（`mongo/schema.ts`，单一复合唯一索引）

全部索引通过 `defineMongoCollection({ indexes })` 声明，零字段级 inline 选项，采用 `fg_` 前缀且 ≤ 63 ASCII 字节：

```ts
export const ChatCheckpointCollectionName = 'chat_checkpoints';

export const chatCheckpointMongoCollection = defineMongoCollection<ChatCheckpointMongoDoc>({
  name: ChatCheckpointCollectionName,
  datasource: 'main',
  schema: ChatCheckpointMongoSchema,
  indexes: [
    // 单一复合唯一索引同时覆盖单会话点查/upsert 与按 (sourceType, sourceId[, chatIds]) 级联删除（19B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1 },
      options: {
        name: 'fg_chat_ckpt_chat_u',
        unique: true
      }
    }
  ]
});
```

### 3.4 在线单活生命周期、写侧权威收口与并发控制

1. **持锁后读断点 + 显式过期拦截**：
   - `preChatRound`（`packages/service/core/chat/utils/prepare.ts`）先调 `tryStartChatGenerationLease` 抢占 Redis 租约，再调 `chatCheckpointService.resolveForResume({ sourceType, sourceId, chatId, interruptId })` 查询当前会话活跃断点。
   - **显式 `interruptId` 过期保护**：当客户端显式传入 `interruptId` 而数据库中已无活跃断点或队列中不含该 `interruptId` 时，直接抛出明确 `UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR)`，**绝不**静默降级将表单 JSON 当作普通聊天文本喂给工作流。
2. **409 `reusePreviousAi` 对齐**：
   - `getInteractiveContinuationMode(answeringInterrupt.prompt.type) === 'submit'` 时，先校验 `MongoChatItem`（`dataId: checkpoint.aiChatItemDataId, obj: AI, deleteTime: null`）存在，再通过 `updateRecovery({ reusePreviousAi: true })` 句柄原子更新 Redis 租约与闭包 `currentToken`。
3. **混合 `query` → `submit` 的 `aiChatItemDataId` 刷新**：
   - 若本轮是 `query` 模式（新建了 `AI_2`）且执行命中新的暂停或保留 carryover 中断，同事务先将原 `AI_1` 卡片落盘为 `'submitted'`，再以 `upsertByChat` 将会话唯一断点的 `aiChatItemDataId` 刷新为 `AI_2.dataId`。
4. **写侧一次性终态收口（零读侧查库对账）**：
   - `submit` / `query` 正常完成且无剩余中断：原卡片更新为 `'submitted'`（`paymentPause` 直接移除卡片）并调用 `deleteByChat` 物理删除断点；
   - `stopped: true`：将消息中尚未闭环的 `'pending'` 卡片置为 `'expired'` 并物理删除断点；
   - `softDeleteChatItems`：同一事务内标记被删消息 `deleteTime`、直接 `deleteByChat` 清理会话断点，并将退回到会话末尾可见 AI 消息上的未闭环 `'pending'` 或 `query` 模式卡片置为 `'expired'`，防止下一轮普通提问被回滚后的 Ask/Preview 吞掉。

### 3.5 软删 / 硬删联动（`packages/service/core/chat/delete.ts`）

- **`softDeleteChatItems`**：同事务内依次执行 `MongoChatItem.updateMany`（写 `deleteTime`）、`chatCheckpointService.deleteByChat`（物理清空会话断点）与 `expireTailOpenInteractiveOnSoftDelete`（将末尾可见 AI 消息上未闭环的交互卡片收口为 `status: 'expired'`）。
- **`deleteChatResourcesBySource`** 与商业版 `cleanExpiredChatHistories`：整源删除与批量会话删除事务中同步调用 `chatCheckpointService.deleteBySource` / `deleteByChats`（均走 `fg_chat_ckpt_chat_u` 前导列，零全表扫描）。

### 3.6 安全入出站边界与全入口矩阵

#### 入站硬边界（彻底根治客户端伪造注入）
- **统一总闸**：`chatTest.ts`、`pro/chatHome.ts`、`skill/debugChat/handler.ts` 与 `v1`/`v2` completions 均经 `GPTMessages2Chats`（`packages/global/core/chat/adapt.ts`）解析请求消息（前 3 者不经过 `normalizeCompletionMessages`）。`GPTMessages2Chats` 无条件忽略入站 `messages[].interactive` 形成全入口统一总闸；同时在 `packages/service/core/chat/completionMessage.ts`（`normalizeCompletionMessages`）对 `v1`/`v2` 入站 `messages[].interactive` 做纵深剥离；`ChatCompletionAssistantMessageParamSchema.interactive` 标注 `deprecated: true` 并在服务端彻底忽略。
- **可选请求字段 `interruptId`**：在 `CompletionsBodySchema` / `ChatTestPropsSchema` / `ChatHomeBodySchema`（`packages/global/openapi/core/chat/completion/api.ts`）、`WorkflowBuilderChatBodySchema`（`packages/global/openapi/core/workflow/builder/api.ts`）、`SkillDebugChatBodySchema`（`packages/global/openapi/core/ai/skill/api.ts`）与 `ChatAgentHelperCompletionsParamsSchema`（`packages/global/core/ai/auxiliaryGeneration/type.ts`）支持可选 `interruptId?: string`。所有断点读取严格按鉴权后的 `(teamId, sourceType, sourceId, chatId)` 隔离校验。

#### 出站硬边界与历史只读投影 `toClientInteractiveCard()`
在 `packages/service/core/chat/interactiveCard.ts` 导出统一只读投影函数 `toClientInteractiveCard()`、批量归一化辅助 `normalizeChatItemsInteractive()` 与出站剥离辅助 `stripInternalInteractiveFields()`，统一接入 `getChatItems`（`packages/service/core/chat/controller.ts`）、客户端历史读取接口（`getRecords_v2` / `getPaginationRecords` / `resume`）以及两处绕过 `getChatItems` 直查 `MongoChatItem.find` 的 `pro/` 历史加载器（`pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` 与 `pro/admin/src/service/core/ai/workflowBuilder/task/entity.ts`）：
- **新格式 `PersistedInteractiveCard` / `ClientInteractiveCard`**：内部持久化保留可选 `parentToolCallId`（供 `chats2GPTMessages` 子工具交互过滤），对外出站统一剥离为扁平 `ClientInteractiveCard`（顶层含 `type`、`params`、`interruptId`、`status: 'pending' | 'submitted' | 'expired'`，并为非 `pending` 的 `userInput` 派生只读兼容字段 `params.submitted: true`）；
- **存量旧格式 `ChatItem.value[].interactive`**：
  1. 沿 `params.childrenResponse` 向下遍历（深度上限 100 + `WeakSet` 防环），**扫描每一层中间包装**（如 `loopRunInteractive → toolChildrenInteractive → childrenInteractive → leaf`）：若遇到 `toolChildrenInteractive`，提取内部 `parentToolCallId = params.toolCallId ?? params.toolParams?.toolCallId`；若该层畸形缺失 `toolCallId`，直接返回 `undefined`（丢弃 `value.interactive`，绝不降级成顶层 `agentAsk`）；
  2. 对叶子 `userInput` 归一化剔除画布静态配置字段（`valueType` / `customPdfParse` / `listInputType` / `listReference`）与空数值限制，并校验叶子属于 `InteractivePromptPayloadSchema`；
  3. 合成稳定 `interruptId = leaf.interactiveId ?? leaf.params?.toolCallId ?? \`legacy:${chatItemDataId}:${valueIndex}\``；
  4. 投影历史 `status`（持久化写边界剥离旧 `params.submitted` / `params.continue`，客户端出站边界对非 `pending` 的 `userInput` 自动派生只读兼容字段 `params.submitted: true`）：
     - `userSelect`：`params.userSelectedVal ? 'submitted' : 'expired'`；
     - `userInput`：`params.submitted || !isTailItem || hasMoreNext ? 'submitted' : 'expired'`（兼容早于 `submitted` 字段引入的存量非尾项表单）；
     - `paymentPause`：`params.continue ? 'submitted' : 'expired'`；
     - `agentAsk` / `workflowBuilderPreview`：`(hasFollowingHuman || hasMoreNext) ? 'submitted' : 'expired'`；
  5. 返回**扁平卡片**（顶层仅保留 `type` / `params` / `interruptId` / `status`，彻底剔除 `entryNodeIds` / `memoryEdges` / `nodeOutputs` / `skipNodeQueue` / `usageId` / `loopHistory` / `loopResult` / `childrenResponse`）。
- **SSE 与非流式 completions**：`WorkflowQueue` 仅发射 `workflowSseEvent.interactive(clientInteractiveCard)`；`formatCompletionResponseContent`（`projects/app/src/service/core/chat/utils.ts`）收敛为直接投影 `{ type: card.type, params: card.params }`，与 OpenAI/v1/v2 非流式响应与已发布客户端 100% 兼容。

#### 全入口接入矩阵

| 入口文件 | 断点解析与续跑策略 | `interruptId` 处理 | 备注 |
| --- | --- | --- | --- |
| `projects/app/src/pages/api/v1/chat/completions.ts` | `preChatRound` 持租约后走 `ChatCheckpointService` | Web/外链显式传 `interruptId`（过期直接报 `UserError`）；外部 OpenAI API 省略时自动匹配当前 `chatId` 唯一活跃断点队首（不再被多轮 `messages` 遮蔽） | `NO_RECORD_HISTORIES` 无持久化断点，忽略 `messages[].interactive` |
| `projects/app/src/pages/api/v2/chat/completions.ts` | 同 v1 | 同 v1 | 同 v1 |
| `projects/app/src/pages/api/core/chat/chatTest.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `packages/service/core/ai/skill/debugChat/handler.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `pro/admin/src/pages/api/core/chat/chatHome.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `pro/admin/src/service/core/ai/workflowBuilder/handler.ts` | 持租约后走 `ChatCheckpointService`（`query` 模式） | 显式传 `interruptId`；从 `checkpoint.usageId` 读取用量 ID | 删除版本卡片 `splice`；`task/entity.ts` 接入 `toClientInteractiveCard()` |
| `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` | 轻量纯对话 `query` 断点（`scopes` 仅存轻量 `nodeState`，无 `dag`） | 可选 `interruptId` | 历史读取接入 `toClientInteractiveCard()`；停止伪造空运行态字段 |
| `projects/app/src/pages/api/core/workflow/debug.ts` | `DebugCheckpointAdapter`（无 DB 落库，经 `WorkflowDebugBody/ResponseSchema.debugCheckpoint` 往返） | 内联 `debugCheckpoint` + `interruptId` | 需 `WritePermissionVal`，与 `ChatItem` 隔离 |
| `packages/service/support/outLink/runtime/service.ts`、`projects/app/src/service/core/app/utils.ts`、`projects/app/src/service/support/mcp/utils.ts`、`pro/admin/src/service/core/app/evaluation/index.ts` | 保持单轮/无交互语义，不读写断点 | — | 行为不变 |

---

## 4. 执行引擎与 `scopes[scopePath]` 协议设计

### 4.1 架构优势：`scopes[scopePath]` vs 旧递归套壳

- **`global`/`dal` 零容器耦合**：`packages/global/core/workflow/checkpoint/type.ts` 与 `packages/dal/db/repos/chatCheckpoint/` 只感知通用 `DagCursor` 与不透明 `nodeState`，任何容器增改仅修改容器自身文件（内聚本地 5 行 Zod Schema）。
- **零冒泡包装**：每层暂停时直接写入共享内存草稿 `checkpointDraft.scopes[scopePath]`，向上仅返回轻量的 `PendingInterruptEntry[]` 描述符。
- **路径前缀天然隔离**：兄弟分支与并发工具各自落入互不重叠的 `scopePath`，消除 $O(\text{depth})$ 重复快照与单槽覆盖死锁。

### 4.2 作用域寻址、一次性消费与 `WorkflowCheckpointContext`（`packages/service/core/workflow/checkpoint/type.ts`）

`WorkflowContextData`（`packages/service/core/workflow/dispatch/context/index.ts`）新增 `checkpointContext?: WorkflowCheckpointContext`（**严禁在 ALS 中传播数据库事务**）：

- **路径格式与转义**：
  - 根工作流起始于 `scopePath = 'root'`；`forkScope(segment)` 统一执行 `` `${scopePath}/${encodeURIComponent(segment)}` ``，确保前缀 `${scope}/` 永不与 `node1`/`node10` 冲突；
  - 约定段名：`WorkflowQueue` 调度节点 → `forkScope(nodeId)`；`LoopRun` / 旧 `Loop` 循环体 → `forkScope('body')`；`AppModule` / `Plugin` 子工作流 → `forkScope('child')`；`Agent` / `ToolCall` 每个工具调用 → `forkScope(toolCallId)`。
- **草稿初始化与严格一次性消费（防止循环回连与 `LoopRun` 第 2 轮重入误消费）**：
  - **草稿继承**：恢复启动构造根 `WorkflowCheckpointContext` 时，必须初始化 `checkpointDraft.scopes = cloneDeep(checkpoint.scopes)`，确保未参与本轮恢复的兄弟分支（`root/branchB/*`、`root/agent1/call_2/*`）在 `snapshotScopes()` 中完整保留；
  - **一次性读取集**：维护独立的内存读取映射 `resumeReadableScopes = cloneDeep(checkpoint.scopes)`（永不写 DB）；`readDagCursor()` / `readNodeState()` 命中后立即从 `resumeReadableScopes` 弹出（one-shot），保证同轮二次进入同一 `scopePath` 不会重读旧状态；
  - **一次性叶子消费**：根上下文维护 `answeringConsumed = false`；`consumeLeafInterrupt(expectedType, nodeId)` 仅在 `!answeringConsumed && scopePath === answeringInterrupt.scopePath && answeringInterrupt.prompt.type === expectedType` 时将 `answeringConsumed = true` 并返回 `{ interruptId }`；循环图回连或 `LoopRun` 后续迭代再次访问同一 `nodeId` 时返回 `undefined`，正常触发新一次暂停；
  - **路径守卫与精准清理**：`isOnResumePath()` 仅在 `!bypass && (scopePath === targetScopePath || targetScopePath.startsWith(scopePath + '/'))` 时为 `true`；容器或节点**仅当返回 0 个未决中断（正常完成）时**调用 `clearScope(ownScope)`，删除 `checkpointDraft.scopes` 中等于 `ownScope` 或以 `${ownScope}/` 为前缀的条目，绝不波及任何兄弟作用域。

```ts
export type WorkflowCheckpointContext = {
  readonly scopePath: string;
  readonly isResuming: boolean;
  readonly answeringInterrupt?: PendingInterruptEntry;
  /** 本轮恢复启动时原始断点中的全部待处理中断只读快照（用于队列计算 carryover）。 */
  readonly initialPendingInterrupts: readonly PendingInterruptEntry[];

  /** 判断当前作用域是否处于本次恢复目标路径上（被 pre_execute bypass 时恒为 false）。 */
  isOnResumePath: () => boolean;

  /** 派生子作用域上下文；'pre_execute' 节点与 LoopRun 非恢复迭代传 bypass: true 彻底隔离旧断点。 */
  forkScope: (segment: string, opts?: { bypass?: boolean }) => WorkflowCheckpointContext;

  /** 一次性读取当前作用域的 DAG 游标（从 resumeReadableScopes 弹出，防止循环重入二次读取）。 */
  readDagCursor: () => DagCursor | undefined;
  /** 写入当前作用域的 DAG 游标到共享 checkpointDraft。 */
  writeDagCursor: (cursor: DagCursor) => void;

  /** 容器使用自身本地 Zod Schema 一次性读取私有状态（从 resumeReadableScopes 弹出）。 */
  readNodeState: <T>(schema: z.ZodType<T>) => T | undefined;
  /** 容器暂停时写入私有状态到 checkpointDraft.scopes[scopePath].nodeState。 */
  writeNodeState: (state: Record<string, unknown>) => void;

  /** 严格一次性消费本次叶子回答（置 answeringConsumed = true），防止循环回连或后续迭代重复消费同一答案。 */
  consumeLeafInterrupt: (
    expectedType: 'userSelect' | 'userInput',
    nodeId: string
  ) => { interruptId: string } | undefined;

  /** 节点正常完成（返回 0 中断）后清理当前作用域及 `${scopePath}/` 后代，不影响兄弟作用域。 */
  clearScope: (targetScope?: string) => void;

  /** 导出待持久化的完整 scopes 快照（保留未触碰的兄弟作用域）。 */
  snapshotScopes: () => Record<string, ScopeCheckpoint>;
};
```

### 4.3 核心调度机制：增量合并、通用 Carryover 不变量与 `paymentPause`

1. **增量 `nodeOutputs` 合并与编码稀疏边（`packages/service/core/workflow/dispatch/queue.ts`）**：
   - `WorkflowQueue` 维护 `executedNodeIds: Set<string>`，记录本层队列实际产出过输出的节点；
   - **统一合并规则（根层与内联容器完全一致）**：暂停写入 `writeDagCursor(...)` 时执行 `nextOutputs = mergeNodeOutputs(priorDagCursor?.nodeOutputs ?? [], outputsOf(executedNodeIds))`（按 `(nodeId, key)` 去重覆盖）。既保证内联 `LoopRun` 同一轮次内多次串联暂停（`LoopRunStart → Node1 → UserSelect_1 → Node2 → FormInput_2`）绝不丢失第 1 次暂停前的 `LoopRunStart`/`Node1` 输出，又绝不扫描未执行的外层父节点，保持 $O(1\times)$ 体积；
   - 边状态键经 `encodeURIComponent` 编码为 `${enc(source)}|${enc(sourceHandle)}|${enc(target)}|${enc(targetHandle)}`，暂停节点精确入边直接归属存于 `pausedNodes[nodeId].consumedIncomingEdges`，统一生产与调试恢复。
2. **通用 Carryover 归属不变量与并行合流（`WorkflowQueue`）**：
   - **Carryover 唯一归属不变量**：每层 `WorkflowQueue` 恢复时，仅对**未被本轮派发的暂停节点**（`nodeId ∉ dispatchedNodeIds`）保留 carryover（含其 `pausedNodes[nodeId]` 与关联中断项）；所有**被本轮派发的节点/容器**（`nodeId ∈ dispatchedNodeIds`）全权负责重新上报其子树内所有尚未解决的中断，仅当其返回 0 个中断时由队列或容器调用 `clearScope(ownScope)`。该不变量从根本上杜绝父子重复上报或误清子树作用域。
   - **同轮即时历史裁剪**：在**每一层** `WorkflowQueue`（含内联 `LoopRun` / 子应用）中，一旦本轮被恢复的 `submit` 模式节点完成且未再暂停，**在入队 `nextStepActiveNodes` 之前**立即执行 `this.data.histories = removeUnfinishedInteractiveHistories(this.data.histories)`，确保同轮下游 LLM 节点（如 `UserSelect → AIChatNode`）不会看到未完成的交互轮次。
   - **`skipNodeQueue` 冻结守卫**：`WorkflowQueue` 仅当 `suspendedEntries.length === 0 && carryoverEntries.length === 0` 时才执行 `processSkipNodes()`（`queue.ts:549`），保证跨多轮并行恢复期间待跳过分支完整留存直至所有分支合流。
   - **并行分支 3 轮流转示例（Branch A `userSelect` + Branch B `formInput` → Join `J`）**：
     - Turn 1：`scopes['root'].dag.pausedNodes` 记录 `branchA` 与 `branchB`；`pendingInterrupts = [intA, intB]`；SSE 与 `ChatItem.value` 仅发出队首 `intA` 对应扁平 `ClientInteractiveCard`；
     - Turn 2（回答 `intA`）：根队列仅派发 `branchA`，保留 `branchB` 于 `carryoverEntries`（`root/branchB/*` 留在 `checkpointDraft.scopes`）；`branchA` 完成并激活 `branchA->J` 后清理 `root/branchA/*`，根队列合并 `branchA` 新输出与 `branchA->J: 'active'`，保留 `pausedNodes = { branchB }` 与 `pendingInterrupts = [intB]`，向同一 `ChatItem` 经 `attachClientInteractiveCard` 追加 `intB` 卡片并更新会话唯一断点；
     - Turn 3（回答 `intB`）：根队列恢复并派发 `branchB`，`branchB` 激活 `branchB->J`，`J` 正常触发执行完毕，物理删除断点。
3. **`paymentPause` 全边界处理**：
   - **同层多节点欠费**：`checkTeamBlance()`（`queue.ts:1321-1337, 1504-1511`）将所有欠费节点记为 `pausedNodes[id].entryMode = 'pre_execute'`、`priority: 0`；同层所有 `priority: 0` 项合并为 1 条 `PendingInterruptEntry`（`prompt.type = 'paymentPause'`、`scopePath = currentScope`），恢复时队列一次性派发本层全部 `entryMode === 'pre_execute'` 的节点；
   - **与业务交互并发**：`priority: 0` 恒排在 `priority: 1` 前，先恢复欠费，业务交互留在 `carryoverEntries` 随后呈递；
   - **嵌套容器内欠费**：内层在 `scopes[innerScope].dag.pausedNodes[failingNodeId]` 记 `entryMode: 'pre_execute'` 并上报轻量 `paymentPause`；外层容器写各自 `nodeState` 后透传；恢复时外层按 `mid_node` 重入至 `innerScope`，内层对 `failingNodeId` 传 `forkScope(failingNodeId, { bypass: true })` 以全新节点进入；同时 `runChildAppWorkflow`（`child/runApp.ts:103-105`）与 `runPluginWorkflow`（`sub/app/index.ts:323-324`）**仅在 `answeringInterrupt?.prompt.type !== 'paymentPause'` 时才把 `workflowProps.query` 透传给子流程**，防止 `"continue"` 覆盖子应用/插件的真实入参。

### 4.4 各容器本地 `nodeState` 契约与改造明细

每个容器仅在**自身文件内**定义极小局部 Zod Schema（零侵入 `packages/global` / `packages/dal`）：

| 容器文件 | 本地 `nodeState` 字段 | 核心改造 |
| --- | --- | --- |
| `dispatch/interactive/{userSelect.ts,formInput.ts}` | 无（叶子） | 改调 `checkpointContext.consumeLeafInterrupt(...)`，删除 `histories.slice(0, -2)`；删除 `dispatch/index.ts:488-497` `isEntry` 白名单 |
| `dispatch/loopRun/runLoopRun.ts` | `{ iteration, loopHistory, pendingIterationSummary?, loopMemories? }` | 入口 `readNodeState` 恢复；`isResumeIteration` 走 `forkScope('body')`，该迭代正常结束后调 `clearScope(bodyScope)`，**后续迭代一律传 `forkScope('body', { bypass: true })`** 防止二次命中断点；整体完成调 `clearScope()`（保持现有输入数组解析语义） |
| `dispatch/abandoned/runLoop.ts` | `{ currentIndex, loopResult, loopMemories? }` | 每路旧循环使用独立运行图。恢复轮由 `body` 的 `DagCursor` 恢复入口和节点输出，后续轮使用 `bypass: true`。有记忆增量时才写入 `loopMemories`，旧断点缺少该字段时沿用父级记忆，无需迁移。 |
| `dispatch/child/runApp.ts` | `{ childVariables, childMemories? }` | 入口 `readNodeState` 恢复子变量与子记忆，子工作流走 `forkScope('child')`；`paymentPause` 时不覆盖子 `query`；彻底删除 `WORKFLOW_VARIABLE_CHECKPOINT_PREFIX` 读写（保持现有版本加载语义） |
| `dispatch/plugin/run.ts` + `dispatch/ai/agent/sub/app/index.ts` | `{ childVariables, childMemories? }` | 抽取共享 `runPluginWorkflow()`（对齐 `runChildAppWorkflow`），画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 统一走 `forkScope('child')`；`paymentPause` 时不覆盖子 `query`；`dispatchPlugin`（`sub/app/index.ts:376-395`）先判断 `if (result.suspend)` 直接返回，根除暂停误报错误及计费清零 |
| `dispatch/ai/agent/index.ts` + `fastAgent/loop/base.ts` | `{ transcript, activePlan?, pauseReason, queuedPausedTools?: Array<{ toolCallId, interrupts }>, unstartedToolCalls? }` | 替代 `ChatItem.memories[agentKey]`；`fastAgent` 并行批处理（`batchToolSize: 5`）收集全部暂停工具连同其 `PendingInterruptEntry[]` 按优先级存入 `queuedPausedTools`，各工具运行于 `forkScope(toolCallId)` 并填充 `parentToolCallId`；恢复完 `call_1` 后直接弹出 `queuedPausedTools` 下一项的 `interrupts`（零重跑），全部完成后 `clearScope()` 并继续 LLM；无下游出边的根简单 Agent 走 `dag: undefined` 轻量化 |
| `dispatch/ai/toolcall/{index.ts,hooks/useToolMessages.ts}` + `workflowToolRunner.ts` | `{ transcript, toolCallId, toolNodeId, childMemories? }` | 补齐 `ToolCall` 独立 `transcript`（解决 `isResponseAnswerText=false` 与子应用内丢失上下文）；工具运行于 `forkScope(toolCallId)` 并填充 `parentToolCallId`；`workflowToolRunner.ts` 仅首次 `runTool` 注入 `startParams`，恢复不覆盖 |
| `dispatch/parallelRun/service.ts` | 无 | 区分 `paymentPause`（返回明确欠费错误 `TeamErrEnum.aiPointsNotEnough`）与业务交互节点（`parallel_task_interactive_not_supported`） |

### 4.5 `attachClientInteractiveCard`、`eventCollector.ts`、`dispatch/utils/index.ts` 与 `chats2GPTMessages`

1. **`attachClientInteractiveCard(values, card)`**（替代 `appendWorkflowInteractiveValue`，位于 `packages/global/core/workflow/runtime/utils.ts`）：
   - 对直接调用（`!card.parentToolCallId`）的 `agentAsk` / `workflowBuilderPreview`，按 `params.toolCallId` 查找 `values` 中既有分组，用浅拷贝原位替换 `values[idx] = { ...values[idx], interactive: card }`，**完整保留 `group.modelResponseId` 与同轮 `reasoning_content` / 并行 `tool_calls` 的分组归属**（保证 `adapt.ts:756-799` 正常配对）；其余交互直接 `values.push({ interactive: card })`。
   - 同步更新 `packages/service/core/workflow/dispatch/ai/agentLoopCore/adapter/assistantResponses/eventCollector.ts:254`，将 `group.interactive` 改为直接写入扁平 `ClientInteractiveCard`（不再拼接 `entryNodeIds: [], memoryEdges: [], nodeOutputs: []`）。
2. **`getInteractiveChainStartIndex`（`packages/service/core/workflow/dispatch/utils/index.ts:269-284`）**：
   - 重写为直接检查 `ClientInteractiveCard`（识别尾部未闭环的 `status === 'pending'` 或连续 `query` Ask 链），不再依赖已删除的 `getLastInteractiveValue`，保障 `removeUnfinishedInteractiveHistories` 与 `getAgentLoopHistories` 正常工作。
3. **`chats2GPTMessages`（`packages/global/core/chat/adapt.ts`）**：
   - 删除 `getParentInteractiveToolContext`、`ToolCallChildrenInteractiveSchema` 与 `extractDeepestInteractive`；直接消费 `PersistedInteractiveCard`（`card.type`、`card.params`、`card.parentToolCallId`、`card.status`）；
   - **`'expired'` Ask 保护**：当直调（`!card.parentToolCallId`）的 `agentAsk` / `workflowBuilderPreview` 卡片状态为 `'expired'` 时，在模型消息流中生成一条闭合的合成 `role: 'tool'` 响应（`'Prompt expired before user replied.'`），**且置 `isAskReply = false` / `isPreviewReply = false`**，绝不吞掉下一轮用户的正常 `Human` 消息。

### 4.6 无状态画布调试适配（`projects/app/src/pages/api/core/workflow/debug.ts`）

- 保持 `persistToDb: false`，新增 `DebugCheckpointAdapter`：通过 `WorkflowDebugBodySchema` / `WorkflowDebugResponseSchema` 透传可选 `debugCheckpoint?: DebugCheckpoint` 与 `interruptId?: string`。
- **`mode: 'debug'` 根层 vs 嵌套层优先级**：
  - 根层单步调度仍以画布请求体传入的 `nodes`（已带运行输出）、`edges`、`skipNodeQueue` 与 `entryNodeIds`（含同级下一步候选节点）为准；
  - `debugCheckpoint` 仅承载**嵌套子容器作用域**（`scopes` 内非 `root` 路径）、`pendingInterrupts` 以及本步续跑的 `debugResumeNodeIds`（取代原 `dispatch/index.ts:514` 的 `data.lastInteractive?.entryNodeIds`）；
  - 同步改造 `projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx`（消费扁平 `ClientInteractiveCard`，提交时传 `interruptId` + `debugCheckpoint`，彻底删除 `isValidInteractive` 与 `mockHistory` 构造）。

---

## 5. 前端与 `pro/` 联动及部署兼容策略

### 5.1 前端与 `pro/` 改造清单

| 位置 | 现状依赖 | 改造后 |
| --- | --- | --- |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactive.ts` | `getLastInteractiveValue`、`extractDeepestInteractive`、`entryNodeIds?.includes`、`i !== item.value.length - 1` 位置假设 | 直接消费扁平 `ClientInteractiveCard`（`card.type`/`card.params`）；表单回填匹配最近一张包含重叠字段的 `submitted` `userInput` 卡片；按 `card.interruptId` 原位更新；`'expired'` 渲染只读态并解锁输入框 |
| `projects/app/src/components/core/chat/components/AIResponseBox/RenderUserFormInteractive.tsx` | `interactive.entryNodeIds?.includes(item.nodeId)` | 传入 `isDisabled={interactive.status !== 'pending' \|\| !isLastChild}`；仅在 `status === 'submitted'` 且 `item.value` 为空时按字段键从最近 `formInputResult` 回填 |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/resume.ts` | `extractDeepestInteractive`、`interactiveId`、旧 `usageId`/`entryNodeIds` 回退 | 统一按 `cardA.interruptId === cardB.interruptId` 去重（`agentAsk`/`preview` 按 `params.toolCallId` 兜底），删除旧 `usageId`/`entryNodeIds` 回退 |
| `projects/app/src/components/core/chat/components/AIResponseBox/{index.tsx,RenderUserSelectInteractive.tsx,RenderUserFormInteractive.tsx,RenderPaymentPauseInteractive.tsx,WorkflowBuilder/RenderWorkflowBuilderPreview.tsx,WorkflowBuilder/WorkflowBuilderPreviewComposer.tsx}` | `extractDeepestInteractive`、`continueInteractive({ text })` 不带 ID | 直接消费扁平 `ClientInteractiveCard`；提交时透传 `{ text, interruptId: card.interruptId }` |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/{index.tsx,utils/agentAsk.ts,Input/ChatInput.tsx,type.ts}`、`ChatContainer/type.ts`、`WorkflowBuilder/uiState.ts` | `extractDeepestInteractive`、`WorkflowInteractiveResponseType`、`value.length - 1` 拼接 key | 全面切至 `ClientInteractiveCard`（`card.type`、`card.interruptId`） |
| `projects/app/src/pageComponents/app/detail/WorkflowComponents/{debug/workflowDebugSession.tsx,Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx}`、`web/core/workflow/editor/debug/workflowDebugOverlay.ts` | `mockHistory` 构造与旧 `WorkflowInteractiveResponseType` | 消费扁平 `ClientInteractiveCard` 并透传 `debugCheckpoint` + `interruptId` |
| `pro/admin/src/pages/api/core/chat/chatHome.ts` | 复制一套 `getLastInteractiveValue` + `updateInteractiveChat` | 统一走 `preChatRound` + `ChatCheckpointService` |
| `pro/admin/src/service/core/ai/workflowBuilder/{handler.ts,runner.ts,task/entity.ts}` | `handler.ts` 读 `interactive?.usageId` 与 `splice`；`runner.ts` 用 `appendWorkflowInteractiveValue`；`task/entity.ts` 直查 `MongoChatItem.find` | 统一用 `checkpoint.usageId`、`attachClientInteractiveCard`、`ClientInteractiveCard`；删除 `splice`；`task/entity.ts` 接入 `toClientInteractiveCard()` |
| `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` 与 `pro/admin/src/service/core/ai/auxiliaryGeneration/chatAgentHelper/{processor.ts,service.ts,utils.ts}` | 直查 `MongoChatItem.find` 并伪造空运行态 | 历史读取接入 `toClientInteractiveCard()`；生成扁平 `ClientInteractiveCard` + 轻量 `query` 断点 |

### 5.2 部署与存量历史兼容边界

- **存量已完成历史记录**：无需强制全表数据迁移（`20261210_migrate_chat_interactive_checkpoints` 已切换为 `manual: true` 按需手动瘦身，不重建旧活跃断点）。`toClientInteractiveCard()` 实时将历史 `userSelect` / `userInput` / `paymentPause`（含 `description: null` 兜底） / `agentAsk` / `workflowBuilderPreview` / 4 种旧嵌套交互投影为扁平卡片（剔除所有运行态字段，内部 `chats2GPTMessages` 按需保留 `parentToolCallId`）；客户端出站投影（`stripInternalInteractiveFields` / `toClientInteractiveCard(..., { keepInternalFields: false })`）对非 `pending` 的 `userInput` 卡片统一派生已弃用只读兼容字段 `params.submitted: true`（数据库不双写），保证老客户端表单只读锁定、历史展示、引用、外链和后续追问正常。
- **部署窗口在途未提交旧交互**：不保留运行期双读迁移逻辑，也不通过迁移任务重建旧活跃断点；存量未提交交互经 `toClientInteractiveCard()` 投影为 `status: 'expired'`（只读解锁输入框），用户刷新重发即可。
- **跨仓同步**：主仓 PR 与 `pro/` 子模块 PR 同步合并并更新主仓 `pro` 指针；OpenAI/v1/v2 非流式响应与 SSE `event: interactive` 均保留顶层 `type`/`params`。

---

## 6. 单 PR 完整可执行待办清单（1 主仓 PR + 1 `pro/` 配套 PR）

### 6.1 共享契约、安全入出站与旧契约清理
- [x] `packages/global/core/workflow/checkpoint/{type.ts,utils.ts}`：新建容器无关的通用 Zod Schema（`SparseEdgeStateMapSchema`、`PausedNodeCursorSchema`、`DagCursorSchema`、`ScopeCheckpointSchema`、`PendingInterruptEntrySchema`、`DebugCheckpointSchema`）与编码工具（`encodeEdgeStateKey`、`encodeScopeSegment`），零容器类型依赖、零物理表名、零 re-export。
- [x] `packages/global/core/workflow/template/system/interactive/{type.ts,constants.ts}`：定义极简扁平 `ClientInteractiveCardSchema`（顶层保留 `type`/`params` + `{ interruptId, status: 'pending' | 'submitted' | 'expired' }`，其中 `ClientUserInputInteractiveSchema` 保留已弃用只读可选 `params.submitted` 供出站兼容）、内部 `PersistedInteractiveCardSchema`（附加 `parentToolCallId?: string`）、拆分画布 `FormInputConfigItemSchema` 与运行期 `UserInputFormItemSchema`、持久化移除 `params.submitted` 与 `params.continue`；**直接删除** `InteractiveBasicTypeSchema`、`ChildrenInteractiveSchema`、`ToolCallChildrenInteractiveSchema`、`LoopInteractiveSchema`、`LoopRunInteractiveSchema`、`WorkflowInteractiveResponseTypeSchema` 及 `isChildInteractive`。
- [x] `packages/global/core/workflow/runtime/utils.ts`：新增 `attachClientInteractiveCard`（保留 `modelResponseId` 分组）；**直接删除** `extractDeepestInteractive`、`getLastInteractiveValue`、`appendWorkflowInteractiveValue`、`rewriteNodeOutputByHistories` 及 `storeEdges2RuntimeEdges` / `getWorkflowEntryNodeIds` 中的 `lastInteractive` 分支。
- [x] `packages/global/core/workflow/builder/utils.ts` & `packages/global/core/workflow/type/node.ts`：`getWorkflowBuilderPreview` 改直接读取扁平 `ClientInteractiveCard`（删除 `extractDeepestInteractive`）；`debugResult.interactiveResponse` 类型切换为 `ClientInteractiveCard`。
- [x] `packages/global/core/chat/{type.ts,adapt.ts,utils.ts}`：`AIChatItemValueSchema.interactive` 切换为 `PersistedInteractiveCardSchema`，公开客户端契约抽取共享 `ClientAIChatItemValueSchema` / `ClientAIChatItemSchema` / `ClientChatItemMiniSchema`（用于 `GetRecordsV2ResponseSchema` 与 `WorkflowDebugBodySchema.history`）；`GPTMessages2Chats` 无条件剥离入站 `messages[].interactive`；`chats2GPTMessages` 改读 `card.type`/`card.params`/`card.parentToolCallId`/`card.status`（`'expired'` 生成闭合合成工具响应不吞下轮 `Human`），删除 `getParentInteractiveToolContext` 与 `extractDeepestInteractive`。
- [x] `packages/global/core/workflow/runtime/sse.ts`：`workflowSseEvent.interactive` 载荷收口为扁平 `ClientInteractiveCard`。
- [x] `packages/global/core/ai/llm/type.ts` & `packages/service/core/chat/completionMessage.ts`：`ChatCompletionAssistantMessageParamSchema.interactive` 标注 `deprecated: true`；`normalizeCompletionMessages` 剥离入站 `messages[].interactive`。
- [x] `packages/global/openapi/core/chat/completion/{api.ts,examples.ts}`、`packages/global/openapi/core/workflow/builder/api.ts`、`packages/global/openapi/core/ai/skill/api.ts`、`packages/global/core/ai/auxiliaryGeneration/type.ts` & `packages/global/openapi/core/workflow/api.ts`：新增可选 `interruptId` 与 `debugCheckpoint`，更新 OpenAPI 示例。

### 6.2 Phase 1A DAL 仓储（`chat_checkpoints`）、Lease 对齐与控制面服务
- [x] `packages/dal/db/repos/chatCheckpoint/{repo.type.ts,repo.ts,mongo/schema.ts,mongo/repo.ts}`：实现 Phase 1A `ChatCheckpointRepoToken`（`mongo`-only，物理表名 `chat_checkpoints`）与 `defineMongoCollection`（单一唯一索引 `fg_chat_ckpt_chat_u`：`{ sourceType: 1, sourceId: 1, chatId: 1 }`；断点仅活跃期存在，无 `status` / `answeredByDataId` / `expiresAt`）。
- [x] `packages/dal/package.json` & `packages/dal/db/repos/registry.ts`：导出 `./db/repos/chatCheckpoint/repo` / `./db/repos/chatCheckpoint/repo.type` 并注册至 `coreMongoCollections`。
- [x] `packages/service/core/workflow/checkpoint/{type.ts,service.ts,context.ts}`：`type.ts` 仅定义纯运行期接口（`WorkflowCheckpointContext`、`WorkflowSuspendResult`，零 re-export）；实现 `ChatCheckpointService`（构造函数注入 `ChatCheckpointRepository`；完成/停止/回滚即物理删除；显式传入已过期/不匹配 `interruptId` 抛出明确 `UserError`）。
- [x] `packages/dal/redis/lease/chat/chatGenerationLease.ts`、`packages/service/core/chat/generationLease.ts` & `packages/service/core/chat/utils/prepare.ts`：新增原子 Lua CAS `updateToken`（`KEEPTTL`）与闭包同步 `updateRecovery` 句柄；`preChatRound` 先抢占 Redis 租约，持锁后再读 `ChatCheckpointService` 活跃断点并校验 `MongoChatItem`（`deleteTime: null`）存在后更新 `reusePreviousAi`。
- [x] `packages/service/core/chat/{interactiveCard.ts,controller.ts,saveChat.ts,delete.ts,utils.ts}`、`packages/service/common/langfuse/utils.ts` & `projects/app/src/service/core/chat/utils.ts`：
  - 新增 `interactiveCard.ts` 导出 `toClientInteractiveCard()`、`normalizeChatItemsInteractive()` 与 `stripInternalInteractiveFields()`，接入 `controller.ts` 与 `getRecords_v2`/`getPaginationRecords`/`resume`（零读侧查库对账）；
  - `saveChat.ts` 在写侧直接闭环卡片状态（`submitted` / `stopped -> expired` / `paymentPause` 移除），混合 `query` → `submit` 同步刷新 `aiChatItemDataId`；
  - `delete.ts` `softDeleteChatItems` 直接 `deleteByChat` 清空会话断点并将末尾可见未闭环 AI 卡片收口为 `expired`，整源/批量删除级联硬删；
  - `packages/service/core/chat/utils.ts`（`addPreviewUrlToChatItems`）、`packages/service/common/langfuse/utils.ts` 与 `projects/app/src/service/core/chat/utils.ts`（`formatCompletionResponseContent`）全部切至扁平 `ClientInteractiveCard`。

### 6.3 执行引擎深度重构与死代码清理
- [x] `packages/service/core/workflow/dispatch/context/index.ts`、`packages/service/core/workflow/dispatch/type.ts` & `packages/service/core/workflow/types/runtime.ts`：在 `WorkflowContextData` 挂载 `checkpointContext?: WorkflowCheckpointContext` 并更新运行期类型定义。
- [x] `packages/service/core/workflow/dispatch/utils/index.ts`：重写 `getInteractiveChainStartIndex` 消费 `ClientInteractiveCard`（移除 `getLastInteractiveValue` 依赖）。
- [x] `packages/service/core/workflow/dispatch/{queue.ts,index.ts}`：实现 `checkpointDraft.scopes` 继承初始化、`resumeReadableScopes` 一次性弹出、增量 `mergeNodeOutputs`、`encodeURIComponent` 稀疏边键、`pausedNodes`、通用 carryover 归属不变量（`nodeId ∉ dispatchedNodeIds`）、同轮 `submit` 恢复即时裁剪 `this.data.histories`、`skipNodeQueue` 冻结守卫、`paymentPause` priority 0 合并、SSE 仅发队首扁平 `ClientInteractiveCard`、删除 `isEntry` 白名单。
- [x] `packages/service/core/workflow/dispatch/interactive/{userSelect.ts,formInput.ts}`：切换一次性 `consumeLeafInterrupt(...)`，删除 `histories.slice(0, -2)`。
- [x] `packages/service/core/workflow/dispatch/loopRun/runLoopRun.ts` & `packages/service/core/workflow/dispatch/abandoned/runLoop.ts`：本地 Zod Schema + `readNodeState`/`writeNodeState` + 恢复迭代 `forkScope('body')` + 迭代后 `clearScope(bodyScope)` + 后续迭代 `bypass: true`。
- [x] `packages/service/core/workflow/dispatch/child/runApp.ts`：本地 Zod Schema + `readNodeState`/`writeNodeState` + `forkScope('child')` + `paymentPause` 不覆盖子 `query` + `clearScope()`。
- [x] `packages/service/core/workflow/dispatch/plugin/run.ts` & `packages/service/core/workflow/dispatch/ai/agent/sub/app/index.ts`：抽取共享 `runPluginWorkflow()`，画布与 Agent 工具统一走 `forkScope('child')` 与 `paymentPause` 入参保护；修复 `dispatchPlugin` 暂停误报错误及计费清零。
- [x] `packages/service/core/workflow/dispatch/ai/agent/{index.ts,type.ts,adapter/runtime.ts,toolProvider/type.ts,toolProvider/createWorkflowAgentToolProvider.ts}`、`packages/service/core/ai/llm/agentLoop/{domain/interactive.ts,provider/fastAgent/loop/base.ts}` & `packages/service/core/workflow/dispatch/ai/agentLoopCore/{interface/index.ts,application/output/result.ts,adapter/assistantResponses/eventCollector.ts}`：本地 Zod Schema + `queuedPausedTools: Array<{ toolCallId, interrupts }>` + `forkScope(toolCallId)` + `parentToolCallId`；`eventCollector.ts` 直接写扁平卡片；根无出边简单 Agent 跳过 `dag` 序列化。
- [x] `packages/service/core/workflow/dispatch/ai/toolcall/{index.ts,type.ts,toolCall.ts,hooks/useToolMessages.ts,toolProvider/type.ts,toolProvider/createToolCallToolProvider.ts}` & `packages/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/workflowToolRunner.ts`：本地 Zod Schema（含 `transcript`）+ `forkScope(toolCallId)` + `parentToolCallId`，隔离 `paymentPause` 的 `pre_execute` 路径，恢复不覆盖 `startParams`。
- [x] `packages/service/core/workflow/dispatch/parallelRun/service.ts`：区分 `paymentPause`（`TeamErrEnum.aiPointsNotEnough`）与业务交互节点。
- [x] **直接清理记忆通道与死代码**：删除 `packages/service/core/workflow/memory/utils.ts` & `packages/service/core/workflow/dispatch/context/memory.ts` 中的 `WORKFLOW_VARIABLE_CHECKPOINT_PREFIX`、`readVariableCheckpoint`、`createVariableCheckpoint` 与暂停用 `agentLoopMemory`；删除 `packages/service/core/workflow/dispatch/ai/agentLoopCore/adapter/interactive/{ask.ts,child.ts}` 及无操作 `ask`/`ask_resume` 事件；同步更新 `.agents/design/core/workflow/interactive.md`。

### 6.4 入口接入、前端迁移与 `pro/` 配套 PR
- [x] `projects/app/src/pages/api/v1/chat/completions.ts`、`v2/chat/completions.ts`、`core/chat/chatTest.ts`、`packages/service/core/ai/skill/debugChat/handler.ts`：接入持锁后断点解析与 `WorkflowCheckpointContext`，删除重复的 `getLastInteractiveValue` 样板代码；历史读取接口 `getRecords_v2.ts` / `getPaginationRecords.ts` / `resume.ts` 接入 `stripInternalInteractiveFields()`。
- [x] `projects/app/src/pages/api/core/workflow/debug.ts`、`projects/app/src/pageComponents/app/detail/WorkflowComponents/{debug/workflowDebugSession.tsx,Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx}` & `projects/app/src/web/core/workflow/editor/debug/workflowDebugOverlay.ts`：接入 `DebugCheckpointAdapter`、根层画布优先 + 嵌套层 `debugCheckpoint` 往返与 `NodeDebugResponse.tsx` 扁平卡片提交。
- [x] `projects/app/src/components/core/chat/ChatContainer/{type.ts,ChatBox/{index.tsx,type.ts,Input/ChatInput.tsx,hooks/useChatGenerate.ts,hooks/useChatRecordActions.ts,utils/interactive.ts,utils/interactiveCard.ts,utils/resume.ts,utils/agentAsk.ts}}`、`projects/app/src/components/core/chat/components/AIResponseBox/{index.tsx,RenderUserFormInteractive.tsx,RenderUserSelectInteractive.tsx,RenderPaymentPauseInteractive.tsx,WorkflowBuilder/RenderWorkflowBuilderPreview.tsx,WorkflowBuilder/WorkflowBuilderPreviewComposer.tsx}`、`projects/app/src/components/core/chat/components/Interactive/InteractiveComponents.tsx`、`projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/NodeFormInput/{InputFormEditModal.tsx,index.tsx}` & `projects/app/src/pageComponents/app/detail/WorkflowComponents/WorkflowBuilder/uiState.ts`：全面切换极简扁平 `ClientInteractiveCard`（`interruptId` + `status`），拆分画布 `FormInputConfigItemType` 与运行期 `UserInputFormItemType`，直接删除旧 `usageId`/`entryNodeIds` 前端回退与未使用的 `delOneMessage` 死代码。
- [x] **`pro/` 配套修改**：
  - `pro/admin/src/pages/api/core/chat/chatHome.ts`：接入统一 `preChatRound` + `ChatCheckpointService`；
  - `pro/admin/src/service/core/ai/workflowBuilder/{handler.ts,runner.ts,task/entity.ts}`：改用 `checkpoint.usageId`、`attachClientInteractiveCard` 与扁平 `ClientInteractiveCard`，删除 `handler.ts` 版本卡片 `splice`，`task/entity.ts` 接入 `toClientInteractiveCard()`；
  - `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` 与 `pro/admin/src/service/core/ai/auxiliaryGeneration/chatAgentHelper/{processor.ts,service.ts,utils.ts}`：历史读取接入 `toClientInteractiveCard()`，切换扁平 `ClientInteractiveCard` + 轻量 `query` 断点；
  - `pro/admin/src/service/support/wallet/sub/cron.ts`：过期会话清理同步调用 `chatCheckpointService.deleteByChats`。

---

## 7. 测试与验收矩阵

| 测试层级 | 测试文件位置 | 必测场景与断言 |
| --- | --- | --- |
| **DAL Phase 1A 契约测试** | `packages/dal/test/db/repos/chatCheckpoint/repo.contract.test.ts` + `schema-drift-guard.test.ts` | MongoMemoryReplSet + Phase 1A fail-closed/Hybrid + `explain` 验证：`findByChat`、`upsertByChat`、`fg_chat_ckpt_chat_u` 单活覆盖与唯一约束（含长 1024B `chatId` 与 256B `dataId`）及索引命中、`deleteByChat`、`deleteByChats`、`deleteBySource`、事务回滚与索引 ≤ 63B 门禁 |
| **安全边界、线兼容与历史净化** | `projects/app/test/api/chat/completionsInteractive.test.ts`、`packages/service/test/core/chat/controller.test.ts`、`packages/global/test/core/chat/adapt.test.ts` | ① 入站伪造 `messages[].interactive` 在 `v1`/`v2`/外链/`chatTest`/`pro/chatHome`/`NO_RECORD_HISTORIES` 全被拦截；② 出站 `getRecords_v2`/`getPaginationRecords`/`resume`/SSE（含匿名外链）保持顶层 `type`/`params` 线兼容且剥离 `parentToolCallId` 等内部字段；③ `toClientInteractiveCard()` 正确处理多级 `toolChildrenInteractive`（含畸形丢弃）、缺失 `valueType` 老表单、分页 `hasMoreNext`、非尾项旧表单，并投影 `'submitted'` / `'expired'`；④ `chats2GPTMessages` 对 `'expired'` Ask 生成闭合合成工具响应不吞下轮 `Human` |
| **生命周期、写侧闭环与软删** | `packages/service/test/core/workflow/checkpoint/index.test.ts`、`packages/service/test/core/chat/{saveChat.test.ts,delete.test.ts}` | ① `submit` / `query` 完成立即物理删除断点、`ChatItem` 仅留扁平卡片（10 轮循环表单单文档稳定 KB 级）；② `paymentPause` 恢复干净移除卡片（单/多元素均无崩溃）；③ 抛错保留活跃断点且重试成功；④ Stop 立即删除断点并将挂起卡片置 `'expired'`；⑤ 显式传不存在/不匹配 `interruptId` 返回明确 `UserError`；⑥ `softDeleteChatItems` 直接 `deleteByChat` 并将末尾未闭环卡片收口为 `'expired'`；⑦ 混合 `query` → `submit` 正确刷新 `aiChatItemDataId` |
| **引擎嵌套、并行与边界单测** | `packages/service/test/core/workflow/dispatch/checkpoint.test.ts` | ① 3 层嵌套 `Root → LoopRun → AppModule → UserSelect`、`LoopRun` 嵌套 `LoopRun`、`LoopRun` 同迭代内两次暂停（保留 Pause 1 输出）、循环图回连重入同一 `nodeId`（一次性消费不死循环）与 `Root → Agent → Tool(SubApp) → FormInput` 暂停/恢复（`nodeOutputs` 1× 增量、`clearScope` 不误删兄弟分支）；② `WorkflowQueue` 双分支并行命中 `userSelect` + `formInput` 后汇合节点 `J`（含 `skipNodeQueue` 冻结与 carryover 不变量）顺序完成零死锁；③ 同轮 `submit` 恢复后下游 `AIChatNode` 不见未完成历史；④ `fastAgent` `batchToolSize: 5` 并行两工具暂停经 `queuedPausedTools` + 独立 `toolCallId` 作用域依次恢复；⑤ `paymentPause` 同层双节点合并、与 `userSelect` 并存优先、嵌套在子应用/插件/Agent 内走 `pre_execute` 且不以 `"continue"` 覆盖子入参；⑥ 画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 暂停恢复及计费正常；⑦ `parallelRun` 遇 `paymentPause` 返回明确欠费错误；⑧ `debug.ts` 根层画布优先 + 嵌套层 `debugCheckpoint` 往返 |
| **`pro/` 与前端回归** | `pro/admin/test/core/ai/workflowBuilder/handler.test.ts`、`pro/admin/test/api/core/chat/chatHome.test.ts`、`pro/admin/test/api/core/chat/chatAgentHelper/completions.test.ts`、`projects/app/test/components/core/chat/ChatContainer/ChatBox/interactive.test.ts` | ① `WorkflowBuilder` 预览确认与版本卡片无 `splice` 正常、历史 `task/entity.ts` 净化回放正常；② `chatAgentHelper` 历史老会话净化正常；③ OpenAI 多轮 `messages` 带 `chatId` 续跑不被历史 `assistant` 文本遮蔽；④ 前端表单回填（含 `fileSelect`）、`modelResponseId` 分组保留、流恢复去重、`'expired'` 只读解锁与 `interruptId` 提交全链路验证 |
| **静态与类型门禁** | 根与受影响 workspace | `pnpm lint:diff`（含 `fastgpt/dal-contract-purity` 与 `privateBoundary.mjs`）、`packages/dal`/`projects/app`/`pro/admin` `typecheck` 全绿 |
