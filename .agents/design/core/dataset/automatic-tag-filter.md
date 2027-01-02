# 自动标签过滤（Automatic Tag Filter）实现结论

更新：2026-12-31
范围：`packages/global`、`packages/service`、`packages/workflow-core`、`packages/web`、`projects/app`。

## 1. 数据契约

- 沿用 `collectionFilterMatch` 三态：关闭 `undefined`（或 `{ logic: 'AND', mode: 'auto', conditions: [], open: false }`）；手动为既有结构化值/旧版字符串/变量引用；自动为 `{ logic: 'AND', mode: 'auto', conditions: [] }`（可带 `open`）。
- `isActiveAutoDatasetTagFilterValue`（`mode === 'auto' && open !== false`，兼容对象与 JSON 字符串）用于 dispatch、模型槽位校验、资源收集与前端 modelData；`isAutoDatasetTagFilterValue` 仅表示带自动模式标记。
- `formatCollectionFilterMatchParam` 对生效的自动值保留 JSON 字符串（含内嵌 `collectionFilterModelId`），对 `open: false` 返回 `undefined`。
- `collectionFilterModelId` 只作为工作流 `datasetSearchNode` 的「标签模型」输入存在（`workflowSystemModelSlots` 的 `collection_filter` 槽位，`defaultWhenEmpty: false`），并以 `collectionFilterModel` 作为旧名通道（与重排、问题优化槽位同一套「稳定 ID + 旧名」解析）；Agent 复用主模型，知识库参数内不再维护该槽位（`workflowDatasetParamModelSlots` 只含重排与问题优化），运行时直接取主模型 `llmModel`；表单应用在表单转图时把主模型引用显式写入该槽位（稳定 ID 写 `collectionFilterModelId`，只有旧名时写 `collectionFilterModel`），聊天图与沙箱工具图共用同一份引用，前端预检与服务端 `formatModels` 口径一致，不再从模板合并后的控件类型猜来源，也不要求选择没有入口的模型；工作流检索节点上用户可选的模型槽位仍需显式选择。
- 多轮工具 `systemTool-agentic-search` 的 `collectionFilterMatch` 为 `hidden` 字符串入参；`collectionFilterModelId` 只内嵌在 marker 中，不写入工具 `config` 顶层或 `inputs`。
- DAL 读契约：`DatasetCollectionTagV2Repo.listForCatalog`（可选能力，仅 Mongo 实现）返回 `{ rows, exceeded }`。`rows` 为解析后的标签定义行（最多 `limit` 行），`exceeded` 在解析之前按原始行数判定（原始行数超过 `limit` 即为 true）：脏行同样占用读取额度并计入原始行数，解析后不进入 `rows`；调用方按 `exceeded` 直接降级为无过滤，不再依赖解析后的行数长度。全量回退路径（`listByDataset`）只能按解析后的数量判断，可能低估原始规模。

## 2. 抽取模块

`packages/service/core/ai/functions/metadataFilter.ts` 的 `extractMetadataFilter({ query, datasetIds, model, teamId, userKey?, signal? })`：

1. 标签目录：按 `teamId + datasetIds` 调 `DatasetCollectionTagV2Repo.listForCatalog`（可选能力，仅 Mongo 实现；缺失时降级为 `listByDataset` 全量读取），按 `(tag, tagType)` 去重取并集；读取端限制单库行数（上限 100，仓储内部多读一条并按原始行数给出 `exceeded`）与单标签选项数（50）；读取按作用域内唯一的 `tag` 排序，命中 `teamId_1_datasetId_1_tag_1` 复合索引，limit 在索引层早停（不再扫描目标作用域全部文档后排序）；单库超限或目录总量超预算时立即停止后续批次并降级为无过滤；目录为空或已取消直接返回 `undefined`，不调模型。
2. Prompt：固定 system + 单条 user JSON（`{ query, fields }`），无 few-shot；仅允许目录内 tag、白名单操作符与匹配 `tagType` 的值，禁止 SQL/Mongo/正则与不存在的标签；用户输入与标签选项作为数据不执行指令；提示词里按标签类型列出的可用操作符由同一份 `allowedOpsByTagType` 生成（`array` 只含 `$contains`/`$notContains`/`$empty`/`$notEmpty`），与执行器口径一致。
3. 调用：请求前按实际序列化消息（系统提示 + 用户问题 + 标签选项）统计 token，输入预算复用 `packages/service/core/ai/llm/compress/budget.ts` 的 `calculateContextBudget`（输出预留按 `maxContext` 比例封顶，再与模型自身窗口取小，`maxResponse >= maxContext` 的模型仍保留可用输入预算），超过输入预算时直接降级为无过滤，不发起必然失败的请求；空问题在读目录前直接返回；随后 `createLLMResponse`（`getLowestReasoningEffort`、用户 Key、停止信号）；返回 `value`、`filter`、`requestId`、`seconds` 与完整的 `usage`（直接沿用 `LLMResponse['usage']` 契约，含 token/cache 字段、`usedUserOpenAIKey` 与上游 `calls` 调用明细，保留上游明确给出的总 token），调用方不再平行复制 token 字段。
4. 校验：`parseJsonArgs`（Markdown 代码块/JSON5 容错）→ `MetadataFilterResultSchema` → `normalizeConditions` 仅保留目录内 `(tag, tagType)`（tag trim，`tagType` 取目录值）、`op` 同时在安全白名单（`$eq/$ne/$contains/$notContains/$startsWith/$endsWith/$gt/$gte/$lt/$lte/$empty/$notEmpty`）与 `tagType` 支持集合内、且值类型匹配（number 有限数值、datetime 时间戳或可解析时间字符串、array 非空字符串数组且 `$contains/$notContains` 接受标量、string 非空字符串、`$empty/$notEmpty` 不要求值）的条件 → `DatasetTagFilterValueSchema` → `serializeDatasetTagFilterValue`。
5. 失败语义：底层异常向上抛出，由调用方 catch 后 fail-open 为无过滤并记录 warn；**未发起模型调用**（问题为空、目录为空、已取消、目录超预算、消息超输入预算）返回 `undefined` 且无用量；**模型已返回**（空回答、无效 JSON、返回后被取消）返回只携带用量的结果，`value`/`filter` 为 `undefined`，调用方仍须结算该次消耗。

