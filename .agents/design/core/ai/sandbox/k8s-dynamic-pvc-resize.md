# Agent Sandbox Kubernetes 动态 PVC 扩容设计方案

状态：当前实现（基于 OpenSandbox `1.3.0`）

最后核对：2026-12-03

关联文档：

- [Agent Sandbox 设计方案](./index.md)

## 1. 背景与目标

Kubernetes 运行时下，Agent Sandbox 持久卷统一挂载于 `$HOME`（`/home/sandbox`）。此前新建 PVC 按 `storageSizeGi` 一次性分配满额容量（如 10Gi）会浪费大量轻载会话的存储配额；而早期在每次写入口热路径同步执行 `statvfs` 探盘和短等待的方案，在非内网/跨区环境下会为高频 Agent 工具调用（含纯读 `sandbox_shell`）引入额外 1~2 次跨网 RTT。

本方案基于 **`@alibaba-group/opensandbox@^1.3.0`**、OpenSandbox 服务端 **`[kubernetes] metadata_sync_pods = true`** 与统一异步磁盘检查 BullMQ 队列 **`sandboxDiskCheck`**（与 Docker 软限制异步同步共用队列与 Worker），在 **仅 Kubernetes 运行时** 且开启 `subservice.agentSandbox.opensandbox.enableDynamicPvcResize`（默认 `false`）的前提下，通过 **「全链路写前零同步探盘 + 写操作与 keepalive 触发 10s 延迟去重 MQ 异步预扩容 + 写入 `ENOSPC` 同步兜底」** 实现低延迟按需扩容：

1. **按需起卷与 `1Gi` 阶梯扩容**：
   - 新建 PVC 固定以 `1Gi`（`SANDBOX_PVC_RESIZE_INITIAL_GI = 1`）起步，扩容目标按 `1Gi` 阶梯公式 `Math.min(maxGi, Math.max(currentGi + 1, Math.ceil((totalBytes + deficit) / 1Gi)))` 向上对齐整 GiB 并封顶来源存储上限（`storageSizeGi` / `devStorageSizeGi` 经 `getAgentSandboxStorageSizeGi(sourceType)` 统一向上取整为正整数 GiB，最低 `1Gi`；`deficit` 计入 `200 MiB` 安全余量与 `1.08×` ext4 开销），撞 `ENOSPC` 且已知单次写入体积时亦可按需求一步扩到位；
   - `volume-manager` 保持薄驱动层，仅执行精确 `claimName + storageSize` 的幂等查询/创建/扩容/删除，**始终零 `pods` 权限**。
2. **全链路写前零同步探盘 + 写操作与 keepalive 触发 10s 延迟去重 MQ 异步预扩容**：
   - 全业务写入口写前 **0 同步 `statvfs` RTT**，也不引入高频 Mongo 全表扫盘任务；
   - 在 6 处业务写与保活入口（`toolCall/type.ts` `requiresWritableDisk` 工具 `finally`、`shell.tool.ts` `exec` 完成后、`file.ts` `writeUrlFilesToSandbox` `finally`、`upload.ts` `writeFiles` `finally`、`extractZip.ts` `execute` `finally` 以及 `interface/session.ts` `keepaliveSandboxSession` 刷新活跃后——兜底 IDE WS `/fs` 与 `/terminal` 直写）通过 [`diskCheck.ts`](../../../../../packages/service/core/ai/sandbox/application/diskCheck.ts) `enqueueSandboxDiskCheck` 发起一行 fire-and-forget + fail-open 投递（开关关闭、空字段或 K8s 满容/404 冷却态直接零开销跳过），向 BullMQ `sandboxDiskCheck` 投递 **`delay: 10_000` + simple-mode `deduplication: { id: claimName }`** 任务：10s 内同卷高频写入原子合并为 1 次延迟任务，到期一次性查最终盘量，`moveToFinished` 原子释放去重键；
   - 后台 Worker 回源 Mongo 确认实例仍为 `running`、无在途 `operation` 且 `claimName` 匹配（**绝不隐式唤醒 `stopped`/`archived`**），以 `verifyHealth: false`（`15s` 连接超时）直连容器并分发至 `probeAndExpandSandboxPvc` 执行 `GET /filesystem-usage`（`3s` 探针超时），达到水位（非特权使用率 `>= 80%` 且剩余 `< 200 MiB`）时触发 `1Gi` 阶梯扩容并等待最长 **`65s`**（`BACKGROUND_WAIT_TIMEOUT_MS`，覆盖 kubelet 默认 60s 同步周期）；容器已确认失效直接跳过，其余可重试连接/探针/PATCH 瞬时失败抛出交回 BullMQ 执行 `fastRetryJobOptions`（3 次指数退避）。
