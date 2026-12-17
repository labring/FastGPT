# FastGPT 第三方知识库（`externalDataset`）跨仓联合开发技术设计文档

> **状态**：待开发（OD-1 / OD-2 已拍板，可直接按本文档一次性推进全链路开发）  
> **涉及仓库**：`fastgpt-plugin`（运行时 & SDK） · `fastgpt-official-plugins`（官方插件包） · `FastGPT`（主仓社区版） · `fastgpt-pro`（按需商业钩子）  
> **参考先例**：`moderation` 内容审查插件接入方案（`.agents/design/plugin/moderation-plugin-integration.md`）

---

## 1. 背景、已拍板决策与核心不变量

### 1.1 目标与 v1 范围边界

通过 `fastgpt-plugin` 标准协议为 FastGPT 引入**只读第三方知识库（`externalDataset`）**，让企业无需数据迁移即可在搜索测试、简易应用/Agent、工作流和公开检索 API 中直接召回外部知识库（第一批支持 **Dify、RAGFlow、MaxKB** 及通用 **Custom HTTP**）。

| 维度 | v1 纳入范围（In Scope） | v1 明确非目标（Out of Scope） |
| --- | --- | --- |
| **核心能力** | 只读检索（Read-only Search）；保留上层可选 Query Extension 文本改写。 | 文档上传/解析/分块、向量/全文索引构建、FastGPT 侧 Rerank。 |
| **实体与权限** | 作为 FastGPT 一等公民 `Dataset` 落库（`datasets` 集合，`type = 'externalDataset'`），复用目录树、ACL 权限、选库与全部检索入口。 | 集合管理、分块增删改、同步入库型外部数据源（留给未来 `datasetSource` 插件类型）。 |
| **插件形态** | **按平台独立插件包**（`dify` / `ragflow` / `maxkb` / `custom-http`），统一走 `fastgpt-plugin` 协议。 | 在 `FastGPT` 主仓内维护第二套原生 HTTP 外部知识库客户端；单插件大杂烩聚合多平台。 |
| **安装治理** | 系统管理员安装与启停（同步支持 Marketplace），所有团队建库时可选。 | v1 不做团队级自定义插件上传（保持数据结构兼容 `team_installed_plugins`）。 |

### 1.2 已拍板关键决策（含 OD-1 / OD-2）

1. **统一命名 1:1 对齐**：
   - `FastGPT` 主仓：`DatasetTypeEnum.externalDataset = 'externalDataset'`
   - `fastgpt-plugin`：`PluginTypeEnum.externalDataset = 'externalDataset'`（与 `tool`、`moderation` 并列）
2. **OD-1（多库混合检索）→ 方案 B（v1 禁止混选）**：
   - 同一次检索目标只能**全为原生库**，或**仅选单个 `externalDataset`**。
   - 前后端统一强校验（选库器互斥置灰 + 服务端 4 大入口统一拦截抛 `UserConfigError`）。
3. **OD-2（插件运行时事件范围）→ `['search', 'validate', 'listDatasets']`（协议全集 + 插件按需实现）**：
   - `search`：**必填**，所有 `externalDataset` 插件必须实现。
   - `validate`：**可选**，用于验证连接与凭证可用性；未实现时前端隐藏「测试连接」按钮。
   - `listDatasets`：**可选**，用于多库平台拉取远端知识库列表；插件声明支持时前端走「填凭证 → 下拉选远端库」两步式建库，未声明时走一步式建库。
4. **单层 `secretSchema` 与 `remoteDatasetId` 解耦**：
   - 插件仅声明单层扁平 `secretSchema`（存放连接凭证与适配器级参数，复用 `jsonSchema2SecretInput` 与 `systemTool/secrets.ts` 按 `isSecret` 加密脱敏）。
   - 远端知识库标识抽为标准顶层字段 `externalDatasetConfig.remoteDatasetId`（及展示用 `remoteDatasetName`），避免与两步式 `listDatasets` 的 `secretSchema` 必填校验冲突。

### 1.3 核心不变量（编码与 Code Review 红线）

- **类型隔离不串类**：`listTools` / `listModerationPlugins` / `listExternalDatasetPlugins` 必须严格按 `type` 过滤，第三方知识库插件绝不能泄漏到工作流工具列表或审查列表。
- **过滤条件严格拒绝**：调用方传入非空 `filter` 但目标插件 `inputSchema` 未声明 `filter` 时，必须抛 `UserConfigError`，**绝不静默忽略过滤条件导致召回范围扩大**。
- **严禁伪造分数**：上游未返回 `score` 时保持分数为空（`score: []`），绝不编造虚假相似度。
- **超时与 Fail-Fast**：外部检索默认超时 **30s**（`AbortSignal.timeout(30_000)`），超时、网络异常、插件停用或上游错误必须明确报错，绝不静默降级返回空数组。
- **下线不级联删除**：管理员停用/卸载插件时仅提示当前引用的知识库数量，**绝不级联删除用户 Dataset**；UI 标为不可用，运行时检索直接 Fail-Fast。
- **只读实体后端兜底**：所有写入类 Dataset API（集合创建、导入、预签名上传、导出、重建索引）必须在服务端显式拒绝 `externalDataset`。
- **密钥零明文回传**：`secrets` 入库加密，所有读接口只返回脱敏占位；编辑更新时未修改的密文字段保留原密文，绝不被占位符覆盖；日志严禁打印 `secrets` 与检索正文。

### 1.4 端到端业务验收场景

> **验收主链路**：管理员在后台插件市场安装并启用 `dify` 插件 → 团队成员在知识库页点击「新建第三方知识库」→ 选择 Dify 插件，输入 `baseUrl` 与 `apiKey`，点击「测试连接」通过 → 自动拉取 Dify 远端知识库列表并选中目标库保存 → 刷新详情页仅见「配置」与「搜索测试」，输入问题可正常召回并按 `maxTokens` 截断 → 将该知识库绑定到简易应用与工作流「知识库搜索」节点（确认选库器已禁用其他知识库）→ 发起对话，回复中的引用角标点击弹出只读分块预览并展示来源名与元数据（有 `sourceUrl` 可安全跳转）→ 管理员尝试停用 Dify 插件时看到「有 1 个知识库引用」提醒，强行停用后知识库未被删除、详情页显示不可用且发起检索立即报错而非返回空结果。