## 3. 检索接入与计费

- 工作流检索节点（`dispatch/dataset/search.ts`）：`isProVersion() && isActiveAutoDatasetTagFilterValue(collectionFilterMatch) && nativeDatasetIds.length > 0` 时用 `loadWorkflowModelResource(collectionFilterModelId)` 取模型，`query = textQueries.join('\n')`、`datasetIds = nativeDatasetIds`（标签目录只存在于本地原生库，外部库不做空目录查询），抽取一次；只选外部库时没有本地标签目录、纯图片检索时没有可抽取的文本问题，两种情况都不加载标签模型也不发起抽取；自动标记本身不是静态过滤条件，只有抽取成功后才有可下发给召回侧的过滤值；成功写入 `nodeResponse.collectionFilterMatch = { ...value, mode: 'auto', filterTime }`。抽取用量与检索阶段共用 `createDatasetSearchUsageCollector` 账源，两处 dispatch 只关联模型并整体登记 `usage`，由归集器统一按 `modelCallCharges` 展开上游调用明细（总 token 以上游返回为准而非输入输出之和），积分以 `formatModelChars2Points` 计入 `nodeUsages`（用户 Key 时积分 0）。
- Agent 普通检索（`dispatch/ai/agent/sub/dataset/index.ts`）：主模型 `llmModel`，`query = userQuery || query || ''`，标签目录按 `effectiveAppTeamId = appTeamId || teamId` 读取，且只按原生库读取（与工作流检索节点同一口径），只选外部库时不加载标签模型也不发起抽取；自动标记同样不下发为静态过滤条件；成功写入 `nodeResponse.collectionFilterMatch`，抽取 usage 计入 `usages`。
- 非 Pro 不抽取；`metadataFilterEnabled` 继续传给 `defaultSearchDatasetData`。

## 4. 原生 UI

