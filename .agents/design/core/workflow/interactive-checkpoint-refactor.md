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

1. **存储与安全硬隔离 + 零线协议破坏**：将 `ChatItem.value[].interactive` 收敛为**扁平、保留顶层 `type`/`params`** 的纯展示 `ClientInteractiveCard`（与已发布 `sdk/client` 及外部 SSE 消费者 100% 兼容，零引擎运行态字段）；执行断点统一落入服务端独占的 `workflow_checkpoints` 集合（Phase 1A 仅提供 MongoDB DAL 实现，与未迁出的 `chats`/`chatitems` 保持同事务方言一致，待会话表迁出时再同步补 Phase 1B OceanBase 实现）。
2. **极简两态生命周期与精准 TTL**：复用既有 Redis `generationLease`（`packages/service/core/chat/generationLease.ts`）提供会话级并发互斥，在获取租约后再读取权威断点；执行期间对断点只读不写，仅维护 `'active' | 'consumed'` 两种状态；默认活性 TTL **7 天**，`submit` 模式完成后立即删除，`query` 模式完成后保留 **24 小时** `consumed` 态以支持删回复重开。
3. **容器无关的扁平作用域表 `scopes[scopePath]`**：借鉴 LangGraph `checkpoint_ns` 思路，用通用的 `scopes: Record<string, ScopeCheckpoint>`（含通用 `DagCursor` 与容器自定 `nodeState`）彻底取代 4 种递归 `z.any()` 包装与集中式容器枚举。`packages/global` 与 `packages/dal` **零容器类型耦合**；每个容器在自身模块内维护极小本地 Zod Schema，直接读写 `checkpointContext.readNodeState(LocalSchema)` / `writeNodeState(state)`，暂停时直接写入共享 `checkpointDraft.scopes[scopePath]`，**零逐层套壳冒泡**。
4. **并行多中断排队与零前端大改**：支持 `WorkflowQueue`（`pendingInterrupts[]`）与 `fastAgent`（`queuedPausedTools` + 独立子作用域）并发多中断排队，服务端按优先级逐张呈现单张 `ClientInteractiveCard`（保留 `paymentPause` 优先级 `0` + 同层多节点合并）。
5. **单 PR 一步到位（1 个主仓 PR + 1 个 `pro/` 配套 PR）**：直接删除全部旧递归包装、`extractDeepestInteractive`、`getLastInteractiveValue`、`WORKFLOW_VARIABLE_CHECKPOINT_PREFIX`、前端旧兜底与死代码；不保留运行期旧断点双读迁移适配，仅在读边界保留只读 `toClientInteractiveCard()` 投影以兼容存量历史记录展示与模型回放。

### 2.2 明确非目标（严格排除，禁止引入）

1. **不做应用/插件版本锁定**：子应用（`appModule`）与插件（`pluginModule`）在暂停与恢复期间沿用主干现有版本加载逻辑，不记录或强制固定历史版本 ID。
2. **不做循环入参数组冻结**：`LoopRun` 不额外快照冻结循环输入数组，沿用主干现有解析变量读取行为。
3. **不做数据库二级租约 / 中间状态机 / 乐观锁**：`workflow_checkpoints` 不引入数据库级租约字段、执行中中间态、乐观锁版本号、数据库心跳定时器或失败回滚函数；会话级并发互斥完全复用既有 Redis `generationLease`，执行期间不修改断点文档，抛错自然保留 `'active'` 态供用户重试。
4. **不做在途旧格式断点跨发布双读迁移**：不引入运行期旧断点转换适配器；发布后存量未提交的老交互在历史读边界统一投影为 `status: 'expired'`（只读已过期卡片并解锁输入框），用户刷新后重新发起即可。

---

## 3. 存储与控制面设计

### 3.1 客户端安全展示卡片：扁平 `ClientInteractiveCard`

定义于 `packages/global/core/workflow/template/system/interactive/type.ts`（browser-safe，禁止 `.strict()`）。

**线协议兼容关键设计**：保持 `type` 和 `params` 位于**顶层**（不套一层 `prompt`），与已发布的 `sdk/client/src/helpers/interactive.ts:104-108,245-279`、`sdk/client/src/core/sse.ts:244-252`、OpenAPI `examples.ts` 及所有第三方 SSE 消费者 **100% 线兼容**，同时彻底剥离所有引擎运行态字段：

```ts
export const InteractiveCardStatusSchema = z.enum(['pending', 'submitted', 'cancelled', 'expired']);
export type InteractiveCardStatus = z.infer<typeof InteractiveCardStatusSchema>;

export const InteractiveContinuationModeSchema = z.enum(['submit', 'query']);
export type InteractiveContinuationMode = z.infer<typeof InteractiveContinuationModeSchema>;

/** 叶子交互纯展示联合体（服务端 PendingInterruptEntry.prompt 与非流式 completions 复用）。 */
export const InteractivePromptPayloadSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema,            // { type: 'userSelect', params: { description, userSelectOptions, userSelectedVal? } }
  UserInputInteractiveSchema,             // { type: 'userInput', params: { description, inputForm, submitted? } }
  PaymentPauseInteractiveSchema,          // { type: 'paymentPause', params: { description?, continue? } }
  AgentAskInteractiveSchema,              // { type: 'agentAsk', params: { toolCallId, arguments } }
  WorkflowBuilderPreviewInteractiveSchema // { type: 'workflowBuilderPreview', params: { toolCallId, arguments } }
]);
export type InteractivePromptPayload = z.infer<typeof InteractivePromptPayloadSchema>;

/** 扁平附加到顶层 type / params 旁的轻量控制与展示元信息（零引擎运行态字段）。 */
const ClientInteractiveCardMetaShape = {
  interruptId: z.string().min(1).meta({ description: '服务端签发的不透明交互 ID' }),
  continuationMode: InteractiveContinuationModeSchema.meta({
    description: '续跑模式：submit 原位合并 / query 新建轮次'
  }),
  status: InteractiveCardStatusSchema.meta({ description: '卡片展示状态' }),
  sourceNodeId: z.string().optional().meta({
    description: '仅用于前端表单结果回填展示，服务端绝不信任'
  }),
  parentToolCallId: z.string().optional().meta({
    description: '该交互来自父 Agent/ToolCall 派发的子工具时记录父工具调用 ID，供 chats2GPTMessages 区分直调 Ask 与子工具 Ask'
  }),
  pendingInterruptCount: z.number().int().positive().optional().meta({
    description: '并行多中断排队时剩余待处理中断总数（>1 时透出，前端按顺序逐张响应）'
  })
};

/** 写入 ChatItem.value[].interactive、SSE event=interactive 与历史 API 的唯一扁平客户端结构。 */
export const ClientInteractiveCardSchema = z.discriminatedUnion('type', [
  UserSelectInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  UserInputInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  PaymentPauseInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  AgentAskInteractiveSchema.extend(ClientInteractiveCardMetaShape),
  WorkflowBuilderPreviewInteractiveSchema.extend(ClientInteractiveCardMetaShape)
]);
export type ClientInteractiveCard = z.infer<typeof ClientInteractiveCardSchema>;
```

