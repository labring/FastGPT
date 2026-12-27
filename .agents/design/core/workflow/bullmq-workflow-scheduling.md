# FastGPT 工作流 BullMQ 调度改造设计方案

> 状态：阶段一（PR 1 + PR 2）已合并入 `upstream/main`（`#9034`）；阶段二已定稿为单分支交付基线（多代次防重闭环 + 轻量纯 DB 节点级备忘续跑 + 统一 V1/V2 受控崩溃重试 + 前端 `streamReset` 与 5 分钟退避自愈；零 Pro 耦合、零 S3 溢出、零 OpenAPI 变更）
>
> 关联文档：[交互断点深度重构设计](./interactive-checkpoint-refactor.md)、[对话停止架构设计](../chat/stop.md)、[工作流文件上下文设计](./workflow-file-context.md)、[工作流 Runtime 逻辑](./runtime.md)、[多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md)、[Mongo 索引同步策略](../../common/mongo-index-sync-strategy.md)

---

## 一、背景、目标与总体架构选型

### 1.1 现状痛点（基于主干代码核查）

1. **执行与 HTTP/Cron 进程强耦合，缺乏统一排队与负载隔离**：
   - 在线对话（`projects/app/src/pages/api/v1/chat/completions.ts`、`v2/chat/completions.ts`、`chatTest.ts`、`skill/debugChat.ts`）直接在接收请求的 HTTP 闭包内运行 `WorkflowQueue`（`packages/service/core/workflow/dispatch/queue.ts`），API 接入与计算耦合，高并发下无法通过队列统一削峰与按场景独立控并发。
   - 定时触发（`projects/app/src/service/core/app/utils.ts` `getScheduleTriggerApp`）在单 Pod 内存用 `batchSize: 50` 硬跑全量到期应用，且外层包裹了 `retryFn(() => dispatchWorkFlow(...))`；单次抛错即触发整条非幂等工作流重跑并造成重复扣费，同时 `projects/app/src/service/common/system/cron.ts` 启动期首次扫描位于 `checkTimerLock` 之外，多副本发布易重复触发。
2. **现有流式恢复通道无法承载高并发跨进程主传输**：
   - `packages/service/core/chat/resume.ts` 与 `packages/dal/redis/lease/chat/streamResume.ts` 定位为按 Header Opt-in 的旁路镜像（`v1` 禁用），存在三处结构瓶颈：① 每订阅者独占 1 条 `XREAD BLOCK` ioredis TCP 连接，高并发下连接数爆炸；② 每个 token 单独执行一次 Lua `EVAL`，Redis 单线程写 QPS 放大；③ 与在线 SSE 形成双写。
3. **优雅停机存在“临死抢单 + 强杀 + 提前断库”缺陷**：
   - `packages/dal/redis/bullmq/worker-manager.ts:214` 关闭时调用 `worker.close(true)` 强制中断活跃任务；同时 `packages/service/common/db/dalRuntime.ts:290` 用 `Promise.allSettled` 并发关闭 Redis 与 DB/Mongo。工作流进入 BullMQ 后若不改造停机顺序，滚动发版期间即将退出的 Pod 仍会拉取其他健康 Pod 投递的新对话，随即被强杀或在收尾落库时撞上 DB 已关闭，留下半截数据并令健康 Pod 上的客户端干等 60s 租约过期。
4. **长工作流发版/中断缺少节点级续跑与严格防重扣闭环**：
   - `packages/service/core/chat/generationLease.ts:114-116` 失租后仅停止续租不中止执行；`usage_items`（`packages/dal/db/repos/usageItem/mongo/schema.ts`）无幂等键，多代次重投易导致双写 `chats`/`chatitems` 与双扣团队套餐余额。

### 1.2 同类产品横向对比与选型结论

| 维度 | Dify (v1.9–1.13) | n8n (Queue Mode) | Activepieces | LangGraph Platform | Kestra | FastGPT 定稿方案 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **MQ 调度粒度** | Celery；**Run 级** | **BullMQ**；**Run 级** | **BullMQ**；**Run 级** | Redis+PG；**Run 级** | 控制流留本地，重任务进 MQ | **BullMQ；Run 级**（1 次运行 = 1 Job），不做全节点过 MQ |
| **节点流转方式** | Worker 内 `GraphEngine` | Worker 内跑完全图 | Worker 内顺序跑 Step | Worker 内 Superstep | Executor 算控制流 | Worker 内沿用现有 `WorkflowQueue`（零步间队列延迟、零改 DAG 语义） |
| **流式传输与续流** | Redis Pub/Sub（有断连丢帧/慢消费雪崩风险） | 偏后台自动化 | 偏后台自动化 | Redis 通道 + API 转发 | 无对话流 | **Redis Stream 存真值 + 按 `runId` 精确门铃 + 进程级多路复用 `WorkflowStreamMux`** |
| **节点级续跑** | 仅人工交互暂停快照 | 整条失败/重跑 | **Step 备忘日志**跳过已完成步 | Superstep 写 PG 快照 | 单任务状态落库 | 阶段二新增 **`chat_step_memos`** 轻量追加备忘表（零侵入 `chat_checkpoints`） |
| **重节点隔离** | 独立 Sandbox + Celery | Worker 进程内 | Sandbox 跑整条 Flow | Worker 容器 | Worker 独立拉取 | 复用现有 `code-sandbox`、`fastgpt-plugin`、`worker_threads`（不重复套节点 MQ） |

### 1.3 总体核心原则

| 维度 | 最终决策 |
| :--- | :--- |
| **调度粒度** | **Run 级 BullMQ 调度**（1 次运行 = 1 个 Job），Worker 进程内沿用现有 `WorkflowQueue` 执行完整有向图；**不做全节点过 MQ（Node-per-Job）**，不做 L2 `parallelRun` 子任务扇出。 |
| **双车道隔离** | `workflowRealtime`（在线实时对话）与 `workflowAsync`（定时/纯异步后台）物理分队列、独立并发池，彻底消除批量/定时任务对在线对话的队头阻塞。 |
| **流式通道 Redis** | 支持可选环境变量 `STREAM_REDIS_URL`（集群可指向独立纯内存 Redis，淘汰策略可用 `volatile-ttl`）；**未配置时自动复用主 `REDIS_URL`**。 |
| **部署与拓扑** | **不拆进程角色（不加 `SERVICE_ROLE`）、不改部署 YAML、不加实时 `Inline`/`MQ` 切换开关**；所有实例同构，照常在 `projects/app/src/instrumentation-node.ts` 统一启动 Worker。 |
| **持久化原则** | 阶段一**零新增 DB 表**（运行入参与非流式结果走短期 Redis 键）；阶段二仅新增 **`chat_step_memos`** 轻量追加表做节点级备忘续跑，**对 `chat_checkpoints` 零侵入**。 |

### 1.4 总体架构全景

```mermaid
flowchart TD
    Client["HTTP / SSE 客户端 (v1, v2, chatTest, skill/debugChat)"] --> ApiPod["API 接入层 (auth + 限流 + preChatRound)"]
    Cron["定时扫描 Cron (checkTimerLock + CAS 推进 nextTime)"] --> AsyncQ["BullMQ: workflowAsync"]

    ApiPod -->|"1. 写 wf:input:{runId} (EX 600) 并移交租约释放权"| RealtimeQ["BullMQ: workflowRealtime"]
    ApiPod <-->|"3. 订阅 wf:notify:{runId} + 批量 XREAD"| StreamMux["API 单例 WorkflowStreamMux"]

    RealtimeQ --> WorkerRt["Workflow Realtime Worker (attempts=1; 阶段一 maxStalledCount=0 / 阶段二 maxStalledCount=1)"]
    AsyncQ --> WorkerAsync["Workflow Async Worker (attempts=1; 阶段一 maxStalledCount=0 / 阶段二 maxStalledCount=1)"]

    WorkerRt -->|"4. 读 wf:input + 实时查库加载图与鉴权"| Engine["WorkflowQueue 引擎"]
    WorkerAsync -->|"查最新版本 + preChatRound"| Engine

    Engine -->|"5. 25-30ms 微批 Lua: XADD wf:stream:{runId}:{epoch} + EXPIRE + PUBLISH"| StreamRedis["Stream Redis (STREAM_REDIS_URL 或复用 REDIS_URL)"]
    StreamRedis <--> StreamMux

    Engine -->|"6. 终态落库 / 交互断点 / 释放租约"| MainDB["主库: chats, chatitems, chat_checkpoints, usage_items"]
    Engine -.->|"阶段二: 幂等昂贵节点备忘读写"| MemoDB["阶段二新表: chat_step_memos"]
```

---

## 二、永久边界（Out of Scope）与全量节点归类

### 2.1 永久边界（严格排除，禁止在开发期范围蔓延）

1. **不做全节点过 MQ（Node-per-Job）**，不做 `parallelRun` L2 扇出队列；`code`（`code-sandbox`）、系统插件（`fastgpt-plugin`）与 `readFiles`（`packages/service/common/file/read/utils.ts` 已在带内存预算的 `worker_threads` 池内运行）继续沿用现有独立服务或线程池隔离，不套工作流 MQ。
2. **不重复套队列**：已有独立 BullMQ 队列的 `QueueNames.evaluation`（且 Worker 仅运行在 `pro/admin`）与 `QueueNames.wechatReply` 保持现状。
3. **不拆进程角色、不加实时 `Inline`/`MQ` 切换开关、不新建 `workflow_runs` 双库表**：所有实例同构，单机与集群走同一套执行与流传输链路（仅单测通过依赖注入走进程内 Loopback 传输）。
4. **`debug.ts` 画布单步调试永久本机直跑，不进 MQ**：`projects/app/src/pages/api/core/workflow/debug.ts` 携带最大 20MB 无状态临时草稿图与内联 `debugCheckpoint`，不入队、不走 Redis 载荷。
5. **不做 Agent 内部多轮循环的逐轮断点续跑、不做 S3 溢出耦合、不做 `inputDigest` 漂移与账单 `dedupeKey` 重型防重**：
   - 无论 Web ChatBox（支持 `x-fastgpt-stream-reset: 1`）还是 `/v1`/纯追加 API 客户端，后端统一执行受控自动续跑（默认最多 3 次，`epoch 1..4`），确保结果最终干净落库且 `stream: false` 直接拿完整答复；
   - 通过 `wf:run` 中的 `inFlightVisibleStream`（流式节点首次吐字前置 `1`，成功落备忘后清回 `0`）与激活时锁存的 `recoveredWithDirtyVisibleStream` 精准区分两类纯追加 SSE 场景：
     - **场景 1（流式节点中途崩溃）**：`recoveredWithDirtyVisibleStream = true`，`epoch + 1` 下发 `event: streamReset`；Web 客户端静默清泡并回放备忘，纯追加 SSE 客户端经 `onDirtyStreamReset` 显式报错关闭脏连接（绝不把新回答拼在半截旧回答后），同时不中止后台继续跑完落库；
     - **场景 2（流式节点已完成落备忘、下游节点崩溃）**：`recoveredWithDirtyVisibleStream = false`，纯追加 SSE 不发 `streamReset`、不重放已备忘文本，无感衔接下游输出；
   - V1/V2 网络断连行为统一（仅退订 SSE，不中止后台执行），仅显式调用 Stop 接口才中止运行；
   - 外部 HTTP/工具节点通过确定性 `X-FastGPT-Idempotency-Key: ${runId}:${memoKey}` 实现下游幂等保护（用户自配 Header 优先），已完成节点由 `chat_step_memos` 严格按 `(runId, memoKey)` 跨代短路跳过；**明确边界**：非确定性上游未落备忘重算后，不保证下游数据依赖一致性与幂等键语义（超 15 MiB 或普通存储失败均可能触发）；`agent`/`toolCall` 整节点跨代重跑且不向内部子调用透传 `stepMemoContext`，Agent 内部循环逐轮续跑与超大输出 S3 溢出留作后续独立 PR。
