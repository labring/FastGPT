# Agent Sandbox 可观测性、运维异常事件与首次建盒回滚设计

状态：当前实现

最后核对：2026-12-14

关联文档：

- [Agent Sandbox 当前设计](./index.md)
- [SigNoz Agent Sandbox 与基础设施告警手册](./signoz-sandbox-alerts.md)
- [Agent Sandbox Kubernetes 动态 PVC 扩容设计方案](./k8s-dynamic-pvc-resize.md)
- [多库仓储架构（DAL）](../../../common/dal/multi-db-repository-architecture.md)

---

## 1. 事故复盘与两大盲区根因

### 1.1 生产故障回放（`ns-4gabgrbc`）

生产 Kubernetes 命名空间 `ns-4gabgrbc` 曾发生持续约 1 小时（09:18–10:19 CST）的沙盒不可用故障，并于当日 13:00 暴露冷启动慢路径问题：

1. **K8s Pod 配额打满导致大规模建盒 504**：命名空间 `ResourceQuota` `pods=20/20` 打满，而 FastGPT 默认 `common.maxEditDebug=100`（另含不计入活跃配额的后台归档并发 `common.lifecycleConcurrency=10` 及基础设施组件 Pod），远超 K8s 配额，导致 FastGPT 零准入拦截，请求全部穿透至 `opensandbox-server`，1 小时内触发 **76 次** `POST /v1/sandboxes` 阻塞 120s 后返回 HTTP `504`（`KUBERNETES::POD_READY_TIMEOUT`）。
2. **38 个空 Pending PVC 滞留超 3 小时**：首次建盒链路先调用 `volume-manager` 创建 PVC，再调用 `opensandbox-server` 起容器。`504` 失败后，原有 `recoverSandboxActivationWithinLease` 回滚将 `provisioning` 实例无条件退回 `stopped` 并**保留 `claimName`**，导致孤儿卷 GC 将其视为合法温盘保护长达 7 天，累积 38 个 `Pending` 空 PVC 无法回收。
3. **冷节点慢启动**：13:00 发生冷节点直连 `ghcr.io` 拉取镜像耗时 **47s**、整体启动耗时 **60s**，缺乏阶段耗时分布统计。

### 1.2 两大可观测性盲区根因

| 盲区 | 现状问题与根因 | 本方案收敛目标 |
| --- | --- | --- |
| **A. SigNoz 零预警** | 1) 沙盒缺统一错误分类器与稳定日志消息，`markOperationFailed` 用 `getErrText(error)` 吞掉 `ConnectionError.cause` 只剩 `"Failed to create sandbox"`；2) 零沙盒 OTel Metrics；3) OTel JS SDK Histogram 默认最高桶仅 `10,000ms`（10s），47s/60s 慢启动与 120s 超时分位数完全失真；4) 缺乏 FastGPT 与 K8s/OpenSandbox/Volume Manager 联动告警手册（且 `LogTape` `category` 为数组，不能按字符串等值过滤） | 统一错误诊断提取层 + 三信号（稳定结构化 Logs、事件驱动 Counter/Histogram、关键阶段轻量 Spans）+ 直接可照配的 SigNoz/K8s 告警手册 |
| **B. `/admin/ops/agent-sandbox` 查不到任何错误历史** | 看板仅基于 `agent_sandbox_instances_v3` 展示实时快照：过渡态失败一旦回滚或恢复，错误信息随之消失；准入拦截（配额满/等锁超时/磁盘满）、运行态自愈、扩容失败、孤儿 GC 命中均无持久化记录 | 通用日志库集合 `ops_events`（`domain: 'sandbox'`、`datasource: 'log'`、7 天 TTL、4 条精简索引、固定信封 + `detail` 判别联合、附 `traceId`）+ 运维看板双视图与已回收实例抽屉兼容 |

---

## 2. 统一错误诊断提取层（`observability/diagnostic.ts`）

在 `packages/service/core/ai/sandbox/observability/diagnostic.ts` 提供唯一权威的错误诊断与分类提取器 `extractSandboxErrorDiagnostic(error, options)`，供 Logs、Metrics、Spans、`ops_events`（`domain: 'sandbox'`）与 `markOperationFailed` 共用。

### 2.1 权威分类输入与优先级

1. **遍历 `cause` 链**：导出并复用 [`infrastructure/opensandbox/errors.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/errors.ts) 的 `iterCauseChain`（含环防护与最大深度 8），不再停留在外层 `ConnectionError` 文本。
2. **结构化 `VolumeManagerError` 与 `stage` 上下文**：
   - [`infrastructure/volume/service.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/volume/service.ts) `requestVolumeManager` 捕获非 2xx 与底层 `fetch` 传输异常（`ECONNREFUSED` / `TimeoutError` / `TypeError: fetch failed`），统一包装为携带 `status?` 与 `cause` 的 `VolumeManagerError`，避免卷服务故障被误判为 OpenSandbox 的 `provider_transport`。
   - 调用方透传当前 `stage`（如 `ensure_volume`、`volume_delete`、`pvc_resize`、`archive_upload`、`archive_restore`、`provider_ensure`、`provider_delete`），使卷与归档阶段故障具备权威归类信号。