**对 `ChatItem` 持久化写路径的收口（`packages/service/core/chat/saveChat.ts`）**：
- `updateInteractiveChat` 不再按 `chatItem.value[chatItem.value.length - 1]` 定位，也不再通过 `MongoChatItem.findOne({ ..., obj: AI }).sort({ _id: -1 })` 盲查：
  - 目标 `MongoChatItem` 精确按 `{ ...buildChatSourceQuery(chatSource), chatId, dataId: checkpoint.aiChatItemDataId, obj: ChatRoleEnum.AI, deleteTime: null }` 定位；
  - 在 `chatItem.value` 内按 `item.interactive?.interruptId === answeredInterruptId` 精确定位目标卡片（彻底消除末尾 `displayOnly` 或版本卡片错位）；
  - `userSelect` / `userInput`：仅更新该卡片的 `status = 'submitted'` 与 `params.userSelectedVal` / `params.inputForm[].value`（保留既有密码加密与 `normalizeChatFileStoreValues`）；
  - `paymentPause`：直接执行 `chatItem.value = chatItem.value.filter((item) => item.interactive?.interruptId !== answeredInterruptId)` 移除卡片，彻底根除 `saveChat.ts:896-902` `pop()` fall-through 崩溃与错写；
  - 若本轮续跑产生新的暂停或队列中弹出下一张并行中断，在 `chatItem.value` 末尾经 `attachClientInteractiveCard` 追加新的 `ClientInteractiveCard`（`mergeExistingAssistantResponses` 保持 `interactive` 项独立边界，直接追加在最后）。

### 3.2 容器无关的通用断点 Schema（`packages/global/core/workflow/checkpoint/type.ts`）

仅定义与具体容器解耦的通用原子 Schema（只依赖 `zod` 与 `@fastgpt/global/*`，**不迁移 `LoopRunHistoryItemSchema` / `WorkflowRuntimeSummarySchema` 到 `global`**，零物理集合/表名，完全满足 `fastgpt/dal-contract-purity` 与 `syntax.md` 禁止 re-export 约束）：

```ts
/**
 * 稀疏边状态映射：key 经 encodeURIComponent 编码为
 * `${enc(source)}|${enc(sourceHandle)}|${enc(target)}|${enc(targetHandle)}`
 * 避免与 handleId 中的 `:` / `->` 冲突；缺省 'waiting' 不落库。
 */
export const SparseEdgeStateMapSchema = z.record(z.string(), z.enum(['active', 'skipped']));
export type SparseEdgeStateMap = z.infer<typeof SparseEdgeStateMapSchema>;

/** 单个暂停节点的精确恢复状态（折叠原 entryNodeIds / entryModeByNodeId / consumedIncomingEdges / nodeResponseIdByNodeId）。 */
export const PausedNodeCursorSchema = z.object({
  /**
   * 显式区分暂停发生时机，根除 paymentPause 与容器续跑语义碰撞：
   * - 'pre_execute'：节点执行前暂停（checkTeamBlance 欠费暂停）→ 恢复时以全新节点进入
   * - 'mid_node'：节点内部暂停（交互叶子或容器）→ 恢复时消费子作用域状态或用户答案
   */
  entryMode: z.enum(['pre_execute', 'mid_node']),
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
  continuationMode: InteractiveContinuationModeSchema,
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
  pendingInterrupts: z.array(PendingInterruptEntrySchema)
});
export type DebugCheckpoint = z.infer<typeof DebugCheckpointSchema>;
```

### 3.3 服务端独占断点仓储：`workflow_checkpoints`（Phase 1A DAL）

严格遵循 `AGENTS.md` 与 [多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md) 目录规范，落盘于 `packages/dal/db/repos/workflowCheckpoint/`（因同事务写入口依赖尚未迁出的 `MongoChat`/`MongoChatItem`，本阶段按全仓 58/60 仓储标准采用 Phase 1A `mongo`-only，避免 Hybrid 模式同事务方言冲突；待 `chats`/`chatitems` 迁移时再一同补充 Phase 1B `oceanbase/` 实现）：

```text
packages/dal/db/repos/workflowCheckpoint/
├── repo.type.ts           # 【公开】WorkflowCheckpointDomainDTO、Write/Read Zod Schema、WorkflowCheckpointRepository 契约
├── repo.ts                # 【公开】defineRepoToken('WorkflowCheckpointRepository', { mongo })
└── mongo/                 # 【私有】不暴露于 packages/dal/package.json exports
    ├── schema.ts          # defineMongoCollection({ name: 'workflow_checkpoints', datasource: 'main', indexes })
    └── repo.ts            # extends MongoRepositoryBase
```

注册清单（满足 `schema-drift-guard.test.ts` 与 `privateBoundary.mjs` 门禁）：
- `packages/dal/package.json` `exports` 新增 `"./db/repos/workflowCheckpoint/repo"` 与 `"./db/repos/workflowCheckpoint/repo.type"`；
- `packages/dal/db/repos/registry.ts` 将 `workflowCheckpointMongoCollection` 加入 `coreMongoCollections`。

#### 领域模型（`packages/dal/db/repos/workflowCheckpoint/repo.type.ts`）

仅导入 `zod`、`@fastgpt/global/*` 与 `../../parse`、`../../types`；实体主键 `_id` 统一采用 `@fastgpt/global/common/string/entityId` 24-hex `EntityId`。删除冗余未索引标量列（队首 `interruptId` 与 `continuationMode` 直接由 `pendingInterrupts[0]` 推导，保持单一事实源）：

```ts
export const WorkflowCheckpointStatusValues = ['active', 'consumed'] as const;
export const WorkflowCheckpointStatusSchema = z.enum(WorkflowCheckpointStatusValues);
export type WorkflowCheckpointStatus = z.infer<typeof WorkflowCheckpointStatusSchema>;

export const WorkflowCheckpointDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: z.enum(ChatSourceTypeEnum),
  sourceId: EntityIdSchema,
  chatId: z.string().min(1),
  aiChatItemDataId: z.string().min(1),
  usageId: optionalNullToUndefined(z.string().min(1)),
  status: WorkflowCheckpointStatusSchema,
  /** query 模式（agentAsk / workflowBuilderPreview）已回答轮次的 dataId；软删该轮次时据此重开断点。 */
  answeredByDataId: optionalNullToUndefined(z.string().min(1)),
  /** 按 scopePath 索引的扁平作用域断点表（含各层 dag 游标与容器私有 nodeState）。 */
  scopes: z.record(z.string(), ScopeCheckpointSchema),
  /** 按优先级排序的待处理中断队列（priority=0 的 paymentPause 始终排最前；队首即当前展示卡片）。 */
  pendingInterrupts: z.array(PendingInterruptEntrySchema),
  createdAt: PersistedDateSchema,
  updatedAt: PersistedDateSchema,
  expiresAt: PersistedDateSchema
});
export type WorkflowCheckpointDomainDTO = z.infer<typeof WorkflowCheckpointDomainReadSchema>;
```

#### MongoDB Schema 与托管索引（`mongo/schema.ts`，仅 4 条精简索引）

全部索引通过 `defineMongoCollection({ indexes })` 声明，零字段级 inline 选项，全部采用 `fg_` 前缀且 ≤ 63 ASCII 字节：

```ts
export const WorkflowCheckpointCollectionName = 'workflow_checkpoints';

export const workflowCheckpointMongoCollection = defineMongoCollection<WorkflowCheckpointMongoDoc>({
  name: WorkflowCheckpointCollectionName,
  datasource: 'main',
  schema: WorkflowCheckpointMongoSchema,
  indexes: [
    // 1. 强不变量 + 活跃断点 O(1) 查询：同一会话同一时刻最多 1 条 active 断点（23B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1 },
      options: {
        name: 'fg_wf_ckpt_one_active_u',
        unique: true,
        partialFilterExpression: { status: 'active' }
      }
    },
    // 2. 软删原 AI 提问定位；同时前导列天然覆盖 deleteBySource({ sourceType, sourceId }) 与 deleteByChats（18B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1, aiChatItemDataId: 1 },
      options: { name: 'fg_wf_ckpt_ai_item' }
    },
    // 3. query 模式软删回复消息时 O(1) 反查对应 consumed 断点（19B）
    {
      key: { sourceType: 1, sourceId: 1, chatId: 1, answeredByDataId: 1 },
      options: { name: 'fg_wf_ckpt_answered', sparse: true }
    },
    // 4. 按文档动态 expiresAt 自动过期清理（14B，同 opsPerfEvent 约定）
    {
      key: { expiresAt: 1 },
      options: { name: 'fg_wf_ckpt_ttl', expireAfterSeconds: 0 }
    }
  ]
});
```