---

## 2. 三仓联合开发模式与本地联调手册

### 2.1 三仓依赖拓扑

```mermaid
flowchart LR
    P["1. fastgpt-plugin<br/>(Runtime Server + @fastgpt-plugin/sdk-client)"]
    O["2. fastgpt-official-plugins<br/>(dify / ragflow / maxkb / custom-http 插件包)"]
    F["3. FastGPT 主仓<br/>(DAL / Search / API / Web UI)"]

    P -->|"发布/本地 link SDK 类型与客户端"| F
    P -->|"打包/运行规范 & 调试运行时"| O
    O -->|"上传 .pkg 或本地加载到 Runtime"| P
    F <-->|"HTTP (PLUGIN_BASE_URL + PLUGIN_TOKEN)"| P
```

### 2.2 本地联调实操步骤

> ⚠️ **注意本地目录检查**：当前本机 `/Users/xxyyh/Desktop/fastgpt_project/fastgpt-plugin` 为 2025 年 7 月的旧版（`bun` + `modules/tool`），而 FastGPT 主仓已依赖新版 `@fastgpt-plugin/sdk-client`（`pnpm-workspace.yaml` 当前为 `1.2.0-beta.4`，最新结构包含 `sdk/client`、`packages/domain`、`apps/server`、`apps/cli`）。开始开发前请先拉取最新的 `fastgpt-plugin` 和 `fastgpt-official-plugins` 仓库。

1. **Step 1：在 `fastgpt-plugin` 仓开发并构建 SDK**
   - 完成 `externalDataset` 领域模型、服务端路由和 `sdk/client` 方法及 Zod Schema 导出。
   - 在 `fastgpt-plugin` 根目录构建 `sdk/client` 并启动本地插件服务（默认监听如 `http://localhost:3003`）。
   - **关键踩坑（已由 `moderation` 验证）**：`fastgpt-plugin` 与 `FastGPT` 的 **`zod` 版本必须完全一致**（当前 FastGPT catalog 为 `4.1.12`），否则跨包 Zod Schema 会报 `Type '3' is not assignable to type '1'` 类型冲突。
2. **Step 2：在 `FastGPT` 主仓本地关联 `sdk/client`**
   - 联调期间在 `FastGPT` 的 `pnpm-workspace.yaml` 或 `packages/global/package.json` 中临时通过 `file:/abs/path/to/fastgpt-plugin/sdk/client` 链接本地 SDK，执行 `pnpm install`。
   - **提交前务必改回正式发布的 npm 版本号**，严禁把本机绝对路径提交进仓库。
   - 在 `FastGPT` 的 `.env.local` 中配置：
     ```env
     PLUGIN_BASE_URL=http://localhost:3003
     PLUGIN_TOKEN=<与 fastgpt-plugin 一致的 token>
     ```
3. **Step 3：在 `fastgpt-official-plugins` 仓开发并打包测试插件**
   - 实现 `dify`、`ragflow`、`maxkb`、`custom-http` 四个插件包并构建产出 `.pkg` 包（或通过 `fastgpt-plugin` 本地插件目录热加载）。
   - 通过 FastGPT 管理后台的「上传插件包（`/api/core/plugin/admin/pkg/upload` + `confirm`）」上传安装到本地 `fastgpt-plugin` 实例，即可全链路端到端联调。

---

## 3. 第三方知识库平台 API 调研与适配规范

### 3.1 能力与协议总览矩阵

| 平台 | 是否有检索 API | 是否有列表 API | 鉴权方式 | `validate` | `listDatasets` | `search` 支持的标准参数 |
| --- | :---: | :---: | --- | :---: | :---: | --- |
| **Dify** | ✅ 原生 | ✅ 原生 | `Authorization: Bearer <Dataset-API-Key>` | ✅ | ✅ | `query`, `topK`, `scoreThreshold` |
| **RAGFlow** | ✅ 原生 | ✅ 原生 | `Authorization: Bearer <API-Key>` | ✅ | ✅ | `query`, `topK`, `scoreThreshold` |
| **MaxKB** | ✅ 原生（Hit Test） | ✅ 原生（管理 API） | `Authorization: Bearer <API-Key / Token>` | ✅ | ✅ | `query`, `topK`, `scoreThreshold` |
| **Custom HTTP** | ✅ 按标准 REST | ❌ 不要求 | 自定义 Header / Bearer Token | ⚠️ 可选 | ❌ | `query`, `topK`, `maxTokens`, `scoreThreshold`, `filter`, `imageUrls`（按配置声明） |

> 结论：**Dify、RAGFlow、MaxKB 三个平台均具备完整的外部检索 API 与知识库列表 API**，均可完整接入 `['search', 'validate', 'listDatasets']`。

---

### 3.2 Dify 适配器详细映射（`pluginId: 'dify-dataset'`）

- **认证 Header**：`Authorization: Bearer ${secrets.apiKey}`
- **`secretSchema` 字段**：
  - `baseUrl`（string，必填，如 `https://api.dify.ai/v1` 或自部署地址，适配器自动去除末尾 `/`）
  - `apiKey`（string，必填，`isSecret: true`，Dify 知识库 Dataset API Key）
  - `searchMethod`（string enum，可选，默认 `semantic_search`，可选：`semantic_search` / `full_text_search` / `hybrid_search` / `keyword_search`）
  - `rerankingEnable`（boolean，可选，默认 `false`，控制是否在 Dify 侧开启重排）