3. **`SandboxErrEnum`（`511000–511005`）精确匹配**：
   - 依据 [`packages/global/common/error/code/sandbox.ts`](../../../../../packages/global/common/error/code/sandbox.ts) 与 [`packages/service/core/ai/sandbox/error.ts`](../../../../../packages/service/core/ai/sandbox/error.ts)，业务错误以 `new UserError(SandboxErrEnum.xxx)` 抛出（`error.message` 为枚举名，数字码仅在 HTTP 响应层映射）。
   - 诊断层严格通过 `error instanceof UserError` 匹配枚举值，**绝不匹配过期 `51000x` 号段或数字字符串**：
     - **`511000` `agentSandboxPermissionDenied`（403）**：显式排除（正常开关/套餐权限拒绝，**不记入异常事件表、不计入错误指标、不告警**）；
     - `511001` `agentSandboxInitializing`（409）→ `lease_conflict`（`reason: 'lease_timeout'`）；
     - `511002` `agentSandboxLimitReached`（409）→ `quota_exceeded`（`reason: 'system_quota'`）；
     - `511003` `agentSandboxTeamLimitReached`（409）→ `quota_exceeded`（`reason: 'team_quota'`）；
     - `511005` `agentSandboxDiskQuotaExceeded`（403）→ `disk_full`（`reason: 'disk_quota'`）。
4. **分类判定优先级**（`SandboxErrorCategoryValues`，12 项封闭枚举）：
   1. 业务准入 `UserError`（排除 `511000`；命中 `lease_conflict` / `quota_exceeded` / `disk_full`）
   2. `disk_full`（`isSandboxDiskFullError`：`ENOSPC` / `EDQUOT` / `SIGXFSZ` / `unzip 50`）
   3. `pod_ready_timeout`（`SandboxReadyTimeoutException` 或 `SandboxApiException.error.code === 'KUBERNETES::POD_READY_TIMEOUT'`）
   4. `container_unavailable`（`isConfirmedSandboxUnavailableError`：容器 404 白名单 / `SandboxNotFoundError` / `SandboxStateError`）
   5. 阶段/依赖专属错误：`volume_error`（`VolumeManagerError` 或 `ensure_volume`/`volume_delete`/`pvc_resize` 阶段）、`archive_error`（`archive_upload`/`archive_restore` 阶段）
   6. Provider 控制面/数据面：`provider_5xx`（HTTP 5xx）、`provider_4xx`（HTTP 4xx）、`provider_transport`（`ConnectionError` / `TimeoutError` / `ECONNREFUSED` / `UND_ERR_*` / `fetch failed`）
   7. `orphan_reconciled`（仅由孤儿 GC 命中显式写入）
   8. `unknown`（兜底）

### 2.2 脱敏红线与 `markOperationFailed` 根因修复

- **命令与响应体脱敏**：`sdk/otel/src/logger/otel.ts` 的 `serializeValue` 会递归导出 `Error` 自有属性。提取诊断与打日志时：
  - 遇到 `CommandExecutionError` 必须剥离 `command` 字段（防止原始 shell 命令与 Base64 编码的 `sandboxEntrypoint` 用户脚本泄露至 SigNoz 与 DB），复用 `getSafeReason` / `toSafeSandboxErrorLog` 语义；
  - 遇到 `SandboxApiException` 仅提取 `statusCode`、`error?.code`、`error?.message`，**严禁输出或拼接完整 `rawBody`**（同步清理 `skillEdit/runtime.ts` 中的 `rawBody` 直出）；
  - 最终 `message` 组合外层与根因并统一经 `sanitizeSandboxError({ secrets: getAgentSandboxSecrets() })` 脱敏，过滤 API Key / Token / URL 凭据。
- **同步修复 `markOperationFailed`**：[`lifecycle/runner.ts`](../../../../../packages/service/core/ai/sandbox/application/lifecycle/runner.ts) 写入 `operation.error` 时由 `getErrText(error)` 替换为 `extractSandboxErrorDiagnostic(error).message`，让过渡态实例卡死原因在看板实例列表中直接呈现真实根因（如 `504 KUBERNETES::POD_READY_TIMEOUT`）；同时 `archiveSandboxResourceWithinLease` 失败结果保留 `cause`，防止 `recoverArchivingSandboxWithinLease` 二次包装丢失根因。

---

## 3. SigNoz 三信号方案（Logs + Metrics + Spans）

### 3.1 Logs（统一 Category + 稳定消息锚点）