3. **同步 `ENOSPC` 兜底（`35s` 阻塞预算，严格区分 AI 工具与用户/系统安全重放入口）**：
   - 统一由 `expandSandboxPvcOnDiskFull`（`strategy: 'threshold' | 'auto' | 'max'`：`auto` 跳过水位门禁以兼容直接写工作卷且失败前已清理半成品的场景，`threshold` 先探盘确认工作卷容量压力用于 `sandbox_shell` 避免 `/tmp` 满误扩）与 `runWithSandboxPvcDiskFullRetry` 处理；
   - **所有 AI 工具入口（`sandbox_write_file`、`sandbox_edit_file`、`sandbox_shell`）绝不自动重放**：撞 `ENOSPC` 仅同步在线扩容（`write_file`/`edit_file` 走 `strategy: 'auto'`，`shell` 走 `strategy: 'threshold'` 先确认工作卷压力再 PATCH），扩容成功后统一返回 `formatAgentDiskExpandedNotice()` 交由模型自行检查工作区并决定是否重试；未达压力、满容或超时/失败则返回标准磁盘满提示；
   - **用户手动 / 系统自动安全重放入口（透明重试 1 次）**：仅覆盖冷归档恢复（`archive.ts`，`strategy: 'max'`）、Skill 包解压（`skill/prepare.ts` & `skill/core.ts`，`strategy: 'max'`）、多附件 URL 注入（`file.ts`，仅按未成功条目剩余字节等待并重试 1 次）与用户手动解压 ZIP（`extractZip.ts`，脚本失败先 `rm -rf "$target_dir"` 再扩容重试 1 次）；
   - **不可重放流式上传（`upload.ts`）与轻量建目录（`prepareWorkDirectory` / `getTicket`）**：流式上传不重放，撞 `ENOSPC` 直接映射 `510007` 并在 `finally` 触发 10s 延迟去重 MQ 后台预扩；`prepareWorkDirectory` 与 `getTicket` 保持简洁零改动。
4. **条件驱动 Pod Nudge 与管理后台一键实测**：
   - 单次幂等 `PATCH /v1/volumes/:claimName/resize` 后，以固定 **`300ms`** 轮询 `statvfs` 与只读 `GET /v1/volumes/:claimName`：观测到 PVC `FileSystemResizePending=True`（严格晚于 `external-resizer` 写入 `PV.spec.capacity`）后，经 OpenSandbox 1.3.0 `PATCH /v1/sandboxes/{id}/metadata` 异步更新 Pod 标签 → kubelet `podsDifferSemantically` → `HandlePodUpdates` → `SyncPod` → `WaitForAttachAndMount` → `ReprocessPod` → `checkVolumeFSResize` → CSI `NodeExpandVolume`（`resize2fs`），绕开 kubelet 60s `--sync-frequency` 周期实现秒级在线生效且零容器重启；
   - 管理后台一键实测按钮（已保存配置模式）仅在 `runtime === 'kubernetes'` 展示，直接复用 `waitForFilesystemExpansion` 执行真实 `1Gi -> 2Gi` 端到端实测（总预算 **`45s`**、nudge 后 **`12s`**、Pod 就绪 **`60s`**、前端请求超时 **`180s`**）并在 `finally` 中先删 Pod 再删 PVC。

---

## 2. 权威数据源、核心不变量与运维前提

