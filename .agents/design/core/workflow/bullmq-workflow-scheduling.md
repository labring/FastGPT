# FastGPT 工作流 BullMQ 调度改造设计方案

> 状态：阶段一（PR 1 + PR 2）已合并入 `upstream/main`（`#9034`）；阶段二已定稿为单分支交付基线（多代次防重闭环 + 节点级备忘续跑 + 受控崩溃重试；商业流式渠道与对外显式续跑 API 延后）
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

    RealtimeQ --> WorkerRt["Workflow Realtime Worker (attempts=1, maxStalledCount=0)"]
    AsyncQ --> WorkerAsync["Workflow Async Worker (attempts=1, maxStalledCount=0)"]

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
5. **不做流式吐字中途崩溃的无感续流，不做非幂等外部副作用自动重放与 Saga 补偿**：
   - 凡已向客户端输出可见流帧的节点（`chatNode`、`agent`、`answerNode`）在完成前中断，永不自动重跑；
   - 未显式声明幂等的 `httpRequest468`、外部 `tool`、MCP 及有状态 `agent`/`toolCall` 沙箱循环默认 `At-Most-Once`，不做中途重放。
6. **不混用或改动 `chat_checkpoints` 表结构与生命周期**：`chat_checkpoints` 严格维持单会话唯一、零 TTL、执行期只读不写的人工交互断点定位。
7. **不在开源版 BullMQ 内魔改 Lua 强造抢占式 Group Fair Queue**。

### 2.2 全量 38 个 `FlowNodeTypeEnum` 调度与备忘属性归类

对照 `packages/service/core/workflow/dispatch/constants.ts` 全量 38 个节点（35 个现行 + 3 个 `@deprecated` 兼容节点）：

| 类别 | 节点清单（38/38 全覆盖） | 阶段一执行位置 | 阶段二 `chat_step_memos` 备忘策略 |
| :--- | :--- | :--- | :--- |
| **A 类：纯内存轻逻辑**（18 个） | `workflowStart`, `ifElseNode`, `variableUpdate`, `textEditor`, `datasetConcatNode`, `customFeedback`, `pluginInput`, `pluginOutput`, `loopRunStart`, `loopRunBreak`, `nestedStart`, `nestedEnd`, `stopTool`, `toolParams`, `emptyNode`, `globalVariable`, `comment`, `toolSet` | Worker 内 `WorkflowQueue` 原地执行 | **不写备忘**：重放时毫秒级原地重算（`variableUpdate` 对全局变量及跨节点 `outputs` 的修改随之确定性重建）。 |
| **B1 类：昂贵且幂等的纯计算/只读节点**（4 个） | `datasetSearchNode`, `classifyQuestion`, `contentExtract`, `queryExtension`*(`@deprecated`)* | Worker 内 `WorkflowQueue` 直连执行 | **默认写入备忘**：续跑命中 `(memoKey, inputDigest)` 直接短路返回输出、跳过计费。 |
| **B2 类：流式输出 / 有状态 Agent / 外部写副作用叶子**（8 个） | `chatNode`, `answerNode`, `agent`, `toolCall`, `httpRequest468`, `tool`, `code`, `readFiles` | Worker 内直连执行（`code`/`plugin` 走远程服务，`readFiles` 走 `worker_threads`） | **严守双闸门红线**：① `readFiles`（只读文档解析）及未吐流节点可写备忘；② **已成功回包完成**的外部写节点（`httpRequest468`/`tool`/MCP/`code`；`code-sandbox` 内支持任意 `httpRequest` POST 写入）完成后写入备忘并清 `inFlightNonIdempotentWrite`，以便后续节点触发续跑时直接短路跳过绝不重发；③ **已吐可见帧**（`hasEmittedVisibleStream === true`）的 `chatNode`/`answerNode`/`agent` 中途崩溃永不重跑；④ **在途未回包**的外部写节点（含 `code`）及执行中的 `agent`/`toolCall` 有状态沙箱循环（`inFlightNonIdempotentWrite === true`）中途崩溃严格不自动重放，且入参摘要漂移时 fail-closed 绝不盲目重放。 |
| **S 类：编排容器**（6 个） | `appModule`, `pluginModule`, `loopRun`, `parallelRun`, `runApp`*(`@deprecated`)*, `loop`*(`@deprecated`)* | Worker 内 `WorkflowQueue` 递归展开执行 | 容器自身不整颗黑盒缓存，由其内部子作用域 `scopePath`（含循环下标）逐叶子自然享受备忘短路。 |
| **C 类：人工交互门控**（2 个 + 运行时中断） | `userSelect`, `formInput`（及运行时合成中断 `paymentPause`, `agentAsk`, `workflowBuilderPreview`） | 队列静止收敛后写 `chat_checkpoints` 结束 Run Job | 沿用现有 `chat_checkpoints` 机制，与 `chat_step_memos` 物理隔离。 |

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

