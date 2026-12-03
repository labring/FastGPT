# Plugin 知识库反向调用设计方案（一期：检索）

## 1. 背景与目标

在 FastGPT 插件（System Tool / Team Plugin）开发过程中，许多业务工具需要在执行阶段主动检索团队知识库（如文档问答增强、领域资料核验、多步骤检索汇总等）。此前插件仅支持文件上传、用户信息与 LLM 模型反向调用，尚未打通知识库检索能力。

本方案在一期为 FastGPT 与 FastGPT Plugin 建立统一、安全、可透明计费的**知识库反向检索机制**，与模型反向调用（[plugin-reverse-model-invocation.md](./plugin-reverse-model-invocation.md)）保持一致的架构与权限模型。

### 1.1 核心目标
1. **开发者体验与命名空间扩展**：在 Plugin 侧提供 `ctx.invoke.dataset.search(input)` 命名空间 API 与 `Datasets` Schema Helper（`z.array(z.string()).meta({ format: 'datasetIds' })`），为二期扩展 `dataset.list` / `dataset.write` / `dataset.update` 预留清晰结构。
2. **协议对齐与复用**：直接对齐 FastGPT 统一知识库检索服务（`DatasetSearchParamsSchema` / `DatasetSearchResultSchema` 与 `packages/service/core/dataset/search/service.ts`），复用现有召回、重排、问题优化与元数据过滤能力。
3. **多层鉴权与快照隔离**：
   - 宿主层与服务端双重校验插件 `dataset:read` 权限；
   - 运行时仅将当前工具显式绑定的、且命中应用发布资源快照的知识库 ID 签入 `invokeToken.authorizedDatasetIds`（不采信插件静态 Schema 默认值），避免分享链接 / Outlink 场景下越权访问应用创建者的其他知识库；
   - 未命中快照的知识库严格按运行成员执行知识库读 ACL 与集合级可读过滤。
4. **模型权限与透明计费**：仅声明 `dataset:read` 即可在检索中启用 `rerank` 与 `queryExtension`（未传 `modelId` 时按团队默认模型解析）；产生的 `embedding` / `rerank` / `queryExtension` / `queryExtensionEmbedding` 用量统一经 `onUsage` 实时结算到 `usageId`（`moduleName = toolName`）或独立 `UsageSourceEnum.plugin` 账单。
5. **UI 复用与数据结构桥接**：复用工作流画布 `SelectDatasetRender` 与 `DatasetSelectModal` + `DatasetCard`，补齐 `formRender` 在 Agent 工具配置弹窗中的知识库选择器支持；UI 与应用快照持久化保留 `SelectedDatasetType[]`，工具校验与运行边界归一化为 `string[]` 传给插件。

### 1.2 一期范围边界（Non-Goals）
- **不包含知识库/集合/数据的列举、详情查询或写操作（CRUD）**：留待后续迭代在 `ctx.invoke.dataset.*` 下扩展。
- **不包含图片检索（`query.imageKeys`）**：一期 `InvokeDatasetSearchBodySchema` 仅接受纯文本 `query.text`（上限 10000 字符，与 `DatasetSearchParamsSchema` 对齐），显式拒绝 `imageKeys`。
- **`selectDataset` 禁止 `agentGenerated`**：知识库绑定仅允许手动配置或工作流引用，不由 Agent 自动猜测生成。

---

## 2. 总体架构与调用链路