- **统一 Category**：所有沙盒模块统一使用 `LogCategories.MODULE.AI.SANDBOX`（同步修正 `skillEdit/runtime.ts` 与 `runtime/entrypoint.ts` 中历史残留的 `LogCategories.MODULE.AI.AGENT`）。
- **OTel `category` 数组注意**：[`sdk/otel/src/logger/otel.ts`](../../../../../sdk/otel/src/logger/otel.ts) 将 `LogTape` `category` 写入 OTel LogRecord `attributes.category = ['ai', 'sandbox']`（数组而非点分字符串）。告警规则必须以 `service.name` + `severity_text` + 精确 `body.__log_message` + `body.errorCategory` 为主过滤条件（详见 [告警手册](./signoz-sandbox-alerts.md)）。
- **去重与级别边界**：[`packages/service/common/logger/client.ts`](../../../../../packages/service/common/logger/client.ts) 仅对 `UserConfigError` 降级，不会降级普通 `UserError`；外层 `catch`（如 `SandboxClient.exec`、`skillEdit/runtime.ts`）遇到 `UserError` 禁止重复打 `logger.error`，同一生命周期失败只在执行边界记录一次稳定日志。
- **8 条稳定 `body.__log_message` 清单**：

| `body.__log_message` | `severity_text` | 触发场景 |
| --- | --- | --- |
| `Sandbox lifecycle operation failed` | `error` | `provision` / `restore` / `archive` / `stop` / `delete` 主生命周期失败 |
| `Sandbox lifecycle recovery failed` | `error` | 后台 Cron 或前台接管恢复卡死过渡态失败 |
| `Sandbox runtime failed` | `error` / `warn` | 运行态执行/准备/文件操作遇到不可恢复系统故障（排除预期 `UserError`；`SandboxOutcomeUnknownError` 为 `warn`） |
| `Sandbox runtime self-healed` | `warn` | `running` 容器被 OOMKilled/驱逐触发确认死容自愈重建（`operation: 'self_heal'`） |
| `Sandbox admission rejected` | `warn` | 准入拦截：`511001` 等锁超时、`511002/511003` 配额满、`511005` 磁盘满（含 AI 工具满盘钩子） |
| `Sandbox orphan reconciled` | `warn` | 双向孤儿 GC 实际发现并回收了孤儿容器或孤儿 PVC（0 孤儿常规扫描不写） |
| `Sandbox orphan reconciliation failed` | `error` | 孤儿容器或孤儿 PVC 对账/销毁失败 |
| `Sandbox PVC resize failed` | `error` | K8s 动态 PVC 扩容超时或硬失败（修正使用逻辑 `sandboxId` 而非物理 `instanceId`） |

- **字段分层**：
  - 低基数字段（可用于告警筛选与 Group By）：`operation`、`phase`、`errorCategory`、`upstreamStatus`、`upstreamCode`、`runtime`、`reason`、`resource`；
  - 排障字段（**仅用于排障下钻，严禁用于告警 Group By**）：`sandboxId`、`instanceId`、`claimName`、`teamId`、`userId`、`sourceType`、`sourceId`、`durationMs`、`stages`、`error`（脱敏诊断消息，不传裸 `CommandExecutionError` / `rawBody`）。

### 3.2 Metrics（`getMeter('fastgpt.sandbox')`，纯事件驱动）

遵循多副本指标最佳实践：**不在进程内定时扫描 Mongo 上报 Gauge**（实时水位由看板 `overview` 按需读从库聚合），全部采用事件驱动 Counter 与 Histogram：

| 指标名 | 类型 / 单位 | Attributes（严格低基数） | 说明 |
| --- | --- | --- | --- |
| `fastgpt.sandbox.lifecycle.operations` | Counter (`1`) | `operation`, `outcome` (`ok`\|`error`), `error_category`, `upstream_status` (`none`\|`4xx`\|`502`\|`503`\|`504`\|`5xx`), `runtime` | 生命周期成功/失败次数；`upstream_status` 收敛为 6 个桶防止高基数膨胀（精确码留存 Logs/事件表） |
| `fastgpt.sandbox.lifecycle.duration` | Histogram (`ms`) | `operation`, `outcome`, `runtime` | 完整生命周期端到端耗时，配置显式分桶边界 |
| `fastgpt.sandbox.stage.duration` | Histogram (`ms`) | `stage` (`ensure_volume`\|`provider_ensure`\|`archive_upload`\|`archive_restore`\|`provider_delete`\|`volume_delete`), `outcome`, `runtime` | 关键 I/O 阶段耗时，配置显式分桶边界，直接承接慢启动 P95/P99 |
| `fastgpt.sandbox.admission.rejections` | Counter (`1`) | `reason` (`system_quota`\|`team_quota`\|`lease_timeout`\|`disk_quota`), `runtime` | 准入拦截 **100% 精确计数**（不受事件表 60s 去重影响） |
| `fastgpt.sandbox.orphan.reconciled` | Counter (`1`) | `resource` (`container`\|`volume`), `outcome` (`ok`\|`error`), `runtime` | 双向孤儿 GC 命中回收与失败计数 |

**Histogram 显式分桶与慢启动边界**：