统一的 Worker / Job 基础参数（避免沿用 `defaultJobOptions` 的 `attempts: 10` 与 BullMQ 默认 `maxStalledCount: 1/3` 造成暗中重投）：

| 参数 | 设定值 | 原因 |
| :--- | :--- | :--- |
| `attempts` | `1` | 阶段一 Run 级严格 `At-Most-Once`，禁止静默重放非幂等副作用与重复扣费。 |
| `maxStalledCount` | `0` | **必填**。BullMQ Worker 默认在 lock 过期后会把 stalled job 自动重新入队，设为 `0` 直接进入 `failed` 终态。 |
| `lockDuration` | `120_000` (120s) | 防止长耗时节点或短暂事件循环抖动在默认 30s 窗口内被误判 stall。 |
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
  │      - 标记本进程进入 draining 状态（供 v1 断连处理器区分“客户端主动断连”与“服务端自身停机”，严禁在停机时对 v1 误发用户 Stop）。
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
4. **v1 断连即停**：
   - `apiVersion === 'v1'` 保留原 `clientAbortTracker` 语义：当客户端主动断开连接且本进程**不处于 `draining` 停机状态**时：
     - 若任务尚未被 Worker 领取 → 直接 `job.remove()` 并释放租约；
     - 若任务已在 Worker 运行 → 调用现有 `setAgentRuntimeStop` 经 Redis 停止标记通知 Worker 立即止损。

#### 3. 单测兼容（零破坏现有 Vitest 套件）

- 抽取极薄传输接口 `WorkflowRunTransport`（仅 `enqueue` + `subscribeStream` 两个方法），默认生产绑定 BullMQ + `WorkflowStreamMux`；
- 在默认 Vitest 环境中（对应 `test/mocks/common/bullmq.ts` 的空桩场景），通过依赖注入切换为进程内 Loopback 传输实现，直接驱动同一套 Run 执行内核与流编解码逻辑，确保仓库既有全部对话/工作流单测无需启动真实 Redis 即可全绿通过。

---

## 四、阶段二详细设计：多代次防重闭环 + 节点级备忘续跑 + 受控崩溃重试（单分支交付）

> **目标**：在阶段一 Run 级 MQ + 流通道稳定运行的基础上，以**主仓单分支 / 单 PR（4 个清晰 Commit）+ `pro/` 1 个极小计费防双扣配套 PR** 落地 **多代次（`epoch`）防双写与严格计费幂等 + `chat_step_memos` 节点级备忘续跑 + 停机交接/Worker 硬崩统一受控重试**。
>
> **零外部契约破坏**：对外 **OpenAPI 零变更**（不新增对外显式续跑 HTTP 接口）、前端 **SSE 协议零变更**、`chat_checkpoints` / `performance.ts` / 部署 `.yml`/`.yaml` **零改动**。

### 4.1 统一接管与受控重试语义（停机交接 & Worker 硬崩共用同一双闸门）

#### 1. 触发原则：只重试“进程级故障”，绝不盲目重试业务报错

- **普通业务失败**（模型报错、鉴权/配额不足、用户配置错、代码抛错）：保持 `attempts: 1`，直接失败结束，**不触发 Run 级重试**。
- **进程级故障**（仅以下 2 类入口进入 `runId + epoch + 1` 接管裁决）：
  1. **发版优雅停机超预算**：停机排空超时后主动写 `handoff` 并以 `runId + epoch + 1` 重新入队交给健康 Pod 接力；
  2. **Worker 硬崩 / OOM / `SIGKILL`**：工作流队列放开受控 stall 接管 **`maxStalledCount: 1`**（`attempts` 维持 `1`），由 BullMQ 判 stall 后自动重投给健康 Worker 接管（最多自动接管 1 次）。

#### 2. 两项轻量运行闸门（Redis 热键，仅状态跃迁时写 1 次）

与 `wf:input:{runId}` 同生命周期（运行期间随心跳续期 `wf:input:{runId}` 与闸门键 TTL，防长任务超过 10 分钟读不到入参），维护两个布尔闸门（走 `createRedisLogicalKey`，如 `wf:gate:{runId}`）：

