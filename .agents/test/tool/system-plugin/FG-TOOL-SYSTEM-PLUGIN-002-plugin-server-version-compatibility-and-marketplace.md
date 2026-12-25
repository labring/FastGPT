---
case_version: 1
id: "FG-TOOL-SYSTEM-PLUGIN-002"
title: "插件服务版本兼容性在插件市场分发、代理透传与前后台界面中的全链路校验"
business: "tool/system-plugin"
types: [api, ui, e2e, integration]
category: boundary
scenario: special
priority: P1
status: draft
tags: [系统插件, 插件市场, 版本兼容, engines, SemVer, 批量更新, 历史兼容, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, ui, database, storage, log]
sources:
  - .agents/design/plugin/plugin-version-compatibility.md
  - packages/global/openapi/core/plugin/marketplace/api.ts
  - packages/global/openapi/core/plugin/marketplace/index.ts
  - packages/service/thirdProvider/fastgptPlugin/version.ts
  - projects/app/src/pages/api/marketplace/[...path].ts
  - projects/app/src/pageComponents/admin/config/tool/Marketplace.tsx
  - projects/app/src/web/core/plugin/marketplace/utils.ts
  - packages/web/components/core/plugin/tool/ToolCard.tsx
  - packages/web/components/core/plugin/tool/ToolDetailDrawer.tsx
  - packages/web/components/core/plugin/tool/ToolDetail/ToolDetailBody.tsx
  - packages/web/components/core/plugin/tool/ToolDetail/compatibility.tsx
  - packages/web/components/core/plugin/tool/BatchUpdateDrawer.tsx
  - packages/web/i18n/zh-CN/app.json
  - packages/web/i18n/zh-CN/marketplace.json
  - projects/marketplace/src/env.ts
  - projects/marketplace/src/service/middleware/entry.ts
  - projects/marketplace/src/service/mongo/models/tool.ts
  - projects/marketplace/src/service/plugin/compatibility.ts
  - projects/marketplace/src/service/plugin/repo.ts
  - projects/marketplace/src/service/tool/upload.ts
  - projects/marketplace/src/service/tool/data.ts
  - projects/marketplace/src/service/admin/data.ts
  - projects/marketplace/src/pages/api/admin/pkg/upload.ts
  - projects/marketplace/src/pages/api/tool/list.ts
  - projects/marketplace/src/pages/api/tool/detail.ts
  - projects/marketplace/src/pages/api/tool/versions.ts
  - projects/marketplace/src/pages/api/tool/getDownloadUrl.ts
  - projects/marketplace/src/pages/index.tsx
  - projects/marketplace/src/web/api.ts
  - projects/marketplace/src/web/query.ts
  - projects/marketplace/src/web/PluginVersionSelector.tsx
  - projects/marketplace/src/web/admin/PluginDetailDrawer.tsx
routes:
  - POST /marketplace/api/admin/pkg/upload
  - POST /marketplace/api/admin/pkg/delete
  - GET /marketplace/api/admin/plugins
  - GET /marketplace/api/admin/plugin/detail
  - POST /marketplace/api/tool/list
  - GET /marketplace/api/tool/detail
  - GET /marketplace/api/tool/versions
  - GET /marketplace/api/tool/getDownloadUrl
  - POST /marketplace/api/tool/getDownloadUrl
  - POST /api/marketplace/api/tool/list
  - GET /api/marketplace/api/tool/detail
  - GET /api/marketplace/api/tool/versions
  - GET /api/marketplace/api/tool/getDownloadUrl
  - POST /api/marketplace/api/tool/getDownloadUrl
related:
  - FG-TOOL-SYSTEM-PLUGIN-001
  - FG-TOOL-SYSTEM-PLUGIN-003
automation: []
baseline: "b3458044afec064758a06953cb495a8010f45e7d"
---

# 插件服务版本兼容性在插件市场分发、代理透传与前后台界面中的全链路校验

## 用例简介