- **存储上限与运行时开关**：系统实例配置 `subservice.agentSandbox`（`enableDynamicPvcResize` 为 `live` 热生效，`storageSizeGi` / `devStorageSizeGi` / `runtime` 为 `restart`）。`isAgentSandboxDynamicPvcResizeEnabled()` 仅在 `runtime === 'kubernetes' && enableDynamicPvcResize === true` 时返回 `true`。
- **容器实时容量真相源与 Docker 软限制解耦**：
  - OpenSandbox 1.3.0 `execd` 的 `GET /metrics` 仅返回 CPU/内存且单次采样阻塞 `1s`。`fastgpt-ide-agent` 独立路由 `GET /filesystem-usage`（`tokio::task::spawn_blocking` + 零 `unsafe` `rustix::fs::statvfs`，O(1) 无缓存，旧镜像 `404` 返回 `null` 静默降级）为容器内 `/home/sandbox` 实时容量的唯一权威来源；
  - `GET /disk-usage` 与 [`application/quota.ts`](../../../../../packages/service/core/ai/sandbox/application/quota.ts) 专职 Docker 卷软限制（后台 10s 延迟去重 MQ 写 Redis，TTL `60s`，前台纯读 Redis 零容器穿透），与 `pvcResize` 零代码耦合；两者仅在 [`application/diskCheck.ts`](../../../../../packages/service/core/ai/sandbox/application/diskCheck.ts) 统一共享事件触发投递与 BullMQ `sandboxDiskCheck` Worker。
- **进程内单一冷却缓存不变量（`claimSkipCache`）**：
  - `claimSkipCache`（`SimpleLRUCache<string, { kind: 'maxed'; maxGi: number } | { kind: 'unsupported' }>`，容量 `512`，TTL `10min`）：统一缓存两类无需重复探盘/入队的 `claimName`——① `maxed`（热路径以 `Math.ceil(totalBytes / 1Gi) >= maxGi` 本地零 K8s RPC 判满，仅 `>= 40GiB` ext4 元数据超过 `1GiB` 时回落单次幂等 PATCH 判满；当管理员上调 `storageSizeGi`/`devStorageSizeGi` 使 `currentMaxGi > entry.maxGi` 或扩容成功后自动清除）；② `unsupported`（旧镜像不支持 `/filesystem-usage` 返回 `404`）。
- **BullMQ 10s 延迟去重与 Worker 生命周期不变量**：
  - [`sandboxDiskCheck.ts`](../../../../../packages/dal/redis/bullmq/services/sandboxDiskCheck.ts) 使用 BullMQ 5.52 原生 `delay: SANDBOX_DISK_CHECK_DELAY_MS`（`10_000ms`）+ simple-mode `deduplication: { id: claimName }`（不占用固定 `jobId`），队列配置 `fastRetryJobOptions`（`attempts: 3`、`1s` 指数退避、`removeOnComplete: true`、`removeOnFail: { count: 10000 }`）：任务在 `delayed`/`waiting`/`active` 期间同 `claimName` 投递单 RTT 原子合并，10s 后到期一次性探测最终盘量；完成或耗尽重试进入 `failed` 时，BullMQ `moveToFinished` 原子释放去重键，保证同一 `claimName` 后续可持续再次入队；
  - Worker 默认并发 `4`、`lockDuration: 120s`（覆盖最长 `65s` 后台 `resize2fs` 等待，60s 自动续锁），由 [`initBullMQWorkers`](../../../../../projects/app/src/service/common/bullmq/index.ts) 启动，应用停机时由 DAL `RedisBullMQRuntime` 统一关闭；
  - `processSandboxDiskCheckJob` 必须回源 Mongo 核验 `status === 'running'`、`!operation`、`instanceId` 与 `claimName` 严格匹配，以 `connectToOpenSandbox({ verifyHealth: false })` 直连并在 `finally` 确定调用 `disconnectSandbox`，**绝不隐式唤醒 `stopped`/`archived` 实例或操作换代后的旧卷**。
