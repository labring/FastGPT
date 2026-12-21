# 交互节点开发指南

## 概述

FastGPT 工作流支持多种交互类型，允许工作流在执行过程中挂起并等待用户输入或确认，随后精准恢复执行。

当前架构遵循**展示态与运行态彻底解耦**的设计原则：

- **客户端展示态（`ClientInteractiveCard`）**：扁平结构，仅包含顶层 `type`、`params` 与极简控制元数据（`interruptId`、`status: 'pending' | 'submitted' | 'expired'`），写入 SSE `event=interactive` 与历史记录 API，**不包含任何工作流运行态字段或嵌套包装**；为兼容旧版自建历史前端，`userInput` 卡片在客户端出站/读边界会按 `status !== 'pending'` 自动派生已弃用的只读兼容字段 `params.submitted: true`（数据库不双写）。服务端 `ChatItem.value[].interactive` 持久化内部超集 `PersistedInteractiveCard`（不含 `params.submitted`，仅多一个内部可选 `parentToolCallId` 供 `chats2GPTMessages` 区分直调 Ask 与子工具 Ask，出站时自动剥离）。
- **服务端检查点（`chat_checkpoints`）**：独立持久化集合（Phase 1A 随未迁出的 `chats`/`chatitems` 统一落 MongoDB，待会话表迁移时再同步补充 Phase 1B OceanBase 实现），以扁平路径索引 `scopes[scopePath]` 保存各层 DAG 游标（`DagCursor`）与容器私有状态（`nodeState`），同时保存待处理中断队列 `pendingInterrupts`；仅在会话存在活跃未完成交互时保留单条记录（由唯一索引 `fg_chat_ckpt_chat_u` 保证同一会话至多 1 条），无 TTL 索引、无 `consumed` 态，在交互完成（`submit` / `query`）、用户停止生成、消息软删回滚或会话级联清理时直接物理删除。

## 现有交互类型

叶子交互载荷统一收敛为 `InteractivePromptPayload`（已彻底移除旧版 `childrenInteractive`、`loopInteractive`、`toolInteractive` 等嵌套包装类型）：

1. **`userSelect`** — 用户选择节点（单选，支持静态与动态引用选项；`continuationMode = 'submit'`）
2. **`userInput`** — 表单输入节点（多字段表单，支持动态选项、文件与密码字段；`continuationMode = 'submit'`）
3. **`paymentPause`** — 欠费暂停交互（`priority = 0` 最高优先级，`entryMode = 'pre_execute'`；`continuationMode = 'submit'`）
4. **`agentAsk`** — Agent 工具追问交互（用户作为新一轮提问答复；`continuationMode = 'query'`）
5. **`workflowBuilderPreview`** — Workflow Builder 预览确认交互（专用入口载荷）

> 无论交互发生在顶层工作流、子流程（App/Plugin）、循环（Loop）还是 ToolCall / Agent 内部，客户端收到的永远是扁平的 `ClientInteractiveCard`；嵌套恢复上下文全部记录在服务端 `chat_checkpoints.scopes[scopePath]` 中。

## 核心架构与文件布局

### 1. 全局契约（`packages/global`）

| 文件 | 职责 |
| --- | --- |
| `packages/global/core/workflow/template/system/interactive/type.ts` | 定义 `InteractiveCardStatus`（`pending \| submitted \| expired`）、`InteractiveContinuationMode`（`submit \| query`，服务端按 `type` 静态派生）、`UserInputFormItemSchema`（运行期展示字段）与 `FormInputConfigItemSchema`（画布节点配置字段）、各叶子交互 Schema、`InteractivePromptPayloadSchema`、`ClientInteractiveCardSchema` 与内部 `PersistedInteractiveCardSchema` |
| `packages/global/core/workflow/checkpoint/type.ts` | 定义服务端扁平检查点模型：`SparseEdgeStateMap`、`PausedNodeCursor`（`pre_execute \| mid_node`）、`DagCursor`、`ScopeCheckpoint`、`PendingInterruptEntry`、`DebugCheckpoint` |
| `packages/global/core/workflow/checkpoint/utils.ts` | 提供检查点边键与作用域路径编码纯函数：`encodeEdgeStateKey`、`encodeScopeSegment` |
| `packages/global/core/workflow/runtime/utils.ts` | 提供 `attachClientInteractiveCard`、`isAskInteractive`、`isAgentAskInteractive` 等纯交互卡片辅助函数 |

### 2. 双引擎 DAL 与服务层（`packages/dal` & `packages/service`）

