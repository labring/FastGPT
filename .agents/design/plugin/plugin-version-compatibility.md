# 插件服务版本兼容性与 Marketplace 分发设计

> 基于最新 `upstream/main`（`FastGPT@b7b1ba3e55` / `v4.18.2`，`fastgpt-plugin@0d565f64` / `v1.3.2`）重新设计与对齐。

## 1. 背景与目标

随着 `fastgpt-plugin` 与 `FastGPT` 持续演进（如近期新增的 `model:invoke` 反向模型调用、`dataset:read` 反向知识库检索、`ctx.signal` 中断透传、结构化内容块等能力），新版本插件会依赖新版 `fastgpt-plugin` 服务才具备的运行时与 SDK 契约。当前 Marketplace 在列表、详情、更新检测与下载时默认返回每个插件的全局最新版本，`fastgpt-plugin` 服务端在安装/上传/恢复/启动时也未校验插件对服务版本的要求，导致：

1. 已部署老版本 `fastgpt-plugin`（`<= 1.3.2`）的用户在 Marketplace 看到并安装不兼容的新插件，运行时报错。
2. 已有兼容老版本的插件发布不兼容新版本后，老用户被迫看到更新红点且一键更新失败，无法停留在最高兼容版本。
3. 离线下载 `.pkg` 手动上传、URL 安装或降级 `fastgpt-plugin` 容器后恢复/启动时缺少服务端兜底拦截。

**目标**：建立覆盖「插件声明 → CLI 打包校验 → Marketplace 按版本分发 → FastGPT 代理透传与展示 → `fastgpt-plugin` 服务端四处强校验」的完整版本兼容机制，严格遵循单一事实源（SSOT）与最小作用面原则，确保**已发布的老版本客户端无需升级即可受到保护**。

---

## 2. 核心设计决策与权威数据源

### 2.1 权威数据源与核心不变量

- **兼容规则 SSOT**：`PluginEnginesSchema`、`normalizePluginServerVersion`、`isValidPluginServerVersionRange`、`isPluginServerVersionCompatible` 仅在 `fastgpt-plugin` 的 `packages/domain/src/value-objects/plugin/plugin-engines.vo.ts` 定义一次，并由 `@fastgpt-plugin/sdk-client` 打包导出；`FastGPT`（`projects/marketplace`、`projects/app`、`packages/web`）经 `@fastgpt/global/sdk/fastgpt-plugin` 直接消费，**不在两仓各维护一份等价实现**。
- **服务版本号 SSOT**：线上镜像由 `.github/workflows/release-image.yml` 将 GitHub Release tag（如 `v1.4.0` / `v1.4.0-beta1`）经 `Dockerfile` 构建参数固化为 `ENV PLUGIN_SERVER_VERSION`；本地开发与 PR 预览回退读取 `apps/server/package.json` 的 `version` 字段。
- **核心不变量**：
  1. 存量未声明 `engines.pluginServer` 的插件与历史 Mongo 文档一律视为全版本兼容，零数据迁移。
  2. Marketplace 前台索引缓存 TTL 严格复用 `MARKETPLACE_TOOL_LIST_CACHE_TTL_MS`（10 分钟），保持小于同版本覆盖延迟回收窗口 `SUPERSEDED_REVISION_CLEANUP_DELAY_MS`（11 分钟）的不变量。
  3. Marketplace 管理后台（`/api/admin/*`）始终读取全量权威索引，不受 `x-fastgpt-plugin-version` 过滤影响。
  4. `POST /api/tool/getDownloadUrl` 返回的下载地址数组与请求 `toolIds` 严格保持相同长度与下标顺序，任一项无兼容版本时显式报错，绝不静默错位。

### 2.2 决策汇总