6. **不混用或改动 `chat_checkpoints` 表结构与生命周期**：`chat_checkpoints` 严格维持单会话唯一、零 TTL、执行期只读不写的人工交互断点定位。
7. **不在开源版 BullMQ 内魔改 Lua 强造抢占式 Group Fair Queue**。

### 2.2 全量 38 个 `FlowNodeTypeEnum` 调度与备忘属性归类

对照 `packages/service/core/workflow/dispatch/constants.ts` 全量 38 个节点（35 个现行 + 3 个 `@deprecated` 兼容节点），阶段二采用极简跳过白名单 `SKIP_MEMO_NODE_TYPES`（26 个跳过，其余 12 个 + 存量 `systemTool-*` 插件节点一律落盘备忘）：

| 类别 | 节点清单（38/38 全覆盖） | 阶段一执行位置 | 阶段二 `chat_step_memos` 备忘策略 |
| :--- | :--- | :--- | :--- |
| **跳过备忘：纯内存/内存副作用轻逻辑**（18 个） | `workflowStart`, `ifElseNode`, `variableUpdate`, `textEditor`, `datasetConcatNode`, `customFeedback`, `pluginInput`, `pluginOutput`, `loopRunStart`, `loopRunBreak`, `nestedStart`, `nestedEnd`, `stopTool`, `toolParams`, `emptyNode`, `globalVariable`, `comment`, `toolSet` | Worker 内 `WorkflowQueue` 原地执行 | **不写备忘**：重放时微秒级原地重算（例如 `variableUpdate` 返回空 `data` 并原地变更 `variableContext` 及其他节点 `outputs`，直接跳过会破坏下游变量状态，且避免循环内 4–5 倍无意义 DB 写放大）。 |
| **纳入备忘：昂贵计算 / 只读 / 流式输出 / 外部调用 / 有状态节点**（12 个 + 历史 `systemTool-*`） | `datasetSearchNode`, `classifyQuestion`, `contentExtract`, `queryExtension`*(`@deprecated`)*, `readFiles`, `chatNode`, `answerNode`, `httpRequest468`, `tool`, `code`, `agent`, `toolCall`（及 `<=4.10` `systemTool-*` `pluginModule`） | Worker 内直连执行（`code`/`plugin` 走远程服务，`readFiles` 走 `worker_threads`） | **完成后统一落盘纯 DB 备忘**：① 落备忘前先 `nodeResponseSink.flush()` + 根层 `flushUsage()`，续跑严格按 `(runId, memoKey)` 命中短路并跳过上游调用与 `usagePush`（零重复扣费）；② 超单文档安全上限（15 MiB）或底层超限报错直接跳过落盘绝不截断；③ 直接画布 `httpRequest468` / `tool`（含 `systemTool-*`）自动透传确定性 `X-FastGPT-Idempotency-Key: ${runId}:${memoKey}`（用户显式配置优先）；④ `agent`/`toolCall` 隔离 `stepMemoContext` 与幂等键，整节点重跑；⑤ Web `streamReset` 续跑按 DAG 拓扑序回放已过审可见输出并从 `chat_item_responses` 预加载回放 V2 节点卡片。 |
| **跳过备忘：编排容器**（6 个） | `appModule`, `pluginModule`, `loopRun`, `parallelRun`, `runApp`*(`@deprecated`)*, `loop`*(`@deprecated`)* | Worker 内 `WorkflowQueue` 递归展开执行 | 容器自身不整颗黑盒缓存，由其内部子作用域 `scopePath`（含循环/并行下标）逐叶子自然享受备忘短路；读时合并保留跨代次容器下的已备忘旧代次子节点。 |
| **跳过备忘：人工交互门控**（2 个 + 运行时中断） | `userSelect`, `formInput`（及运行时合成中断 `paymentPause`, `agentAsk`, `workflowBuilderPreview`） | 队列静止收敛后写 `chat_checkpoints` 结束 Run Job | 沿用现有 `chat_checkpoints` 机制，与 `chat_step_memos` 物理隔离。 |

---

## 三、阶段一详细设计：统一 BullMQ 底座 + 生产级流通道 + 优雅停机

> **落地节奏**：同一套设计拆分为 **2 个串行 PR** 合入——
> - **PR 1**：BullMQ 双车道队列注册 + 两阶段优雅停机排空 + 定时触发进 `workflowAsync`；
> - **PR 2**：`STREAM_REDIS_URL` 与 `WorkflowStreamMux` 生产级流通道 + 轻量载荷/文件清单/入口审核透传 + 在线实时对话（`/v1`、`/v2`、`chatTest`、`skill/debugChat`、`auxiliaryGeneration`）统一接入 `workflowRealtime`。

### 3.1 双车道队列定义与定时触发器改造（PR 1）

#### 1. 队列名称与基础参数

在 `packages/dal/redis/bullmq/names.ts` 的 `QueueNames` 枚举中新增两项：

- `workflowRealtime = 'workflowRealtime'`
- `workflowAsync = 'workflowAsync'`

统一的 Worker / Job 基础参数（阶段一基线，避免沿用 `defaultJobOptions` 的 `attempts: 10` 与 BullMQ 默认 `maxStalledCount: 1/3` 造成暗中重投；阶段二已将 `maxStalledCount` / `lockDuration` 升级为 `1` / `30_000` + `stalledInterval: 10_000`，详见 §4.1、§4.4）：

| 参数 | 设定值 | 原因 |
| :--- | :--- | :--- |
| `attempts` | `1` | Run 级普通业务报错严格 `At-Most-Once`，禁止静默重放非幂等副作用与重复扣费（阶段二延续不变）。 |
| `maxStalledCount` | `0` | **阶段一基线（阶段二已升级为 `1`，见 §4.1、§4.4）**。BullMQ Worker 默认在 lock 过期后会把 stalled job 自动重新入队，阶段一无备忘与代次防重时设为 `0` 直接进入 `failed` 终态；阶段二引入 `wf:run` 3 态机与按代独立 Job 后已升级为 `1` 以支持硬崩受控接管。 |
| `lockDuration` | `120_000` (120s) | **阶段一基线（阶段二已调整为 `30_000` + `stalledInterval: 10_000`，见 §4.1、§4.4）**。阶段一用于防止长耗时节点在默认 30s 窗口内被误判 stall；阶段二下调为 30s 锁周期，使硬崩在 30–40s 内快速触发下一代次接管。 |
| `removeOnComplete` | `{ age: 300, count: 10000 }` | 短期保留 5 分钟覆盖 ioredis 生产者未收到 `add` ACK 即断线重发窗口，防止同 `jobId` 被二次执行；同时设 `count: 10000` 上限避免 Redis 内存堆积。 |
| `removeOnFail` | `{ count: 10000 }` | 沿用 `defaultRemoveOnFail`，保留近期失败现场供排查。 |
| `concurrency` | 独立配置（首版先用模块常量，如 `workflowAsync = 10`、`workflowRealtime = 50`） | 后续如需接入实例动态配置热更新，**必须先将** `packages/global/common/system/config/schemas/performance.ts` 中的 `WorkflowPerformanceConfigSchema` 与 `PerformanceConfigBaseSchema` 从 `z.strictObject` 放宽为 `z.object`，防止滚动升级期间旧 `app`/`pro` Pod 读到新字段抛 `ZodError`。 |

#### 2. 定时触发器迁入 `workflowAsync`

改造 `projects/app/src/service/common/system/cron.ts` 与 `projects/app/src/service/core/app/utils.ts`：

1. **启动扫描复用同一分布式锁**：将 `cron.ts` 处启动期补扫纳入与整点扫描**同一个** `TimerIdEnum.scheduleTriggerApp` 锁（锁时长取当前小时剩余分钟数 `58 - now.getMinutes()`，临近整点 `<= 0` 时跳过启动补扫），既消除多副本同时启动引发的重复扫描，又在滚动升级窗口内与旧版 59 分钟整点锁严格互斥（避免新旧 Pod 并发重复触发并双扣费），且不阻塞下一整点触发。
2. **先 CAS 抢占时间槽，再入队**：
   - 扫描侧遍历 `appRepo.listDueScheduledTriggers({ now })`；
   - 对配置非法 Cron/时区的应用沿用现有逻辑将 `scheduledTriggerNextTime` 置 `null`；
   - 计算 `nextTime = parseCronNextTime(app.scheduledTriggerConfig)`，**先调用 `appRepo.updateScheduledTriggerNextTime({ appId, expectedPublishedVersionId, expectedNextTime, nextTime })` 做原子 CAS 抢占**；
   - 仅 CAS 命中的实例向 `QueueNames.workflowAsync` 投递轻量任务：
     - `job.data = { kind: 'scheduleTrigger', appId: String(app._id), slotTime: expectedNextTime.getTime(), publishedVersionId: app.publishedVersionId }`（< 160B）；
     - `jobId = workflow-schedule-${app._id}-${expectedNextTime.getTime()}`（使用 `-` 而非 `:`，兼容 BullMQ custom jobId 规范），并附带 `deduplication: { id: jobId, ttl: 10 * 60_000 }`，确保高吞吐裁剪完成记录后仍能阻止生产者断线重放。
3. **Worker 处理器清理**：
   - 将原 `getScheduleTriggerApp` 单应用执行逻辑抽取为纯服务函数 `runScheduledTriggerApp({ appId, slotTime, publishedVersionId })` 供 Worker 与单测直接调用；
   - 加载版本、创建计费记录与预置会话前校验实时 `app.publishedVersionId` 与入队时一致（排队期间若应用被重新发布则安全跳过旧槽位，防止提前按新配置执行并计费）；
   - **摘除** `app/utils.ts:211` 对 `dispatchWorkFlow` 的危险外层 `retryFn`，以及任务末尾重复更新 `scheduledTriggerNextTime` 的逻辑；
   - 抛错时走现有 `failChatRound` 落盘失败记录并正常抛出结束当前 Job（因 `attempts: 1` 不再重跑）；若因服务端优雅停机触发本地 `shutdown` 信号中止，则保留部分输出的同时落库 `chatitems.errorMsg` 与 `chats.metadata = { terminationStatus: 'interrupted', terminationReason: 'shutdown' }`。
4. **明确接受的边界**：若 CAS 推进 `nextTime` 成功但紧随其后的 Redis 入队因网络故障失败，记 `error` 日志并跳过本次时间槽，宁漏不重（避免对非幂等外部工作流双执行）。

---

### 3.2 两阶段串行优雅停机改造（PR 1）

改造 `packages/service/common/db/dalRuntime.ts` 与 `packages/dal/redis/bullmq/worker-manager.ts`，彻底解决发版时“临死抢单 + `worker.close(true)` 强杀 + 并发断库”问题。

#### 停机时序与预算分配

