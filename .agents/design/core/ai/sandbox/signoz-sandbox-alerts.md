# SigNoz Agent Sandbox 与基础设施告警手册

> 本文面向 SRE 与 SigNoz 管理员，提供可直接落地的 Agent Sandbox 日志告警、OTel Metrics 告警及 Kubernetes / OpenSandbox / Volume Manager 外部基础设施告警配置与排查 Runbook。
> 完整架构、错误诊断分类、指标与运维异常事件表设计见 [Agent Sandbox 可观测性与运维异常事件设计](./observability-and-ops-events.md) 与 [Agent Sandbox 当前设计](./index.md)。

## 1. 使用前提与关键避坑

### 1.1 Service name

示例统一使用：

```text
service.name = 'fastgpt-client'
```

实际值由部署环境变量 `OTEL_SERVICE_NAME` 决定（例如 `fastgpt-cn-client`）。不同集群或环境使用不同 `service.name` 时请按实际值填写或分别建规则，不要跨环境合并。

### 1.2 ⚠️ 严禁使用 `category = 'ai.sandbox'` 字符串等值过滤（必踩静默失灵坑）

在 [`sdk/otel/src/logger/otel.ts`](../../../../../sdk/otel/src/logger/otel.ts) 中，LogTape 的 `LogCategories.MODULE.AI.SANDBOX` 以**数组类型**写入 OTel LogRecord 属性：

```json
{
  "attributes": {
    "category": ["ai", "sandbox"]
  }
}
```

- **严禁**在 SigNoz Filter 或 ClickHouse SQL 中写 `category = 'ai.sandbox'` 或 `attributes_string['category'] = 'ai.sandbox'`——该条件将 **100% 匹配不到任何日志**，导致告警静默失效。
- **正确做法**：所有 FastGPT 日志告警一律以 `service.name` + `severity_text` + 精确 `body.__log_message` + `body.errorCategory` 作为主过滤条件（与 [SigNoz Redis 告警手册](../../../common/redis/signoz-redis-alerts.md) 保持一致）。

### 1.3 OTel 日志字段与高基数分组红线

| SigNoz 字段 | 用途 | 允许用于 Group By |
| --- | --- | --- |
| `service.name` | 应用/进程边界 | ✅ 是 |
| `severity_text` | `error`、`warn`、`info`、`debug` | ✅ 是 |
| `body.__log_message` | 稳定日志消息（8 条固定锚点） | ✅ 是 |
| `body.errorCategory` | 12 项封闭错误分类（如 `pod_ready_timeout`、`volume_error`） | ✅ 是 |
| `body.operation` / `body.phase` / `body.reason` / `body.resource` / `body.runtime` | 低基数维度字段 | ✅ 是 |
| `body.sandboxId` / `body.instanceId` / `body.teamId` / `body.userId` / `body.claimName` / `body.error` / `trace_id` | 排障下钻字段 | ❌ **严禁** |

> **分组红线**：所有告警规则的 Group By **严禁**包含 `sandboxId`、`instanceId`、`teamId`、`userId`、`claimName`、`sourceId` 或原始错误文本，避免高基数导致 SigNoz 指标/告警序列爆炸与通知风暴。

### 1.4 通用默认配置

| 参数 | 默认值 |
| --- | --- |
| Evaluation window | Rolling 5 分钟（特殊规则见各条说明） |
| Evaluation frequency | 1 分钟 |
| No-data | No alert / OK |
| Match type | `at least once` |
| Repeat notification | P1 15 分钟；P2 60 分钟 |
| 维护窗口 | 发布、集群缩扩容或镜像批量切换使用 SigNoz Maintenance Window，不临时改 Filter |

---

## 2. 第一部分：FastGPT SigNoz Logs 告警规则

> 仅依赖 OTel Logs，**兼容未开启 OTel Metrics 的部署环境**。生产未开 Metrics 时，至少完整配置 S1–S5。

### S1. 沙盒创建 / 恢复连续失败

- **严重度**：P1
- **Filter（常规建盒/恢复失败）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'error'
AND body.__log_message = 'Sandbox lifecycle operation failed'
AND body.operation IN ('provision', 'restore')
```

- **Filter（Pod 就绪超时专线，建议同规则双条件或拆独立子规则）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'error'
AND body.__log_message = 'Sandbox lifecycle operation failed'
AND body.errorCategory = 'pod_ready_timeout'
```

