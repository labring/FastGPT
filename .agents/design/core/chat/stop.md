# 对话停止架构设计方案

## 1. 设计背景与第一性原理

用户点击“停止生成”时，本质诉求只有四点：

1. **立刻止损**：停掉当前正在等待的请求，绝不再开启新节点、新工具、自动续写或重试。
2. **保住已产出，守住安全线**：保留已经生成并过审的部分正文/推理内容、已跑完节点输出与计费；正在审核中与未过审尾缓冲直接终止并丢弃；停止前已判定的内容审核阻断绝不被“停止”绕过。
3. **隔离不可取消任务**：面对不支持取消的第三方插件或长耗时 I/O，由最底层叶子节点在 1 秒兜底后单点脱钩，补记 `finishReason: 'close'`，且其迟到返回绝不能污染本轮或下一轮记录。
4. **前后端状态绝对一致**：后端未完成数据库落库与生成租约（Lease）释放前，绝不宣布本轮结束；前端确认结束或兜底超时后再恢复输入能力。

停止能力收敛为**「单信号广播 + 动态叶子 1s 兜底 + 节点/审核即时响应」**：

- **单信号全局广播**：入口创建唯一 `stopSignal`，经 `WorkflowContext (ALS)` 透传至全部子工作流、AgentLoop、LLM、审核与工具，无多层递减宽限预算树。
- **动态叶子 1s 兜底**：通过 `StopChildSchedulerTracker` 动态追踪每个运行中节点的活跃子调度器数量（子 `WorkflowQueue` / `fastAgent` 进入 `+1`、退出 `-1`）。仅 `activeCount === 0` 的叶子执行层在停止后启动 `LEAF_STOP_GRACE_MS = 1000ms` 兜底脱钩；非叶子容器自然等子层收敛，绝不抢先丢弃已完成子结果。
- **即时响应不撞兜底**：LLM、内容审核、插件流与同步工具全部响应 `stopSignal` 在毫秒级退出，日常停止无需等待 1 秒。

---

## 2. 总体时序与分层职责

```text
用户点击停止
  ↓
POST /api/v2/chat/stop
  ├─ 写入 Redis 停止标记（跨实例兜底，100ms 轮询）
  └─ 同进程 localStopEmitter 立即触发（毫秒级唤醒）
        ↓
  激活唯一 stopSignal（经 WorkflowContext 全局广播）
        ├──→ [内容审核] abort checkModeration 请求，直接抛弃在审内容与尾缓冲，流式仅保留 approvedText
        ├──→ [流式插件] abort runToolStream，丢弃未完成 output/error；有已流出 answerText 立即随结果返回
        ├──→ [LLM / 同步工具] abort 上游连接；LLM 返回已生成内容(finish_reason='close')，同步工具直接丢弃
        └──→ [叶子兜底] 若某叶子完全忽略 stopSignal 超过 1000ms → 仅脱钩该节点并补记 finishReason='close'
        ↓
  自底向上自然回卷 & 出口统一裁决（已判定审核阻断 > 用户停止 aborted > 交互暂停 paused > 错误/完成）
        ↓
  统一收尾事务（关闭旁路 → 落库 → 释放生成租约 Lease → 发 [DONE] → flushResume → res.end）
        ↓
  前端收到 [DONE]（或 4000ms 兜底超时）→ 同步状态并解锁输入
```

---

## 3. 核心机制与不变量

### 3.1 自底向上分层与单信号/动态叶子判定