```text
收到 SIGTERM / SIGINT
  │
  ├─ [阶段 A：停拉新 + 优雅排空]（此时 DB、Mongo、主 Redis、流 Redis 全部保持连通）
  │   1. 立即执行 preDrainHooks：
  │      - 对 workflowRealtime / workflowAsync Worker 调用 worker.pause(true)（本地立即停止拉取新 Job）；
  │      - 标记本进程进入 draining 状态（阶段一用于供 v1 断连处理器区分“客户端主动断连”与“服务端自身停机”，阶段二已统一 V1/V2 断连语义为仅退订不中止后台执行，见 §2.1、§3.5、§4.1）。
  │   2. 并行等待：
  │      - 宿主框架（Next.js）停接新 HTTP 并排空在途响应（受 hostDrainTimeoutMs 约束，默认 15_000ms）；
  │      - 工作流 Worker 排空在途 Run（worker.close(false) / 追踪活跃 Run Promise 集合，受 workflowDrainTimeoutMs 约束，默认 15_000ms，配合 5_000ms 收尾宽限期与阶段 B 共享 10_000ms 关闭预算，总上限 ≤ 30s 贴合 Compose/K8s 默认停机宽限）。
  │   3. 若排空预算到期仍有在途 Run 未结束：
  │      - 向本机所有在途 Run 的本地 AbortController 发送 shutdown 停止信号（reason = 'shutdown'）；
  │      - 复用 stop.md 既有「单信号广播 + 动态叶子 1s 兜底」机制，在约 1~2s 内完成：保留已过审部分输出 → 落库 `chatitems.errorMsg` + `chats.metadata` `interrupted` 终态 → 释放 generationLease →（PR 2）向流通道写入终止帧解锁健康 Pod 上的前端；
  │      - （阶段二将在此触发点额外支持“静止点交接重投 `epoch + 1`”）。
  │
  └─ [阶段 B：释放底层连接]（确保全部 Worker 已退出后再执行，B1 + B2 共享同一 closeTimeoutMs 总截止时间）
      4. 关闭其余非工作流 BullMQ Worker 与 Queue 连接；
      5. 关闭 Stream Redis Runtime（若独立配置）；
      6. 关闭主 Redis Runtime 与 Database / MongoDB 连接池；
      7. 恢复 process.exit 并按宿主退出码退出。
```

**关键实现约束**：
- `BullMQWorkerManager` 区分 `gracefulDrainWorkflowWorkers(timeoutMs)` 与通用 `close()`，不再对工作流 Worker 无条件走 `worker.close(true)`；
- `registerDalRuntimeShutdown`（`dalRuntime.ts`）新增串行前置关闭阶段 `beforeCloseResources`（或将 `closeResources` 编排升级为两阶段：`drainWorkers` → `closeStores`），保证在途 Run 收尾落库期间 DB/Mongo/Redis 始终可用；
- 当 `workflowRealtime` 在阶段二接入前（PR 1），此停机能力已先保护 `workflowAsync` 及其他优雅关闭逻辑；PR 2 接入实时对话后直接复用，零额外改造成本。

---

### 3.3 轻量载荷与跨进程安全上下文透传（PR 2）

#### 1. Redis 逻辑键空间（全部经 `createRedisLogicalKey` 构造，自动带 `fastgpt:` 物理前缀）

| 逻辑键模式 | 所在 Redis | TTL | 职责 |
| :--- | :--- | :--- | :--- |
| `wf:input:{runId}` | 主 `REDIS_URL` | `EX 600` (10min) | 存放单次实时 Run 的轻量入参载荷；Worker 读取后可保留至 TTL 自然过期（供阶段二 `epoch + 1` 续跑读取）或终态异步删。 |
| `wf:result:{runId}` | 主 `REDIS_URL` | `EX 60` (60s) | 仅 `stream: false` 与不落库的无状态 `/v1`（`detail: true`）在终态写入结果摘要，供 HTTP 读出返回。 |
| `wf:stream:{runId}:{epoch}` | `STREAM_REDIS_URL`（未配复用主 `REDIS_URL`） | 活跃续期 `300s`，终态收缩 `30s` | 该代次 Run 的权威有序流帧（Redis Stream）。按 `{epoch}` 物理隔离天然免疫跨代双写。 |
| `wf:notify:{runId}` | 与 `wf:stream` 同 Redis | Pub/Sub 频道（无存储） | 轻量门铃通知频道，仅推 `{ epoch, lastId, terminal? }`，不传正文。 |

#### 2. `wf:input:{runId}` 安全载荷契约（Zod 强校验）

```ts
export const WorkflowRunInputPayloadSchema = z.object({
  runId: z.string().min(1),
  epoch: z.number().int().min(1),
  apiVersion: strictEnum(['v1', 'v2', 'chatTest', 'skillDebug', 'auxiliary'], {
    reason: '区分入口协议与收尾行为'
  }),
  stream: z.boolean(),
  detail: z.boolean(),
  retainDatasetCite: z.boolean(),
  /** 仅存身份与资源引用，严禁存 runningUserInfo（含明文 openaiAccount / externalWorkflowVariables）和图快照。 */
  identity: z.object({
    teamId: z.string().min(1),
    tmbId: z.string().min(1),
    uid: z.string().min(1),
    outLinkUid: z.string().optional(),
    sourceType: strictEnum(Object.values(ChatSourceTypeEnum), { reason: '会话源类型' }),
    sourceId: z.string().min(1),
    appVersionId: z.string().optional(),
    chatId: z.string().optional(),
    responseChatItemId: z.string().optional(),
    usageId: z.string().optional(),
    usageSource: z.string().optional(),
    chatSource: z.string().min(1),
    publishSource: z.unknown().optional()
  }),
  /** 本轮输入与变量（不含 100KB+ 节点图；chatTest/skillDebug 草稿场景走极简临时引用或专用短期键）。 */
  query: z.array(z.unknown()),
  variables: z.record(z.string(), z.unknown()),
  /** 仅无持久化会话（NO_RECORD_CHAT_ID / 无 chatId 的 /v1）携带轻量临时历史；有 chatId 时 Worker 回表查历史。 */
  ephemeralHistories: z.array(z.unknown()).optional(),
  /** 跨进程文件安全防线：仅存已鉴权 S3 objectKey 与外链元数据，绝不存短期签名 URL。 */
  authorizedFileManifest: z.array(AuthorizedFileManifestItemSchema),
  /** 取代 moderation/entry.ts 进程内 Map，避免 Worker 重复调用入口审核与双记审计日志。 */
  entryModerationChecked: z.object({
    queryChecked: z.boolean(),
    variablesChecked: z.boolean()
  }),
  /** HTTP 入队前签发的 leaseToken，供 Worker 用 updateToken CAS 接管租约所有权。 */
  leaseToken: z.string().optional(),
  /** 跨进程可观测与本地化上下文。 */
  contextMeta: z.object({
    lang: z.string().optional(),
    requestOrigin: z.string().optional(),
    originIp: z.string().optional(),
    traceparent: z.string().optional(),
    tracestate: z.string().optional()
  }),
  enqueuedAt: z.number().int().positive()
});
```

**4 条强制安全与一致性规则**：
1. **零密钥入 Redis**：`runningUserInfo`（含团队明文 API Key 与外部变量密钥）永不写入 `wf:input:{runId}`；Worker 出队后按 `tmbId` 实时调用 `getRunningUserInfoByTmbId` 并校验账号注销/成员禁用状态。
2. **零大图入 Redis**：已发布应用不序列化 `nodes`/`edges`，Worker 按 `appVersionId` 实时回表加载并构建 `runtimeNodes` / `runtimeEdges` / `resourceContext`（`chatTest` 未发布草稿仅携带必须的临时 `nodes`/`edges`/`chatConfig` 随同键 `EX 600` 清理，且受单载荷字节上限保护）。
3. **`AuthorizedFileManifest` 防越权与防过期**：在 `packages/service/core/workflow/dispatch/context/file.ts` 新增 `exportAuthorizedManifest()` 与 `fromAuthorizedManifest()`，统一覆盖 `query`、`histories`、`variables` 文件变量及 `checkpoint` 续跑文件；清单只保存 `chatObject` 的 `objectKey` 与合法 `externalHttp` URL，Worker 真正读取文件时再懒签发临时 URL，杜绝排队超时导致签名 URL 过期，也严守“禁止子层凭 URL 推断私有文件权限”的不变量。
4. **入口审核去重与链路追踪对齐**：Worker 开跑前先按 `entryModerationChecked` 标记回填/短路入口审核，避免重复调插件双写审计；通过 `traceparent`/`tracestate` 恢复 OTel 父 Span，保持 HTTP 入口与 Worker 执行在同一 Trace 树下且 Langfuse 采样一致。

---

### 3.4 生产级流传输通道 `WorkflowStreamMux`（PR 2）

#### 1. 可选独立流式 Redis：`STREAM_REDIS_URL`

- 在 `packages/service/env.ts` 新增可选环境变量：
  - `STREAM_REDIS_URL: OptionalTrimmedStringSchema`（文档说明：高并发集群可指向独立纯内存 Redis 实例，建议淘汰策略配置为 `volatile-ttl`；**未配置时自动复用 `REDIS_URL` 对应的默认 `RedisRuntime`**）。
- 当 `STREAM_REDIS_URL` 配置且与 `REDIS_URL` 不同时，DAL 维护独立的 `streamRedisRuntime`（复用 `packages/dal/redis/runtime/connection.ts` 的 `RedisRuntime` 构造器与健康检查，并在停机阶段 B 统一关闭）。

#### 2. 写侧设计（Worker 侧 `WorkflowStreamWriter`）

- **25–30ms 微批合帧**：
  - 高频文本帧（`answerDelta`、`fastAnswerDelta`、`reasoningDelta`）进入本地帧缓冲，每 25–30ms（或单批累计字节达 8KB 时）合并为 1 条 Stream Entry 写入，将 Redis 写 QPS 降低 5–10 倍；
  - 控制/状态帧（`interactive`、`flowNodeStatus`、`error`、`answerStop`、`[DONE]`）**立即刷新**，不等待微批定时器。
- **单次 Lua 原子写帧 + 续期 + 精确门铃**：
  - 所有操作均在**同一台 Stream Redis** 且单 Key 槽位执行（Cluster 安全，零 `CROSSSLOT`）：
    1. `XADD wf:stream:{runId}:{epoch} * seq <seq> batch <json>`
    2. 按节流间隔（如每 10s）刷新 `EXPIRE wf:stream:{runId}:{epoch} 300`
    3. `PUBLISH wf:notify:{runId} <epoch>:<seq>:<isTerminal>`（门铃仅约 32 字节，绝不塞正文，彻底消灭 Redis `client-output-buffer-limit pubsub` 慢消费雪崩）。
- **每 Run 字节保护（不按条数 `MAXLEN` 盲裁）**：
  - 生成中不设固定条数上限（避免长推理如 DeepSeek-R1 思考 3 分钟时前段帧被截断），改由 Lua/写侧跟踪单流累计字节：超过软阈值时自适应拉大微批间隔（30ms → 100ms → 200ms）；超过极端硬上限时记录告警并阻止单流打爆 Redis。
- **严格收尾顺序（对齐 `stop.md §3.4`）**：
  1. 封锁写入栅栏 + 关闭旁路；
  2. 提交数据库终态（`finalizeChatRound` / `updateInteractiveChat` / `failChatRound`）+ 若 `stream: false` 或无状态 `/v1` 则写入 `wf:result:{runId}` (`EX 60`)；
  3. 幂等释放 `generationLease` + 清理停止标记；
  4. 写入终止帧（`[DONE]` 或 `error`）并立即 `PUBLISH` 终态门铃；
  5. 将 `wf:stream:{runId}:{epoch}` TTL 收缩至 `30s`（供断线重连尾读）。**任何读者永远不执行 `DEL`**，彻底消灭多标签页或重连重叠窗口的竞态删流。
