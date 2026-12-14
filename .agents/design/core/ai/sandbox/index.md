# Agent Sandbox 当前设计

状态：当前实现

最后核对：2026-12-14

> 本文档定义 AI Agent / WorkflowBuilder / Skill 编辑所使用的持久化 **Agent Sandbox** 完整架构、不变量、状态机与安全/运维契约；工作流「代码运行」节点使用的无状态 Code Sandbox（`projects/code-sandbox`）不在本文档范围内。
> 集成测试环境与 6 个测试套件说明见 [Agent Sandbox 集成测试](./integration-testing.md)；Kubernetes 动态 PVC 在线扩容详见 [Agent Sandbox Kubernetes 动态 PVC 扩容设计方案](./k8s-dynamic-pvc-resize.md)；可观测性三信号、通用运维异常事件表（`ops_events`，`domain: 'sandbox'`、`datasource: 'log'` + 7 天 TTL）与首次建盒异步回滚设计见 [Agent Sandbox 可观测性与运维异常事件设计](./observability-and-ops-events.md)；SigNoz 与 K8s/OpenSandbox/Volume Manager 告警规则详见 [SigNoz Agent Sandbox 与基础设施告警手册](./signoz-sandbox-alerts.md)。

---

## 1. 整体架构与技术定调

Agent Sandbox 统一基于 **OpenSandbox（`@alibaba-group/opensandbox@^1.3.0`）+ 原生持久卷（`volume-manager`）+ S3 `.tar.zst` 流式归档** 运行，`provider` 固定为 `'opensandbox'`，不存在多 Provider 运行时分发或独立 `sandbox-adapter` 包；Sandbox 不负责 Agent 模型循环、Workflow 调度或 Skill 版本创建，只向调用方提供准备就绪的 `SandboxClient` 与工作区运行时。

### 1.1 为何采用原生 PVC + `.tar.zst` 流式归档

- **拒绝主工作区对象存储 FUSE（如 JuiceFS）**：高小文件密度的典型包管理/构建（`bun install`、`pip install`、`rm -rf node_modules .venv`）在 FUSE 上相较原生块存储存在数十至数百倍延迟，且额外引入 MountPod 与数据库运维面；K8s 下采用标准 RWO PVC（Docker 下使用原生 `local` 命名卷）直接挂载 `$HOME`，保证运行期零额外存储延迟、Pod 重建热唤醒与 CSI 内核级磁盘配额控制。
- **全流式、零容器 `/tmp` 落盘的冷热分层**：低频冷数据按归档策略整包流式压缩为 `.tar.zst` 存入 `S3PrivateBucket` 并回收 PVC；容器内 `fastgpt-ide-agent` 与主站之间全链路流式传输，彻底消除早期 `/tmp` 暂存导致的恢复期双倍磁盘峰值与 `storageMB / 2` 容量折半；并发归档受独立低并发 Worker 与非阻塞租约反压控制，避免归档风暴。

### 1.2 总体拓扑

```mermaid
flowchart LR
  Browser["浏览器（对话 / IDE / HTML 预览 / 终端）"] -->|"HTTP API（会话 / 文件 / Ticket / 提取）"| App["FastGPT 主站（多副本）"]
  Browser -->|"WS /fs, /terminal & GET /preview/:sessionId/*"| Proxy["agent-sandbox-proxy（Rust :1006，可拆 PREVIEW_PORT）"]
  Proxy -->|"verifyTicket（x-proxy-token + upstream_headers）& keepalive"| App
  App <-->|"实例状态 / Checkpoint / Archive 指针（v3）"| Mongo[("MongoDB")]
  App <-->|"30s 可重入 Lease / Preview Session / 孤儿卷标记 / BullMQ sandboxDiskCheck & Docker 红区"| Redis[("Redis")]
  App -->|"ensure / inspect / resize / remove / list（按完整 claimName 对账）"| VM["volume-manager（K8s PVC / Docker 卷）"]
  VM -->|"K8s RWO PVC（UID precondition / resourceVersion CAS）"| K8s["Kubernetes API"]
  VM -->|"Docker 原生 local 命名卷"| Docker["Docker Daemon"]
  App <-->|"IDE Agent HTTP :1319 流式 .tar.zst（/archive/pack & /archive/extract）"| S3[("S3PrivateBucket")]
  App -->|"OpenSandbox 1.3.0（Server Proxy / Direct + patchMetadata）"| OS["OpenSandbox Server 1.3.0"]
  Proxy -->|"Server Proxy / Direct + parsed upstream_headers"| OS
  OS --> Container["沙盒容器（execd --init + fastgpt-ide-agent :1318/:1319, HOME=/home/sandbox）"]
```

### 1.3 模块分层与依赖约束

服务端实现位于 [`packages/service/core/ai/sandbox/`](../../../../../packages/service/core/ai/sandbox)，保持严格单向依赖，**不使用 barrel re-export**：

```text
interface（面向 Workflow / API / Skill Edit / sourceCleanup，接收 sourceType/sourceId/userId/chatId）
    │
    ▼
application（runtime / lifecycle / lease / archive / ideAgent / preview / file / quota / pvcResize / diskCheck / ownership / sourceGuard / skillEdit / toolCall / cron）
    │
    ▼
infrastructure（instance repository / opensandbox SDK & runtimeProfile / volume service）
```

- **外部调用边界**：生产业务仅引用 `interface/*` 或显式公开模块，禁止直接跨层读写 `infrastructure/instance/schema.ts` 或直接发 Provider 请求；Mongo 读写集中于 `infrastructure/instance/repository.ts`。
- **运行客户端 vs 资源管理**：`SandboxClient` 仅服务运行态（可能触发新建或唤醒）；历史资源 `stop` / `archive` / `delete` / `keepalive` / `checkExist` 必须走 `resource` 或 `session` 服务，严禁隐式拉起 `archived` 实例。
- **4.18.0 过渡兼容层已于 `>= 4.19.0` 彻底移除**：原 `legacy/` 过渡兼容层、`hasPendingLegacySandboxInstance` 运行时 `v2` 未迁移拦截门禁与 `4180/` 沙盒迁移任务均已随 `>= 4.19.0` 清理下线，运行期仅读写 `agent_sandbox_instances_v3`（与日志库 `ops_events`）。

---

## 2. 配置边界与基础设施参数

### 2.1 主站运行态实例配置（`system_instance_configs`）

主站运行时统一读取 `getSystemInstanceConfig().subservice.agentSandbox`（Schema 位于 [`packages/global/common/system/config/schemas/subservice.ts`](../../../../../packages/global/common/system/config/schemas/subservice.ts)），不再于运行期读取 `AGENT_SANDBOX_*` 或已下线的 `AGENT_SANDBOX_PROVIDER` 环境变量（旧 ENV 仅在 4.18.0 系统配置迁移任务一次性导入，详见 [实例配置与环境变量边界](../../../common/admin-instance-config-env-boundary.md)）：

| 配置组 | 字段与默认值 | 职责说明 |
| --- | --- | --- |
| 开关与代理 | `enabled`、`proxy: { wsUrl, previewUrl, secret }` | 全局启停；WS / 预览网关地址与 HS256 代理共享密钥（≥ 32 字节） |
| `common` | `cpuCount=1`、`memoryMiB=2048`、`storageSizeGi=1`、`devStorageSizeGi=1`、`suspendMinutes=60`、`archiveInactiveDays=7`、`maxEditDebug=100`、`maxPerTeam=null`、`lifecycleConcurrency=10`、`npmRegistry`、`pypiIndexUrl`、`aptMirror`、`httpProxy`、`httpsProxy`、`noProxy` | 计算与分来源整数 GiB 存储配额（应用对话 / 开发调试）、无操作暂停阈值、冷归档阈值、全局/单团队并发配额、后台生命周期任务并发上限（1–100，热生效）、包管理器默认镜像源、K8s 容器出网代理 |
| `opensandbox` | `baseUrl`、`apiKey`、`runtime='docker'\|'kubernetes'`、`cpuOvercommitFactor=1`、`memoryOvercommitFactor=1`、`enableDynamicPvcResize=false`、`image`、`useServerProxy=true`、`enableUpstreamProxy=false`、`volumeManagerUrl`、`volumeManagerToken`、`volumeNamePrefix='fastgpt-session'` | 控制面地址与凭据、底层运行时、K8s 超售系数、K8s 动态 PVC 在线扩容开关、默认容器镜像（需含完整 tag）、Server Proxy 端点转发开关、Docker 上游代理开关、`volume-manager` 地址/Token 与 PVC 前缀 |

资源限制与超售规则：

