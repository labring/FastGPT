---
case_version: 1
id: "FG-INFRA-STORAGE-001"
title: "可执行文件预览保留交互并隔离主站登录权限"
business: "infra/storage"
types: [api, ui, integration]
category: boundary
scenario: special
priority: P0
status: ready
tags: [HTML, SVG, CSP, 文件安全, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, ui, database, storage]
sources:
  - packages/service/common/s3/preview.ts
  - projects/app/src/service/common/s3/proxy.ts
  - projects/app/src/pages/api/system/file/d/[signedAlias].ts
  - projects/app/src/pages/api/system/file/download/[token].ts
  - projects/app/src/pages/api/system/file/[jwt].ts
  - projects/app/src/pages/api/system/img/[...id].ts
  - projects/app/src/pages/api/proApi/[...path].ts
  - pro/admin/src/pages/api/system/file/download/[token].ts
routes:
  - POST /api/core/chat/file/presignChatFilePostUrl
  - PUT /api/system/file/u/{token}
  - POST /api/core/chat/file/presignChatFileGetUrl
  - GET /api/system/file/d/{signedAlias}
  - HEAD /api/system/file/d/{signedAlias}
  - GET /api/system/file/download/{token}
  - GET /api/system/file/{jwt}
  - GET /api/system/img/{id}
  - GET /api/proApi/system/img/{id}
related: [FG-ADMIN-CONFIG-004]
automation: []
baseline: "88a1d4c654"
---

# 可执行文件预览保留交互并隔离主站登录权限

## 用例简介

主站同源（或未配置独立 `storage.fileDomain` / 改写 Host 回到主站域名）下，用户上传的 HTML、SVG、XML 等主动文件统一强制 `Content-Disposition: attachment` 下载，禁止在主站域名下内联预览；仅当配置了与主站不同源的独立文件域名且请求实际命中该独立域名时，才允许 `inline` 预览并叠加浏览器 `CSP sandbox` 隔离头，保留脚本与页面交互同时隔离主站 Cookie、DOM、存储与消息通道。代理模式、重定向模式、图片路由与 Pro 代理遵循同一隔离规则，普通图片/文本文件行为保持兼容。

## 前置准备