- **`validate` 实现**：`GET ${baseUrl}/datasets?page=1&limit=1`，HTTP 200 且返回含 `data` 数组即通过；401/403 明确报鉴权失败。
- **`listDatasets` 实现**：
  - 请求：`GET ${baseUrl}/datasets?page=${page}&limit=${pageSize}&keyword=${keyword}`
  - 映射：`res.data[]` → `{ id: item.id, name: item.name, description: item.description ?? '' }`，`hasMore: Boolean(res.has_more)`。
- **`search` 实现**：
  - 请求：`POST ${baseUrl}/datasets/${remoteDatasetId}/retrieve`
    ```json
    {
      "query": "<params.query>",
      "retrieval_model": {
        "search_method": "<secrets.searchMethod || 'semantic_search'>",
        "reranking_enable": "<Boolean(secrets.rerankingEnable)>",
        "top_k": "<params.topK ?? 10>",
        "score_threshold_enabled": "<params.scoreThreshold !== undefined>",
        "score_threshold": "<params.scoreThreshold ?? null>"
      }
    }
    ```
  - 响应映射（`res.records[]` → `ExternalDatasetChunk[]`）：
    - `id`: `record.segment.id`
    - `content`: `record.segment.content`（若有 `record.segment.answer` 非空可拼为 `Q/A` 或放入 `metadata.answer`）
    - `sourceName`: `record.segment.document?.name`
    - `chunkIndex`: `record.segment.position`
    - `score`: `typeof record.score === 'number' ? record.score : undefined`
    - `metadata`: `{ documentId: record.segment.document_id, keywords: record.segment.keywords, dataSourceType: record.segment.document?.data_source_type }`

---

### 3.3 RAGFlow 适配器详细映射（`pluginId: 'ragflow-dataset'`）

- **认证 Header**：`Authorization: Bearer ${secrets.apiKey}`
- **`secretSchema` 字段**：
  - `baseUrl`（string，必填，如 `http://ragflow.example.com`，自动拼接 `/api/v1` 或兼容用户已带 `/api/v1`）
  - `apiKey`（string，必填，`isSecret: true`）
  - `vectorSimilarityWeight`（number，可选，0~1，默认 `0.3`）
  - `keyword`（boolean，可选，默认 `false`）
- **`validate` 实现**：`GET ${baseUrl}/api/v1/datasets?page=1&page_size=1`，检查 HTTP 200 且 `body.code === 0`。
- **`listDatasets` 实现**：
  - 请求：`GET ${baseUrl}/api/v1/datasets?page=${page}&page_size=${pageSize}&name=${keyword}`
  - 映射：`res.data[]` → `{ id: item.id, name: item.name, description: item.description ?? '' }`，`hasMore: res.data.length >= pageSize`。
- **`search` 实现**：
  - 请求：`POST ${baseUrl}/api/v1/retrieval`
    ```json
    {
      "question": "<params.query>",
      "dataset_ids": ["<remoteDatasetId>"],
      "page": 1,
      "page_size": "<params.topK ?? 10>",
      "top_k": 1024,
      "similarity_threshold": "<params.scoreThreshold ?? 0.2>",
      "vector_similarity_weight": "<secrets.vectorSimilarityWeight ?? 0.3>",
      "keyword": "<Boolean(secrets.keyword)>"
    }
    ```
  - 错误检查：RAGFlow 业务错误常返回 HTTP 200 但 `body.code !== 0`，必须校验 `body.code === 0`，否则抛出 `body.message`。
  - 响应映射（`res.data.chunks[]` → `ExternalDatasetChunk[]`）：
    - `id`: `chunk.id`
    - `content`: `chunk.content`
    - `sourceName`: `chunk.document_keyword`
    - `score`: `typeof chunk.similarity === 'number' ? chunk.similarity : undefined`
    - `metadata`: `{ documentId: chunk.document_id, kbId: chunk.kb_id, vectorSimilarity: chunk.vector_similarity, termSimilarity: chunk.term_similarity, importantKeywords: chunk.important_keywords }`

---

### 3.4 MaxKB 适配器详细映射（`pluginId: 'maxkb-dataset'`）

> ⚠️ **版本差异注意点**：MaxKB 在 v1 与 v2 之间存在 API 路由变化：
> - **v2**：`/admin/api/workspace/{workspace_id}/knowledge`（列表）与 `POST /admin/api/knowledge/{workspace_id}/{knowledge_id}/hit_test/`（命中测试）
> - **v1**：`/api/dataset`（列表）与 `GET/POST /api/dataset/{dataset_id}/hit_test`（命中测试）
>
> 建议在 `secretSchema` 中提供 `apiVersion`（默认 `v2`，可选 `v1`）与 `workspaceId`（默认 `default`），开发联调时对照实际部署实例的 Swagger 文档（`http://<host>/admin/api-doc/`）做一次字段核验。

- **认证 Header**：`Authorization: Bearer ${secrets.apiKey}`（部分旧版如使用 `Authorization: ${apiKey}` 无前缀时可由 `authHeaderPrefix` 或版本分支兼容）
- **`secretSchema` 字段**：
  - `baseUrl`（string，必填，如 `http://maxkb.example.com:8080`）
  - `apiKey`（string，必填，`isSecret: true`）
  - `apiVersion`（string enum，可选，默认 `v2`，可选 `v2` / `v1`）
  - `workspaceId`（string，可选，默认 `default`，v2 使用）
  - `searchMode`（string enum，可选，默认 `embedding`，可选 `embedding` / `keywords` / `blend`）
- **`validate` 实现**：调用对应版本的知识库列表接口（取 1 条），校验 HTTP 200 且 `body.code === 200`。
- **`listDatasets` 实现**：
  - v2：`GET ${baseUrl}/admin/api/workspace/${workspaceId}/knowledge`（带分页参数 `current_page` / `page_size` 或列表接口，按 Swagger 确认）
  - 映射：`res.data`（数组或 `res.data.records`）→ `{ id: item.id, name: item.name, description: item.desc ?? '' }`
