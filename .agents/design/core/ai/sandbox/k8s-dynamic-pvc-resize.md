# Agent Sandbox Kubernetes 动态 PVC 扩容设计方案

状态：已实施（基于 OpenSandbox `1.3.0`）

关联文档：

- [Agent Sandbox 设计方案](./index.md)

## 1. 背景与目标

Kubernetes 运行时下，Agent Sandbox 持久卷统一挂载于 `$HOME`（`/home/sandbox`）。此前新建 PVC 按 `storageSizeGi` 一次性分配满额容量（如 10Gi），在大量轻载会话并发场景下浪费集群存储配额。

本方案基于 **`@alibaba-group/opensandbox@^1.3.0`** 与 OpenSandbox 服务端 **`[kubernetes] metadata_sync_pods = true`**，在 **仅 Kubernetes 运行时** 且开启 `subservice.agentSandbox.opensandbox.enableDynamicPvcResize`（默认 `false`）的前提下，提供按需小盘建卷、条件驱动 Pod Nudge 秒级在线扩容与管理后台一键实测按钮：

1. **按需建卷与 `1Gi` 阶梯扩容**：新建 PVC 固定以 `1Gi` 起步，每次按 `1Gi` 向上对齐扩容并封顶对应来源存储上限（`storageSizeGi` / `devStorageSizeGi` 统一为正整数 GiB，4.18 迁移对遗留小数向上取整，最低 `1Gi`）；`volume-manager` 保持薄驱动层，仅执行精确 `claimName + storageSize` 的幂等查询/创建/扩容/删除，**始终零 `pods` 权限**。
2. **写前触发、O(1) `statvfs` 探测与条件驱动 Pod Nudge**：
   - 覆盖主站写入入口（`sandbox_write_file`、`sandbox_edit_file`、`sandbox_shell`、`upload`、`extractZip`、`writeUrlFilesToSandbox`）与冷归档/Skill 解压恢复；
   - 触发水位：非特权使用率 `≥ 80%` 且剩余 `< 200 MiB`（`upload` 与 `writeUrlFilesToSandbox` 带已知 `incomingBytes` 时若 `availableBytes - incomingBytes < 200 MiB` 一步扩到位并计入 ~8% ext4 开销）；
   - **Hybrid 条件驱动 Pod Nudge**：单次幂等 `PATCH /v1/volumes/:claimName/resize` 后，通过只读 `GET /v1/volumes/:claimName` 观测 PVC `FileSystemResizePending=True`（严格晚于 `external-resizer` 写入 `PV.spec.capacity`），再经 OpenSandbox 1.3.0 `PATCH /v1/sandboxes/{id}/metadata` 触发 Pod label 变更 → kubelet `podsDifferSemantically` → `HandlePodUpdates` → `SyncPod` → `WaitForAttachAndMount` → `ReprocessPod` → `checkVolumeFSResize` → CSI `NodeExpandVolume`（`resize2fs`），绕开 kubelet 60s `--sync-frequency` 周期实现秒级生效且零容器重启；
   - **缩短等待与分层冷却**：非阻塞写前等待 **`3s`**、阻塞大写入与 `ENOSPC` 重试等待 **`35s`**（覆盖云盘 CSI `ControllerExpandVolume` p99 与链式扩容）、固定 **`300ms`** 轮询；单次 `expandAndWait` 共享单一预算信号（无论 `PATCH` 还是轮询耗尽预算均按 `timed_out` 处理），分状态冷却 **`pending = 5s`**（非阻塞短等待超时，大写入可立即穿透重探并进入 `35s` 等待）与 **`blocked = 30s`**（满容、旧镜像 `404`、明确 RPC 失败或阻塞等待超时），全路径 **fail-open** 放行（真满由底层 `ENOSPC` 兜底）。
3. **管理后台一键实测按钮（已保存配置模式）**：
   - 仅 `runtime === 'kubernetes'` 展示，存在未保存改动或配置不完整时禁用并提示先保存；
   - 后端直接复用 `OpenSandboxClient` 与 `volume-manager` 执行真实 `1Gi` 建卷 → 轻量 Pod（`0.5 CPU / 512MiB`、`timeoutSeconds: 300`、`readyTimeoutSeconds: 60`）→ `GET /filesystem-usage` 校验最小卷（`> 1800MiB` 失败）→ `1Gi -> 2Gi` 条件驱动在线扩容验证（总预算 **`45s`**、nudge 后预算 **`12s`**，前端请求超时 **`180s`**）→ `finally` 先删 Pod 再删 PVC。