- **存储配额换算（[`config.ts`](../../../../../packages/service/core/ai/sandbox/config.ts)）**：`getAgentSandboxDiskBytes()` 为 `Math.round(storageSizeGi * 1024 * MB_BYTES)`。因归档全程在容器内流式输出（`/tmp` 零落盘），不再做 `storageMB / 2` 折半或额外容量预留扣减。
- **Kubernetes 资源规格（[`runtimeProfile.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile.ts)）**：Pod `resourceLimits` 下发完整 CPU 与内存；**仅当 `cpuOvercommitFactor > 1` 或 `memoryOvercommitFactor > 1` 时计算并下发 `resourceRequests`**。FastGPT **不下发** K8s `ephemeral-storage` limits/requests，由集群或命名空间策略（如 `LimitRange`）控制。

### 2.2 独立协同微服务环境变量

以下环境变量仅由独立容器/微服务自身读取，不纳入主站 `system_instance_configs`：

- **`pro/agent-sandbox-proxy`**：`PORT`（默认 `1006`）、`PREVIEW_PORT`（默认复用 `PORT` 单端口模式；显式设为不同端口如 `1007` 时拆分为 WS `/fs`·`/terminal` 与 HTTP `/preview` 双端口监听）、`FASTGPT_APP_URL`、`FASTGPT_APP_REQUEST_TIMEOUT_SECS`、`AGENT_SANDBOX_PROXY_SECRET`、`AGENT_SANDBOX_PROXY_ADDRESS_CACHE_TTL_SECS`、`AGENT_SANDBOX_PROXY_REWRITE_HOST`、`RUST_LOG`。
- **`pro/volume-manager`**：`PORT`、`VM_AUTH_TOKEN`、`VM_RUNTIME`（`docker | kubernetes`）、`VM_DOCKER_SOCKET`、`VM_DOCKER_API_VERSION`、`VM_K8S_NAMESPACE`、`VM_K8S_PVC_STORAGE_CLASS`、`LOG_ENABLE_CONSOLE`、`LOG_CONSOLE_LEVEL`、`LOG_ENABLE_OTEL`、`LOG_OTEL_*`。
- **`pro/fastgpt-ide-agent` 与沙盒镜像入口（`/usr/local/bin/entrypoint.sh`）**：`FASTGPT_WORKDIR`（默认 `/home/sandbox/workspace`）、`FASTGPT_RUNTIME_DIR`（默认 `/var/lib/fastgpt-runtime`）、`HOME`（默认 `/home/sandbox`）、`SHELL`、`FASTGPT_DISK_SOFT_LIMIT_BYTES`、`FASTGPT_IDE_MAX_FILE_BYTES`、`FASTGPT_IDE_WS_MAX_MESSAGE_BYTES`、`FASTGPT_IDE_WS_MAX_FRAME_BYTES`；`entrypoint.sh` 校验目录可写后直接 `exec fastgpt-ide-agent` 作为前景进程（`stdout/stderr` 交由容器运行时收集），`/terminal` 拉起子 shell 时由 `src/terminal/bridge.rs` 清理这 6 个启动控制变量；镜像同时固化 `PIP_BREAK_SYSTEM_PACKAGES=1` 与 `PIP_NO_CACHE_DIR=1`，避免在持久 `$HOME` 产生冗余 pip 缓存。

---

## 3. 实例身份、Workspace 模型与容器三层存储

### 3.1 逻辑归属与稳定 `sandboxId`

业务归属统一使用 `sourceType + sourceId + userId`。API 路由接收外部 raw target（`appId` / `skillId` / 等）并经 `parseApiInput` 转换为标准 `sourceType/sourceId`；支持 `SandboxSourceTypeSchema` 定义的三种类型（`chatAgentHelper` 调用 `getSandboxUserId` 显式抛错）：

| 场景 | `sourceType` | 逻辑 `userId` 解析 | `sandboxId`（`generateSandboxId`） | 会话 `chatId` 约束 |
| --- | --- | --- | --- | --- |
| App 对话 | `'app'` | 有效用户 `userId` | `app-<sha256_16(appId-userId)>` | 仅用于 `sessions/<segment>` 子目录 |
| WorkflowBuilder | `'workflowBuilder'` | 有效用户 `userId` | `workflowbuilder-<sha256_16(appId-userId)>` | 仅用于 `sessions/<segment>` 子目录，与普通 App 隔离 |
| Skill 编辑调试 | `'skillEdit'` | 固定 `'skillEdit'` | `skilledit-<sha256_16(skillId-skillEdit)>` | 前端/鉴权边界强制限定 `'edit-debug'` |

`sandboxId` 的哈希取 16 位小写十六进制；App 与 WorkflowBuilder 均不把 `chatId` 写入实例 ID（同一用户在同一 App 或 Builder 下的多个对话共享同一个物理沙盒与环境，不同用户完全隔离）。

### 3.2 Workspace 路径拆分与文件规则

统一由 `getSandboxRuntimePaths`（[`utils/index.ts`](../../../../../packages/service/core/ai/sandbox/utils/index.ts)）与 `SandboxClient.getRuntimePaths()` 向文件 API、IDE 和工具层暴露，调用方禁止自行硬编码拼接：

```text
workspaceRoot        = /home/sandbox/workspace              # 保留 /workspace -> /home/sandbox/workspace 软链
runtimeSkillsRoot    = /home/sandbox/workspace/projects     # 已发布 Skill 版本共享缓存根目录（<versionId>）
sessionWorkDirectory = /home/sandbox/workspace/sessions/<segment>
```

- **会话目录编码**：App / WorkflowBuilder 对 `chatId` 调用 `getSandboxSessionPathSegment`——常规 `encodeURIComponent(chatId)`（非 `.` / `..` 且 ≤ 200 字节）原样使用，超长或特殊输入降级为 `chat-<sha256_40>`。
- **App / WorkflowBuilder 边界**：Sandbox 工具（相对路径锚定）、对话输入文件（写入 `<sessionWorkDirectory>/user_files/`）与浏览器 `SandboxEditor` 默认锁定在 `sessionWorkDirectory`（编辑器当前不提供切回 `workspaceRoot` 的 UI）。注意：`sessions/<segment>` 是**默认工作目录隔离，不是同一用户沙盒内的硬安全边界**。
- **Skill Edit 边界**：`sessionWorkDirectory === workspaceRoot`，直接编辑 `/home/sandbox/workspace/`（默认模板布局为 `skills/<skillName>/SKILL.md`，校验时允许 `SKILL.md` 位于工作区内任意层级）。
- **路径解析约束（`resolveSandboxRuntimePath`）**：拦截 `..` 路径穿越；相对路径以 `sessionWorkDirectory` 为基准；`allowOutsideWorkspace` 默认 `false`，显式允许绝对路径时默认严格限制在 `workspaceRoot` 内；仅受控只读入口（如 `ls` / `readFile` 读取容器内内置 Skill）显式传入 `allowOutsideWorkspace: true`；写入文件前统一经 `prepareSandboxFileParentDirectories` 批量创建父目录。
- **用户输入文件去重（`runtime/files.ts`）**：同一会话沙盒内多节点/子应用并发注入 `user_files/` 时，按会话级分配表以文件 URL 去重：相同 URL 复用原分配文件名，不同 URL 同名文件自动递增后缀并同步回写 `file.name` 与 `file.sandboxPath`。

### 3.3 三层存储与双域 `state.json` 解耦

| 层级与路径 | 存储介质 | 重建/归档行为 | 承载内容 |
| --- | --- | --- | --- |
| **系统目录**<br>`/usr/local/bin/entrypoint.sh` | 镜像只读系统层（`root:root 0755`） | 随容器启动运行，不被 `$HOME` 挂载覆盖 | 校验目录权限并直接 `exec fastgpt-ide-agent`（子 shell 环境变量由 `bridge.rs` 清理） |
| **容器临时层**<br>`/var/lib/fastgpt-runtime/` | 容器临时层（不落 PVC、不进冷归档） | 每次容器重建/冷恢复自动清空刷新 | `.fastgpt-ide-agent-password`（`0600` 口令）、容器级 `state.json`（`aptMirror`、`sandboxEntrypoint:<scope>`、`skillEntrypoints`、`builtinSkill:*`）、APT 源备份及内置只读 Skill `/var/lib/fastgpt-runtime/skills/<name>` |
| **`$HOME` 持久层**<br>`/home/sandbox/` | 原生 PVC / Docker 命名卷 + `.tar.zst` 冷归档 | `running` / `stopped` 常驻持久卷；`archived` 整包（**不剔除缓存目录**）存 S3 | 用户环境、dotfiles、安装依赖与缓存、卷级 `state.json`（`/home/sandbox/.fastgpt/runtime/state.json`，记录 `npmMirror`/`pypiMirror` 状态与备份）、工作区 `/home/sandbox/workspace/` |

两个作用域的 `state.json` 均使用统一的 `values: Record<string, string | string[]>` 结构（共享读写、校验、去重与空值清理），同一生命周期/prepare 链路通过 `AsyncLocalStorage` 缓存并合批落盘（`application/runtime/state.ts`）。容器重建后，APT 源、入口脚本与内置 Skill 依赖容器层 `state.json` 缺失状态自动重跑校准，而 `npm`/`pypi` 源配置跟随 `$HOME` 延续保留。

---

## 4. 数据模型、稳态不变量与配额体系

### 4.1 MongoDB Schema 与索引（`agent_sandbox_instances_v3`）

模型位于 [`infrastructure/instance/schema.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/instance/schema.ts)，唯一业务/物理约束通过 `defineIndex` 声明。4.18.0 运行态唯一读写 `agent_sandbox_instances_v3`；4.18.0 升级前遗留集合 `agent_sandbox_instances_v2` 全程保持**只读**，仅作为运行期未迁移门禁、孤儿对账保护以及第 7/8 步升级与清理任务的只读数据源（不在迁移任务中删除旧表及记录）：

- **核心字段**：`provider: 'opensandbox'`、`instanceId?`（OpenSandbox 容器/Pod ID，支持跳过列表扫描直连）、`sandboxId`、`sourceType`、`sourceId`、`userId`、`teamId?`、`status`、`lastActiveAt`、`createdAt`、`limit?: { cpuCount?, memoryMiB? }`、`image?: string`（完整容器镜像字符串；读侧兼容 4.18.0 早期 `{ repository, tag }` 对象）、`versionId?`、`storage?: { volumes?, mountPath?, archive? }`、`operation?: { id, type, phase, previousStatus?, startedAt, heartbeatAt, failedAt?, retryAfter?, error? }`。
- **状态机与稳态物理不变量**：`SandboxInstanceZodSchema.superRefine` 与 `SandboxInstanceSchema.pre('validate')` 强制校验 `status <-> operation.type` 绑定关系，稳态下的物理资源收敛由生命周期状态机（`application/lifecycle/*`、`archive.ts`、`resource.ts`）保证：

| 稳态 | `operation` | `instanceId`（远端容器） | `storage.volumes`（PVC/卷） | `storage.archive`（S3 `.tar.zst`） | 计入 Quota |
| --- | --- | --- | --- | --- | --- |
| `running` | ❌ 禁止存在 | ✅ 有值（在 `provisioning`/`restoring`/自愈阶段原子写入） | ✅ 非空（含完整 `claimName`） | 可保留上一代历史归档指针（CoW 热备） | ✅ 是 |
| `stopped` | ❌ 禁止存在 | ❌ 清空（`$unset`） | ✅ 非空（温态 PVC） | 可保留上一代历史归档指针 | ❌ 否 |
| `archived` | ❌ 禁止存在 | ❌ 清空（`$unset`） | ❌ 清空（0 持久卷） | ✅ 非空（`objectKey`、`generation`、`format: 'tar.zst'`、`sizeBytes`、`archivedAt`） | ❌ 否 |

- **索引清单**（`v3` 唯一通过 `defineIndex` 声明的 6 条索引；`v2` 仅保留原始句柄，不注册 Model 或索引同步，保证降级回 4.17.x 时旧集合索引不变）：
  - `{ provider: 1, sandboxId: 1 }`（unique）、`{ sourceType: 1, sourceId: 1, userId: 1 }`（unique）、`{ teamId: 1, status: 1 }`、`{ status: 1, lastActiveAt: 1 }`、`{ status: 1, 'operation.heartbeatAt': 1 }`、`{ 'storage.volumes.claimName': 1 }`（加速孤儿卷反向对账）。
- **通用异常事件日志集合（`ops_events`，`domain: 'sandbox'`）**：独立部署于 `datasource: 'log'`，采用固定信封 + `z.discriminatedUnion('domain', ...)` 域明细 `detail`、7 天 `expireAt` TTL 与 4 条 `fg_ops_evt_*` 精简索引（经 `OpsEventRepoToken` 读写），仅非阻塞记录生命周期/运行态硬失败、准入拦截样本（60s 进程内极简去重）、运行态自愈、扩容失败与孤儿 GC 命中，支撑 `/admin/ops/agent-sandbox` 异常事件视图与已回收实例抽屉溯源，不污染 `v3` 主状态机表（详见 [可观测性与运维异常事件设计](./observability-and-ops-events.md)）。

### 4.2 Quota 与团队归属不变量

- **共用活跃池与状态口径（`application/quota.ts`）**：`app`、`workflowBuilder`、`skillEdit` 共用系统总上限（`common.maxEditDebug`，默认 `100`）与团队配额（`common.maxPerTeam`，默认不限）。**只统计 `sandboxActiveStatusList`：`['provisioning', 'running', 'stopping', 'restoring']`**；`stopped`、`archiving`（短暂后台打包容器受 `common.lifecycleConcurrency` 反压控制，默认 `10`，防止满额阻塞 PVC 回收）、`archived`、`deleting` 不计入，释放路径（`stop` / `archive` / `delete` / `keepalive` / `checkExist`）不经过配额检查。
- **准入点与并发语义**：在新建、停止重启、`restoring` 前检查（运行态快路径与过渡态接管不重复占额），超限直接拒绝并返回 409（`511002` / `511003`），不排队；检查与写入之间允许极短并发窗口（高并发下可短暂略超，不为此加全局分布式队列）。
- **团队归属强制约束（`application/ownership.ts`）**：所有新实例和缺乏 `teamId` 的存量实例统一通过 source（App / Skill）解析并回填 `teamId`，若 source 缺失团队、归属冲突或回填失败立即拒绝运行，**不降级为仅检查系统配额**。

