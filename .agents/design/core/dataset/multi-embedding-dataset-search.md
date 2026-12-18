# 不同 Embedding 模型原生知识库联合检索（统一多源检索底座）设计文档

> **定位**：PR 1（基于 `upstream/main` 独立交付），支持多个不同 Embedding 模型的原生知识库联合检索，抽象出「共享前置 → 分组并行召回 → 统一 RRF 融合 + 自动系统默认 Rerank + 分模型精确计费」三段式底座；后续 PR 2 的只读外部知识库（`externalDataset`）将作为外部 `RecallGroup` 直接接入同一管道。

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
  ├── 入口层：Rerank 模型解析（显式开启走严格校验；OpenAPI 显式 rerank: { enabled: false } 关闭自动重排；工作流/Agent/反向调用统一快照优先 + 成员 ACL 回退并兜底 unAuthTeam/unAuthModel）
  ├── defaultSearchDatasetData：Query Extension（1 次，取首个原生组 embeddingModel 去重，1 笔用量）
  └── searchDatasetData：Image Caption（1 次，VLM 描述共享给全部分组；工作流/Agent 直接基于已加载 datasets 复用 findFirstDatasetSearchVlmModel，消除冗余查库）
              │
              ▼
Stage 2: 分组并行召回层（RecallGroup[]，有界并发=4 + 共享/联动 stopSignal）
  ├── 单组（单 Embedding 或 fullTextRecall）→ 直通 multiQueryRecall，零回归，并补齐 stopSignal?.aborted 前置检查
  └── 多组（>=2 种不同 Embedding 且非 fullTextRecall）：
        ├── [4A] 组外共享执行 1 次集合过滤（resolveCollectionFilterScope：forbidCollection + metadata 过滤），
        │        并按库维度将 readableCollectionIdList 映射到各模型组（无可读集合的组提前短路，避免无效 Embedding API 扣费）
        ├── [4A] 并行执行：各 Embedding 模型组向量召回（embeddingRecall） + 1 次全局 fullTextRecall（仅 mixedRecall）
        ├── 任一任务抛出非取消异常 → 立即 abort 联动 AbortController（Fail-Fast 取消其余在途任务）
        └── 向量多组等权 RRF 合并后，若为 mixedRecall 再与单次全局 fullTextRecall 按 embeddingWeight : (1 - embeddingWeight) 融合 1 次（消除双重 RRF 失真与 N 倍全文查库）
              │
              ▼
Stage 3: 统一融合 → 重排 → 过滤截断 → 后处理
  ├── 单组（groups.length === 1）：直通单组结果，不额外叠 RRF，100% 保持原排序/阈值/计费零回归
  └── 跨组（groups.length >= 2）：
        ├── 重排：
        │     ├── 用户显式开启 usingReRank=true → 沿用用户指定的 rerankModel 与 rerankWeight
        │     ├── 触发自动重排且有可用默认 rerankModel → 自动执行 Rerank，rerankWeight 固定为 1（纯 Rerank 分主导）
        │     └── 无可用默认 rerankModel / 显式关闭 rerank / Rerank 调用失败 → 优雅降级为 RRF（usingReRank=false）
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
- `DatasetSearchParamsSchema.shape.rerank` 改为 `.optional()`（**[3A]**），以区分 OpenAPI 调用方「省略 `rerank`（允许跨模型自动重排）」与「显式传入 `rerank: { enabled: false }`（关闭自动重排、纯 RRF 且零重排计费）」。
- `SearchDatasetDataProps` 保持 `model` 与 `datasetIds` 向后兼容，新增：
  - `datasetModels?: DatasetSearchModelTarget[]`：每个目标知识库对应的已校验 Embedding 模型；
  - `isAutoReRank?: boolean`：标识本次重排由跨模型自动触发，[2A] 规则下跳过原向量余弦 `similarity` 阈值过滤。
- `SearchDatasetDataResponse` 保留 `embeddingTokens: number`，新增 `embeddingUsages?: DatasetSearchEmbeddingUsage[]` 按模型精确分账。