- **PVC 扩容幂等、并发与链式扩容不变量**：
  - `volume-manager` `PATCH /v1/volumes/:claimName/resize` 先读当前 PVC，若 `currentRequestBytes >= targetBytes` 直接幂等返回 `resized: false`（禁止缩容）；PATCH 携带 `metadata.resourceVersion` 乐观锁与 409 重试，仅操作带 FastGPT 所有权标签的活跃 PVC；
  - `probeAndExpandSandboxPvc` 收到 `resized: false` 且 `capacityBytes >= targetGi` 时，先复探 `statvfs` 判断并发扩容是否已落地；若未落地且未达 `maxGi`（如 `>= 40GiB` ext4 损耗缺口），按 `Math.max(Math.floor(cap / 1Gi) + 1, Math.ceil((cap + deficit) / 1Gi))` 补发一次扩容；
  - `external-resizer` 在上一轮处于 `FileSystemResizePending=True` 期间不会发起新一轮 `ControllerExpandVolume`。`waitForFilesystemExpansion` 每 `300ms` 轮询 `statvfs` 与只读 `GET /v1/volumes/:claimName`：进入 `FileSystemResizePending=True` 时触发 Pod nudge（同阶段间隔 `3s` 最多 3 次），`fileSystemResizePending` 回到 `false` 时自动复位计数并在下一阶段再次进入 `true` 时即时补推。
- **`patchMetadata` 并发与多副本不变量**：
  - SDK `patchMetadata` 不接受 `AbortSignal`：`waitForFilesystemExpansion` 以脱离主循环的异步任务触发并内部吞错，绝不阻塞 `statvfs` 轮询或调用方取消；
  - OpenSandbox 1.3.0 K8s `PATCH /v1/sandboxes/{id}/metadata` 写回整份 `BatchSandbox.metadata.labels` 且无 `resourceVersion` CAS：进程内由 `inFlightNudges` 按 `sandboxId` 去重（同沙盒同刻最多 1 个在途 PATCH）；固定写入单键 `fastgpt.io/pvc-resize-nudge`，值为 `${targetGi}gi-${Date.now()}-${rand4}`（≤ 63 字符、跨副本唯一），不触碰创建期归属标签。
- **非目标与整 GiB PVC 边界**：明确**不兼容存量非整 GiB PVC**。
- **云厂商运维约束（AWS EBS 6 小时冷却）**：AWS EBS 底层 `ModifyVolume` 对同一卷强制实施 **6 小时修改冷却**（`VolumeModificationRateExceeded`）。`1Gi` 阶梯扩容若在 6 小时内对同一 EBS PVC 触发第二次动态扩容，会在 `external-resizer` 阶段被云 API 拒绝并最终回落原生 `ENOSPC`；AWS EBS 集群建议评估更大的初始卷或关闭动态扩容。

### 2.1 集群最小前置升级步骤（开启 `metadata_sync_pods = true`）

要使 OpenSandbox 1.3.0 的 Pod label 同步生效，集群只需完成以下 **2 步最小升级**（**不要求部署 `ingress-gateway`**）：

1. 升级 OpenSandbox Kubernetes **`BatchSandbox` CRD（`base` chart）** 与 **`opensandbox-controller`** 至 **`release-1.3.0`**（确保控制器在重建 Pod 时识别 `sandbox.opensandbox.io/pod-label-overrides` 注解）。
2. 升级 **`opensandbox-server`** 至 **`release-1.3.0`**，并在服务端 `config.toml` 开启：
   ```toml
   [kubernetes]
   metadata_sync_pods = true
   ```

> 若未开启 `metadata_sync_pods = true`，`PATCH /v1/sandboxes/{id}/metadata` 仍返回 `200 OK` 但不更新 Pod 标签：后台 Worker 凭借 **`65s`** 等待预算仍可自然覆盖 kubelet 原生 60s `--sync-frequency` 完成异步预扩容；前台同步 `ENOSPC` 兜底（**`35s`** 预算）超时后按满盘提示收敛，由 kubelet 后台完成最终文件系统扩容；管理后台实测会在 nudge 后 **`12s`** 快速失败并给出明确排障提示。

---

## 3. 全写入口容量策略矩阵（K8s 动态扩容开启时）