- **`search` 实现**：
  - v2 请求：`POST ${baseUrl}/admin/api/knowledge/${workspaceId}/${remoteDatasetId}/hit_test/`
    ```json
    {
      "query_text": "<params.query>",
      "top_number": "<params.topK ?? 10>",
      "similarity": "<params.scoreThreshold ?? 0.6>",
      "search_mode": "<secrets.searchMode || 'embedding'>"
    }
    ```
  - 响应映射（`res.data[]` → `ExternalDatasetChunk[]`）：
    - `id`: `item.id`
    - `title`: `item.title`
    - `content`: `item.paragraph ?? item.content ?? ''`（若 `item.title` 存在且未包含在正文里，保留到 `title` 字段）
    - `sourceName`: `item.document_name`
    - `score`: `typeof item.similarity === 'number' ? item.similarity : undefined`
    - `metadata`: `{ documentId: item.document_id, datasetId: item.dataset_id ?? item.kb_id, comprehensiveScore: item.comprehensive_score }`

---

### 3.5 通用 Custom HTTP 适配器（`pluginId: 'custom-http-dataset'`）

供企业对接任意自研知识库，遵循 FastGPT 标准 External Dataset REST 契约：
- **`supportedEvents`**：`['search', 'validate']`（不声明 `listDatasets`，前端自动走一步式表单）
- **`secretSchema` 字段**：
  - `endpoint`（string，必填，检索 POST URL）
  - `validateEndpoint`（string，可选，健康/鉴权校验 GET URL；未填时 `validate` 返回提示或发轻量探测）
  - `authHeaderName`（string，可选，默认 `Authorization`）
  - `authHeaderValue`（string，可选，`isSecret: true`，如 `Bearer xxx`）
  - `extraHeadersJson`（string，可选，自定义附加 JSON Header）
- **标准请求体**（`POST ${endpoint}`）：
  ```json
  {
    "query": "用户问题",
    "topK": 10,
    "maxTokens": 3000,
    "scoreThreshold": 0.5,
    "filter": {},
    "imageUrls": []
  }
  ```
- **标准响应体**：严格校验为 `{ chunks: ExternalDatasetChunk[], requestId?: string }`。

---

## 4. `fastgpt-plugin` 仓详细设计（底座与 SDK）

### 4.1 枚举与运行时事件定义（`packages/domain`）

1. **`PluginTypeEnum` / `PluginTypeSchema`**：新增 `externalDataset = 'externalDataset'`。
2. **`PluginTypeEventNames`**：
   ```ts
   externalDataset: ['search', 'validate', 'listDatasets'] as const
   ```
   运行时加载插件时校验：`search` 为必填导出事件，`validate` / `listDatasets` 为可选导出事件，并计算 `supportedEvents: ('search' | 'validate' | 'listDatasets')[]` 挂在插件元数据上。

### 4.2 标准 Zod Schema 与类型（`packages/domain/src/value-objects/externalDataset.vo.ts`）

> 务必在 `sdk/client/src/index.ts` **同时导出 Zod Schema 与 TypeScript 类型**，供 FastGPT 路由层直接用于 `parseApiInput` 与响应校验（吸取 `moderation` 接入时的经验）。

```ts
// 1. 标准检索入参（所有字段受插件 inputSchema 能力门禁约束）
export const ExternalDatasetSearchInputSchema = z.object({
  query: z.string().min(1),
  topK: z.number().int().positive().max(200).optional(),
  maxTokens: z.number().int().positive().optional(),
  scoreThreshold: z.number().min(0).max(1).optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
  imageUrls: z.array(z.string().url()).optional()
});

// 2. 归一化分块与响应
export const ExternalDatasetChunkSchema = z.object({
  id: z.string().optional(),
  content: z.string(),
  title: z.string().optional(),
  sourceName: z.string().optional(),
  sourceUrl: z.string().optional(),
  score: z.number().optional(),
  chunkIndex: z.number().int().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export const ExternalDatasetSearchResultSchema = z.object({
  chunks: z.array(ExternalDatasetChunkSchema),
  requestId: z.string().optional()
});

// 3. 连通性校验
export const ExternalDatasetValidateResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().optional()
});

// 4. 远端知识库列表
export const ExternalDatasetListDatasetsInputSchema = z.object({
  keyword: z.string().optional(),
  page: z.number().int().positive().optional(),
  pageSize: z.number().int().positive().max(100).optional()
});

export const ExternalDatasetRemoteItemSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional()
});

export const ExternalDatasetListDatasetsResultSchema = z.object({
  datasets: z.array(ExternalDatasetRemoteItemSchema),
  hasMore: z.boolean().optional()
});

// 5. 插件详情（GET /external-dataset 返回）
export const ExternalDatasetDetailSchema = z.object({
  pluginId: z.string(),
  version: z.string(),
  source: z.string(),
  name: I18nStringSchema,
  description: I18nStringSchema.optional(),
  avatar: z.string().optional(),
  secretSchema: z.record(z.string(), z.unknown()),
  inputSchema: z.record(z.string(), z.unknown()),
  supportedEvents: z.array(z.enum(['search', 'validate', 'listDatasets']))
});
```

### 4.3 HTTP 接口与 `FastGPTPluginClient` 方法

| HTTP Endpoint | `FastGPTPluginClient` 方法 | 请求体关键字段 | 说明 |
| --- | --- | --- | --- |
| `GET /plugins?types=externalDataset` | `listPlugins({ types: ['externalDataset'] })` | `types`, `includeDisabled`, `sources` | 列表发现（与 `tool`/`moderation` 严格隔离） |
| `GET /external-dataset` | `getExternalDataset(params)` | `pluginId`, `version?`, `source?`, `fallbackLatestVersion?`, `includeDisabled?` | 获取详情（含 `secretSchema` / `inputSchema` / `supportedEvents`） |
| `POST /external-dataset/search` | `searchExternalDataset(params, { signal })` | `pluginId`, `version?`, `source?`, `remoteDatasetId?`, `secrets`, `systemVar`, `input` | 同步检索，支持 `AbortSignal` 超时取消 |
| `POST /external-dataset/validate` | `validateExternalDataset(params, { signal })` | `pluginId`, `version?`, `source?`, `remoteDatasetId?`, `secrets`, `systemVar` | 连通性与凭证校验 |
| `POST /external-dataset/list-datasets` | `listExternalDatasets(params, { signal })` | `pluginId`, `version?`, `source?`, `secrets`, `systemVar`, `input?` | 拉取远端知识库下拉列表 |