- OTel JS SDK 默认 Histogram 最高桶仅 `10,000ms`（10s），无法度量 47s 冷拉镜像、60s 慢启动、120s `POD_READY_TIMEOUT` 与 600s 归档流。
- `fastgpt.sandbox.lifecycle.duration` 与 `fastgpt.sandbox.stage.duration` 创建时统一声明 `unit: 'ms'` 与 `advice.explicitBucketBoundaries`：
  ```ts
  [50, 100, 250, 500, 1000, 2500, 5000, 10000, 20000, 30000, 45000, 60000, 90000, 120000, 180000, 300000, 600000]
  ```
  （若当前锁定 `@opentelemetry/sdk-metrics` 版本不消费 `advice`，则在 [`sdk/otel/src/metrics/client.ts`](../../../../../sdk/otel/src/metrics/client.ts) 通过 `views` 显式注入同等桶边界。）
- **明确不做硬编码 `slow_start` warn**：不在业务代码中设置硬编码慢启动阈值或打印慢启动 warn 日志，避免不同镜像体积/集群规格下的日志噪音；慢启动统一交由上述 Histogram（P95/P99）与 Span 观测。

### 3.3 Spans（`withActiveSpan`，`tracerName: 'fastgpt.sandbox'`）

- 在慢路径激活/恢复/归档/删除及上述 6 个核心阶段挂接轻量 Span（复用 [`packages/service/common/tracing/client.ts`](../../../../../packages/service/common/tracing/client.ts) 的 `withActiveSpan`）。
- **显式 `shouldRecordError`**：排除预期业务 `UserError`（`511000–511005`）、前台等锁超时（`RedisLeaseWaitTimeoutError`）与后台 Cron 非阻塞让路（`RedisLeaseUnavailableError` / `SandboxOperationConflictError` / `SandboxLifecycleStateError`），防止正常 409 拦截与锁让路将 Span 标红污染 APM 错误率。
- **错误脱敏**：Span 异常状态仅记录脱敏诊断摘要与低基数属性，不向 `recordException` 透传含原始 `command` 或 `rawBody` 的裸异常。
- **采样定位**：生产 Tracing 默认采样率为 `1%`（`DEFAULT_PRODUCTION_TRACING_SAMPLE_RATIO = 0.01`），仅作个案根因剖析与看板 `traceId` 关联，不承担统计计数与主告警职责。

---

## 4. `ops_events` 通用运维异常事件日志库集合设计

新建通用共享契约 `packages/global/common/opsEvent/{constants,type}.ts` 与 DAL 仓储 `packages/dal/db/repos/opsEvent/`（`repo.ts`、`repo.type.ts`、`mongo/schema.ts`、`mongo/repo.ts`），导出 `OpsEventRepoToken`，注册 `opsEventMongoCollection` 至 `packages/dal/db/repos/registry.ts` 的 `coreMongoCollections`，并在 `packages/dal/package.json` `exports` 暴露 `./db/repos/opsEvent/repo` 与 `./db/repos/opsEvent/repo.type`。

### 4.1 集合定位与 Schema 契约（固定信封 + `domain` 判别联合 `detail`）

- **数据源与生命周期**：集合名为 `ops_events`（`OpsEventCollectionName`），`datasource: 'log'`（未配置独立 `logWriteUrl` 时由 DAL 透明复用主连接池，已配置时物理隔离；纯 OceanBase 无伴生 Mongo 模式 fail-closed；社区版与商业版通用，**严禁 `isProVersion` 耦合**，**严禁跨 `log` 与 `main` 共用 `tx` 或 `$lookup`**）；默认保留 **`OPS_EVENT_RETENTION_DAYS = 7`** 天（每条写入 `schemaVersion: 1`、`expireAt = createdAt + 7d`）。
- **判别联合与读宽写严**：`OpsEventDomainValues = ['sandbox'] as const`（不提前声明未落地的空域，后续新域按同模式扩展元组与判别联合）；`OpsEventReadSchema` 与 `CreateOpsEventWriteSchema` 均使用 `z.discriminatedUnion('domain', [SandboxOpsEvent...])` 收窄域专属 `operation` / `category` / `sourceType` / `detail`；持久化日期用 `PersistedDateSchema`（禁 `z.coerce.date()` / `ObjectId`），写与查询筛选使用 `strictEnum`，读模型使用共享 `*ReadSchema`（`fallbackEnum` / `optionalFallbackEnum`）将跨版本未知枚举安全降级为 `'unknown'` 或 `undefined`。