| 入口 | 写前探盘 | 后台预扩容（10s 延迟去重 MQ） | 撞 `ENOSPC` 兜底策略 |
| --- | --- | --- | --- |
| `sandbox_write_file` / `sandbox_edit_file`（[`toolCall/type.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/type.ts)） | ❌ 0 RTT | 写/改工具 `finally` 投递 | **AI 工具只扩不重放**：`expandSandboxPvcOnDiskFull`（`1Gi` 阶梯，35s），成功返回统一 `formatAgentDiskExpandedNotice()` 交由模型自行决定是否重试 |
| `sandbox_shell`（[`shell.tool.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/shell.tool.ts)） | ❌ 0 RTT | `exec` 完成后投递 | **AI 工具只扩不重放**：命中 `diskFull` 时 `expandSandboxPvcOnDiskFull`（`strategy: 'threshold'` 先确认工作卷压力再按 `1Gi` 阶梯扩容，35s），成功返回统一 `formatAgentDiskExpandedNotice()` |
| `extractZip`（[`extractZip.ts`](../../../../../projects/app/src/pages/api/core/ai/sandbox/extractZip.ts)） | ❌ 0 RTT | `execute` 尝试后 `finally` 投递 | 用户安全重放（脚本失败已 `rm -rf "$target_dir"`）：识别 `exitCode 50` / 独立行 OS 满盘诊断，`1Gi` 阶梯扩容重试 1 次 |
| `writeUrlFilesToSandbox`（[`file.ts`](../../../../../packages/service/core/ai/sandbox/application/file.ts)） | ❌ 0 RTT | 写入尝试后 `finally` 投递 | 系统安全重放：保留逐项结果，仅按未成功条目剩余 `incomingBytes` 扩容并重试失败项 1 次，满容抛 `510007` |
| `upload`（[`upload.ts`](../../../../../projects/app/src/pages/api/core/ai/sandbox/upload.ts)） | ❌ 0 RTT | `writeFiles` 尝试后 `finally` 投递 | 流式上传不重放，撞盘直接抛 `510007`，`finally` 触发 10s 延迟去重 MQ 后台预扩 |
| IDE WS `/fs` 与 `/terminal`（[`interface/session.ts`](../../../../../packages/service/core/ai/sandbox/interface/session.ts)） | ❌ 0 RTT | `keepaliveSandboxSession` 刷新活跃后投递 | IDE WS `/fs` 映射内核 `ENOSPC` 为 `-32005`；Proxy 周期性 `keepalive` 触发 10s 延迟去重 MQ 后台预扩 |
| 冷归档恢复（[`archive.ts`](../../../../../packages/service/core/ai/sandbox/application/archive.ts)） | 按 `sizeBytes * 4 * 1.08 + 200 MiB` 预估初卷 | — | 系统安全重放：`strategy: 'max'` 直拉 `maxGi` 重试 1 次 |
| Skill 包部署解压（[`skill/prepare.ts`](../../../../../packages/service/core/ai/sandbox/application/runtime/skill/prepare.ts) / [`skill/core.ts`](../../../../../packages/service/core/ai/sandbox/application/runtime/skill/core.ts)） | ❌ 0 RTT | — | 系统安全重放：`strategy: 'max'` 直拉 `maxGi` 重试 1 次（`skill/core.ts` 顺序循环 + `beforeRetry` 清临时目录） |

---

## 4. 模块实现概览

### 4.1 `fastgpt-ide-agent`
- [disk.rs](../../../../../projects/fastgpt-ide-agent/src/disk.rs) & [main.rs](../../../../../projects/fastgpt-ide-agent/src/main.rs)：复用 `Cargo.lock` 既有 `rustix`（零 `unsafe`）提供 `GET /filesystem-usage` 返回 `{ totalBytes, availableBytes, usedBytes }`；启动时先 `TcpListener::bind` 监听 `1318`/`1319` 再落盘 `.fastgpt-ide-agent-password`，消除 `execd_run_as_init = true` 冷启动窗口；`GET /disk-usage` 保持纯净 Docker 目录扫描语义。
- [archive.rs](../../../../../projects/fastgpt-ide-agent/src/archive.rs)：遍历 `Error::source()` 链透传内层 `io::Error`（如 `No space left on device (os error 28)`），确保冷归档/Skill 解压 `ENOSPC` 自动扩容重试可靠触发。