- **Aggregate / Group By**：`count()`；Group By：`service.name`、`body.operation`、`body.errorCategory`、`body.runtime`。
- **阈值与窗口**：
  - 常规失败：5 分钟内 `>= 3`；
  - `pod_ready_timeout` 专线：5 分钟内 `>= 2`（单次 504 即可提示集群调度或镜像拉取风险，连续 2 次立即响应）。
- **排查 Runbook**：
  1. 在 SigNoz Logs 展开告警日志，查看 `body.errorCategory`、`body.upstreamStatus`、`body.upstreamCode`、`body.error` 与 `body.stages`；
  2. 若命中 `pod_ready_timeout`（`504 KUBERNETES::POD_READY_TIMEOUT`），优先排查 K8s 命名空间 `ResourceQuota`（联动 K1/K2）、节点资源不足（`FailedScheduling`）与镜像拉取耗时（`ImagePullBackOff` / 冷节点直连 `ghcr.io`）；
  3. 若命中 `provider_5xx` / `provider_transport`，排查 `opensandbox-server` 服务健康度与网络连通性（联动 K3）；
  4. 登录 `/admin/ops/agent-sandbox`「异常事件」视图确认影响范围，复制 `traceId` 回查 SigNoz 全链路。

### S2. Volume Manager / 持久卷操作失败

- **严重度**：P1
- **Filter**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'error'
AND (
  body.errorCategory = 'volume_error'
  OR body.__log_message = 'Sandbox PVC resize failed'
)
```

- **Aggregate / Group By**：`count()`；Group By：`service.name`、`body.__log_message`、`body.operation`、`body.runtime`。
- **阈值与窗口**：5 分钟内 `>= 2`。
- **排查 Runbook**：
  1. 查看 `body.operation`（`provision` / `restore` / `archive` / `delete` / `pvc_resize`）、`body.upstreamStatus` 与 `body.error`；
  2. 检查 `volume-manager` Pod 日志与健康状态（联动 K3），核对 `VM_AUTH_TOKEN` 与 FastGPT `opensandbox.volumeManagerToken` 是否一致；
  3. K8s 环境执行 `kubectl get resourcequota,pvc -n <namespace>` 核查 `persistentvolumeclaims` 数量上限、`requests.storage` 配额、CSI 驱动状态及 PVC `Terminating` 卡死；
  4. 若仅 `Sandbox PVC resize failed` 触发，核查 `StorageClass` `allowVolumeExpansion: true`、`external-resizer` 与 OpenSandbox `[kubernetes] metadata_sync_pods = true`（AWS EBS 需核查 6 小时 `ModifyVolume` 冷却）。

### S3. 冷归档 / 恢复数据面失败或后台生命周期恢复失败

- **严重度**：P1
- **Filter**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'error'
AND (
  body.__log_message = 'Sandbox lifecycle recovery failed'
  OR body.errorCategory = 'archive_error'
  OR (
    body.__log_message = 'Sandbox lifecycle operation failed'
    AND body.operation IN ('archive', 'stop', 'delete')
  )
)
```

- **Aggregate / Group By**：`count()`；Group By：`service.name`、`body.__log_message`、`body.operation`、`body.errorCategory`。
- **阈值与窗口**：5 分钟内 `>= 3`（注：后台 `recoverStaleSandboxOperations` 每 10 分钟运行一次，若需覆盖跨轮次持续卡死，可同步评估 15 分钟内 `>= 3`）。
- **排查 Runbook**：
  1. 若 `body.__log_message = 'Sandbox lifecycle recovery failed'`，说明过渡态卡死在 Cron 重试后仍无法回滚/清理，检查 `/admin/ops/agent-sandbox` 筛选「仅异常态」实例查看 `operation.phase` 与 `operation.error`；
  2. 若 `body.errorCategory = 'archive_error'`，检查 `S3PrivateBucket` 连通性/权限/Multipart 报错，以及容器内 `fastgpt-ide-agent` `:1319` `/archive/pack` 与 `/archive/extract` 响应；
  3. 排查 `archive` 持续失败是否导致温盘无法回收、进而推高 K8s PVC 配额（联动 K1）。