---

## 2. 权威数据源、核心不变量与运维前提

- **存储上限与开关**：系统实例配置 `subservice.agentSandbox`（`enableDynamicPvcResize` 为 `live` 热生效，`storageSizeGi` / `devStorageSizeGi` / `runtime` 为 `restart`，经 `getAgentSandboxStorageSizeGi(sourceType)` 统一归一为正整数 GiB）。
- **容器实时容量真相源**：OpenSandbox 1.3.0 `execd` 的 HTTP `GET /metrics` 仅返回 CPU/内存且单次采样阻塞 `1s`，其 `resources.DiskUsages()` 仅接入 OpenTelemetry 导出。因此 `fastgpt-ide-agent` 独立路由 `GET /filesystem-usage`（`tokio::task::spawn_blocking` + 安全 `rustix::fs::statvfs`，O(1) 无缓存，旧镜像 `404` 静默降级）仍为容器内 `/home/sandbox` 真实容量的唯一权威来源；`GET /disk-usage` 保持纯净 Docker 目录扫描语义，Docker 行为零回归。
- **PVC 扩容幂等与并发安全**：`volume-manager` `PATCH /v1/volumes/:claimName/resize` 先读当前 PVC，若 `currentRequestBytes >= targetBytes` 直接幂等返回 `resized: false`（禁止缩容且防并发重复扩）；PATCH 携带 `metadata.resourceVersion` 乐观锁与 409 重试，仅操作带 FastGPT 所有权标签的活跃 PVC。
- **链式两阶段扩容不变量**：`external-resizer` 在上一轮扩容处于 `FileSystemResizePending=True` 期间不会发起新一轮 `ControllerExpandVolume`，必须等 kubelet 完成上一轮 `NodeExpandVolume`。`waitForFilesystemExpansion` 每 `300ms` 检查 `statvfs` 与只读 `GET /v1/volumes/:claimName`：进入 `FileSystemResizePending=True` 时触发 Pod nudge（同阶段每 `3s` 最多重试至 3 次），`fileSystemResizePending` 回到 `false` 时自动复位计数并在下一阶段再次进入 `true` 时即时补推。
- **`patchMetadata` 并发与多副本不变量**：
  - OpenSandbox 1.3.0 JS SDK `patchMetadata` 不接受 `AbortSignal`：`waitForFilesystemExpansion` 全程以脱离主循环的异步任务触发并内部吞错，绝不阻塞 `statvfs` 轮询或调用方取消；
  - OpenSandbox 1.3.0 K8s `PATCH /v1/sandboxes/{id}/metadata` 写回整份 `BatchSandbox.metadata.labels` 且**无 `resourceVersion` CAS**：进程内由 `pvcResize` 的 `inFlightNudges` 按 `sandboxId` 在途合并去重（同一沙盒同一时刻最多 1 个在途 PATCH）；跨多副本 FastGPT 仅在**没有其他运行期调用方在创建后修改或删除同一沙盒的其他 metadata key** 时安全（当前仅 `fastgpt.io/pvc-resize-nudge` 单键覆盖，不触碰 `app` / `sessionId` 等创建期归属标签，且不做 `null` 删除以省去多余 K8s 写入）；
  - 标签键固定为非保留命名空间键 `fastgpt.io/pvc-resize-nudge`，标签值格式为 `${targetGi}gi-${Date.now()}-${rand4}`（≤ 63 字符、合法 K8s 标签值、跨副本唯一），保证每次 nudge 均触发 apiserver watch UPDATE 与 kubelet `podsDifferSemantically`。
- **非目标与整 GiB PVC 边界**：明确**不兼容存量非整 GiB PVC**；热路径以 `Math.ceil(totalBytes / 1Gi) >= maxGi` 本地零 K8s RPC 判满（含 `< 40GiB` ext4 损耗及 CSI `1Gi -> 2Gi` 向上取整），仅 `>= 40GiB` ext4 元数据超过 `1GiB` 时回落单次幂等 PATCH 判满并写入 `blocked` 冷却。
- **云厂商运维约束（AWS EBS 6 小时冷却）**：AWS EBS 底层 `ModifyVolume` 对同一卷强制实施 **6 小时修改冷却**（`VolumeModificationRateExceeded`）。管理后台一次性 `1Gi -> 2Gi` 实测能够通过，但生产会话若在 6 小时内对同一 PVC 触发第二次动态扩容，第二次扩容将在 `external-resizer` 阶段被云 API 拒绝并最终回落原生 `ENOSPC`；AWS EBS 集群建议评估更大的初始卷或直接关闭动态扩容。