---

## 5. 生命周期状态机、可重入租约与崩溃恢复不变量

### 5.1 生命周期状态与 Phase 推进

每个过渡态与唯一 `operation.type` 严格绑定（`expectedOperationByStatus`），每次远端/卷/S3 副作用前通过 Mongo CAS 抢占 `operation.id`，副作用完成后推进持久化 `phase`，最后凭相同 `operation.id` 提交终态：

| 操作（`type`） | 起始态 | 过渡态 | 正向 `phase` 序列 | 终态 | 失败回滚与说明 |
| --- | --- | --- | --- | --- | --- |
| 新建 / 唤醒（`provision`） | 无记录 / `stopped` | `provisioning` | `claimed -> providerEnsured` | `running` | 异步回滚（10 分钟 Cron 或下次请求接管，不做同锁立即回滚）：**首次建盒**（`!previousStatus && !storage.archive.objectKey`）走 `rollbackClaimed -> rollbackProviderReleased -> rollbackVolumeReleased` 删容器 + 删新建空 PVC 并经 `runSandboxLifecycleDeletion` 物理删占位文档返回 `null`；**温盘唤醒**（`previousStatus === 'stopped'`）保留 PVC 退回 `stopped` |
| 暂停 / 换镜像停机（`stop`） | `running` | `stopping` | `claimed -> providerStopped` | `stopped` | 删除远端容器并清空 `instanceId`，保留完整 `storage.volumes` PVC |
| 冷归档（`archive`） | `stopped` | `archiving` | `claimed -> archiveUploaded -> providerDeleted -> volumeDeleted` | `archived` | 仅 `claimed` 失败/抢占可退回 `stopped`；过 `archiveUploaded` 必须推完删容器/删卷进入 `archived` |
| 冷恢复（`restore`） | `archived` | `restoring` | `claimed -> volumeAssigned -> archiveInstalled` | `running` | 未到 `archiveInstalled` 前任一失败走回滚序列回到 `archived`，必须删容器+删刚分配空 PVC |
| 彻底删除（`delete`） | 任意可抢占态 | `deleting` | `claimed -> providerDeleted -> volumeDeleted -> archiveDeleted` | 删除 Mongo 文档 | 幂等清理容器 -> 卷 -> S3 `sandbox/archive-v2/` 全世代归档，物理删除 `v3` 文档（不写墓碑、不修改 `v2`） |

> `agent_sandbox_instances_v3` 仅承载 4.18.0 新建或迁移写入的标准化记录；运行期删除直接物理删除 `v3` 文档与 `sandbox/archive-v2/` 归档，不写入 `legacyDevboxPendingCleanup` 墓碑，也不修改 `v2` 或遗留 `sandbox/archive/` 对象。

### 5.2 统一可重入 Redis Lease 与 Store-Load 屏障

- **单一可重入锁（[`application/lease.ts`](../../../../../packages/service/core/ai/sandbox/application/lease.ts)）**：
  - 锁键 `agent-sandbox:lease:${sandboxId}`，TTL **`30s`**、自动续租间隔 **`5s`**。
  - 基于 `AsyncLocalStorage` 按 `sandboxId` 自动重入复用，使外层工作区 `prepare` / `skillEdit` 部署打包与内层实例启动/停机共享同一个临界区，消除双锁嵌套与释放断层。
  - 前台请求默认有界等待 **`180s`**（同进程持锁释放通过本地通知 `0ms` 即时唤醒，跨进程 `40ms..400ms` 抖动退避并响应 `AbortSignal`），等待超时返回 409 `agentSandboxInitializing`（`511001`）；后台 Cron / 孤儿 GC 传 **`waitTimeoutMs: 0`** 立即让路。
  - **租约丢失纪律**：一旦 `lease.assertValid()` 失效或续租失败，禁止继续提交终态或发起 `stop`/`delete` 补偿，仅关闭本地连接（Mongo fencing 为保守防御，不能取消已发出的 HTTP 请求）。
- **Store-Load 源存活性屏障（`application/sourceGuard.ts` & `resource/sourceCleanup.ts`）**：首次新建落库 `provisioning` 占位后再次执行 `assertSandboxSourceActive`；若 App/Skill 在创建窗口并发软删除，立即回滚撤销占位。相对地，删除侧先确认主表已标记软删除再逐个加 `Sandbox Lease` 回收。

### 5.3 `running` 稳态快路径与跨代际保护

- **无锁快路径（`application/runtime/client.ts` + `service.ts`）**：命中 `running` 记录时（工具执行、`keepalive`、IDE 连接），直接构造客户端并在 Mongo 执行 **带 `expectedWorkspaceClaimName` 条件的 CAS `touch`** 仅刷新 `lastActiveAt`（`instanceId` 已在 `provisioning`/`restoring`/`archiving` 与自愈阶段原子写入，快路径不做惰性回填），随后调用 **`Sandbox.connect({ sandboxId: instanceId, skipHealthCheck: true })`** 直连；不抢占 Redis 锁、不扫控制面列表。
- **并发防篡改约束**：快路径严禁覆写 `storage`；一旦 `expectedWorkspaceClaimName` CAS 失配（说明期间发生过 `archive -> restore` 新代次卷切换）或远端返回 `404` / 非 Running / `502`，立即降级进入 `withSandboxLease` 重读实例并按最新 `storage` 重建/自愈。

### 5.4 三大崩溃恢复不变量与原地静默换镜像

1. **`restoring` 防"空温盘伪装"不变量（[`lifecycle/service.ts`](../../../../../packages/service/core/ai/sandbox/application/lifecycle/service.ts)）**：
   - `restoring` 必须先分配新 `generation` 空 PVC（`volumeAssigned`），再起容挂新卷（写 `instanceId`）并流式完成 `.tar.zst` 解压（`archiveInstalled`）。
   - **回滚铁律**：仅当 `phase === 'archiveInstalled'` 且远端容器仍确认 `Running` 才允许补交为 `running`；在 `archiveInstalled` 之前任一步失败（例如数据面 `/archive/extract` 报错）**必须销毁临时容器 + 删除刚分配的新 `generation` PVC + `$unset storage.volumes` 与 `instanceId`，带着完整无损的原 S3 归档退回 `archived`**。绝不允许带着未解压的空 PVC 退回 `stopped`，否则将误判为空工作区并在下次归档时覆盖有效历史备份。
   - 若因 `provider` / 卷清理失败导致未完成清理，保持 `restoring` 过渡态与 rollback checkpoint（**绝不提前释放 Quota**），并在每次提交稳态前重查容器确已释放（`assertContainerReleased`）。
2. **`archiving` 中断与前台唤醒抢占**：
   - `phase === 'claimed'` 时原温态 PVC 完好无损：无论是后台崩溃恢复还是前台用户对话抢占，直接停删临时容器退回 `stopped`，立即复用原 PVC 秒级重挂唤醒；
   - 一旦越过 `archiveUploaded`（新 `.tar.zst` 已入 S3 且原子提交进 `storage.archive`），旧 PVC 删除已在途，必须幂等推完 `providerDeleted -> volumeDeleted` 至 `archived`，再由唤醒链路从新归档恢复。
3. **同 Provider 原地重挂 PVC 静默镜像升级（[`runtime/service.ts`](../../../../../packages/service/core/ai/sandbox/application/runtime/service.ts)）**：
   - 废除旧版“换镜像先归档 S3 再删 PVC 重建”的高开销流程与 Skill Edit 升级弹窗；
   - 当 `resource.image !== targetImage` 且存在 `claimName` 时，在 `Sandbox Lease` 内：`stopped` 直接使用新镜像 + 同 `claimName` PVC 拉起启动；`running` 先销毁旧容器（等待 `UnExist`）**保留原 PVC**，再原地以新镜像重挂同卷启动并刷新 `image`、`instanceId`（容器层 `state.json` 清空从而自动触发 `apt` 与 `entrypoint` 校准），`1~2s` 静默完成。

### 5.5 超时窗口、心跳、`operationId` 围栏与 OpenSandbox 1.3.0 客户端协议