---

## 5. `fastgpt-official-plugins` 仓详细设计

### 5.1 公共工具模块（抽复用，保持每个插件极薄）

在共享工具目录中抽离 `externalDatasetHelper.ts`：
- `createHttpClient({ baseUrl, headers, timeoutMs })`：统一处理 URL 拼接、Bearer/自定义 Header、AbortSignal 超时与 HTTP 4xx/5xx 错误归一化（区分 401/403 鉴权错误、404 远端库不存在、5xx 上游异常、超时错误）。
- `normalizeChunks(rawList, mapper)`：过滤空 `content`、校验 `score` 为有限数字（非法值丢弃不伪造）、清洗 `sourceUrl`（仅保留 `http://` / `https://`）。

### 5.2 第一批 4 个独立插件包目录

```text
plugins/external-dataset/
├── dify/            # manifest + search / validate / listDatasets
├── ragflow/         # manifest + search / validate / listDatasets
├── maxkb/           # manifest + search / validate / listDatasets
└── custom-http/     # manifest + search / validate
```

每个插件严格声明自己实际支持的 `inputSchema` 属性子集：
- `dify` / `ragflow` / `maxkb`：`inputSchema.properties` 仅声明 `{ query, topK, scoreThreshold }`（不声明 `filter` / `imageUrls`，因此 FastGPT 侧自动裁剪 UI 并在传 `filter` 时严格拒绝）。
- `custom-http`：默认声明 `{ query, topK, maxTokens, scoreThreshold, filter, imageUrls }`（或由标准协议完整透传）。

---

## 6. `FastGPT` 主仓详细设计

### 6.1 全局类型与 DAL 仓储层

1. **`packages/global/core/dataset/constants.ts`**：
   - `DatasetTypeEnum` 新增 `externalDataset = 'externalDataset'`。
   - `DatasetTypeMap` 新增 `[DatasetTypeEnum.externalDataset]`（图标、名称 i18n key `dataset:external_dataset`）。
2. **`packages/global/core/dataset/type.ts`**：
   ```ts
   export const ExternalDatasetConfigSchema = z.object({
     pluginId: z.string().min(1),
     source: z.string().optional(), // 默认 'system'
     remoteDatasetId: z.string().optional(),
     remoteDatasetName: z.string().optional(),
     secrets: z.record(z.string(), z.any()).optional() // 入库为加密密文，接口返回为脱敏结构
   });
   export type ExternalDatasetConfigType = z.infer<typeof ExternalDatasetConfigSchema>;
   ```
   - `DatasetSchemaType` / `DatasetEntityType` / `DatasetItemType` 新增 `externalDatasetConfig?: ExternalDatasetConfigType`。
   - `SearchDataResponseItemType` / `SearchDataResponseQuoteListItemType` 新增可选字段：`sourceUrl?: string`、`isExternalDataset?: boolean`、`metadata?: Record<string, unknown>`（确保聊天记录持久化 `quoteList` 时，对 `isExternalDataset: true` 的条目保留只读预览所需的 `q`、`sourceName`、`sourceUrl`、`metadata`）。
3. **DAL 层（`packages/dal/db/repos/dataset/`）**：
   - `mongo/schema.ts`：`DatasetMongoDoc` 与 `DatasetMongoSchema` 新增 `externalDatasetConfig` 字段；新增托管索引：
     - 名称：`fg_datasets_external_plugin_id`（符合 `fg_<table_short>_<purpose>` <= 63 字节规范）
     - 键：`{ 'externalDatasetConfig.pluginId': 1 }`（sparse，支持管理员卸载/停用插件时快速统计引用数）。
   - `repo.type.ts` / `mongo/repo.ts`：新增 `countByExternalPluginId(pluginId: string): Promise<number>`；更新 `create` / `updateById` 投影与写入字段。
   - `packages/service/core/dataset/mongo/datasetTransfer.ts`：透传 `externalDatasetConfig`。

### 6.2 Plugin Client 封装与配置安全（对齐 `moderation`）

1. **新增 `packages/service/thirdProvider/fastgptPlugin/externalDataset.ts`**：
   - `listExternalDatasetPlugins({ lang, includeDisabled })`：调用 `listPlugins({ types: ['externalDataset'] })` 并二次 `.filter(p => p.type === 'externalDataset')`。
   - `getExternalDatasetPluginDetail({ pluginId, version, source, lang, fallbackLatestVersion, includeDisabled })`。
   - `searchExternalDataset(params, { signal })`。
   - `validateExternalDataset(params, { signal })`。
   - `listRemoteExternalDatasets(params, { signal })`。
2. **新增 `packages/service/core/dataset/externalDataset/config.ts`**：
   - 复用 `packages/service/core/plugin/moderation/utils.ts`（或 `systemTool/secrets.ts`）的加密、脱敏、编辑态保留未改密文逻辑（按 `secretSchema` 中 `isSecret` 标记处理）。
   - 提供纯函数：`encryptExternalDatasetSecrets`、`decryptExternalDatasetSecrets`、`maskExternalDatasetSecrets`，加解密函数支持依赖注入方便单元测试。
3. **插件隔离验证**：
   - 确认 `packages/service/core/app/tool/systemTool/systemTool.repo.ts` 不会返回 `externalDataset` 插件。
   - 确认 `packages/service/core/plugin/moderation/service.ts` 不会返回 `externalDataset` 插件。

### 6.3 管理员安装、Marketplace 与下线保护