### 4.2 共享卷契约、`volume-manager` 与 `OpenSandboxClient`
- [volume.ts](../../../../../packages/global/core/ai/sandbox/volume.ts)：定义 `SandboxVolumeResizeRequestSchema`、`SandboxVolumeResizeResponseSchema`（`{ claimName, resized, capacityBytes? }`）与 `SandboxVolumeInspectResponseSchema`（`{ claimName, capacityBytes?, fileSystemResizePending? }`，Docker 仅返回 `claimName`）。
- [K8sVolumeDriver.ts](../../../../../projects/volume-manager/src/drivers/K8sVolumeDriver.ts) & [volumes.ts](../../../../../projects/volume-manager/src/routes/volumes.ts) & [volume/service.ts](../../../../../packages/service/core/ai/sandbox/infrastructure/volume/service.ts)：`IVolumeDriver` 统一提供 `inspect` 与 K8s 专用 `resize`（Docker 返回 `400`）；[volume-manager/README.md](../../../../../projects/volume-manager/README.md) 保持 PVC-only Namespace Role（`persistentvolumeclaims: get/list/create/patch/delete`）。
- [opensandbox.ts](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox.ts)：封装 `patchMetadata(patch)` 方法并暴露 `sandboxId` / `workspaceClaimName` / `sourceType`。

### 4.3 统一 BullMQ 队列 DAL 与 Worker 注册
- [names.ts](../../../../../packages/dal/redis/bullmq/names.ts) & [sandboxDiskCheck.ts](../../../../../packages/dal/redis/bullmq/services/sandboxDiskCheck.ts)：定义 `QueueNames.sandboxDiskCheck = 'sandboxDiskCheck'` 与 `SandboxDiskCheckMQService`（导出 `sandboxDiskCheckMQService`、`SANDBOX_DISK_CHECK_JOB_NAME = 'sandbox_disk_check'`、`SANDBOX_DISK_CHECK_DELAY_MS = 10_000`、`SANDBOX_DISK_CHECK_DEFAULT_CONCURRENCY = 4`、`SANDBOX_DISK_CHECK_LOCK_DURATION_MS = 120_000`）；采用 `fastRetryJobOptions` 与 `{ delay: SANDBOX_DISK_CHECK_DELAY_MS, deduplication: { id: claimName } }`。
- [bullmq/index.ts](../../../../../projects/app/src/service/common/bullmq/index.ts)：在 `initBullMQWorkers()` 中注册 `initSandboxDiskCheckWorker()`，停机随 DAL `RedisBullMQRuntime` 统一回收。

### 4.4 FastGPT 动态扩容核心、事件触发队列与写入口接入
- [pvcResize/service.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/service.ts)（纯 K8s 动态扩容模块）：
  - `computeTargetPvcSizeGi`：纯函数 `1Gi` 阶梯目标计算（支持 `force: true` 跳过水位门禁）；
  - `waitForFilesystemExpansion`：`300ms` 轮询 + 条件驱动 Pod nudge；
  - `probeAndExpandSandboxPvc` & `shouldSkipSandboxPvcClaim`：单一核心编排与单一 `claimSkipCache` 冷却缓存，供撞盘兜底与后台 Worker 共用；
  - `expandSandboxPvcOnDiskFull` & `runWithSandboxPvcDiskFullRetry`：统一同步 `ENOSPC` 兜底原语（`35s` 阻塞预算，区分 `threshold`、`auto` 与 `max` 策略及异常/返回结果形态）。