- **大包与首轮标题归口**：
  - `detail: true` 下的 `flowResponses` 已落盘 `chat_item_responses`，**严禁塞进 Redis Stream**；HTTP 收到终止帧后直接查 DB（无持久化 `/v1` 查 `wf:result:{runId}`）补发 `flowResponses` SSE 事件；
  - 首轮自动标题生成（`titleSender`）移交 Worker 侧统一经流通道写出 `updateVariables` / 标题帧，彻底消除 API Pod 与 Worker 并发双写交错。

#### 3. 读侧设计（API 侧进程单例 `WorkflowStreamMux`）

- **共享连接多路复用（彻底消除 1 对话 1 `XREAD BLOCK` 连接爆炸）**：
  - 全进程维护唯一 `WorkflowStreamMux` 实例，持有 **1 条共享 Pub/Sub 订阅连接**（只 `SUBSCRIBE` 本机当前存在活跃读者的 `wf:notify:{runId}` 精确频道，零全站广播风暴；最后一个本地读者退出时立即 `UNSUBSCRIBE`）+ 复用普通命令连接池执行**批量非阻塞 `XREAD COUNT N STREAMS ...`**。
  - 2000 并发在线对话仅消耗约 1 条订阅连接 + 少量共享池连接。
- **零丢首帧与抗闪断机制**：
  1. 订阅者注册后：**先 `SUBSCRIBE wf:notify:{runId}` 确认就绪，再立即执行一次 `XRANGE` 从 `cursor`（默认 `0-0`）追平全部历史帧**，确保 Worker 在订阅前已写出的首帧零丢失；
  2. 后续每收到该 `runId` 门铃即触发按微批节流的非阻塞 `XREAD` 拉取增量；
  3. **1s 兜底补拉定时器**：若某活跃订阅者超过 1000ms 未收到门铃（如 ioredis Pub/Sub 重连瞬间丢门铃），自动执行一次非阻塞 `XREAD` 补拉，并用帧内单调 `seq` 去重。
- **单订阅者背压与权限裁剪**：
  - 当某个慢客户端 `res.write()` 返回 `false` 时，仅暂停该单订阅者的帧派发（等待 `drain` 事件），绝不阻塞同进程其他订阅者或共享 Pub/Sub 连接；
  - `WorkflowStreamMux` 派发每条帧前，按**当前订阅者自身**的 `canReadModerationRecords` 权限动态裁剪 `moderationRecords`，严防共享流向无权限访客越权泄漏审核详情。
- **三合一取代旧 `streamResume` 双写**：
  - 同时服务：**实时 SSE**、**`/api/core/chat/resume` 断线续流**、以及 **`stream: false` 非流式等待终态**；
  - 有 `chatId` 的会话将 `{ runId, epoch }` 记入 `generationLease` 载荷，`/api/core/chat/resume` 读 lease 反查 `wf:stream:{runId}:{epoch}` 无缝接续（若 Stream 已过期则回落读 DB 终态）；
  - 同步覆盖 `chatTest.ts`、`skill/debugChat.ts` 以及共用续流的 `packages/service/core/ai/auxiliaryGeneration/stream.ts`，完成后移除旧 `resume.ts` 镜像双写逻辑。

---

### 3.5 HTTP 契约、租约交接、4 条线上护栏与单测隔离（PR 2）

#### 1. HTTP 同步契约与租约交接

- HTTP 入口继续同步执行轻量 `auth` + 限流检查 + 积分初检 + `preChatRound`（5–15ms），**100% 保留现有 `401 / 403 / 409 (ChatGeneratingConflictError) / 400` 同步错误响应**；
- `preChatRound` 持有的 `generationLease`（`packages/dal/redis/lease/chat/chatGenerationLease.ts`）载荷升级为向后兼容 JSON：`{ token, runId, epoch, recovery }`；
- HTTP 侧一旦 `queue.add(workflowRealtime, { runId })` 成功，**释放权即移交 Worker**（HTTP `finally` 不再释放已交接的租约，避免 v2 客户端断连时误释放运行中的租约）；
- Worker 出队后调用既有原子 Lua `updateToken` CAS 接管租约并启动 10s 续租：
  - **续租策略修正**：仅当 Redis 明确返回“当前值已不匹配（CAS 失租）”时才触发本地 `stopSignal` 中止本机 Run；遇到临时网络抖动/Redis 超时仅记录告警重试，**严禁因 Redis 瞬时闪断杀光全站运行中的对话**。

#### 2. 4 条线上硬护栏

1. **排队超时 503（防 Worker 打满时前端无限挂死）**：
   - HTTP 投递任务后等待 Worker 写出首个开始信号（或首帧），若超过排队等待 SLO（默认如 `15_000ms`）Worker 仍未领走：尝试 `job.remove()`；若移除成功则释放 `generationLease`、清理 `wf:input:{runId}` 并向客户端返回 `503 Service Unavailable`（若刚好已被 Worker 领走则转正常流消费）。
2. **Redis 内存水位本机降级（防撞 `noeviction` OOM 且不误杀正常对话）**：
   - 沿用 `5s` 周期单飞 `INFO MEMORY` 检查，探测目标为实际使用的 Stream Redis（探测持续失败超过 `30s` 宽限期自动 fail-open）；
   - 当 `maxmemory > 0` 时：共享默认 `REDIS_URL` 维持 `used_memory / maxmemory >= 0.5`；独立纯内存 `STREAM_REDIS_URL`（推荐配置 `volatile-ttl` 淘汰策略）放宽至 `used_memory / maxmemory >= 0.85`；当 Docker 默认 `maxmemory === 0` 时启用**绝对字节兜底阈值**（共享默认 `4 GiB`、独立默认 `1 GiB`，均支持 `STREAM_REDIS_UNBOUNDED_MAX_BYTES` 覆盖或设 `0` 关闭）；
   - 触发水位红线时**不返回 `503` 拒绝新对话**，而是自动降级为**当前 API Pod 本机直跑**（不写 `wf:input` / `wf:result` / `wf:stream`、不入队 `workflowRealtime` BullMQ，零历史帧堆积，仅牺牲本轮跨 Pod 续传；持久化流式会话静默写入绑定同 `token` 的 `stream:resume:unavailable(memoryPressure)` 标记并由当前 API Pod 保留原 `token` 续租至落盘完成，纳入阶段 A 优雅停机排空；注意 BullMQ 排队超时仍严格返回 `503`，绝不回落至 API Pod）。
3. **防观察者假死**：
   - 读侧若连续超过 `65s`（略大于 60s 租约 TTL）未收到任何新帧且查询 `generationLease` 已消失/不属于当前 `runId`：回查一次 DB 终态（若已完成则补齐收尾），若仍无终态则返回明确错误帧结束 SSE，释放 HTTP 连接。
4. **v1 断连即停（阶段一基线；阶段二已由统一 V1/V2 断连不中止后台语义取代，见 §2.1、§4.1）**：
   - 阶段一在 `apiVersion === 'v1'` 保留原 `clientAbortTracker` 语义：当客户端主动断开连接且本进程**不处于 `draining` 停机状态**时：
     - 若任务尚未被 Worker 领取 → 直接 `job.remove()` 并释放租约；
     - 若任务已在 Worker 运行 → 调用现有 `setAgentRuntimeStop` 经 Redis 停止标记通知 Worker 立即止损。
   - **阶段二变更**：为保障受控自动续跑与最终干净落库，阶段二已移除 V1 断连中止分支，统一 V1/V2 网络断连行为（仅退订 SSE，不中止后台执行），仅显式调用 Stop 接口才中止运行。

#### 3. 单测兼容（零破坏现有 Vitest 套件）

- 抽取极薄传输接口 `WorkflowRunTransport`（仅 `enqueue` + `subscribeStream` 两个方法），默认生产绑定 BullMQ + `WorkflowStreamMux`；
- 在默认 Vitest 环境中（对应 `test/mocks/common/bullmq.ts` 的空桩场景），通过依赖注入切换为进程内 Loopback 传输实现，直接驱动同一套 Run 执行内核与流编解码逻辑，确保仓库既有全部对话/工作流单测无需启动真实 Redis 即可全绿通过。

---

## 四、阶段二详细设计：多代次防重闭环 + 轻量纯 DB 节点级备忘续跑 + 统一 V1/V2 受控重试与前端自愈

> **目标**：在阶段一 Run 级 MQ + 流通道稳定运行的基础上，以**主仓单分支 / 单 PR（零 `pro/` 改动、零 OceanBase 适配混入）**落地 **多代次（`epoch`）MongoDB 防双写与刷盘先于备忘的防双扣 + 纯 DB `chat_step_memos`（7 天 TTL）节点级备忘续跑 + `chat_item_responses.data.(runId, runEpoch)` 读时替换 + 极简 3 态机统一 V1/V2 自动续跑（默认最多 3 次） + Web 端 `streamReset` 静默清泡与 `5s → 5min` 指数退避 SSE 自动重连**。
>
> **零外部 API 破坏 & 遵循 DAL 分拆规范**：对外 **OpenAPI 零变更**（不新增对外显式续跑 HTTP 接口）、`pro/` 零改动、`chat_checkpoints` / `performance.ts` / `debug.ts` / 部署 `.yml`/`.yaml` **零改动**；遵循 `.agents/code/dal.md#phase-1b-过渡期边界`（普通 PR 不改 OceanBase），本 PR 仅落地 MongoDB 与 DB 无关共享契约，OceanBase 适配（`chats` 代次列迁移、`chat_step_memos` 建表与双库对拍）另开独立 OceanBase PR 承接。

### 4.1 统一接管、按代独立 Job 与前端断流自愈分层架构

将“服务端 Worker 崩溃/停机接管”与“客户端 HTTP/SSE 断连退避重连”清晰解耦为两层职责：

#### 1. 后端 MQ 恢复层：按代独立 Job + 极简 3 态机（`wf:run:{runId}`），统一 V1/V2 默认最多自动续跑 3 次

- **触发原则（只重试进程级故障，绝不盲目重试业务报错）**：
  - **普通业务失败**（模型报错、鉴权/配额不足、用户配置错、代码抛错）：保持 `attempts: 1`，直接失败结束，**不触发 Run 级重试**；
  - **进程级故障**（发版优雅停机排空超时 `shutdown`，或 Worker 硬崩/OOM/`SIGKILL` 触发 BullMQ `maxStalledCount: 1` `stall`）：由统一调度器 `scheduleWorkflowEpochRecovery`（`packages/service/core/workflow/transport/recovery.ts`）裁决后立即投递独立新代次 Job `job(runId, epoch + 1)`（`delay = 0`；硬崩场景 BullMQ `lockDuration: 30s + stalledInterval: 10s` 天然提供 30–40s 冷却间隔，无需 MQ 延迟队列与租约拉长）。