- **Marketplace & 安装链路**：
  - 检查 `projects/marketplace/` 及主仓 `projects/app/src/pages/api/core/plugin/admin/{installWithUrl,pkg/upload,pkg/confirm}.ts`，在允许的插件类型白名单中加入 `'externalDataset'`（与 `'tool' | 'moderation'` 并列）。
- **下线保护**：
  - 停用/卸载插件接口及管理端弹窗调用 `datasetRepo.countByExternalPluginId(pluginId)`：
    - 若 `count > 0`，向管理员返回引用数量用于二次确认提示；
    - 确认停用/卸载后**绝不删除或清空**任何 `Dataset` 记录；
    - 知识库详情接口实时探测 `getExternalDatasetPluginDetail`，若插件已停用/缺失，返回 `externalPluginStatus: { available: false, reason }`，UI 顶部展示不可用横幅；检索运行时直接 Fail-Fast 报错。

### 6.4 Dataset CRUD 与服务端只读拦截

1. **`projects/app/src/pages/api/core/dataset/create.ts`**：
   - 当 `type === DatasetTypeEnum.externalDataset`：
     - 跳过 `vectorModel` / `agentModel` / `vlmModel` 校验与默认模型填充；拒绝传入 `audioModelId` / `videoModelId`。
     - 必填 `externalDatasetConfig.pluginId`；拉取已激活插件详情，若插件未安装或已停用报错。
     - 若插件 `supportedEvents` 包含 `'listDatasets'`，校验 `remoteDatasetId` 非空。
     - 按 `secretSchema` 校验必填项并加密落库 `secrets`。
2. **`projects/app/src/pages/api/core/dataset/update.ts`**：
   - 支持更新 `externalDatasetConfig`（保留未修改的密文占位值，仅重加密新提交的密文）。
   - 不允许将普通知识库 `type` 改为 `externalDataset`（反之亦然）。
3. **详情接口（`projects/app/src/pages/api/core/dataset/detail.ts`）**：
   - 对 `externalDataset` 返回脱敏后的 `externalDatasetConfig`，并附带插件的 `secretSchema`、`inputSchema`、`supportedEvents`、`available` 状态。
4. **新增 3 个外部知识库辅助 API（同步 Zod OpenAPI 合约）**：
   - `GET /api/core/dataset/external/pluginList`：返回所有已激活的 `externalDataset` 插件列表（供团队建库选择）。
   - `POST /api/core/dataset/external/validate`：接收 `{ pluginId, source?, remoteDatasetId?, secrets?, datasetId? }`（编辑态支持传 `datasetId` 合并已存密文），调插件 `validate`。
   - `POST /api/core/dataset/external/listRemoteDatasets`：接收 `{ pluginId, source?, secrets?, datasetId?, keyword?, page?, pageSize? }`，调插件 `listDatasets` 返回远端库列表。
5. **服务端只读拦截清单**（遇 `dataset.type === DatasetTypeEnum.externalDataset` 统一抛 `UserConfigError`）：
   - `projects/app/src/pages/api/core/dataset/collection/create/*`
   - `projects/app/src/pages/api/core/dataset/createWithFiles.ts`
   - `projects/app/src/pages/api/core/dataset/exportAll.ts`
   - `projects/app/src/pages/api/core/dataset/file/presignDatasetFilePostUrl.ts`
   - `projects/app/src/pages/api/core/dataset/data/create.ts` / `update.ts` / `delete.ts`

### 6.5 检索核心引擎与四大入口对齐（最关键模块）

#### 1. 新建共享核心模块：`packages/service/core/dataset/search/externalDataset.ts`

统一封装外部知识库的完整检索执行流程：
1. **OD-1 混选断言 helper (`assertExternalDatasetSelection`)**：
   - 传入已鉴权的 `datasets[]`；若其中存在 `DatasetTypeEnum.externalDataset` 且 `datasets.length > 1`，直接抛 `UserConfigError('External dataset cannot be mixed with other datasets in v1', i18nT('dataset:external_dataset_no_mix'))`。
2. **插件详情与 `inputSchema` 能力门禁**：
   - 调用 `getExternalDatasetPluginDetail({ pluginId, source, fallbackLatestVersion: true })`；若插件已停用/不存在，直接 Fail-Fast 抛错。
   - 提取 `supportedInputKeys = Object.keys(detail.inputSchema?.properties ?? {})`：
     - **严格拒绝 `filter`**：若本次检索传入非空 `filter` 且 `!supportedInputKeys.includes('filter')`，抛 `UserConfigError('This external dataset does not support metadata filtering', i18nT('dataset:external_dataset_filter_unsupported'))`。
     - 若传入非空 `imageUrls` 且 `!supportedInputKeys.includes('imageUrls')`，抛 `UserConfigError`。
3. **Query Extension 兼容**：
   - 若开启 `queryExtension`，先调用现有文本改写逻辑（不调用 embedding 模型，不计入 embedding token），用改写后的文本作为 `query`（为空则回退原问题）。
4. **超时保护与插件调用**：
   - 解密 `dataset.externalDatasetConfig.secrets`。
   - 组装仅包含插件声明支持的字段的 `input`（`query`、`topK`、`maxTokens`、`scoreThreshold`、`filter`、`imageUrls`）。
   - 使用 `AbortSignal.any([stopSignal, AbortSignal.timeout(30_000)])` 调用 `searchExternalDataset`，任何错误直接向上抛出（Fail-Fast）。
5. **结果归一化与本地 Token 预算截断**：
   - 遍历 `result.chunks` 映射为 `SearchDataResponseItemType`：
     - `id`: `chunk.id || nanoid()`
     - `q`: `chunk.content`
     - `a`: `''`
     - `datasetId`: `String(dataset._id)`
     - `collectionId`: `external:${dataset._id}:${chunk.sourceName || 'default'}`（确定性占位 ID，供引用分组使用）
     - `sourceName`: `chunk.sourceName || chunk.title || dataset.name`
     - `sourceUrl`: 仅保留校验通过的 `http://` / `https://` URL
     - `chunkIndex`: `chunk.chunkIndex ?? index`
     - `score`: `typeof chunk.score === 'number' ? [{ type: SearchScoreTypeEnum.embedding, value: chunk.score, index: 0 }] : []`（**绝不伪造分数**）
     - `isExternalDataset`: `true`
     - `metadata`: `chunk.metadata`
   - 若 `limit` 为有限数值（如工作流 `maxTokens`），使用 `countPromptTokens` 逐条累计严格截断，保证总 Token 不超预算。