- [diskCheck.ts](../../../../../packages/service/core/ai/sandbox/application/diskCheck.ts)：极简提供 `enqueueSandboxDiskCheck`（fire-and-forget + fail-open，过滤开关关闭/空字段/K8s `claimSkipCache`）、`processSandboxDiskCheckJob` 与 `initSandboxDiskCheckWorker`；Worker 回源核验 `running` 且卷代次匹配后按运行时分发至 Docker Redis 限额同步（`syncDockerSandboxDiskQuota`）或 K8s `probeAndExpandSandboxPvc`（`65s` 后台等待），已确认失效容器跳过、瞬时错误交回 BullMQ 重试。
- [ideAgent.ts](../../../../../packages/service/core/ai/sandbox/application/ideAgent.ts)：`ideAgentHttpDispatcher` 配置 `keepAliveTimeout: 60_000` 减少非内网重连握手；`passwordCache` TTL 延长至 `15min`（遇 `401` 自动失效重读）；`getSandboxFilesystemUsage` 保持 `3s` 超时与 `maxAttempts: 1`。
- 写/保活触发与兜底入口：[toolCall/type.ts](../../../../../packages/service/core/ai/sandbox/application/toolCall/type.ts)、[shell.tool.ts](../../../../../packages/service/core/ai/sandbox/application/toolCall/shell.tool.ts)、[file.ts](../../../../../packages/service/core/ai/sandbox/application/file.ts)、[upload.ts](../../../../../projects/app/src/pages/api/core/ai/sandbox/upload.ts)、[extractZip.ts](../../../../../projects/app/src/pages/api/core/ai/sandbox/extractZip.ts)、[interface/session.ts](../../../../../packages/service/core/ai/sandbox/interface/session.ts)、[archive.ts](../../../../../packages/service/core/ai/sandbox/application/archive.ts)、[runtime/skill/prepare.ts](../../../../../packages/service/core/ai/sandbox/application/runtime/skill/prepare.ts)、[runtime/skill/core.ts](../../../../../packages/service/core/ai/sandbox/application/runtime/skill/core.ts)。

### 4.5 管理后台动态扩容实测 API 与 UI（已保存配置模式）
- **OpenAPI**：[testSandboxPvcResize.ts](../../../../../packages/global/openapi/admin/system/instanceConfig/testSandboxPvcResize.ts)（无请求体，响应 `{ supported, responseTimeMs, initialBytes?, resizedBytes?, error? }`）。
- **探测服务**：[pvcResize/probe.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/probe.ts) 持 Redis 租约 `agent-sandbox:pvc-resize-probe` 防并发，复用同一 `waitForFilesystemExpansion`（`45s` 总预算、`12s` nudge 后预算、Pod `readyTimeoutSeconds: 60`），校验最小卷（`> 1800MiB` 失败）并在超时时按四类权威阶段精准返回脱敏诊断：
  1. `sawCapacityReached && !sawFileSystemResizePending`：`NodeExpansionRequired=false`（如 NFS/CephFS）已更新 `PVC.status.capacity` 但容器 `statvfs` 未体现增长（不误报 `allowVolumeExpansion` / `external-resizer`）；
  2. `!sawFileSystemResizePending && !sawCapacityReached`：CSI 控制器阶段未在 `45s` 内完成，提示核查 `StorageClass allowVolumeExpansion: true`、`CSI external-resizer` 健康度及 CSI 是否仅支持离线扩容；
  3. `sawFileSystemResizePending && !nudgeSucceeded`：控制器扩容成功但 OpenSandbox `patchMetadata` 失败，输出脱敏错误并提示核查 OpenSandbox `>= 1.3.0` 与 API 权限；
  4. `sawFileSystemResizePending && nudgeSucceeded`：控制器扩容与 Pod nudge 均已成功但 `12s` 内文件系统未增长，明确提示核查 OpenSandbox **`[kubernetes] metadata_sync_pods = true`**（及 controller `>= 1.3.0`）与 CSI 在线节点扩容支持。
- **API 与 UI**：[testSandboxPvcResize.ts](../../../../../projects/app/src/pages/api/admin/system/config/testSandboxPvcResize.ts) 与 [SandboxPvcResizeTestBar.tsx](../../../../../projects/app/src/pageComponents/admin/subservice/agent-sandbox/SandboxPvcResizeTestBar.tsx)（前端请求超时 **`180s`**，基于 `dirtyFields` 与已保存状态控制禁用提示）。