| 维度 | 决策 |
| --- | --- |
| 约束目标与 Schema | 当前约束 `fastgpt-plugin` 服务版本；Manifest 使用对象结构 `engines?: { pluginServer?: string }`，为未来扩展 `fastgpt` 主服务版本预留位置（注：见 §7.1 讨论项） |
| 范围语法与生成方式 | 采用标准 SemVer Range（依托 `semver` 包解析，仅自研预发布核心版本放宽逻辑）；`@fastgpt-plugin/sdk-factory` 导出 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE`（随不兼容能力按需提升），`@fastgpt-plugin/cli` 构建时自动填充默认值，允许作者在 manifest 中显式覆盖 |
| 预发布版本匹配 | 当 `range` 未显式声明 prerelease 且当前服务版本含 prerelease（如 `1.4.0-beta1`）时，放宽至同 `major.minor.patch` 核心版本匹配（`1.4.0-beta1` 满足 `>=1.4.0`，`1.3.9-beta1` 不满足）；若 `range` 显式声明 prerelease 下限（如 `>=1.4.0-beta.2`）则走严格 `includePrerelease: true` |
| 已发布老客户端保护 | Marketplace 收到**未携带或非法** `x-fastgpt-plugin-version` 请求头时，按历史基线版本（`marketplaceEnv.MARKETPLACE_LEGACY_PLUGIN_VERSION`，默认 **`1.3.2`**）过滤，并对无兼容版本的插件直接隐藏 |
| 新客户端不兼容展示 | 新客户端携带具体版本号；有兼容版本时返回最高兼容版本；若所有版本均不兼容，列表中保留展示并标记 `compatible: false`，UI 置灰禁用安装并提示需升级 `fastgpt-plugin` 服务 |
| 官网公开浏览 | Marketplace 官网前端（`projects/marketplace/src/web/api.ts`）显式携带 `x-fastgpt-plugin-version: *`，查看全量最新版本并在详情页展示最低服务版本要求 |
| 服务端强校验边界 | `fastgpt-plugin` 在 **URL 安装、离线上传、确认/恢复、启动加载** 四个入口全部校验；前三个入口不兼容直接拒绝，启动加载对单个不兼容插件跳过注册并打 `error` 日志，不阻断服务启动 |
| 代理层缓存与降级 | FastGPT 服务端通过现有 `pluginClient.getPluginServiceFeatures()` 获取 `version`，3s 超时保护、60s 成功缓存、10s 失败/缺省缓存、并发去重；获取不到时剔除客户端伪造头并留空，自然回退基线 `1.3.2` |

---

## 3. 兼容性模型与跨端共享原语

### 3.1 Manifest 字段定义（SSOT）

在 `fastgpt-plugin/packages/domain/src/value-objects/plugin/plugin-engines.vo.ts` 定义：

```ts
import z from 'zod';

export const PluginEnginesSchema = z.object({
  pluginServer: z.string().trim().min(1).optional()
});