- `hasEmittedVisibleStream`：首次向客户端写出可见流帧前原子置 `true`；
- `inFlightNonIdempotentWrite`：进入外部写节点（`httpRequest468` / 外部 `tool` / MCP）或有状态沙箱循环（`agent` / `toolCall`）前置 `true`，该节点**成功落备忘后**清回 `false`。

#### 3. 4 类场景最终裁决矩阵

| 场景 | 停机超预算 / Worker 硬崩接管裁决 | 新代次（`epoch + 1`）行为 | 用户 / 调用方体感 |
| :--- | :--- | :--- | :--- |
| **1. 非流式 / 定时任务 / 流式吐字前**（`!hasEmittedVisibleStream && !inFlightNonIdempotentWrite`） | **允许自动续跑** → 推进 `epoch + 1`（主动交接经 `updateToken` CAS 接管租约；硬崩 stall 重新抢租约并推进 `chats.genEpoch` CAS）。 | A 类纯内存节点原地重算；已完成昂贵幂等节点命中 `chat_step_memos` **短路复用结果、跳过上游、不重发 SSE、不重扣费**。 | **完全无感**，拿到完整正确结果。 |
| **2. 流式已吐出可见字后中断**（`hasEmittedVisibleStream === true`） | **拒绝重跑拼字** → 接管 Worker（或停机排空收尾）通过 `epoch` CAS 落盘 `interrupted`（保留已过审半截）→ 释放租约 → 写终止帧解锁前端。 | 不重跑。 | **不用刷新页面**，原气泡保留半截并立刻解锁（告别硬崩干卡），原地点「重新生成/重试」即可。 |
| **3. 外部写节点**（`httpRequest468` / 外部 `tool` / MCP） | **按完成态精确区分**：已拿回包完成 → 已记备忘且清掉 `inFlightNonIdempotentWrite`；请求在途未回包 → `inFlightNonIdempotentWrite === true`，**拒跑并落 `interrupted`**。 | 后续节点触发续跑时，**已完成的外部写节点命中备忘直接短路跳过，绝不重复触发**；未回包的绝不自动重发。 | 杜绝重复下单/重复发通知，同时不阻断已完成写节点之后的流程续跑。 |
| **4. 有状态沙箱/多轮循环**（`agent` / `toolCall`） | 执行期间置 `inFlightNonIdempotentWrite = true`，中途硬崩/超时拒跑标 `interrupted`。 | 仅整体成功完成后才可被后续步骤跨越；中途不重跑。 | 避免沙箱文件与多轮工具副作用重放错乱。 |

---

### 4.2 Commit 1 & 2：多代次（`epoch`）防双写、停止隔离与严格计费幂等（含 `pro/` 最小配套）

#### 1. 会话与落库 `epoch` CAS 守卫（Commit 1）

- **流通道天然隔离**：阶段一已采用 `wf:stream:{runId}:{epoch}` 分 Key，旧 Zombie Worker 只会写进无人订阅的旧 Stream Key 并随 TTL 过期，**阶段二流通道零改造**。
- **`chats` 新增可选字段**：在 `packages/dal/db/repos/chat/mongo/schema.ts` 新增可选字段 `genRunId?: string`、`genEpoch?: number`（纯向后兼容只增字段，老文档为 `undefined`，零迁移停机）。
- **CAS 守卫全覆盖**：
  - Worker 开跑领取新代次时，原子推进 `chats.{ genRunId: runId, genEpoch: epoch }`（条件为无活跃代次或旧 `genEpoch < epoch`）；
  - `finalizeChatRound`、`updateInteractiveChat`、`failChatRound` 均在更新条件中校验 `{ genRunId: runId, genEpoch: epoch }`；
  - `saveChat` 事务外的 `app_chat_logs` 统计累加（`$inc`）仅在主事务 CAS 命中返回 `modifiedCount === 1` 时触发，彻底根除僵尸写者二次覆写与统计双倍累加。
- **Stop 信号按 `runId` 隔离**：`WorkflowStopSignalCache`（`packages/dal/redis/caches/workflowStopSignal.ts`）携带/校验 `runId`，避免上一代/并发换轮的清理动作误删新一轮刚写入的停止标记。

#### 2. 计费严格幂等（Commit 2，主仓 + `pro/` 最小配套 PR）

