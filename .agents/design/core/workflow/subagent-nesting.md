# FastGPT Agent 嵌套（Sub-Agent）上下文、流式展示与续跑技术方案

> 状态：V6 终稿（2026-12-09，已完成 Round-2 第一性原理架构收敛与全分支去冗余审计；已对齐 `upstream/main` `#8803` `workflow_checkpoints` + `#8799` `chat_item_responses` DAL）
> 基线：`feat/subagent-nesting` → `upstream/main` (`a55425ea69`) + `pro/` (`1f5d1118`)
> 关联文档：[工作流 Agent 节点技术方案](./agent-node.md)、[多数据库适配与领域仓储重构设计](../../common/dal/multi-db-repository-architecture.md)、[Mongo 索引同步策略](../../common/mongo-index-sync-strategy.md)、[对话停止信号设计](../chat/stop.md)

---

## 1. 背景、核心目标与边界

### 1.1 背景与核心痛点

FastGPT 采用 **「Subagent-as-Tool（对话型 `ChatAgent` / 画布 `AgentNode` 通过 `selectedTools` 并发委派子 Agent）+ Workflow DAG 编排」** 架构。前置修复 `#8791`（沙箱嵌套 UI 隔离）、`#8786`（单 Agent Plan 隔离与多步思考切块）与 `#8803`（`workflow_checkpoints` 扁平作用域断点 + `ClientInteractiveCard` + 并发多中断队列）已就绪，剩余 Tool 模式子 Agent 的核心痛点如下：