| 层级与字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `schemaVersion` | `number` | ✅ | 文档契约版本，当前固定写入 `1`（读侧缺省归约 `1`） |
| `domain` | `'sandbox'`（`OpsEventDomain`） | ✅ | 业务域判别键；全部查询强制按 `domain` 隔离 |
| `createdAt` / `expireAt` | `Date` | ✅ | 事件发生时间与 7 天 TTL 过期时间 |
| `level` | `'error' \| 'warn'`（读模型含 `'unknown'`） | ✅ | 硬失败为 `error`；准入拦截 / 自愈 / 孤儿命中为 `warn` |
| `operation` | `SandboxEventOperation`（读模型含 `'unknown'`） | ✅ | `provision \| restore \| archive \| stop \| delete \| recover \| reconcile \| runtime \| self_heal \| pvc_resize \| admission` |
| `category` | `SandboxErrorCategory` | ✅ | 12 项封闭低基数错误分类枚举（见 §2.1；服务层向看板 DTO 映射为 `errorCategory`） |
| `message` | `string` | ✅ | 脱敏后的诊断摘要（组合外层与根因） |
| `resourceType` / `resourceId` | `string?` | 可选 | 主资源类型（`sandboxId` 存在时写 `'sandbox'`，仅 `claimName` 存在时写 `'pvc'`）与主资源 ID（沙盒域固定写入逻辑 `sandboxId`；全局/孤儿事件允许缺失） |
| `sourceType` / `sourceId` / `teamId` / `userId` | `string?` | 可选 | 业务归属标识（全部可选，防孤儿/全局事件缺字段崩溃） |
| `traceId` | `string?` | 可选 | 自动通过 `getTraceLogContext()?.traceId` 写入（无需建索引），打通看板 → SigNoz 下钻 |
| `detail`（`domain: 'sandbox'`） | `SandboxOpsEventDetailDTO` | 可选（写侧默认 `{}`） | 沙盒域专属诊断明细：`phase?`、`previousStatus?`、`upstreamStatus?`、`upstreamCode?`、`instanceId?`、`claimName?`、`durationMs?`、`stages?`（写侧拦截 `$`/`.`/`__proto__`/`constructor`/`prototype` 键与非法数值；读侧安全剥离脏值） |

### 4.2 4 条精简索引

全部遵循 `fg_<table_short>_<purpose>` 命名规范（≤ 63 ASCII 字节、零墓碑索引），复合索引统一以 `domain: 1` 为前导并携带 `_id: -1` 稳定分页副键，消除全表扫描（`COLLSCAN`）与内存排序（阻塞 `SORT`）：

| 索引名 | 键定义 | 选项与用途 |
| --- | --- | --- |
| `fg_ops_evt_expire` | `{ expireAt: 1 }` | `expireAfterSeconds: 0`，7 天 TTL 自动清理 |
| `fg_ops_evt_dom_ct_id` | `{ domain: 1, createdAt: -1, _id: -1 }` | 按业务域时间倒序分页（`findPage`）与近 24h 概览计数（`countRecent`） |
| `fg_ops_evt_dom_res_ct_id` | `{ domain: 1, resourceId: 1, createdAt: -1, _id: -1 }` | 详情抽屉按业务域 + 资源 ID 查近期异常记录（`listRecentByResource`） |
| `fg_ops_evt_dom_cat_ct_id` | `{ domain: 1, category: 1, createdAt: -1, _id: -1 }` | 按业务域 + 错误分类过滤分页（`findPage`） |

### 4.3 写入策略、极简去重与 Fail-open 边界

- **仅记录异常**：不记录正常成功生命周期事件，不记录慢启动 warn，不记录 `511000` 权限拒绝。
- **直写路径**：生命周期硬失败、恢复失败、运行态系统故障、`self_heal` 自愈重建、`pvc_resize` 失败、孤儿 GC 命中（`orphan_reconciled`）与失败，均通过 `OpsEventRepoToken.create` 100% 非阻塞异步直写（`domain: 'sandbox'`）。
- **高频准入拦截极简 60s 进程内去重**：
  - 仅针对高频 `warn` 准入拦截（`quota_exceeded` / `lease_conflict` / `disk_full`），在进程内以有界 `Map`（按 `(sandboxId || teamId || 'global', errorCategory)` 记录最近写入时间戳，超过容量上限时淘汰最旧条目或合并到 `global`）做 **60s 窗口去重**——窗口内首条立即落库，60s 内同 key 后续重复拦截直接跳过写库。
  - **刻意保持极简**：**无后台定时器、无退出冲刷逻辑、无 `suppressedCount` 字段**。100% 精确准入拒绝次数已由 OTel Counter `fastgpt.sandbox.admission.rejections` 承担，事件表只保留低噪音的可读异常样本，避免多副本状态漂移与尾事件复杂度。