- **默认续跑上限**：`MAX_WORKFLOW_RECOVERY_ATTEMPTS = 3`（`MAX_WORKFLOW_RECOVERY_EPOCHS = 4`，即初跑 `epoch 1` + 最多 3 次自动续跑 `epoch 2..4`），第 4 次进程故障熔断落盘 `interrupted` 并推送终止帧解锁前端。
- **极简 3 态机（`packages/dal/redis/workflow/runState.ts`，键 `wf:run:{runId}`）**：
  - `running`（当前代次活跃执行）→ `scheduled`（`planRecovery` 原子切态并立即阻断旧代次 `patchMetadata`/`claimTerminal`；入队确认失败时支持 `rollbackScheduledRecovery` 回滚）→ `running(E+1)`（继任 `job(runId, E+1)` 调用 `activateScheduledEpoch` 原子激活）→ `terminal_sealed`（终态封口）；
  - 通过 `inFlightVisibleStream`（流式节点首次写出可见帧前经 `WorkflowStreamWriter` 同步钩子原子置 `1`，节点落备忘后立即清回 `0`）与激活时原子锁存的 `recoveredWithDirtyVisibleStream`，在后端始终续跑的前提下精准告知纯追加 SSE 客户端本次续跑是否需要报错断连防拼字。

#### 2. 场景最终裁决矩阵

| 场景 | 停机超预算 / Worker 硬崩接管裁决 | 新代次（`epoch + 1`）行为 | 用户 / 调用方体感 |
| :--- | :--- | :--- | :--- |
| **1. Web ChatBox（`x-fastgpt-stream-reset: 1`）任意阶段**（含已吐字、外部写、非流式、定时任务） | **自动续跑**（最多 3 次，`epoch 1..4`）→ `planRecovery` 进入 `scheduled(E+1)` 并投递独立 `job(runId, E+1)`。 | 激活后发 `event: streamReset({ epoch, reason })`（仅在未触发用户 Stop 时）；跳过列表节点原地重算；已完成备忘节点按 `(runId, memoKey)` 命中短路、按 DAG 拓扑序回放已过审可见输出并经 `chat_item_responses` 预加载回放 V2 卡片（`emitOnly` 零重复写库、跳过 `usagePush` 零重复扣费）；直接 `httpRequest468`/`tool` 自动携带 `X-FastGPT-Idempotency-Key`。 | **完全无感自愈**（无需刷新、不拼乱码、不重扣费）。 |
| **2. `/v1` 或纯追加客户端 — 场景 2（未吐字，或流式节点已备忘清位后下游崩溃）** | **自动续跑**（最多 3 次，`epoch 1..4`）。 | `recoveredWithDirtyVisibleStream = false`，不发 `streamReset`、`replayVisibleOutputOnMemoHit: false`，命中备忘静默跳过上游与计费，无感衔接下游流式输出。 | **协议零变更**，拿到完整正确结果。 |
| **3. `/v1` 或纯追加客户端 — 场景 1（流式节点中途崩溃，`inFlightVisibleStream = 1`）** | **后台照常自动续跑**（最多 3 次，`epoch 1..4`），确保最终完整干净结果落库（`stream: false` 直接拿完整 JSON）。 | `recoveredWithDirtyVisibleStream = true`，`epoch + 1` 向流发出 `streamReset`；`httpRunner` 检测到 `!supportsStreamReset` 时触发 `onDirtyStreamReset` 以显式中断错误关闭脏 SSE 连接（绝不把新回答拼在半截旧回答后），同时不中止后台执行。 | 纯追加流不拼双份乱码，后台结果干净落库可刷新或重查。 |
| **4. 超过 3 次续跑上限 / 封口后硬崩** | **熔断收敛** → 通过 `epoch` CAS 落盘 `interrupted`（保留最近代次已过审半截）→ 释放租约 → 写终止帧解锁前端。 | 不再重投。 | 避免无限自旋，气泡保留半截并立即解锁。 |

#### 3. 前端 SSE 断流自动重连层（`5s → 5min` 指数退避，与沙盒 WS 同源复用）

解决 API Pod 重启、单副本重启、网关 `502/503/504` 与客户端网络闪断时 SSE 断开的问题：

- **共享退避引擎**：抽离 `projects/app/src/web/common/utils/reconnectBackoff.ts`（`createExponentialReconnectController` + `subscribeNetworkChangeOnce`），Sandbox WS 继续使用 `3s → 5min`，Chat SSE 使用 **`5s → 5min`**（`5s → 10s → 20s → 40s → 80s → 145s`，共 6 次精确覆盖 300s，并监听 `window.online` 与 `navigator.connection.change` 立即唤醒重试）；
- **传输错误精确分类**：`$ssefetch` / `$resumefetch`（`projects/app/src/web/common/api/fetch.ts`）严格区分正常终态（`[DONE]`、`event: error`、`resumeCompleted`；非终态 `resumeUnavailable` 仅通知降级长轮询，不标记终态）与传输中断（网络错误 `0`、`502/503/504`、未收终态帧的意外 EOF），并在错误回调中抛错关闭 `@fortaine/fetch-event-source` 内置重试，由 `useChatResume` 退避控制器统一调度；同时对 5 个 Web ChatBox 端点自动附带 `x-fastgpt-stream-reset: 1`，收到 `streamReset` 立即清空打字机 `responseQueue` 并重置 `responseText`；
- **静默无缝接力与防重复拼接**：`useChatGenerate` 对建连后断流（`isTransportError && streamOpened`）保持 `loading`/`generating` 态无感移交 `useChatResume`（建连前 POST 失败仍维持原报错与草稿恢复）；`useChatResume` 驱动 `5s → 5min` `/api/core/chat/resume` 自动重连，在 `streamReset` 或重连首条 `catchup` 可见输出到达前调用共享 `resetActiveAiBubble()` 清空气泡、`responseData` 与 `subAgentStreamStore`（按 `epoch` 单调递增去重），进入 `live` 或收到 `completedChat` 时重置退避窗口，支持退避等待期随时点击「停止」/切会话/离页即时取消；`/api/core/chat/resume` 在 `WorkflowStreamMux` 路径补齐 `10s` `: ping` 注释帧防反向代理静默断连。

---

### 4.2 多代次（`epoch`）防双写、停止隔离与刷盘先于备忘的防双扣设计

#### 1. 会话与落库 `epoch` CAS 守卫（本 PR 落地 MongoDB，OceanBase 独立 PR 承接）

- **流通道天然隔离**：阶段一已采用 `wf:stream:{runId}:{epoch}` 分 Key，旧 Zombie Worker 只会写进无人订阅的旧 Stream Key 并随 TTL 过期，**阶段二流通道零改造**。
- **`chats` 新增可选字段（MongoDB 落地 + 兼容共享契约）**：在 `packages/dal/db/repos/chat/mongo/schema.ts` 与 `repo.ts` 新增可选 `genRunId` / `genEpoch` / `genFinalized`（纯向后兼容，零存量回填）；`ChatRepository` 中新增的 `findGenerationStateBySourceChatId` 与 `claimGenerationEpoch` 暂标为可选以保持既有 OceanBase 实现可编译、零改动。运行期由 `packages/service/core/chat/generationEpoch.ts` 的 `supportsChatGenerationEpoch()` 检测当前方言是否支持多代次 CAS：已适配方言严格执行代次认领与冲突拦截，未适配方言回退单轮执行并禁用无保护的跨代接管与备忘重放，待独立 OceanBase 适配 PR 补齐后收紧。
- **CAS 守卫与未适配方言的事务内 `onlyIfPending` 原子收尾规则**：
  - **已适配方言（MongoDB `generationGuard`）**：Worker 开跑领取新代次时原子推进 `chats.{ genRunId: runId, genEpoch: epoch, genFinalized: false }`（条件为无活跃代次或旧 `genEpoch < epoch`）；`finalizeChatRound`、`updateInteractiveChat`、`failChatRound` 均在更新条件中校验 `{ genRunId: runId, genEpoch: epoch, genFinalized: { $ne: true } }`；`saveChat` 事务外的 `app_chat_logs` 统计累加（`$inc`）仅在主事务 CAS 命中返回 `modifiedCount === 1` 时触发，彻底根除僵尸写者二次覆写与统计双倍累加。
  - **未适配方言（`saveChat.ts` + `generationEpoch.ts` 原子事务内 `onlyIfPending` 守卫）**：当 `!generationGuard`（如未适配代次 CAS 的 `ChatRepository` 方言或无 `runId` 锚定的僵尸超时兜底）时，`failChatRound({ onlyIfPending: true })` 与 `finalizeChatRound({ onlyIfPending: true })` 严格遵循 **先写锁 `chats`、再事务内判 `chatitems(AI)` 待完成态** 的统一锁序（`markRoundFailed` / `finalizeRound` 先获取 `chats` 行/文档写锁，消除死锁，再在同事务内按 `PREPARED_AI_INSPECTION_FIELDS` 读取 `chatitems(AI)` 并以 `isPreparedAiItemCommitted(aiItem)` 校验是否仍为未落盘空占位）。一旦发现 AI 消息已提交（非空 `value`、`errorMsg` 或 `durationSeconds`）或记录缺失，即抛出内部中止哨兵触发事务干净回滚（撤销对 `chats` 的写入且不触发重试与 `app_chat_logs` 累加），向上返回结构化 `FailChatRoundOutcome`（`'settled' | 'already_committed' | 'superseded' | 'unknown'`）并保持 DAL I3 `DbTransactionOutcomeUnknownError` 透传；由此在零 OceanBase 仓储改动前提下，于 OceanBase 默认 `READ COMMITTED` 与 MongoDB WiredTiger 快照隔离下双向关闭 `finalizeChatRound` 与 `failChatRound` 的并发覆盖竞态。
- **Stop 信号按 `runId` 隔离**：`WorkflowStopSignalCache`（`packages/dal/redis/caches/workflowStopSignal.ts`）携带/校验 `runId`，避免上一代/并发换轮的清理动作误删新一轮刚写入的停止标记。

#### 2. 极简防双扣设计（零 `usage_items.dedupeKey`，零 `pro/` 改动）

- **先刷盘账单、再落盘备忘**：节点完成后在 `saveMemo` 之前先执行 `nodeResponseSink.flush()` 与根层 `flushUsage()`，确保账单提交先于备忘生效；
- **备忘命中直接跳过 `usagePush`**：`epoch > 1` 命中 `chat_step_memos` 时不再调用 `usagePush`，彻底避免重复写入 `usage_items` 与双扣团队套餐余额（且无需给 `usage_items` 加字段、加局部唯一索引或改 `pro/admin` 结算逻辑）；
- **外链 / API Key 总额防少计**：备忘载荷在 `nodeSummary.totalPoints` 保留各已完成节点的积分汇总，`realtimeWorker.ts` 计算外链/API Key 本轮总消耗时取 `Math.max(dispatchRes.workflowRuntimeSummary?.totalPoints ?? 0, flowUsagePoints)`，避免因备忘跳过 `flowUsages` 造成 API Key 额度漏记；
- **子容器崩溃窗口“宁漏不重”与汇总口径边界**：`loopRun`/`parallelRun`/`appModule` 等编排子容器自身不落备忘，其内部已完成子节点落备忘后若在子容器汇总上报根层计费前进程崩溃，续跑命中内部子节点备忘跳过 `usagePush` 时，尚未上报根层的子计费可能丢失（坚持「宁漏不重」而不引入跨节点分布式账单事务）；因此崩溃恢复场景下 `workflowRuntimeSummary.totalPoints` 与团队实际入账扣费金额并非严格恒等。

---

### 4.3 节点级结果备忘仓储 `chat_step_memos`（纯 DB，7 天 TTL）

遵循 `AGENTS.md`、[多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md) 与现有 `chat_*` 域命名规范（对齐 `chat_checkpoints`、`chat_item_responses`、`chat_subagent_items`），新建域仓储 **`packages/dal/db/repos/chatStepMemo/`**：