### S4. 孤儿资源对账失败 / 连续出现孤儿容器或 PVC 泄漏命中

- **严重度**：P2
- **Filter（对账执行失败）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'error'
AND body.__log_message = 'Sandbox orphan reconciliation failed'
```

- **Filter（孤儿泄漏命中突增）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'warn'
AND body.__log_message = 'Sandbox orphan reconciled'
```

- **Aggregate / Group By**：`count()`；Group By：`service.name`、`body.__log_message`、`body.resource`、`body.runtime`。
- **阈值与窗口**：
  - 对账失败（Cron 周期 30 分钟）：30 分钟内 `>= 1`；
  - 孤儿泄漏命中：60 分钟内 `>= 3`（单次偶发兜底回收不打扰，连续命中说明主链路存在泄漏源）。
- **排查 Runbook**：
  1. 若对账失败，检查 `opensandbox-server` 列表接口与 `volume-manager` `GET /v1/volumes` 及 Redis 观察键可用性；
  2. 若连续命中 `body.resource = 'volume'` 或 `'container'`，对照 S1/S3 时间线排查是否存在大量创建超时、进程 OOM 重启或回滚异常，确认集群是否存在滞留 `Pending` PVC（联动 K2）。

### S5. 高频准入拦截与运行态自愈重建突增

- **严重度**：P2
- **Filter（准入拦截突增）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'warn'
AND body.__log_message = 'Sandbox admission rejected'
```

- **Filter（运行态死容自愈重建突增）**：

```text
service.name = 'fastgpt-client'
AND severity_text = 'warn'
AND body.__log_message = 'Sandbox runtime self-healed'
```

> 说明：`511000`（`agentSandboxPermissionDenied`，套餐或全局开关未开通）属于正常权限控制，不会写入 `Sandbox admission rejected` 日志。若需关注运行态不可恢复系统故障，可将 `severity_text = 'error' AND body.__log_message = 'Sandbox runtime failed'`（5 分钟 `>= 5`）作为辅助 P2 规则配置。

- **Aggregate / Group By**：`count()`；Group By：`service.name`、`body.__log_message`、`body.errorCategory`、`body.reason`、`body.runtime`。
- **阈值与窗口**：
  - 准入拦截：5 分钟内 `>= 10`（其中 `body.reason = 'system_quota'` 代表全局 `511002` 打满，可单独调低为 5 分钟 `>= 3`）；
  - 运行态自愈重建：10 分钟内 `>= 5`。
- **排查 Runbook**：
  1. 准入拦截按 `body.reason` 分类处置：
     - `system_quota`（`511002`）：核查 `/admin/ops/agent-sandbox` 活跃配额水位与 Top 团队；结合 §4.1 容量不变量同步评估上调 `common.maxEditDebug` 与 K8s `ResourceQuota`；
     - `team_quota`（`511003`）：确认是否单团队突发高峰，或是否因集群异常导致首次建盒失败占位在 0–10 分钟 Cron 回收窗口内短暂占额（先查 S1）；
     - `lease_timeout`（`511001`）：排查同沙盒长时间阻塞的启动/恢复/归档操作与 Redis 锁健康度；
     - `disk_quota`（`511005`）：排查用户工作区写满或 K8s 动态 PVC 扩容失败（联动 S2）；
  2. 运行态自愈突增（`Sandbox runtime self-healed`）：说明运行中 Pod 频繁被集群杀死或驱逐，检查 K8s Pod `OOMKilled`（评估 `common.memoryMiB` 与 `memoryOvercommitFactor`）、节点 `Evicted` 压力与 OpenSandbox 控制器事件。

---

## 3. 第二部分：FastGPT SigNoz OTel Metrics 告警规则

> 依赖开启 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`（或 `OTEL_EXPORTER_OTLP_ENDPOINT`）。
> OTel 指标名经 Collector 写入 Prometheus/ClickHouse 存储时，通常会将 `.` 转为 `_` 并追加单位/类型后缀（例如 `fastgpt.sandbox.lifecycle.operations` → `fastgpt_sandbox_lifecycle_operations_total`，`fastgpt.sandbox.stage.duration` → `fastgpt_sandbox_stage_duration_milliseconds_bucket`）。配置前请在 SigNoz **Metrics Explorer** 核对实际表内指标名。

