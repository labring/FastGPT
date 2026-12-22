# 不同 Embedding 模型原生知识库联合检索（统一多源检索底座）设计文档

> **定位**：PR 1（基于 `upstream/main` 独立交付），支持多个不同 Embedding 模型的原生知识库联合检索，构建「共享前置 → 单轨多分组并行召回 → 统一 RRF 融合 + 自动系统默认 Rerank + 分模型精确计费」底座；后续 PR 2 的只读外部知识库（`externalDataset`）再基于本底座抽象外部召回扩展。

## 1. 背景与现状核查

### 1.1 现行实现与调用方
通过核查 `upstream/main` 代码，当前知识库检索链路存在以下单模型假设：

1. **检索底座**（`packages/service/core/dataset/search/index.ts`、`defaultRecall/index.ts`、`type.ts`）
   - `SearchDatasetDataProps` 仅接收单个 `model: EmbeddingModelDataType` 与扁平 `datasetIds: string[]`，无法按不同 Embedding 模型分路向量化与召回。
   - `SearchDatasetDataResponse` 仅返回标量 `embeddingTokens: number`，多模型混查时无法按模型精确分账。
   - `filterSearchResultsByScore` 在 `searchMode === embedding` 且未开启 Rerank 时直接按 `SearchScoreTypeEnum.embedding >= similarity` 过滤；跨模型场景下不同 Embedding 模型的裸余弦分布不可比，且自动重排下老应用/默认 `0.4~0.75` 的余弦阈值若错用于 Rerank 分数会导致大面积空召回。
2. **四大检索入口**
   - **公开 API / 搜索测试**：`packages/service/core/dataset/search/service.ts` + `runtime.ts` + `projects/app/src/service/core/dataset/search.ts`
     - `service.ts` 原在 `retrieval.mode !== fullTextRecall` 时显式拒绝不同 `modelId`（`dataset:search_embedding_models_must_match`）。
     - `onUsage` 仅按 `vectorModel = vectorModels[0]` 上报一笔 `embedding` 用量。
   - **插件反向调用**：`projects/app/src/service/core/dataset/invokeSearch.ts`
     - 复用 `search/service.ts`，并通过 `createInvokeDatasetSearchRuntime` 实现快照授权 / 成员 ACL 回退两套模型权限边界。
   - **工作流知识库搜索节点**：`packages/service/core/workflow/dispatch/dataset/search.ts` + `packages/service/core/workflow/resource/service.ts`
     - `loadWorkflowDatasetResource` 虽然已批量校验全部 `datasetIds`，但只返回首个 `datasetIds[0]` 实体，导致既未校验其余知识库的 Embedding 模型可用性，又用首库模型去查其他模型的向量索引，且账单全部挂在 `datasetIds[0]` 的模型名下。
   - **Agent 子工具知识库检索**：`packages/service/core/workflow/dispatch/ai/agent/sub/dataset/index.ts`
     - 与工作流节点相同，只取 `datasetIds[0]` 的 `vectorModel` 召回与计费。
3. **发布快照与前端 UI**
   - `packages/service/core/app/resource/service.ts` 原仅提取节点显式引用的模型资源，发布静态跨模型应用时未将系统默认 Rerank 写入快照，导致匿名外链、普通无权成员、定时任务及发布者离职场景无法命中自动重排。
   - `projects/app/src/components/core/app/DatasetSelectModal.tsx` 原按 `activeVectorModelId !== item.vectorModel.modelId` 互斥禁用，且 `SearchParamsTip` / `DatasetParamsModal` 未体现多模型自动重排状态。
4. **`pro` 子模块核查**
   - 已只读核查 `pro` 子模块源码（commit `ec0061f28`）：`pro/` 中无任何对已删除 i18n key（`Select_dataset_model_tip`、`search_embedding_models_must_match`）的引用，仅 `pro/admin/test/service/admin/ops/performance/pipeline.test.ts` 调用 `defaultSearchDatasetData` 单模型签名，完全向下兼容。

---

## 2. 核心技术方案

### 2.1 三阶段统一管道架构