```text
packages/dal/db/repos/chatStepMemo/
├── repo.type.ts           # 【公开】ChatStepMemoDomainDTO、Write/Read Schema、ChatStepMemoRepository 契约
├── repo.ts                # 【公开】defineRepoToken('ChatStepMemoRepository', { mongo })（普通 PR 仅注册 MongoDB）
└── mongo/                 # 【私有】defineMongoCollection({ name: 'chat_step_memos', datasource: 'main', indexes })
    ├── schema.ts
    └── repo.ts
```

> 说明：遵循 `.agents/code/dal.md#phase-1b-过渡期边界`（普通 PR 不改 OceanBase），`chatStepMemo` 本 PR 仅落地 MongoDB 仓储并在 `packages/dal/package.json`、`packages/dal/db/repos/registry.ts`（`coreMongoCollections`）完成注册（不改 `coreOceanBaseDdls`、`oceanbase/migrations` 与 `PENDING_OCEANBASE_REPOS`）；硬删除通过 `deleteBySource({ chatIds, limit })` 纳入 `deleteChildPage` 2,000 行分批预算（按 `ChatStepMemoRepoToken.supportsDialect` 动态参与，不影响混合模式既有链路），软删（`delHistory`/`clearHistories`）与 `rebindChatId` 对齐 `chat_items`/`chat_subagent_items`/`s3_ttls` 策略不入主事务，依托 `runId` 隔离与 7 天 TTL 自然回收。OceanBase 建表、迁移与双库对拍在独立 OceanBase 适配 PR 中集中补齐。

#### 1. 领域模型与 Schema

```ts
export const CHAT_STEP_MEMO_TTL_SECONDS = 7 * 24 * 60 * 60; // 默认 7 天自动过期清理（覆盖超长工作流且零额外 Cron/updateMany 写放大）

export const ChatStepMemoDomainReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: strictEnum(Object.values(ChatSourceTypeEnum), {
    reason: '备忘归属会话源类型必须与枚举一致'
  }),
  sourceId: EntityIdSchema,
  chatId: z.string().min(1),
  runId: z.string().min(1),
  epoch: z.number().int().min(1),
  /** 确定性节点执行键：`${scopePath}::${nodeId}::${activationIdx}`（循环/并行迭代下标已编码在 scopePath 内）。 */
  memoKey: z.string().min(1),
  /** 纯 DB 结构化输出载荷（不拷贝 `nodeResponse` 与 `usages`；超 15 MiB 或底层超限直接跳过不截断）。 */
  outputPayload: z.record(z.string(), z.unknown()),
  /** 关联 `chat_item_responses` 的确定性节点详情 ID（供 `streamReset` 续跑按需回放卡片）。 */
  nodeResponseId: z.string().min(1).optional(),
  createdAt: PersistedDateSchema,
  expiresAt: PersistedDateSchema
});
```

#### 2. 托管索引设计（严格遵守 `fg_` 前缀与 ≤ 63B 约束）

| 索引名 | 长度 | 键 | 选项 / 用途 |
| :--- | :--- | :--- | :--- |
| `fg_chat_memo_run_key_u` | 22B | `{ runId: 1, memoKey: 1 }` | `unique: true`；O(1) 写入防重与续跑按 `runId` 批量预加载本轮备忘。 |
| `fg_chat_memo_expire_ttl` | 23B | `{ expiresAt: 1 }` | `expireAfterSeconds: 0`（Mongo TTL 自动清理）；最长 7 天自动回收。 |
| `fg_chat_memo_chat_idx` | 21B | `{ sourceType: 1, sourceId: 1, chatId: 1 }` | 覆盖会话/应用删除时的级联物理清理。 |

---

### 4.4 `WorkflowQueue` 备忘回放、`runEpoch` 详情读时替换、3 态机接管与前端自愈

1. **确定性键、幂等头与在途可见流追踪**：
   - `WorkflowQueue`（`packages/service/core/workflow/dispatch/queue.ts`）为每个 `(scopePath, nodeId)` 维护确定性局部激活计数器 `activationIdx`；
   - 直接画布外部 HTTP/工具节点（`httpRequest468`、`tool` 及历史 `systemTool-*`）自动通过节点上下文透传确定性 `X-FastGPT-Idempotency-Key: ${runId}:${memoKey}`（用户显式配置 Header 优先，且在 `getChildContext` 严格隔离，绝不泄漏进 `agent`/`toolCall` 内部子工具）；
   - 流式节点在首次写出可见流帧前通过 `WorkflowStepMemoContext.beginInFlightVisibleStream()` 与 `WorkflowStreamWriter` 的同步前置钩子 `ensureInFlightVisibleStreamPersisted()` 严格 happens-before 置位 `wf:run.inFlightVisibleStream = 1`，节点落备忘后立即经 `endInFlightVisibleStream()` 清回 `0`；Worker 运行期心跳同步续期 `wf:input:{runId}` 与 `wf:run:{runId}` TTL。
2. **极简纯 DB 备忘与 `epoch > 1` 拓扑回放（收口于 `packages/service/core/workflow/memo/context.ts`）**：
   - `SKIP_MEMO_NODE_TYPES`（26 个纯内存/容器/交互节点）不写备忘；其余已完成节点（12 个 + `systemTool-*`）由 `WorkflowStepMemoContext`（`packages/service/core/workflow/memo/context.ts`）统一负责运行期预加载、15 MiB 字节上限守卫与 Mongo 超限跳过（`10334`/BSON 超大直接跳过绝不截断，零 S3 溢出；需注意非确定性上游未落备忘重算后，不保证下游数据依赖一致性与幂等键语义，超 15 MiB 或普通存储失败均可能触发）以及 `toolResponseRef` 去重编码，在 `nodeResponseSink.flush()` 与根层 `flushUsage()` 后直接通过 `ChatStepMemoRepoToken` 纯 DB 写入 `chat_step_memos`。单表写入采用 `epoch <=` 单调守卫（旧代次遇高代次已落盘直接返回 `stale` 不覆盖）并叠加写前 `wf:run` `running` 状态校验，不引入逐节点跨 `chats` 多文档事务；其明确残余边界为：若旧代次僵尸在写前通过 `wf:run` 校验瞬间切换代次，随后向尚为空的 `memoKey` 迟到插入，该次写入可能落地，但后续更高代次写入仍可按 `epoch <=` 单调覆盖，且最终会话落库仍由 `chats.genEpoch` CAS 严格把关；
   - `epoch > 1` 启动时由 `WorkflowStepMemoContext.preload()` 按 `runId` 一次预加载全量备忘，严格按 `(runId, memoKey)` 命中短路恢复输出、跳过上游调用与 `usagePush`；仅当 `replayVisibleOutputOnMemoHit: true`（`streamReset` 续跑）时额外从 `chat_item_responses` 预加载节点详情并通过 `nodeResponseSink.emitOnly` 按 DAG 拓扑序回放已过审可见输出与 V2 节点卡片（零 DB 重复写行）。
3. **节点详情与子 Agent 防重（零 DDL/索引/OpenAPI 变更）**：
   - `chat_item_responses.data` 落库时由 `WorkflowNodeResponseWriter` 附带可选 `{ runId, runEpoch }`；读时合并（`packages/global/core/chat/utils/mergeNode.ts`）在同一 `runId` 内按高 `runEpoch` 整条替换低 `runEpoch`、对非容器节点（如 `agent`/`toolCall`）裁剪废弃旧代次子树、对容器节点（`loopRun`/`parallelRun`/`appModule` 等）保留已备忘旧代次子节点、对跨交互轮次不同 `runId` 照常累加，并在展示出口（`nodeResponseStorage.ts`）剥离 `runId`/`runEpoch` 保持 OpenAPI 零变更；`preview` 视图同步经 `dedupePreviewNodeResponsesByRunEpoch` 去重；
   - `chat_subagent_items` 的 `subSessionId` 经只读 `stepExecutionIdentity` 按 `(runId, memoKey, callId)` 确定性派生（仅在 `epoch > 1 && runSeq === 1` 时把同确定性 ID 的唯一索引冲突视为幂等命中）；**边界说明**：因 `agent` 整节点跨代重跑需重新调用 LLM，仅当 LLM 复现相同 `callId` 时生效，若 LLM 重跑生成了不同的 `callId` 将产生新的 `subSessionId`。
4. **复用 `workflowRealtime` / `workflowAsync`、独立代次 Job 与 `WorkflowStreamMux` 多代跳跃**：
   - 直接复用阶段一 `workflowRealtime` / `workflowAsync` 队列（阶段一尚未单独发版，不引入额外 `V2` 队列或排空 Worker），队列 Worker 启用 `maxStalledCount: 1`、`lockDuration: 30_000`、`stalledInterval: 10_000`（`attempts: 1`，普通业务报错不重投）；非流式结果键统一为 `wf:result:{runId}:{epoch}` 与流通道对称；
   - 停机交接与硬崩 stall 共用 `scheduleWorkflowEpochRecovery`（`packages/service/core/workflow/transport/recovery.ts`）：按 `wf:run:{runId}` 3 态机裁决并投递独立 `job(runId, epoch + 1)`（最多 3 次自动续跑，覆盖 `epoch 1..4`），入队回执丢失按 `hasNextJob` 核验并在确认未入队时原子 `rollbackScheduledRecovery`；`WorkflowStreamMux.detectHigherEpoch` 按最高候选代次倒序探测，一次直达最新存活代次。
5. **前端 `streamReset` 静默清泡与 `5s → 5min` 指数退避 SSE 重连**：
   - 抽离 `reconnectBackoff.ts` 与 Sandbox WS 共用；ChatBox 5 端点附带 `x-fastgpt-stream-reset: 1`，`$ssefetch`/`$resumefetch` 识别传输中断与 `streamReset` 清队，`useChatGenerate` 与 `useChatResume` 协同完成 `5s → 5min` 自动重连、网络恢复即刻唤醒、首帧清泡防重拼及随时可停止收尾。

---

### 4.5 明确延后项（不在阶段二本分支）

1. **`pro/admin` 商业流式渠道 MQ 化**：企业微信、飞书、钉钉、公众号回调迁入 BullMQ + `WorkflowStreamMux` 延后单列；
2. **Agent 内部多轮循环逐轮断点续跑**：`agent` 节点内单轮工具调用级恢复延后单开 PR 实现；
3. **超大节点备忘输出 S3 溢出**：当前纯 DB 持久化（15 MiB 安全上限超限跳过不截断），超大输出溢出后续独立 PR 评估；
4. **节点重跑 UI 徽标与可视化展示**：`WholeResponseModal` 节点重试次数/状态 UI 标记后续按产品需求另行补齐；
5. **单节点进程内瞬时故障重试**：LLM 429 / HTTP 502 等节点级退避重试属独立节点配置需求；
6. **对外显式续跑 HTTP API**：本次保持对外 OpenAPI 零变更。

---

## 五、历史兼容、跨仓（`pro/`）与滚动升级影响