| 文件 | 职责 |
| --- | --- |
| `packages/dal/db/repos/chatCheckpoint/` | `chat_checkpoints` Phase 1A DAL 仓储（MongoDB 实现，单唯一索引 `fg_chat_ckpt_chat_u`），提供按会话单活断点读写（`findByChat` / `upsertByChat`）及按会话/批量会话/应用源物理删除（`deleteByChat` / `deleteByChats` / `deleteBySource`） |
| `packages/service/core/workflow/checkpoint/service.ts` | `ChatCheckpointService`：对外封装断点解析（`resolveForResume`）、挂起落库（`saveSuspendedCheckpoint`）与各级联物理删除 |
| `packages/service/core/workflow/checkpoint/context.ts` & `type.ts` | `WorkflowCheckpointContext`：挂载于 `WorkflowContextData`，提供作用域派生 `forkScope`、一次性读写 `readDagCursor` / `writeDagCursor` / `readNodeState` / `writeNodeState`、一次性叶子消费 `consumeLeafInterrupt`、分支清理 `clearScope` 与快照导出 `snapshotScopes` |
| `packages/service/core/chat/utils/prepare.ts` | `preChatRound`：在每轮会话开始前加载活跃断点并校验可选 `interruptId`，按交互类型派生的 `continuationMode` 决定复用最新 AI 消息（`submit`）或新建轮次（`query`） |
| `packages/service/core/chat/interactiveCard.ts` | `toClientInteractiveCard`、`normalizeChatItemsInteractive`、`stripInternalInteractiveFields` 与 `buildTailInteractiveSealPatches`：负责存量旧嵌套卡片只读展开投影、尾部旧卡定格补丁生成、出站剥离内部 `parentToolCallId` 以及为非 `pending` 的 `userInput` 派生只读兼容字段 `params.submitted: true` |
| `packages/service/core/workflow/dispatch/utils/index.ts` | `getInteractiveChainStartIndex` 与 `removeUnfinishedInteractiveHistories`：按扁平交互卡片识别并裁剪未闭环交互历史链 |
| `packages/service/core/chat/saveChat.ts` & `delete.ts` | 写侧统一收口卡片状态与 `chat_checkpoints` 生命周期：正常完成标记 `submitted` 并删断点；`stopped` 或 `softDeleteChatItems` 回滚时删断点并将末尾未闭环卡片置为 `expired` |

### 3. 运行期暂停与恢复流转

```mermaid
flowchart LR
  A["叶子节点/容器挂起"] --> B["WorkflowQueue 写入 DagCursor 与 PendingInterruptEntry"]
  B --> C["ChatCheckpointService 保存扁平 scopes 到 chat_checkpoints"]
  C --> D["SSE 下发 ClientInteractiveCard，ChatItem 落库 PersistedInteractiveCard"]
  D --> E["下轮请求 preChatRound 解析活跃 checkpoint 与 interruptId"]
  E --> F["dispatchWorkFlow 注入 WorkflowCheckpointContext 沿 scopePath 精准恢复"]
  F --> G["叶子节点 consumeLeafInterrupt 一次性消费后继续执行，结束时物理删除 checkpoint"]
```

## 开发新叶子交互节点的步骤

### 步骤 1：定义展示载荷 Schema

**文件**：`packages/global/core/workflow/template/system/interactive/type.ts`

定义仅包含展示字段的 Zod Schema，并加入 `InteractivePromptPayloadSchema` 与 `ClientInteractiveCardSchema`（自动附加 `ClientInteractiveCardMetaShape` 扁平元数据）：

```typescript
export const YourInteractiveSchema = z.object({
  type: z.literal('yourNodeType'),
  params: z.object({
    description: z.preprocess((value) => value ?? '', z.string()),
    yourInputField: z.array(YourInputItemSchema)
  })
});
export type YourInteractive = z.infer<typeof YourInteractiveSchema>;

// 加入 InteractivePromptPayloadSchema、ClientInteractiveCardSchema 与 PersistedInteractiveCardSchema：
// YourInteractiveSchema.extend(ClientInteractiveCardMetaShape)
```

> 严禁向持久化 `params` 中写入 `submitted`、`continue` 等与顶层 `status` 重复的布尔标记，或 `entryNodeIds`、`memoryEdges`、`nodeOutputs`、`skipNodeQueue` 等引擎运行态字段；所有运行态均由框架自动写入 `chat_checkpoints`（历史兼容仅限 `userInput` 在客户端出站边界只读派生 `params.submitted: true`）。同时注意对 `description` 这类持久化字符串字段做好 `null` 兜底预处理（与 `userSelect` / `userInput` / `paymentPause` 保持一致），避免 Mongo Mixed 历史 `null` 值导致整张卡片校验失败被过滤。