### M1. 建盒 / 恢复失败率突增

- **严重度**：P1
- **指标**：`fastgpt.sandbox.lifecycle.operations`（Counter）
- **PromQL 参考**（SigNoz Query Builder 可配置 A=失败率、B=失败数，或直接用 PromQL）：

```promql
(
  sum by (service_name, operation, runtime) (
    increase(fastgpt_sandbox_lifecycle_operations_total{operation=~"provision|restore", outcome="error"}[5m])
  )
  /
  clamp_min(
    sum by (service_name, operation, runtime) (
      increase(fastgpt_sandbox_lifecycle_operations_total{operation=~"provision|restore"}[5m])
    ),
    1
  )
) > 0.2
and
sum by (service_name, operation, runtime) (
  increase(fastgpt_sandbox_lifecycle_operations_total{operation=~"provision|restore", outcome="error"}[5m])
) >= 3
```

- **Group By**：`service.name`、`operation`、`runtime`（严禁混入高基数标签）。
- **阈值与窗口**：Rolling 5 分钟，错误率 `> 20%` **且** 失败次数 `>= 3`（低流量保护）。
- **排查 Runbook**：按 `error_category` 与 `upstream_status`（`4xx`/`502`/`503`/`504`/`5xx`）下钻该指标分布，随后按 S1 Runbook 排查 K8s 配额、镜像拉取与 OpenSandbox 控制面。

### M2. 容器启动慢启动预警（P95 / P99）

- **严重度**：P2
- **指标**：`fastgpt.sandbox.stage.duration`（Histogram，单位 `ms`；依赖显式 `explicitBucketBoundaries` 覆盖至 `600000ms`）
- **PromQL 参考（P95 > 30s 或 P99 > 60s）**：

```promql
# P95 > 30s (30000ms)
histogram_quantile(
  0.95,
  sum by (le, service_name, runtime) (
    rate(fastgpt_sandbox_stage_duration_milliseconds_bucket{stage="provider_ensure"}[15m])
  )
) > 30000
and
sum by (service_name, runtime) (
  increase(fastgpt_sandbox_stage_duration_milliseconds_count{stage="provider_ensure"}[15m])
) >= 5
```

```promql
# P99 > 60s (60000ms)
histogram_quantile(
  0.99,
  sum by (le, service_name, runtime) (
    rate(fastgpt_sandbox_stage_duration_milliseconds_bucket{stage="provider_ensure"}[15m])
  )
) > 60000
and
sum by (service_name, runtime) (
  increase(fastgpt_sandbox_stage_duration_milliseconds_count{stage="provider_ensure"}[15m])
) >= 5
```

- **Group By**：`service.name`、`runtime`（Histogram 聚合必须保留 `le`）。
- **阈值与窗口**：Rolling 15 分钟（样本数 `>= 5`），`P95 > 30s` 或 `P99 > 60s`。
- **排查 Runbook（含镜像仓库排查指引）**：
  1. 同步查看 `fastgpt.sandbox.stage.duration` 的 `ensure_volume` 与 `provider_ensure` 分位数，确认瓶颈在卷创建还是容器拉起；
  2. **镜像仓库排查（重点）**：检查 `subservice.agentSandbox.opensandbox.image` 配置与新调度冷节点事件（`kubectl describe pod` 查看 `Pulling` → `Pulled` 耗时）——**严禁生产集群冷节点直连公网 `ghcr.io` 拉取大体积沙盒镜像**（曾引发冷节点 47s 拉镜像 / 60s 慢启动），应同步镜像至同地域私有镜像仓库（如 ACR / Harbor / ECR）并配置节点镜像预热或镜像拉取缓存；
  3. 检查集群自动扩容节点冷启动时长、CSI 挂卷（`AttachVolume`/`MountVolume`）耗时与 `opensandbox-server` 创建并发压力；
  4. 在 SigNoz Traces 按 `service.name` 与 Span 耗时过滤慢请求，核对单次冷启动逐阶段明细。