#### 3. 实体 ID 规范化与 `opsPerf` 多组聚合（P1 #6 / #7）
- **实体 ID 规范化**：`getAppResourceKey`、`buildNativeRecallGroupSpecs`、`loadWorkflowDatasetResources` 对 `datasetIds`、`snapshotIds` 与 `Map` key 统一使用 `normalizeEntityId`（仅规范化 24 位 Hex 实体 ID，保留非 Hex 模型名/工具 ID 原样大小写）；`service.ts`、`dispatch/dataset/search.ts`、`agent/sub/dataset/index.ts` 鉴权后向底座传入权威 ID 列表 `datasets.map((d) => String(d._id))`，杜绝历史大写 Hex ObjectId 失配。
- **自动重排权限异常判定收口**：在 `packages/global/core/dataset/search/utils.ts` 统一导出 `isAutoRerankAuthFallbackError`，识别 `UserError`、`TeamErrEnum.unAuthTeam` / `ModelErrEnum.unAuthModel` 字符串及 `{ statusText / message }` 权限对象，由 `app/resource/service.ts`、`workflow/resource/service.ts`、`dataset/search/runtime.ts`、`invokeSearch.ts` 四处统一复用。
- **`opsPerf` 多组聚合**（`packages/service/common/opsPerf/context.ts` & `datasetSearch.ts`）：新增 `updatePerfContext` 原子更新函数：
  - `trackDatasetEmbeddingPerf` 不覆盖外层已写入的多模型 `detail.embeddingModel`（仅在为空时补写或去重拼接）；
  - `recordDatasetSearchFilterPerf`、`recordDatasetVectorRoutePerf`、`recordDatasetPgRoutePerf` 在多组并行下累计过滤计数、对 `totalIndexCount` 求和、对 `maxDatasetIndexCount` / `hnswEfSearch` / `pgMaxRows` 取最大值并按汇总 `totalIndexCount` 重算 `dims.indexScale`、对 `pgUsesHnsw` 取逻辑或，消除后写覆写先写。

### 2.3 自动默认 Rerank、发布快照与降级决策矩阵（A1 / 2A / 3A）

| 场景 | 显式 `rerank` / `usingReRank` | Rerank 模型解析策略 | 无默认模型 / 无权限时 | `rerankWeight` | `usingReRank` 输出 | `usingSimilarityFilter` |
| --- | --- | --- | --- | --- | --- | --- |
| 单组（单 Embedding 或 `fullTextRecall`） | 关闭/省略 | 不解析 | N/A | N/A | `false` | `embedding` 为 `true`，其余为 `false` |
| 单组 | 显式开启 | 沿用原严格逻辑 | 沿用原报错 / 入口约定 | 用户值（默认 `0.5`） | 成功 `true`，异常降级 `false` | 成功 `true`，降级按原 `searchMode` |
| 跨组（`>=2` Embedding 且非 `fullTextRecall`） | 显式开启 | 沿用原严格逻辑 | **保持严格报错**（不静默降级） | 用户值（默认 `0.5`） | 成功 `true`，异常降级 `false` | 成功 `true`，**降级后必须为 `false`** |
| 跨组 + OpenAPI 显式 `rerank: { enabled: false }` | 显式关闭（3A） | **不解析，不触发自动重排** | N/A（零重排计费） | N/A | **`false`** | **`false`** |
| 跨组 + 有文本 query（`embedding` / `mixedRecall`） | 未开启 / OpenAPI 省略 | 快照优先 → 成员 ACL 回退（兜底 `UserError`/`unAuthTeam`/`unAuthModel`） | **优雅降级为 RRF**（不报错，`undefined`） | **`1`**（纯 Rerank 主导） | 成功 `true`，无模型/异常降级 `false` | **始终 `false`（2A：不拿旧余弦阈值过滤自动重排分）** |
| 跨组 + 纯图片 query（无文本） | 未开启/省略 | 不解析文本 Rerank | N/A | N/A | `false` | **`false`** |

### 2.4 [A1] 发布快照补录与运行期收口