- **全路径非阻塞 `try/catch` Fail-open**：所有事件写入与看板 `overview` 的 `recentEvents24hCount` 计数（`countRecent({ domain: 'sandbox', since })` 命中 `fg_ops_evt_dom_ct_id`）统一包裹 `try/catch`（兼顾 `log` 库波动及纯 OceanBase 无伴生 Mongo 拓扑下的 `DbConfigurationError`），异常仅打 `warn` 并降级，**绝不阻断沙盒主链路与实例管控台**。
- **全入口埋点收口**：
  - `SandboxClient.getEventContext()` 统一收口完整 `SandboxEventIdentityContext`（含 `sandboxId`/`instanceId`/`sourceType`/`sourceId`/`teamId`/`userId`），供 `exec()`、AI 工具满盘钩子（`toolCall/type.ts`、`shell.tool.ts`）、文件上传/解压（`upload.ts`、`extractZip.ts`、`file.ts`、`runtime/files.ts`、`runtime/prepare.ts`）与 `quota.ts` 直接透传，彻底杜绝各入口重复拼装或遗漏 `teamId`/`userId`；
  - `pvcResize/service.ts` 补齐逻辑 `sandboxId`（不再误用物理容器 `sandbox.id`），并按阶段精准隔离告警：扩容前 `statvfs` 探盘失败（`targetGi === undefined`）不误报为 `pvc_resize` 失败；BullMQ `diskCheck` 重试仅在最终失败（`isFinalAttempt`）时记录 `pvc_resize` 失败事件，避免可恢复重试刷屏；
  - `checkSandboxQuota` 透传 `query`（含 `sandboxId`/`sourceType`/`sourceId`/`userId`），避免首次建盒配额拦截丢失实例归属；
  - `lease_timeout` 同时覆盖 `runtime/entrypoint.ts`（`withAgentSandboxLease`）与 `runtime/service.ts`（`ensureSandboxRuntime`）双入口。

---

## 5. `/admin/ops/agent-sandbox` 运维看板 API & UI 设计

### 5.1 API 契约（`packages/global/openapi/admin/ops/agentSandbox.ts`）

1. **`GET /api/admin/ops/agentSandbox/overview`（扩展）**：
   - 新增必选字段 `recentEvents24hCount: number`（近 24 小时异常事件总数），供顶层「异常事件」Tab 角标展示；
   - 默认 `useReadReplica: true` 调用 `OpsEventRepoToken.countRecent({ domain: 'sandbox', since })`（直接命中 `fg_ops_evt_dom_ct_id`）；`log` 库异常或不可用时服务层 fail-open 返回 `0`。
2. **`GET /api/admin/ops/agentSandbox/events`（新增）**：
   - **有界时间范围**：必选 `range ∈ ['1h', '24h', '7d']`（对齐 7 天 TTL，默认 `'24h'`），转换为 `createdAt >= since`（天然屏蔽 TTL 60s 清理延迟残留，严禁无下界全表扫）；
   - **筛选参数**：`level?`、`operation?`、`errorCategory?`（透传至 `findPage({ domain: 'sandbox', category, resourceId: sandboxId, ... })`）、`teamId?`、`sandboxId?`、`keyword?`（`replaceRegChars` 转义、统一限长 `<= 200`，匹配 `resourceId/sourceId/message` 及经精确登录用户名反查解析出的 `userId`）+ 标准分页参数；
   - **读从库与并发聚合**：默认 `useReadReplica: true`，通过 `runMongoReadPair` 并发执行分页列表（`{ createdAt: -1, _id: -1 }`）与 `total` / `summaryByCategory`（禁止将列表文档塞进 `$facet` 防 16MB BSON 上限）；响应 `AgentSandboxOpsEventItemSchema` 保持平铺形态以兼容沙盒运维前端；
   - **分类汇总口径**：`summaryByCategory` 聚合应用**除 `category` 外的全部当前筛选条件**，供错误分类下拉框展示各分类实时计数且选中某分类时其余分类计数不归零；
   - **安全回表**：新增专用 `enrichSandboxOpsEvents`，对可选的 `sourceType`/`sourceId`/`teamId`/`userId` 安全判空后批量补充 `sourceName`、`sourceDeleted`、`teamName`、`userName`。
3. **`GET /api/admin/ops/agentSandbox/detail`（扩展兼容已回收实例）**：
   - 并发查询 `agent_sandbox_instances_v3` 与 `ops_events`（`listRecentByResource({ domain: 'sandbox', resourceId: sandboxId, limit: 20 })`）；
   - 响应允许 `instance: AgentSandboxOpsInstanceItem | null`、`probes: ... | null`，并新增 `recentEvents: AgentSandboxOpsEventItem[]`；
   - 当首次建盒回滚物理删除占位记录（或实例已彻底删除）但仍存在历史异常事件时，正常返回 `200`（`instance: null, probes: null, recentEvents`），**仅两者皆空时返回 404**，彻底避免点 `sandboxId` 炸 404 红框。

### 5.2 UI 交互（`projects/app/src/pageComponents/admin/ops/agent-sandbox/`）

- **顶层双视图切换**：主工作区顶部提供下划线 Tab `实例列表 | 异常事件`（携带 `statusCounts.total` 与 `recentEvents24hCount` 紧凑计数），不新增独立二级路由。
- **顶部 4 张概览卡（`OverviewSection.tsx`）**：
  - 聚焦实例运行态指标（活跃实例与配额、持久卷、归档存储、异常实例 / 旧镜像），点击 `errorCount` / `outdatedImageCount` 自动切至「实例列表」并应用对应筛选，`selectedTeam` 跨双视图同步联动。