**TTL 自动清理**：
- 默认常量（支持 env 覆盖）：`active` **7 天**（`7 * 24 * 60 * 60` 秒），`query` 模式 `consumed` **24 小时**（`24 * 60 * 60` 秒）。
- MongoDB 走原生 `fg_wf_ckpt_ttl`（`expireAfterSeconds: 0`）自动过期清理，查询侧始终附加 `expiresAt > now` 过滤（无需额外定时 GC 任务）。待后续 Phase 1B 与 `chats`/`chatitems` 一起迁入 OceanBase 时，再同步补充 OceanBase 建表 DDL 与分批过期清理。

### 3.4 两态极简生命周期、读侧状态对账与并发控制

```text
                       preChatRound:
                       1. 先抢占 Redis generationLease（会话级并发互斥单一事实源）
                       2. 持锁后再读 workflow_checkpoints (status='active' && expiresAt > now)
                       3. 执行期间对断点【严格只读不写】；抛错自然保留 'active' -> 可直接重试
                                                   │
      ┌────────────────────────────────────────────┴──────────────────────────────────────────┐
      │                                                                                       │
      ▼                                                                                       ▼
[新暂停 / 仍有 carryoverInterrupts]                                                    [本轮执行正常结束]
  若本轮回答了 query 断点：先同事务 markConsumed(24h) + AI_1 落盘 submitted                      │
  再 upsertActive() 写入新唯一 active 断点                             ┌─────────────────────────┴─────────────────────────┐
  aiChatItemDataId = finalResponseChatItemId                          ▼                                                   ▼
  expiresAt = now + 7d                                 [submit 模式完成 / 用户 Stop]                        [query 模式完成 (agentAsk / preview)]
                                                         deleteById() 立即物理删除                          markConsumed(answeredByDataId, now+24h)
                                                         -> DB 中 0 字节运行态残留                          并同事务原子将 AI_1 卡片落盘为 submitted
                                                                                                                           │
                                                                                                                           │ softDeleteChatItems 删掉 answeredByDataId
                                                                                                                           │ （且原 aiChatItemDataId 未删 & 无更新可见 AI）
                                                                                                                           ▼
                                                                                                             reopenConsumed() -> 恢复为 'active' (expiresAt=now+7d)
                                                                                                             并原子恢复 AI_1 卡片为 pending（>1 时还原 pendingInterruptCount）
```

**关键时序与状态一致性细节**：
1. **持锁后读断点 + 显式过期拦截**：
   - `preChatRound`（`packages/service/core/chat/utils/prepare.ts`）先调 `tryStartChatGenerationLease` 抢占 Redis 租约，再调 `workflowCheckpointService.resolveActiveForResume({ sourceType, sourceId, chatId, interruptId, interruptAction })` 查询 `status: 'active' && expiresAt > now` 的权威断点。
   - **显式 `interruptId` 过期保护**：当客户端显式传入 `interruptId`（如用户在过期页面点击表单提交）而数据库中已无匹配 `active` 断点或队列中不含该 `interruptId` 时，直接抛出明确 `UserError`（交互已过期或已提交），**绝不**静默降级将表单 JSON 当作普通聊天文本喂给工作流。
2. **409 `reusePreviousAi` 对齐**：
   - 队首中断的 `continuationMode === 'submit'` 时，先校验 `MongoChatItem`（`dataId: checkpoint.aiChatItemDataId, obj: AI, deleteTime: null`）存在，再通过 `tryStartChatGenerationLease` 返回的 `updateRecovery({ reusePreviousAi: true })` 句柄同步更新 Redis 值与闭包 `currentToken`（底层在 `packages/dal/redis/lease/chat/chatGenerationLease.ts` 实现原子 Lua CAS `updateToken({ params, oldToken, newToken })` + `KEEPTTL`，不引入任何 DB 租约），保证后续 `renew`/`release` 与 409 客户端恢复目标一致。
3. **混合 `query` → `submit` 的 `aiChatItemDataId` 刷新**：
   - 若 Turn 2 是 `query` 模式（新建了 `AI_2`，`finalResponseChatItemId = AI_2.dataId`），本轮执行命中新的 `submit` 暂停或将 carryover 的 `submit` 中断卡片落盘到 `AI_2.value` 时，`upsertActive` **必须将 `aiChatItemDataId` 更新为 `finalResponseChatItemId`（`AI_2.dataId`）**，确保 Turn 3 精确命中承载新卡片的 `AI_2`。
4. **持久化终态 + 读侧 `status === 'pending'` 轻量对账（消除过期 Ask 吞消息与 7d TTL 锁死 UI）**：
   - **新格式卡以持久化终态为权威源**：`query` 真实回答时同事务通过原子 `MongoChatItem.updateOne(..., { arrayFilters })` 将原 `AI_1` 卡片落盘为 `'submitted'`（若同轮再次暂停则先将原断点 `markConsumed` 释放单活槽位再写新断点）；显式 `interruptAction: 'cancel'` 对 `submit` 与 `query` 均落盘 `'cancelled'`；`softDeleteChatItems` 重开 `consumed` 断点时同事务将原卡恢复为 `'pending'`（`pendingInterrupts.length > 1` 时同步还原 `pendingInterruptCount`）。
   - **读侧轻量对账**：7d TTL 回收断点时不扫写 `chatitems`。历史读取出口（`getRecords_v2.ts`、`getPaginationRecords.ts`、`resume.ts`）仅在页内存在 `status === 'pending'` 卡片且 `!hasMoreNext` 时执行 **1 次 O(1) 窄投影点查** `workflowCheckpointService.findActiveHeadInterruptIdByChat`（仅投影 `pendingInterrupts.interruptId`，排除 `scopes` 大字段）：仅与队首 `interruptId` 匹配者保持 `'pending'`，其余（含非尾页 `hasMoreNext === true`）一律投影为 `'expired'`，绝不因后续出现普通 `Human` 翻回 `'submitted'`。
   - **存量旧格式兼容**：升级前已写入且缺少 `status` 的旧卡在 `toClientInteractiveCard` 读取时按 `hasFollowingHuman` / `isTailItem` 推导状态；若升级后在未提交旧尾卡之后首次追加新普通轮次，`prepareChatRound` / `pushChatRecords` 同事务先将该旧尾卡定格为扁平 `status: 'expired'`，防止升级后的新提问被旧 `ask_user` 吞掉，同时保持升级前真正回答过的旧 Ask 兼容。
5. **显式放弃（可选 `interruptAction: 'cancel'`）**：持锁后若显式传入的 `interruptId` 与当前活跃断点不匹配则抛 `UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR)` 保护现活卡且不建新消息；匹配或省略时删除该 `active` 断点，并将原 `ChatItem` 中对应卡片（含 `submit` 与 `query`）原子更新为 `'cancelled'`，走普通新轮次。
6. **单表写入口与事务边界**：领域编排收敛于 `packages/service/core/workflow/checkpoint/service.ts`（`WorkflowCheckpointService` 类 + 构造函数 `deps` 注入 `WorkflowCheckpointRepository`）；落库与 `finalizeChatRound` / `updateInteractiveChat` 通过显式 `tx?: DbSession`（过渡期用 `bridgeDbSessionToClientSession(tx, 'main')` 同 `packages/service/core/chat/delete.ts:109`）同事务原子提交。

### 3.5 软删 / 硬删联动（`packages/service/core/chat/delete.ts`）

