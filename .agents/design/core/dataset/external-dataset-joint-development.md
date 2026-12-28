# FastGPT 第三方知识库（`externalDataset`）跨仓联合开发技术设计文档

> **状态**：已定稿并完成主仓实现对齐（OD-1 / OD-2 及管理员排序审计已于 `item:15` 全部拍板）
> **涉及仓库**：`fastgpt-plugin`（运行时 & SDK） · `fastgpt-official-plugins`（官方插件包） · `FastGPT`（主仓社区版） · `fastgpt-pro`（按需商业钩子）
> **参考先例**：`moderation` 内容审查插件接入方案（`.agents/design/plugin/moderation-plugin-integration.md`）

---

## 1. 背景、已拍板决策与核心不变量

### 1.1 目标与 v1 范围边界

通过 `fastgpt-plugin` 标准协议为 FastGPT 引入**只读第三方知识库（`externalDataset`）**，让企业无需数据迁移即可在搜索测试、简易应用/Agent、工作流和公开检索 API 中直接召回外部知识库（第一批支持 **Dify、RAGFlow、MaxKB** 及通用 **Custom HTTP**）。

| 维度 | v1 纳入范围（In Scope） | v1 明确非目标（Out of Scope） |
| --- | --- | --- |
| **核心能力** | 只读检索（Read-only Search）与按需原文代理（`getDocument`）；支持单外部库、原生+外部混选及多外部库混选（多源自动/强制重排）；保留上层可选 Query Extension 文本改写。 | 外部知识库文档上传/解析/分块、向量/全文索引构建、写操作 API。 |
| **实体与权限** | 作为 FastGPT 一等公民 `Dataset` 落库（`datasets` 集合，`type = 'externalDataset'`），复用目录树、ACL 权限、选库与全部检索入口。 | 集合管理、分块增删改、同步入库型外部数据源（留给未来 `datasetSource` 插件类型）。 |
| **插件形态** | **按平台独立插件包**（`dify` / `ragflow` / `maxkb` / `custom-http`），统一走 `fastgpt-plugin` 协议。 | 在 `FastGPT` 主仓内维护第二套原生 HTTP 外部知识库客户端；单插件大杂烩聚合多平台。 |
| **安装治理** | 系统管理员安装、启停（同步支持 Marketplace）、`DndDrag` 自由拖拽排序（不强制置底 `custom-http`）与排序成功写管理员操作审计，所有团队建库时按服务端排序可选。 | v1 不做团队级自定义插件上传（保持数据结构兼容 `team_installed_plugins`），不新增独立上移/下移排序按钮。 |

### 1.2 已拍板关键决策（OD-1 / OD-2 / 排序与审计定稿）

1. **统一命名 1:1 对齐**：
   - `FastGPT` 主仓：`DatasetTypeEnum.externalDataset = 'externalDataset'`
   - `fastgpt-plugin`：`PluginTypeEnum.externalDataset = 'externalDataset'`（与 `tool`、`moderation` 并列）
2. **OD-1（多库混合检索、自动重排、严格 Token 预算与本地标签过滤隔离）**：
   - **支持混选 + 自动重排授权**：允许单节点内选择**原生库 + 外部库**或**多个外部库**联合召回；跨源文本检索统一要求重排模型（显式开启使用指定/默认模型，未显式配置时自动解析全局系统默认重排模型并校验当前身份权限或应用快照，未配置/无权使用或显式关闭直接拒绝，绝不静默降级）。
   - **跨源统一严格 Token 预算**：凡包含外部知识库的检索（纯外部库及跨源混选），合并/重排后统一按真实 tokenizer 执行严格预算控制——首条结果超 `maxTokens` 时截断正文至 `maxTokens` 以内，后续条目纳入前先校验剩余预算，确保最终总 Token 严格不超过 `maxTokens`。
   - **本地集合标签过滤隔离与 UI 提示**：应用（SimpleApp / ChatAgent）与工作流检索节点配置的本地集合标签过滤（`collectionFilterMatch`）**仅作用于本地原生知识库，对外部知识库直接忽略不生效**，不再因外部插件未声明 `filter` 能力或本地 `collectionIds` 阻断混选；混选时在检索参数与标签过滤 UI 显式提示「标签过滤仅对本地知识库生效」。
   - **开放 API 显式过滤门禁严格保留**：`/api/core/dataset/search` 与 `/api/invoke/dataset/search` 调用方显式传入外部专用 `filter` 参数时，仍按统一公开 `DatasetSearchFilter` 契约校验插件 `inputSchema.properties.filter` 能力，遇无能力插件或本地 `collectionIds` 在发起任何模型/插件调用前立即拒绝（`UserConfigError`，`paid=0`）。