| 变更点 | 存量数据与旧 Pod 滚动兼容分析 | 升级 / 回滚动作 |
| :--- | :--- | :--- |
| **`QueueNames.workflowAsync` / `workflowRealtime`** | 新增队列名，不干扰存量 12 个 BullMQ 队列；新版 `cron.ts` 启动补扫与整点扫描复用同一 `TimerIdEnum.scheduleTriggerApp` 锁，可在滚动升级窗口内避让旧版已持有的 59 分钟整点锁。**注意遗留边界**：已发布 `<= v4.18.3` 的启动补扫（`cron.ts` 启动即裸调 `getScheduleTriggerApp()`）无锁且在执行完成后才推进 `scheduledTriggerNextTime`，若旧版 Pod 在混合窗口或回滚期重启，其无锁启动补扫仍可能与新版整点扫描重叠。全部实例升级到本版本（含 PR 1）后，后续升级全面严格互斥。 | **无需改部署 YAML**。**从 `<= v4.18.3` 升级**：对含非幂等定时触发的环境，按“先优雅停止旧版 Pod 并确认在途定时任务退出 → 再启动新版 Pod”切换，避免旧版无锁启动补扫与新版扫描重叠（若确认无到期/在途定时任务且窗口内不重启旧 Pod，可避开 `:00` 整点边界快速完成全量替换）。**回滚至 `<= v4.18.3`**：① 避开整点 `:00` 扫描窗口并确认本轮扫描与投递已结束，**保留新版消费者在线消费**，直至确认 `workflowAsync` 队列的 `waiting` 与 `active` 均归零（注意：直接向最后一台新版 Pod 发 `SIGTERM` 会先暂停拉新、仅排空 `active`，无法消费已积压的 `waiting`）；② 再向剩余新版 Pod 发送 `SIGTERM` 退出并复核 `waiting`/`active` 为零（若仍有积压则先恢复新版消费清空）；③ 确认全部新版 Pod 已退出且队列为空后，再启动旧版 Pod。 |
| **`generationLease` 载荷新增 `runId` / `epoch`** | `packages/service/core/chat/generationLease.ts:27` `parseLeaseValue` 已有向后兼容解析，新增字段均设为可选，旧 Pod 仍可正常识别 `token` 与 `recovery`。 | 无需迁移，滚动窗口内新旧 Pod 互不报错。 |
| **`WorkflowStreamMux` 取代旧 `streamResume`** | 过渡窗口内 `/api/core/chat/resume` 优先按 lease 中的 `runId` 读新流键，若读到旧格式 lease（无 `runId`）则平滑回落旧逻辑，待全集群滚动完毕后移除旧镜像写路径。 | 零中断滚动切换。 |
| **`performance.ts` 并发配置（如需动态热更新）** | 若需向共享 `system_instance_configs` 增加工作流队列并发度字段，**必须分两步**：先在 N 版将 `z.strictObject` 放宽为 `z.object` 同步发布主仓与 `pro/`，再在 N+1 版写入新字段，避免旧 Pod 抛 `ZodError`。阶段一先用模块常量可完全规避此风险。 | 阶段一零兼容风险。 |
| **`chats.genRunId` / `genEpoch` / `genFinalized`（阶段二）** | MongoDB 为可选新增字段，存量文档无需回填；共享契约新增方法暂标可选以保持既有 OceanBase 仓储可编译；完全不改 `usage_items` 与 `pro/`。 | 遵循 Expand-Contract；无需 `pro/` 联动发布；OceanBase 列迁移由独立适配 PR 补齐。 |
| **`chat_step_memos`（阶段二）** | 全新独立 MongoDB 集合，所有索引均带 `fg_chat_memo_*` 前缀，启动期异步只增补建，纯 DB 7 天 TTL 自动过期。 | 零破坏性，可安全回滚；OceanBase 建表与迁移由独立适配 PR 补齐。 |
| **`chat_item_responses.data.(runId, runEpoch)`（阶段二）** | 落在现有动态 `data` JSON 载荷内（无 DDL/索引变更），展示出口自动剥离保持对外 OpenAPI 零变更；旧记录无字段时维持原有累加合并兼容语义。 | 零迁移，向前向后兼容。 |
| **复用 `workflowRealtime` / `workflowAsync`、`maxStalledCount: 1` 与 `wf:run:{runId}` 3 态机（阶段二）** | 阶段一 `#9034` 尚未单独发版，直接复用 `workflowRealtime` / `workflowAsync`（`maxStalledCount: 1`，每代次独立 `job(runId, epoch)`，最多自动续跑 3 次）并统一 `wf:result:{runId}:{epoch}`；**明确排除阶段一与阶段二消费者混布**（禁止两版 Pod 共享同一 Redis 并发消费上述队列）；`WorkflowStopSignalCache` 保持对 `<= v4.18.3` 旧纯 UUID 停止信号的兼容解析；前端通过可选请求头 `x-fastgpt-stream-reset: 1` 协商启用 `streamReset`，未携带该请求头的旧版浏览器标签页与 `/v1` 客户端在干净续跑下保持无感兼容，若续跑命中在途脏可见流则显式收到 `stream_truncated` 错误收尾。 | **从 `<= v4.18.3` 升级**：无需改部署 YAML，直接平顺启用工作流 BullMQ 与多代次自愈（不经过阶段一混布窗口；若内部预览环境曾运行阶段一 Pod，须先停尽阶段一消费者并排空队列后再切阶段二）。**回滚至 `<= v4.18.3`**：先排空 `workflowRealtime` 与 `workflowAsync` 队列至 `waiting`/`active` 归零后退出新版 Pod，再切回旧版。 |

---

## 六、具体可观测验收场景（端到端验证基线）

以下 6 个具体场景作为各阶段合入前的核心验收标准，明确**保留的行为、错误暴露位置及观察方**：

1. **场景 1（PR 1：多副本定时任务不重跑、不双扣费）**：
   - **操作**：部署 2 个以上副本同时启动或到达整点触发某带 HTTP 节点的定时应用；模拟工作流内节点抛错。
   - **可观测结果**：全集群仅 1 个副本 CAS 抢占时间槽成功并入队 1 条 `workflowAsync` Job；节点抛错后仅执行 1 次并落盘 `failChatRound` 失败记录，**绝不触发外层二次重跑与双倍计费**；应用运维者在运行日志与账单明细中观察到精确 1 条记录。
2. **场景 2（PR 1：滚动发版优雅停机不断库、不临死抢单）**：
   - **操作**：Pod A 正在执行一个 15s 的工作流，同时向 Pod A 发送 `SIGTERM`，并由 Pod B 持续向队列投递新任务。
   - **可观测结果**：Pod A 立即 `pause` 不再抢走 Pod B 投递的新任务（新任务全由 Pod B 消费）；Pod A 上正在跑的 15s 任务在排空预算内正常跑完并成功写入 Mongo/OceanBase，**日志中零 DB/Redis 已关闭报错**；若某任务耗时 60s 超过排空预算，Pod A 主动触发 `shutdown` 停止信号在 ~1s 内落盘 `interrupted`、释放 `generationLease` 并写出终止帧，健康 Pod B 上的客户端立即收到结束状态并解锁输入框，不干等 60s。
3. **场景 3（PR 2：高并发实时 SSE、断线续流与 `detail=true` 完整一致）**：
   - **操作**：客户端发起 `/v2/chat/completions`（带 `detail=true`、多轮交互与私有 S3 上传文件），输出中途刷新浏览器触发 `/api/core/chat/resume`，并同时开启另一个标签页订阅同一会话。
   - **可观测结果**：Worker 经 `AuthorizedFileManifest` 正常读取私有文件且入口审核仅记 1 条审计；多标签页并发续流均完整收到不缺字的 SSE 流（无读者误 `DEL` 删流）；结束时 `flowResponses` 完整补发且 `moderationRecords` 按各自订阅者权限裁剪；API Pod 的 Redis 连接数保持常数级而非随对话数线性增长。
4. **场景 4（PR 2 阶段一基线：排队超时 503、内存水位本机降级与 v1 断连即停）**：
   - **操作**：① 压满 `workflowRealtime` 并发使新请求排队超时；② 触发 Stream Redis 内存水位红线（共享 `50%` / 独立 `85%`）；③（阶段一基线）v1 客户端在回答中途主动断开连接。
   - **可观测结果**：① 排队超时仍由 HTTP 接口直接向调用方返回 `503`（不静默丢流、不挂死、不漏租约）；② 内存水位触发时不返回 `503`，自动在当前 API Pod 本机直跑完成流式/非流式响应（零 `wf:input`/`wf:result`/`wf:stream`/BullMQ 写入、零帧堆积、持久化流式写入同 `token` 的 `memoryPressure` 不可续流标记、租约正常续租并在落盘后释放）；③（阶段一基线；**阶段二已由统一 V1/V2 断连不中止后台语义取代，见 §2.1、场景 6**）v1 断连后未开跑任务直接出队移除，已开跑任务在 Worker（或本机降级内存 AbortSignal）毫秒~百毫秒级中止止损，不继续烧 token。
5. **场景 5（阶段二：全周期受控续跑、最多 3 次自动接管与前端 `streamReset` + `5s → 5min` 断流自愈）**：
   - **操作**：① Web ChatBox（带 `x-fastgpt-stream-reset: 1`）执行含「知识库检索 → 分类 → HTTP POST（带自动 `X-FastGPT-Idempotency-Key`）→ 流式回答」的工作流，分别在吐字前/吐字中遭遇停机交接与 Worker 硬崩（连续 1–3 次），并模拟 API Pod 重启导致 SSE 断流（返回 502 后恢复）；② 定时任务在 `workflowAsync` 遭遇硬崩 stall。
   - **可观测结果**：① 新代次独立 Job `job(runId, E+1)` 自动接管并在未停止时先推 `event: streamReset({ epoch, reason })`，前端静默清泡不拼双字；已完成备忘节点按 `(runId, memoKey)` 命中短路、按 DAG 拓扑序回放已过审输出与从 `chat_item_responses` 预加载的 V2 卡片（`emitOnly` 零重复写库）、跳过上游调用与 `usagePush` 零重复扣费、`chat_item_responses` 按 `(runId, runEpoch)` 读时替换且展示出口剥离元数据；API Pod 断流期间前端保持生成态按 `5s → 10s → 20s → 40s → 80s → 145s`（网络恢复立即唤醒）自动 `/resume` 续接，无需刷新页面；② 定时任务复用 `(chatId, responseChatItemId, usageId)` 续跑完成，零重复账单。
6. **场景 6（阶段二：纯追加 SSE 场景 1/场景 2 精准分流与第 4 次崩溃熔断）**：
   - **操作**：① `/v1` OpenAI 兼容纯追加客户端（未带 `x-fastgpt-stream-reset`）分别在流式节点中途崩溃（场景 1：`inFlightVisibleStream = 1`）与流式节点已备忘清位后下游节点崩溃（场景 2：`inFlightVisibleStream = 0`）；② 连续硬崩达 4 次（超 `MAX_WORKFLOW_RECOVERY_ATTEMPTS = 3` 上限）；③ 僵尸旧代次在 `epoch + 1` 接管后延迟写库。
   - **可观测结果**：① 场景 1 下后台照常跑完 `epoch 2` 并把完整干净结果落库（`stream: false` 直接返回完整 JSON），同时向 `epoch 2` 流发 `streamReset` 触发 `httpRunner` `onDirtyStreamReset` 显式报错关闭脏连接（绝不把新回答拼在半截旧回答后）；场景 2 下 `epoch 2` 不发 `streamReset`、不重放已备忘文本，纯追加 SSE 无感衔接下游输出；② 第 4 次硬崩触达上限熔断落盘 `interrupted`（保留最近代次已过审半截）+ 释租 + 写终止帧解锁前端，绝不无限自旋；③ 僵尸旧代次写库均被 `wf:run` 3 态机与 `chats.genEpoch` 双库 CAS 彻底拦截。

---

## 七、PR 拆分与实施待办清单

### 阶段一 — PR 1：双车道队列底座 + 两阶段优雅停机 + 定时触发进 `workflowAsync`