- **`softDeleteChatItems`（`:11-26`）**：通过函数注入回调在**同一事务内严格按以下 3 步顺序执行**（防止先重开 `C1` 与待删新活断点 `C2` 撞 `fg_wf_ckpt_one_active_u` 唯一索引冲突）：
  1. `MongoChatItem.updateMany` 对 `dataId ∈ contentIds` 标记 `deleteTime: new Date()`；
  2. 按 `fg_wf_ckpt_ai_item` 删除所有 `aiChatItemDataId ∈ contentIds` 的断点（先清掉被删轮次关联的 `C2`）；
  3. 按 `fg_wf_ckpt_answered` 查找 `status = 'consumed' && answeredByDataId ∈ contentIds && expiresAt > now` 的断点 `C1`；校验 `C1.aiChatItemDataId` 仍未软删（`deleteTime: null`）且其后已无更晚未删 AI 消息，将其重开为 `status = 'active'`、`answeredByDataId = null`、`expiresAt = now + 7d`（OceanBase 同步恢复 `active_scope_hash = chat_scope_hash`）。
- **`deleteChatResourcesBySource`（`:55-173`）**：整源删除（走 `fg_wf_ckpt_source` / `fg_wf_ckpt_ai_item` 前导列，零全表扫描）与批量会话删除事务中同步级联删除匹配 `workflow_checkpoints`。

### 3.6 安全入出站边界与全入口矩阵

#### 入站硬边界（彻底根治客户端伪造注入）
- **统一总闸**：`chatTest.ts`、`pro/chatHome.ts`、`skill/debugChat/handler.ts` 与 `v1`/`v2` completions 均经 `GPTMessages2Chats`（`packages/global/core/chat/adapt.ts:1156-1161`）解析请求消息（前 3 者不经过 `normalizeCompletionMessages`）。将 `GPTMessages2Chats` 默认参数设为 `allowInteractive = false` 形成全入口统一总闸；同时在 `packages/service/core/chat/completionMessage.ts`（`normalizeCompletionMessages`）对 `v1`/`v2` 入站 `messages[].interactive` 做纵深剥离；`ChatCompletionAssistantMessageParamSchema.interactive` 标注 `deprecated: true` 并在服务端彻底忽略。
- **可选请求字段 `interruptId` / `interruptAction`**：在 `CompletionsBodySchema` / `ChatTestPropsSchema` / `ChatHomeBodySchema`（`packages/global/openapi/core/chat/completion/api.ts`）、`WorkflowBuilderChatBodySchema`（`packages/global/openapi/core/workflow/builder/api.ts:25`）、`SkillDebugChatBodySchema`（`packages/global/openapi/core/ai/skill/api.ts`）与 `ChatAgentHelperCompletionsParamsSchema`（`packages/global/core/ai/auxiliaryGeneration/type.ts`）新增可选 `interruptId?: string`、`interruptAction?: 'cancel'`。所有断点读取严格按鉴权后的 `(teamId, sourceType, sourceId, chatId)` 隔离校验。

#### 出站硬边界与历史只读投影 `toClientInteractiveCard()`
在 `packages/service/core/chat/interactiveCard.ts` 导出统一只读投影函数 `toClientInteractiveCard()` 与批量归一化辅助 `normalizeChatItemsInteractive()`，统一接入 `getChatItems`（`packages/service/core/chat/controller.ts:182-200`）以及两处绕过 `getChatItems` 直查 `MongoChatItem.find` 的 `pro/` 历史加载器（`pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts:88-96` 与 `pro/admin/src/service/core/ai/workflowBuilder/task/entity.ts:300-342`）：
- **新格式 `ClientInteractiveCard`**：直接通过 Schema 校验返回；
- **存量旧格式 `ChatItem.value[].interactive`**：
  1. 沿 `params.childrenResponse` 向下遍历（深度上限 100 + `WeakSet` 防环），**扫描每一层中间包装**（如 `loopRunInteractive → toolChildrenInteractive → childrenInteractive → leaf`）：若遇到 `toolChildrenInteractive`，提取 `parentToolCallId = params.toolCallId ?? params.toolParams?.toolCallId`；若该层畸形缺失 `toolCallId`，直接返回 `undefined`（丢弃 `value.interactive`，绝不降级成顶层 `agentAsk`，对齐原 `adapt.ts:427`）；
  2. 对叶子 `userInput` 保留 `normalizeUserInputFormItem` 归一化（兼容缺失 `valueType` 与空数值限制的存量表单，避免整页历史读取失败），并校验叶子属于 `InteractivePromptPayloadSchema`；
  3. 从叶子提取 `sourceNodeId = leaf.entryNodeIds?.[0]`，合成稳定 `interruptId = leaf.interactiveId ?? leaf.params?.toolCallId ?? \`legacy:${chatItemDataId}:${valueIndex}\``；
  4. 投影历史 `status`：
     - `userSelect`：`params.userSelectedVal ? 'submitted' : 'expired'`；
     - `userInput`：`params.submitted || !isTailItem || hasMoreNext ? 'submitted' : 'expired'`（兼容早于 `submitted` 字段引入的存量非尾项表单）；
     - `paymentPause`：`params.continue ? 'submitted' : 'expired'`；
     - `agentAsk` / `workflowBuilderPreview`：`(hasFollowingHuman || hasMoreNext) ? 'submitted' : 'expired'`；
  5. 返回**扁平 `ClientInteractiveCard`**（顶层保留 `type` / `params`，彻底剔除 `entryNodeIds` / `memoryEdges` / `nodeOutputs` / `skipNodeQueue` / `usageId` / `loopHistory` / `loopResult` / `childrenResponse`）。
- **SSE 与非流式 completions**：`WorkflowQueue` 仅发射 `workflowSseEvent.interactive(clientInteractiveCard)`；`formatCompletionResponseContent`（`projects/app/src/service/core/chat/utils.ts:88-133`）收敛为直接投影 `{ type: card.type, params: card.params }`，与 OpenAI/v1/v2 非流式响应与已发布 `sdk/client` 100% 兼容。

#### 全入口接入矩阵

| 入口文件 | 断点解析与续跑策略 | `interruptId` 处理 | 备注 |
| --- | --- | --- | --- |
| `projects/app/src/pages/api/v1/chat/completions.ts` | `preChatRound` 持租约后走 `WorkflowCheckpointService` | Web/外链显式传 `interruptId`（过期直接报 `UserError`）；外部 OpenAI API 省略时自动匹配当前 `chatId` 唯一 `active` 断点队首（不再被多轮 `messages` 遮蔽） | `NO_RECORD_HISTORIES` 无持久化断点，忽略 `messages[].interactive` |
| `projects/app/src/pages/api/v2/chat/completions.ts` | 同 v1 | 同 v1 | 同 v1 |
| `projects/app/src/pages/api/core/chat/chatTest.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `packages/service/core/ai/skill/debugChat/handler.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `pro/admin/src/pages/api/core/chat/chatHome.ts` | 同 v2 | ChatBox 显式传 `interruptId` | 复用统一 `preChatRound` |
| `pro/admin/src/service/core/ai/workflowBuilder/handler.ts` | 持租约后走 `WorkflowCheckpointService`（`query` 模式） | 显式传 `interruptId`；从 `checkpoint.usageId` 读取用量 ID（替代 `:270`） | 删除 `:623-626` 版本卡片 `splice`；`task/entity.ts` 接入 `toClientInteractiveCard()` |
| `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` | 轻量纯对话 `query` 断点（`scopes` 仅存轻量 `nodeState`，无 `dag`） | 可选 `interruptId` | 历史读取接入 `toClientInteractiveCard()`；停止在 `utils.ts:701,706` 伪造空运行态字段 |
| `projects/app/src/pages/api/core/workflow/debug.ts` | `DebugCheckpointAdapter`（无 DB 落库，经 `WorkflowDebugBody/ResponseSchema.debugCheckpoint` 往返） | 内联 `debugCheckpoint` + `interruptId` | 需 `WritePermissionVal`，与 `ChatItem` 隔离 |
| `packages/service/support/outLink/runtime/service.ts`、`projects/app/src/service/core/app/utils.ts`、`projects/app/src/service/support/mcp/utils.ts`、`pro/admin/src/service/core/app/evaluation/index.ts` | 保持单轮/无交互语义，不读写断点 | — | 行为不变 |