```mermaid
sequenceDiagram
    participant User as 用户 / Agent
    participant FastGPT as FastGPT 服务端 (Workflow / Agent)
    participant Host as 插件宿主 (PluginPod / RemoteDebug)
    participant Plugin as 插件进程 (Tool Handler)
    participant API as FastGPT /api/invoke/dataset/search
    participant DS as 统一检索服务 (dataset/search/service)

    User->>FastGPT: 执行工作流或调用 Agent 工具
    FastGPT->>FastGPT: 归一化 selectDataset 入参为 string[]
    FastGPT->>FastGPT: 收窄快照授权 authorizedDatasetIds 并签发 invokeToken
    FastGPT->>Host: 启动工具执行 (runToolStream)
    Host->>Plugin: IPC 调度工具 run 事件
    Plugin->>Plugin: ctx.invoke.dataset.search(input)
    Plugin->>Host: Channel request (method: "dataset.search", args)
    Host->>Host: 第一道防御: 校验插件权限包含 dataset:read
    Host->>API: POST /api/invoke/dataset/search (Bearer invokeToken)
    API->>API: 第二道防御: 校验 invokeToken 及 dataset:read 权限
    API->>API: parseApiInput 校验请求体 (InvokeDatasetSearchBodySchema)
    API->>DS: search(params, actor, createInvokeDatasetSearchRuntime)
    DS->>DS: 快照知识库走 DAL 校验团队与未删除; 非快照知识库走成员读 ACL 与集合过滤
    DS->>DS: 校验 embedding/rerank/queryExtension 模型可用性与权限
    DS->>DS: 限流 + 余额检查 -> 召回/重排/扩展 -> onUsage 实时结算 + 埋点
    DS-->>Plugin: 返回标准化 DatasetSearchResult (list + meta)
```

---

## 3. 详细设计

### 3.1 `fastgpt-plugin` 侧设计

1. **Schema Helper（`sdk/factory/src/schema-helpers.ts`）**：
   - 导出 `Datasets = z.array(z.string()).meta({ format: 'datasetIds' })`，在编译出的 JSON Schema 中生成 `type: "array", items: { type: "string" }, format: "datasetIds"`。
2. **SDK 客户端（`sdk/factory/src/invoke.client.ts`）**：
   - 暴露 `ctx.invoke.dataset.search(input)`，通过 `PluginRuntimeChannel` 发送 `method: 'dataset.search'` 请求并返回标准 `Result<InvokeDatasetSearchOutputType>`。
3. **Domain 端口与权限（`packages/domain/src/ports/invoke.port.ts`、`invoke-permission.ts`）**：
   - 新增 `'dataset.search'` 方法，映射至既有权限 `PluginPermissionEnum['dataset:read']`。
   - 定义 `InvokeDatasetSearchInputSchema` / `InvokeDatasetSearchOutputSchema`（不含 `query.imageKeys`，`query.text` 上限 10000 字符）。
4. **宿主代理与远程调试（`PluginPod`、`InvokeManager`、`RemoteDebugInvokeBridge`）**：
   - `PluginPod` 校验插件 Manifest 声明 `dataset:read` 后转发至 `InvokeManager.datasetSearch()`；
   - `InvokeManager` 与 CLI `RemoteDebugInvokeBridge` 统一请求 `POST /api/invoke/dataset/search`。

### 3.2 FastGPT 服务端设计

1. **OpenAPI 契约（`packages/global/openapi/plugin/invoke.ts`、`index.ts`）**：
   - 定义 `InvokeDatasetSearchBodySchema`（`z.object`，复用 `DatasetSearchParamsSchema.shape.{scope,retrieval,rerank,queryExtension,result}`，并将 `query` 收窄为纯文本 `text` 1..10000 字符且通过 `imageKeys: z.never().optional()` 显式拒绝图片检索，保持跨版本滚动升级兼容）。
   - 响应契约直接复用 `DatasetSearchResultSchema` / `DatasetSearchResult`，不定义重命名别名；同步将 `DatasetSearchResultSchema.meta.maxTokens` 调整为可选，在 `topk` 模式下省略无意义的 `Infinity`（`searchTest.ts` 兜底本次请求的 `maxTokens`）。
2. **HTTP 路由（`projects/app/src/pages/api/invoke/dataset/search.ts`）**：
   - 通过公共 `extractBearerToken` 提取 Bearer Token，`InvokeProcessor.getInstanceFromToken(token).getDatasetReadSession()` 校验 `dataset:read` 权限。
   - 使用 `parseApiInput` 校验请求体，调用 `searchDatasetForInvoke` 并以 `DatasetSearchResultSchema.parse` 输出响应。