### 步骤 2：定义节点枚举与模板（如为独立画布节点）

- 枚举：`packages/global/core/workflow/node/constant.ts`（`FlowNodeTypeEnum`）
- 模板：`packages/global/core/workflow/template/system/interactive/yourNode.ts`（设置 `templateType: FlowNodeTemplateTypeEnum.interactive`，需要被工具调用时设置 `isTool: true`）
- 编辑器节点组件：`projects/app/src/pageComponents/app/detail/WorkflowComponents/Flow/nodes/`

### 步骤 3：编写节点调度逻辑

**文件**：`packages/service/core/workflow/dispatch/interactive/yourNode.ts`

通过 `getWorkflowContext().checkpointContext?.consumeLeafInterrupt(...)` 严格一次性判断是否处于本次恢复目标，**无需再依赖旧版 `node.isEntry` 白名单或 `lastInteractive`，也无需手动裁剪 `histories.slice(0, -2)`**：

```typescript
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { getWorkflowContext } from '../context';

export const dispatchYourNode = async (props: Props): Promise<YourNodeResponse> => {
  const { node, params, query } = props;

  // 严格一次性消费当前作用域中断；首次进入、循环回连或后续迭代均返回 undefined 并正常暂停。
  const consumedInterrupt = getWorkflowContext().checkpointContext?.consumeLeafInterrupt(
    'yourNodeType',
    node.nodeId
  );

  if (!consumedInterrupt) {
    // 第一阶段：校验/内容审查后返回纯展示交互载荷
    return {
      [DispatchNodeResponseKeyEnum.interactive]: {
        type: 'yourNodeType',
        params: {
          description: params.description ?? '',
          yourInputField: params.yourInputField
        }
      }
    };
  }

  // 第二阶段：解析用户本次提交的 query 并向下游输出
  const { text } = chatValue2RuntimePrompt(query);
  const parsed = parseUserSubmission(text);

  return {
    data: {
      [NodeOutputKeyEnum.yourResult]: parsed
    },
    [DispatchNodeResponseKeyEnum.toolResponse]: parsed,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      yourResult: parsed
    }
  };
};
```

> 如果新增了 `consumeLeafInterrupt` 的叶子类型，同步扩展 `packages/service/core/workflow/checkpoint/type.ts` 中 `consumeLeafInterrupt` 的 `expectedType` 联合类型；随后在 `packages/service/core/workflow/dispatch/constants.ts` 的 `callbackMap` 注册调度器。

### 步骤 4：处理会话续跑与落库写回

- **确定 `continuationMode`**：
  - `'submit'`（如 `userSelect`、`userInput`、`paymentPause`）：用户提交后走 `updateInteractiveChat`，原位合并更新最新 AI 消息的卡片 `status: 'submitted'` 及已提交参数快照，不产生独立的新一轮问答气泡。
  - `'query'`（如 `agentAsk`）：用户回复作为新一轮 `Human`/`AI` 轮次保存，同时将前一条 AI 消息中原卡片的 `status` 原子更新为 `'submitted'`（不覆写原 AI 文本与工具内容）。
- 检查 `packages/service/core/chat/saveChat.ts`（`updateInteractiveChat`）、`projects/app/src/service/core/chat/utils.ts`（`formatCompletionResponseContent` 非流式响应 `{ type, params }` 投影）和 `packages/global/core/chat/adapt.ts`（`chats2GPTMessages` 对历史卡片的处理）是否需要针对新 `type` 补充已提交结果回填或上下文序列化逻辑。

### 步骤 5：创建前端渲染组件与提交逻辑

- **卡片展示组件**：`projects/app/src/components/core/chat/components/Interactive/InteractiveComponents.tsx`
- **交互状态与提交工具**：
  - `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactive.ts`
  - `projects/app/src/components/core/chat/ChatContainer/ChatBox/utils/interactiveCard.ts`
- **卡片只读态判断**：统一使用 `card.status !== 'pending'` 控制表单/按钮禁用态，不再通过旧版 `params.submitted` 或 `params.continue` 冗余字段推断状态。
- **定向恢复**：前端提交时携带 `interruptId`；若对应断点已不存在或 `interruptId` 不匹配，服务端直接返回 `WORKFLOW_INTERRUPT_EXPIRED_ERROR`。
- **国际化**：在 `packages/web/i18n/zh-CN/` 及其他支持语言目录补充文案。