- **极简异常事件日志流视图（`EventsSection.tsx`）**：
  - 顶部单行筛选栏（`SingleSelectFilter` 下拉：时间范围 `range` / 错误分类 `errorCategory`（按 `summaryByCategory` 实时计数排序）/ 操作类型 `operation` + 关键词搜索框 + 已选团队/实例 Chip）；
  - 4 列紧凑分页日志表（时间 / 类型·操作 / 沙盒与归属 / 诊断摘要），主列采用原生 `button` 承接键盘焦点并支持整行点击打开右侧统一详情抽屉；
  - 前端 API 客户端（`projects/app/src/web/admin/ops/agentSandboxApi.ts`）集成共享 `readBoundary`，对 `events` 与 `detail.recentEvents` 响应执行跨版本宽容枚举归一化与 `summaryByCategory` 未知分类合并，UI 通过单点标签映射函数将 `'unknown'` 渲染为 `common:UnKnow`。
- **统一 3 入口详情抽屉（`InstanceDetailDrawer.tsx`）**：
  - 入口 A（孤儿/系统事件，无 `sandboxId`）：顶部直显事件类别与元数据，平铺展示诊断摘要、上游码、分阶段耗时与可复制 `traceId`；
  - 入口 B（从事件表点入且带 `sandboxId`）：顶部展示当前事件完整详情，下方同步联查并呈现关联实例实时探针、元信息与管控按钮（若 `instance === null` 则展示「已回收」标签并隐藏底部管控按钮）；
  - 入口 C（从实例表点入）：展示实例实时探针与元信息，底部附「近期异常记录」紧凑列表（点击在抽屉顶部原地预览详情，并可一键跳转该实例全部异常事件，自动按最早事件时间放宽时间范围）。
- **前端工程红线**：所有可点击摘要/按钮/行主触发器使用原生 `button` / Chakra `Button`（对齐实例表主列交互模式），单行变长文本统一复用 `EllipsisText`，共享样式常量（`TH_PROPS`、`FILTER_WRAP_PROPS`）沉淀至 `components.tsx`，新增文案补齐 `LocaleList` 全语种且严禁硬编码品牌名。

---

## 6. 首次建盒失败回滚修复（防 Pending PVC 滞留）

### 6.1 设计取舍：保持异步回滚，不做同锁立即回滚

为保持前台建盒超时/失败路径快速返回、避免在用户请求尾端再叠加最长 5 分钟的 `volume-manager` PVC 删除等待，**本方案明确不做同锁立即回滚**，沿用既有两路异步接管机制：
1. 后台 `*/10 * * * *` `recoverStaleSandboxOperations` Cron 自动回收；
2. 同一沙盒的下一次前台慢路径请求（`prepareSandboxRuntime`）立即接管回收并重建。

> **预期占额窗口说明**：由于不做同锁立即回滚，首次建盒失败写入的 `provisioning` 占位记录在被下次请求接管或 10 分钟 Cron 回收前（**0–10 分钟**窗口内），仍处于 `sandboxActiveStatusList` 并短暂计入全局与团队活跃配额。若单团队 `maxPerTeam` 较小（如 `5`），短时间连续多次建盒 `504` 可能在该窗口内短暂触发 `511003`（团队配额满），待 Cron 回收或下一次请求接管后自动释放，属于预期权衡。

### 6.2 精确回滚判定与物理删占位闭环

| 场景 | 判定条件 | 回滚步骤 | 终态与返回值 |
| --- | --- | --- | --- |
| **首次建盒失败** | `status === 'provisioning' && !resource.operation?.previousStatus && !resource.storage?.archive?.objectKey` | `rollbackClaimed` → 删远端容器（`rollbackProviderReleased`）→ 删新建空 PVC（`rollbackVolumeReleased`，透传 `stepLease.signal`）→ `beforeDelete: assertContainerReleased` + `assertValid()` | 经 `runSandboxLifecycleDeletion`（显式传 `status: 'provisioning'`）物理删除未激活占位文档，返回 **`null`** |
| **温盘唤醒失败** | `status === 'provisioning' && resource.operation?.previousStatus === 'stopped'`（或已有归档指针） | 删远端容器，**保留原有温盘 PVC** | `runSandboxLifecycleOperation` 退回 `stopped`，返回最新 DTO |
| **冷归档恢复失败** | `status === 'restoring'` | 删临时容器 + 删新建空 PVC（透传 `stepLease.signal`） | 保留无损 S3 归档，`$unset instanceId/storage.volumes/storage.mountPath` 退回 `archived` |

**三处关键边界修复**：
1. **`lifecycle/runner.ts`**：`SandboxLifecycleDeleteDefinition['finish']` 增加可选 `beforeDelete` 并在执行后校验 `context.assertValid()`；`runSandboxLifecycleDeletion` 调用 `deleteClaimed` 必须显式透传 `status: params.definition.status`（原默认 `'deleting'` 会导致在 `'provisioning'` 上 `deletedCount === 0` 陷入每 10 分钟永久报错死循环与永久占额）。
2. **`lifecycle/service.ts`**：`recoverSandboxActivationWithinLease` 返回类型收敛为 `Promise<SandboxInstanceDTO | null>`；`deleteSessionVolume(claimName, { signal: stepLease.signal })` 透传租约取消信号，失租即中止长达 350s 的 HTTP 等待。
3. **`runtime/service.ts`**：`prepareSandboxRuntime` 慢路径调用 `recoverSandboxActivationWithinLease` 后重新收窄 `if (current)`，当返回 `null` 时自然落入下方 `if (!current)` 分支重新检查配额并新建 `generationId: '0'` 占位自愈重建，杜绝空指针崩溃。