### M3. 准入拒绝速率突增

- **严重度**：P2
- **指标**：`fastgpt.sandbox.admission.rejections`（Counter，100% 精确计数，不受事件表 60s 去重影响）
- **PromQL 参考**：

```promql
sum by (service_name, reason, runtime) (
  increase(fastgpt_sandbox_admission_rejections_total[5m])
) >= 10
```

- **Group By**：`service.name`、`reason`（`system_quota`/`team_quota`/`lease_timeout`/`disk_quota`）、`runtime`。
- **阈值与窗口**：Rolling 5 分钟内单 `reason` 增量 `>= 10`（建议对 `reason="system_quota"` 单独设 `>= 3` 及时响应全站满额）。
- **排查 Runbook**：同 S5，按 `reason` 定位是平台配额、单团队配额、锁争用还是磁盘写满，并结合 `/admin/ops/agent-sandbox` 核对实时水位。

---

## 4. 第三部分：外部基础设施告警规则（K8s / OpenSandbox / Volume Manager）

> FastGPT 应用侧告警只能感知“已经开始报错”，必须配齐 Kubernetes 命名空间配额与外部微服务的先行告警，在资源触顶前提前介入。

### 4.1 强制容量配比不变量（生产配置基线）

`ns-4gabgrbc` 故障的根本配置缺陷在于 FastGPT 默认 `common.maxEditDebug = 100` 远超 K8s 命名空间 `ResourceQuota.hard.pods = 20`，导致 FastGPT 无法在准入层限流，所有超额请求穿透 K8s 触发 120s 阻塞与 504。生产部署必须严格满足以下不变量：

```text
K8s Namespace ResourceQuota hard.pods
  >= common.maxEditDebug
   + common.lifecycleConcurrency
   + 基础设施组件 Pod 副本数（opensandbox-server / controller / volume-manager / proxy 等）
```

存储配额同理必须满足：

- `hard.persistentvolumeclaims` `>=`（预期 `running + stopped` 温盘实例峰值）`+`（`common.lifecycleConcurrency` 恢复并发临时新卷）`+`（命名空间内其他基础设施 PVC）；
- `hard["requests.storage"]` `>=` 预期温盘总容量（开启 K8s 动态 PVC 扩容时按稳态扩容后实际均值叠加 30% 余量估算，并确保 `archiveInactiveDays` 及时冷归档释放旧 PVC）；
- `hard["limits.cpu"]` / `hard["limits.memory"]`（或 `requests.*`）`>=` `(common.maxEditDebug + common.lifecycleConcurrency) × 单沙盒规格 / 对应 OvercommitFactor + 基础设施余量`。

> 变更 `common.maxEditDebug`、`common.lifecycleConcurrency`、单沙盒规格或 K8s `ResourceQuota` 时，必须双向同步校验上述公式。

### K1. K8s `ResourceQuota` 水位告警（Pods / PVC / Storage / CPU / Memory）

- **严重度**：水位 `>= 85%` 为 **P2**（容量预警）；水位 `>= 95%` 或 `used == hard` 为 **P1**（配额即将或已打满）
- **数据源**：`kube-state-metrics` 采集的 `kube_resourcequota` 指标（替换为沙盒所在真实 `namespace`）
- **PromQL 参考（Pods 专项，P2 / P1）**：

```promql
# P2: Pods 使用率 >= 85%
(
  kube_resourcequota{namespace="<sandbox-namespace>", resource="pods", type="used"}
  / ignoring(type)
  clamp_min(kube_resourcequota{namespace="<sandbox-namespace>", resource="pods", type="hard"}, 1)
) >= 0.85
```

```promql
# P1: Pods 使用率 >= 95% 或已打满 (used == hard)
(
  kube_resourcequota{namespace="<sandbox-namespace>", resource="pods", type="used"}
  / ignoring(type)
  clamp_min(kube_resourcequota{namespace="<sandbox-namespace>", resource="pods", type="hard"}, 1)
) >= 0.95
```

- **PromQL 参考（PVC 数量 / 存储 / CPU / Memory 通用配额水位）**：