插件上传至 Marketplace 时校验并持久化 `engines.pluginServer` 兼容范围，Marketplace 根据请求头 `x-fastgpt-plugin-version` 按三态模式（`all` 官网全量、`versioned` 新客户端与离线指定版本匹配并保留不兼容元数据、`legacy` 老客户端按历史基线隐藏不兼容插件）筛选展示与下载版本；FastGPT 主应用代理层自动探测并缓存 `fastgpt-plugin` 版本号透传至市场。本例验证上传非法范围拦截、三态筛选与子工具下载校验、代理防伪造与缓存降级、FastGPT 管理后台卡片/详情/批量更新交互（无显式版本切换按钮，旧已装版本不兼容时点击「更新」自动清理旧不兼容版本并保持多版本共存），以及 Marketplace 公开官网全局「当前 plugin 版本」选择器（不含批量下载）与管理后台展示。

## 前置准备

- 环境与版本：本地 dev 环境已同时启动 FastGPT 主应用（`BASE_URL`）、`projects/marketplace`（`MARKETPLACE_URL`，默认 `MARKETPLACE_LEGACY_PLUGIN_VERSION=1.3.2`）与 `fastgpt-plugin`（以 `PLUGIN_SERVER_VERSION=1.3.2` 启动），连接开发 MongoDB、Redis 与对象存储（MinIO/S3）。记录三个服务的实际源码 commit。AI 通过真实 HTTP、Chromium 浏览器与只读 Mongo 查询执行。
- 身份与权限：
  - FastGPT 系统管理员 `root`（用于访问 `/config/tool/marketplace`、代理接口及安装/卸载系统插件）；
  - Marketplace 管理/提交 Token（对应 `marketplaceEnv.AUTH_TOKEN`，仅通过环境变量注入，不写入仓库或证据）。
- 测试数据：基于 `fastgpt-plugin` CLI 打包并准备以下带本轮唯一 `RUN_ID` 前缀的独立测试 `.pkg` 包（均归属测试隔离 ID，不修改现有官方/社区插件）：
  - `P_legacy`（`mp-compat-legacy-${RUN_ID}@1.0.0`）：不声明 `engines`（验证存量全兼容）；
  - `P_multi`（`mp-compat-multi-${RUN_ID}`）：双版本 `1.0.0`（`engines.pluginServer: ">=1.3.0"`）与 `2.0.0`（`engines.pluginServer: ">=99.0.0"`）；
  - `P_upgradable`（`mp-compat-upg-${RUN_ID}`）：三版本 `1.0.0`（`>=1.3.0`）、`1.1.0`（`>=1.3.0`）与 `2.0.0`（`>=99.0.0`），用于批量更新抽屉验证；
  - `P_incompat_only`（`mp-compat-incompat-${RUN_ID}@1.0.0`）：单版本，仅兼容 `>=99.0.0`；
  - `P_toolset`（`mp-compat-suite-${RUN_ID}`）：工具集双版本 `1.0.0`（`>=1.3.0`，含子工具 `childA`）与 `2.0.0`（`>=99.0.0`，含子工具 `childA` 与新增子工具 `childB`）；
  - `P_invalid_engine.pkg`：手工修改 zip 内 `manifest.json` 使 `engines.pluginServer: "not-a-semver"`（另可对照空白字符串或非字符串，用于上传 400 结构化错误拦截验证）。
  - 记录操作前 Marketplace MongoDB `marketplace_tools`、`downloadcounts` 与 FastGPT 已安装插件快照 `D0`。
- 复位约定：`C1` 上传上述合法测试包至 Marketplace 形成公共基线 `D1`（`P_invalid_engine.pkg` 应被拒绝不入库）；`C2`、`C3`、`C4`、`C7` 均为基于 `D1` 的只读或可逆接口/页面验证；`C5` 与 `C6` 基于 `D1` 在 FastGPT 后台安装少量测试插件并在结束后卸载清理回 `D0`。
- 验证能力：
  - HTTP：直连 `MARKETPLACE_URL` 与经由 FastGPT 代理 `${BASE_URL}/api/marketplace/...` 的真实请求响应；
  - UI：Chromium 浏览器访问 `${BASE_URL}/config/tool/marketplace`、`${MARKETPLACE_URL}/` 与 `${MARKETPLACE_URL}/admin`；
  - 数据库（只读查询，按本轮 `pluginId` 前缀限定）：Marketplace `db.marketplace_tools.find({ pluginId: /mp-compat-.*-${RUN_ID}/ })` 与 `db.downloadcounts.find({ toolId: /mp-compat-.*-${RUN_ID}/ })`；
  - 对象存储：核对 S3/MinIO 中已发布 manifest 对象包含对应 `engines` 字段（若当前执行方无对象存储只读访问权限，可通过 `GET /api/admin/plugin/detail` 返回的 `manifest` 佐证并说明）。