- **精准幂等键**：在 `usage_items`（`packages/dal/db/repos/usageItem/mongo/schema.ts`）新增可选字段：
  ```text
  dedupeKey = `${runId}:${epoch}:${scopePath}:${nodeId}:${activationIdx}:${itemIdx}`
  ```
  - 包含 `itemIdx`：防止单个节点（如知识库检索产生查询扩展 + Embedding + ReRank 多条明细）内部碰撞吞掉第 2..N 条明细；
  - 包含 `epoch`：确保备忘命中的节点直接跳过计费，而真实发生的跨代次重新调用不会被错误吞掉。
- **局部唯一索引（兼容 99% 无 `dedupeKey` 存量文档）**：
  - MongoDB 新增托管索引：
    - 名称：`fg_usage_item_dedupe_u`（22B ≤ 63B）
    - 键：`{ dedupeKey: 1 }`
    - 选项：`{ unique: true, partialFilterExpression: { dedupeKey: { $type: 'string' } } }`
  - OceanBase（后续迁移时）：普通 `UNIQUE INDEX fg_usage_item_dedupe_u (dedupe_key)`（MySQL 语义天然允许多 `NULL` 互不冲突）。
- **批处理事务与余额防双扣（`pro/admin` 最小配套 PR）**：
  - 改造 `UsageItemRepository` 批量插入接口：遇重复 `dedupeKey` 不整批回滚（忽略重复键冲突），精确返回**本次实际新插入的明细子集**；
  - 联动 `pro/admin` 的 `pushUsageItemsTimer`：仅按**实际新插子集**汇总累加 `usages.totalPoints` 与扣减团队套餐余额，彻底根除多租户同事务回滚丢账与事务外余额双扣缺陷。

---

### 4.3 Commit 3：节点级结果备忘仓储 `chat_step_memos`

遵循 `AGENTS.md`、[多库仓储架构设计](../../common/dal/multi-db-repository-architecture.md) 与现有 `chat_*` 域命名规范（对齐 `chat_checkpoints`、`chat_item_responses`、`chat_subagent_items`），新建域仓储 **`packages/dal/db/repos/chatStepMemo/`**：

```text
packages/dal/db/repos/chatStepMemo/
├── repo.type.ts           # 【公开】ChatStepMemoDomainDTO、Write/Read Schema、ChatStepMemoRepository 契约
├── repo.ts                # 【公开】defineRepoToken('ChatStepMemoRepository', { mongo, oceanbase? })
├── mongo/                 # 【私有】defineMongoCollection({ name: 'chat_step_memos', datasource: 'main', indexes })
│   ├── schema.ts
│   └── repo.ts
└── oceanbase/             # 【私有】按双库进展同步配套（表名 chat_step_memos，DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin）
    ├── table.ts
    └── repo.ts
```

> 说明：若阶段二落地时 `chats`/`chatitems`/`chat_checkpoints` 仍处于 Phase 1A（`mongo`-only），`chatStepMemo` 同步采用 Phase 1A `mongo`-only（随会话表一同补 Phase 1B `oceanbase/`）；若届时会话表已双库化，则同步落地 `oceanbase/`。注册时同步更新 `packages/dal/package.json` `exports` 与 `packages/dal/db/repos/registry.ts`。

#### 1. 领域模型与 Schema

```ts
export const CHAT_STEP_MEMO_TTL_SECONDS = 24 * 60 * 60; // 24h 自动过期清理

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
  /** 确定性节点执行键：`${scopePath}::${nodeId}::${activationIdx}`（循环迭代下标已编码在 scopePath 内）。 */
  memoKey: z.string().min(1),
  /** 节点入参规范化哈希（SHA-256），续跑时校验防条件分支漂移误命中旧结果。 */
  inputDigest: z.string().min(1),
  /** 节点结构化输出（单条 <= 64KB 内联存储；超过阈值写入 S3ToolOutputSpillSource 后仅存 spillRef）。 */
  outputPayload: z.record(z.string(), z.unknown()).optional(),
  spillRef: z.string().min(1).optional(),
  /** 关联的持久化节点详情 ID（按 memoKey 确定性派生，防跨代次重跑产生重复节点详情树）。 */
  nodeResponseId: z.string().min(1).optional(),
  createdAt: PersistedDateSchema,
  expiresAt: PersistedDateSchema
});
```

#### 2. 托管索引设计（严格遵守 `fg_` 前缀与 ≤ 63B 约束）

