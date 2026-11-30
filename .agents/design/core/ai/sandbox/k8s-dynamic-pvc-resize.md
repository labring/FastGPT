# Agent Sandbox Kubernetes 动态 PVC 扩容设计方案

状态：已实施（单测、Cargo test/clippy、TypeScript 与 ESLint 均通过）

关联文档：

- [Agent Sandbox 设计方案](./index.md)

## 1. 背景与目标

Kubernetes 运行时下，Agent Sandbox 持久卷统一挂载于 `$HOME`（`/home/sandbox`）。此前新建 PVC 按 `storageSizeGi` 一次性分配满额容量（如 10Gi），在大量轻载会话并发场景下浪费集群存储配额。

本方案在 **仅 Kubernetes 运行时** 且开启 `subservice.agentSandbox.opensandbox.enableDynamicPvcResize`（默认 `false`）的前提下，提供按需小盘建卷、写前单次幂等在线扩容与管理后台一键实测按钮：

1. **按需建卷与 `1Gi` 阶梯扩容**：新建 PVC 固定以 `1Gi` 起步，每次按 `1Gi` 向上对齐扩容并封顶对应来源存储上限（`storageSizeGi` / `devStorageSizeGi` 统一为正整数 GiB，4.18 迁移对遗留小数向上取整，最低 `1Gi`）；`volume-manager` 保持薄驱动层，仅执行精确 `claimName + storageSize` 的幂等创建/扩容/删除。
2. **写前触发与 O(1) `statvfs` 探测**：
   - 覆盖主站写入入口（`sandbox_write_file`、`sandbox_edit_file`、`sandbox_shell`、`upload`、`extractZip`、`writeUrlFilesToSandbox`）与冷归档/Skill 解压恢复；
   - 触发水位：非特权使用率 `≥ 80%` 且剩余 `< 200 MiB`（`upload` 带已知 `incomingBytes` 时若 `availableBytes - incomingBytes < 200 MiB` 一步扩到位并计入 ~8% ext4 开销）；
   - 单次幂等 `PATCH /v1/volumes/:claimName/resize` + 短等待生效（非阻塞 `10s` / 阻塞大写入与 `ENOSPC` 重试 `90s` 覆盖 kubelet 60s 同步周期）；失败、已达上限、旧镜像 `404` 或超时均进入 30s 短冷却并 **fail-open** 放行（真满由底层 `ENOSPC` 兜底）。
3. **管理后台一键实测按钮（已保存配置模式）**：
   - 仅 `runtime === 'kubernetes'` 展示，存在未保存改动或配置不完整时禁用并提示先保存；
   - 后端直接复用 `OpenSandboxClient` 与 `volume-manager` 执行真实 `1Gi` 建卷 → 轻量 Pod（`0.5 CPU / 512MiB`、`timeoutSeconds: 300`）→ `GET /filesystem-usage` 校验最小卷（`> 1800MiB` 失败）→ `1Gi -> 2Gi` 在线扩容轮询验证 → `finally` 先删 Pod 再删 PVC。

---

## 2. 权威数据源与核心不变量

- **存储上限与开关**：系统实例配置 `subservice.agentSandbox`（`enableDynamicPvcResize` 为 `live` 热生效，`storageSizeGi` / `devStorageSizeGi` / `runtime` 为 `restart`，经 `getAgentSandboxStorageSizeGi(sourceType)` 统一归一为正整数 GiB）。
- **PVC 扩容幂等与并发安全**：`volume-manager` `PATCH /v1/volumes/:claimName/resize` 先读当前 PVC，若 `currentRequestBytes >= targetBytes` 直接幂等返回 `resized: false`（禁止缩容且防并发重复扩）；PATCH 携带 `metadata.resourceVersion` 乐观锁与 409 重试，仅操作带 FastGPT 所有权标签的活跃 PVC。
- **容器实时容量真相源**：`fastgpt-ide-agent` 独立路由 `GET /filesystem-usage`（`tokio::task::spawn_blocking` + 安全 `rustix::fs::statvfs`，O(1) 无缓存，旧镜像 `404` 静默降级）；`GET /disk-usage` 保持纯净 Docker 目录扫描语义，Docker 行为零回归。
- **非目标与整 GiB PVC 边界**：明确**不兼容存量非整 GiB PVC**（线上生产无小数规格 PVC，仅测试环境存在过）；热路径以 `Math.ceil(totalBytes / 1Gi) >= maxGi` 本地零 K8s RPC 判满（含 `< 40GiB` ext4 损耗及 CSI `1Gi -> 2Gi` 向上取整），仅 `>= 40GiB` ext4 元数据超过 `1GiB` 时回落单次幂等 PATCH 判满并写入 `blocked` 冷却。

---

## 3. 模块实现概览

### 3.1 `fastgpt-ide-agent`
- [disk.rs](../../../../../projects/fastgpt-ide-agent/src/disk.rs) & [main.rs](../../../../../projects/fastgpt-ide-agent/src/main.rs)：复用 `Cargo.lock` 既有 `rustix`（零 `unsafe`）新增 `GET /filesystem-usage` 返回 `{ totalBytes, availableBytes, usedBytes }`；`GET /disk-usage` 保持不变。
- [archive.rs](../../../../../projects/fastgpt-ide-agent/src/archive.rs)：遍历 `Error::source()` 链透传内层 `io::Error`（如 `No space left on device (os error 28)`），确保冷归档/Skill 解压 `ENOSPC` 自动扩容重试可靠触发。