## 容器节点的断点接入约定

子工作流（`runApp` / `runPlugin`）、循环（`loop`）、工具调用（`toolCall`）与 Agent 等容器节点不再定义独立的 `*Interactive` 包装类型，而是直接复用 `WorkflowCheckpointContext`：

1. **派生作用域**：进入子执行体前调用 `checkpointContext.forkScope(segment)`（子路径段统一经 `encodeScopeSegment` 编码）；`pre_execute` 节点与循环非恢复迭代必须传 `{ bypass: true }` 彻底隔离旧断点。
2. **容器私有状态**：通过 `checkpointContext.readNodeState(LocalStateSchema)` 一次性恢复并做 Zod 校验；子节点挂起时通过 `checkpointContext.writeNodeState(state)` 写入自身作用域的 `nodeState`，框架自动汇集到 `scopes[scopePath]`。
3. **正常完成清理**：节点完整结束且返回 0 中断时调用 `checkpointContext.clearScope()` 清理当前作用域及其 `${scopePath}/` 后代，保留兄弟并行分支的断点状态。

## 关键行为与边界说明

1. **并行多中断排队**：多个并行分支同时命中交互时，框架将所有中断按 `priority`（`paymentPause` 优先于业务交互）排序，同优先级的并行入口按入口节点 ID 排序，同一入口内保留子图或 Agent 顺序，结果存入 `pendingInterrupts`，每次下发队首卡片；用户逐个响应，已回答分支继续推进，未回答兄弟分支通过 `scopes` 保留至后续轮次。
2. **写侧权威终态与无 TTL 存储**：`chat_checkpoints` 不设独立 TTL，生命周期随会话记录清理由 `deleteChatResourcesBySource` 与商业版过期对话清理任务兜底；卡片状态在写侧一次性闭环（正常提交 → `submitted` 并删断点；停止生成或软删回滚 → `expired` 并删断点），读侧无需额外查库对账。
3. **画布单步调试（`debug.ts`）**：单步调试不落库 `chat_checkpoints`，改用 `DebugCheckpointSchema` 随接口无状态往返，即使没有待答交互也需回传 `debugCheckpoint.schedule`。聊天 DAG 使用 `DagCursor.schedule`，旧游标和签名不匹配的处理见[暂停、恢复和升级](./runtime.md#暂停恢复和升级)。

## 参考实现与测试清单

### 参考实现

- **单选节点（`userSelect`）**：
  - Schema：`packages/global/core/workflow/template/system/interactive/type.ts`
  - 调度：`packages/service/core/workflow/dispatch/interactive/userSelect.ts`
  - 组件：`projects/app/src/components/core/chat/components/Interactive/InteractiveComponents.tsx`
- **表单节点（`userInput`）**：
  - Schema：`packages/global/core/workflow/template/system/interactive/type.ts`
  - 调度：`packages/service/core/workflow/dispatch/interactive/formInput.ts`
  - 组件：`projects/app/src/components/core/chat/components/Interactive/InteractiveComponents.tsx`
- **Agent 追问（`agentAsk`，`continuationMode = 'query'`）**：
  - Schema：`packages/global/core/ai/agent/type.ts`
  - 调度：`packages/service/core/ai/llm/agentLoop/domain/interactive.ts`

### 开发验收清单

- [ ] 新增类型已纳入 `InteractivePromptPayloadSchema`、`ClientInteractiveCardSchema` 与 `PersistedInteractiveCardSchema`，且不含任何运行态字段
- [ ] 在 `getInteractiveContinuationMode` 中明确其续跑模式（`'submit'` 或 `'query'`）
- [ ] 首次命中时正常挂起并写入 `chat_checkpoints`；SSE `event=interactive` 与历史 API 返回不含 `parentToolCallId` 的精简扁平卡片
- [ ] 非流式 `/v1/chat/completions` 与 `/v2/chat/completions` 仅暴露 `{ type, params }`
- [ ] 恢复执行时 `consumeLeafInterrupt` 仅生效一次，循环回连或再次命中时不会误复放旧答案
- [ ] 嵌套在子流程、循环、ToolCall / Agent 内时可正常挂起与恢复
- [ ] 并发重复提交、停止生成、消息重试/编辑软删回滚均可正确清理断点并收口卡片状态