---

## 4. 执行引擎与 `scopes[scopePath]` 协议设计

### 4.1 架构优势：`scopes[scopePath]` vs 旧递归套壳

- **`global`/`dal` 零容器耦合**：`packages/global/core/workflow/checkpoint/type.ts` 与 `packages/dal/db/repos/workflowCheckpoint/` 只感知通用 `DagCursor` 与不透明 `nodeState`，任何容器增改仅修改容器自身文件（内聚本地 5 行 Zod Schema）。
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
export interface WorkflowCheckpointContext {
  readonly scopePath: string;
  readonly isResuming: boolean;
  readonly answeringInterrupt?: PendingInterruptEntry;

  /** 判断当前作用域是否处于本次恢复目标路径上（被 pre_execute bypass 时为 false）。 */
  isOnResumePath(): boolean;

  /** 派生子作用域上下文；'pre_execute' 节点与 LoopRun 非恢复迭代传 bypass: true 彻底隔离旧断点。 */
  forkScope(segment: string, opts?: { bypass?: boolean }): WorkflowCheckpointContext;

  /** 一次性读取当前作用域的 DAG 游标（从 resumeReadableScopes 弹出）。 */
  readDagCursor(): DagCursor | undefined;
  /** 写入当前作用域的 DAG 游标到共享 checkpointDraft。 */
  writeDagCursor(cursor: DagCursor): void;

  /** 容器使用自身本地 Zod Schema 一次性读取私有状态（从 resumeReadableScopes 弹出）。 */
  readNodeState<T>(schema: z.ZodType<T>): T | undefined;
  /** 容器暂停时写入私有状态到 checkpointDraft.scopes[scopePath].nodeState。 */
  writeNodeState(state: Record<string, unknown>): void;

  /** 严格一次性消费本次叶子回答（置 answeringConsumed = true），替代 node.isEntry && lastInteractive?.type。 */
  consumeLeafInterrupt(
    expectedType: 'userSelect' | 'userInput',
    nodeId: string
  ): { interruptId: string } | undefined;

  /** 节点正常完成（返回 0 中断）后清理当前作用域及 `${scopePath}/` 后代，不影响兄弟作用域。 */
  clearScope(targetScope?: string): void;

  /** 导出待持久化的完整 scopes 快照（保留未触碰的兄弟作用域）。 */
  snapshotScopes(): Record<string, ScopeCheckpoint>;
}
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
     - Turn 1：`scopes['root'].dag.pausedNodes` 记录 `branchA` 与 `branchB`；`pendingInterrupts = [intA, intB]`；SSE 与 `ChatItem.value` 仅发出队首 `intA` 对应扁平 `ClientInteractiveCard`（`pendingInterruptCount: 2`）；
     - Turn 2（回答 `intA`）：根队列仅派发 `branchA`，保留 `branchB` 于 `carryoverEntries`（`root/branchB/*` 留在 `checkpointDraft.scopes`）；`branchA` 完成并激活 `branchA->J` 后清理 `root/branchA/*`，根队列合并 `branchA` 新输出与 `branchA->J: 'active'`，保留 `pausedNodes = { branchB }` 与 `pendingInterrupts = [intB]`，向同一 `ChatItem` 经 `attachClientInteractiveCard` 追加 `intB` 卡片并更新唯一 `active` 断点；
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
| `dispatch/abandoned/runLoop.ts` | `{ currentIndex, loopResult }` | 同 `LoopRun` 统一走 `readNodeState`/`writeNodeState` + `forkScope('body')` + 后续迭代 `bypass: true`，补齐 `nodeOutputs` 恢复 |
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
3. **`chats2GPTMessages`（`packages/global/core/chat/adapt.ts:419-590`）**：
   - 删除 `getParentInteractiveToolContext`、`ToolCallChildrenInteractiveSchema` 与 `extractDeepestInteractive`；直接消费扁平 `ClientInteractiveCard`（`card.type`、`card.params`、`card.parentToolCallId`、`card.status`）；
   - **`'expired'` / `'cancelled'` Ask 保护**：当直调（`!card.parentToolCallId`）的 `agentAsk` / `workflowBuilderPreview` 卡片状态为 `'expired'` 或 `'cancelled'` 时，在模型消息流中生成一条闭合的合成 `role: 'tool'` 响应（`'Prompt expired or cancelled by user.'`），**且置 `isAskReply = false` / `isPreviewReply = false`**，绝不吞掉下一轮用户的正常 `Human` 消息。

### 4.6 无状态画布调试适配（`projects/app/src/pages/api/core/workflow/debug.ts`）

- 保持 `persistToDb: false`，新增 `DebugCheckpointAdapter`：通过 `WorkflowDebugBodySchema` / `WorkflowDebugResponseSchema` 透传可选 `debugCheckpoint?: DebugCheckpoint` 与 `interruptId?: string`。
- **`mode: 'debug'` 根层 vs 嵌套层优先级**：
  - 根层单步调度仍以画布请求体传入的 `nodes`（已带运行输出）、`edges`、`skipNodeQueue` 与 `entryNodeIds`（含同级下一步候选节点）为准；
  - `debugCheckpoint` 仅承载**嵌套子容器作用域**（`scopes` 内非 `root` 路径）、`pendingInterrupts` 以及本步续跑的 `debugResumeNodeIds`（取代原 `dispatch/index.ts:514` 的 `data.lastInteractive?.entryNodeIds`）；
  - 同步改造 `projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx`（消费扁平 `ClientInteractiveCard`，提交时传 `interruptId` + `debugCheckpoint`，彻底删除 `isValidInteractive` 与 `mockHistory` 构造）。

---

## 5. 前端、`sdk/` 与 `pro/` 联动及部署兼容策略

### 5.1 前端、`sdk/` 与 `pro/` 改造清单