| 索引名 | 长度 | 键 | 选项 / 用途 |
| :--- | :--- | :--- | :--- |
| `fg_chat_memo_run_key_u` | 22B | `{ runId: 1, memoKey: 1 }` | `unique: true`；O(1) 写入防重与续跑按 `runId` 批量预加载本轮备忘。 |
| `fg_chat_memo_expire_ttl` | 23B | `{ expiresAt: 1 }` | `expireAfterSeconds: 0`（Mongo TTL 自动清理；OceanBase 配套定时清理）；终态后最长 24h 自动回收。 |
| `fg_chat_memo_chat_idx` | 21B | `{ sourceType: 1, sourceId: 1, chatId: 1 }` | 覆盖会话/应用删除时的级联物理清理。 |

---

### 4.4 Commit 4：`WorkflowQueue` 备忘读写、安全闸门与停机/崩溃统一接管

1. **确定性键与双闸门维护**：
   - `WorkflowQueue`（`packages/service/core/workflow/dispatch/queue.ts`）为每个 `(scopePath, nodeId)` 维护确定性局部激活计数器 `activationIdx`（替代并发下不确定的全局 `stepSeq`；循环与并行子作用域已将迭代下标编码进 `scopePath`），并计算规范化入参 SHA-256 `inputDigest`；
   - 在首次写出可见流帧前原子置位 `hasEmittedVisibleStream = true`，在进入外部写节点或有状态沙箱循环前置位 `inFlightNonIdempotentWrite = true`、节点成功落备忘后清回 `false`；
   - Worker 运行期心跳同步续期 `wf:input:{runId}` 与 `wf:gate:{runId}` TTL，保证长任务发生停机交接或硬崩 stall 时仍可读取原始入参与最新闸门。
2. **备忘写入与 `epoch + 1` 短路重放**：
   - A 类纯内存节点（18 个）：不写备忘，重放时毫秒级原地重算；
   - B1 类昂贵幂等节点（`datasetSearchNode`/`classifyQuestion`/`contentExtract`/`queryExtension`）、只读 `readFiles`、未吐流节点以及**已成功返回的外部写节点**（`httpRequest468`/`tool`/MCP/`code`）：完成后写入 `chat_step_memos`（超 64KB 复用 `packages/service/common/s3/sources/toolOutputSpill/index.ts` 的 `S3ToolOutputSpillSource`，严禁落 `chat/` 前缀）；
   - `epoch + 1` 启动时按 `runId` 一次预加载全量备忘：命中 `(memoKey, inputDigest)` 直接**短路恢复输出、跳过上游调用、不重发 SSE、不重扣费**；若 `inputDigest` 漂移则自动失效（只读/幂等节点重新计算，外部写节点绝不盲目重放）。
3. **节点详情防重**：
   - `chat_item_responses` 与 `chat_subagent_items` 的 `response.id` 按 `(runId, memoKey)` 确定性派生，配合既有幂等写入避免跨代次续跑留下重复节点详情树。
4. **队列与接管闭环**：
   - 阶段二主队列切换为独立队列 `workflowRealtimeV2` / `workflowAsyncV2`（放开受控 stall 接管 `maxStalledCount: 1`，`attempts` 维持 `1`，普通业务报错不重投），同时保留只排空旧队列 `workflowRealtime` / `workflowAsync` 的兼容 Worker（`maxStalledCount: 0`，关闭接管），物理杜绝滚动升级期间旧版消费者误领带 `epoch`/stall 任务；
   - 优雅停机排空超时触发主动 `handoff` 重投 `epoch + 1`，与 Worker 硬崩 stall 重投走**同一接管入口**：先检双闸门（含 24h `memoExpiresAtMs` 窗口）——若 `!hasEmittedVisibleStream && !inFlightNonIdempotentWrite` 且未超备忘窗口则推进 `epoch + 1` 自动续跑；否则命中红线，由接管侧通过 `epoch` CAS 落盘 `interrupted`（保留已过审部分）→ 释放租约 → 写终止帧解锁前端；终态发布与 `wf:gate` 清理均经 `claimTerminalIfEpochMatches` / `deleteGateIfEpochMatches` 与按 `epoch` 隔离的 `wf:result` 键强约束，阻断旧僵尸代次覆盖继任者。

---

### 4.5 明确延后项（不在阶段二本分支）

1. **`pro/admin` 商业流式渠道 MQ 化**：企业微信、飞书、钉钉、公众号回调迁入 BullMQ + `WorkflowStreamMux` 延后单列；
2. **单节点进程内瞬时故障重试**：LLM 429 / HTTP 502 等节点级退避重试属独立节点配置需求；
3. **前端「重试」显式续跑对外 API 与 SSE `attemptReset` 协议**：后续按产品需要另行设计，本次保持对外 OpenAPI 与前端 SSE 零变更；
4. **画布节点幂等声明开关与 `Idempotency-Key` 暴露**：`httpRequest468` / 工具节点画布声明“允许在途重试”延后评估。