- 使用本地 dev 及现有 Mongo、Redis、MinIO 和 Pro 服务；创建本轮独立团队、owner、普通成员和开启文件上传的应用，记录资源 ID。禁止启动额外本地测试数据库。
- 通过真实预签名接口上传 HTML、SVG、PNG 和 TXT；HTML 包含内嵌计数按钮、外部脚本、图片、样式及 CORS API 探针。外部资源由本轮独立端口的受控 HTTP 服务提供，日志只保留路径、方法、Origin 和 Cookie 是否存在。
- 浏览器使用本轮测试账号登录，先证明正常主站 API 成功；主站存储仅写入本轮随机标记。功能交互优先使用 EGO Lite；浏览器若移除 CSP/X-Frame-Options，则保留该差异并使用独立标准 Chromium 上下文完成安全断言，不能以改写过响应的浏览器行为判定产品安全。接口及存储校验使用 Node 脚本。
- 主动文件使用 HTML/XML MIME 或 HTML/SVG/XML 后缀的任一条件即受控。不会通过放宽 CORS、修改已有登录 Cookie、关闭 CSRF 或更改产品期望使测试通过。
- 若切换共享 storage 配置（`storage.fileDomain` / `downloadMode` / 端点），先保存 BSON 快照并以 revision CAS 修改和恢复，确认无其他任务变更；只改变本轮需要的字段，不回滚无关配置。
- 临时签名和 Cookie 只存私有夹具，不写报告。旧 JWT 由 dev 的签名配置为本轮对象签发，不能访问清单外文件。
- 完成后精确删除本轮文件及 alias/session、应用、账号和团队；恢复 storage 配置和本轮浏览器标记，保留脱敏证据。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础；未配置独立 `fileDomain`（同源）上传 HTML | 请求短链并验证响应头；在已登录浏览器中打开，确认触发下载而不内联渲染 HTML；普通 PNG/TXT 仍保持 `inline`。 |
| C2 | 基础；配置独立 `storage.fileDomain` 并命中独立域 | 打开 HTML 短链，点击计数按钮；验证内嵌脚本、外部脚本/样式/图片和外部 CORS API 请求；同时验证将 URL 域名改回主站域名（或伪造 `X-Forwarded-Host`）时退回 `attachment`。 |
| C3 | 异常；主站已登录，从独立域 HTML 尝试跨站攻击 | 从独立域 HTML 尝试读取 Cookie、localStorage、主站窗口 DOM；分别请求主站 API（含 `credentials=include`、简单请求和自定义头）；测试 HTML 表单访问主站。 |
| C4 | 边界；从主站页面打开独立域文件 | 检查新窗口 opener、尝试向原窗口 postMessage；再从主站 iframe 嵌入文件。记录原窗口消息计数和 iframe 内容是否执行。 |
| C5 | 边界；SVG 和 MIME/后缀冲突 | 真实上传 SVG，分别通过 MIME、文件名大小写及历史 metadata 类型错配检查同源 `attachment` 与独立域 `inline + sandbox`；GET 和 HEAD 头一致，错误签名拒绝访问。 |
| C6 | 兼容；本轮对象已存在 | 使用短链、旧 download JWT、旧 objectKey JWT、Pro 代理（`/api/proApi/system/file/download/...`）及 `/api/common/file/read/[filename]` 访问同一 HTML；核对正文、同源 `attachment` 与安全头。 |
| C7 | 边界；切换下载模式与历史图片记录 | `short-proxy` 与 `short-redirect` 分别读取 HTML、SVG、PNG、TXT；主动文件始终走代理执行同源下载/独立域沙箱策略；历史 SVG 图片经 App 与 Pro 图片入口同源返回 `attachment`、独立域返回隔离头，PNG 保留正常读取。 |

## 预期结果

公共断言：文件内容与上传字节一致；主动内容同源访问（及未配独立域、Host 回落主站）一律返回 `Content-Disposition: attachment` 且携带纵深隔离头；仅独立文件域名命中的主动内容返回 `inline` + `CSP sandbox`（允许脚本但不允许 same-origin 或弹窗逃逸）、`COOP: same-origin`、`frame-ancestors 'none'`、`Referrer-Policy: no-referrer`、`Cache-Control: private, no-store`。所有证据限定本轮资源，测试结束检查资源清理和配置恢复。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API + UI + storage | HTML/SVG 同源返回 `attachment` 与安全头，浏览器下载而不渲染；PNG/TXT 保持 `inline`。 | HTTP 响应头、浏览器下载行为、对象哈希。 |
| C2 | API + UI + storage | 独立域 HTML 脚本运行、按钮计数和外部资源请求成功；改 Host 回主站域名立刻退回 `attachment`。 | HTTP 响应、DOM 状态、资源服务日志、对象哈希。 |
| C3 | UI + API + DB | 主站存储/DOM 读取被拒绝；主站请求不能读到登录用户数据或以其身份修改；同一账号在正常主站页面仍能调用 API。 | 探针 DOM、浏览器网络记录和本轮团队/应用前后精确查询。 |
| C4 | UI | 文件 opener 为 null，原窗口未收到文件发送的消息；iframe 不执行主动文件。 | 浏览器状态、消息计数、探针资源日志。 |
| C5 | API + UI | SVG 同源强制下载、独立域脚本可运行且 Cookie/存储被隔离；冲突仍受控；GET/HEAD 一致，篡改签名被拒绝。 | SVG 状态、响应头与拒绝响应。 |
| C6 | API | 所有兼容入口在同源与独立域下行为一致；正文哈希无损。 | 各入口最终响应、正文哈希。 |
| C7 | API + storage + DB | HTML/SVG 两模式均 200 代理并按同源/独立域裁决 disposition；PNG/TXT 保留 200/302 行为；历史 SVG 与 PNG 符合预期；配置恢复。 | 模式配置 CAS、各响应及跳转哈希、恢复快照。 |