| 位置 | 现状依赖 | 改造后 |
| --- | --- | --- |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactive.ts` | `getLastInteractiveValue`、`extractDeepestInteractive`、`entryNodeIds?.includes`、`i !== item.value.length - 1` 位置假设 | 直接消费扁平 `ClientInteractiveCard`（`card.type`/`card.params`）；表单回填改匹配 `card.sourceNodeId === nodeResponse.nodeId`；查找 `card.status === 'pending'`（已由服务端历史接口对账），按 `card.interruptId` 原位更新；`'expired'`/`'cancelled'` 渲染只读态并解锁输入框 |
| `projects/app/src/components/core/chat/components/AIResponseBox/RenderUserFormInteractive.tsx:29-37` | `interactive.entryNodeIds?.includes(item.nodeId)` | 改读 `card.sourceNodeId === item.nodeId` |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/resume.ts:313-355` | `extractDeepestInteractive`、`interactiveId`、旧 `usageId`/`entryNodeIds` 回退 | 统一按 `cardA.interruptId === cardB.interruptId` 去重（`agentAsk`/`preview` 按 `params.toolCallId` 兜底），删除旧 `usageId`/`entryNodeIds` 回退 |
| `projects/app/src/components/core/chat/components/AIResponseBox/{index.tsx,RenderUserSelectInteractive.tsx,RenderUserFormInteractive.tsx,RenderPaymentPauseInteractive.tsx,WorkflowBuilder/RenderWorkflowBuilderPreview.tsx,WorkflowBuilder/WorkflowBuilderPreviewComposer.tsx}` | `extractDeepestInteractive`、`continueInteractive({ text })` 不带 ID | 直接消费扁平 `ClientInteractiveCard`；提交时透传 `{ text, interruptId: card.interruptId }` |
| `projects/app/src/components/core/chat/ChatContainer/ChatBox/{index.tsx,utils/agentAsk.ts,Input/ChatInput.tsx,type.ts}`、`ChatContainer/type.ts`、`WorkflowBuilder/uiState.ts` | `extractDeepestInteractive`、`WorkflowInteractiveResponseType`、`value.length - 1` 拼接 key | 全面切至 `ClientInteractiveCard`（`card.type`、`card.interruptId`） |
| `projects/app/src/pageComponents/app/detail/WorkflowComponents/{debug/workflowDebugSession.tsx,Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx}`、`web/core/workflow/editor/debug/workflowDebugOverlay.ts` | `mockHistory` 构造与旧 `WorkflowInteractiveResponseType` | 消费扁平 `ClientInteractiveCard` 并透传 `debugCheckpoint` + `interruptId` |
| `sdk/client/src/{helpers/interactive.ts,generated/types.ts}` & `packages/global/openapi/core/chat/completion/examples.ts` | 已有 `type`/`params` 保持线兼容；补充可选 `interruptId` / `status` 类型与示例 | 保持既有 `extractInteractive()` / `isPending()` 零破坏，扩展可选 `interruptId` 透传并重生成 OpenAPI SDK 类型 |
| `pro/admin/src/pages/api/core/chat/chatHome.ts` | 复制一套 `getLastInteractiveValue` + `updateInteractiveChat` | 统一走 `preChatRound` + `WorkflowCheckpointService` |
| `pro/admin/src/service/core/ai/workflowBuilder/{handler.ts,runner.ts,task/entity.ts}` | `handler.ts:270` 读 `interactive?.usageId`、`:623-626` `splice`；`runner.ts` 用 `appendWorkflowInteractiveValue`；`task/entity.ts:300-342` 直查 `MongoChatItem.find` | 统一用 `checkpoint.usageId`、`attachClientInteractiveCard`、`ClientInteractiveCard`；删除 `:623-626` `splice`；`task/entity.ts` 接入 `toClientInteractiveCard()` |
| `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` 与 `pro/admin/src/service/core/ai/auxiliaryGeneration/chatAgentHelper/{processor.ts,service.ts,utils.ts}` | `:88-96` 直查 `MongoChatItem.find`；`utils.ts:701,706` 伪造空运行态 | 历史读取接入 `toClientInteractiveCard()`（或切 `getChatItems`）；生成扁平 `ClientInteractiveCard` + 轻量 `query` 断点 |

### 5.2 部署与存量历史兼容边界

- **存量已完成历史记录**：无需全表数据迁移。`toClientInteractiveCard()` 实时将历史 `userSelect` / `userInput` / `agentAsk` / `workflowBuilderPreview` / 4 种旧嵌套交互投影为 `status: 'submitted'` 的扁平 `ClientInteractiveCard`（剔除所有运行态并保留 `sourceNodeId` / `parentToolCallId`），保证历史展示、引用、外链和后续追问的 `chats2GPTMessages` 100% 正常。
- **部署窗口在途未提交旧交互**：不保留运行期双读迁移逻辑；存量未提交交互经 `toClientInteractiveCard()` 投影为 `status: 'expired'`（只读解锁输入框），用户刷新重发即可。
- **跨仓同步**：主仓 PR 与 `pro/` 子模块 PR 同步合并并更新主仓 `pro` 指针；OpenAI/v1/v2 非流式响应与 SSE `event: interactive` 均保留顶层 `type`/`params`，对已发布 `sdk/client` 与第三方调用方零破坏。

---

## 6. 单 PR 完整可执行待办清单（1 主仓 PR + 1 `pro/` 配套 PR）

### 6.1 共享契约、安全入出站与旧契约清理
- [ ] `packages/global/core/workflow/checkpoint/type.ts`：新建容器无关的通用 Zod Schema（`SparseEdgeStateMapSchema`、`PausedNodeCursorSchema`、`DagCursorSchema`、`ScopeCheckpointSchema`、`PendingInterruptEntrySchema`、`DebugCheckpointSchema`），零容器类型依赖、零物理表名。
- [ ] `packages/global/core/workflow/template/system/interactive/{type.ts,constants.ts}`：定义扁平 `ClientInteractiveCardSchema`（顶层保留 `type`/`params`）、`InteractivePromptPayloadSchema`、`InteractiveCardStatusSchema`、`InteractiveContinuationModeSchema`；**直接删除** `InteractiveBasicTypeSchema`、`ChildrenInteractiveSchema`、`ToolCallChildrenInteractiveSchema`、`LoopInteractiveSchema`、`LoopRunInteractiveSchema`、`WorkflowInteractiveResponseTypeSchema` 及 `isChildInteractive`。
- [ ] `packages/global/core/workflow/runtime/utils.ts`：新增 `attachClientInteractiveCard`（保留 `modelResponseId` 分组）；**直接删除** `extractDeepestInteractive`、`getLastInteractiveValue`、`appendWorkflowInteractiveValue`、`rewriteNodeOutputByHistories` 及 `storeEdges2RuntimeEdges` / `getWorkflowEntryNodeIds` 中的 `lastInteractive` 分支。
- [ ] `packages/global/core/workflow/builder/utils.ts` & `packages/global/core/workflow/type/node.ts`：`getWorkflowBuilderPreview` 改直接读取扁平 `ClientInteractiveCard`（删除 `extractDeepestInteractive`）；`debugResult.interactiveResponse` 类型切换为 `ClientInteractiveCard`。
- [ ] `packages/global/core/chat/{type.ts,adapt.ts,utils.ts}`：`AIChatItemValueSchema.interactive` 切换为 `ClientInteractiveCardSchema`；`GPTMessages2Chats` 默认 `allowInteractive = false`；`chats2GPTMessages` 改读 `card.type`/`card.params`/`card.parentToolCallId`/`card.status`（`'expired'`/`'cancelled'` 生成闭合合成工具响应不吞下轮 `Human`），删除 `getParentInteractiveToolContext` 与 `extractDeepestInteractive`；`checkInteractiveResponseStatus` 改读 `continuationMode`。
- [ ] `packages/global/core/workflow/runtime/sse.ts`：`workflowSseEvent.interactive` 载荷收口为扁平 `ClientInteractiveCard`。
- [ ] `packages/global/core/ai/llm/type.ts` & `packages/service/core/chat/completionMessage.ts`：`ChatCompletionAssistantMessageParamSchema.interactive` 标注 `deprecated: true`；`normalizeCompletionMessages` 剥离入站 `messages[].interactive`。
- [ ] `packages/global/openapi/core/chat/completion/{api.ts,examples.ts}`、`packages/global/openapi/core/workflow/builder/api.ts`、`packages/global/openapi/core/ai/skill/api.ts`、`packages/global/core/ai/auxiliaryGeneration/type.ts`、`packages/global/openapi/core/workflow/api.ts` & `sdk/client/src/{helpers/interactive.ts,generated/types.ts}`：新增可选 `interruptId` / `interruptAction` 与 `debugCheckpoint`，更新 OpenAPI 示例并同步 `sdk/client` 辅助方法与生成类型。