export type PluginEnginesType = z.infer<typeof PluginEnginesSchema>;
```

Manifest 示例：

```json
{
  "pluginId": "fastgpt-web-search",
  "version": "1.2.0",
  "engines": {
    "pluginServer": ">=1.4.0"
  }
}
```

### 3.2 版本规范化与匹配算法

引入 `semver`（零传递依赖）作为 `packages/domain` 依赖（由 `tsdown` 内联打包进 `@fastgpt-plugin/sdk-client`、`@fastgpt-plugin/cli`、`@fastgpt-plugin/server`），在 `plugin-engines.vo.ts` 导出统一纯函数：

1. **`normalizePluginServerVersion(raw: string): string | undefined`**：
   - 去除首尾空白及前缀 `v`/`V`，通过 `semver.parse` 解析；非法返回 `undefined`。
   - 规范化输出标准 SemVer 字符串（如 `v1.4.0-beta1` → `1.4.0-beta1`）。
2. **`isValidPluginServerVersionRange(range: string): boolean`**：
   - 校验 `Boolean(semver.validRange(range.trim()))`。
3. **`isPluginServerVersionCompatible({ serverVersion, range }): boolean`**：
   - `range` 为 `undefined` / 空：返回 `true`（存量插件全兼容）。
   - `range` 非法或 `serverVersion` 无法规范化：返回 `false`（fail-closed）。
   - 若 `range` 中显式包含 prerelease 标识（例如 `>=1.4.0-beta.2`）：直接返回 `semver.satisfies(normalized, range, { includePrerelease: true })`，避免 `1.4.0-beta.1` 绕过 `>=1.4.0-beta.2`。
   - 否则：
     - 先判断 `semver.satisfies(normalized, range)`，命中即 `true`。
     - 若 `parsed.prerelease.length > 0`，取核心版本 `core = "${major}.${minor}.${patch}"`，返回 `semver.satisfies(core, range)`：
       - `1.4.0-beta1` vs `>=1.4.0` → 核心 `1.4.0` 满足 → `true`
       - `1.4.0-beta1` vs `>=1.4.0 <2.0.0` → 核心 `1.4.0` 满足 → `true`
       - `1.3.9-beta1` vs `>=1.4.0` → 核心 `1.3.9` 不满足 → `false`
       - `2.0.0-beta1` vs `>=1.4.0 <2.0.0` → 核心 `2.0.0` 不满足 → `false`
4. **跨端导出**：
   - `fastgpt-plugin/sdk/client/src/index.ts` 重导出 `PluginEnginesSchema`、`type PluginEnginesType`、`normalizePluginServerVersion`、`isValidPluginServerVersionRange`、`isPluginServerVersionCompatible`。
   - `FastGPT/packages/global/sdk/fastgpt-plugin.ts` 已 `export * from '@fastgpt-plugin/sdk-client'`，因此 `projects/marketplace`、`projects/app`、`packages/web` 零额外配置即可直接消费。

---

## 4. `fastgpt-plugin` 仓库改造设计

### 4.1 服务版本号 SSOT 与构建注入

- **版本解析 helper**（如 `packages/infrastructure/src/env/version.ts` 或 `apps/server/src/version.ts`）：
  1. 优先读取 `process.env.PLUGIN_SERVER_VERSION`（经 `normalizePluginServerVersion` 规范化；非空但非法时启动打 `warn` 并回退）。
  2. 回退读取 `apps/server/package.json` 的 `version` 字段（补齐 `apps/server/package.json` 的 `version` 并与根 `package.json` 同步到当前版本线 `1.3.2` / `1.4.0`，消除历史 `0.2.0` 漂移）。
- **`Dockerfile`**：
  - 在 `runner` 阶段新增：
    ```dockerfile
    ARG PLUGIN_SERVER_VERSION=""
    ENV PLUGIN_SERVER_VERSION=${PLUGIN_SERVER_VERSION}
    ```
- **`.github/workflows/release-image.yml`**：
  - `build-ghcr` 与 `build-aliyun` 均增加：
    ```yaml
    build-args: |
      PLUGIN_SERVER_VERSION=${{ steps.version.outputs.value }}
    ```
  - 保证每次 Release 镜像的服务版本号与 GitHub Release tag 严格一致。

### 4.2 对外暴露服务版本号

- `packages/interface-adapter/src/contracts/dto/plugin-service-feature.dto.ts`：
  ```ts
  export const PluginServiceFeaturesDTOSchema = z.object({
    remoteDebug: z.boolean(),
    version: z.string().optional() // 新服务端必返；客户端读边界可选，兼容老服务端响应
  });
  ```
- `apps/server/src/routes/plugin-service-feature.route.ts`：
  - `GET /api/plugin/features` 返回 `{ remoteDebug, version: currentServerVersion }`（支持通过 `PluginServiceFeatureRouteDeps` 注入便于单测）。
- `sdk/client/src/client.ts`：
  - 现有 `getPluginServiceFeatures(requestOptions?)` 直接复用，无需新增 API 方法，类型自动同步为包含 `version?: string`。

### 4.3 Domain、持久化、`sdk-factory` 与 CLI

- **Domain & Manifest Schema**：
  - `packages/domain/src/entities/plugin-base.entity.ts`：`PluginBaseSchema` 新增 `engines: PluginEnginesSchema.optional()`。
  - `PluginManifestBaseSchema`、`ToolManifestSchema`、`ModerationManifestSchema`、`UserToolManifestSchema`、`UserModerationManifestSchema`、`PluginRecordSchema` 均自动继承 `engines`。
- **MongoDB 持久化（补齐存盘链路）**：
  - `packages/infrastructure/src/storage/mongo/models/plugin.model.ts`（`system_plugins`）：新增 `engines: { type: Object, required: false }`（无需新增索引）。
  - `packages/infrastructure/src/plugin/plugin.repo.ts`：确认 `createPlugin` 写入及 `toDomainPlugin` / `listActive` / `getPluginById` 完整保留 `engines` 字段。
- **`@fastgpt-plugin/sdk-factory` 默认兼容范围常量**：
  - 在 `sdk/factory/src/index.ts` 导出 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE: string | undefined`（随需要新版服务端支持的 SDK 能力合入时**按需提升**，例如当本轮发布包含 `model:invoke` / `dataset:read` 所需服务端版本要求时按实际发版号设置）。