3. **OD-2（插件运行时事件范围、零本地分块存储、直接透传、目标指纹绑定与原文代理/下载安全边界）**：
   - 协议事件全集：`['search', 'validate', 'listDatasets', 'getDocument', 'getChunk', 'downloadDocument']`（按需实现）：
     - `search`：**必填**，所有 `externalDataset` 插件必须实现。
     - `validate`：**可选**，用于验证连接与凭证可用性；未实现时前端隐藏「测试连接」按钮。
     - `listDatasets`：**可选**，用于多库平台拉取远端知识库列表（支持分页选择）；插件声明支持时走两步式建库，未声明时走一步式建库。
     - `getDocument`：**可选**，用于受控原文代理阅读（Dify / RAGFlow / MaxKB 管理员令牌支持）。
     - `getChunk`：**可选**，用于按需读取单个命中分块正文（Dify / RAGFlow / MaxKB 管理员令牌支持；Custom HTTP 与 MaxKB v3 `chat-` 密钥不支持）。
     - `downloadDocument`：**可选**，用于服务端代理下载第三方文档原始文件（Dify / RAGFlow 支持，单文件上限 20 MiB；MaxKB / Custom HTTP 不支持）。
   - **零本地分块内容存储 + 零服务端缓存直接透传**：
     - `chat_item_responses.data.quoteList` 落库时**不再持久化外部知识库分块正文 `q` 或任意扩展 `metadata`**，仅保留最小定位元数据（`remoteDocumentId`、`metadata: { remoteChunkId }`、`canReadExternalSource`、`canReadExternalChunk`、`canDownloadExternalSource`、`externalTargetFingerprint`）。
     - 查看分块正文统一通过 `POST /api/core/chat/record/getExternalQuoteChunks` 直接透传第三方插件 `getChunk`（无服务端 Redis/内存缓存，由服务端按 `quoteId` 从 `quoteAuth` 还原远端标识并校验白名单与目标指纹，防 IDOR）。
     - 当第三方平台不支持 `getChunk`（`canReadExternalChunk !== true`）时，前端不发起请求、直接提示「该第三方知识库不支持查看分块内容」，绝不退回本地落库。
   - **原文阅读器「打开原文」与下载代理**：
     - 原文抽屉右上角固定展示「打开原文」按钮：若第三方支持 `downloadDocument` 则调用 `POST /api/core/chat/record/downloadExternalQuoteSource`（校验 `showCite && showFullText && canDownloadSource` + 引用白名单 + 目标指纹）下载原始文件；若仅返回安全外链则新窗口打开；若第三方均不支持则展示置灰按钮并悬浮提示「该第三方知识库不支持打开原文」。
   - **建库/编辑表单 UX 约束**：
     - 密文字段（`isSecret: true`）统一复用系统 `SecretValueInput` 组件（编辑态展示「已配置」徽标与替换草稿编辑，不展示 `******` 密码框）。
     - 建库/编辑弹窗在必填信息或远端目标知识库未完整填写前，提交按钮置灰禁用并提供明确悬浮提示。
   - **目标身份指纹绑定与出站剥离**：外部引用持久化时绑定非敏感确定性目标指纹 `externalTargetFingerprint`（严禁存密钥明文）；`getExternalQuoteSource` / `getExternalQuoteChunks` / `downloadExternalQuoteSource` 代理前校验历史引用指纹与当前库目标身份一致；所有公开搜索 API、工作流输出变量（`quoteQA`）、工具输出、SSE 帧与客户端聊天记录 DTO 均严格剥离 `externalTargetFingerprint`。
   - **公开分享边界**：`showFullText=false` 时按 AI 正文实际引用 ID 裁剪 `quoteList`，排除未引用项、重排候选正文、任意插件 `metadata`、`sourceUrl` 及 `q`/`a`，仅输出最小预览白名单（含 `canReadExternalChunk`）；受限 v2 流式分享在实时帧阶段不提前下发 `quoteList`/`retrievalResults`，终态前同步补发白名单引用帧与 `answerStop`。