### 6.2 Phase 1A DAL 仓储、Lease 对齐与控制面服务
- [x] `packages/dal/db/repos/workflowCheckpoint/{repo.type.ts,repo.ts,mongo/schema.ts,mongo/repo.ts}`：实现 Phase 1A `WorkflowCheckpointRepoToken`（`mongo`-only，仅导入 `@fastgpt/global/*` 符合 `fastgpt/dal-contract-purity`）与 `defineMongoCollection`（4 条 `fg_` 索引：`fg_wf_ckpt_one_active_u`、`fg_wf_ckpt_ai_item`、`fg_wf_ckpt_answered`、`fg_wf_ckpt_ttl`；仅 `'active' | 'consumed'` 两态，无冗余标量列）。
- [x] `packages/dal/package.json` & `packages/dal/db/repos/registry.ts`：导出 `repo` / `repo.type` 并注册至 `coreMongoCollections`。
- [ ] `packages/service/core/workflow/checkpoint/{type.ts,service.ts}`：`type.ts` 仅定义纯运行期接口（`WorkflowCheckpointContext`、`WorkflowSuspendResult`，零 re-export）；实现 `WorkflowCheckpointService`（构造函数注入 `WorkflowCheckpointRepository`；7d `active` TTL、24h `query` `consumed` TTL、`submit` 立即删除；显式传入已过期/不匹配 `interruptId` 抛出明确 `UserError`）。
- [ ] `packages/dal/redis/lease/chat/chatGenerationLease.ts`、`packages/service/core/chat/generationLease.ts` & `packages/service/core/chat/utils/prepare.ts`：新增原子 Lua CAS `updateToken`（`KEEPTTL`）与闭包同步 `updateRecovery` 句柄；`preChatRound` 先抢占 Redis 租约，持锁后再读 `WorkflowCheckpointService` 活跃断点并校验 `MongoChatItem`（`deleteTime: null`）存在后更新 `reusePreviousAi`。
- [ ] `packages/service/core/chat/{interactiveCard.ts,controller.ts,saveChat.ts,interactiveResponseDataId.ts,delete.ts,utils.ts}`、`packages/service/common/langfuse/utils.ts` & `projects/app/src/service/core/chat/utils.ts`：
  - 新增 `interactiveCard.ts` 导出 `toClientInteractiveCard()` 与 `reconcilePendingInteractiveCards()`（含多级 `toolChildrenInteractive` 扫描、`normalizeUserInputFormItem`、分页 `hasMoreNext`、非尾项旧表单与 1 次 O(1) `findActiveByChat` 对账），接入 `controller.ts` 与 `getRecords_v2`/`getPaginationRecords`/`resume`；
  - `saveChat.ts` 按 `aiChatItemDataId`（`deleteTime: null`）+ `interruptId` 更新并修复 `paymentPause` 移除；混合 `query` → `submit` 同步刷新 `aiChatItemDataId`；
  - `delete.ts` 严格按 3 步顺序（标 `deleteTime` → 删 `aiChatItemDataId` 断点 → 重开 `answeredByDataId` 断点）执行软删联动并级联硬删；
  - `packages/service/core/chat/utils.ts`（`addPreviewUrlToChatItems`）、`packages/service/common/langfuse/utils.ts` 与 `projects/app/src/service/core/chat/utils.ts`（`formatCompletionResponseContent`）全部切至扁平 `ClientInteractiveCard`。

### 6.3 执行引擎深度重构与死代码清理
- [ ] `packages/service/core/workflow/dispatch/context/index.ts`、`packages/service/core/workflow/dispatch/type.ts` & `packages/service/core/workflow/types/runtime.ts`：在 `WorkflowContextData` 挂载 `checkpointContext?: WorkflowCheckpointContext` 并更新运行期类型定义。
- [ ] `packages/service/core/workflow/dispatch/utils/index.ts`：重写 `getInteractiveChainStartIndex` 消费 `ClientInteractiveCard`（移除 `getLastInteractiveValue` 依赖）。
- [ ] `packages/service/core/workflow/dispatch/{queue.ts,index.ts}`：实现 `checkpointDraft.scopes` 继承初始化、`resumeReadableScopes` 一次性弹出、增量 `mergeNodeOutputs`、`encodeURIComponent` 稀疏边键、`pausedNodes`、通用 carryover 归属不变量（`nodeId ∉ dispatchedNodeIds`）、同轮 `submit` 恢复即时裁剪 `this.data.histories`、`skipNodeQueue` 冻结守卫、`paymentPause` priority 0 合并、SSE 仅发队首扁平 `ClientInteractiveCard`、删除 `isEntry` 白名单。
- [ ] `packages/service/core/workflow/dispatch/interactive/{userSelect.ts,formInput.ts}`：切换一次性 `consumeLeafInterrupt(...)`，删除 `histories.slice(0, -2)`。
- [ ] `packages/service/core/workflow/dispatch/loopRun/runLoopRun.ts` & `packages/service/core/workflow/dispatch/abandoned/runLoop.ts`：本地 Zod Schema + `readNodeState`/`writeNodeState` + 恢复迭代 `forkScope('body')` + 迭代后 `clearScope(bodyScope)` + 后续迭代 `bypass: true`。
- [ ] `packages/service/core/workflow/dispatch/child/runApp.ts`：本地 Zod Schema + `readNodeState`/`writeNodeState` + `forkScope('child')` + `paymentPause` 不覆盖子 `query` + `clearScope()`。
- [ ] `packages/service/core/workflow/dispatch/plugin/run.ts` & `packages/service/core/workflow/dispatch/ai/agent/sub/app/index.ts`：抽取共享 `runPluginWorkflow()`，画布与 Agent 工具统一走 `forkScope('child')` 与 `paymentPause` 入参保护；修复 `dispatchPlugin` 暂停误报错误及计费清零。
- [ ] `packages/service/core/workflow/dispatch/ai/agent/{index.ts,type.ts,adapter/runtime.ts,toolProvider/type.ts,toolProvider/createWorkflowAgentToolProvider.ts}`、`packages/service/core/ai/llm/agentLoop/{domain/interactive.ts,provider/fastAgent/loop/base.ts}` & `packages/service/core/workflow/dispatch/ai/agentLoopCore/{interface/index.ts,application/output/result.ts,adapter/assistantResponses/eventCollector.ts}`：本地 Zod Schema + `queuedPausedTools: Array<{ toolCallId, interrupts }>` + `forkScope(toolCallId)` + `parentToolCallId`；`eventCollector.ts:254` 直接写扁平 `ClientInteractiveCard`；根无出边简单 Agent 跳过 `dag` 序列化。
- [ ] `packages/service/core/workflow/dispatch/ai/toolcall/{index.ts,type.ts,toolCall.ts,hooks/useToolMessages.ts,toolProvider/type.ts,toolProvider/createToolCallToolProvider.ts}` & `packages/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/workflowToolRunner.ts`：本地 Zod Schema（含 `transcript`）+ `forkScope(toolCallId)` + `parentToolCallId`，隔离 `paymentPause` 的 `pre_execute` 路径，恢复不覆盖 `startParams`。
- [ ] `packages/service/core/workflow/dispatch/parallelRun/service.ts`：区分 `paymentPause`（`TeamErrEnum.aiPointsNotEnough`）与业务交互节点。
- [ ] **直接清理记忆通道与死代码**：删除 `packages/service/core/workflow/memory/utils.ts` & `packages/service/core/workflow/dispatch/context/memory.ts` 中的 `WORKFLOW_VARIABLE_CHECKPOINT_PREFIX`、`readVariableCheckpoint`、`createVariableCheckpoint` 与暂停用 `agentLoopMemory`；删除 `packages/service/core/workflow/dispatch/ai/agentLoopCore/adapter/interactive/{ask.ts,child.ts}` 及 `packages/service/core/ai/llm/agentLoop/provider/fastAgent/index.ts` / `packages/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream/eventDispatcher.ts` 中的无操作 `ask`/`ask_resume` 事件；同步更新 `.agents/design/core/workflow/interactive.md`。