---

## 7. 分阶段实施待办清单

### Stage 1：底层契约、回滚修复与文档手册（并行无冲突）
- [x] **DAL 与全局契约**：
  - 在 `packages/global/common/opsEvent/{constants,type}.ts` 定义通用运维异常事件常量与枚举契约（`OPS_EVENT_RETENTION_DAYS = 7`、`MAX_OPS_EVENT_KEYWORD_LENGTH = 200`、`OpsEventDomainValues = ['sandbox']`、`OpsEventLevelValues`、`OpsEventTimeRangeValues = ['1h', '24h', '7d']`），各调用方直接从 `common/opsEvent` 导入复用；`packages/global/core/ai/sandbox/{constants,type}.ts` 仅保留沙盒专属操作与错误分类枚举及 Schema；
  - 在 `packages/dal/db/repos/opsEvent/` 实现通用 `ops_events` 集合（`datasource: 'log'`、`schemaVersion: 1`、7 天 TTL、4 条 `fg_ops_evt_*` 索引、固定信封 + `z.discriminatedUnion('domain', ...)` `detail`、`OpsEventRepoToken`、`countRecent`/`findPage`/`listRecentByResource`），注册 `coreMongoCollections` 与 `package.json` `exports` 并补齐单测；
  - 在 `packages/global/openapi/admin/ops/agentSandbox.ts` 扩展 `overview` / `detail` 并新增 `events` 契约与 path 注册（时间范围收敛至 `7d`）。
- [x] **首次建盒失败回滚修复**：
  - 修改 `lifecycle/runner.ts`（`beforeDelete` + `deleteClaimed` 透传 `status`）、`lifecycle/service.ts`（首次建盒删空 PVC + 删占位返回 `null` + `signal` 透传）、`runtime/service.ts`（`if (current)` 收窄防 NPE）并补齐单测。
- [x] **设计文档与告警手册**：
  - 新增 `observability-and-ops-events.md` 与 `signoz-sandbox-alerts.md`，更新 `index.md` 顶部导航、回滚说明及全篇 `511000–511005` 错误码。

### Stage 2：可观测性核心与全链路埋点
- [x] 在 `infrastructure/opensandbox/errors.ts` 导出 `iterCauseChain`，在 `infrastructure/volume/service.ts` 引入结构化 `VolumeManagerError`；
- [x] 新建 `packages/service/core/ai/sandbox/observability/`：`diagnostic.ts`（统一分类与脱敏）、`metrics.ts`（`getMeter('fastgpt.sandbox')` 5 指标 + `explicitBucketBoundaries`）、`events.ts`（非阻塞直写 + 极简 60s 准入去重 + `traceId` + fail-open）；
- [x] 接入全链路埋点：`lifecycle/{runner,service}.ts`（修复 `markOperationFailed` 与 `archive` `cause` 透传）、`runtime/{service,client,entrypoint}.ts`（含 `self_heal` 与双租约超时入口）、`archive.ts`、`resource.ts`（孤儿 GC 命中/失败）、`quota.ts`、`pvcResize/service.ts`（修正逻辑 `sandboxId`）、`toolCall/{type,shell.tool}.ts`、`extractZip.ts`、`skillEdit/runtime.ts`（清理 `rawBody` 并统一 `LogCategories.MODULE.AI.SANDBOX`）；
- [x] 核实 `@opentelemetry/sdk-metrics` 显式桶边界生效并补齐单元/契约测试。

### Stage 3：运维看板 API 与 UI 闭环
- [x] 扩展 `packages/service/core/ai/sandbox/application/ops.ts` 与 `projects/app/src/service/admin/agentSandboxOps.ts`（`overview.recentEvents24hCount`、`events` 查询与 `enrichSandboxOpsEvents`、`detail` 兼容 `instance: null` 返回历史异常）；
- [x] 新增 `projects/app/src/pages/api/admin/ops/agentSandbox/events.ts` 并更新 `overview.ts` / `detail.ts`；
- [x] 更新 `projects/app/src/web/admin/ops/agentSandboxApi.ts`（集成 `readBoundary` 跨版本读边界保护）与 `projects/app/src/pageComponents/admin/ops/agent-sandbox/`（顶层下划线 `实例列表 | 异常事件` 双视图、单行 `SingleSelectFilter` 筛选栏、4 列紧凑日志表、统一 3 入口详情抽屉与已回收实例兼容），补齐全语种 i18n；
- [ ] 在测试/生产 SigNoz 按 [告警手册](./signoz-sandbox-alerts.md) 落地 Logs、Metrics 与 K8s 规则并核验通知链路。