1. **流式黑盒**：[runApp.ts:56](../../../../packages/service/core/workflow/dispatch/child/runApp.ts#L56) 对 `resourceType === 'tool'` 写死 `forbidStream = true` 且置空 `workflowStreamResponse`，并发调多个子 Agent 时前端只能盲等转圈。
2. **子 Agent `ask_user` 污染主流程 & 无续跑能力**：[runtime.ts:148](../../../../packages/service/core/workflow/dispatch/ai/agent/adapter/runtime.ts#L148) 写死 `askEnabled: true`，子 Agent 触发 `ask_user` 会直接暂停父循环；且子 Agent 每次调用从空历史起步，主 Agent 问完用户后无法从断点续跑同一子 Agent。
3. **跨层耦合与限流缺口**：[runApp.ts](../../../../packages/service/core/workflow/dispatch/child/runApp.ts) 缠绕多处画布/Tool 混排分支；[context/index.ts](../../../../packages/service/core/workflow/dispatch/context/index.ts) 浅拷贝 `maxRunTimes` 导致嵌套扇出额度指数膨胀，[dispatch/index.ts](../../../../packages/service/core/workflow/dispatch/index.ts) 超深静默返空且缺环路检测，[fastAgent/loop/base.ts](../../../../packages/service/core/ai/llm/agentLoop/provider/fastAgent/loop/base.ts) 循环耗尽静默 `done`。

### 1.2 核心设计原则与目标

| 维度 | 目标约定 |
| --- | --- |
| **极简 1-run-1-doc 单表 SSOT** | 严禁往父 `chatitems.value[]` 塞 `displayOnly` 子过程。新建 `@fastgpt/dal` 单域单表 **`chat_subagent_items`**（14 列 / 2 条索引 / 4 个仓储方法，1 轮 1 文档，终态纯追加，含 `status`/`createdAt` 与仅分叉落盘的 `parentRunSeq`，无影子 `invalidatedAt`），父 `tools[]` 仅存 3 字段 `subAgentRef` 指针，一套数据同时支撑 **卡片按轮懒加载** 与 **Claude Code 风格跨轮续跑**。 |
| **单信封零侵入流式路由** | Tool 模式非商业子 Agent 放开流式，通过**单一正交 SSE 信封 `SseResponseEventEnum.subAgentEvent`** 推送 7 种白名单子事件；前端直接复用 `onmessage` / `generatingMessage`（`generatingMessageProps.subAgent`）路由，**零 `onSubAgentMessage` 跨页面回调透传**，在 `useChatGenerate` / `useChatResume` / `PluginRunBox` 顶部精确早退隔离，并自动覆盖 `SkillPreview`、`ChatAgentHelper` 与 `WorkflowBuilder`，零泄露至 `detail=false` OpenAI 接口与 `showRunningStatus=false` 分享页。 |
| **两类 HITL 彻底正交闭环** | ① **`ask_user`**：Tool 模式子 Agent 禁用 `ask_user`（对齐 Claude Code / OpenAI Codex），把问题写入终态回复透回主 Agent，主 Agent 问完后凭 **`resumeAgentId`** 续跑；② **`formInput` / `userSelect` / `paymentPause`**：**任意嵌套深度（含 `A → 子 Agent B → 表单工作流 W`）及并发多表单全部原生复用 `#8803` `workflow_checkpoints`**，暂停态全部步骤留在瞬态 `workflow_checkpoints`，**仅在终态（`completed`/`failed`/`stopped`）一次性落盘 `chat_subagent_items`**，彻底消除半成品行与孤儿行。 |
| **前端零复制复用** | 不造第二套 `<SubAgentExecutionCard>`、不新增第 6 个 React Context。用 CSS 属性 `data-no-sticky-clip` 取代 `StickyHeaderClipContext`，用挂在 `ChatBox/Provider.tsx` `useRef` 上的纯实时 TS `subAgentStreamStore`（`useSyncExternalStore` 按展开卡片 O(1) 订阅）驱动实时流；`SubAgentTracePanel` 直接从既有 `WorkflowRuntimeContext` 读取 `{ sourceTarget, outLinkAuthData, chatId }` 并用 `useRequest`（鉴权作用域 `cacheKey` + `staleTime: -1`）懒加载，主气泡、任意层子 Agent 与 `PluginRunBox` 共用同一纯函数 `applyChatStreamEvent`。 |
| **沙箱（复用 1 容器 + UI 已闭环）** | 物理层零改动（共享 `(根应用, userId)` 单容器，不改商业插件与并发目录结构）；父关子开隐藏顶栏图标已由 `#8791` 闭环（[agent-node.md §6.5](./agent-node.md#65-嵌套沙盒会话归属与根应用-ui-边界)）。 |
| **五表生命周期单一归属** | 所有 5 张聊天表（`chats`、`chatitems`、`chat_item_responses`、`chat_subagent_items`、`workflow_checkpoints`）与 S3 Outbox 的清理与改绑统一收敛至 [packages/service/core/chat/delete.ts](../../../../packages/service/core/chat/delete.ts)，`pro/cron.ts` 直接复用 `deleteChatBatchBySource`。 |

### 1.3 明确非目标（Out of Scope）

- 不改造旧工作流 `aiChat` / `parallelRun` 并发输出混字、不改动工作流画布串联多 Agent 节点的跨轮历史注入规则；
- 不引入 `pinnedVersionId` / `targetAppVersionId` 版本锁定（续跑沿用父工具配置的 `tool.version`，未指定取最新已发布版本）；
- 不修改商业插件既有 `record/emit` 行为（商业插件保持 `forbidStream = true`、不写 `subAgentRef`、不落子表）；
- 暂不针对特定上游模型（如 Kimi `functions.xxx:0`）做 `providerCallId`/`runCallId` 双 ID 解耦，沿用 `toolCallId` + `toolCallPath`；
- 不处理沙箱磁盘文件随消息 Rewind 回滚（与 Claude Code `/rewind` 一致：仅截断对话记忆）。

---

## 2. 架构收敛决策（Round-2 清理掉的过度设计与历史冗余）

1. **1-run-1-doc 终态落盘（砍掉拆行、`itemSeq`、`kind` 三态与暂停分片拼接机）**：子 Agent 实际只在 `executeChildWorkflow` 返回后才写库，拆成 `1+N` 行反而衍生出暂停分片拼接、`kind: 'checkpoint'` 二级索引、4 次串行 DB 查表与前端二次 regroup。改为 **1 轮 = 1 文档**（`{ input: UserChatItemValueItemType[], steps: AIChatItemValueItemType[] }`，与 `MongoChatItem` 1-turn-1-doc 一致），暂停中间态全部留在 `workflow_checkpoints`，终态单次 `insertRun`（显式 `ignoreUndefined: true` 防 BSON `null` 污染），续跑仅需 1 次按 `subSessionId` 读取并直接交由 `adapt.ts` 的 `getCheckpointAwareMessages` 处理 `contextCheckpoint`。
2. **Option A：删除影子软删列 `invalidatedAt`（`MongoChatItem.deleteTime` 单一事实源）**：对齐 `chat_item_responses`，`chat_subagent_items` 不维护影子 `invalidatedAt`、`softDeleteChatItems` 不改子表；续跑时直接按本会话已有轮次的 `rootChatItemDataId` 核查 `MongoChatItem` (`deleteTime: null`) 按因果前缀截断；`GET /api/core/chat/subagent/items` 仅在非写/非日志审计权限（`isOutLink || (!authRes.canWrite && !authRes.app?.permission?.hasReadChatLogPer)`）时核查对应父轮次未软删，保留管理员与 `readChatLog` 对话日志角色查看已删轮次子轨迹的能力，同时将索引 #2 缩为 3 列 `fg_sub_item_root_chat`（彻底消除 OceanBase 冗余列 `root_round_id_hash`）。
3. **6 行 `WeakMap` 取代双锁机制**：跨请求并发已由 [prepare.ts](../../../../packages/service/core/chat/utils/prepare.ts) Redis `generationLease` 保证，极端降级由 `UNIQUE (subSessionId, runSeq)` 兜底；删除 `WorkflowContextData.subSessionLocks` / `runWithSubSessionLock` 与失效的 `itemSeq = 1` 预插入抢占，改用 `sub/app/index.ts` 内 6 行 `WeakMap<WorkflowExecutionBudget, Set<string>>` 对同请求并发重复 `resumeAgentId` 立即返回 `[Sub-agent busy]`，让父模型在下一轮携真实结果重试。
4. **单信封 7 事件瘦身 + `onmessage` 统一路由 + `PluginRunBox` 收敛**：删除 `SubAgentSseEventPayload` 中零消费字段（`parentToolCallId`、`subSessionId`、`runSeq`、`displayOnly`）与无效 `flowNodeStatus`；前端 `fetch.ts` 复用 `SUB_AGENT_INNER_SSE_EVENT_SET` 并直接经既有 `onmessage` 派发 `SseResponseEventEnum.subAgentEvent`（跳过根 `flushAnswerQueue`），避免 `onSubAgentMessage` 在 4 个页面入口透传，在 `useChatGenerate` / `useChatResume` / `PluginRunBox` 顶部精确早退，并顺手将 `PluginRunBox/context.tsx` 重复 SSE reducer 收敛至 `applyChatStreamEvent`。
5. **前端零新增 Context 与纯实时 Store**：用 CSS 属性 `[data-no-sticky-clip]`（仅改 `constants.ts` 3 处样式与 `useStickyHeaderClip.ts` 1 行守卫）删除 `StickyHeaderClipContext` 及 4 个组件的全部侵入改动；用挂在 `ChatBox/Provider.tsx` `useRef` 上的纯实时 TS `subAgentStreamStore`（无手写 HTTP Promise 缓存）+ `useSyncExternalStore` 取代 201 行 `SubAgentStreamProvider`；`SubAgentTracePanel` 通过既有 `WorkflowRuntimeContext` + `useRequest`（鉴权隔离 `cacheKey` + `staleTime: -1`）同时支持 `ChatBox`、`PluginRunBox`、分享页与日志详情；`ProcessingGroup` 复用既有 `RenderProcessingPreview`（0 diff）。
6. **核心控制面、执行内核与生命周期彻底收敛**：删除 `WorkflowRuntimeControl` 遗留字段（`maxRunTimes`、`workflowDispatchDeep`、`isToolCall`）与重复锚点 `WorkflowRootRoundAnchor`；`executeChildWorkflow` 统一 `runChildAppWorkflow`、`runPluginWorkflow`（配合共享 `settlePluginWorkflowResult`）与 `dispatchSubAgentTool`，并将 `sub/subAgent/` 合并为 2 文件 `sub/app/{index.ts, session.ts}`；通用 `agentLoop/` 采用与 `metadata?: unknown` 同构的 opaque `subAgentRef?: unknown` 透传（审核阻断同步清空、`agentLoopCore` 边界通过 `SubAgentToolRefSchema.safeParse` 收窄，彻底消除 `agentLoopCore` 6 文件 WeakMap/双 Map 旁路）；`mergeResumedAssistantValues` 与 `wrapSubAgentToolMessage` 统一下沉至 [packages/global/core/chat/adapt.ts](../../../../packages/global/core/chat/adapt.ts)（删除有害的 `closeDanglingToolCallsForStop`）；`sanitizeVisibleAIResponseValues` 由 [controller.ts](../../../../packages/service/core/chat/controller.ts) 与 `GET /api/core/chat/subagent/items` 共用；删除 `outLink/runtime/service.ts` 死封装 `resetChat`；[packages/service/core/chat/delete.ts](../../../../packages/service/core/chat/delete.ts) 整源清理跳过 `MongoChat.find` 并导出 `deleteChatBatchBySource` 统一主仓与 `pro/cron.ts` 5 表 + S3 批删。

---

## 3. 数据模型与极简单表设计（`@fastgpt/dal` Phase 1A）

### 3.1 父消息轻量指针（3 字段，零 `displayOnly`）

在 [packages/global/core/chat/type.ts](../../../../packages/global/core/chat/type.ts) 的 `ToolModuleResponseItemSchema` 新增唯一可选字段 `subAgentRef`：

```ts
export const SubAgentToolRefSchema = z.object({
  subSessionId: EntityIdStringSchema, // 24-hex EntityId，即对外 resumeAgentId
  runSeq: IntSchema.min(1),           // 本次工具调用对应的单调递增轮次号 (1, 2, 3...)
  status: z.enum(['completed', 'failed', 'stopped'])
});
```

- **持久化总开关**：**`persistSubagent = Boolean(chatId && responseChatItemId) && nodeResponseWriteConfig?.persistToDb !== false && !isSkipSaveChatId(chatId)`**（覆盖空/无状态 `chatId`、`NO_RECORD_HISTORIES`、`workflow/debug.ts` 与 `pro/evaluation`）。
- 仅在终态（`completed`/`failed`/`stopped`）且通过父层内容审核后，将完整轮次单次写入 `chat_subagent_items` 并通过 `toolResponse` SSE 与 [adapt.ts](../../../../packages/global/core/chat/adapt.ts) `mergeResumedAssistantValues` 回填 `subAgentRef`；交互暂停或审核阻断时零子表写入。

### 3.2 极简 1-run-1-doc 单表 `chat_subagent_items`（14 列 / 2 条索引）

领域仓储落位：`packages/dal/db/repos/chatSubagentItem/`（1 目录 = 1 集合，遵循 Phase 1A 规范；OceanBase `utf8mb4_bin` 预备 DDL 同步定稿，无需 `root_round_id_hash`）。

| 字段（Domain / Mongo） | OceanBase 列定义（`utf8mb4_bin`） | 说明 |
| --- | --- | --- |
| `_id` | `_id VARCHAR(24) NOT NULL PRIMARY KEY` | 24-hex `EntityId` |
| `teamId` | `team_id VARCHAR(24) NOT NULL` | 租户隔离（Mongo `ObjectId`） |
| `subSessionId` | `sub_session_id VARCHAR(24) NOT NULL` | 逻辑会话 ID，即 `resumeAgentId`（Mongo `ObjectId`） |
| `targetAppId` | `target_app_id VARCHAR(24) NOT NULL` | 锁定子应用 ID（Mongo `ObjectId`） |
| `rootSourceType` | `root_source_type VARCHAR(32) NOT NULL` | 根会话 `ChatSourceTypeEnum` |
| `rootSourceId` | `root_source_id VARCHAR(24) NOT NULL` | 根会话资源 ID（Mongo `ObjectId`） |
| `rootChatId` | `root_chat_id VARCHAR(1024) NOT NULL` | 根会话 `chatId`（OB 内部加 `root_chat_id_hash CHAR(64) COLLATE ascii_bin`） |
| `rootChatItemDataId` | `root_chat_item_data_id VARCHAR(1024) NOT NULL` | **主时间线锚点（非索引数据列）**：恒填最顶层主会话轮次 `dataId`，用于读时校验父轮次未软删 |
| `runSeq` | `run_seq INT UNSIGNED NOT NULL` | 第几次调用/续跑（`1, 2, 3...`，单调不复用） |
| `parentRunSeq` | `parent_run_seq INT UNSIGNED DEFAULT NULL` | 因果前驱轮次号（首轮及线性续跑 `runSeq - 1` 省略落盘，仅回退分叉时显式持久化，支持分叉连续续跑） |
| `status` | `status VARCHAR(16) NOT NULL` | 本轮终态运行状态（复用共享 `SUB_AGENT_RUN_STATUS_VALUES`：`completed \| failed \| stopped`） |
| `createdAt` | `created_at DATETIME(3) NOT NULL` | 本轮终态落盘时间（写入默认 `new Date()`） |
| `input` | `input JSON NOT NULL` | 本轮用户输入 `UserChatItemValueItemType[]` |
| `steps` | `steps JSON NOT NULL` | 本轮终态完整 AI 步骤 `AIChatItemValueItemType[]` |

**Phase 1B OceanBase 预备 DDL（无 `root_round_id_hash`、无 `invalidated_at`、无 `kind`/`item_seq`）**：

```sql
CREATE TABLE IF NOT EXISTS chat_subagent_items (
  _id VARCHAR(24) NOT NULL PRIMARY KEY,
  team_id VARCHAR(24) NOT NULL,
  sub_session_id VARCHAR(24) NOT NULL,
  target_app_id VARCHAR(24) NOT NULL,
  root_source_type VARCHAR(32) NOT NULL,
  root_source_id VARCHAR(24) NOT NULL,
  root_chat_id VARCHAR(1024) NOT NULL,
  root_chat_id_hash CHAR(64) COLLATE ascii_bin NOT NULL,
  root_chat_item_data_id VARCHAR(1024) NOT NULL,
  run_seq INT UNSIGNED NOT NULL,
  parent_run_seq INT UNSIGNED DEFAULT NULL,
  status VARCHAR(16) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  input JSON NOT NULL,
  steps JSON NOT NULL,
  UNIQUE KEY fg_sub_item_session_run (sub_session_id, run_seq),
  KEY fg_sub_item_root_chat (root_source_type, root_source_id, root_chat_id_hash)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
```

**索引（仅 2 条二级索引，`<= 63B`，Mongo 与 OB 100% 同构）**：

| 索引名 | Mongo Key | OceanBase Key | 用途 |
| --- | --- | --- | --- |
| `fg_sub_item_session_run` (**UNIQUE**) | `{ subSessionId: 1, runSeq: 1 }` | `UNIQUE (sub_session_id, run_seq)` | 终态写入防并发冲突（`DbUniqueConflictError`）、单轮精确懒加载与按 `runSeq` 保序全量拉取 |
| `fg_sub_item_root_chat` | `{ rootSourceType: 1, rootSourceId: 1, rootChatId: 1 }` | `(root_source_type, root_source_id, root_chat_id_hash)` | 整源/批删、Pro Cron 清理与外链重置改绑（`A→B→C` 全层共享根会话键，单条非递归操作） |

**最小 4 方法仓储契约（命名与 `ChatItemResponseRepository` 完全对齐）**：
- `insertRun({ run, tx })`：纯追加写入单轮文档，原生驱动传 `ignoreUndefined: true`，唯一键 `11000` 映射 `DbUniqueConflictError`；
- `findRunsBySubSession({ teamId, rootSourceType, rootSourceId, rootChatId, subSessionId, runSeq?, tx, useReadReplica })`：强制五元组 + `subSessionId` 阻断 IDOR；传 `runSeq` 时精确单轮查询（Fail-Fast），省略时按 `{ runSeq: 1 }` 返回全部轮次；
- `deleteBySource({ sourceType, sourceId, chatIds?, timeoutMs?, tx })`：复用 `MongoRepositoryBase.txOpts` 可选超时校验与 `deleteManyByInChunks`，省略 `chatIds` 整源删除，传空数组严格 no-op；
- `rebindChatId({ sourceType, sourceId, oldChatId, newChatId, tx })`：原子改绑历史子 Agent 记录的 `rootChatId`。

### 3.3 五表生命周期统一收口与懒加载 API 契约

1. **统一收口至 [packages/service/core/chat/delete.ts](../../../../packages/service/core/chat/delete.ts)**（已对接 `#8799` `ChatItemResponseRepoToken` 与 `#8803` `workflowCheckpointService`）：
   - `softDeleteChatItems`：遵循 Option A，不写入 `chat_subagent_items`（`MongoChatItem.deleteTime` 为唯一事实源）；
   - `deleteChatBatchBySource`：统一封装 `deleteChildrenInTx`（默认 `true`：每 100 条同事务原子删除 5 表 + S3 Outbox；`false`：面向海量过期清理，先按 2000 条/批在事务外带重试与 `timeoutMs` 清理 3 张子表，再每 100 条同事务删 `MongoChat`、`workflow_checkpoints` 并登记 S3 Outbox），同时被 `deleteChatResourcesBySource` 与 [pro/cron.ts](../../../../pro/admin/src/service/support/wallet/sub/cron.ts) 复用；
   - `rebindChatId`：单事务原子改绑 `MongoChat`、`MongoChatItem`、`chat_item_responses`、`chat_subagent_items` 并删除旧会话的 `workflow_checkpoints`；[outLink/runtime/service.ts](../../../../packages/service/support/outLink/runtime/service.ts) 直接调用 `rebindChatId`（删除死封装 `resetChat`）。
2. **读时因果链校验（Option A）**：续跑时 1 次 `findRunsBySubSession` 读取该 `subSessionId` 全部轮次，按去重后的 `rootChatItemDataId` 批量核查父 `MongoChatItem` (`deleteTime: null`)，并沿 `parentRunSeq`（缺省按前驱兜底）校验整条祖先链有效性：回退删掉旧分支后从有效前缀分叉续跑的新分支凭 `parentRunSeq` 可连续恢复，而旧线性分支下游因前驱失效仍严格截断；首轮已删则拒绝续跑。
3. **懒加载 API（`GET /api/core/chat/subagent/items`）**：
   - 入参 `GetSubAgentItemsQueryRawSchema` 复用 `createOutLinkChatTargetQuerySchema` + `transformChatAuthTargetInput`，必填 `chatId`、`subSessionId`、`runSeq`（移除 `includeDeleted`），导出 `GetSubAgentItemsQueryType = z.infer<typeof GetSubAgentItemsQueryRawSchema>`（与 `GetResDataQueryType` 对齐）；
   - 出参 `GetSubAgentItemsResponseSchema = z.array(AIChatItemValueSchema)`，与实时 SSE 完全同构；
   - 鉴权复用 `authChatTargetCrud`：`isOutLink && !authRes.showRunningStatus` 直接返 `[]`；外链或既无 `canWrite` 又无 `authRes.app?.permission?.hasReadChatLogPer` 时核查目标轮次 `rootChatItemDataId` 对应的父 `MongoChatItem` 未软删（写权限与 `readChatLog` 对话日志角色允许回看已删轮次）；复用 [controller.ts](../../../../packages/service/core/chat/controller.ts) `sanitizeVisibleAIResponseValues` 裁剪 `inputContext`、`tool.internalOnly` 敏感参数/响应与 `tool.content` 图片并按 `!hideInUI && hasVisibleAIChatValueContent` 服务端过滤不可见步骤（`contextCheckpoint`/`userMessage`）；`!authRes.showCite` 调用 `removeAIResponseCite` 脱敏。

---

## 4. 流式协议、纯净运行时、CC 续跑与 `workflow_checkpoints` 衔接

### 4.1 单一正交 SSE 信封 `SseResponseEventEnum.subAgentEvent`

在 [constants.ts](../../../../packages/global/core/workflow/runtime/constants.ts) 与 [sse.ts](../../../../packages/global/core/workflow/runtime/sse.ts) 新增 1 个信封事件（原 17 种事件 0 改动）：

```ts
export type SubAgentInnerSsePayloadMap = {
  [SseResponseEventEnum.answer]: WorkflowAnswerChunk;
  [SseResponseEventEnum.fastAnswer]: WorkflowAnswerChunk;
  [SseResponseEventEnum.toolCall]: { tool: ToolModuleResponseItemType };
  [SseResponseEventEnum.toolParams]: { tool: WorkflowToolDeltaType };
  [SseResponseEventEnum.toolResponse]: { tool: WorkflowToolDeltaType };
  [SseResponseEventEnum.plan]: { plan: AgentPlanType };
  [SseResponseEventEnum.skillCall]: { skill: SkillModuleResponseItemType };
};

export type SubAgentInnerSseEventEnum = keyof SubAgentInnerSsePayloadMap;

export type SubAgentSseEventPayload<
  E extends SubAgentInnerSseEventEnum = SubAgentInnerSseEventEnum
> = {
  toolCallPath: string[];   // ['call_B'] 或 ['call_B', 'call_C']
  event: E;
  responseValueId?: string;
  data: SubAgentInnerSsePayloadMap[E];
};
```

- [dispatch/utils/index.ts](../../../../packages/service/core/workflow/dispatch/utils/index.ts)：`!detail` 自动丢弃（0 行）；`!showNodeStatus` 仅在 `statusEvent` 加 1 行 `[SseResponseEventEnum.subAgentEvent]: 1`。
- `createSubAgentStreamScope`（[dispatch/ai/agent/sub/app/index.ts](../../../../packages/service/core/workflow/dispatch/ai/agent/sub/app/index.ts)）：7 事件严格白名单（无 `flowNodeStatus`、无 `displayOnly`）+ 内层 `subAgentEvent` 扁平透传不套壳 + 子 `nodeResponseSink` 显式 `emit: false`（保 `record: true` 且阻断 `flowNodeResponse` 绕过脱敏）+ `finally` 闭合 `closed` 闸门。

> **观察项（暂不提前优化）**：[streamResume.ts](../../../../packages/dal/redis/lease/chat/streamResume.ts) 每条 SSE chunk 串行 `EVAL XADD`，待联调 5 路并发子流后如实测出现 `flushResume()` 阻塞或触发 Redis 50% 内存熔断，再按 **50ms micro-batch + `XADD MAXLEN ~ 4000`** 专项补齐。

### 4.2 纯内核 `executeChildWorkflow` + `sub/app/{index,session}.ts` + `workflow_checkpoints` 无缝衔接

1. **下沉纯内核 `executeChildWorkflow`**（留驻 [child/runApp.ts](../../../../packages/service/core/workflow/dispatch/child/runApp.ts)，0 `isTool` 分支），内聚子断点恢复/派生/落盘、子记忆派生、`runtimeSummary` 与 3 个扩展钩子（`childRunningAppInfo`/`externalProviderTmbId`、`extraFiles` + `prepareExecution`、`getCheckpointExtraState`），统一驱动 `runChildAppWorkflow`、[plugin/run.ts](../../../../packages/service/core/workflow/dispatch/plugin/run.ts) `runPluginWorkflow`（配合共享 `settlePluginWorkflowResult`）与 [sub/app/index.ts](../../../../packages/service/core/workflow/dispatch/ai/agent/sub/app/index.ts) `dispatchSubAgentTool`。
2. **两类 HITL 与 `workflow_checkpoints` 无缝协同（终态单次写）**：
   - **`ask_user`**：[agent/adapter/runtime.ts](../../../../packages/service/core/workflow/dispatch/ai/agent/adapter/runtime.ts) 改为 `askEnabled: !isInsideToolCall(workflowContext.runtimeControl)`，并经 `systemPromptExtension` 注入子 Agent 终态回报契约；画布 `appModule(chatAgent)` 仍保留 `ask_user`。
   - **任意深度 `formInput` / `userSelect` / `paymentPause`（含 `A → 子 Agent B → 表单工作流 W` 与并发 `[W1, W2]`）**：
     - `dispatchSubAgentTool` 通过 `executeChildWorkflow` 透传 `childCheckpointContext = parentCheckpointContext?.forkScope('child')` 与 `getCheckpointExtraState`；
     - **暂停时**：**完全不写入 `chat_subagent_items`**，暂停态全部已积累步骤与上下文均随 `SubAgentCheckpointState` 保存在瞬态 `workflow_checkpoints`；
     - **用户提交恢复时**：沿同一 `(subSessionId, runSeq)` 续跑完剩余步骤，统一调用 [adapt.ts](../../../../packages/global/core/chat/adapt.ts) 纯函数 `mergeResumedAssistantValues`（同时合并 `tools[]` 与 `toolResponses[]`、零 `undefined` 键写回、自动执行 `compactAssistantPlanSnapshots`），到达终态（`completed`/`failed`/`stopped`）时一次性调用 `insertRun` 写入完整文档，并回填 `subAgentRef`（[saveChat.ts](../../../../packages/service/core/chat/saveChat.ts) `updateInteractiveChat` 共用同一函数）；
     - **用户取消/放弃表单时**：`workflow_checkpoints` 清理或过期，`chat_subagent_items` 零半成品行与孤儿行；Stop 中断不人为修补半截未确认工具（`adapt.ts` 重放天然跳过无字符串 `response` 的残缺 `tool_calls`，已执行/挂起工具由 `fastAgent/loop/base.ts` 原生闭合）。
3. **`resumeAgentId`、6 行 `WeakMap` 并发保护与压缩免疫投影**：
   - 仅 `app.type === AppTypeEnum.chatAgent` 工具暴露可选入参 `resumeAgentId?: string`；
   - 同请求并发重复调用同一 `resumeAgentId` 通过 `sub/app/index.ts` 内 6 行 `WeakMap<WorkflowExecutionBudget, Set<string>>` 立即返回 `[Sub-agent busy]`（跨请求由 `prepare.ts` Redis `generationLease` 与唯一索引 `fg_sub_item_session_run` 兜底）；
   - 续跑历史由 4 行 `.flatMap` 直接拼接 `[Human(run.input), AI(run.steps)]`，上下文压缩截断 100% 复用 `adapt.ts` 的 `getCheckpointAwareMessages`；
   - **`tool.response` 永远纯净**；共用纯函数 `wrapSubAgentToolMessage(content, subAgentRef)`（内联导出自 [packages/global/core/chat/adapt.ts](../../../../packages/global/core/chat/adapt.ts)），经 `AgentLoopToolExecutionResult.formatModelResponse` 在 `compressToolResponse` **之后**包装 `<subagent_result agent_id="..." status="..." run_seq="...">`；`agentLoop/` 沿用与 `metadata?: unknown` 同构的 opaque `subAgentRef?: unknown` 透传（审核阻断同步清空，`eventCollector`/`eventDispatcher` 入口 `SubAgentToolRefSchema.safeParse` 收窄，不引入 chat 域依赖）。
4. **`WorkflowRuntimeControl` 彻底收敛（移除过度设计的独立子 Agent 深度/次数硬上限）**：
   - 删除遗留 `maxRunTimes`、`workflowDispatchDeep`、`isToolCall` 与重复的 `WorkflowRootRoundAnchor`；
   - 仅保留不可变 `callStack` + 请求级共享 `budget: { remainingSteps }`，派生 `isRootWorkflow`、`getWorkflowDepth`、`isInsideToolCall`、`hasAppCycle`，统一覆盖 `runApp`、`plugin/run`、`loopRun`、`parallelRun`、`toolCall`；
   - **暂不引入独立的 `MAX_SUBAGENT_DEPTH` 与 `DEFAULT_MAX_SUBAGENT_CALLS`**：硬编码 3 层深度上限与 30 次调用额度属于过度设计，既与全局防线重叠，也容易误伤合法的多层跨 App/插件编排（如 `App → SubAgent → Plugin → SubWorkflow`）。改为由以下三条统一防线兜底：① `hasAppCycle` 精确阻断直接/间接跨 App 环路（含 `App → Plugin → App`）；② 请求级共享引用的 `budget.remainingSteps`（来源 `performance.workflow.maxRunTimes`）统一兜底全链路节点与 AgentLoop 步数，已根治旧版浅拷贝导致的扇出额度膨胀；③ 全局 `getWorkflowDepth > 20` 显式报错兜底超深栈。
   - **已知边界说明**：在无环超深链（如 5+ 层合法不同 App 串联）或极高扇出场景下，可能产生更长的端到端延迟、较深的前端嵌套卡片缩进与更大的 `workflow_checkpoints` 体积；后续若实际业务触发相关瓶颈，再按需收紧阈值或开放为可配置项。
5. **清理 `#8791` `displayOnly` 漏网标记**：将 `displayOnly: true` 从 [createEventStream.ts](../../../../packages/service/core/workflow/dispatch/ai/agentLoopCore/adapter/eventStream/createEventStream.ts) 移回唯一共享父流的旧 `ToolCall` 层 [createToolCallToolProvider.ts](../../../../packages/service/core/workflow/dispatch/ai/toolcall/toolProvider/createToolCallToolProvider.ts)。

---

## 5. 前端复用渲染与统一流式架构（~220 行净增量）

1. **CSS 驱动解耦吸顶裁剪（零 React Context）**：
   - 在嵌套 `SubAgentTracePanel` 外层 `<Box data-no-sticky-clip>` 标注属性；
   - 在 [AIResponseBox/constants.ts](../../../../projects/app/src/components/core/chat/components/AIResponseBox/constants.ts) 3 处 SSOT 样式常数添加 `'[data-no-sticky-clip] &'` 覆写（`position: static` 等），[useStickyHeaderClip.ts](../../../../projects/app/src/components/core/chat/components/AIResponseBox/useStickyHeaderClip.ts) 加 1 行 `item.closest('[data-no-sticky-clip]')` 守卫；彻底删除 `StickyHeaderClipContext` 及 4 个组件的全部侵入改动。
2. **纯实时 TS `subAgentStreamStore` + `WorkflowRuntimeContext` + `useRequest`（零新增 Context、零 20Hz 无关重渲染）**：
   - 用 ~45 行纯实时 TS `createSubAgentStreamStore()` 仅管理 `liveValuesByPath` 与 `listenersByPath`（无手写 HTTP Promise 缓存与 `resetVersion`）；
   - 在 `ChatBox/Provider.tsx` 通过 `useRef` 持有唯一稳定实例并暴露在既有 `ChatBoxContext`（随会话切换与 `restartChat` 重置）；
   - 仅在已展开的 `SubAgentTracePanel` 内用 `useSyncExternalStore` 订阅自身 `toolPathKey`（原始字符串替代 `string[]` 保持 `React.memo(RenderTool)` 有效）；
   - `SubAgentTracePanel.tsx` 从既有 `WorkflowRuntimeContext` 读取 `{ sourceTarget, outLinkAuthData, chatId }`（同步覆盖 `ChatBox`、`PluginRunBox`、分享页与日志详情），使用 `@fastgpt/web/hooks/useRequest`（鉴权隔离 `cacheKey` + `staleTime: -1`）调用 `GET /api/core/chat/subagent/items`（服务端已完成脱敏与可见性过滤），直接交给 `renderSubValues`（复用 `AIResponseBox`）。
3. **统一流式 Reducer + `onmessage` 路由 + `PluginRunBox` 收敛**：
   - 抽出纯函数 `applyChatStreamEvent(values, message)` 至 `ChatBox/utils/streamValues.ts`，主气泡、任意层子流、`PluginRunBox/context.tsx` 与懒加载历史 100% 共用 `AIChatItemValueItemType[]`；
   - [fetch.ts](../../../../projects/app/src/web/common/api/fetch.ts) 复用 `SUB_AGENT_INNER_SSE_EVENT_SET`，将 `SseResponseEventEnum.subAgentEvent` 直接经既有 `onmessage`（`generatingMessageProps.subAgent`）派发（不触发根 `flushAnswerQueue`），4 个页面入口零改动；`useChatGenerate`、`useChatResume` 与 `PluginRunBox/context.tsx` 各自精确拦截早退；
   - `ProcessingGroup.tsx` `useMemo` 组装 `previewValue` 直接传入未改动的 `RenderProcessingPreview.tsx`（0 diff）。

---

## 6. 实施清单（1 个主仓 PR + 1 个 `pro/` PR）

### M0：前置依赖（已完成）
- [x] **M0.1** `#8791` 沙箱顶栏图标与嵌套摘要隔离
- [x] **M0.2** `#8786` `agentLoopCore` 单 Agent 流式/Plan 原生修复
- [x] **M0.3** `#8803` + `pro#1385` `workflow_checkpoints` 扁平作用域断点 + `ClientInteractiveCard` + 并发多中断队列

### 主仓 PR（`feat/subagent-nesting`，3 个分层 Commit）

- [x] **Commit 1：契约 + 1-run-1-doc 单表 DAL + 五表生命周期收口**
  - `packages/global`：3 字段 `SubAgentToolRefSchema`（3 值终态 `completed|failed|stopped`）、7 事件 `SubAgentSseEventPayload`、`adapt.ts` 内联 `wrapSubAgentToolMessage` 与 `mergeResumedAssistantValues`、`GET /api/core/chat/subagent/items`（必填 `runSeq`，返回 `AIChatItemValueItemType[]`）。
  - `packages/dal/db/repos/chatSubagentItem/`：14 列（含 `status`、`createdAt` 与稀疏分叉 `parentRunSeq`）/ 2 索引 / 4 方法 Phase 1A 仓储（`insertRun` 显式 `ignoreUndefined: true`）、`MongoRepositoryBase.txOpts` 内联可选超时校验、完整契约测试。
  - `packages/service/core/chat/delete.ts` + `packages/service/support/outLink/runtime/service.ts`：Option A 生命周期收口、整源快路径跳过 `MongoChat.find`、导出 `deleteChatBatchBySource`、删除 `resetChat` 死封装。
- [x] **Commit 2：纯净运行时 + 统一 `executeChildWorkflow` + 2 文件 `sub/app/` + 脱敏 API**
  - `WorkflowRuntimeControl` 彻底收敛（删 `maxRunTimes`/`workflowDispatchDeep`/`isToolCall` 与 `WorkflowRootRoundAnchor`，不设多余的独立子 Agent 深度/次数硬上限）；`child/runApp.ts` 纯内核 `executeChildWorkflow` 统一驱动 `runChildAppWorkflow`、`plugin/run.ts`（`runPluginWorkflow` + `settlePluginWorkflowResult`）与 `sub/app/{index,session}.ts`（1-run-1-doc 终态落盘、6 行 `WeakMap` 并发保护、删除 `closeDanglingToolCallsForStop` 与死 `getSystemToolDetail`）；`agentLoop/` 透传 opaque `subAgentRef?: unknown`（审核阻断同步清空，`eventCollector`/`eventDispatcher` `safeParse` 收窄）；`saveChat.ts` 复用 `mergeResumedAssistantValues`；`controller.ts` 抽出 `sanitizeVisibleAIResponseValues` 与 `GET /api/core/chat/subagent/items` 共用。
- [x] **Commit 3：CSS `data-no-sticky-clip` + 纯实时 `subAgentStreamStore` + `onmessage` 路由 + `PluginRunBox` 收敛**
  - `fetch.ts` 经 `onmessage` 派发 `subAgentEvent` 并复用 `SUB_AGENT_INNER_SSE_EVENT_SET`（4 个页面入口 0 diff）、`streamValues.ts`（含交互恢复按 `tool.id` 原位去重）、`PluginRunBox/context.tsx` 收敛、纯实时 `subAgentStreamStore`、`SubAgentTracePanel` 经 `WorkflowRuntimeContext` + 鉴权作用域 `useRequest` 懒加载、`constants.ts`/`useStickyHeaderClip.ts`、`AIResponseBox`/`RenderTool`/`ProcessingGroup`（`RenderProcessingPreview.tsx` 0 diff）+ 6 语种 `chat.json` + 前端单测。

### 配套 `pro/` PR
- [x] `pro/admin/src/service/support/wallet/sub/cron.ts`：`cleanExpiredChatHistories` 直接调用主仓 `deleteChatBatchBySource({ ..., deleteChildrenInTx: false })`，删除重复的 2000/100 批删与 S3 Outbox 逻辑。

### 后续观察项（待联调实测后按需补齐）
- [ ] **Redis `StreamResumeCache` 压测观察**：若 5 路并发子流在实测中引发 `flushResume()` 阻塞租约释放、Stop 变慢或触发 Redis 50% 内存熔断，再为 `packages/dal/redis/lease/chat/streamResume.ts` 补 50ms micro-batch 与 `XADD MAXLEN ~ 4000`。