- **`@fastgpt-plugin/cli` 构建与检查**：
  - `apps/cli/src/build/index.ts`（`createBuildPlan`）：生成 `dist/manifest.json` 时，若作者未显式声明 `engines.pluginServer`，尝试从插件依赖的 `@fastgpt-plugin/sdk-factory` 读取 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE` 并写入 `manifest.engines.pluginServer`；若作者显式填写则以作者声明为准。
  - `apps/cli/src/check/index.ts`（`parseManifestByType` 之后）：校验 `manifest.engines?.pluginServer` 是否通过 `isValidPluginServerVersionRange`，非法时在 `check` 阶段直接报错阻断打包。

### 4.4 `fastgpt-plugin` 服务端四处校验点

在 `packages/usecase/src/plugin/` 抽取统一校验函数 `assertPluginEngineCompatibility({ plugin, serverVersion })`（不兼容时返回带中英文 `I18nStringType` 的 `failureResult`，包含 `pluginId`、`version`、要求范围与当前服务版本），并通过 `deps.serverVersion` 注入（默认取运行时服务版本）：

1. **URL 安装**（`packages/usecase/src/plugin/plugin-install.uc.ts` — 已迁移为内存流解析 `forEachPkgFile` → `persistInstallPkg`）：
   - 在 `persistInstallPkg` 调用 `pluginPKGFileResolver.parsePluginPkg` 成功后、`listReplacedActivePlugins` / `createPlugin` 之前校验。
   - 不兼容直接返回 `failureResult`，写入 `failedInstalls`，不落库、不替换现有 active 插件。
2. **离线上传 `.pkg` / `.zip`**（`packages/usecase/src/plugin/plugin-upload.uc.ts` — `uploadPendingPkg`）：
   - 在 `parsePluginPkg` 成功后、`pluginRepo.createPlugin({ pending: true })` 之前校验。
   - 不兼容直接返回 `failureResult`，写入 `failed`，不入 pending、不覆盖已有插件。
3. **确认 / 软卸载后恢复**（`packages/usecase/src/plugin/plugin-confirm.uc.ts` — `makePluginConfirmUC`）：
   - 当 `restore: true`（`POST /api/plugin/restore`）或确认已有 pending 记录时，先读取插件元数据校验 `engines?.pluginServer`；不兼容时拒绝恢复/确认并返回明确错误，避免降级 `fastgpt-plugin` 后把已卸载的高版本不兼容插件重新激活。
4. **启动加载已安装 active 插件**（`packages/usecase/src/plugin/plugin-register-active.uc.ts`）：
   - 在 `pluginRuntimeManager.register(uniqueId)` 之前校验 `plugin.engines?.pluginServer`。
   - 不兼容时**跳过注册该插件**，记录清晰的 `logger.error`（含 `pluginId`、`version`、`required`、`currentServerVersion`），**不推入阻断启动的 `failures` 列表**，防止用户降级容器后整个服务启动崩溃。

---

## 5. `projects/marketplace` 改造设计

### 5.1 请求头与三态兼容模式

统一通过请求头 `x-fastgpt-plugin-version` 识别调用方与版本，并在 `projects/marketplace/src/env.ts` 的 `marketplaceEnv` 中新增配置：

```ts
MARKETPLACE_LEGACY_PLUGIN_VERSION: z.string().trim().min(1).default('1.3.2')
```

封装纯函数 `resolveMarketplaceClientCompatibility(req)` 返回判别联合类型：

```ts
export type MarketplaceClientVersionContext =
  | { mode: 'all' }                                   // 官网公开浏览（header === '*'）
  | { mode: 'legacy'; serverVersion: string }         // 老客户端 / 未传 / 非法值（基线 1.3.2）
  | { mode: 'versioned'; serverVersion: string };     // 新版 FastGPT 代理（具体 SemVer）