#### 2. 四大检索入口全部对齐

| 入口文件 | 改造要点 |
| --- | --- |
| `packages/service/core/dataset/model.ts` | `assertAppDatasetIndexModelsAvailable` 跳过 `type === DatasetTypeEnum.externalDataset` 的数据集，不查 embedding 模型。 |
| `packages/service/core/dataset/search/service.ts` & `runtime.ts` | ① 鉴权后先调 `assertExternalDatasetSelection(datasets)`；<br/>② 若命中单外部库，跳过 `resolveModels` 中的 `vectorModel` / `rerankModel` 校验（仅保留可选 `queryExtension` LLM 解析）和 `resolveReadableCollectionIds`；<br/>③ 直接调用 `searchExternalDatasetCore`，上报 `queryExtension` 用量与审计。 |
| `packages/service/core/workflow/dispatch/dataset/search.ts` | ① 加载 `datasets` 后先调 `assertExternalDatasetSelection`；<br/>② 单外部库分支跳过 `vectorModel` / `rerankModel` 加载，直接调用 `searchExternalDatasetCore` 并输出标准 `quoteQA` 与节点响应。 |
| `packages/service/core/workflow/dispatch/ai/agent/sub/dataset/index.ts` | 同工作流节点：先做 `assertExternalDatasetSelection`，单外部库分支直接走 `searchExternalDatasetCore`，复用现有 `formatDatasetSearchToolResponse` 返回给 Agent。 |

### 6.6 前端 UI 增量改造清单

1. **建库弹窗（`projects/app/src/pageComponents/dataset/list/CreateModal.tsx`）**：
   - 新增「第三方知识库」类型卡片/入口。
   - 选定后拉取 `GET /api/core/dataset/external/pluginList` 展示已安装平台图标卡片（Dify / RAGFlow / MaxKB / Custom HTTP）。
   - 选中平台后复用 `jsonSchema2SecretInput` 渲染单层 `secretSchema` 表单：
     - 若 `supportedEvents.includes('validate')`，展示「测试连接」按钮；
     - 若 `supportedEvents.includes('listDatasets')`，进入第二步调用 `listRemoteDatasets` 下拉选择远端知识库（支持关键词搜索，选中后自动预填 Dataset 名称）。
2. **只读详情页（`projects/app/src/pageComponents/dataset/detail/NavBar.tsx` & `Info/` & `Test/`）**：
   - `NavBar.tsx`：当 `datasetDetail.type === DatasetTypeEnum.externalDataset` 时，隐藏 `TabEnum.collectionCard`，默认落到 `TabEnum.test`（或 `TabEnum.info`），只保留「搜索测试」和「配置」。
   - `Info/`：渲染第三方知识库专属配置面板（插件信息、当前可用性横幅、脱敏的 `secretSchema` 编辑表单、只读/可切换的 `remoteDatasetName`、测试连接按钮），隐藏向量模型/文件解析模型/分块设置。
   - `Test/`：根据 `inputSchema.properties` 隐藏或禁用上游不支持的参数（如检索模式、Rerank 开关、`scoreThreshold`、`filter`、`imageUrls`）；插件不可用时禁用测试按钮并展示明确原因。
3. **选库器互斥（App / Agent / 工作流节点）**：
   - 在通用知识库选择器组件中扩展现有 `vectorModel` 互斥判断：
     - 已选列表包含 `externalDataset` → 禁用其他所有知识库；
     - 已选列表包含原生库 → 禁用所有 `externalDataset`。
   - 选中 `externalDataset` 时隐藏不生效的 FastGPT Rerank 选项，保持工作流节点标准入参不变。
4. **聊天只读引用预览（`projects/app/src/pageComponents/chat/ChatQuoteList/QuoteReader.tsx` & `QuoteList.tsx`）**：
   - 检查 `filterRawSearch` 中是否为外部库引用（`item.isExternalDataset`）：
     - 仅对**非外部库**条目发起 `getQuoteDataList` 请求；
     - 对外部库条目直接用 `searchItem.q`、`searchItem.sourceName`、`searchItem.metadata`、`searchItem.sourceUrl` 构造只读展示数据（不显示 `'Can not find Data'`，不展示「编辑/跳转本地知识库分块」按钮）；
     - 若 `sourceUrl` 通过 `^https?://` 校验，展示可点击的「查看原文」外链（`target="_blank" rel="noopener noreferrer"`）。
5. **管理后台（Admin / Marketplace）**：
   - 参照 `moderation` 在管理端插件列表、上传、Marketplace 筛选中新增 `externalDataset` 分类；
   - 停用/卸载操作前展示引用数提醒（`仍有 N 个第三方知识库正在使用该插件，停用后将无法检索但不会删除知识库`）。

---

## 7. 一次性全链路开发 Todo 清单与测试计划

### Phase 1：`fastgpt-plugin` 仓（底座与 SDK）
- [ ] **P1.1** `packages/domain` 新增 `PluginTypeEnum.externalDataset`、`PluginTypeEventNames.externalDataset = ['search', 'validate', 'listDatasets']` 及 `externalDataset.vo.ts` 全部 Zod Schema。
- [ ] **P1.2** 插件加载器解析 `supportedEvents`（强制校验 `search` 存在，`validate` / `listDatasets` 可选）与 `secretSchema` / `inputSchema`。
- [ ] **P1.3** `apps/server` 新增 4 个路由：`GET /external-dataset`、`POST /external-dataset/search`、`POST /external-dataset/validate`、`POST /external-dataset/list-datasets`；确保 `GET /plugins` 按 `types` 严格隔离。
- [ ] **P1.4** `sdk/client` 封装 4 个客户端方法（支持 `AbortSignal`）并导出全部 Zod Schema 与类型；确认 `zod` 版本与 FastGPT 一致（`4.1.12`）。
- [ ] **P1.5** 补齐 `fastgpt-plugin` 单元测试（Schema 校验、事件校验、类型隔离）并本地构建 `sdk/client`。