- **HTTP 与流超时（[`constants.ts`](../../../../../packages/service/core/ai/sandbox/constants.ts)）**：常规 OpenSandbox 控制面请求 **`30s`**；`Sandbox.create` 单独使用 **`210s`**（覆盖 Docker 默认 `180s` 镜像拉取/创建及 K8s 默认 `60s` Pod 就绪等待，`readyTimeoutSeconds = 120`）并全程透传 `lease.signal`；`/archive/pack` 与 `/archive/extract` HTTP 流超时 **`600s`**；健康检查 **`10s`**。
- **心跳与接管计算**：长耗时操作每 **`15s`** 刷新 Mongo `operation.heartbeatAt`。本进程捕获的确定性业务/数据面失败（含 K8s Pod 就绪超时、`/archive/extract` 失败）直接写 `retryAfter = now`（0ms 立即接管回滚）；若发生进程崩溃或控制面未收到明确终态的传输未决异常：非创建阶段及创建后阶段等待 **`60s`**，仍可能存在在途 `POST /sandboxes` 请求的阶段（`provisioning:claimed`、`restoring:volumeAssigned`、冷启动 `archiving:claimed`）等待 **`240s`**（`210s + 30s` 余量）后安全接管。
- **`metadata.operationId` 围栏**：新建容器统一在 metadata 写入 `operation.id`；`ensureRunning`、崩溃恢复与孤儿容器 GC 据此识别迟到或过期代次容器并主动销毁（等轮询至 `UnExist (404)`）。
- **OpenSandbox 1.3.0 客户端最佳实践（[`opensandbox.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox.ts)）**：
  - 共享 `ConnectionConfig.withTransportIfMissing()` 全局 `undici` Keep-Alive 连接池（按 `baseUrl|apiKey|useServerProxy` 维度复用，消除每请求建池泄漏与慢握手）；
  - 状态机收敛为 6 态（`UnExist | Running | Starting | Stopped | Deleting | Error`）：1.3.0 `Terminated`（含 K8s `Completed`/`SANDBOX_EXPIRED` 与 Docker 0 退出）映射为 `Stopped` 以便 `resolveToRunning` 自愈重建；`waitUntilState` 在等待 `UnExist` 期间容忍 `Error`/`Stopped` 中间态；`isSandboxContainerNotFoundApiError` 基于 SDK 1.3.0 已解析的 `error.code` 使用明确白名单（`SANDBOX_NOT_FOUND` 等）排除 1.3.0 路由 404（`GENERAL::UNKNOWN_ERROR`）；
  - `patchMetadata` 封装 1.3.0 `PATCH /sandboxes/{id}/metadata`，配合服务端 `[kubernetes] metadata_sync_pods = true` 与 `pvcResize` 在途去重支撑动态 PVC 在线扩容的秒级 Pod label nudge；
  - `writeFiles` 按无冲突路径分波次有界并发上传；
  - `execute` 消费 SSE 并在收到 `execution_complete` / `error` 时立即 `abort` 底层流消除尾延迟，复用 SDK 1.3.0 `inferExecutionExitCode` 并将 `CommandTimeout` 与进程启动失败明细透传到 `stderr`（避免 `shell.tool.ts` 静默隐藏），配合 `BoundedOutputBuffer` 防 OOM；`create` 固定传 `timeoutSeconds: null`（无服务端自动到期杀停）；
  - `execute` 超时语义：`timeout` 仅指命令执行时长（由 execd 原生执行），前置可用性/磁盘探针/自愈各自受固定时限约束、不占用命令预算。因 SDK 1.3.0 `sseFetch` 固定 `timeoutSeconds: 0`，`execute` 用单一可重置看门狗按阶段兜底：首包前固定 5s（已驱逐 Pod IP 会卡 127s TCP SYN），同时后台保留 10s 监听以便迟到 `init` 补发 `interrupt`；首包后切换为 `timeout + 1s` 截止，到期补发 `interrupt` 并保留已收输出返回 `CommandTimeout`。已收到首包的命令失败以 `CommandExecutionError.started` 标记，被所有可恢复判定排除、绝不重放；
  - **原语级重放安全与连接自愈解耦（`errors.ts` / `opensandbox.ts` / `client.ts` / `prepare.ts` / `state.ts` / `entrypoint.ts`）**：`errors.ts` 将 SDK 1.3.0 `createTimedFetch` / `createRedirectSafeFetch` 超时与 5s 首包超时归入 `isTransientSandboxConnectError`，并与确认容器不可用（`isConfirmedSandboxUnavailableError`：404 / `SandboxStateError`）严格分离，同时提供共享脱敏日志构造器 `toSafeSandboxErrorLog`。两个非幂等原语自带重放保护：`OpenSandboxClient.execute` 默认 `idempotent: false`（仅 `find`/`grep`/Skill 扫描传 `idempotent: true`），首包前遇确认容器失效抛可重放错误，首包前遇未决瞬时超时/断连、任意无终态 EOF（含 0 事件空流）或首包后断流统一抛 `SandboxOutcomeUnknownError`（`reason` 剥离命令/脚本原文，`client.exec` 与 `entrypoint` 日志均复用 `code`/`stage`/`reason` 脱敏字段）；`OpenSandboxClient.replaceContent` 仅首批未提交且确认容器失效时允许重放，首批未决瞬时异常或后续批次（`committedBatches > 0`）任意可恢复异常（含 404）保留已生效与未知明细（`partialResults`）并抛 `SandboxOutcomeUnknownError`。`SandboxClient.retryOnRecoverableError` 采用单一两轮循环：遇 `SandboxOutcomeUnknownError` 首次且根因可恢复时尽力 `recover()` 修复漂移/驱逐 Pod 但绝不重放（次轮结果未知同样透传不丢语义），`exec`/`sandbox_edit_file`/`extractZip`/`entrypoint` 与 `pro` 调用方自动受保护。`prepareSandbox` 按步骤执行并在同容器自愈（实例 `id` 未变）时仅重试当前失败步骤，绝不重放前置步骤（如 `runSandboxEntrypoint`），同时 `state.ts` 按物理容器身份缓存写 `state.json` 遇可恢复异常后的待落盘快照与本容器已尝试过的非可恢复入口命令，在同容器重试时仅补写状态且绝不重放已成功或结果未知的 App/Skill entrypoint；仅在容器实际重建（实例 `id` 变化）时从 step 0 完整初始化新容器。`ideAgent.ts` 对不接受 `AbortSignal` 的 SDK `getEndpoint`/`readFiles` 做信号竞态，使 `3s` 探针与用户停止按时生效，并通过 `keepAliveTimeout: 60s` 连接池复用与 `15min` 逐容器口令缓存（遇 `401` 强制刷新）降低跨网通信开销；
  - `stop()` 调用 `kill` 删除远端容器但保留 FastGPT PVC/Mongo/S3；`close()` 仅释放本地 HTTP 传输不改远端生命周期；有 client 走 `Sandbox.kill()`、无 client 后台清理走 `SandboxManager.killSandbox()`，两条路均幂等确认 `404`/`UnExist`；
  - 适配 1.3.0 默认 `execd_run_as_init = true`（PID 1 `execd --init` 托管 `entrypoint.sh` → `fastgpt-ide-agent`）：`fastgpt-ide-agent` 启动先 `TcpListener::bind` `1318`/`1319` 再写 `.fastgpt-ide-agent-password` 消除冷启动竞态，`ideAgent.ts` 使用 `redirect: 'manual'` 显式拦截 3xx 防止泄露鉴权头。

---

## 6. `.tar.zst` 流式归档、安全边界与 `volume-manager` / GC

### 6.1 安全与隔离边界总览

1. **非 root 容器镜像（含 `root` 目标）与卷权限**：[`pro/agent-sandbox/Dockerfile`](../../../../../pro/agent-sandbox/Dockerfile) 默认 `nonroot` 目标以 `sandbox`（`uid=10001`）运行；同时提供 `root` 目标（将 `/etc/passwd` 中 `root` 家目录改写为 `/home/sandbox` 并创建 `/root -> /home/sandbox` 软链，用于需要写入 `/etc/apt` 配置 `aptMirror` 等场景）。Kubernetes Pod 与 PVC 绑定 `fsGroup: 10001` 与 `fsGroupChangePolicy: "OnRootMismatch"` 确保挂卷可写且大目录不反复 `chown`。Docker 模式下 `opensandbox-server` 与 `volume-manager` 均挂载 `/var/run/docker.sock`（Unix socket 忽略 `:ro` 标记，`volume-manager` 需调用 Docker Volume 创建/删除 API）。
2. **网络出站策略**：
   - Docker 运行时网络策略与代理聚合在 [`network.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/network.ts)：固定注入完整 `OPEN_SANDBOX_PROTECTED_NETWORK_DENY_RULES`（`defaultAction: 'allow'`），封堵 `localhost`、`127.0.0.0/8`、`::1/128`、RFC1918 私网、CGNAT `100.64.0.0/10`、链路本地及云元数据段 `169.254.0.0/16`、IPv6 环回/私网/组播（`224.0.0.0/4`、`fc00::/7`、`fe80::/10`）、`*.local` 以及 Docker/OrbStack 宿主机别名，调用方仅允许追加 `deny` 规则且禁止绕过或改成 `allow`；Docker 出网代理通过 OpenSandbox 服务端 `config.toml` 的 `[egress.upstream_proxy]` 实现，并在管理端开启 `opensandbox.enableUpstreamProxy` 时下发 `credentialProxy: { enabled: true }`（开启透明 MITM 时 TCP 80/443 会经 `nat OUTPUT` 转发至上游代理，因此企业上游代理自身也必须配置禁止回访私网与云元数据 CIDR 的 ACL）。两端切换需在维护窗口内按序操作以避免 OpenSandbox 返回 HTTP 400：启用时先确保 OpenSandbox 支持 `dns+nft` 并在 FastGPT 开启 `enableUpstreamProxy`，再配置 `[egress.upstream_proxy]` 并重启 OpenSandbox；停用或回滚旧版 FastGPT 前，必须先从 `config.toml` 移除 `[egress.upstream_proxy]` 并重启 OpenSandbox，再关闭 FastGPT 开关。
   - Kubernetes 运行时不启用 OpenSandbox Egress Sidecar（不传 `networkPolicy` 与 `credentialProxy`），仅在配置了 `common.httpProxy` / `common.httpsProxy` 时注入容器出网代理环境变量（自动合并去重 `localhost,127.0.0.1,::1`），由部署侧 `CiliumNetworkPolicy` / `NetworkPolicy` 统一拦截集群内网/节点/元数据 CIDR 并按 `IP:Port` 放行 CoreDNS、代理与公网出口（同时由企业上游代理侧拦截目标为私网及云元数据 CIDR 的请求）。