4. **管理员排序与操作审计**：
   - 管理端外部知识库插件列表支持 `DndDrag` 拖拽排序，允许 `custom-http` 排在任意位置不强制置底；后端以去重后的有序 `pluginIds` 数组作为唯一写入依据，建库菜单直接消费服务端顺序。
   - 排序保存成功后写入系统管理员操作审计事件 `ADMIN_UPDATE_EXTERNAL_DATASET_ORDER`（归属 `SYSTEM_ADMIN_AUDIT_TEAM_ID`，记录保存后的有序 `pluginIds`）；保存失败不写审计并回滚前端顺序。
5. **单层 `secretSchema` 与 `remoteDatasetId` 解耦**：
   - 插件仅声明单层扁平 `secretSchema`（存放连接凭证与适配器级参数，复用 `jsonSchema2SecretInput` 与 `systemTool/secrets.ts` 按 `isSecret` 加密脱敏）。
   - 远端知识库标识抽为标准顶层字段 `externalDatasetConfig.remoteDatasetId`（及展示用 `remoteDatasetName`），避免与两步式 `listDatasets` 的 `secretSchema` 必填校验冲突。

### 1.3 核心不变量（编码与 Code Review 红线）

- **类型隔离不串类**：`listTools` / `listModerationPlugins` / `listExternalDatasetPlugins` 必须严格按 `type` 过滤，第三方知识库插件绝不能泄漏到工作流工具列表或审查列表。
- **过滤边界清晰**：应用/工作流的本地 `collectionFilterMatch` 仅过滤本地原生库，外部库忽略不生效；开放 API / Invoke 显式传入非空 `filter` 时，目标插件未声明 `filter` 或传入本地 `collectionIds` 必须在计费前抛 `UserConfigError`，绝不静默扩大范围。
- **严禁伪造分数**：上游未返回 `score` 时保持分数为空（`score: []`），绝不编造虚假相似度。
- **超时与 Fail-Fast**：外部检索默认超时 **30s**（`AbortSignal.timeout(30_000)`），超时、网络异常、插件停用或上游错误必须明确报错，绝不静默降级返回空数组；前置已完成阶段模型消耗（embedding / queryExtension / imageCaption / rerank）由单一账源恰好结算一次，不丢账也不重复计费。
- **下线不级联删除**：管理员停用/卸载插件时仅提示当前引用的知识库数量，**绝不级联删除用户 Dataset**；UI 标为不可用，运行时检索直接 Fail-Fast。
- **只读实体后端兜底**：所有写入类 Dataset API（集合创建、导入、预签名上传、导出、重建索引）必须在鉴权取得目标 `dataset` 后即刻拒绝 `externalDataset`，早于模型鉴权与上传限流。
- **密钥零明文回传与指纹不外泄**：`secrets` 入库加密，所有读接口只返回脱敏占位；编辑更新时未修改的密文字段保留原密文；日志严禁打印 `secrets` 与检索正文；内部 `externalTargetFingerprint` 仅用于服务端 DB 持久化与 `quoteAuth` 校验，绝不出现在任何出站响应与工具输出中。

### 1.4 端到端业务验收场景