```
Stage 1: 共享前置层（全请求仅执行 1 次）
  ├── 入口层：全部 dataset 鉴权（规范化实体 ID）+ 全部 dataset Embedding 模型可用性校验 + 单次最多 10 种异构 Embedding 模型上限校验（5A）+ collection 级权限解析
  ├── 入口层：Rerank 模型解析（跨模型非全文文本检索强制要求重排模型：显式开启校验最终模型；OpenAPI 显式 rerank: { enabled: false } 直接报错拒绝；省略时快照优先 → 成员 ACL 校验全局默认 Rerank，匿名外链仅认快照，未配置/无权直接报错）
  ├── defaultSearchDatasetData：Query Extension（1 次，取首个原生组 embeddingModel 去重，1 笔用量）
  └── searchDatasetData：Image Caption（1 次，VLM 描述共享给全部分组；工作流/Agent 直接基于已加载 datasets 复用 findFirstDatasetSearchVlmModel，消除冗余查库）
              │
              ▼
Stage 2: 单轨分组并行召回层（`multiQueryRecall`，有界并发=4 + 单层共享取消域）
  ├── 统一分组输入：`buildNativeRecallGroupSpecs`（`fullTextRecall` 合并 1 组；`embedding` / `mixedRecall` 按 `modelId` 保序分组 + 10 组上限校验）
  ├── Step 1（共享 1 次集合过滤）：对全部 `datasetIds` 调用 1 次 `resolveCollectionFilterScope`（forbidCollection + metadata ∩ readable）；交集为空直接短路
  ├── Step 2（多组按需分库过滤）：仅当 `groups.length >= 2 && filterCollectionIdList?.length > 0` 时查 1 次 `listIdAndDatasetByIds` 按组切分可读集合，空组提前短路避免无效 Embedding API 扣费
  ├── Step 3（单层共享取消域）：同一 `AbortController` 并发调度有界（上限 4）各模型组 `embeddingRecall` 与 1 次全局 `fullTextRecall`（`mixedRecall`），任一非取消错误立即中止其余分支并在全部 settle 后抛出首错；外部 `stopSignal` 中止时保留已完成分组的已消耗用量
  └── Step 4（统一合并与分账）：各组向量结果经 `concatWeightedRecallLists` 合并（单组 `length === 1` 原生直通零回归），并按模型聚合 `embeddingUsages` 与总 `tokens`
              │
              ▼
Stage 3: 统一融合 → 重排 → 过滤截断 → 后处理
  ├── 单组（groups.length === 1）：直通单组结果，不额外叠 RRF，100% 保持原排序/阈值/计费零回归
  └── 跨组（groups.length >= 2）：
        ├── 重排：
        │     ├── 用户显式开启 usingReRank=true → 沿用用户指定的 rerankModel 与 rerankWeight（模型不可用且无可回退默认模型时报错）
        │     ├── 触发自动重排且命中可用默认 rerankModel → 自动执行 Rerank，rerankWeight 固定为 1（纯 Rerank 分主导）
        │     └── 跨模型非全文有文本候选时：无可用重排模型、显式关闭或重排上游异常均严格报错，禁止静默降级为纯 RRF（单模型、纯全文、纯图、空候选与 stopSignal 取消保持原语义）
        ├── 图文合并 + 同内容去重（removeDuplicateSearchResults）
        ├── [2A] 相似度过滤（filterSearchResultsByScore）：
        │     ├── finalUsingReRank === true && !isAutoReRank → 仅用户显式开启重排时按 SearchScoreTypeEnum.reRank >= similarity 过滤（usingSimilarityFilter=true）
        │     ├── isAutoReRank === true → 无论 embedding 还是 mixedRecall，一律跳过原向量余弦 similarity 阈值过滤（usingSimilarityFilter=false），避免旧余弦阈值错杀 Rerank 结果
        │     ├── finalUsingReRank === false && isMultiGroup → 强制跳过阈值过滤（usingSimilarityFilter=false），绝不拿不同模型裸余弦分过滤
        │     └── finalUsingReRank === false && !isMultiGroup → 保持原单组逻辑
        ├── topk / maxTokens 预算截断
        └── 原生后处理（仅作用于 nativeDatasetIds 对应分块）：同义词装饰 + S3 图片短链签发
```

### 2.2 关键数据结构与契约设计

#### 1. 常量与校验（`packages/global/core/dataset/search/utils.ts`）
- **[5A] 异构 Embedding 模型上限**：导出 `MAX_SEARCH_EMBEDDING_MODEL_GROUPS = 10` 及 `assertSearchEmbeddingModelLimit(distinctModelCount)`；超过 10 种不同 Embedding 模型时抛出 `UserConfigError`（displayMessage 为 `dataset:search_embedding_models_exceed_limit`），在分组入口 `buildNativeRecallGroupSpecs` 及各检索服务入口统一兜底拦截。
- **前端多模型识别**：`hasMultipleDatasetEmbeddingModels(datasets)` 在 `vectorModel.modelId` 缺失时回退 `vectorModel.model?.trim()`，兼容老草稿和历史列表数据。