### 3.2 共享卷契约与 `volume-manager`
- [volume.ts](../../../../../packages/global/core/ai/sandbox/volume.ts)：新增 `SandboxVolumeResizeRequestSchema` / `SandboxVolumeResizeResponseSchema`（`{ claimName, resized, capacityBytes? }`）。
- [K8sVolumeDriver.ts](../../../../../projects/volume-manager/src/drivers/K8sVolumeDriver.ts) & [volumes.ts](../../../../../projects/volume-manager/src/routes/volumes.ts)：新增 `PATCH /v1/volumes/:claimName/resize`（`parseK8sStorageBytes` 校验 + 单调递增幂等 + `resourceVersion` CAS 重试 + K8s 4xx 透传 `HTTPException`；`ensure` 由 K8s APIServer 原生校验 `storageSize`）；Docker 返回 `400`。更新 [volume-manager/README.md](../../../../../projects/volume-manager/README.md) RBAC（增加 `patch`），**不改动 `deploy/*.yml`**。

### 3.3 FastGPT 动态扩容核心与写前/恢复接入
- [pvcResize/service.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/service.ts)（单一收敛模块）：
  - `computeTargetPvcSizeGi` 直接基于 `statvfs` 计算幂等整 GiB 目标（明确不兼容存量非整 GiB PVC；热路径以 `Math.ceil(totalBytes / 1Gi) >= maxGi` 本地零 K8s RPC 判满，`runWithSandboxPvcMaxCapacityRetry` 同步遵循同一上限短路）；
  - `expandAndWait` 单次 `PATCH`（零前置 `inspect` RPC）：若幂等返回 `resized: false` 且 `capacityBytes >= targetBytes`，先复探 `statvfs` 确认并发扩容是否刚落地，再区分已达上限（写 `blocked` 冷却）与 `>=40GiB` ext4 元数据低估（按 `incomingBytes` 缺口补齐）；
  - `waitForFilesystemExpansion` 以 `500ms` 轮询直至 `grown >= 32MiB`（已知 `incomingBytes` 时同时满足 `availableBytes >= incomingBytes`）；
  - 二态 `SimpleLRUCache<string, 'blocked' | 'pending'>`（512 / 30s）：`blocked` 短路失败/满容/旧镜像 `404`/阻塞超时，`pending` 仅短路非阻塞写入、仍放行已知放不下的大写入进入 90s 阻塞等待；
  - `runWithSandboxPvcMaxCapacityRetry` 复用同一 `expandAndWait` 为冷归档恢复（`archive.ts` 5 行 `sizeBytes * 4 * 1.08` 建卷 + 重试）与 Skill 解压（`skill/prepare.ts`、`skill/core.ts` 顺序循环）提供一次满额扩容重试。
- [ideAgent.ts](../../../../../packages/service/core/ai/sandbox/application/ideAgent.ts) & [quota.ts](../../../../../packages/service/core/ai/sandbox/application/quota.ts) & [file.ts](../../../../../packages/service/core/ai/sandbox/application/file.ts) & [upload.ts](../../../../../projects/app/src/pages/api/core/ai/sandbox/upload.ts)：`getSandboxFilesystemUsage` 在旧镜像 `404` 返回 `null`；`quota.ts` 统一分流 Docker 软限制与 K8s 动态扩容；`upload.ts` 与 `file.ts`（动态扩容下下载完成后单次检查）透传 `incomingBytes`。

### 3.4 管理后台动态扩容实测 API 与 UI（已保存配置模式）
- **OpenAPI**：[testSandboxPvcResize.ts](../../../../../packages/global/openapi/admin/system/instanceConfig/testSandboxPvcResize.ts)（无请求体，响应 `{ supported, responseTimeMs, initialBytes?, resizedBytes?, error? }`）。
- **探测服务**：[pvcResize/probe.ts](../../../../../packages/service/core/ai/sandbox/application/pvcResize/probe.ts) 导出零参 `testSandboxPvcResize()`，校验已保存 K8s 配置，复用 `LeaseCache` + `createRuntimeOpenSandboxClient` + `volume-manager` 执行 `1Gi -> 2Gi` 实测并在 `finally` 带 15s 超时依次清理 Pod 与 PVC。
- **API 与 UI**：[testSandboxPvcResize.ts](../../../../../projects/app/src/pages/api/admin/system/config/testSandboxPvcResize.ts)（`authSystemAdmin` + `systemInstanceConfig.refresh()` + 调用 `testSandboxPvcResize()`）与 [SandboxPvcResizeTestBar.tsx](../../../../../projects/app/src/pageComponents/admin/subservice/agent-sandbox/SandboxPvcResizeTestBar.tsx)（基于表单 `dirtyFields` 与已保存状态控制禁用提示，发送空 POST 并直接展示实测容量或脱敏 `error`）。

### 3.5 RBAC 安全边界与后续演进
- `fastgpt-volume-manager` 与持有高权 `ClusterRole` 的 OpenSandbox 控制面共处 `opensandbox` 命名空间，因此本期严守 PVC-only Namespace Role（仅 `persistentvolumeclaims: get/list/create/patch/delete`，不授予 `pods patch`），通过 `10s / 90s / 100s` 等待窗口覆盖 kubelet 默认 60s 同步周期。
- 后续升级 `opensandbox-server >= 1.3.0` 并开启 `[kubernetes] metadata_sync_pods = true` 后，可在 PVC `resize` 后 best-effort 调 `PATCH /v1/sandboxes/{id}/metadata` 触发 kubelet 秒级 `resize2fs`，同时保持 `volume-manager` 零 `pods` 权限。