- **Layer 0 通用中断原语（`packages/service/common/system/abort.ts`）**：零领域依赖，提供 `LEAF_STOP_GRACE_MS`、`STOPPED_TOOL_RESPONSE_TEXT`、`StopChildSchedulerTracker`、`raceWithAbortSignal`、`raceWithLeafStopGrace`、`isStopRequested` 与 `createPollingAbortSignal`，供审核、沙箱、LLM/AgentLoop、Workflow 等所有下层与同级领域自底向上复用，杜绝跨领域反向依赖 `core/chat`。
- **Layer 2 会话停止控制（`packages/service/core/chat/stop.ts`）**：仅维护 Redis 停止标记与同进程 `localStopEmitter`（`createChatStopController` / `setAgentRuntimeStop` / `delAgentRuntimeStopSign` / `shouldWorkflowStop`），由 Workflow / AuxiliaryGeneration 等会话编排层消费。
- **单一不可逆信号**：`stopSignal: AbortSignal` 与 `checkIsStopping(): boolean` 绑定同一状态源；同进程 `localStopEmitter` 毫秒唤醒，跨实例 Redis 100ms 轮询兜底，v1 协议结合 HTTP 断连 `clientAbortTracker`。
- **动态叶子追踪 `StopChildSchedulerTracker`**：
  - `WorkflowQueue.nodeRunWithActive` 为每个运行中节点创建独立 `nodeChildTracker` 注入子 `WorkflowContext`，并以 `raceWithLeafStopGrace(..., { childTracker, graceMs: 1000 })` 包裹节点执行。
  - `runWorkflow` 进入时调用父 `childSchedulerTracker.enter()`，退出时释放；`fastAgent` 进入时同样登记为父节点的子调度器，并为每次工具调用创建独立的 `toolTracker`。
  - 仅当 `childTracker.activeCount === 0`（动态叶子）且收到停止信号时才启动 1000ms 计时；任意嵌套深度的容器节点均不会在子流程收敛前提前脱钩。
- **单点脱钩与写入栅栏**：
  - 叶子超时仅置位该节点自身的 `nodeDetached = true`，通过节点级 `gatedNodeStreamResponse` 与 `nodeResponseSink.getChildContext({ isBlocked })` 精准封锁该孤儿节点的迟到 SSE 与详情写入，不影响同层已完成的并行兄弟节点，并补记一条 `finishReason: 'close'` 的轻量 `nodeResponse`。
  - 工作流出口调用 `workflowStreamClosed = true`、`variableState.close()`、`nodeResponseSink.close()` 完成全局封锁；非关键旁路（如自动标题 `titleSender`）停止时直接跳过等待。

### 3.2 内容审核即时终止与抛弃

- `pluginClient.checkModeration(params, { signal })` 原生透传 `stopSignal`，并在 `checkContentByPolicy` 内通过 `raceWithAbortSignal` 零等待脱钩。
- `signal.aborted` 直接返回 `{ aborted: true }` 短路退出，**不走 `handleServiceException`**，杜绝将用户主动取消误判为违规拦截。
- **流式审核（`StreamModerationBuffer`）**：停止时中止在途审核、清空尾缓冲并跳过 `flush()`，使用 `approvedText` 覆写 `answerText`/`reasoningText`，确保已过审正文不丢失、未过审尾文本不漏入库。
- **非流式与工具结果审核**：停止时直接跳过或抛弃在审内容；停止前已明确返回 `block` 的违规判定仍优先于停止保留。

### 3.3 流式插件与同步工具收敛契约

- **流式插件（`dispatch/child/runTool.ts`）**：`pluginClient.runToolStream` 透传 `signal` 并叠加 `raceWithAbortSignal` 零等待脱离；停止时立即丢弃 `output`/`error`（不打 error 日志），若已累计 `answerText` 则立即随结果带回并标 `finishReason: 'close'`。
- **同步工具（HTTP / MCP / CodeSandbox / OpenSandbox / DatasetSearch / ReadFiles / Agent 内禁流插件）**：透传 `stopSignal` 并在停止时直接丢弃未完成结果，不走错误分支、不提交变量快照；Agent Loop 出口自动为未执行的 `tool_calls` 补齐成对 `STOPPED_TOOL_RESPONSE_TEXT` 占位结果。

### 3.4 统一收尾事务顺序与前端闭环

所有流式对话与辅助生成接口严格遵守：

```text
1. 封锁写入栅栏 + 关闭旁路（如 titleSender.close()）
2. 写入数据库（保存部分输出 / 节点记录 / 计费 / 终态）
3. 幂等释放生成租约（releaseGenerationLease）+ 清理停止标记（cleanup）
4. 写入 SSE 收尾帧（answerStop + done / error）
5. await streamResponseContext.flushResume()
6. res.end()
```

- 前端点击停止先确认 `POST /api/v2/chat/stop` 成功，再在 4000ms 窗口内优先等待服务端 `[DONE]` 自然收尾；`useChatResume` 在 `try`/`catch` 共享 `aborted_by_lifecycle` vs `aborted_by_user` 判定，避免切换会话误改 UI 状态。