> **验收主链路**：管理员在后台插件市场安装并启用 `dify` 插件，并可拖拽调整外部插件展示顺序（保存成功生成管理员审计日志）→ 团队成员在知识库页按服务端顺序点击「新建第三方知识库」选择 Dify，输入 `baseUrl` 与 `apiKey`，点击「测试连接」通过 → 自动拉取 Dify 远端知识库列表（支持 >100 分页与手动输入 ID）并选中目标库保存 → 刷新详情页仅见「配置」与「搜索测试」，输入问题可正常召回并严格按 `maxTokens` 截断 → 将该外部库单独或与本地知识库混选绑定到简易应用、Agent 与工作流「知识库搜索」节点（混选触发自动重排并提示标签过滤仅对本地库生效）→ 发起对话，回复中的引用角标点击弹出只读分块预览，有原文能力且满足目标指纹校验与全文权限时可代理阅读远端原文；`showFullText=false` 受限分享下隐藏 `sourceUrl`、未引用项及外部 `metadata`，v2 流式不提前泄漏并在终态前同步补发白名单帧 → 管理员尝试停用 Dify 插件时看到引用数提醒，停用后知识库未被删除、详情页显示不可用且发起检索立即报错而非返回空结果。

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

> ⚠️ **注意本地目录检查**：本地联调前请确认同级 `fastgpt-plugin` 和 `fastgpt-official-plugins` 仓库均为最新分支。FastGPT 主仓在联调阶段可通过本地打包产物验证新契约，正式合并前需替换为包含 `getDocument` / `getChunk` / `downloadDocument` 契约的已发布公共版本号。

1. **Step 1：在 `fastgpt-plugin` 仓开发并构建 SDK**
   - 完成 `externalDataset` 领域模型、服务端路由和 `sdk/client` 方法及 Zod Schema 导出（含 `getDocument`）。
   - 在 `fastgpt-plugin` 根目录构建 `sdk/client` 并启动本地插件服务（默认监听如 `http://localhost:3003`）。
   - **关键踩坑（已由 `moderation` 验证）**：`fastgpt-plugin` 与 `FastGPT` 的 **`zod` 主次版本必须兼容对齐**（当前 FastGPT `pnpm-workspace.yaml` catalog 为 `zod: ^4.6.6`），否则跨包 Zod Schema 会报类型冲突。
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