3. **逐实例随机口令与通道隔离**：已移除 `secureAccess` 端点令牌；`getEndpoint` 仅按 `useServerProxy` 附带控制面代理头 `OPEN-SANDBOX-API-KEY`。`fastgpt-ide-agent` 启动生成逐实例随机口令写至 `/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password`（`0600`），所有 WS（`1318`）与 HTTP（`1319`）请求校验 `x-fastgpt-agent-token`；`agent-sandbox-proxy` 从 `verifyTicket.upstream_headers` 取得该口令及控制面代理头，仅做 Header 语法校验并无条件保护 `Host`/WS 握手头/`x-fastgpt-preview-method` 后透传；`preview.rs` 仅放行携带 `x-fastgpt-preview-origin: ide-agent` 的响应（非 `ide-agent` 来源的 4xx/5xx 一律拒收转 502）。
4. **`fs/*` 与 `GET /preview/*` 边界分治**：`fastgpt-ide-agent` 无 `fs/exec`（压缩包原地解压由 `/api/core/ai/sandbox/extractZip` 在 `runWithRecovery` 内执行：Docker 校验软限并以 `prlimit --fsize` 包裹 OpenSandbox `execd` 执行 `unzip -oq ... </dev/null`，K8s 写前零探盘并在 `exitCode 50`/OS 满盘时同步扩容重试 1 次，双端统一映射磁盘写满与 `unzip 50`/`SIGXFSZ(153)`）；`fs/*` 与终端/Shell 同 uid，支持工作区内合法软链读写，拦截 `..`、绝对路径、`\`、NUL/控制字符和根目录 `lost+found`，并将 Docker 软限与 OS `StorageFull`/`QuotaExceeded` 统一映射为 JSON-RPC `-32005`；直接暴露浏览器的 `GET /preview/*` 使用 `cap-std` 将文件打开与软链解析严格锁在工作区目录内，返回 `x-fastgpt-preview-origin: ide-agent`。

### 6.2 归档信任边界与 HTTP / 条目规范

`fastgpt-ide-agent` 与终端/Shell 以相同镜像用户运行，且一卷仅挂一例，因此 **agent 不是安全边界，FastGPT 主站才是不可信归档字节的唯一安全校验边界**（主站消费任何字节流均在内存中完成，**从不写条目到本地磁盘**）：

| 层级 | 明确承担职责 | 明确不承担 |
| --- | --- | --- |
| `fastgpt-ide-agent`（[`archive.rs`](../../../../../pro/fastgpt-ide-agent/src/archive.rs)） | `tokio::io::duplex` + `tar` + `zstd(level=1)` 零 `/tmp` 流式收发。打包：单遍遍历、按主站下发规则跳过（`.gitignore` 语法）、固定忽略根 `lost+found`、原子写临时文件与 socket/FIFO/设备；文件在打包期间变化时按 header 长度截断或补零防中途失败；默认原样写入软链，传 `skipSymlinks: true` 时跳过软链。解包：完全交由 `tar::Archive::unpack`（跳 `..`、拒绝经软链父目录/硬链逃逸、目录权限延后、覆盖同名）并排空校验 zstd checksum，成功后失效 `disk.rs` 缓存。 | 条目数/体积上限、软/硬链接业务策略、缓存目录硬编码名单、自研清盘/回滚 |
| 主站流式编解码（[`tarZst.ts`](../../../../../packages/service/common/file/tarZst.ts)、[`zip.ts`](../../../../../packages/service/common/file/zip.ts)） | 不可信输入校验边界：header 数与总解压字节上限；`normalizeArchiveEntryPath` 统一拦截绝对路径、Windows 盘符、`..`、NUL；仅产出 `file`/`directory`/`symlink`。ZIP 经 HTTP Range（512 KiB LRU 块缓存 + 大条目直通）→ `yauzl` → tar/PAX → `zstd` 实时转码（拒绝加密条目）。 | 解析软链目标文件、按 MIME 拒整包 |
| 主站业务策略 | 决定打包目标、软链策略与排除集；冷归档全量打包 `$HOME`（保留软链）；Skill 发布只包 `workspace`、应用 `.gitignore`、跳过并拒绝任何软链且校验任意层级 `SKILL.md`；Skill 导出打包完整 `workspace`（不应用 `.gitignore`、不校验 `SKILL.md`、跳过软链）。 | — |

**IDE Agent 1319 端口 HTTP 契约**（主站统一经 [`ideAgent.ts`](../../../../../packages/service/core/ai/sandbox/application/ideAgent.ts) `fetchIdeAgentRoute` 封装 `packSandboxDirectory` / `extractToSandboxDirectory` / `getSandboxDiskUsage` / `getSandboxFilesystemUsage` 调用：共享 `keepAliveTimeout: 60s` HTTP 连接池与 `15min` 逐容器口令缓存并在 `401` 时刷新重读；归档路由支持 `502/503/504` 退避与请求体重开，`GET /disk-usage` 与 `GET /filesystem-usage` 使用 `3s` 短超时且 `maxAttempts: 1` 快速返回，后者在旧镜像 `404` 时返回 `null`）：

| 路由 | 请求输入 | 响应与异常语义 |
| --- | --- | --- |
| `POST /archive/pack` | JSON `{ targetDir?, excludePatterns?, skipSymlinks? }`（`targetDir` 相对 `$HOME`；`skipSymlinks` 默认 `false`） | `200` `.tar.zst` 流；`204` 目录不存在或排除后全空；`400` 参数非法；首个条目前失败返回 `500`；流式中途失败立即截断 chunked body，防止上传残包 |
| `POST /archive/extract` | 请求头 `x-fastgpt-archive-target-dir-b64`（可选，相对 `$HOME`），请求体 `.tar.zst` 流 | `204` 解包成功（同时触发 `invalidate_disk_usage_cache()`）；`400` 参数非法；`500` 解包错误文本 |
| `GET /disk-usage[?refresh=1]` | 可选查询参数 `refresh=1\|true`（绕过缓存与防抖强制重扫） | `200` JSON `{ usedBytes, limitBytes }`（按 `$HOME` `lstat` + Unix `blocks * 512` 计量并对硬链去重）；`500` 扫盘错误 |
| `GET /filesystem-usage` | 无参数 | `200` JSON `{ totalBytes, availableBytes, usedBytes }`（O(1) 无缓存 `statvfs`，供 K8s 动态 PVC 扩容与后台实测使用）；`500` 查询错误 |

**全场景链路矩阵**：

| 场景 | 执行链路 | 主站校验与排除策略 |
| --- | --- | --- |
| 工作区冷归档 / 恢复（[`archive.ts`](../../../../../packages/service/core/ai/sandbox/application/archive.ts)） | `pack(不传 targetDir)` → `S3SandboxSource` Multipart 上传；恢复：`S3 GetObject` → Web `ReadableStream` (`duplex: 'half'`) → `extract(根)`；`sizeBytes === 0` 跳过下载 | **冷归档不剔除任何缓存目录**（保留 `$HOME` 完整依赖/环境/软链），字节直通，容器零 S3 AK/SK |
| Skill 保存发布（`skillEdit/deploy.ts`、`runtime.ts`） | `pack(targetDir='workspace', gitignore, skipSymlinks: true)` → 单流 `pipe` 并行送达 S3 上传与 `parseTarZstStream` | 排除默认 `.gitignore` + 根 `.gitignore` + `package.zip` + `.fastgpt/`；校验总大小、任意层级 `SKILL.md` 合法元数据并**拒绝任何软链条目**（`archiveSymlinkNotAllowed`），失败删未绑定 S3 对象 |
| Skill 导出（`api/core/ai/skill/export.ts`、`skillEdit/runtime.ts`） | `pack(targetDir='workspace', applyIgnoreRules: false, skipSymlinks: true)` → `parseTarZstStream` → `archiver` 实时流出 `.zip` | 不应用 `.gitignore`（仅排除 `package.zip` 与 `.fastgpt/`）、不校验 `SKILL.md`；容器与解析侧均跳过软链（空工作区含仅剩软链返回 `archiveEmpty`）；强制校验总字节上限与路径规范化 |
| Skill 部署注入（`runtime/skill/core.ts`、`prepare.ts`） | `openSkillPackageTarZstStream`（`.tar.zst` 直传；`.zip` Range 实时转码）→ `extract(targetDir)` | 压缩/解压总大小上限、路径规范化、支持兼容导入包与历史 `.zip` |
| 用户界面 ZIP 解压（`extractZip.ts`） | 在 `runWithRecovery` 内执行：Docker 检查软限并通过 `prlimit --fsize` 调用 `execd` 执行 `unzip -oq ... </dev/null`；K8s 写前零探盘，失败 `rm -rf "$target_dir"` 后遇 `exitCode 50`/OS 满盘同步扩容重试 1 次 | 鉴权后单级 `mkdir` 原子占位解压；Docker/K8s 双端将 `unzip` 退出码 `50`（`PK_DISK`）、`SIGXFSZ(153)` 与 OS 满盘诊断统一映射为 `511005` |

**S3 CoW 归档通道（[`common/s3/sources/sandbox/index.ts`](../../../../../packages/service/common/s3/sources/sandbox/index.ts)）**：使用 `sandbox/archive-v2/<sandboxId>/<12位hex generation>.tar.zst` 不可变键（与 4.17.x 遗留 `sandbox/archive/<sandboxId>/package.zip` 严格前缀隔离，运行期 `deleteSandboxArchives` 仅清理 `sandbox/archive-v2/` 前缀而绝不删除旧 `sandbox/archive/` 历史键）；流式上传采用 **`5 MiB` 惰性分片阈值**（`<= 5 MiB` 单次 `uploadObject`，`> 5 MiB` 自动切换多厂商统一 `IStorage` Multipart 接口，失败自动 `abortMultipartUpload`）；`restoring` 成功切换或再次冷归档提交新 `storage.archive` 并删完旧卷后，异步尽力清理被覆盖的旧代 S3 对象；后台归档 Cron 使用 `matchLastActiveAt` CAS 与 `waitTimeoutMs: 0`，前台并发请求随时抢占让路。

### 6.3 `volume-manager` PVC 代际生命周期与双向孤儿 GC

- **K8s PVC `Terminating` 竞态收敛（[`K8sVolumeDriver.ts`](../../../../../pro/volume-manager/src/drivers/K8sVolumeDriver.ts)）**：
  - K8s 中 `DELETE PVC` 返回 `2xx` 仅代表标记 `deletionTimestamp`，旧 PVC 处于 `Terminating` 时新 Pod 无法调度。因此主站预生成并持久化完整 **`claimName`（`${volumeNamePrefix}-${sandboxId}-${8位hex|0}`）**，`volume-manager` 只负责底层操作而不推导业务 ID；**删除时永远消费 Mongo 已持久化的 `claimName`，即使修改前缀配置也能正确回收历史卷**。
  - `K8sVolumeDriver` 只解析 `metadata.uid` 与 `deletionTimestamp` 收敛为 `absent`、`active(uid)`、`deleting(uid)`：`ensure` 不返回任何带 `deletionTimestamp` 的 PVC（遇删除中先等待 UID 消失再创建，409 退避重读）；`remove` 携带 **`preconditions.uid`** 发起删除并按 **`500ms`** 间隔最长轮询 **`5 分钟`** 直至当前 UID 消失或被替换（说明：保证 PVC API generation 结束，不承诺底层 CSI detach 同步完成）。
- **所有权标签与兼容过渡**：托管卷统一标注 `app=fastgpt`、`managed-by=fastgpt-volume-manager`；4.18.0 过渡期仅对 Task 7/8 迁移与清理任务保留 `allowLegacyUnlabeled`（经 `legacy/index.ts` `shouldForwardAllowLegacyUnlabeled` 门控，移除窗口 `>= 4.19.0`）接管未完整打标的 4.17.x 存量卷，同时 `canAdoptLegacyLabels` 严格拒接 `app.kubernetes.io/`、`com.docker.compose.`、`k8s-app`、`helm.sh/chart` 等外部平台卷。
- **四大定时调度任务（[`application/cron.ts`](../../../../../packages/service/core/ai/sandbox/application/cron.ts)）**：
  - **`*/10 * * * *`（`stopInactiveSandboxes`，`TimerIdEnum` 锁）**：停用超 `suspendMinutes` 的活跃 `running` 实例。
  - **`*/10 * * * *`（`recoverStaleSandboxOperations`，`TimerIdEnum` 锁）**：并发恢复或回滚超期/失败的 `archiving`、`stopping`、`deleting`、`provisioning`、`restoring`。
  - **`0 */1 * * *`（`archiveInactiveSandboxes`，`TimerIdEnum` 锁）**：配合 `55 分钟` 整点去重定时锁与可自动续租的全局扫盘租约（`agent-sandbox:archive-sweep`，单轮未结束时跳过跨整点重入、失租即停止派发后续批次），按 `common.lifecycleConcurrency`（默认 `10`，无状态 keyset 批大小 `max(20, concurrency)`）对超 `archiveInactiveDays` 的 `stopped` 实例执行冷归档。
  - **`*/30 * * * *`（`reconcileOrphanSandboxResources`，`TimerIdEnum` 锁）**：双向孤儿 GC——① **孤儿容器**：无对应 `v3`/`v2` Mongo 记录的容器满 `10 分钟` 宽限（或容器 `metadata.operationId` 已落后于当前文档）立即销毁（`v3` 未命中时只读回查 `v2`，防止误杀未迁移运行中的 4.17.x 容器）；② **孤儿存储卷**：仅凭当前 `listSessionVolumes` 写入 Redis 观察标记（TTL **`2 小时`**，`ORPHAN_VOLUME_OBSERVATION_TTL_SECONDS`），观测间隔满 **`30 分钟`**（`ORPHAN_VOLUME_GRACE_PERIOD_MS`）且再次对账确认仍无 `v3` 与 `v2` 并集 `storage.volumes.claimName` 引用时执行销毁（防止并发新建尚未落库及未迁移 `v2` 卷被误删）。

### 6.4 双运行时统一异步磁盘容量治理与写满处理

Agent Sandbox 对 Kubernetes 与 Docker 两种运行时实现**热路径统一 0 额外 WAN RTT**，并在 [`application/diskCheck.ts`](../../../../../packages/service/core/ai/sandbox/application/diskCheck.ts) 与 BullMQ `sandboxDiskCheck` 队列收敛「写操作 + keepalive 触发 10s 延迟去重 MQ」与后台 Worker（按 `claimName` 原子去重、严禁唤醒非 `running` 实例）；[`application/quota.ts`](../../../../../packages/service/core/ai/sandbox/application/quota.ts) 专职激活配额与 **Docker 异步 Redis 软限制**，[`application/pvcResize/service.ts`](../../../../../packages/service/core/ai/sandbox/application/pvcResize/service.ts) 专职 **Kubernetes 动态 PVC 在线扩容**，两者零互相耦合。其中 Docker 软限制区分两层边界：① **用量统计（`disk.rs`）**仅扫描 `/home/sandbox`（`$HOME`）挂载卷，不统计容器临时层（如 `/tmp`）；② **进程级单文件上限（`RLIMIT_FSIZE`）**作用于子 shell 与 PTY 进程本身，对该进程写入任意路径（包括 `/tmp`）均生效：

- **双运行时开关与热路径边界（[`runtimeProfile.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile.ts)）**：
  - **Kubernetes**：`/home/sandbox` 上限由原生 RWO PVC（`storageSizeGi` / `devStorageSizeGi`）在存储层硬执行，写满原生返回 `ENOSPC`；`buildBaseSandboxRuntimeEnv` **不注入** `FASTGPT_DISK_SOFT_LIMIT_BYTES`，`quota.ts` 零扫描、零 RPC、零 `RLIMIT_FSIZE` 副作用。开启 `enableDynamicPvcResize` 时全写入口热路径同样 **0 同步探盘 RTT**，采用「写操作与 keepalive 触发 10s 延迟去重 BullMQ `sandboxDiskCheck` 异步预扩容 + 写入 `ENOSPC` 同步兜底」（详见 [K8s 动态 PVC 扩容设计](./k8s-dynamic-pvc-resize.md)）。
  - **Docker**：Docker named volume 默认不强制容量上限，因此仅在 `opensandbox.runtime === 'docker'` 时注入 `FASTGPT_DISK_SOFT_LIMIT_BYTES = String(getAgentSandboxDiskBytes())`，开启容器内卷软限与 `RLIMIT_FSIZE` 单文件防爆。
