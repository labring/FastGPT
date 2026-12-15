# 应用内单应用 MCP 发布规格

> 已实现。应用页的「MCP 发布」作为独立 OutLink 渠道（`PublishChannelEnum.mcp`）实现，存储于 `outlinks` 集合，仅绑定单个应用，与工作台全局 MCP（`mcp_keys`）分别管理。 [OutLink 仓储契约](../../../packages/dal/db/repos/outLink/repo.type.ts) · [OutLink OpenAPI](../../../packages/global/openapi/support/outLink/api.ts)

## 核心原则

1. **按发布渠道管理凭证**。应用内发布使用 OutLink 凭证，全局发布使用 `mcp_keys` 凭证。两者共用工具输入契约、身份解析和工作流运行逻辑。
2. **纯单应用 OutLink**：每条记录绑定当前 `appId`，以创建接口生成的 24 位 `shareId` 作为访问凭证。
3. **身份代理按链接配置**：持有接入地址即可访问。应用 Owner 或所属团队的 Owner 可开启 `app.authProxy`，允许调用方指定有当前应用读权限的团队成员。
4. **独立来源类别**：对话日志使用 `ChatSourceEnum.mcpPublish`，账单用量使用 `UsageSourceEnum.mcpPublish`，均与全局 MCP（`mcp`）分开统计。
5. **同时支持 Streamable HTTP 与 SSE**：主应用提供 `POST /api/mcp/outLink/[shareId]/mcp`（Streamable HTTP），独立 `mcp_server` 服务提供 `/outLink/:shareId/sse` 与 `/outLink/:shareId/messages`（SSE）。

## 数据模型与来源枚举

| 位置 | 变更 | 说明 |
| --- | --- | --- |
| `PublishChannelEnum`（[constant.ts](../../../packages/global/support/outLink/constant.ts)） | 新增 `mcp = 'mcp'` | OutLink 渠道类型 |
| `McpOutLinkAppSchema`（[type.ts](../../../packages/global/support/outLink/type.ts)） | `{ toolName: string, description: string, authProxy?: boolean }` | 存于 `outLink.app`，定义工具名、描述与身份代理偏好 |
| `ChatSourceEnum`（[constants.ts](../../../packages/global/core/chat/constants.ts)） | 新增 `mcpPublish = 'mcp_publish'` | 独立于全局 `ChatSourceEnum.mcp`，展示名「MCP 发布 / MCP publish」 |
| `UsageSourceEnum`（[constants.ts](../../../packages/global/support/wallet/usage/constants.ts)） | 新增 `mcpPublish = 'mcp_publish'` | 独立于全局 `UsageSourceEnum.mcp`，展示名「MCP 发布 / MCP publish」 |
| 渠道映射（[chat/utils.ts](../../../packages/global/core/chat/utils.ts)、[usage/tools.ts](../../../packages/global/support/wallet/usage/tools.ts)） | `PublishChannelEnum.mcp` → `mcpPublish` | 对话日志与账单用量统一归入新来源 |
| 日志渠道名反查（[entity.ts](../../../packages/service/core/chat/publishSource/entity.ts)） | `outLinkIds` 加入 `ChatSourceEnum.mcpPublish` | 日志表与导出通过 OutLink 仓储批量反查渠道名 |

OutLink 通用管理接口复用于 `PublishChannelEnum.mcp`：

- `GET /api/support/outLink/list?appId=...&type=mcp`：按应用查询单应用 MCP 发布列表。
- `POST /api/support/outLink/create` 校验应用类型和 `McpOutLinkAppSchema`。MCP 渠道与应用须属于调用方的会话团队，配置包含工具、代理与渠道限额。
- `PUT /api/support/outLink/update` 按字段更新 MCP 渠道的 `name`、`limit` 和 `app`。创建和更新均校验开启身份代理所需的应用 Owner 或团队 Owner 权限，并在团队发布渠道审计中记录开关状态。
- `DELETE /api/support/outLink/delete`、`GET /api/support/outLink/count`：直接复用并在 `count` 返回体中增加 `[PublishChannelEnum.mcp]`。

应用删除和成员离职交接通过 OutLink 仓储处理单应用 MCP 渠道。

## 应用页体验与配置

入口位于「应用 → 发布渠道 → 原生渠道 → MCP 发布」（侧栏带连接数角标），列表交互对齐免登录窗口（[Publish/Link/index.tsx](../../../projects/app/src/pageComponents/app/detail/Publish/Link/index.tsx)）：

- **列表列**包含名称、工具名、已用积分 / 最大积分、过期时间（商业版）、最后使用时间，以及开始使用、编辑和删除操作。每个应用的 MCP 链接数达到「每发布渠道数量上限」（默认 100）时，列表禁用新建按钮。创建接口按应用和渠道类型串行检查数量并写入，超限时拒绝创建。下调上限不影响已有链接的使用、编辑和删除。
- **新建 / 编辑弹窗**：
  - 左侧基本信息包含名称和身份代理（默认关闭）。商业版还显示过期时间、QPM 和最大积分。各发布渠道新建和编辑时，QPM 只接受正整数。历史 QPM 为 0 的链接按每分钟 100 次显示和限流，无需迁移。
  - 右侧 MCP 工具配置包含必填工具名和工具描述。新建时带出当前应用名和简介。