---

## 五、历史兼容、跨仓（`pro/`）与滚动升级影响

| 变更点 | 存量数据与旧 Pod 滚动兼容分析 | 升级 / 回滚动作 |
| :--- | :--- | :--- |
| **`QueueNames.workflowAsync` / `workflowRealtime`** | 新增队列名，不干扰存量 12 个 BullMQ 队列；新版 `cron.ts` 启动补扫与整点扫描复用同一 `TimerIdEnum.scheduleTriggerApp` 锁，可在滚动升级窗口内避让旧版已持有的 59 分钟整点锁。**注意遗留边界**：已发布 `<= v4.18.3` 的启动补扫（`cron.ts` 启动即裸调 `getScheduleTriggerApp()`）无锁且在执行完成后才推进 `scheduledTriggerNextTime`，若旧版 Pod 在混合窗口或回滚期重启，其无锁启动补扫仍可能与新版整点扫描重叠。全部实例升级到本版本（含 PR 1）后，后续升级全面严格互斥。 | **无需改部署 YAML**。**从 `<= v4.18.3` 升级**：对含非幂等定时触发的环境，按“先优雅停止旧版 Pod 并确认在途定时任务退出 → 再启动新版 Pod”切换，避免旧版无锁启动补扫与新版扫描重叠（若确认无到期/在途定时任务且窗口内不重启旧 Pod，可避开 `:00` 整点边界快速完成全量替换）。**回滚至 `<= v4.18.3`**：① 避开整点 `:00` 扫描窗口并确认本轮扫描与投递已结束，**保留新版消费者在线消费**，直至确认 `workflowAsync` 队列的 `waiting` 与 `active` 均归零（注意：直接向最后一台新版 Pod 发 `SIGTERM` 会先暂停拉新、仅排空 `active`，无法消费已积压的 `waiting`）；② 再向剩余新版 Pod 发送 `SIGTERM` 退出并复核 `waiting`/`active` 为零（若仍有积压则先恢复新版消费清空）；③ 确认全部新版 Pod 已退出且队列为空后，再启动旧版 Pod。 |
| **`generationLease` 载荷新增 `runId` / `epoch`** | `packages/service/core/chat/generationLease.ts:27` `parseLeaseValue` 已有向后兼容解析，新增字段均设为可选，旧 Pod 仍可正常识别 `token` 与 `recovery`。 | 无需迁移，滚动窗口内新旧 Pod 互不报错。 |
| **`WorkflowStreamMux` 取代旧 `streamResume`** | 过渡窗口内 `/api/core/chat/resume` 优先按 lease 中的 `runId` 读新流键，若读到旧格式 lease（无 `runId`）则平滑回落旧逻辑，待全集群滚动完毕后移除旧镜像写路径。 | 零中断滚动切换。 |
| **`performance.ts` 并发配置（如需动态热更新）** | 若需向共享 `system_instance_configs` 增加工作流队列并发度字段，**必须分两步**：先在 N 版将 `z.strictObject` 放宽为 `z.object` 同步发布主仓与 `pro/`，再在 N+1 版写入新字段，避免旧 Pod 抛 `ZodError`。阶段一先用模块常量可完全规避此风险。 | 阶段一零兼容风险。 |
| **`chats.genRunId` / `genEpoch` & `usage_items.dedupeKey`（阶段二）** | 均为可选新增字段，存量文档无需回填；`usage_items` 使用 `partialFilterExpression` 局部唯一索引，存量缺失文档完全兼容；需同步发版 `pro/` 配套 PR 以对齐 `UsageItemRepository` 新插子集返回值。 | 遵循 Expand-Contract；阶段二主仓与 `pro/` 联动发布。 |
| **`chat_step_memos`（阶段二）** | 全新独立集合/表，所有索引均带 `fg_chat_memo_*` 前缀，启动期异步只增补建。 | 零破坏性，可安全回滚。 |
| **`workflowRealtimeV2` / `workflowAsyncV2` 队列隔离、`maxStalledCount: 1` 与 `wf:gate:{runId}`（阶段二）** | 阶段二主入队与主消费切至 `workflowRealtimeV2` / `workflowAsyncV2`（`maxStalledCount: 1`），并并发挂载旧队列 `workflowRealtime` / `workflowAsync` 只排空 Worker（`maxStalledCount: 0`，关闭接管），物理隔离阶段一旧版 Pod，杜绝旧消费者忽略 `epoch`/`attemptsStarted` 误重跑交接或 stall 任务。 | **滚动升级**：无需改部署 YAML，新 Pod 同时排空旧队列并承接 V2 新任务，平滑切流零中断。**回滚至阶段一**：① 停止新版入队或先缩容流量，**保留新版消费者在线消费**直至 `workflowRealtimeV2` 与 `workflowAsyncV2` 的 `waiting` 和 `active` 均归零；② 向新版 Pod 发 `SIGTERM` 优雅退出并复核 V2 队列为空；③ 再启动旧版 Pod（旧版仅消费 v1 队列）。 |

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
4. **场景 4（PR 2：排队超时 503、内存水位本机降级与 v1 断连即停）**：
   - **操作**：① 压满 `workflowRealtime` 并发使新请求排队超时；② 触发 Stream Redis 内存水位红线（共享 `50%` / 独立 `85%`）；③ v1 客户端在回答中途主动断开连接。
   - **可观测结果**：① 排队超时仍由 HTTP 接口直接向调用方返回 `503`（不静默丢流、不挂死、不漏租约）；② 内存水位触发时不返回 `503`，自动在当前 API Pod 本机直跑完成流式/非流式响应（零 `wf:input`/`wf:result`/`wf:stream`/BullMQ 写入、零帧堆积、持久化流式写入同 `token` 的 `memoryPressure` 不可续流标记、租约正常续租并在落盘后释放）；③ v1 断连后未开跑任务直接出队移除，已开跑任务在 Worker（或本机降级内存 AbortSignal）毫秒~百毫秒级中止止损，不继续烧 token。