### 6.4 入口接入、前端迁移与 `pro/` 配套 PR
- [ ] `projects/app/src/pages/api/v1/chat/completions.ts`、`v2/chat/completions.ts`、`core/chat/chatTest.ts`、`packages/service/core/ai/skill/debugChat/handler.ts`：接入持锁后断点解析与 `WorkflowCheckpointContext`，删除重复的 `getLastInteractiveValue` 样板代码；历史读取接口 `getRecords_v2.ts` / `getPaginationRecords.ts` / `resume.ts` 接入 `reconcilePendingInteractiveCards()`。
- [ ] `projects/app/src/pages/api/core/workflow/debug.ts`、`projects/app/src/pageComponents/app/detail/WorkflowComponents/{debug/workflowDebugSession.tsx,Flow/nodes/render/RenderDebug/NodeDebugResponse.tsx}` & `projects/app/src/web/core/workflow/editor/debug/workflowDebugOverlay.ts`：接入 `DebugCheckpointAdapter`、根层画布优先 + 嵌套层 `debugCheckpoint` 往返与 `NodeDebugResponse.tsx` 扁平卡片提交。
- [ ] `projects/app/src/components/core/chat/ChatContainer/{type.ts,ChatBox/{index.tsx,type.ts,Input/ChatInput.tsx,hooks/useChatGenerate.ts,utils/interactive.ts,utils/resume.ts,utils/agentAsk.ts}}`、`projects/app/src/components/core/chat/components/AIResponseBox/{index.tsx,RenderUserFormInteractive.tsx,RenderUserSelectInteractive.tsx,RenderPaymentPauseInteractive.tsx,WorkflowBuilder/RenderWorkflowBuilderPreview.tsx,WorkflowBuilder/WorkflowBuilderPreviewComposer.tsx}` & `projects/app/src/pageComponents/app/detail/WorkflowComponents/WorkflowBuilder/uiState.ts`：全面切换扁平 `ClientInteractiveCard`（`sourceNodeId` + `interruptId` + `'expired'`/`'cancelled'` 只读态），直接删除旧 `usageId`/`entryNodeIds` 前端回退。
- [ ] **`pro/` 配套 PR**：
  - `pro/admin/src/pages/api/core/chat/chatHome.ts`：接入统一 `preChatRound` + `WorkflowCheckpointService`；
  - `pro/admin/src/service/core/ai/workflowBuilder/{handler.ts,runner.ts,task/entity.ts}`：改用 `checkpoint.usageId`、`attachClientInteractiveCard` 与扁平 `ClientInteractiveCard`，删除 `handler.ts:623-626` `splice`，`task/entity.ts:300-342` 接入 `toClientInteractiveCard()`；
  - `pro/admin/src/pages/api/core/chat/chatAgentHelper/completions.ts` 与 `pro/admin/src/service/core/ai/auxiliaryGeneration/chatAgentHelper/{processor.ts,service.ts,utils.ts}`：历史读取接入 `toClientInteractiveCard()`，切换扁平 `ClientInteractiveCard` + 轻量 `query` 断点；
  - 同步更新主仓 `pro` 子模块指针并跑通 `pro` `typecheck` 与单测。

---

## 7. 测试与验收矩阵

| 测试层级 | 测试文件位置 | 必测场景与断言 |
| --- | --- | --- |
| **DAL Phase 1A 契约测试** | `packages/dal/test/db/repos/workflowCheckpoint/repo.contract.test.ts` + `schema-drift-guard.test.ts` | MongoMemoryReplSet + Phase 1A fail-closed/Hybrid + `explain` 验证：CRUD、`fg_wf_ckpt_one_active_u` 单活约束（含长 1024B `chatId` 与 256B `dataId`）与索引命中、`expiresAt > now` 过滤、`markConsumed` + `reopenConsumed`、`deleteByAiChatItemDataIds`、事务回滚与索引 ≤ 63B 门禁 |
| **安全边界、线兼容与历史净化** | `projects/app/test/pages/api/v1/chat/completions.interactive.test.ts`、`packages/service/test/core/chat/controller.test.ts`、`packages/global/test/core/chat/adapt.test.ts`、`sdk/client` 单测 | ① 入站伪造 `messages[].interactive` 在 `v1`/`v2`/外链/`chatTest`/`pro/chatHome`/`NO_RECORD_HISTORIES` 全被拦截；② 出站 `getRecords_v2`/`getPaginationRecords`/`resume`/SSE（含匿名外链）保持顶层 `type`/`params` 线兼容且零运行态字段；③ `toClientInteractiveCard()` 正确处理多级 `toolChildrenInteractive`（含畸形丢弃）、缺失 `valueType` 老表单、分页 `hasMoreNext`、非尾项旧表单，并投影 `'submitted'` / `'expired'`；④ `chats2GPTMessages` 对 `'expired'`/`'cancelled'` Ask 生成闭合合成工具响应不吞下轮 `Human` |
| **生命周期、读侧对账与软删** | `packages/service/test/core/workflow/checkpoint/service.test.ts`、`packages/service/test/core/chat/saveChat.test.ts` | ① `submit` 完成立即物理删除断点、`ChatItem` 仅留扁平 `ClientInteractiveCard`（10 轮循环表单单文档稳定 KB 级）；② `paymentPause` 恢复干净移除卡片（单/多元素均无崩溃）；③ 抛错保留 `active` 且重试成功；④ Stop 立即删除断点；⑤ 7d TTL 过期或 `query` 完成后经 `reconcilePendingInteractiveCards()` 正确对账为 `'expired'`/`'submitted'` 不锁死 UI，显式传过期 `interruptId` 返回明确 `UserError`；⑥ `softDeleteChatItems` 3 步顺序（删 `C2` 再重开 `C1` 无唯一键冲突）；⑦ 混合 `query` → `submit` 正确刷新 `aiChatItemDataId` |
| **引擎嵌套、并行与边界单测** | `packages/service/test/core/workflow/dispatch/checkpoint/` | ① 3 层嵌套 `Root → LoopRun → AppModule → UserSelect`、`LoopRun` 嵌套 `LoopRun`、`LoopRun` 同迭代内两次暂停（保留 Pause 1 输出）、循环图回连重入同一 `nodeId`（一次性消费不死循环）与 `Root → Agent → Tool(SubApp) → FormInput` 暂停/恢复（`nodeOutputs` 1× 增量、`clearScope` 不误删兄弟分支）；② `WorkflowQueue` 双分支并行命中 `userSelect` + `formInput` 后汇合节点 `J`（含 `skipNodeQueue` 冻结与 carryover 不变量）顺序完成零死锁；③ 同轮 `submit` 恢复后下游 `AIChatNode` 不见未完成历史；④ `fastAgent` `batchToolSize: 5` 并行两工具暂停经 `queuedPausedTools` + 独立 `toolCallId` 作用域依次恢复；⑤ `paymentPause` 同层双节点合并、与 `userSelect` 并存优先、嵌套在子应用/插件/Agent 内走 `pre_execute` 且不以 `"continue"` 覆盖子入参；⑥ 画布 `dispatchRunPlugin` 与 Agent `dispatchPlugin` 暂停恢复及计费正常；⑦ `parallelRun` 遇 `paymentPause` 返回明确欠费错误；⑧ `debug.ts` 根层画布优先 + 嵌套层 `debugCheckpoint` 往返 |
| **`pro/` 与前端回归** | `pro/admin/test/core/ai/workflowBuilder/handler.test.ts`、`pro/admin/test/api/core/chat/chatHome.test.ts`、`pro/admin/test/api/core/chat/chatAgentHelper/completions.test.ts`、`projects/app/test/components/core/chat/ChatContainer/ChatBox/interactive.test.ts` | ① `WorkflowBuilder` 预览确认与版本卡片无 `splice` 正常、历史 `task/entity.ts` 净化回放正常；② `chatAgentHelper` 历史老会话净化正常；③ OpenAI 多轮 `messages` 带 `chatId` 续跑不被历史 `assistant` 文本遮蔽；④ 前端表单回填（含 `fileSelect`）、`modelResponseId` 分组保留、流恢复去重、`'expired'` 只读解锁与 `interruptId` 提交全链路验证 |
| **静态与类型门禁** | 根与受影响 workspace | `pnpm lint:diff`（含 `fastgpt/dal-contract-purity` 与 `privateBoundary.mjs`）、`packages/dal`/`packages/service`/`projects/app`/`pro/admin`/`sdk/client` `typecheck` 全绿 |