```promql
# 覆盖 persistentvolumeclaims、requests.storage、requests.cpu、limits.cpu、requests.memory、limits.memory
(
  kube_resourcequota{
    namespace="<sandbox-namespace>",
    resource=~"persistentvolumeclaims|requests.storage|requests.cpu|limits.cpu|requests.memory|limits.memory",
    type="used"
  }
  / ignoring(type)
  clamp_min(
    kube_resourcequota{
      namespace="<sandbox-namespace>",
      resource=~"persistentvolumeclaims|requests.storage|requests.cpu|limits.cpu|requests.memory|limits.memory",
      type="hard"
    },
    1
  )
) >= 0.85
```

- **Group By**：`namespace`、`resourcequota`、`resource`。
- **阈值与窗口**：P2 持续 `5m` 满足 `>= 0.85`；P1 持续 `2m` 满足 `>= 0.95`（或 `used == hard`）。
- **排查 Runbook**：
  1. 执行 `kubectl describe resourcequota -n <sandbox-namespace>` 确认触顶项；
  2. 核对 §4.1 容量配比不变量：若 `common.maxEditDebug` 高于 K8s 配额，立即调低 `maxEditDebug`（或扩容 K8s `ResourceQuota`）止血；
  3. 在 `/admin/ops/agent-sandbox` 检查是否存在闲置未停实例或卡死过渡态，必要时批量冷归档 `stopped` 实例释放 PVC；
  4. 检查是否存在未清理的孤儿 Pod / Pending PVC（联动 K2 与 S4）。

### K2. K8s Event `FailedCreate`（`exceeded quota`）与 `Pending` PVC 滞留超时

- **严重度**：P1
- **子规则 K2a（K8s Event `FailedCreate` / `exceeded quota`，基于 SigNoz K8s Events Logs）**：

```text
k8s.namespace.name = '<sandbox-namespace>'
AND k8s.event.reason = 'FailedCreate'
AND body CONTAINS 'exceeded quota'
```

- **Aggregate / Group By（K2a）**：`count()`；Group By：`k8s.namespace.name`、`k8s.event.reason`（严禁按 Pod/ReplicaSet 名分组）。
- **阈值与窗口（K2a）**：5 分钟内 `>= 1`（一旦出现配额拒绝创建 Pod/PVC 立即告警）。
- **子规则 K2b（`Pending` PVC 滞留超时，基于 `kube-state-metrics`）**：

```promql
count by (namespace) (
  kube_persistentvolumeclaim_status_phase{namespace="<sandbox-namespace>", phase="Pending"} == 1
) > 0
```

- **Group By（K2b）**：`namespace`（**严禁**按高基数 `persistentvolumeclaim` 名分组）。
- **阈值与窗口（K2b）**：**`for: 15m`**（必须持续超过 15 分钟才触发，**原因**：采用 `volumeBindingMode: WaitForFirstConsumer` 的 StorageClass 在 PVC 刚建出、首个沙盒 Pod 尚未完成调度绑定的几十秒内会短暂处于 `Pending`，`> 15m` 窗口可同时避开正常建盒延迟与 10 分钟 Cron 首次回滚回收窗口，精准捕获真正滞留的孤儿/坏卷）。
- **排查 Runbook**：
  1. 执行 `kubectl get pvc -n <sandbox-namespace> --field-selector status.phase=Pending` 与 `kubectl describe pvc <name>` 查看卡住原因（无消费 Pod / CSI 供给失败 / 存储配额满）；
  2. 核查对应 `claimName` 是否仍存在于 Mongo `agent_sandbox_instances_v3`：若处于 `provisioning` 且无 `previousStatus`，检查 `recoverStaleSandboxOperations` Cron 是否正常执行（联动 S3）；若无 Mongo 引用，确认 `reconcileOrphanSandboxResources`（30 分钟观察窗口）是否正常运行（联动 S4）；
  3. 同步检查 K1 与 S1，排除因 Pod 无法创建导致新卷永不被消费的连锁反应。

### K3. `opensandbox-server` HTTP 5xx / 504 突增与 `volume-manager` 5xx 错误率告警

- **严重度**：P1
- **子规则 K3a（`opensandbox-server` 5xx / 504，基于网关/Ingress/OTel HTTP Server Metrics 或容器日志）**：
  - Metrics PromQL 参考（按实际 Ingress/OTel HTTP 指标名调整）：