| 平台 | 是否有检索 API | 是否有列表 API | 鉴权方式 | `validate` | `listDatasets` | `getDocument` | `getChunk` | `downloadDocument` | `search` 支持的标准参数 |
| --- | :---: | :---: | --- | :---: | :---: | :---: | :---: | :---: | --- |
| **Dify** | ✅ 原生 | ✅ 原生 | `Authorization: Bearer <Dataset-API-Key>` | ✅ | ✅ | ✅ | ✅ | ✅（20 MiB 上限） | `query`, `topK`, `scoreThreshold` |
| **RAGFlow** | ✅ 原生 | ✅ 原生 | `Authorization: Bearer <API-Key>` | ✅ | ✅ | ✅ | ✅ | ✅（20 MiB 上限） | `query`, `topK`, `scoreThreshold` |
| **MaxKB** | ✅ 原生（Hit Test） | ✅ 原生（管理 API） | `Authorization: Bearer <API-Key / Token>` | ✅ | ✅ | ✅（管理令牌） | ✅（管理令牌） | ❌ | `query`, `topK`, `scoreThreshold` |
| **Custom HTTP** | ✅ 按标准 REST | ❌ 不要求 | 自定义 Header / Bearer Token | ⚠️ 可选 | ❌ | ❌ | ❌ | ❌ | `query`, `topK`, `maxTokens`, `scoreThreshold`, `filter`, `imageUrls`（按配置声明） |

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
   externalDataset: ['search', 'validate', 'listDatasets', 'getDocument'] as const
   ```
   运行时加载插件时校验：`search` 为必填导出事件，`validate` / `listDatasets` / `getDocument` 为可选导出事件，并计算 `supportedEvents: ('search' | 'validate' | 'listDatasets' | 'getDocument')[]` 挂在插件元数据上。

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
  supportedEvents: z.array(z.enum(['search', 'validate', 'listDatasets', 'getDocument']))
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
| `POST /external-dataset/get-document` | `getExternalDatasetDocument(params, { signal })` | `pluginId`, `version?`, `source?`, `remoteDatasetId?`, `secrets`, `systemVar`, `input` | 按文档 ID 拉取远端原文（需经目标指纹与白名单校验） |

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

### 6.3 管理员安装、Marketplace、拖拽排序与下线保护

- **Marketplace & 安装链路**：
  - 检查 `projects/marketplace/` 及主仓 `projects/app/src/pages/api/core/plugin/admin/{installWithUrl,pkg/upload,pkg/confirm}.ts`，在允许的插件类型白名单中加入 `'externalDataset'`（与 `'tool' | 'moderation'` 并列）。
- **拖拽排序与操作审计**：
  - 管理端列表支持 `DndDrag` 自由拖拽排序（不增加独立上移/下移按钮，允许 `custom-http` 排在任意位置）；`POST /api/core/plugin/admin/externalDataset/updateOrder` 以去重后的有序 `pluginIds` 数组作为唯一写入依据落入 `system_instance_configs`（`externalDatasetPlugins.pluginOrder`），建库菜单直接消费服务端顺序。
  - 排序保存成功后写入系统管理员操作审计事件 `ADMIN_UPDATE_EXTERNAL_DATASET_ORDER`（隔离写入 `SYSTEM_ADMIN_AUDIT_TEAM_ID`，记录保存后的有序 `pluginIds`）；保存失败不写审计并回滚前端顺序。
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

#### 1. 共享核心模块：`packages/service/core/dataset/search/externalDataset.ts` + 统一多源召回管道

统一将单外部库、原生 + 外部混选及多外部库混选收口到 `defaultSearchDatasetData` → `defaultRecall` 单轨并行召回管道：
1. **插件详情与显式 `filter` / `imageUrls` 能力门禁（`prepareExternalDatasetSearchTargets`）**：
   - 在 Query Extension 与向量化之前并行加载各外部库激活插件详情，插件停用/不可用立即 Fail-Fast。
   - **本地标签过滤隔离**：应用（SimpleApp / ChatAgent）与工作流节点的 `collectionFilterMatch` 仅传递给原生库 `multiQueryRecall`，不进入外部插件预检；仅当开放 API / Invoke 显式传入 `externalFilter` 时，按公开 `DatasetSearchFilter` 契约校验（拒绝本地 `collectionIds` 与无 `filter` 能力插件，计费前 Fail-Fast）。
   - 纯图查询在 `strictImageGate=true`（开放 API）下若插件不支持 `imageUrls` 直接拒绝；在混选且含原生库的应用/工作流路径允许跳过外部库由原生库完成图片检索。
2. **多源并发召回、自动重排与单一事实账源**：
   - 原生多组向量/全文召回与多个外部库召回在共享取消域下并发执行；任一分支抛错立即中止其余分支。
   - 多源（原生 + 外部 / 多外部 / 多 Embedding）文本检索强制使用重排模型（支持自动解析默认重排模型并校验授权）。
   - 所有模型消耗（embedding / queryExtension / imageCaption / rerank）在模型响应返回第一时间登记至唯一 `createDatasetSearchUsageCollector`，无论成功、插件失败、路由/向量读失败、重排失败还是取消，四大入口均恰好结算一次。
3. **结果归一化、目标指纹绑定与跨源严格 Token 预算**：
   - `normalizeExternalDatasetChunks` 映射 `SearchDataResponseItemType`（含 `isExternalDataset: true`、安全 HTTP `sourceUrl`、`remoteDocumentId`、`canReadExternalSource`、非敏感 `externalTargetFingerprint` 及不伪造 `score`）。
   - **跨源统一严格 Token 预算**：凡包含外部知识库的检索（纯外部库及跨源混选），在合并/重排与去重后统一执行 `truncateExternalChunksByTokenLimit`：首条超 `maxTokens` 时用真实 `countPromptTokens` 二分截断正文至 `maxTokens` 以内，后续条目纳入前校验剩余预算，确保最终总 Token 严格不超过 `maxTokens`。
   - **内部指纹出站剥离**：公开搜索 API、Invoke、工作流 `data.quoteQA` 与工具输出、SSE 帧及客户端历史/详情 DTO 统一剥离 `externalTargetFingerprint`，仅在 DB `chatItemResponse`（`quoteAuth` 投影）中保留供 `getExternalQuoteSource` 校验。

#### 2. 四大检索入口全部对齐

| 入口文件 | 改造要点 |
| --- | --- |
| `packages/service/core/dataset/model.ts` | `assertAppDatasetIndexModelsAvailable` 跳过 `type === DatasetTypeEnum.externalDataset` 的数据集，不查 embedding 模型。 |
| `packages/service/core/dataset/search/service.ts` & `runtime.ts` | ① 拆分原生与外部库，允许混选并执行多源重排授权校验；<br/>② 开放 API / Invoke 显式 `scope.filter` 透传 `externalFilter` 执行能力预检；<br/>③ 统一经 `defaultSearchDatasetData` 与单一阶段账源一次结算，出站剥离 `externalTargetFingerprint`。 |
| `packages/service/core/workflow/dispatch/dataset/search.ts` | ① 拆分原生与外部库，允许混选并走统一多源召回与单一账源；<br/>② 本地 `collectionFilterMatch` 仅作用于原生库，对外部库忽略不生效；<br/>③ `data.quoteQA` 与 `toolResponse` 剥离 `externalTargetFingerprint`，`nodeResponse.quoteList` 落库供 `quoteAuth` 校验。 |
| `packages/service/core/workflow/dispatch/ai/agent/sub/dataset/index.ts` | 同工作流节点：允许混选、本地 `collectionFilterMatch` 仅作用于原生库、单一账源一次结算、复用 `formatDatasetSearchResponse` 输出给 Agent。 |

### 6.6 前端 UI 增量改造清单

1. **建库弹窗（`projects/app/src/pageComponents/dataset/list/CreateModal.tsx` & `ExternalDatasetForm.tsx`）**：
   - 建库菜单直接消费服务端已排序插件列表（不客户端二次覆盖排序）。
   - 选中平台后动态渲染单层 `secretSchema` 表单，统一请求状态机协调预载/测试连接/加载更多防竞态卡死；连接真实变更立即清空旧选项与旧 `remoteDatasetId`；支持 >100 远端库分页加载与随时切换手动输入精确 ID。
2. **只读详情页（`projects/app/src/pageComponents/dataset/detail/NavBar.tsx` & `Info/` & `Test/`）**：
   - `NavBar.tsx`：当 `datasetDetail.type === DatasetTypeEnum.externalDataset` 时，隐藏 `TabEnum.collectionCard`，只保留「搜索测试」和「配置」。
   - `Info/`：展示插件可用性横幅、脱敏 `secretSchema` 编辑表单与远端库目标。
   - `Test/`：根据 `inputSchema.properties` 隐藏或禁用上游不支持的参数；插件不可用时禁用测试按钮并展示明确原因。
3. **选库器与检索参数提示（SimpleApp / ChatAgent / 工作流节点）**：
   - 选库器支持原生库与外部库混选、多外部库混选，无 `vectorModel` 的外部库按 `datasetId` 正确回填，快照全链路贯通 `type` 字段。
   - 仅单外部库时统一隐藏不生效的本地检索参数入口；混选时保留参数配置与自动重排提示，并在检索参数弹窗、摘要卡片与工作流标签过滤区显式提示「标签过滤仅对本地知识库生效」。
4. **聊天只读引用预览与原文代理（`QuoteReader.tsx` / `ExternalQuoteSourceReader.tsx` / `ResponseTags.tsx`）**：
   - 仅对非外部库条目发起本地 `getQuoteDataList`；外部库直接展示只读快照，支持 `getDocument` 且满足权限与目标指纹校验时通过 `getExternalQuoteSource` 代理阅读远端原文（白名单字段）。
   - `showFullText=false` 公开分享隐藏 `sourceUrl`、未引用项、重排候选正文及任意外部 `metadata`；v2 受限流式分享在终态前同步补发白名单引用帧与 `answerStop`。
   - 截断来源名与标题包裹 `showOnlyWhenOverflow` 提示，交互入口具备完整键盘可达性。
5. **管理后台（Admin / Marketplace）**：
   - 管理端插件列表、上传、Marketplace 筛选接入 `externalDataset` 分类，支持 `DndDrag` 自由拖拽排序与失败回滚（不强制置底 `custom-http`，保存成功写管理员操作审计）；停用/卸载前展示引用数提醒且不级联删除。

---

## 7. 一次性全链路开发 Todo 清单与测试计划

### Phase 1：`fastgpt-plugin` 仓（底座与 SDK）
- [ ] **P1.1** `packages/domain` 新增 `PluginTypeEnum.externalDataset`、`PluginTypeEventNames.externalDataset = ['search', 'validate', 'listDatasets', 'getDocument']` 及 `externalDataset.vo.ts` 全部 Zod Schema（含 `ExternalDatasetGetDocument*`）。
- [ ] **P1.2** 插件加载器解析 `supportedEvents`（强制校验 `search` 存在，`validate` / `listDatasets` / `getDocument` 可选）与 `secretSchema` / `inputSchema`。
- [ ] **P1.3** `apps/server` 新增 5 个路由：`GET /external-dataset`、`POST /external-dataset/search`、`POST /external-dataset/validate`、`POST /external-dataset/list-datasets`、`POST /external-dataset/get-document`；确保 `GET /plugins` 按 `types` 严格隔离。
- [ ] **P1.4** `sdk/client` 封装 5 个客户端方法（支持 `AbortSignal`）并导出全部 Zod Schema 与类型；确认 `zod` 版本与 FastGPT catalog（`^4.6.6`）兼容一致。
- [ ] **P1.5** 补齐 `fastgpt-plugin` 单元测试（Schema 校验、事件校验、类型隔离）并发布公共 `@fastgpt-plugin/sdk-client` 版本。

### Phase 2：`fastgpt-official-plugins` 仓（4 个官方插件包）
- [ ] **P2.1** 抽离公共 `externalDatasetHelper`（HTTP 客户端、超时/错误映射、Chunk 归一化与 URL 安全清洗）。
- [ ] **P2.2** 实现 `dify` 插件包（`search` + `validate` + `listDatasets` + 可选 `getDocument`）及 Mock 单测。
- [ ] **P2.3** 实现 `ragflow` 插件包（`search` + `validate` + `listDatasets` + 可选 `getDocument`，含 `code !== 0` 错误校验）及 Mock 单测。
- [ ] **P2.4** 实现 `maxkb` 插件包（`search` + `validate` + `listDatasets` + 可选 `getDocument`，兼容 v2/v1 路由与 `workspaceId`）及 Mock 单测。
- [ ] **P2.5** 实现 `custom-http` 通用插件包（`search` + 可选 `validate` / `getDocument`）及 Mock 单测。
- [ ] **P2.6** 打包产出 4 个插件包，在本地 `fastgpt-plugin` 服务中加载并验证冒烟调用。

### Phase 3：`FastGPT` 主仓后端（DAL → Plugin 适配 → 检索 → API）
- [ ] **P3.1** 接入 `@fastgpt-plugin/sdk-client`；`packages/global` 新增 `DatasetTypeEnum.externalDataset`、`ExternalDatasetConfigSchema`、`SearchDataResponseItemType` 扩展字段、内部指纹拆分（`InternalSearchDataResponseItemType`）及 OpenAPI Schema。
- [ ] **P3.2** `packages/dal/db/repos/dataset/` 扩展 `externalDatasetConfig` 字段、`fg_datasets_external_plugin_id` 索引与 `countByExternalPluginId` 方法；`chatItemResponse` 支持 `preview` / `full` / `quoteAuth` 投影；同步 `datasetTransfer.ts`。
- [ ] **P3.3** 新增 `packages/service/thirdProvider/fastgptPlugin/externalDataset.ts` 与 `packages/service/core/dataset/externalDataset/config.ts`（加解密/脱敏/保留未改密文/非敏感目标身份指纹）。
- [ ] **P3.4** 新增 `packages/service/core/dataset/search/externalDataset.ts` 并接入统一多源召回管道（OD-1 支持混选与自动重排、跨源严格 Token 预算截断、本地 `collectionFilterMatch` 仅作用于原生库、开放 API 显式 `filter` 门禁、Query Extension、30s 超时 Fail-Fast、单一事实账源一次结算、不伪造分数）。
- [ ] **P3.5** 改造 `model.ts`、`search/service.ts`、`search/runtime.ts`、`workflow/dispatch/dataset/search.ts`、`workflow/dispatch/ai/agent/sub/dataset/index.ts` 打通 4 大检索入口，剥离工作流输出与公开出站 DTO 中的内部指纹。
- [ ] **P3.6** 改造 `dataset/create.ts`、`update.ts`、`detail.ts`，新增 `external/{pluginList,validate,listRemoteDatasets}.ts` 与 `chat/record/getExternalQuoteSource.ts`（目标指纹校验 + 白名单响应），并在集合创建鉴权入口前置只读拦截。
- [ ] **P3.7** Admin 插件安装/Marketplace 白名单加入 `externalDataset`，接入 `updateOrder`（`DndDrag` 自由拖拽排序 + 保存成功后写 `ADMIN_UPDATE_EXTERNAL_DATASET_ORDER` 系统管理员审计），停用/卸载链路加入 `countByExternalPluginId` 引用提示且不级联删除。
- [ ] **P3.8** 编写并运行后端单测、真实 MongoDB DAL 契约测试、SDK 校验（`pnpm sdk:check` / `pnpm sdk:test`）与 `pnpm typecheck:test`。

### Phase 4：`FastGPT` 主仓前端（UI 与引用预览）
- [ ] **P4.1** 建库菜单按服务端排序展示；`CreateModal.tsx` 与 `ExternalDatasetForm.tsx` 接入一步式/两步式向导（统一请求状态机防竞态、连接变更清旧库、支持 >100 分页与手动输入 ID）。
- [ ] **P4.2** 详情页（`NavBar.tsx`、`Info/`、`Test/`）实现只读态裁剪、不可用提示横幅、`inputSchema` 参数裁剪。
- [ ] **P4.3** 选库弹窗支持 OD-1 混选（原生+外部、多外部、无 `vectorModel` 外部库回填与 `type` 贯通）；混选时展示自动重排及「标签过滤仅对本地知识库生效」提示；单外部库隐藏本地检索参数入口。
- [ ] **P4.4** 聊天引用预览（`QuoteReader.tsx` / `ExternalQuoteSourceReader.tsx` / `ResponseTags.tsx`）支持外部库只读快照、按权限与目标指纹代理阅读原文、`showFullText=false` 严格裁剪与 v2 流式终态前同步补发白名单帧，以及截断溢出提示与键盘可达性。
- [ ] **P4.5** 管理后台插件列表与 Marketplace 接入 `externalDataset` 分类、`DndDrag` 自由拖拽排序与失败回滚、停用/卸载引用数确认提示；补齐全部 6 语种静态 i18n 文案并通过 `pnpm check:i18n-loaders`。

### Phase 5：三仓联合验收与收尾
- [ ] **P5.1** 按第 1.4 节端到端业务场景，至少使用 1 个真实或本地部署的 Dify / RAGFlow / MaxKB 实例跑通全链路。
- [ ] **P5.2** `fastgpt-plugin` 发布包含 `getDocument` 契约的 `@fastgpt-plugin/sdk-client` 公共版本，清理 `FastGPT` 的本地 `.tgz` override 并对齐 `pnpm-lock.yaml`。
- [ ] **P5.3** 全仓 `lint`、`typecheck`、`sdk:check`/`sdk:test`、受影响测试套件全绿，完成 `pro` 子模块同步后分仓提交 PR。

---

## 8. 跨版本滚动升级与回滚兼容要求

- **滚动升级窗口约束**：`v4.18.3` 及更早版本 App 节点的 `POST /api/core/dataset/list` 在未按 `type` 筛选时会读取同团队全部知识库记录，并使用旧版 `DatasetTypeEnum`（不含 `externalDataset`）对整页结果做 Zod 校验。若在旧节点尚未全部退出集群前就写入了 `type: 'externalDataset'` 文档，落到旧节点的列表请求会因未知枚举值整页校验失败。因此**必须在集群内所有旧版本 App 节点完成升级并下线后，再启用/创建外部知识库**。
- **回滚前置处理**：若升级后已在 MongoDB `datasets` 集合中创建了 `type: 'externalDataset'` 记录，在需要回滚至不支持 `externalDataset` 的旧版本前，**必须先将所有 `type: 'externalDataset'` 记录删除或软删除隔离**（确保旧版 `list` 查询不会扫描到该枚举值），再执行服务回滚。