#### 2. 检索入参与出参（`packages/service/core/dataset/search/type.ts` & `packages/global/core/dataset/search/type.ts`）
- `DatasetSearchParamsSchema.shape.rerank` 改为 `.optional()`（**[3A]**），以区分 OpenAPI 调用方「省略 `rerank`（跨模型且有文本查询时自动解析系统全局默认重排模型）」与「显式传入 `rerank: { enabled: false }`（跨模型场景下直接抛出 `dataset:search_multi_embedding_rerank_required`）」。
- `SearchDatasetDataProps` 保持 `model` 与 `datasetIds` 向后兼容，新增：
  - `datasetModels?: DatasetSearchModelTarget[]`：每个目标知识库对应的已校验 Embedding 模型；
  - `isAutoReRank?: boolean`：标识本次重排由跨模型自动触发，[2A] 规则下跳过原向量余弦 `similarity` 阈值过滤。
- `SearchDatasetDataResponse` 保留 `embeddingTokens: number`，新增 `embeddingUsages?: DatasetSearchEmbeddingUsage[]` 按模型精确分账。

#### 3. 实体 ID 规范化与 `opsPerf` 多组聚合（P1 #6 / #7）
- **实体 ID 规范化**：`getAppResourceKey`、`buildNativeRecallGroupSpecs`、`loadWorkflowDatasetResources` 对 `datasetIds`、`snapshotIds` 与 `Map` key 统一使用 `normalizeEntityId`（仅规范化 24 位 Hex 实体 ID，保留非 Hex 模型名/工具 ID 原样大小写）；`service.ts`、`dispatch/dataset/search.ts`、`agent/sub/dataset/index.ts` 鉴权后向底座传入权威 ID 列表 `datasets.map((d) => String(d._id))`，杜绝历史大写 Hex ObjectId 失配。
- **自动重排统一错误与探测收口**：在 `packages/global/core/dataset/search/utils.ts` 统一维护 `AutoRerankStatusReadSchema` / `AutoRerankStatus`（`available` / `unconfigured` / `unauthorized`）及 `createMultiEmbeddingRerankError`（区分 `unconfigured` / `unauthorized` / `disabled`）；在 `packages/service/core/dataset/search/autoRerank.ts` 拆分为只读探测 `inspectAutoRerankModel` 与严格解析 `resolveAutoRerankModel`，并导出 `isAutoRerankAuthError` 供资源权限层复用。
- **`opsPerf` 多组聚合**（`packages/service/common/opsPerf/context.ts` & `datasetSearch.ts`）：新增 `updatePerfContext` 原子更新函数：
  - `trackDatasetEmbeddingPerf` 不覆盖外层已写入的多模型 `detail.embeddingModel`（仅在为空时补写或去重拼接）；
  - `recordDatasetSearchFilterPerf`、`recordDatasetVectorRoutePerf`、`recordDatasetPgRoutePerf` 在多组并行下累计过滤计数、对 `totalIndexCount` 求和、对 `maxDatasetIndexCount` / `hnswEfSearch` / `pgMaxRows` 取最大值并按汇总 `totalIndexCount` 重算 `dims.indexScale`、对 `pgUsesHnsw` 取逻辑或，消除后写覆写先写。

### 2.3 自动默认 Rerank、发布快照与强校验决策矩阵

| 场景 | 显式 `rerank` / `usingReRank` | Rerank 模型解析策略 | 无默认模型 / 无权限 / 重排失败时 | `rerankWeight` | `usingReRank` 输出 | `usingSimilarityFilter` |
| --- | --- | --- | --- | --- | --- | --- |
| 单组（单 Embedding 或 `fullTextRecall`） | 关闭/省略 | 不解析 | N/A | N/A | `false` | `embedding` 为 `true`，其余为 `false` |
| 单组 | 显式开启 | 沿用原严格逻辑 | 沿用原入口约定（单组重排接口异常保持原降级） | 用户值（默认 `0.5`） | 成功 `true`，异常降级 `false` | 成功 `true`，降级按原 `searchMode` |
| 跨组（`>=2` Embedding 且非 `fullTextRecall`）+ 有文本 query | 显式开启 | 校验最终可用 Rerank 模型 | **严格报错**（模型缺失/无权/停用无替代或有文本候选时重排调用失败均抛错，不静默降级 RRF） | 用户值（默认 `0.5`） | `true`（无文本候选时 `false`） | `true` |
| 跨组 + OpenAPI 显式 `rerank: { enabled: false }` + 有文本 query | 显式关闭 | 直接拒绝 | **抛出配置错误**（`dataset:search_multi_embedding_rerank_required`） | N/A | 抛错终止 | N/A |
| 跨组 + 有文本 query（`embedding` / `mixedRecall`） | 未开启 / OpenAPI 省略 | 快照优先 → 成员 ACL 校验全局默认 Rerank（匿名外链仅认快照，绝不回退次选模型） | **严格报错**（区分 `dataset:search_default_rerank_not_configured` 与 `dataset:search_default_rerank_unauthorized`；有文本候选时重排异常向上传播） | **`1`**（纯 Rerank 主导） | `true`（无文本候选时 `false`） | **始终 `false`（2A：不拿旧余弦阈值过滤自动重排分）** |
| 跨组 + 纯图片 query（无文本） | 未开启/省略 | 不解析文本 Rerank | N/A | N/A | `false` | **`false`** |