- 关联标识：记录本轮 `RUN_ID`、全部测试插件 `pluginId`、`version`、`etag` 清单及请求时间窗。
- 清理方式：测试结束后先在 FastGPT 后台卸载本轮安装的 `P_multi`、`P_upgradable` 等插件，再通过 Marketplace `POST /api/admin/pkg/delete` 逐一删除本轮上传的全部测试插件版本，确认 `marketplace_tools` 中无 `RUN_ID` 残留，不清空共享开发库。
- 阻塞项：无（`pnpm-workspace.yaml` 已同步至 `@fastgpt-plugin/sdk-client@1.3.0-alpha.2`，正式版发布后再切换至正式版本号）。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础+异常；基线 `D0`，Marketplace 管理 Token 就绪 | 1. 调用 `POST ${MARKETPLACE_URL}/api/admin/pkg/upload` 依次上传 `P_legacy@1.0.0`、`P_multi@1.0.0`、`P_multi@2.0.0`、`P_upgradable@1.0.0`、`P_upgradable@1.1.0`、`P_upgradable@2.0.0`、`P_incompat_only@1.0.0`、`P_toolset@1.0.0`、`P_toolset@2.0.0`（建立基线 `D1`）。<br>2. 上传非法范围包 `P_invalid_engine.pkg`。<br>3. 在浏览器打开 `${MARKETPLACE_URL}/admin`（输入管理 Token），分别点击 `P_multi` 与 `P_legacy` 打开右侧 `PluginDetailDrawer`，检查版本列表「插件服务版本」列与概览「插件服务兼容范围 (engines.pluginServer)」。 |
| C2 | 基础+边界；基于 `D1`，直连 `MARKETPLACE_URL` | 1. 向 `OPTIONS /api/tool/list` 发起 CORS 预检检查 `Access-Control-Allow-Headers`。<br>2. 携带 `x-fastgpt-plugin-version: 1.3.2`（`versioned` 模式）依次调用：`POST /api/tool/list`（含 `searchKey: RUN_ID`）、`GET /api/tool/versions?toolId=<P_multi>`、`GET /api/tool/versions`（无 `toolId`）、`GET /api/tool/detail?toolId=<P_toolset>/childB`。<br>3. 不带请求头以及携带非法头 `x-fastgpt-plugin-version: bad-ver`（`legacy` 模式，基线 `1.3.2`）分别调用：`POST /api/tool/list`、`GET /api/tool/versions?toolId=<P_multi>`、`GET /api/tool/detail?toolId=<P_incompat_only>`、`GET /api/tool/detail?toolId=<P_multi>&version=2.0.0`。<br>4. 携带 `x-fastgpt-plugin-version: *`（`all` 模式）调用 `POST /api/tool/list` 与 `GET /api/tool/versions?toolId=<P_multi>`。 |
| C3 | 异常+边界；基于 `D1`，记录操作前 `downloadcounts` | 1. 在 `versioned`（`1.3.2`）与 `legacy`（无头）模式下分别调用：① `GET /api/tool/getDownloadUrl?toolId=<P_multi>&version=2.0.0`；② `GET /api/tool/getDownloadUrl?toolId=<P_incompat_only>`；③ `POST /api/tool/getDownloadUrl`（`{ toolIds: ["<P_multi>", "<P_incompat_only>"] }`）。<br>2. 在 `versioned` 与 `legacy` 模式下分别调用不存在的 `toolId=mp-missing-${RUN_ID}` 与不存在的 `version=9.9.9`。<br>3. 在 `versioned` 下调用 `GET /api/tool/getDownloadUrl?toolId=<P_multi>`（及 `?toolId=<P_multi>&version=1.0.0`）、子工具 `GET /api/tool/getDownloadUrl?toolId=<P_toolset>/childA` 与批量 `POST /api/tool/getDownloadUrl`（`{ toolIds: ["<P_toolset>/childA", "<P_multi>"] }`）；在 `all`（`*`）模式下调用 `GET /api/tool/getDownloadUrl?toolId=<P_multi>&version=2.0.0`。 |
| C4 | 基础+边界；基于 `D1`，以 `root` 登录 FastGPT 主应用 | 1. 通过 FastGPT 代理 `POST ${BASE_URL}/api/marketplace/api/tool/list` 查询本轮插件，并在客户端请求头故意伪造 `x-fastgpt-plugin-version: *`。<br>2. 以 `root` 与普通非 root 账号分别请求代理下的 `${BASE_URL}/api/marketplace/api/admin/plugins`。<br>3. （如环境允许切换或暂停 `fastgpt-plugin`）① 将 `fastgpt-plugin` 临时切至不可达状态（或指向不返回 `version` 的模拟老服务），在缓存过期后（>60s，或重启 FastGPT 清空内存缓存）调用代理 `list`；② 恢复 `fastgpt-plugin`（或切换新 `PLUGIN_SERVER_VERSION`）并等待 >10s（失败短缓存 TTL）/ >60s（成功缓存 TTL）后再次调用代理 `list`。 |
| C5 | 基础+异常+边界；基于 `D1`，`root` 登录浏览器访问 `/config/tool/marketplace` | 1. 在搜索框输入 `${RUN_ID}` 筛选本轮测试插件，观察 `P_incompat_only` 与 `P_multi` 卡片徽标、Tooltip、卡片上无版本选择按钮及安装按钮状态。<br>2. 点击 `P_multi` 打开详情抽屉，查看默认版本、「插件服务要求」展示、顶部升级提示文案，并展开版本下拉菜单检查 `2.0.0` 与 `1.0.0` 项状态。<br>3. 点击 `P_incompat_only` 打开详情抽屉，检查兼容要求展示、安装按钮状态及是否重复出现新版升级提示。<br>4. 点击安装 `P_multi@1.0.0` 完成安装后刷新列表，检查卡片是否因存在不兼容的 `2.0.0` 弹出更新提示。<br>5. 安装 `P_upgradable@1.1.0` 后打开其详情抽屉，在右上角版本下拉菜单切换查看历史兼容版 `1.0.0`，确认不提供显式切换版本按钮（仅保留「卸载」）；另对照已装不兼容高版本（如降级后 `T_sys_high@2.0.0`），确认卡片/详情显示「更新」且点击后自动安装兼容版并删除旧不兼容版本。 |
| C6 | 边界；基于 `D1`，`root` 在后台通过市场或指定版本预先安装 `P_multi@1.0.0` 与 `P_upgradable@1.0.0` | 1. 进入 `/config/tool/marketplace`，确认页面「批量更新」入口展示数量仅包含存在兼容新版的 `P_upgradable`（不含 `P_multi`）。<br>2. 点击打开 `BatchUpdateDrawer`，选中 `P_upgradable`，检查默认选中版本、版本下拉中 `2.0.0` 禁用态及「最新版本 v2.0.0 需要升级插件服务」提示。<br>3. 点击执行更新，完成后复查系统已安装版本为 `P_upgradable@1.1.0`。 |
| C7 | 边界+异常；基于 `D1`，浏览器直接访问 Marketplace 公开官网 `${MARKETPLACE_URL}/` | 1. （B1 默认全部最新）打开开发者工具 Network 面板，确认筛选栏无批量下载勾选框、卡片无选版按钮；搜索 `${RUN_ID}`，分别点击查看 `P_multi`、`P_incompat_only` 详情，切换版本并点击下载 `.pkg`。<br>2. （B2 / B3 离线指定版本）点击顶部「当前 plugin 版本」全局选择器，选择经典基线或手动输入 `1.3.2` 并确认（同时对照输入非法值如 `bad-ver` 的内联校验拦截），观察浏览器 URL 与 Network 请求头变化。<br>3. 在 `pluginVersion=1.3.2` 下：① 查看 `P_multi` 卡片与详情抽屉，直接点击卡片「下载」并验证下载链接版本，再打开抽屉检查 `2.0.0` 禁用态；② 查看 `P_incompat_only` 卡片徽标、Hover 提示、卡片与抽屉「下载」按钮状态；③ 将全局版本选择器切回「全部最新 (`*`)」复核恢复全量下载。 |