3. **DAL 只读仓储（`packages/dal/db/repos/dataset/`、`packages/dal/db/repos/datasetCollection/`）**：
   - `DatasetSearchRepoToken`（`findActiveSearchTargetById`）：按 `datasetId + teamId + deleteTime: null` 查询未删除知识库检索目标，仓储内拦截非法 `ObjectId` 返回 `null`，不向业务层暴露驱动异常。
   - `DatasetCollectionSearchRepoToken`（`findNonFolderIdsByDatasetIds`）：混合目标检索时查询快照知识库下所有非目录集合 ID，用于与非快照知识库的可读集合取并集。
4. **反向调用检索应用服务（`projects/app/src/service/core/dataset/invokeSearch.ts`）**：
   - `createInvokeDatasetSearchRuntime` 组合 `createDatasetSearchRuntime`（复用 `images`、`recall` 与非快照知识库的默认成员权限逻辑）：
     - 命中 `authorizedDatasetIds` 的知识库：通过 DAL 校验存在、未删除及团队归属，跳过成员级 Dataset / Collection / Embedding 模型 ACL；
     - 未命中 `authorizedDatasetIds` 的知识库：严格回退到运行成员的读 ACL、集合级过滤与模型 `use` 权限校验；
     - 混合场景（同时包含快照与非快照知识库）：对快照知识库的非目录集合取并集，防止受限集合过滤误伤快照知识库召回；
     - `capabilities.metadataFilter` 按 `Boolean(isProVersion())` 门控；
     - `beforeSearch` 执行团队聊天频控与余额检查；
     - `onUsage` 在存在 `usageId` 时通过 `pushChatItemUsage` 将全部阶段用量记入当前对话账单（`moduleName = toolName`），否则（非 debug 工具）创建独立 `UsageSourceEnum.plugin` 账单；
     - `onSearched` 调用 `pushTrack.datasetSearch` 上报检索埋点。
5. **快照收窄与运行边界归一化（`packages/service/support/invoke/invoke.ts`、`runTool.ts`、`agent/sub/tool/index.ts`）**：
   - `prepareSystemToolInvoke` 统一执行工具入参归一化（将 `selectDataset` 字段由 `SelectedDatasetType[]` 归一化为去重 `string[]`）、未填可选字段清理与 `invokeToken` 签发：
     - 仅在插件声明 `dataset:read` 且存在同团队工作流资源快照时，从工具 `inputSchema` 的 `selectDataset` 字段提取本次运行显式传入的知识库 ID（经 `normalizeEntityId` 规范化，不采信 Schema 静态 `defaultValue`）并与 `resourceMap` 取交集，签入 `authorizedDatasetIds`；
     - 同时允许 `model:invoke` 与 `dataset:read` 权限的工具提取显式绑定的 `selectLLMModel` 快照授权，使仅声明 `dataset:read` 的检索工具也能为 `queryExtension.modelId` 沿用应用发布者授权，而无需额外申请 `model:invoke`。
6. **资源提取与 UI 适配**：
   - `jsonSchema2NodeInput` 将 `type: "array", items: { type: "string" }, format: "datasetIds"` 映射为 `FlowNodeInputTypeEnum.selectDataset`（且不可 `agentGenerated`）。
   - `packages/service/core/app/resource/service.ts` 与 `utils.ts` 同步提取与回填 Agent `selectedTools[*].config` 与工作流工具节点中的 `selectDataset` 资源引用。
   - `formRender` 在无 `datasetOptions`（工具配置弹窗）时复用 `DatasetSelectModal` + `DatasetCard`，保留原有对话变量下拉多选行为。

---

## 4. 兼容性与后续演进

- **向后兼容**：`InvokeSessionSchema` 新增可选字段 `authorizedDatasetIds`，旧版 `invokeToken` 无需迁移即可继续解码。
- **后续演进方向**：
  - 二期在 `ctx.invoke.dataset.*` 命名空间下扩展 `list` / `detail` / `write` 等能力；
  - 若未来需要支持图片检索，可在补齐插件侧临时文件上传与团队 S3 key 归属校验后开放 `query.imageKeys`。