### 2.1 集群最小前置升级步骤（开启 `metadata_sync_pods = true`）

要使 OpenSandbox 1.3.0 的 Pod label 同步生效，集群只需完成以下 **2 步最小升级**（**不要求部署 `ingress-gateway`**）：

1. 升级 OpenSandbox Kubernetes **`BatchSandbox` CRD（`base` chart）** 与 **`opensandbox-controller`** 至 **`release-1.3.0`**（确保控制器在重建 Pod 时识别 `sandbox.opensandbox.io/pod-label-overrides` 注解）。
2. 升级 **`opensandbox-server`** 至 **`release-1.3.0`**，并在服务端 `config.toml` 开启：
   ```toml
   [kubernetes]
   metadata_sync_pods = true
   ```

> 若未开启 `metadata_sync_pods = true`，`PATCH /v1/sandboxes/{id}/metadata` 仍返回 `200 OK` 但不更新 Pod 标签：管理后台实测会在 nudge 后 `12s` 快速失败并给出明确排障提示；生产热路径在非阻塞短等待超时记 `5s` `pending`（不阻断后续大上传等待扩容），阻塞等待超时则记 `30s` `blocked` 冷却 fail-open，由 kubelet 原生 60s `--sync-frequency` 在后台兜底完成文件系统扩容。

---

## 3. 模块实现概览

### 3.1 `fastgpt-ide-agent`
- [disk.rs](../../../../../projects/fastgpt-ide-agent/src/disk.rs) & [main.rs](../../../../../projects/fastgpt-ide-agent/src/main.rs)：复用 `Cargo.lock` 既有 `rustix`（零 `unsafe`）提供 `GET /filesystem-usage` 返回 `{ totalBytes, availableBytes, usedBytes }`；启动时先 `TcpListener::bind` 监听 `1318`/`1319` 再落盘 `.fastgpt-ide-agent-password`，消除 `execd_run_as_init = true` 冷启动窗口；`GET /disk-usage` 保持不变。
- [archive.rs](../../../../../projects/fastgpt-ide-agent/src/archive.rs)：遍历 `Error::source()` 链透传内层 `io::Error`（如 `No space left on device (os error 28)`），确保冷归档/Skill 解压 `ENOSPC` 自动扩容重试可靠触发。

### 3.2 共享卷契约、`volume-manager` 与 `OpenSandboxClient`
- [volume.ts](../../../../../packages/global/core/ai/sandbox/volume.ts)：定义 `SandboxVolumeResizeRequestSchema`、`SandboxVolumeResizeResponseSchema`（`{ claimName, resized, capacityBytes? }`）与 `SandboxVolumeInspectResponseSchema`（`{ claimName, capacityBytes?, fileSystemResizePending? }`，Docker 仅返回 `claimName`）。
- [K8sVolumeDriver.ts](../../../../../projects/volume-manager/src/drivers/K8sVolumeDriver.ts) & [volumes.ts](../../../../../projects/volume-manager/src/routes/volumes.ts) & [volume/service.ts](../../../../../packages/service/core/ai/sandbox/infrastructure/volume/service.ts)：`IVolumeDriver` 统一提供 `inspect`（`GET /v1/volumes/:claimName` / `inspectSessionVolume` 返回 K8s `capacityBytes` 与 `fileSystemResizePending`）及 K8s 专用 `resize`（Docker 返回 `400`）；[volume-manager/README.md](../../../../../projects/volume-manager/README.md) 保持 PVC-only Namespace Role（`persistentvolumeclaims: get/list/create/patch/delete`）。
- [opensandbox.ts](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox.ts)：升级 `@alibaba-group/opensandbox@^1.3.0`，封装 `patchMetadata(patch)` 方法（进程内在途合并由 `pvcResize` 的 `inFlightNudges` 统一承担）。