- [x] **队列注册**：在 `packages/dal/redis/bullmq/names.ts` 新增 `QueueNames.workflowAsync`、`QueueNames.workflowRealtime`；在 `packages/dal/redis/bullmq/options.ts` 增加工作流专用无自动重试选项（阶段一基线：`attempts: 1`, `maxStalledCount: 0`, `lockDuration: 120_000`；阶段二已升级为 `maxStalledCount: 1`, `lockDuration: 30_000`, `stalledInterval: 10_000`）。
- [x] **两阶段优雅停机**：
  - [x] 在 `packages/dal/redis/bullmq/worker-manager.ts` 增加工作流 Worker `pause` + `drain(timeoutMs)` 能力（保留非工作流 Worker 现有语义）。
  - [x] 改造 `packages/service/common/db/dalRuntime.ts` 停机编排为严格两阶段串行（先排空工作流 Worker 与宿主 HTTP，超时发本地 `shutdown` 停止信号，Worker 全退后再关 DB/Mongo 与 Redis）。
  - [x] 暴露进程 `isProcessDraining()`（阶段一用于 v1 断连处理区分服务端停机与客户端主动取消；阶段二已统一 V1/V2 断连语义不再按断连中止后台）。
- [x] **定时触发器迁入 `workflowAsync`**：
  - [x] 改造 `projects/app/src/service/common/system/cron.ts`，将启动期扫描纳入 `checkTimerLock`。
  - [x] 改造 `projects/app/src/service/core/app/utils.ts`：拆分“扫描 + CAS 抢占时间槽入队”与 `runScheduledTriggerApp`；摘除外层危险 `retryFn` 与末尾重复更新 `nextTime`。
  - [x] 在 `projects/app/src/service/common/bullmq/index.ts` 注册 `initWorkflowAsyncWorker()`。
- [x] **测试验证**：
  - [x] 新增单测：多副本并发扫描同一时间槽仅入队 1 次；Worker 抛错走 `failChatRound` 且不重跑；优雅停机先停拉新、排空后关 DB、超时触发 `shutdown` 收尾。
  - [x] 运行受影响单测、`pnpm typecheck:test` 与 `eslint`。

### 阶段一 — PR 2：`WorkflowStreamMux` 生产级流通道 + 在线实时对话进 `workflowRealtime`

- [x] **可选流式 Redis 支撑**：
  - [x] 在 `packages/service/env.ts` 新增可选 `STREAM_REDIS_URL`。
  - [x] 在 `packages/dal/redis/runtime/` 支持独立 `streamRedisRuntime`（未配置复用默认 `redisRuntime`，纳入停机阶段 B 释放）。
- [x] **跨进程安全上下文与载荷**：
  - [x] 在 `packages/dal/redis/` 定义 `wf:input:{runId}`（`EX 600`）与 `wf:result:{runId}`（`EX 60`）Zod 校验读写封装（走 `createRedisLogicalKey`）。
  - [x] 在 `packages/service/core/workflow/dispatch/context/file.ts` 实现 `exportAuthorizedManifest()` / `fromAuthorizedManifest()`（仅存 `objectKey` 与外链元数据，懒签发 URL）。
  - [x] 改造 `packages/service/core/plugin/moderation/entry.ts` 支持从入参接收 `entryModerationChecked` 替代进程内 `Map`；透传 `traceparent` / `lang` / `requestOrigin` / `originIp`。
  - [x] 升级 `packages/service/core/chat/generationLease.ts`：载荷支持可选 `runId`/`epoch`、移交 Worker 通过 `updateToken` CAS 接管、仅 CAS 明确失租才中止本地执行。
- [x] **生产级流通道 `WorkflowStreamMux`**：
  - [x] 实现写侧 `WorkflowStreamWriter`：25–30ms 微批合帧 + 单次 Lua（`XADD wf:stream:{runId}:{epoch}` + `EXPIRE` + `PUBLISH wf:notify:{runId}`）+ 自适应节流 + 终态收尾收缩 `EXPIRE 30s`（读者永不 `DEL`）。
  - [x] 实现读侧进程单例 `WorkflowStreamMux`：共享 Pub/Sub 按 `runId` 精确订阅 + 批量非阻塞 `XREAD` + 订阅前 `XRANGE` 追平 + 1s 兜底补拉 + 单订阅者背压 + 动态裁剪 `moderationRecords`。
  - [x] 将首轮标题生成移交 Worker 写入流；`flowResponses` 终态查 DB / `wf:result:{runId}` 补发。
- [x] **入口接入与 4 条线上护栏**：
  - [x] 抽象 `WorkflowRunTransport`（生产 BullMQ + 单测默认 Vitest Loopback 空桩）。
  - [x] 接入 `/v1/chat/completions`、`/v2/chat/completions`、`chatTest.ts`、`skill/debugChat.ts`、`auxiliaryGeneration/stream.ts` 与 `/api/core/chat/resume`；保持 `debug.ts` 本机直跑。
  - [x] 实现 4 条护栏：排队超时 503 + `job.remove()` 释租、内存水位检测（共享 `50%`/独立 `85%` 及 `maxmemory=0` 4GiB/1GiB 绝对兜底阈值）自动降级当前 API Pod 本机直跑（零 Redis 载荷/流写入 + `memoryPressure` 标记 + 本机租约闭环）、观察者假死超时收敛、v1 客户端主动断连即停（阶段一基线；阶段二已由统一 V1/V2 断连不中止后台语义取代）。
  - [x] 在 `projects/app/src/service/common/bullmq/index.ts` 注册 `initWorkflowRealtimeWorker()`；清理旧 `resume.ts` 镜像双写逻辑。
- [x] **测试验证**：
  - [x] 覆盖 `WorkflowStreamMux`（首帧追平、微批合帧、多标签页并发读、慢消费者隔离、权限裁剪、门铃丢包 1s 兜底）、租约交接、4 条护栏及全量现有对话单测。

### 阶段二（主仓单分支，零 `pro/` 改动）：多代次防重闭环 + 轻量纯 DB 节点级备忘续跑 + 统一 V1/V2 受控重试与前端自愈

- [x] **多代次 `epoch` 防双写、未适配方言 `onlyIfPending` 原子收尾与停止隔离（MongoDB）**：
  - [x] `chats`（MongoDB）新增可选 `genRunId` / `genEpoch` / `genFinalized`，Worker 领取新代次原子推进；`finalizeChatRound`、`updateInteractiveChat`、`failChatRound` 及事务外 `app_chat_logs` `$inc` 统计统一接入 `epoch` CAS；对未适配代次 CAS 的 `ChatRepository` 方言通过 `saveChat.ts` + `generationEpoch.ts` 事务内「先锁 `chats`、再校验 `isPreparedAiItemCommitted`」的 `onlyIfPending` 守卫双向关闭并发覆盖竞态（零 OceanBase 仓储改动）。
  - [x] `WorkflowStopSignalCache` 携带/校验 `runId`，防止跨代清理误删新一轮停止信号。
- [x] **极简防双扣与 `chat_item_responses.data.(runId, runEpoch)` 读时替换**：
  - [x] 落备忘前先 `nodeResponseSink.flush()` + 根层 `flushUsage()`，续跑命中备忘跳过 `usagePush`（零 `usage_items.dedupeKey`、零 `pro/` 改动）；外链/API Key 汇总取 `Math.max(workflowRuntimeSummary.totalPoints, flowUsagePoints)`。
  - [x] `chat_item_responses.data` 写入附带 `{ runId, runEpoch }`，读时按 `(runId, runEpoch)` 整条替换/非容器裁剪/容器保留旧备忘子节点，展示出口剥离元数据（零 DDL/索引/OpenAPI 变更）。
- [x] **新增纯 DB `chat_step_memos` 域仓储（MongoDB）**（`packages/dal/db/repos/chatStepMemo/`）：
  - [x] 定义 Read/Write Zod Schema、Mongo 集合与 3 条 `fg_chat_memo_*` 托管索引（7 天 TTL），注册 `packages/dal/package.json` `exports` 与 `registry.ts`（`coreMongoCollections`），不改 OceanBase 注册表与迁移。
  - [x] 纯 DB 持久化收口于 `WorkflowStepMemoContext`（`packages/service/core/workflow/memo/context.ts`，15 MiB 安全上限 + Mongo 超限跳过不截断，零 S3 溢出），并接入会话/应用删除分批级联清理。
- [x] **极简 3 态机统一 V1/V2 接管、极简跳过白名单备忘回放与幂等键**：
  - [x] 新建 `wf:run:{runId}` 3 态机（`packages/dal/redis/workflow/runState.ts`，含 `inFlightVisibleStream` / `recoveredWithDirtyVisibleStream`）与统一编排器 `scheduleWorkflowEpochRecovery`，停机交接与硬崩 stall（`maxStalledCount: 1`）统一投递独立 `job(runId, E+1)`，默认最多自动续跑 3 次（`epoch 1..4`），第 4 次熔断落盘 `interrupted`。
  - [x] 统一 V1/V2 网络断连（不中止后台）与纯追加 SSE 场景 1（`onDirtyStreamReset` 显式报错关闭脏连接，后台照常跑完落库）/场景 2（无 `streamReset` 无感衔接下游流）。
  - [x] `WorkflowQueue` 基于 `SKIP_MEMO_NODE_TYPES` 执行完成态节点备忘、严格 `(runId, memoKey)` 命中短路、直接 `httpRequest468`/`tool` 自动透传 `X-FastGPT-Idempotency-Key`（隔离 `agent`/`toolCall` 内部子调用与 `stepMemoContext`）、`replayVisibleOutputOnMemoHit` 拓扑回放与预加载卡片 `emitOnly` 回放。
  - [x] `WorkflowStreamMux.detectHigherEpoch` 支持按候选高代倒序一步跳跃；Worker 激活 `epoch > 1` 且未停止时按 `supportsStreamReset || recoveredWithDirtyVisibleStream` 精准下发 `event: streamReset`。
- [x] **Web 端 `streamReset` 静默清泡与 `5s → 5min` 指数退避 SSE 断流重连**：
  - [x] 抽离共享 `reconnectBackoff.ts` 与 Sandbox WS 共用；ChatBox 5 端点自动附带 `x-fastgpt-stream-reset: 1`，`$ssefetch`/`$resumefetch` 识别传输中断与 `streamReset` 清队。
  - [x] `useChatGenerate` 与 `useChatResume` 打通建连后断流静默移交、`5s → 10s → 20s → 40s → 80s → 145s`（5 分钟）指数退避 + `online`/`connection.change` 唤醒、首帧清泡防重拼、随时可停止及 `/api/core/chat/resume` `10s` `: ping` 心跳保活。
- [x] **全项必测验收**：
  - [x] 覆盖 `WorkflowRunStateStore` 3 态机与真实 Redis Lua 集成测试、`chat`/`chatItem`/`chatItemResponse`/`chatStepMemo` MongoDB 契约与级联清理、`mergeNodeRunEpoch` 读时替换、节点备忘短路/刷盘先于备忘/可见回放/幂等键与 `agent` 隔离、停机交接与 3 次硬崩 stall 自动续跑 + 第 4 次熔断 + 纯追加 SSE 场景 1/场景 2 分流、前端 `reconnectBackoff`/`fetch`/`useChatGenerate` + `useChatResume` `streamReset` 与 5 分钟退避闭环，以及主仓/`pro/` `typecheck`、`pnpm typecheck:test`、`eslint` 全绿。