### 2.4 [A1] 发布快照补录、工具会话收口与运行期隔离

1. **发布/草稿提取与基线继承收口**（`packages/service/core/dataset/search/autoRerank.ts`、`packages/service/core/app/resource/service.ts`、`projects/app/src/pages/api/core/app/version/publish.ts`）：
   - `extractAutoRerankResources` 统一扫描 `datasetSearchNode`、Agent `datasetParams`、独立工作流工具/插件节点的 `selectDataset` 输入（含 `key: 'datasets'`）及 Agent `selectedTools[*].config` 中的 `selectDataset` 组（如 `dsTool`）。
   - 只要系统已配置全局默认 Rerank，草稿保存与正式发布均统一提取该依赖，再由 `resolveAppResourcesByPermission` 按草稿基线拆分：已继承项（`kept`）在自动保存和发布时一并保留，移除多库绑定时同步清除；新增项（`added`）在自动保存时按个人权限过滤、在正式发布时通过 `getUnauthorizedAppResources` 直接定位并抛出 `dataset:search_default_rerank_unauthorized`。正式发布若系统未配置全局默认 Rerank 则直接抛出 `dataset:search_default_rerank_not_configured`。
2. **工作流 & Agent 运行期收口**（`packages/service/core/workflow/resource/service.ts`、`dispatch/dataset/models.ts`、`dispatch/dataset/search.ts`、`agent/sub/dataset/index.ts`）：
   - `loadWorkflowAutoRerankModelResource` 复用 `resolveAutoRerankModel`；匿名分享访客（`isAnonymousVisitor === true`）禁用成员 ACL 回退，仅认已发布快照，防止无快照旧链接越权回退到发布者权限。
   - 工作流知识库节点与 Agent 知识库子工具共用 `resolveWorkflowDatasetSearchModels`：`fullTextRecall` 提前分支保持老应用兼容；跨模型非全文文本检索最终未解析到可用 `rerankModel`（含显式模型停用且无可回退默认模型）时前置抛错，不静默关闭重排。
3. **插件/系统工具反向调用收口**（`packages/service/support/invoke/{type,invoke}.ts`、`dispatch/child/runTool.ts`、`dispatch/ai/agent/sub/tool/index.ts`、`projects/app/src/service/core/dataset/invokeSearch.ts`）：
   - `InvokeSessionSchema` 新增专用字段 `autoRerankAuthorization: { modelId, datasetGroups }`；异步 `prepareSystemToolInvoke` 仅在工具拥有 `dataset:read` 权限、存在静态已授权多库组且全局默认 Rerank 命中同团队应用发布快照时签发该受限授权，绝不混入通用 `authorizedModelIds`。
   - `createInvokeDatasetSearchRuntime` 仅在请求库全属于已授权静态库组且命中 `autoRerankAuthorization.modelId` 时放行自动重排；低权限成员与匿名外链均可继承已发布工具的自动重排授权，且无法扩大显式模型调用权限。
   - **跨仓兼容窗口**：配套 `labring/fastgpt-plugin#629` 已将 `InvokeDatasetSearchInputSchema.shape.rerank` 由 `.default({ enabled: false })` 改为 `.optional()`，确保插件省略 `rerank` 时不再被 SDK / 宿主补写成显式关闭；跨模型自动重排需升级插件宿主并用新版 `@fastgpt-plugin/sdk-factory` 重新打包工具，旧版工具包在升级前省略 `rerank` 仍会按显式关闭被主仓拒绝。

### 2.5 前端 UI、文档与全语言 i18n