```

| 请求头值 | 判定模式 | 版本筛选策略 | 无兼容版本插件处理 |
| --- | --- | --- | --- |
| **未传 / 空 / 非法 SemVer** | `legacy`（非法值记 `warn` 日志） | 按 `marketplaceEnv.MARKETPLACE_LEGACY_PLUGIN_VERSION`（默认 `1.3.2`）筛选 | **隐藏**（保护老前端避免误点安装报错） |
| **`*`** | `all`（官网 `projects/marketplace/src/web/api.ts`） | 不过滤，全部 `compatible: true` | 展示全局最新版并透出 `engines` |
| **合法 SemVer**（如 `1.4.0`、`1.4.0-beta1`） | `versioned`（新版 FastGPT 代理） | 优先选最高兼容版本（`compatible: true`） | **保留展示**（返回最新版元数据，标 `compatible: false`，UI 置灰提示升级） |

> 管理端路由 `/api/admin/*` 不读取该 header，始终展示全量数据。

### 5.2 存储、上传校验与原子发布

- **`projects/marketplace/src/service/mongo/models/tool.ts`**：
  - `MarketplaceToolIndexZodSchema` 新增 `engines: PluginEnginesSchema.optional()`。
  - Mongoose `marketplaceToolSchema` 新增可选冗余字段：
    ```ts
    engines: {
      type: {
        pluginServer: { type: String }
      },
      _id: false,
      default: undefined
    }
    ```
  - 严格遵守索引维护规范：不新增、不修改任何现有索引（`defineIndex` 已由 `../indexes` 独立管理）。
- **`projects/marketplace/src/service/tool/upload.ts`**：
  - `parsePkg` 后读取 `tool.engines?.pluginServer`：
    - 若存在且 `!isValidPluginServerVersionRange(range)`，直接抛错拒绝上传（`upload.ts` 返回 400）。
    - 将 `engines` 写入 `MarketplaceToolManifestZodSchema`（同时落 S3 manifest 与 Mongo 索引）。
- **`projects/marketplace/src/service/plugin/repo.ts`（`publishToolVersion` 原子覆盖写）**：
  - 适配最新的单文档聚合管线 `$set`：
    - 当 `record.engines?.pluginServer` 存在时，`$set` 写入 `engines: { $literal: record.engines }`。
    - 当本次上传移除了 `engines` 时，写入 `engines: '$$REMOVE'`，确保同版本覆盖发布不会残留旧 revision 的 `engines`。

### 5.3 索引缓存与多版本动态筛选重构

当前 `service/tool/data.ts` 的 `global.toolListData` 只缓存 `type: 'tool'` 的全局最新版本，且未缓存 `moderation`。改造方案：

1. **轻量索引缓存**（放在 `PluginRepo` 内部，与 `invalidateToolCache` 统一失效）：
   - 按 `type`（`'tool' | 'moderation'`）缓存全部 `MarketplaceToolIndexSchemaType[]`，TTL 复用 `MARKETPLACE_TOOL_LIST_CACHE_TTL_MS`（10 分钟，与 `SUPERSEDED_REVISION_CLEANUP_DELAY_MS` 保持严格对齐）。
   - `refreshToolList()` 清除该索引缓存与 `marketplacePluginManifestCache`。
2. **统一版本挑选纯函数**（针对单个 `pluginId` 已按 `compareVersions` 降序排列的索引列表）：
   - `mode === 'all'`：选 `sorted[0]`，`compatible: true`。
   - `mode === 'legacy'`：选首个满足 `isPluginServerVersionCompatible` 的索引；若无则返回 `undefined`（隐藏）。
   - `mode === 'versioned'`：
     - 找到首个满足兼容性的索引 `matched`：返回 `{ index: matched, compatible: true, isLatestVersion: matched.version === sorted[0].version, latestVersion: sorted[0].version }`。
     - 若全部不满足：返回 `{ index: sorted[0], compatible: false, isLatestVersion: true, latestVersion: sorted[0].version }`。
3. **Manifest 读取零放大**：
   - `PluginRepo` 现有 `marketplacePluginManifestCache` 已按 `source:pluginId:version:etag:publishId` 缓存 S3 manifest；列表与详情仅按索引层筛出的目标版本按需拉取，不扫描 S3。

### 5.4 Marketplace 各 API 行为矩阵

| 接口 | `legacy`（无 header，基线 `1.3.2`） | `versioned`（新 FastGPT 具体版本） | `all`（官网 `*`） |
| --- | --- | --- | --- |
| `POST /api/tool/list` | 仅返回有兼容版本的插件（取最高兼容版本）；无兼容版本隐藏 | 返回全部插件：有兼容版本取最高兼容版本（`compatible: true`）；全不兼容取最新版元数据（`compatible: false`） | 返回全部插件全局最新版（`compatible: true`） |
| `GET /api/tool/detail`（懒加载 `getToolDetails`） | 未传 `version` 在兼容索引中按降序懒加载匹配（含子工具）；传不兼容 `version` 或无兼容版本返回 404 | 未传 `version` 优先在兼容索引中按降序懒加载匹配；均未命中时回退全局最新版并标 `compatible: false`。传 `version` 返回该版本并计算 `compatible` | 按降序懒加载返回指定或全局最新版（`compatible: true`） |
| `GET /api/tool/versions`（无 `toolId`，首页更新检测） | 仅返回每个插件的最高兼容版本（无兼容版本不返回） | 仅返回每个插件的最高兼容版本（防止对不兼容高版本弹出更新红点） | 返回全部插件全局最新版 |
| `GET /api/tool/versions?toolId=xxx`（详情页版本列表） | 仅返回兼容版本列表 | 返回该插件全部版本，每项附带 `compatible: boolean` 与 `engines` | 返回全部版本，每项附带 `engines`、`compatible: true` |
| `GET /api/tool/getDownloadUrl` | 未传 `version` 取最高兼容版本；传不兼容 `version` 拒绝（400/404） | 未传 `version` 取最高兼容版本；传不兼容 `version` 拒绝（防止下载无法安装的包） | 允许下载指定或最新版本（支持离线下载） |
| `POST /api/tool/getDownloadUrl`（批量更新） | 按请求 `toolIds` **原顺序**逐项解析最高兼容版本；任一项无兼容版本则显式报错 | 按请求 `toolIds` **原顺序**逐项解析最高兼容版本；任一项无兼容版本则显式报错 | 按请求 `toolIds` 原顺序返回全局最新版下载地址 |
| `/api/admin/plugins` & `/api/admin/plugin/detail` | 不受 header 影响，展示全量版本并在版本摘要与详情抽屉透出 `engines` | 同左 | 同左 |

> - 响应体新增字段均为可选（`engines?: PluginEnginesType`、`compatible?: boolean`、`latestVersion?: string`），`compatible` 缺省按 `true` 处理，保证老客户端完全向后兼容。
> - `projects/marketplace/src/pages/api/tool/detail.ts` 已对响应做 `MarketplaceToolDetailSchema.parse(...)`，扩展 `MarketplaceToolBaseSchema` / `MarketplaceToolDetailItemSchema` 后自动保持契约一致。
> - `projects/marketplace/src/web/api.ts` 在所有官网前台 `fetch` 请求统一附加 `headers: { 'x-fastgpt-plugin-version': '*' }`。

---

## 6. `FastGPT` 主应用改造设计

### 6.1 `fastgpt-plugin` 版本号缓存服务

在 `packages/service/thirdProvider/fastgptPlugin/` 新增 `version.ts`（导出 `getPluginServerVersion()`）：

- 调用已有方法 `pluginClient.getPluginServiceFeatures({ signal: AbortSignal.timeout(3000) })`，读取并规范化 `version`（使用共享 `normalizePluginServerVersion`）。
- **内存缓存策略**：
  - 成功获取合法版本号：缓存 **60 秒**。
  - 请求失败、超时或老版 `fastgpt-plugin` 未返回 `version`：短缓存 **10 秒**，返回 `undefined`。
  - 并发去重（复用同一 in-flight promise），避免缓存过期瞬间并发打爆 `/api/plugin/features`。
  - 监听 `serviceEnv.PLUGIN_BASE_URL` 变化（或绑定 baseUrl 键），地址变更立即失效缓存。

### 6.2 Marketplace 代理层统一透传

改造 `projects/app/src/pages/api/marketplace/[...path].ts`（保留最新合入的 `createProxyClientAbortGuard(res)`）：

1. 转发头部组装时，显式过滤掉请求自带的 `x-fastgpt-plugin-version`（防止客户端伪造版本绕过）。
2. 仅对非 `/api/admin/*` 路径调用 `await getPluginServerVersion()`；返回后再次检查 `abortGuard.isClientAborted() || res.writableEnded || res.destroyed`。
3. 若获取到有效版本号，设置 `headers['x-fastgpt-plugin-version'] = pluginServerVersion`；否则不设置该 header，让 Marketplace 自动执行基线 `1.3.2` 保护。
4. 前端所有 Marketplace 请求均经此代理，无需逐个修改 `projects/app/src/web/core/plugin/marketplace/api.ts`。

### 6.3 OpenAPI Schema 与前端 UI 展示

1. **OpenAPI Schema**（`packages/global/openapi/core/plugin/marketplace/api.ts`）：
   - `MarketplaceToolBaseSchema` 新增可选字段：`engines: PluginEnginesSchema.optional()`、`compatible: z.boolean().optional()`、`latestVersion: z.string().optional()`。
   - `MarketplaceToolVersionSchema` 新增可选字段：`engines: PluginEnginesSchema.optional()`、`compatible: z.boolean().optional()`。
2. **工具卡片**（`packages/web/components/core/plugin/tool/ToolCard.tsx`）：
   - `ToolCardItemType` 新增 `engines?: PluginEnginesType`、`compatible?: boolean`。
   - 当 `mode !== 'marketplace'` 且 `compatible === false` 时：
     - 安装按钮置灰禁用（`isDisabled`），附带明确 Tooltip / 提示文案（如 `需升级插件服务至 >=1.4.0`）。
     - 仍允许点击卡片打开详情抽屉查看插件介绍与版本要求。
3. **工具详情抽屉**（`packages/web/components/core/plugin/tool/ToolDetailDrawer.tsx`、`ToolDetail/types.ts`、`ToolDetail/ToolDetailBody.tsx`）：
   - `ToolDetailVersionType` 与 `ToolDetailExtendedType` 补充 `engines?: PluginEnginesType`、`compatible?: boolean`、`latestVersion?: string`。
   - 详情元信息区展示服务版本要求（当 `engines?.pluginServer` 存在时，尤其是官网模式与不兼容态）；若存在更高但不兼容版本（`latestVersion && latestVersion !== version`），可选展示“最新版本 `vX.Y.Z` 需升级插件服务”提示。
   - 版本切换下拉菜单对 `compatible === false` 的版本项置灰禁用，并在版本项旁标注所需服务版本。
   - 当当前查看版本 `compatible === false` 时，安装/更新按钮禁用并给出升级提示。
4. **市场首页更新检测与批量更新**（`projects/app/src/pageComponents/admin/config/tool/Marketplace.tsx`）：
   - 透传 `engines`、`compatible`、`latestVersion` 至 `ToolCard` 与 `ToolDetailDrawer`。
   - 由于 `GET /api/tool/versions`（无 `toolId`）与 `POST /api/tool/getDownloadUrl` 已由 Marketplace 过滤为最高兼容版本，首页更新红点与批量更新自动只升级到最高兼容版本。
5. **Marketplace Admin Console**（`projects/marketplace/src/global/admin/type.ts`、`src/service/admin/data.ts`、`src/web/admin/PluginDetailDrawer.tsx`）：
   - `AdminPluginVersionSummarySchema` 新增 `engines?: PluginEnginesType`，详情抽屉版本列表与元信息展示该版本兼容范围。
6. **国际化文案**（`packages/web/i18n/` 全量 6 个语言目录：`zh-CN`、`zh-Hant`、`en`、`ko-KR`、`tr-TR`、`ar`）：
   - 补充不兼容提示与版本要求文案。

---

## 7. 边界场景、演进讨论与上线顺序

### 7.1 边界场景与演进点

- **用户单独升级 `fastgpt-plugin` 容器但不重启 FastGPT**：最多 60 秒后缓存刷新，自动拿到新版本号并解锁高版本插件。
- **用户降级 `fastgpt-plugin` 容器**：启动阶段跳过不兼容的已安装插件并打 `error` 日志（不阻断启动）；新安装、离线上传、以及软卸载后的 `restore` 均会被拦截。
- **离线下载 `.pkg` 手动上传**：官网模式允许下载 `.pkg`；用户在老版本 `fastgpt-plugin` 手动上传时由 `makePluginUploadUC` 拦截并提示升级服务。
- **同版本覆盖发布**：`publishToolVersion` 同步更新或移除 Mongo 索引上的 `engines`，且缓存 10 分钟 TTL 严格小于旧对象 11 分钟延迟清理窗口，多副本下无 404 风险。
- **待确认演进点（`engines.fastgpt`）**：近期上游合入了 `model:invoke` 与 `dataset:read` 反向调用，这类插件同时依赖新版 `fastgpt-plugin` 与新版 `FastGPT` 主服务（UI 选择器渲染 + 反向调用 API），且 FastGPT 服务端已具备 `global.systemVersion`。当前设计先仅启用 `engines.pluginServer` 并预留 `engines` 对象结构；若希望一并拦截“plugin 已升级但 FastGPT 未升级”场景，可在同结构下直接增加 `engines.fastgpt` 与 `x-fastgpt-version` 透传。

### 7.2 推荐发布顺序

1. **先发布 `fastgpt-plugin`（含共享 `plugin-engines.vo.ts`、版本暴露、四处服务端校验、Docker Release tag 注入）与新版 `@fastgpt-plugin/sdk-client` / `sdk-factory` / `cli`**。
2. **再发布 `projects/marketplace`**：上线后立即对所有未携带版本头的老客户端按基线 `1.3.2` 生效保护，官网通过 `*` 正常浏览全量插件。
3. **最后发布 `FastGPT` 主应用**：升级 `@fastgpt-plugin/sdk-client` 版本，开始透传 `x-fastgpt-plugin-version` 并展示不兼容插件置灰态与版本下拉框禁用提示。

---

## 8. 实施 TODO

### Phase 1：`fastgpt-plugin` 仓库
- [x] 引入 `semver` 依赖并在 `packages/domain/src/value-objects/plugin/plugin-engines.vo.ts` 实现 `PluginEnginesSchema`、版本号规范化与预发布放宽匹配工具及单测
- [x] 在 `PluginBaseSchema` 与 `packages/infrastructure/src/storage/mongo/models/plugin.model.ts`（`system_plugins`）补齐可选 `engines` 字段与持久化读写
- [x] 在 `sdk/client/src/index.ts` 重导出 `PluginEnginesSchema` 及版本兼容工具函数（作为跨端 SSOT）
- [x] 对齐 `apps/server/package.json`（及根 `package.json`）版本号，实现服务运行时版本解析（`PLUGIN_SERVER_VERSION` 优先，回退 `package.json`）
- [x] 更新 `Dockerfile` 与 `.github/workflows/release-image.yml`，构建镜像时注入 `PLUGIN_SERVER_VERSION`
- [x] 扩展 `PluginServiceFeaturesDTOSchema` 与 `GET /api/plugin/features` 返回 `version`
- [x] 在 `@fastgpt-plugin/sdk-factory` 导出 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE`；在 `@fastgpt-plugin/cli` 的 `build` 自动填充默认 `engines.pluginServer`，在 `check` 校验 Range 合法性
- [x] 在 `makePluginInstallUC`、`makePluginUploadUC`、`makePluginConfirmUC`（含 `restore`）接入兼容强校验；在 `makePluginRegisterActiveUC` 接入兼容校验（不兼容跳过注册并记录 `error` 日志，不阻断启动）
- [x] 补充上述 domain、usecase、CLI 与路由的单元测试

### Phase 2：`projects/marketplace`（`FastGPT` 仓库）
- [x] 升级 `@fastgpt-plugin/sdk-client`（发包前在 `packages/global/sdk/fastgpt-plugin.ts` 提供运行时委派兼容桥接）并在 `packages/global/openapi/core/plugin/marketplace/api.ts` 扩展 `engines`、`compatible`、`latestVersion` 字段
- [x] 在 `projects/marketplace/src/env.ts` 新增 `MARKETPLACE_LEGACY_PLUGIN_VERSION`（默认 `1.3.2`）及 `x-fastgpt-plugin-version` 三态解析函数
- [x] 更新 `projects/marketplace/src/service/mongo/models/tool.ts`、`service/tool/upload.ts` 与 `service/plugin/repo.ts`（`publishToolVersion` 聚合管线写入或 `$$REMOVE` 清除 `engines`）
- [x] 重构 `PluginRepo` 索引缓存（共享 10 分钟 `MARKETPLACE_TOOL_LIST_CACHE_TTL_MS`）与 `service/tool/data.ts` 多版本筛选（兼容懒加载 `getToolDetails` 与子工具回退）
- [x] 更新 `list`、`detail`、`versions`、`getDownloadUrl`（GET 校验不兼容拒绝；POST 按请求 `toolIds` 原顺序解析并显式报错）接口（遵守 `exported-max-params` 规范）
- [x] 更新 Marketplace 官网前端（`projects/marketplace/src/web/api.ts` 携带 `x-fastgpt-plugin-version: *`）与管理后台（`AdminPluginVersionSummarySchema` / `PluginDetailDrawer.tsx` 展示 `engines`）
- [x] 补充 Marketplace 兼容过滤（老客户端 `1.3.2`、新客户端、官网 `*`、预发布版本、无兼容版本、子工具回退、批量下载保序）单元测试

### Phase 3：`FastGPT` 主应用（`projects/app` / `packages/service` / `packages/web`）
- [x] 在 `packages/service/thirdProvider/fastgptPlugin/version.ts` 实现 `getPluginServerVersion()`（调用 `getPluginServiceFeatures`、3s 超时、60s 成功缓存、10s 失败缓存、并发去重、baseUrl 变更失效）
- [x] 在 `projects/app/src/pages/api/marketplace/[...path].ts` 代理转发时剔除伪造头并注入 `x-fastgpt-plugin-version`（配合 `abortGuard` 检查）
- [x] 更新 `ToolCard.tsx`、`ToolDetailDrawer.tsx`、`ToolDetail/types.ts`、`ToolDetail/ToolDetailBody.tsx` 及 `Marketplace.tsx`，支持不兼容插件置灰禁用、详情页版本下拉框禁用态与升级提示
- [x] 补充 `packages/web/i18n/` 全量 6 个语言目录（`zh-CN`、`zh-Hant`、`en`、`ko-KR`、`tr-TR`、`ar`）文案与局部单元测试