- **容器侧探针、Docker 后台同步 + 前台纯读 Redis 与异步 PTY（`pro/fastgpt-ide-agent/` & `application/quota.ts`）**：
  - **容器侧探针（[`disk.rs`](../../../../../pro/fastgpt-ide-agent/src/disk.rs)）**：递归遍历 `$HOME`（`symlink_metadata`/`lstat` 不跟随软链，Unix 下按 `blocks * 512` 计量并对 `nlink > 1` 的非目录硬链按 `(st_dev, st_ino)` 去重）。未超限 **15s TTL** 零盘扫描返回；超限态附加 **1s 短防抖**（`OVER_QUOTA_DEBOUNCE`）吸收突发探针；通过单飞 `scan_lock` + 单调递增 `generation` 围栏串行化扫盘并防止并发回填过期快照；`GET /disk-usage?refresh=1` 以及 `fs/delete`、`/archive/extract` 成功后的 `invalidate_disk_usage_cache()` 无条件清缓存即时解锁。
  - **主站侧 Docker 后台同步与前台纯读 Redis（[`application/quota.ts`](../../../../../packages/service/core/ai/sandbox/application/quota.ts)）**：写操作（`toolCall/type.ts`、`shell.tool.ts`、`file.ts`、`upload.ts`、`extractZip.ts`）与 `keepaliveSandboxSession` 异步投递 10s 延迟去重 `sandboxDiskCheck` 任务；后台 Worker 调用 `syncDockerSandboxDiskQuota` 请求 `GET /disk-usage?refresh=1`（强制刷新绕过容器 15s 绿区缓存与 1s 超限防抖，确保 10s 延迟去重后的写后检查读到最新真实用量），超限时写 Redis 键 `agent-sandbox:docker-disk-exceeded:${claimName}`（JSON `{ usedBytes, limitBytes }`，兜底 TTL **`60s`**），未超限时删除该键（**绿区 Redis 0 key**）。主站前台热路径写前仅读 1 次 Redis（缺失或 Redis 异常 fail-open，兼容旧版 `'1'` 标记），**永不穿透容器、全程 0 WAN RTT**：未命中直接放行（`shell.tool.ts` 与 `extractZip.ts` 直接套用静态 `getAgentSandboxDiskBytes(sourceType)` 的 `prlimit --fsize=L:L`），命中则直接拦截或降级 `RLIMIT_FSIZE=0:0`，`sandbox_shell` 清理后 10s 自动删键恢复可写。
  - **IDE WS `/fs` 与 `/terminal`（[`fs.rs`](../../../../../pro/fastgpt-ide-agent/src/fs.rs)、[`fs/error.rs`](../../../../../pro/fastgpt-ide-agent/src/fs/error.rs)、[`terminal.rs`](../../../../../pro/fastgpt-ide-agent/src/terminal.rs)、[`terminal/bridge.rs`](../../../../../pro/fastgpt-ide-agent/src/terminal/bridge.rs)）**：
    - `fs/write_file`、`fs/mkdir` 写前校验软限，`fs/delete`、`fs/move` 与全部只读方法始终放行；`FsError::DiskQuotaExceeded` 与 `FsError::Io` 中的 OS `StorageFull`/`QuotaExceeded`（`ENOSPC`/`EDQUOT`，同时覆盖 K8s 硬满盘与 Docker 宿主机满盘）统一映射为 JSON-RPC 错误码 **`-32005`**。前端 [`SandboxEditor/hook.tsx`](../../../../../projects/app/src/pageComponents/chat/SandboxEditor/hook.tsx) 识别 `-32005` 及 API `511005`（`isDiskQuotaExceededApiError`），直接反馈本地化超限提示并在 `getTicket` 上停止无意义重试。
    - `/terminal` 基于纯异步 **`pty-process 0.5.4`**（替换同步 `portable-pty`，省去每终端 2 条专用 OS 线程），派生子 shell 前剥离 6 个 `FASTGPT_*` 启动变量；Docker 下仅在 WebSocket 建连时探测一次配额并在 `pre_exec` 设置进程硬上限（正常态 `RLIMIT_FSIZE = limit:limit`；超限态**不关闭连接**，推送 `[Disk Quota Exceeded]` 黄色 ANSI 警告横幅并降级为只读自救 PTY `RLIMIT_FSIZE = 0:0`、`HISTFILE=/dev/null`，对包括 `/tmp` 在内的文件写入均生效）。用户在自救终端用 `du`/`ls`/`rm` 将 `$HOME` 清理至限额以下后：WS `/fs` 在容器缓存过期（`fs/delete` 即时，终端 `rm` 最多 1s）后即刻恢复可写，主站工具/API 在 `sandbox_shell` 触发的 10s 延迟检查、`keepalive` 触发的异步检查或 60s Redis 兜底 TTL 到期后自动解锁；**原只读 PTY 进程因硬上限已设为 `0` 不会原地恢复，须重开终端**新建连接后恢复写入。
- **主站统一写满映射与工具/用户入口收敛（Docker + K8s）**：
  - **底层写满识别（[`infrastructure/opensandbox/errors.ts`](../../../../../packages/service/core/ai/sandbox/infrastructure/opensandbox/errors.ts)）**：`isSandboxDiskFullError` 沿 `cause` 链识别 `ENOSPC` / `EDQUOT` / `No space left on device` / `Disk quota exceeded`；`getSandboxCommandDiskFullReason` 仅在命令 `exitCode` 非零时区分 `fileSizeLimit`（`exitCode === 153` 或 `SIGXFSZ`/`file size limit exceeded`）与 `diskFull`（避免 `grep`/`cat` 正常输出误判）。
  - **用户态写入口**：Docker 写前软限（`checkDockerSandboxDiskQuota` / `assertDockerSandboxWorkspaceWritable`）纯读 Redis（0 WAN RTT，Redis 异常 **fail-open**）；超限或执行期命中 `rethrowSandboxDiskQuotaExceededError` 统一抛 **`511005` `agentSandboxDiskQuotaExceeded`（HTTP 403）**。覆盖 [`upload.ts`](../../../../../projects/app/src/pages/api/core/ai/sandbox/upload.ts)（Docker 读 Redis 拦截，执行期满盘统一映射 `511005`）、[`file.ts`](../../../../../packages/service/core/ai/sandbox/application/file.ts)（`writeUrlFilesToSandbox`，Docker 下载前读 Redis 拦截；K8s 写前零探盘、`ENOSPC` 保留逐项结果仅按未成功条目剩余 `incomingBytes` 扩容并重试失败项 1 次）与 [`extractZip.ts`](../../../../../projects/app/src/pages/api/core/ai/sandbox/extractZip.ts)（Docker 读 Redis 并套用静态 `prlimit --fsize`；K8s 写前零探盘、`exitCode 50`/OS 满盘扩容重试 1 次，双端统一映射 `50`/`153` 与 OS 满盘诊断）。
  - **Agent 工具守卫与禁自动删指引（[`toolCall/type.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/type.ts)、[`writeFile.tool.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/writeFile.tool.ts)、[`editFile.tool.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/editFile.tool.ts)、[`shell.tool.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/shell.tool.ts)）**：
    - `writeFile.tool.ts` 与 `editFile.tool.ts` 统一声明 `requiresWritableDisk: true`；`createToolRunner` 在 Docker 下纯读 Redis 拦截（0 WAN RTT），在 K8s 下写前零探盘，遇 `ENOSPC` 时仅调用 `expandSandboxPvcOnDiskFull` 同步扩容并统一返回 `formatAgentDiskExpandedNotice()`（**所有 AI 工具绝不自动重放，交由模型决定是否重试**）；满容返回 `{ success: false, error: formatAgentDiskQuotaNotice(...) }`（不中断 Agent Loop）；
    - `shell.tool.ts` 在 Docker 下纯读 Redis（不进 `runWithRecovery`、0 WAN RTT）：未超限直接按静态限额包裹 `prlimit --fsize=L:L -- /bin/bash -c ... 2>&1; exit $?`（避免 `exec` 导致 `SIGXFSZ` 丢失退出码 `153`），命中 Redis 超限直接降级 `prlimit --fsize=0:0 -- /bin/bash -c ... 2>&1 | cat; exit "${PIPESTATUS[0]}"`（经管道转交 `cat` 避免直接写 `execd` 日志触发 `SIGXFSZ`）；K8s 下写前零探盘直接执行，遇 `diskFull` 以 `strategy: 'threshold'` 先探盘确认工作卷压力再同步扩容（避免 `/tmp` 满误扩工作卷），扩容成功返回 `formatAgentDiskExpandedNotice()`（严禁重放命令）；
    - **严禁自动删除原则**：`formatAgentDiskQuotaNotice` 明确要求模型 **`Do NOT delete files automatically`**，仅允许用 `du -sh` 排查空间占用并向用户说明，必须获得用户明确确认后再删除文件。

---

## 7. Prepare Pipeline、Entrypoint、Skill 部署与沙盒工具

### 7.1 Prepare Pipeline 与运行时初始化（`application/runtime/`）

使用 `prepareSandbox(context, ...steps)` 顺序按需组合以下可复用步骤（通用 prepare 层不直查业务数据库）：