5. **场景 5（阶段二：停机交接与 Worker 硬崩受控续跑，跳过已完成节点不重扣费）**：
   - **操作**：一条包含「知识库检索 → LLM 问题分类 → 已完成 HTTP POST 写节点 → 慢速只读查询 → 最终回答」的长工作流在「慢速只读查询」（吐字前）遭遇发版超预算交接或模拟 Worker 硬崩 stall（`maxStalledCount: 1`），以同一 `runId` + `epoch + 1` 由健康 Pod 接力续跑。
   - **可观测结果**：新 Pod 校验双闸门放行，命中 `chat_step_memos` 直接复用前置检索、分类及已完成 HTTP POST 结果（**上游与外部 POST 均 0 次重复调用**）；账单明细 `usage_items` 中前置节点仅出现 1 条扣费记录，团队套餐余额精确扣减一次；即使旧 Pod 僵尸迟到尝试写库或写流，均被 `epoch` CAS 与分 Key 流彻底拦截。
6. **场景 6（阶段二：两条红线拦截——已吐字流式节点 & 在途外部写/沙箱中断绝不重放）**：
   - **操作**：① `chatNode` 已向客户端输出前 50 字后 Worker 硬崩或停机超时；② `httpRequest468` POST 在途未回包或 `agent` 有状态沙箱循环执行中途 Worker 硬崩。
   - **可观测结果**：接管侧检出 `hasEmittedVisibleStream === true` 或 `inFlightNonIdempotentWrite === true`，严格拒绝重跑，经 `epoch` CAS 落盘 `interrupted`（场景 ① 保留已过审 50 字）→ 释放租约 → 写出终止帧解锁前端（用户无需刷新页面，直接原地重试，且不出现乱码拼接或重复下单）。

---

## 七、PR 拆分与实施待办清单

### 阶段一 — PR 1：双车道队列底座 + 两阶段优雅停机 + 定时触发进 `workflowAsync`

- [x] **队列注册**：在 `packages/dal/redis/bullmq/names.ts` 新增 `QueueNames.workflowAsync`、`QueueNames.workflowRealtime`；在 `packages/dal/redis/bullmq/options.ts` 增加工作流专用无自动重试选项（`attempts: 1`, `maxStalledCount: 0`, `lockDuration: 120_000`）。
- [x] **两阶段优雅停机**：
  - [x] 在 `packages/dal/redis/bullmq/worker-manager.ts` 增加工作流 Worker `pause` + `drain(timeoutMs)` 能力（保留非工作流 Worker 现有语义）。
  - [x] 改造 `packages/service/common/db/dalRuntime.ts` 停机编排为严格两阶段串行（先排空工作流 Worker 与宿主 HTTP，超时发本地 `shutdown` 停止信号，Worker 全退后再关 DB/Mongo 与 Redis）。
  - [x] 暴露进程 `isProcessDraining()` 供后续 v1 断连处理区分服务端停机与客户端主动取消。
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
  - [x] 实现 4 条护栏：排队超时 503 + `job.remove()` 释租、内存水位检测（共享 `50%`/独立 `85%` 及 `maxmemory=0` 4GiB/1GiB 绝对兜底阈值）自动降级当前 API Pod 本机直跑（零 Redis 载荷/流写入 + `memoryPressure` 标记 + 本机租约闭环）、观察者假死超时收敛、v1 客户端主动断连即停。
  - [x] 在 `projects/app/src/service/common/bullmq/index.ts` 注册 `initWorkflowRealtimeWorker()`；清理旧 `resume.ts` 镜像双写逻辑。