```promql
# opensandbox-server 5xx 错误率 > 5% 且 5m 错误数 >= 3（或 504 单独 >= 2）
(
  sum by (service_name) (
    increase(http_server_request_duration_seconds_count{service_name="opensandbox-server", http_response_status_code=~"5.."}[5m])
  )
  /
  clamp_min(
    sum by (service_name) (
      increase(http_server_request_duration_seconds_count{service_name="opensandbox-server"}[5m])
    ),
    1
  )
) > 0.05
and
sum by (service_name) (
  increase(http_server_request_duration_seconds_count{service_name="opensandbox-server", http_response_status_code=~"5.."}[5m])
) >= 3
```

```promql
# opensandbox-server HTTP 504 专线（直接映射 POD_READY_TIMEOUT）
sum by (service_name) (
  increase(http_server_request_duration_seconds_count{service_name="opensandbox-server", http_response_status_code="504"}[5m])
) >= 2
```

- **子规则 K3b（`volume-manager` 5xx 错误率告警）**：
  - Metrics PromQL 参考（未采集 HTTP 指标时可用 SigNoz Logs 过滤 `service.name = 'volume-manager' AND severity_text = 'error'` 5 分钟 `>= 2` 兜底）：

```promql
(
  sum by (service_name) (
    increase(http_server_request_duration_seconds_count{service_name="volume-manager", http_response_status_code=~"5.."}[5m])
  )
  /
  clamp_min(
    sum by (service_name) (
      increase(http_server_request_duration_seconds_count{service_name="volume-manager"}[5m])
    ),
    1
  )
) > 0.05
and
sum by (service_name) (
  increase(http_server_request_duration_seconds_count{service_name="volume-manager", http_response_status_code=~"5.."}[5m])
) >= 2
```

- **Group By**：`service_name`、`http_response_status_code`（严禁按含 `sandboxId`/`claimName` 的原始 URL path 分组，需使用路由模板 `http.route` 或忽略 path）。
- **阈值与窗口**：Rolling 5 分钟，`opensandbox-server` 5xx 错误率 `> 5%` 且 `>= 3`（504 `>= 2`）；`volume-manager` 5xx 错误率 `> 5%` 且 `>= 2`。
- **排查 Runbook**：
  1. `opensandbox-server` 504 突增时，立即查 `opensandbox-server` 与 `opensandbox-controller` 日志、K8s `ResourceQuota`（K1）与集群调度/拉镜像事件（M2）；
  2. `opensandbox-server` 500/502/503 突增时，检查 Pod 重启/OOM、K8s API Server 连通性与 ServiceAccount RBAC；
  3. `volume-manager` 5xx 突增时，检查 `volume-manager` Pod 日志、K8s Namespace PVC RBAC、`StorageClass`/CSI 健康度或 Docker Daemon socket 响应延迟。

---

## 5. Dashboard 趋势与不告警边界

以下信号仅用于 SigNoz Dashboard 趋势观测或 `/admin/ops/agent-sandbox` 实时快照，**不直接配置值班通知**：

- 正常成功的生命周期操作与常规 Cron 巡检日志（如 `Found running sandboxes inactive > ...`、0 孤儿常规对账）；
- 后台 Cron 非阻塞锁让路（`RedisLeaseUnavailableError`、`SandboxOperationConflictError`、`SandboxLifecycleStateError`）；
- `511000`（`agentSandboxPermissionDenied`）正常套餐/功能开关权限拦截；
- `fastgpt.sandbox.lifecycle.duration` / `fastgpt.sandbox.stage.duration` 中非 `provider_ensure` 的长尾分布（如 `archive_upload` / `archive_restore` 大工作区传输耗时，用于容量趋势分析而非即时告警）；
- 沙盒实时活跃数、温盘 PVC 总数、S3 归档总占用（由 `/admin/ops/agent-sandbox` `overview` 按需读从库展示，不在多副本进程内做周期扫表 Gauge）。

> 日志消息（`body.__log_message`）、错误分类枚举或指标名发生变更时，必须同步更新本文档对应规则。