1. **目录与用户输入文件（`files.ts`）**：确保 `sessionWorkDirectory`（或 `workspaceRoot`）与 `user_files/` 父目录存在，按作用域 URL 去重并递增同名后缀写入文件。
2. **包管理器镜像源收敛（`mirrors.ts`）**：`npm`/`pypi`（含 npm/pnpm/yarn/bun 与 pip/uv 配置）写入 `$HOME` 并记录在 `$HOME/.fastgpt/runtime/state.json`；`apt` 写入系统目录并记录在 `/var/lib/fastgpt-runtime/state.json`。采用 `MirrorFileMarkerSchema`（记录 `sha256`、`origin: 'created'|'backup'|'legacyBackup'` 与 `pending` 进行中标记），支持只读 APT 源保底跳过、可写源备份还原、中断续作及旧 `.copy` 文件兼容。
3. **内置辅助 Skill 同步（`runtime/skill/builtin.ts`）**：将宿主注入的内置 Skill（源码归 Pro 所有，社区版通过协议接口保持无依赖）写入容器临时层 **`/var/lib/fastgpt-runtime/skills/<name>`**，按内容 etag 去重跳过未变化文件；彻底不进入用户 `$HOME`、文件树、冷归档、导出包或发布包。
4. **已发布 Skill 版本部署（`runtime/skill/core.ts`、`prepare.ts`）**：校验团队与读取权限后，按 `<versionId>` 部署到共享 **`/home/sandbox/workspace/projects/<versionId>`**（同会话多节点按版本追加缓存互不删除，重建单个目录前先清理其对应旧 Skill entrypoint 标记）。
5. **Sandbox & Skill Entrypoint**：
   - **Sandbox Entrypoint（`entrypoint.ts`）**：脚本来自节点/应用配置（长度上限 `16 KiB`），在 `workspaceRoot` 执行（超时 `SANDBOX_ENTRYPOINT_TIMEOUT_SECONDS = 60`），**按 `sandboxEntrypoint:${sourceType}:${sourceId}:node:${nodeId}` 分作用域在容器级 `state.json` 记录 hash**，内容不变不重跑，父子节点/多节点互不覆盖（旧全局成功标记不迁移也不再参与去重）；执行失败、超时或状态写入失败仅记日志，**不阻断 Agent 主流程**。
   - **Skill Entrypoint（`runtime/skill/entrypoint.ts`）**：可选脚本固定为 `<projects>/<versionId>/entrypoint.sh`，在该版本目录执行，按 `versionId` 列表记入容器层 `skillEntrypoints`（超时 `60s`、输出上限 `8 KiB`）；失败不写成功标记，版本目录重建时清理对应标记，其他会话仍在使用的缓存版本标记保留。
6. **Skill 扫描（`core.ts`）**：单条 `find -prune` 命令（剪除 `node_modules`、`.venv`、`venv`、`.fastgpt` 等大目录）同时扫描用户 `projects/`（或 Skill Edit 工作区）与内置 `/var/lib/fastgpt-runtime/skills/`，将匹配 `SKILL.md` 的名称、描述与路径写入本轮 Agent reminder（Skill Edit 运行 `edit-debug` 时直接使用编辑器当前工作区，不拉取旧正式版本覆盖用户正在修改的文件）。

### 7.2 Sandbox 工具集（`application/toolCall/` & `packages/global/core/ai/sandbox/tools/`）