- **开始使用弹窗**：
  - 提供 Streamable HTTP Tab（`${baseUrl}/mcp/outLink/${shareId}/mcp`）与 SSE Tab（配置了 `feConfigs.mcpServerProxyEndpoint` 时显示，`${sseBaseUrl}/outLink/${shareId}/sse`），均展示接入 URL 与 `mcpServers` JSON 配置并支持一键复制。

## 协议端点与运行时链路

```mermaid
flowchart LR
  C1["MCP Client (Streamable HTTP)"] --> E1["POST /api/mcp/outLink/[shareId]/mcp"]
  C2["MCP Client (SSE)"] --> E2["mcp_server /outLink/:shareId/sse & messages"]
  E2 --> A1["GET /api/support/outLink/mcp/toolList"]
  E2 --> A2["POST /api/support/outLink/mcp/toolCall"]
  E1 --> S["service/support/outLink/mcp/runtime.ts"]
  A1 --> S
  A2 --> S
  S --> DB["OutLinkRepository (type='mcp') + AppRepository"]
  S --> WF["dispatchWorkFlow + finalizeChatRound + addOutLinkUsage"]
```

1. **资源与账号校验**。通过 OutLink 仓储按 `{ shareId, type: PublishChannelEnum.mcp }` 读取链接。通过团队与成员仓储确认发布者可用且未注销，再读取同团队、未删除且类型受支持的应用。
2. **`tools/list`** 读取应用的正式版本，复用 `nodeInputs2McpInputSchema` 或 `workflow2InputSchema`，返回由 `outLink.app.toolName` 和 `outLink.app.description` 命名和描述的工具。
3. **`tools/call`**：
   - 校验请求的 `toolName === outLink.app.toolName`。
   - 默认使用 `outLink.tmbId`。开启身份代理后，客户端可在 Streamable HTTP 的 `tools/call` 请求或 SSE 的建连请求中，通过 `x-fastgpt-auth-proxy-username` 或 `x-fastgpt-auth-proxy-tmb-id` 指定同团队成员。同时传递两项时，两项须指向同一成员。
   - 使用有效成员校验当前应用的读权限，运行身份和对话日志归属该成员。OutLink 依据发布时的资源授权运行（`hasVerifiedMember: false`）。
   - 按工具契约校验调用参数，再检查渠道限额和团队对话频次。商业版通过 `authOutLinkLimit` 检查过期时间、积分和 QPM。
   - 生成新 `chatId`，写入 `source: ChatSourceEnum.mcpPublish`、`publishSource: { type: ChatSourceEnum.mcpPublish, id: String(outLink._id) }`、`sourceName: outLink.name`，`usageSource: UsageSourceEnum.mcpPublish`。
   - 插件返回 JSON 字符串，对话应用拼接文本。MCP 返回前统一移除知识库引用标记。
   - 计算 `totalPoints` 并调用 `addOutLinkUsage({ shareId: outLink.shareId, totalPoints })` 更新已用积分和最后使用时间。

## 应用类型与权限

- 全局和应用内 MCP 共用 [McpPublishAppTypes](../../../packages/global/core/app/constants.ts)，支持 Agent、Agent V2（`AppTypeEnum.chatAgent`）、工作流和工作流工具。
- 管理权限沿用目标应用的 `ManagePermissionVal`。应用 Owner 或所属团队的 Owner 可以开启身份代理，拥有管理权限的成员可以关闭身份代理。

## 历史兼容

已有链接缺省 `app.authProxy` 时按关闭处理，无需数据迁移。旧记录中的 `showCite` 在列表中按关闭返回，运行时始终移除引用标记。使用 SSE 身份代理时，主应用与 `mcp_server` 需同时升级以转发身份请求头。

## 错误处理

- `shareId` 无效或团队、发布者不可用时，Streamable HTTP 返回 JSON-RPC `-32000`，SSE 转发接口返回业务错误。
- 链接过期、超出最大积分或触发 QPM 限流：`tools/call` 返回 `isError: true` 与对应提示信息。
- `toolName` 不匹配或目标应用已删除/类型不支持：拒绝执行，不写入对话也不累加积分。

## 实施清单

- [x] 扩展 `PublishChannelEnum`、`ChatSourceEnum`、`UsageSourceEnum`、`McpOutLinkAppSchema` 及 OutLink OpenAPI 契约。
- [x] 实现单应用 MCP 运行时、Streamable HTTP 端点、SSE 内部 API 及 `projects/mcp_server` SSE 路由。
- [x] 更新 OutLink 管理接口、计数与日志来源反查。
- [x] 实现应用内「MCP 发布」页面、编辑弹窗、接入弹窗及多语言文案。
- [x] 补充仓储/API/运行时测试并执行回归与类型检查。