- `DatasetParamsModal` 三态选择；应用/Agent 及 Agent 节点内联弹窗使用 `workflow:tag_filter_auto_tip_no_model`，工作流节点卡片与搜索参数弹窗使用 `workflow:tag_filter_auto_tip`（四语言文案与产品补丁一致，原 `tag_filter_auto_tip_agent` 已移除）。
- `WholeResponseContent` 读取 `collectionFilterMatch ?? toolRes.collectionFilterMatch`；`Row` 支持 `labelRight`，耗时位于「自动生成标签过滤条件」标题行右侧；`TagFilterConditions` 外层复用 `responseRowValueBoxStyles`，与其它字段值框同款；文案 `chat:auto_generated_tag_filter` =「自动生成标签过滤条件」。
- 日志条件行逐行校验：除标签/字段与操作符外，取值形态按标签类型判定（与抽取层 `normalizeConditionValue` 同口径）——number 只接受有限数字或非空数值字符串，datetime 只接受有限数字或可解析日期字符串，array 接受非空字符串列表（元素逐个校验）或单个非空字符串，string 与未知类型只接受非空字符串；对象值、数组越界值与缺值的有值操作符整行跳过（不再渲染 `[object Object]`、越界数组或空行），无值操作符（`$empty`/`$notEmpty`）与引用行保留。
- 知识库变动后的条件裁剪（`pruneTagFilterConditions` 与 `useDatasetTagFilterPrune`）跳过自动模式：`mode === 'auto'` 的值原样返回（自动过滤的条件恒为空，检索时按用户问题生成），空知识库时不再注入空手动行，也不再产生二次写回。共享裁剪入口是自动模式的唯一判定点，Hook 不再重复判断，避免同一语义在两处分叉。
- 原生 `$eq` 文案为「等于」；原生多轮工具清单未暴露 `collectionFilterMatch` 控件。
- 标签过滤模型输入框只在自动过滤生效时展示：判定走 `isCollectionFilterModelInputHidden`（`projects/app/src/global/core/workflow/datasetFilter.ts`），输入键集合由 `workflowSystemModelSlots` 的 `collection_filter` 槽位导出为 `collectionFilterModelInputKeys`，稳定 ID 与旧名两个通道同一份口径，旧名键残留的导入场景不再多出一个模型选择器。
- 该显隐只作用于知识库检索节点的系统槽位：判定同时要求输入键属于标签模型槽位、且该输入是检索节点的系统模型槽位（复用 `isWorkflowSystemModelInput` 的归属判断），节点类型由 `NodeSimple` 传给 `RenderInput`。外部工具可以自由声明同名参数（如 HTTP 子工具的必填 `collectionFilterModel`），隐藏它们会让画布上没有输入框可填，而运行与发布预检仍按普通必填输入要求该参数有值。
- `datasetTagFilterAuto` 与 `datasetTagFilter` 同属 `agentGeneratedDenyRenderTypes`：自动过滤的过滤条件由运行时按问题抽取，入参只表达开关，Agent 不生成自动标记本身。

## 5. 测试与验证结果

- 新增/更新并通过的测试：`packages/service/test/core/ai/functions/metadataFilter.test.ts`（20）、`packages/global/test/core/dataset/search/tagFilter.test.ts`（15）、`packages/global/test/common/workflow/model.format.test.ts`（3）、`packages/service/test/core/workflow/dispatch/ai/agent/sub/dataset.test.ts`（24）、`packages/service/test/core/workflow/dispatch/dataset/search.test.ts`（34）、`packages/dal/test/db/repos/datasetCollectionTagV2/repo.contract.test.ts`（16）、`packages/workflow-core/test/validation/model.test.ts`（47）、`projects/app/test/pageComponents/app/detail/Edit/SimpleApp/utils.test.ts`（25）、`projects/app/test/pageComponents/app/detail/Edit/SimpleApp/tagFilterModelReference.test.ts`（5）、`projects/app/test/pageComponents/app/detail/Edit/SimpleApp/tagFilterRenderType.test.ts`（4）、`projects/app/test/components/core/chat/components/WholeResponseModal/WholeResponseContent.test.ts`（8）、`packages/global/test/core/app/formEdit/agentGeneratedDeny.test.ts`（7）、`packages/global/test/core/workflow/modelConstants.test.ts`（1）、`projects/app/test/global/core/workflow/datasetFilter.test.ts`（9）、`projects/app/test/web/core/workflow/check/collectionFilterModelInput.test.ts`（2）。
- 门禁：`pnpm lint:diff --base upstream/main`（0 error / 0 warning）、`pnpm typecheck:test --diff upstream/main`（exit 0）、`pnpm --dir packages/workflow-core typecheck`（exit 0）、`pnpm --dir projects/app typecheck`（exit 0）、`packages/service` 的 `tsc --noEmit`（exit 0）、`pnpm --dir packages/dal typecheck`（exit 0）。

## 6. 已知限制

1. 标签目录为所选知识库并集；现有 DSL 无 dataset scope，单库特有标签可能作用于其他知识库。
2. 插件边界（agent-builder 的 assistant/agentic 路由）自动抽取未接入引擎 `usagePush`；引擎内两个 dispatch 路径已计费。
3. 抽取调用未设置独立短超时，沿用 `createLLMResponse` 默认超时。
4. `DatasetCollectionTagV2Repo.listForCatalog` 为可选能力（Type 2）：**OceanBase 适配待办**，本 PR 不混入 OB 实现。OceanBase 主方言下调用方降级为 `listByDataset` 全量读取，并按解析后的返回条数判定超限——原始行数信号在 OB 侧暂不可得，脏行在解析阶段已被跳过，回退路径的计数可能低估原始规模；适配时需在 OB 实现里同样补齐 `{ rows, exceeded }` 并恢复相同边界测试。建议按 P1 排入 `needs-oceanbase-adapt`。
5. 旧版简易应用只持久化主模型名称（`aiSettings.model`）：表单转图把旧名写入标签模型的旧名通道，旧名同样按系统模型名称解析；名称无法解析时仍需在模型选择器重新指定主模型。本次改动前保存的存量图（只有隐藏的 `collectionFilterModelId` 输入）继续按存量隐藏控件判定派生，读取主模型引用时兼容沙箱工具图的 `toolCall` 节点。