1. **发布/调试期快照补录**（`packages/service/core/app/resource/service.ts`）：
   - `extractAppResources` 保持同步纯函数不变；在 `inspectAppResourcesWithToolModels` 中并行调用异步 helper `extractAutoRerankResources`。
   - 扫描 `datasetSearchNode`、新版 Agent（`datasetSelectList`）及旧版 Agent（`datasetParams`）中静态绑定 `>=2` 个 `datasetId` 且 `searchMode !== fullTextRecall` 且 `usingReRank !== true` 的节点。
   - 批量查询 1 次 `DatasetRepoToken.listActiveIndexModelRefsByIds` 投影模型引用，归一化为 `modelId` 判断是否确实 `>=2` 种不同 Embedding 模型。
   - 若确实跨模型，直接取全局系统默认 Rerank：`resolveHandle.getDefaultModelData('rerank', { optional: true })`（**不传 `authorizedIds`**，绝不回退次选模型，与运行期快照查表 100% 对称）；**仅当 `isRoot` 或发布者 `authorizedIds` 包含该全局系统默认 Rerank 的 `modelId`（经 `normalizeEntityId` 规范化比对）时**才将 `{ type: 'model', id: normalizeEntityId(systemDefault.modelId) }` 合并进快照；发布者对全局默认无权时不写入也不阻断可降级 RRF 的发布，杜绝幽灵快照依赖。
2. **工作流 & Agent 运行期收口**（`packages/service/core/workflow/resource/service.ts`、`dispatch/dataset/search.ts`、`agent/sub/dataset/index.ts`）：
   - 统一封装 `loadWorkflowAutoRerankModelResource({ appTeamId, userInfo, modelHandle })`：
     1. 先查 `appHandle.getDefaultModelData('rerank', { optional: true })`，若命中 `WorkflowResourceContext` 快照（`hasWorkflowResource`）直接放行（不依赖 `userInfo.tmbId`，覆盖匿名外链、普通成员、定时任务、发布者离职）；
     2. 未命中快照时（如动态变量多库、历史旧快照），若 `!userInfo.tmbId && !context?.isRoot` 直接返回 `undefined` 降级 RRF；
     3. 否则回退成员个人 ACL 查询默认 Rerank；`catch` 中除 `UserError` 外同步吞掉 `TeamErrEnum.unAuthTeam` 与 `ModelErrEnum.unAuthModel` 降级 `undefined`，继续抛出 DB/Redis 等基础设施异常。
3. **插件反向调用对齐**（`projects/app/src/service/core/dataset/invokeSearch.ts`）：
   - 合并 `allowMemberAclFallback` 两条分支：统一先检查默认 Rerank 是否在快照 `authorizedModelIdSet` 中（匿名外链与已认证成员均快照优先直通）；未命中且 `allowMemberAclFallback === true` 时再走成员个人 ACL 回退并同样兜底 `UserError` / `TeamErrEnum.unAuthTeam` / `ModelErrEnum.unAuthModel`。

### 2.5 前端 UI、文档与全语言 i18n（P1 #8 / P2 #4 / 3A 文档）

1. **`createWithFiles` & `InputTypeConfig`**：
   - `projects/app/src/pages/api/core/dataset/createWithFiles.ts` 与 `CreateDatasetWithFilesResponseSchema` 补齐 `vectorModel.modelId`；
   - `NodePluginIO/InputTypeConfig.tsx` 透传并保留 `vectorModel`。
2. **`DatasetSelectModal.tsx`**：
   - 跨目录/跨搜索页累积缓存已加载 `datasets` 的 `vectorModel`（合并历史缓存与当前列表），切换目录或搜索后仍保留已选知识库的 `vectorModel` 回填信息；
   - 接入 `useModelDefault({ enabled: hasMultiEmbeddingModels && searchMode !== fullTextRecall && hasDefaultRerankModel === undefined, modelType: ModelTypeEnum.rerank })` 真实判断系统默认 Rerank 可用性（并保留 `hasDefaultRerankModel` 可选 prop 覆写）；
   - 右侧「已选知识库」列表展示索引模型名称标签（P2 #4）；
   - 底部「确认」按钮补 `flexShrink={0}`；若当前为 `fullTextRecall` 或无可用默认 Rerank 则隐藏自动重排提示。
3. **`SearchParamsTip.tsx` & `DatasetParamsModal.tsx`**：
   - 透入可选 `hasMultiEmbeddingModels`（接入 `ChatAgent/EditForm`、`SimpleApp/EditForm`、`SelectDataset`、`SelectDatasetParams`）；
   - 当 `showReRank && hasMultiEmbeddingModels && !usingReRank && searchMode !== fullTextRecall` 时，重排状态展示「自动」并附带说明，未部署重排模型（`!showReRank`）时不展示矛盾的自动重排提示；同时隐藏最低相关度阈值展示（与 2A 一致）。