1. **`createWithFiles` & `InputTypeConfig`**：
   - `projects/app/src/pages/api/core/dataset/createWithFiles.ts` 与 `CreateDatasetWithFilesResponseSchema` 补齐 `vectorModel.modelId`；
   - `NodePluginIO/InputTypeConfig.tsx` 透传并保留 `vectorModel`。
2. **目录状态与前端交互收口**：
   - `/api/core/ai/model/catalog` 返回 `autoRerankStatus`（`available` / `unconfigured` / `unauthorized`），经 `catalogApi.ts` 的 `AutoRerankStatusReadSchema` 在读取边界归一。
   - `DatasetSelectModal.tsx`：解除不同 Embedding 模型互斥限制、跨目录缓存 `vectorModel` 并在已选列表展示索引模型标签；内联按需查询 `autoRerankStatus`，系统未配置默认重排（`unconfigured`）或新引入跨模型绑定但个人无权（`unauthorized` 且打开弹窗前非多模型）时底部红色提示并在点「确认」时 toast 拦截；对打开前已是多模型的应用放行 `unauthorized` 以便协作者微调已继承快照（无快照时由后端发布兜底拒绝）。
   - `DatasetParamsModal.tsx` & `SearchParamsTip.tsx`：纯同步判断跨模型非全文且未手动开启重排，进入「自动」态——参数弹窗隐藏右侧重排开关、仅展示「自动」标识与说明并隐藏无效最低相关度滑块，不展示红标也不在「完成」时拦截。
   - 工作流前置校验（`packages/global/common/workflow/reference.ts` 共享 `collectStaticAutoRerankDatasetInputs`、`packages/workflow-core/src/validation/resource.ts`、`projects/app/src/web/core/workflow/{modelData,issueView}.ts`、`check/{check,message}.ts`）：按需在存在多模型节点时拉取 `autoRerankStatus`；未配置默认重排时在运行/保存并发布阶段报 `multi_embedding_rerank_unconfigured` 并展示完整本地化提示。
3. **全语言 i18n（6 语言：`zh-CN`、`en`、`zh-Hant`、`ko-KR`、`tr-TR`、`ar`）与 OpenAPI / SDK**：
   - 同步维护 6 语言文案（含更新重建索引确认提示 `confirm_to_rebuild_embedding_tip`）与 `AutoRerankStatusReadSchema`、`/core/dataset/search` OpenAPI 规范、中英文参考文档及 4 语言 SDK 生成物。

---

## 3. 兼容边界与关键验证场景

1. **单模型零回归**：单模型多库或 `fullTextRecall` 走单组直通路径，不额外叠 RRF、不触发自动重排、计费与阈值过滤 100% 不变。
2. **发布快照、草稿继承与运行期隔离**：
   - Owner 发布静态跨模型节点/工具后，匿名外链与低权限成员（含独立工具和 Agent `dsTool` 反向调用）均可通过快照继承 R1；
   - 无 R1 权限的协作者仅改节点名时，无论直接发布还是先自动保存再发布均保留草稿继承的 R1；移除多库绑定时同步清除 R1；首次新增多库绑定且无权时自动保存不写入、正式发布报错拒绝；
   - 匿名外链访问缺少 R1 快照的旧链接时直接拒绝，不查询发布者个人 ACL。
3. **强制 Rerank 闭环（零静默降级）**：
   - 跨模型非全文文本检索：省略 `rerank` 缺默认/无权报错；显式 `rerank: { enabled: false }` 报错；显式 `rerank: { enabled: true }` 模型缺失/停用无替代报错；有文本候选时上游重排超时/异常向上传播；
   - 保留单模型、纯全文、纯图片、空文本候选及 `stopSignal` 取消语义不变。
4. **2A 自动重排跳过余弦阈值 & 4A `mixedRecall` 单次全文 & 5A 异构上限**：`isAutoReRank = true` 跳过 `similarity` 过滤；跨模型 `mixedRecall` 只做 1 次集合过滤与 1 次全局 `fullTextRecall`；超过 10 种不同 Embedding 模型报 `UserConfigError`。

---

## 4. 实施待办清单

- [x] **Step 1：统一多源检索底座 & 分模型用量统计**
- [x] **Step 2：四大检索入口、强制 Rerank、发布快照与工具受限自动重排授权**
- [x] **Step 3：前端 5 处强提示交互、6 语言 i18n 与中英文 OpenAPI/节点文档/SDK**
- [x] **Step 4：自动化单测补齐、全门禁校验与本地浏览器验证**