### 3.3 FastGPT 动态扩容核心与写前/恢复接入
- [pvcResize/service.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/service.ts)（单一收敛模块）：
  - `computeTargetPvcSizeGi`：基于 `statvfs` 计算幂等整 GiB 目标（热路径以 `Math.ceil(totalBytes / 1Gi) >= maxGi` 本地零 K8s RPC 判满，`runWithSandboxPvcMaxCapacityRetry` 同步遵循同一上限短路）；
  - `waitForFilesystemExpansion`：固定 `300ms` 轮询 `statvfs` 与只读 `inspectSessionVolume`，观测到 `fileSystemResizePending === true` 时异步触发定向 Pod nudge（每阶段间隔 `3s` 最多 3 次；`fileSystemResizePending` 回到 `false` 时自动复位以支持链式扩容），返回结构化 `FilesystemExpansionWaitResult` 供生产日志与管理后台探针共用；
  - `expandAndWait`：单次幂等 `PATCH`（并发已落地直接返回；`>=40GiB` ext4 缺口自动补齐）；
  - 二态分时冷却 `SimpleLRUCache<string, 'blocked' | 'pending'>`（512 容量）：`pending` **`5s`**（非阻塞短等待超时，大写入可穿透重探）、`blocked` **`30s`**（满容、旧镜像 `404`、RPC 失败或阻塞等待超时）；
  - `runWithSandboxPvcMaxCapacityRetry`：复用同一 `expandAndWait`（`35s` 阻塞预算）为冷归档恢复（`archive.ts` `sizeBytes * 4 * 1.08 + 200MiB` 初卷预估 + 重试）与 Skill 解压（`skill/prepare.ts`、`skill/core.ts` 顺序循环）提供一次满额扩容重试。
- [ideAgent.ts](../../../../../packages/service/core/ai/sandbox/application/ideAgent.ts) & [quota.ts](../../../../../packages/service/core/ai/sandbox/application/quota.ts) & [file.ts](../../../../../packages/service/core/ai/sandbox/application/file.ts) & [upload.ts](../../../../../projects/app/src/pages/api/core/ai/sandbox/upload.ts)：`getSandboxFilesystemUsage` 在旧镜像 `404` 返回 `null`；`quota.ts` 统一分流 Docker 软限制与 K8s 动态扩容；`upload.ts` 与 `file.ts`（动态扩容下下载完成后单次检查）透传 `incomingBytes`。

### 3.4 管理后台动态扩容实测 API 与 UI（已保存配置模式）
- **OpenAPI**：[testSandboxPvcResize.ts](../../../../../packages/global/openapi/admin/system/instanceConfig/testSandboxPvcResize.ts)（无请求体，响应 `{ supported, responseTimeMs, initialBytes?, resizedBytes?, error? }`）。
- **探测服务**：[pvcResize/probe.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/probe.ts) 复用同一 `waitForFilesystemExpansion`（`45s` 总预算、`12s` nudge 后预算、Pod `readyTimeoutSeconds: 60`），在超时时按四类权威阶段精准返回脱敏诊断：
  1. `sawCapacityReached && !sawFileSystemResizePending`：`NodeExpansionRequired=false`（如 NFS/CephFS）已更新 `PVC.status.capacity` 但容器 `statvfs` 未体现增长（不误报 `allowVolumeExpansion` / `external-resizer`）；
  2. `!sawFileSystemResizePending && !sawCapacityReached`：CSI 控制器阶段未在 `45s` 内完成，同时提示核查 `StorageClass allowVolumeExpansion: true`、`CSI external-resizer` 健康度及 CSI 是否仅支持离线扩容；
  3. `sawFileSystemResizePending && !nudgeSucceeded`：控制器扩容成功但 OpenSandbox `patchMetadata` 失败，输出脱敏后的错误并提示核查 OpenSandbox `>= 1.3.0` 与 API 权限；
  4. `sawFileSystemResizePending && nudgeSucceeded`：控制器扩容与 Pod nudge 均已成功但 `12s` 内文件系统未增长，明确提示核查 OpenSandbox **`[kubernetes] metadata_sync_pods = true`**（及 controller `>= 1.3.0`）与 CSI 在线节点扩容支持。
- **API 与 UI**：[testSandboxPvcResize.ts](../../../../../projects/app/src/pages/api/admin/system/config/testSandboxPvcResize.ts) 与 [SandboxPvcResizeTestBar.tsx](../../../../../projects/app/src/pageComponents/admin/subservice/agent-sandbox/SandboxPvcResizeTestBar.tsx)（前端请求超时 **`180s`**，基于 `dirtyFields` 与已保存状态控制禁用提示）。