共提供 8 个内置工具，由 `runSandboxTools` 与 `createToolRunner`（[`toolCall/type.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/type.ts)）统一执行 JSON 解析、Zod 参数校验、容器就绪恢复、写入磁盘配额门禁及标准结果封装（已彻底移除旧 `sandbox_search` 入口）：

- `sandbox_shell`：在默认工作目录直接经 `/bin/bash -c` 执行命令（超时 `1..600s`），采用尾部保留截断（`direction: 'tail'`）；Docker 下纯读 Redis（0 WAN RTT、不进 `runWithRecovery`）按静态限额或 `RLIMIT_FSIZE=0:0` 包裹 `prlimit`，K8s 下写前零探盘、撞盘只扩不重放（详见 §6.4）；
- `sandbox_read_file`（[`readFile.tool.ts`](../../../../../packages/service/core/ai/sandbox/application/toolCall/readFile.tool.ts)）：显式设置 `allowOutsideWorkspace: true`（允许读取内置只读 Skill 等受控目录），通过 `readFileStream(..., { offset, limit: requestLimit + 1 })` 流式读取并在原始字节达 `50 KiB + 1` 时断流，以 `<lineNo>→<content>` 格式化输出并在空文件、超 EOF `offset` 与单行超 `50 KiB` 场景返回结构化提示；
- `sandbox_write_file` / `sandbox_edit_file`：声明 `requiresWritableDisk: true` 接入统一磁盘写满/软限守卫（Docker 纯读 Redis 拦截，K8s 撞盘只扩不重放交由模型决定是否重试，详见 §6.4），写入前自动建父目录；
- `sandbox_grep` / `sandbox_find` / `sandbox_ls`：共享默认限制（`DEFAULT_GREP_LIMIT=100`、`MAX_GREP_LINE_CHARS=500`、`DEFAULT_FIND_LIMIT=1000`、`DEFAULT_LS_LIMIT=500`），文本输出统一受 **`2000` 行 / `50 KiB`**（按 UTF-8 字符边界截断）上限保护；
- `sandbox_get_file_url`：在工作区内验证路径后创建 Redis preview session 并返回短期只读代理 URL，不再上传 S3 临时文件。

---

## 8. IDE、HTML 预览、可用性降级与删除边界

### 8.1 浏览器 Ticket 与 Workspace 直连预览

- **HTTP API 边界（`projects/app/src/pages/api/core/ai/sandbox/` & `projects/app/src/service/core/sandbox/{auth,access}.ts`）**：
  - 面向前端：`checkExist`、`getTicket`、`getHtmlPreviewLink`、`upload`、`download`、`extractZip`。路由边界将 raw target 规范化为 `sourceType/sourceId`；`authSandboxSession` 按源校验访问权（普通 App 对话下执行文件写入/上传/解压/IDE 写票据时额外校验 App 写权限，防止终端访客篡改应用沙盒）。
  - 面向 Proxy 回连：`verifyTicket`、`keepalive`（强制校验 `x-proxy-token` 共享密钥）。`verifyTicket` 返回 `{ sandbox_url, upstream_headers, ws_limits }`，Proxy WebSocket 固定使用 **`64 MiB`** 最大消息与 **`16 MiB`** 最大帧限制。
- **HTML 预览与安全约束（[`application/preview.ts`](../../../../../packages/service/core/ai/sandbox/application/preview.ts) & `agent-sandbox-proxy`）**：
  - URL 形如 `<previewProxy>/preview/<sessionId>/<workspaceRelativePath>`；`sessionId` 为 **`24` 位 ASCII 字母数字随机字符串（首位小写字母，不含连字符**，Redis key `sandbox:preview:session:<sessionId>`，不带 `sourceType`/`sandboxId` 前缀）；同时向后兼容读取历史 `<app|skilledit>-<16hex>/<sessionId>/<path>` 链接（沿用原 Redis key 与 TTL，**不迁移、不续期、不再新签发**，随 `>= 4.19.0` 移除）。
  - 创建使用 Redis Lua 原子脚本同时完成过期索引淘汰、配额检查与写入：**单 session TTL 固定 `2 小时`（`7200s`），单 Sandbox 最多 `500` 个活跃 session**；超出抛出 `SandboxPreviewSessionLimitError`。
  - **安全语义**：preview URL 本质是针对该 Sandbox Workspace 的**短期只读 Bearer Capability**（Redis 中只保存业务寻址上下文，不存沙盒 IP 或 IDE Agent 口令）；支持 `GET`、`HEAD`、`ETag` 与单段 `Range`；禁止目录列表、路径穿越与逃逸 Workspace 软链；响应强制附加 `Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`Cache-Control: private, no-store`，且预览代理必须与主站不同源隔离；HTML 产物内必须使用 `./assets/...` 等相对资源路径（`/assets/...` 根路径会丢失 `/preview/<sessionId>` 前缀）。

### 8.2 可用性降级、根应用 UI 边界与删除清理边界

- **可用性判断（[`application/availability.ts`](../../../../../packages/service/core/ai/sandbox/application/availability.ts)）**：
  - **App / WorkflowBuilder（优雅降级）**：`resolveAppSandboxAvailability` 按系统开关 -> 应用开关 -> 团队套餐（查询异常亦降级）顺序返回 `available: false` 及 `systemDisabled` / `appDisabled` / `teamPlanUnavailable`。不可用时跳过沙盒 system prompt、沙盒工具、依赖沙盒的 Skill、runtime 准备与 entrypoint，**不中断普通问答**。页面初始化不主动弹错误，仅点击虚拟环境入口或触发文件接口时提示；所有文件/Ticket/预览接口在服务端重新鉴权，不依赖前端拦截。
  - **Skill Edit / 显式调试（强依赖）**：调用 `assertSandboxAvailable` 在系统关闭或套餐不支持时直接返回 `511000` 权限错误。
- **根应用单一事实源与子流程 UI 隔离（[`workflow/dispatch/ai/sandbox.ts`](../../../../../packages/service/core/workflow/dispatch/ai/sandbox.ts)、[`access.ts`](../../../../../projects/app/src/service/core/sandbox/access.ts)、[`checkExist.ts`](../../../../../projects/app/src/pages/api/core/ai/sandbox/checkExist.ts)）**：
  - 物理层继续在嵌套子应用、插件与工具子 Agent 间复用根会话共享容器（`WorkflowSandboxContext`）；`sandbox_get_file_url` 签发的只读预览链接继续通过 Redis preview session 与 `verifyTicket` 独立工作。
  - UI 与文件/IDE 入口以**根应用自身沙盒配置**为唯一事实源：`resolveSandboxSessionAvailability` 对 App Chat 按 `Chat Test metadata`（`chatTest` 在执行工作流前即写入本轮节点开关）→ 应用草稿/已发布版本节点配置校验，始终叠加系统与团队套餐实时校验；`checkExist` 在 `!availability.available` 时固定返回 `{ exists: false, unavailableReason }`，避免物理容器复用跨会话污染空白对话。
  - `ensureWorkflowSandboxReadyForUse` 在子应用/插件（`isChildApp`）内跳过根级 `sandboxStatus` SSE；`createAgentLoopCoreEventStream` 在工具子调用（`runtimeControl.isToolCall`）下为实时 `toolCall` 附加 `displayOnly: true`，与落库行为一致，不点亮根应用沙盒入口（详情见 [Agent 节点设计](../../workflow/agent-node.md)）。
- **错误码约定（[`packages/global/common/error/code/sandbox.ts`](../../../../../packages/global/common/error/code/sandbox.ts)）**：
  - `511000` `agentSandboxPermissionDenied`（403，系统开关关闭或套餐无权限）
  - `511001` `agentSandboxInitializing`（409，租约等待超时）
  - `511002` `agentSandboxLimitReached`（409，超全局活跃上限）
  - `511003` `agentSandboxTeamLimitReached`（409，超团队活跃上限）
  - `511004` `agentSandboxMigrationInProgress`（409，历史 4.18.0 迁移保留错误码，`>= 4.19.0` 运行期已移除迁移拦截门禁，不再抛出）
  - `511005` `agentSandboxDiskQuotaExceeded`（403，工作区磁盘空间已满——Docker 卷软限超额或 Docker/K8s 运行期触发 `ENOSPC`/`EDQUOT`/`SIGXFSZ`/`unzip 50`）
- **删除清理边界（[`interface/resource/sourceCleanup.ts`](../../../../../packages/service/core/ai/sandbox/interface/resource/sourceCleanup.ts)）**：
  - **Chat 删除（App Chat 或 Skill Edit Chat）**：仅删除聊天记录与 chat S3 文件，**不删除共享 Sandbox 实例，也不单独清理沙盒内的 `sessions/<chatSegment>` 目录**。
  - **App 删除（`deleteAppSandboxes`）**：确认 App 软删除后，按 `app` 与 `workflowBuilder` 两个 `sourceType` 销毁全部用户级 Sandbox 容器、PVC、S3 归档与 Mongo 记录。
  - **Skill 删除（`deleteSkillEditSandboxes`）**：确认 Skill 软删除后，按 `common.lifecycleConcurrency` 并发销毁所属 Skill Edit Sandbox。

---

## 9. 4.18.0 升级兼容与历史数据迁移（已于 `>= 4.19.0` 退役）

> 4.18.0 期间提供的 `v2 → v3` 过渡兼容层（`packages/service/core/ai/sandbox/legacy/`、`hasPendingLegacySandboxInstance` 运行期 `511004` 门禁及 `projects/app/src/migration/tasks/4180/` 手动迁移/清理任务）已于 `>= 4.19.0` 完成生命周期并全部从代码库移除；以下仅作历史演进归档备查，当前主站运行期仅操作 `agent_sandbox_instances_v3` 与 S3 `sandbox/archive-v2/`。

### 9.1 历史 4.18.0 运行时未迁移拦截门禁（已移除）

4.18.0 运行期主集合为 `agent_sandbox_instances_v3`（S3 归档前缀 `sandbox/archive-v2/`）。

- **查询只读隔离**：`checkSandboxSessionExist`（`checkExist` 接口）仅查 `agent_sandbox_instances_v3`，因此尚未迁入 `v3` 的遗留 `v2` 实例自然返回 `exists: false`；
- **409 门禁阻断（历史行为）**：4.18.0 期间当运行态入口在 `v3` 中未命中记录时，曾通过 `hasPendingLegacySandboxInstance` 以**只读**方式回查 `agent_sandbox_instances_v2` 并在迁移任务未完成时抛出 **409 `agentSandboxMigrationInProgress`（`511004`）**，防止误建空 PVC 覆盖老工作区；`>= 4.19.0` 已移除该回查与门禁，运行期不再依赖 `agent_sandbox_instances_v2`；
- **逐实例即时解锁与后迁移再创建（历史行为）**：4.18.0 期间已迁入 `v3` 或新建的 `opensandbox` 实例 0 阻塞，迁入后即可直接拉新卷恢复。

### 9.2 4.18.0 手动升级迁移与回收任务（`projects/app/src/migration/tasks/4180/`）

在 `projects/app/src/migration/registry.ts` 注册为 2 个 `manual: true`、`blockStartup: false` 任务（均在 `withSandboxLease(sandboxId)` 互斥下运行，若未曾使用或只剩软删孤儿记录，预检自动空跑返回 0 跳过）：

1. **`20261117_migrate_sandbox_to_opensandbox`（`v2` 只读 → `v3` + `sandbox/archive-v2/`，按活跃优先级迁移）**：
   - **Stage 1 `runningDevbox` → Stage 2 `stoppedDevbox`（`devboxMigrator.ts`）**：只读读取 `agent_sandbox_instances_v2` 中的存量 `sealosdevbox` 记录，执行 5 步静止化直转——加 `Sandbox Lease` → `running` 先调 `pause` 物理掐断活跃 WS/写盘再 `resumeAndWaitReady` → 以 `$SEALOS_WORK_DIR` 为 `-C` 根剔除 `.sock`/FIFO/设备等打包 → `downloadFileWebStream` 经 `Transform.flush` 严格校验总字节数等于远端统计后实时 `zstd(level=1)` Multipart 上传至 S3 `sandbox/archive-v2/<sandboxId>/<generation>.tar.zst`（带 `workspace/` 前缀）→ 在 **`agent_sandbox_instances_v3`** 写入标准化 `provider: 'opensandbox', status: 'archived', storage.archive` 记录（不写入 `legacyDevboxPendingCleanup`），并将远端 Devbox 再次 `pause` 保持原样，**不修改或删除 `v2`**。
   - **Stage 3 `legacyArchives`（`zipTranscoder.ts` & `openSandboxVolumeMigrator.ts`）**：① S3 存量 `sandbox/archive/<sandboxId>/package.zip` 采用主站 Node HTTP Range（512 KiB LRU 缓存）→ `yauzl` 规范路径并原样保留软链补齐 `workspace/` 前缀 → `zstd` 实时转码写入 `sandbox/archive-v2/<sandboxId>/<generation>.tar.zst` 并写入 `v3`；② 旧 `/workspace` 挂卷 OpenSandbox 实例挂临时容器打包为带 `workspace/` 前缀 `.tar.zst` 上传至 `sandbox/archive-v2/` 并写入 `v3` `archived` 后销毁临时容器；**全程保留 `v2` 记录、旧 `/workspace` 持久卷与旧 `sandbox/archive/*/package.zip`，不调用 `deleteSessionVolume`**（下次在 `v3` 唤醒自动分配带随机后缀的新 `/home/sandbox` PVC 解压）。
   - **Stage 4 `validation`**：校验 `v2` 全部活跃源记录均已在 `v3` 具备有效已迁移记录。
2. **`20261117_cleanup_legacy_sandbox_resources`（强依赖任务 1 完成后允许触发）**：
   - **前置门禁**：扫描 `agent_sandbox_instances_v2`，发现任何非 `deleting` 且源活跃、尚未在 `v3` 落库的记录立即阻断，零删除放行；存在 `sealosdevbox` 记录且缺少 Sealos 凭证 ENV 时同样阻断；
   - **阶段 `cleanupDevboxes`**：只读扫描 `agent_sandbox_instances_v2`，在 `withSandboxLease` 锁内确认活跃实例已存在 `v3` 记录且 `.tar.zst` 归档真实存在，随后幂等回收远端历史 Sealos Devbox、按条件销毁仅属于 `v2` 的遗留容器与旧 `/workspace` 持久卷（**绝不删除任何仍被 `v3` 引用的容器与 PVC**），并**保留 `agent_sandbox_instances_v2` 文档只读不删除**；
   - **阶段 `cleanupLegacyZips` 与 `validation`**：扫描 `sandbox/archive/<sandboxId>/package.zip`，确认无未迁入 `v3` 的活跃非 `deleting` `v2` 记录且 `v3` 中目标 `.tar.zst`（若含归档元数据或处于 `archived`/`restoring`）已在 `sandbox/archive-v2/` 真实存在后删除旧 `package.zip`；最终 `validation` 校验 S3 `package.zip` 已彻底清零。

**回滚边界**：
- **沙盒层回滚**：在执行任务 2 清理前，`agent_sandbox_instances_v2` 记录、远端 Devbox（`pause`）、旧 `/workspace` 持久卷与旧 S3 `sandbox/archive/*/package.zip` 均保持 100% 原样未动。回滚沙盒**无需恢复 PVC 快照或沙盒 S3 归档**，停止 4.18.0 容器并将沙盒组件切回 `v0.4.x` 即可恢复原有 Devbox 与旧 OpenSandbox 沙盒（试运行期在 `v3` 新建的容器与带随机后缀的新 PVC 与旧卷隔离，可在放弃升级后按需清理）。
- **整站回滚与不可逆点**：整站从 4.18.0 回滚到 4.17.x 仍需恢复升级前数据库备份（若 4.18.0 上线后删除过非沙盒 S3 资产或发布过 `.tar.zst` Skill 版本，还需恢复 S3 备份），因为其他 4.18.0 迁移（如模型计价阶梯、API Key 规范化）与 `.tar.zst` Skill 版本不向后兼容 4.17.x。一旦执行 `20261117_cleanup_legacy_sandbox_resources`，远端 Devbox、旧 `/workspace` 持久卷与旧 `package.zip` 将被永久删除，不可撤销（MongoDB 旧集合 `agent_sandbox_instances_v2` 保留只读留存，不删除）。

---

## 10. 关键代码入口索引

| 能力域 | 位置 |
| --- | --- |
| 共享常量、路径、工具定义与错误码 | [`packages/global/core/ai/sandbox/`](../../../../../packages/global/core/ai/sandbox)、[`packages/global/common/error/code/sandbox.ts`](../../../../../packages/global/common/error/code/sandbox.ts)、[`packages/global/openapi/core/ai/sandbox/`](../../../../../packages/global/openapi/core/ai/sandbox) |
| 系统配置 Schema | [`packages/global/common/system/config/schemas/subservice.ts`](../../../../../packages/global/common/system/config/schemas/subservice.ts) |
| Interface 入口（runtime / session / cleanup） | [`packages/service/core/ai/sandbox/interface/`](../../../../../packages/service/core/ai/sandbox/interface) |
| Runtime client / prepare / state / mirrors / entrypoint | [`packages/service/core/ai/sandbox/application/runtime/`](../../../../../packages/service/core/ai/sandbox/application/runtime) |
| 生命周期收敛、Lease、资源 GC、归档、IDE 通信、预览、配额、统一异步磁盘检查与动态扩容 | [`packages/service/core/ai/sandbox/application/`](../../../../../packages/service/core/ai/sandbox/application)、[`packages/service/core/ai/sandbox/application/pvcResize/`](../../../../../packages/service/core/ai/sandbox/application/pvcResize) |
| BullMQ 统一异步磁盘检查队列与 Worker 注册 | [`packages/dal/redis/bullmq/services/sandboxDiskCheck.ts`](../../../../../packages/dal/redis/bullmq/services/sandboxDiskCheck.ts)、[`projects/app/src/service/common/bullmq/index.ts`](../../../../../projects/app/src/service/common/bullmq/index.ts) |
| Skill 编辑态部署与内置 Skill | [`packages/service/core/ai/sandbox/application/skillEdit/`](../../../../../packages/service/core/ai/sandbox/application/skillEdit)、[`packages/service/core/ai/sandbox/application/runtime/skill/`](../../../../../packages/service/core/ai/sandbox/application/runtime/skill) |
| 8 个沙盒内置工具执行 | [`packages/service/core/ai/sandbox/application/toolCall/`](../../../../../packages/service/core/ai/sandbox/application/toolCall) |
| Mongo 实例仓储、OpenSandbox 1.3.0 与卷客户端 | [`packages/service/core/ai/sandbox/infrastructure/`](../../../../../packages/service/core/ai/sandbox/infrastructure) |
| 可观测性三信号与异常事件 DAL | [`packages/service/core/ai/sandbox/observability/`](../../../../../packages/service/core/ai/sandbox/observability)、[`packages/dal/db/repos/opsEvent/`](../../../../../packages/dal/db/repos/opsEvent) |
| Sandbox S3 对象源 | [`packages/service/common/s3/sources/sandbox/index.ts`](../../../../../packages/service/common/s3/sources/sandbox/index.ts) |
| Next.js API 路由与鉴权服务 | [`projects/app/src/pages/api/core/ai/sandbox/`](../../../../../projects/app/src/pages/api/core/ai/sandbox)、[`projects/app/src/service/core/sandbox/`](../../../../../projects/app/src/service/core/sandbox) |
| 镜像与外部 Rust/Node 协同微服务 | [`pro/agent-sandbox/`](../../../../../pro/agent-sandbox)、[`pro/fastgpt-ide-agent/`](../../../../../pro/fastgpt-ide-agent)、[`pro/agent-sandbox-proxy/`](../../../../../pro/agent-sandbox-proxy)、[`pro/volume-manager/`](../../../../../pro/volume-manager) |

---

## 11. 演进路线（Roadmap）

- **Kubernetes 迁离已弃用的 `useServerProxy = true`**：OpenSandbox `1.3.0` 将 `use_server_proxy` 标记为 `@deprecated`，且开启无状态 HMAC `execd` 认证（`[execd].auth_signing_key_file`）时会拒绝 `:44772` 上的 `use_server_proxy = true`（`400 INVALID_PARAMETER`）。后续演进方向为在 Kubernetes 生产部署中引入 OpenSandbox **`ingress-gateway`** 统一承载 `:44772` / `:1318` / `:1319` 数据面路由，配合 `[execd].auth_signing_key_file` 并将主站 `opensandbox.useServerProxy` 切换为 `false`（本期暂保留 `useServerProxy` 现状，仅作路线规划，不做破坏性切换）。