### Phase 2：`fastgpt-official-plugins` 仓（4 个官方插件包）
- [ ] **P2.1** 抽离公共 `externalDatasetHelper`（HTTP 客户端、超时/错误映射、Chunk 归一化与 URL 安全清洗）。
- [ ] **P2.2** 实现 `dify` 插件包（`search` + `validate` + `listDatasets`）及 Mock 单测。
- [ ] **P2.3** 实现 `ragflow` 插件包（`search` + `validate` + `listDatasets`，含 `code !== 0` 错误校验）及 Mock 单测。
- [ ] **P2.4** 实现 `maxkb` 插件包（`search` + `validate` + `listDatasets`，兼容 v2/v1 路由与 `workspaceId`）及 Mock 单测。
- [ ] **P2.5** 实现 `custom-http` 通用插件包（`search` + 可选 `validate`）及 Mock 单测。
- [ ] **P2.6** 打包产出 4 个插件包，在本地 `fastgpt-plugin` 服务中加载并验证冒烟调用。

### Phase 3：`FastGPT` 主仓后端（DAL → Plugin 适配 → 检索 → API）
- [ ] **P3.1** 本地 link `@fastgpt-plugin/sdk-client`；`packages/global` 新增 `DatasetTypeEnum.externalDataset`、`ExternalDatasetConfigSchema`、`SearchDataResponseItemType` 扩展字段及 OpenAPI Schema。
- [ ] **P3.2** `packages/dal/db/repos/dataset/` 扩展 `externalDatasetConfig` 字段、`fg_datasets_external_plugin_id` 索引与 `countByExternalPluginId` 方法；同步 `datasetTransfer.ts`。
- [ ] **P3.3** 新增 `packages/service/thirdProvider/fastgptPlugin/externalDataset.ts` 与 `packages/service/core/dataset/externalDataset/config.ts`（加解密/脱敏/保留未改密文）。
- [ ] **P3.4** 新增 `packages/service/core/dataset/search/externalDataset.ts`（OD-1 互斥、`inputSchema` / `filter` 门禁、Query Extension、30s 超时 Fail-Fast、不伪造分数、本地 Token 截断）。
- [ ] **P3.5** 改造 `model.ts`、`search/service.ts`、`search/runtime.ts`、`workflow/dispatch/dataset/search.ts`、`workflow/dispatch/ai/agent/sub/dataset/index.ts` 打通 4 大检索入口。
- [ ] **P3.6** 改造 `dataset/create.ts`、`update.ts`、`detail.ts`，新增 `external/{pluginList,validate,listRemoteDatasets}.ts`，并在全部写操作 API 中拦截 `externalDataset`。
- [ ] **P3.7** Admin 插件安装/Marketplace 白名单加入 `externalDataset`，停用/卸载链路加入 `countByExternalPluginId` 引用提示且不级联删除。
- [ ] **P3.8** 编写并运行后端单测（`config.test.ts`、`externalDataset.search.test.ts`、`isolation.test.ts`、`create/update/readonly-guard.test.ts`）+ `pnpm typecheck:test`。

### Phase 4：`FastGPT` 主仓前端（UI 与引用预览）
- [ ] **P4.1** 建库弹窗（`CreateModal.tsx`）接入第三方知识库一步式/两步式向导（含 `secretSchema` 动态表单、测试连接、远端库下拉选择）。
- [ ] **P4.2** 详情页（`NavBar.tsx`、`Info/`、`Test/`）实现只读态裁剪、不可用提示横幅、`inputSchema` 参数裁剪。
- [ ] **P4.3** 选库弹窗实现 OD-1 互斥置灰（简易应用、Agent、工作流节点共用）。
- [ ] **P4.4** 聊天引用预览（`QuoteReader.tsx` / `QuoteList.tsx`）支持外部库只读分块预览与安全 `sourceUrl` 外链跳转。
- [ ] **P4.5** 管理后台插件列表与 Marketplace 接入 `externalDataset` 分类及停用/卸载引用数确认提示；补齐中英文 i18n 文案。

### Phase 5：三仓联合验收与收尾
- [ ] **P5.1** 按第 1.4 节端到端业务场景，至少使用 1 个真实或本地部署的 Dify / RAGFlow / MaxKB 实例跑通全链路。
- [ ] **P5.2** `fastgpt-plugin` 发布 `@fastgpt-plugin/sdk-client` 正式版，将 `FastGPT` 中的本地 `file:` link 恢复为 catalog 正式版本号。
- [ ] **P5.3** 全仓 `lint`、`typecheck`、受影响测试套件全绿，分仓提交 PR。

---

## 8. 跨版本滚动升级与回滚兼容要求

- **滚动升级窗口约束**：`v4.18.3` 及更早版本 App 节点的 `POST /api/core/dataset/list` 在未按 `type` 筛选时会读取同团队全部知识库记录，并使用旧版 `DatasetTypeEnum`（不含 `externalDataset`）对整页结果做 Zod 校验。若在旧节点尚未全部退出集群前就写入了 `type: 'externalDataset'` 文档，落到旧节点的列表请求会因未知枚举值整页校验失败。因此**必须在集群内所有旧版本 App 节点完成升级并下线后，再启用/创建外部知识库**。
- **回滚前置处理**：若升级后已在 MongoDB `datasets` 集合中创建了 `type: 'externalDataset'` 记录，在需要回滚至不支持 `externalDataset` 的旧版本前，**必须先将所有 `type: 'externalDataset'` 记录删除或软删除隔离**（确保旧版 `list` 查询不会扫描到该枚举值），再执行服务回滚。