## 预期结果

公共断言：所有直连 Marketplace 的成功接口返回 HTTP 200 且满足 `{ code: 200, data: ... }`，业务拒绝返回对应 4xx 状态码与 `{ code, message }`；测试仅操作带 `RUN_ID` 前缀的隔离插件，不影响存量插件与下载统计；清理完成后本轮测试插件在 FastGPT 与 Marketplace 中均不可见。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API + UI + 数据库 + 存储 | 1. 合法包上传均返回 HTTP 200、`code: 200`；MongoDB `marketplace_tools` 中 `P_multi@1.0.0` 与 `P_multi@2.0.0` 分别持久化 `engines: { pluginServer: ">=1.3.0" }` 与 `">=99.0.0"`，`P_legacy@1.0.0` 不含 `engines` 字段。<br>2. `P_invalid_engine.pkg` 返回 HTTP 400、`code: 400`，`message` 含 `Invalid engines.pluginServer semver range`，且 `marketplace_tools` 与 S3 中无该包残留。<br>3. Marketplace `/admin` 详情抽屉中：`P_multi` 版本表「插件服务版本」列分别展示 `>=99.0.0` 与 `>=1.3.0`，概览「插件服务兼容范围 (engines.pluginServer)」与选中版本一致；`P_legacy` 展示 `*`。 | 保存合法/非法上传响应、`marketplace_tools` 只读快照及 `/admin` 抽屉截图。 |
| C2 | API + 日志 | 1. `OPTIONS` 响应头 `Access-Control-Allow-Headers` 包含 `x-fastgpt-plugin-version`。<br>2. `versioned`（`1.3.2`）：`list` 中 `P_multi` 返回 `version: "1.0.0", compatible: true, isLatestVersion: false, latestVersion: "2.0.0"`，`P_incompat_only` 返回 `version: "1.0.0", compatible: false, isLatestVersion: true`；`versions?toolId=<P_multi>` 返回 `2.0.0`（`compatible: false`）与 `1.0.0`（`compatible: true`）；无 `toolId` 的 `versions` 仅返回各插件最高兼容版本，不含 `P_incompat_only`；`detail?toolId=<P_toolset>/childB` 回退全局最新 `2.0.0` 且 `compatible: false`。<br>3. `legacy`（无头与非法头）：`list` 与 `versions` 隐藏 `P_incompat_only`、`P_multi` 仅含 `1.0.0`；`detail` 请求 `P_incompat_only` 或 `P_multi@2.0.0` 返回 HTTP 404；非法头触发 Marketplace `warning` 日志 `Invalid x-fastgpt-plugin-version header, falling back to legacy baseline`。<br>4. `all`（`*`）：返回全部插件全局最新版本且 `compatible: true`。 | 保存各模式响应 JSON、404 状态码及非法头警告日志片段。 |
| C3 | API + 数据库 | 1. `versioned` 与 `legacy` 下请求不兼容版本或批量包含不兼容工具均返回 HTTP 400（单查 `tool version is not compatible with current plugin server`，批量 `No compatible version found for tool: ...`），且 `downloadcounts` 不递增。<br>2. `versioned` 与 `legacy` 下请求不存在的 `toolId` 或不存在的 `version` 返回 HTTP 404（`tool not found`）。<br>3. `versioned` 请求兼容版 `P_multi`（默认选 `1.0.0` 或显式 `1.0.0`）、子工具 `P_toolset/childA`（单查与批量均精确选中最高兼容父包 `1.0.0`）以及 `all` 模式请求 `P_multi@2.0.0` 均返回 HTTP 200 与有效下载 URL，`downloadcounts` 正常递增。 | 保存各请求的 HTTP 状态码、响应体与操作前后 `downloadcounts` 快照。 |
| C4 | API + 集成 | 1. 即使客户端伪造 `x-fastgpt-plugin-version: *`，代理层剥离该头并改写为 `fastgpt-plugin` 实际版本 `1.3.2`，响应中 `P_incompat_only` 仍为 `compatible: false`、`P_multi` 仍为 `1.0.0`。<br>2. 非 root 请求 `/api/marketplace/api/admin/*` 被 `authSystemAdmin` 拒绝；root 代理管理路径时不注入插件版本头。<br>3. （如执行缓存变体）`fastgpt-plugin` 不可达或无版本时代理不透传版本头、市场自动退回 `legacy` 隐藏不兼容项；恢复或升级后在对应 TTL（10s / 60s）到期后无需重启 FastGPT 即自动恢复新版筛选。 | 保存代理请求与响应对比 JSON、越权拒绝响应及缓存切换前后响应时间戳记录。 |
| C5 | UI + API | 1. 卡片态：`P_incompat_only` 展示橙色「需升级服务」徽标，hover 提示「需要升级插件服务至 >=99.0.0」，安装按钮常驻可见但处于禁用态；`P_multi` 显示 `1.0.0` 且无卡片选版按钮、可直接点击安装。<br>2. `P_multi` 详情抽屉：展示「插件服务要求 `>=1.3.0`」与「最新版本 v2.0.0 需要升级插件服务」提示；版本下拉中 `2.0.0` 禁用不可点并附带「需要升级插件服务至 >=99.0.0」，`1.0.0` 可选。<br>3. `P_incompat_only` 详情抽屉：橙色展示「插件服务要求 `>=99.0.0`」与「需要升级插件服务至 >=99.0.0」，安装按钮禁用，且不重复显示「最新版本需要升级」提示。<br>4. 安装 `P_multi@1.0.0` 刷新后，卡片无误报的「更新」提示按钮。<br>5. 已装兼容版 `P_upgradable@1.1.0` 在详情抽屉切看历史兼容版 `1.0.0` 时不显示显式切换按钮（仅留「卸载」）；当旧已装版本不兼容时，卡片与详情显示普通「更新」，点击更新至兼容版后 `fastgpt-plugin` 自动移除旧不兼容版本，刷新后列表与运行态均恢复兼容且保留本地配置。 | 保存卡片、详情抽屉、展开的版本下拉菜单、更新请求响应与更新后列表截图。 |
| C6 | UI + API + 数据库 | 待更新列表仅出现 `P_upgradable`（不含 `P_multi`）；`BatchUpdateDrawer` 默认选中最高兼容版本 `1.1.0`，下拉中 `2.0.0` 禁用不可选且提示「最新版本 v2.0.0 需要升级插件服务」；点击更新后成功安装 `1.1.0` 且刷新后不再提示待更新。 | 保存批量更新抽屉截图、更新请求响应及更新后已装工具列表截图。 |
| C7 | UI + API | 1. 默认 `*` 模式（B1）：页面无批量下载勾选框、卡片无选版按钮；官网发出的 `api/tool/list`、`detail`、`versions`、`getDownloadUrl` 请求头均携带 `x-fastgpt-plugin-version: *`；直接展示全局最新版（`P_multi@2.0.0`、`P_incompat_only@1.0.0`）且可下载。<br>2. 输入非法版本号时弹出内联校验提示「请输入有效的 SemVer 版本号（如 1.3.2）」且不改 URL；选定 `1.3.2` 后 URL 同步 `?pluginVersion=1.3.2`，所有前台请求头改为 `x-fastgpt-plugin-version: 1.3.2`。<br>3. `pluginVersion=1.3.2` 下：`P_multi` 卡片直接匹配 `1.0.0` 且点击「下载」直接下载 `1.0.0.pkg`，抽屉禁用 `2.0.0` 并展示新版升级提示（B2）；`P_incompat_only` 卡片展示 **`无可用版本`**（Hover **`插件版本过低请升级`**），卡片与抽屉「下载」按钮均置灰禁用（B3）；切回「全部最新 (`*`)」后 URL 移除 `pluginVersion` 且恢复全局最新下载。 | 保存默认 `*` 与 `pluginVersion=1.3.2` 两种模式下的官网卡片/抽屉截图、URL 变化与浏览器 Network 请求头/下载链接记录。 |