- [x] **测试验证**：
  - [x] 覆盖 `WorkflowStreamMux`（首帧追平、微批合帧、多标签页并发读、慢消费者隔离、权限裁剪、门铃丢包 1s 兜底）、租约交接、4 条护栏及全量现有对话单测。

### 阶段二（单分支 4 Commit + `pro/` 最小配套 PR）：多代次防重闭环 + 节点级备忘续跑 + 受控崩溃重试

- [x] **Commit 1 — 多代次 `epoch` 防双写与停止隔离**：
  - [x] `chats` 新增可选 `genRunId` / `genEpoch`，Worker 领取新代次原子推进；`finalizeChatRound`、`updateInteractiveChat`、`failChatRound` 及事务外 `app_chat_logs` `$inc` 统计统一接入 `epoch` CAS。
  - [x] `WorkflowStopSignalCache` 携带/校验 `runId`，防止跨代清理误删新一轮停止信号。
- [x] **Commit 2 — 计费严格幂等（主仓 + `pro/` 最小配套 PR）**：
  - [x] `usage_items` 新增可选 `dedupeKey` 与托管局部唯一索引 `fg_usage_item_dedupe_u`（`partialFilterExpression: { dedupeKey: { $type: 'string' } }`）。
  - [x] `UsageItemRepository` 批量插入忽略重复键冲突并返回实际新插子集；同步提 `pro/` 最小 PR 改造 `pushUsageItemsTimer` 仅汇总新插明细累加 `totalPoints` 与扣减套餐余额。
- [x] **Commit 3 — 新增 `chat_step_memos` 域仓储**（`packages/dal/db/repos/chatStepMemo/`）：
  - [x] 定义 Read/Write Zod Schema、Mongo 集合与托管索引（`fg_chat_memo_run_key_u`、`fg_chat_memo_expire_ttl`、`fg_chat_memo_chat_idx`），注册 `packages/dal/package.json` `exports` 与 `registry.ts`。
  - [x] 超 64KB 输出复用 `S3ToolOutputSpillSource`，并接入会话/应用删除级联清理。
- [x] **Commit 4 — `WorkflowQueue` 备忘读写、双闸门与停机/崩溃统一接管**：
  - [x] 引入 `(scopePath, nodeId)` 局部 `activationIdx`、入参 SHA-256 `inputDigest` 与 Redis 双闸门（`hasEmittedVisibleStream` / `inFlightNonIdempotentWrite`，随运行心跳续期 `wf:input:{runId}` 与闸门键 TTL）。
  - [x] 实现昂贵幂等节点、只读 `readFiles`、未吐流节点与已完成外部写节点的备忘追加，以及 `epoch + 1` 短路重放（跳过上游、不重发 SSE、不重扣费、`inputDigest` 漂移安全失效）；`chat_item_responses` / `chat_subagent_items` `response.id` 按 `(runId, memoKey)` 确定性派生。
  - [x] 工作流队列放开 `maxStalledCount: 1`（`attempts` 维持 `1`），打通停机超预算主动 `handoff` 与硬崩 stall 重投的统一接管入口（检双闸门：安全续跑，命中红线 CAS 落 `interrupted` + 释租 + 推终止帧解锁前端）。
- [x] **6 项必测验收**：
  - [x] 覆盖 `chatStepMemo` 契约/S3 溢出/级联清理、备忘短路命中与 `inputDigest` 漂移失效、停机交接与硬崩 stall (`maxStalledCount: 1`) 自动续跑、已吐字与在途外部写/沙箱红线拦截、`epoch` 僵尸写者 CAS 与 `usage_items` + `pro/` 防双扣，以及主仓/`pro/` `typecheck`、`pnpm typecheck:test`、`eslint` 全绿。