4. **全语言 i18n（6 语言：`zh-CN`、`en`、`zh-Hant`、`ko-KR`、`tr-TR`、`ar`）**：
   - 新增 `common:core.dataset.search.auto_rerank_label`、`common:core.dataset.search.multi_embedding_auto_rerank_desc`、`dataset:search_embedding_models_exceed_limit`；
   - 更新创建知识库弹窗 `common:core.dataset.embedding model tip` 6 语言文案，移除“不同索引模型的知识库无法同时查询”过时限制；
   - 清理旧互斥 key（`app:dataset.Select_dataset_model_tip`、`dataset:search_embedding_models_must_match`）。
5. **中英文产品与 OpenAPI / SDK 产物**：
   - 同步更新 `packages/global/openapi/core/dataset/search/index.ts`、`packages/global/core/dataset/search/type.ts` 的 Zod `.meta` 描述，`document/content/openapi/reference/dataset-search/search(.en).mdx` 与 `document/content/guide/build/workflow/nodes/dataset_search(.en).mdx`，以及 `document/data/openapi/{en-translations,systemopenapi.zh-CN,systemopenapi.en}.json` 与多语言 SDK `/core/dataset/search` 产物。

---

## 3. 兼容边界与关键验证场景

1. **单模型零回归**：单模型多库或 `fullTextRecall` 走单组直通路径，不额外叠 RRF、不触发自动重排、计费与阈值过滤 100% 不变。
2. **A1 发布快照与运行期放行**：静态跨模型应用发布时，发布者有权则快照收录默认 Rerank，匿名外链/无权成员/离职发布者均可命中自动重排；发布者无权时不阻断发布；成员失效抛 `unAuthTeam` 时优雅降级 RRF，DB/Redis 异常照常抛出。
3. **2A 自动重排跳过余弦阈值**：`embedding` 与 `mixedRecall` 下 `isAutoReRank = true` 均跳过 `similarity` 过滤（`usingSimilarityFilter = false`）；仅显式 `usingReRank = true` 保留重排分阈值过滤；Rerank 抛错降级同样跳过 `similarity`。
4. **3A OpenAPI 显式关闭 rerank**：省略 `rerank` 触发多模型自动重排；显式传入 `rerank: { enabled: false }` 关闭自动重排、走纯 RRF 且零重排计费。
5. **4A `mixedRecall` 单次过滤 + 单次全局全文**：跨模型 `mixedRecall` 只做 1 次集合过滤与 1 次全局 `fullTextRecall`，按库维度提前短路无可读集合分组，再按 `embeddingWeight : (1 - embeddingWeight)` 与跨组向量 RRF 融合 1 次。
6. **5A 异构模型上限**：单次检索超过 10 种不同 Embedding 模型直接返回 `UserConfigError`。
7. **P1/P2 边界**：大写 Hex `datasetId` 正常分组与鉴权；`opsPerf` 多组聚合不覆写；多模型纯图 VLM 仅查 1 次；单组快路径支持 `stopSignal?.aborted` 前置中断；前端选库回填、标签展示与参数面板「自动」状态一致。

---

## 4. 实施待办清单

- [x] **Step 1：统一多源检索底座 & 分模型用量统计**（含 2A / 4A / 5A / P1 #6-#7 / P2 #2-#3）
- [x] **Step 2：四大检索入口、发布快照 A1 与分账计费适配**（含 A1 / 3A / P1 #6 / P2 #1）
- [x] **Step 3：前端选库器/参数面板对齐、6 语言 i18n 与中英文 OpenAPI/节点文档**（含 3A 文档 / P1 #8 / P2 #4）
- [x] **Step 4：自动化单测补齐、全门禁校验与 `pro/` 只读核查**
  - Vitest 18 个受影响套件全量通过；
  - `pnpm --filter @fastgpt/app typecheck`、`pnpm typecheck:test --diff`、`pnpm lint:diff`、`pnpm check:i18n-loaders` 全绿；
  - `pro/` 只读核查确认零不兼容引用。
