# API 契约与审查规范

适用于 FastGPT Next.js API 的实现与审查。以同一路由的请求、权限、响应、OpenAPI Path 和实际调用方为核对单位。

## 开发与验证

1. 定位方法和路由，按[接口分类](#接口分类)确定文档与 SDK 范围。对比变更前后的请求与业务响应，核对主仓、Pro、CLI 和 SDK 中实际使用该接口的调用方。
2. 先改共享契约，再按[请求与响应](#请求与响应)落实入参校验、鉴权和响应校验。同步调用方，按需更新 [OpenAPI Path 与注册入口](#openapi-与-sdk)。
3. 新增或修改开放接口后，依次生成 SDK、运行契约测试并检查产物一致性。

   ```sh
   pnpm sdk:gen
   pnpm test packages/global/test/openapi/sdkContract.test.ts
   pnpm sdk:check
   ```

4. 从实际调用方验证正常请求和一个能暴露兼容或权限问题的反例，核对最终响应与副作用。列出受影响的路由、兼容性、SDK 产物和验证结果。

仅审查时按[审查检查清单](#审查检查清单)核对已有差异和证据，不修改文件或重新生成产物。

## 接口分类

| 类型 | 文档与 SDK | 运行时要求 |
| --- | --- | --- |
| 站内接口，仅有 `DevApiTagsMap` 标签 | 注册 Path，不声明 `x-fastgpt-sdk` | 按实际调用方鉴权和校验 |
| 开放接口，含 `SystemOpenApiTagMap` 且未弃用 | 注册 Path，显式声明 SDK 元数据并同步 SDK | 路由实际支持 API Key 鉴权，公开例外见下文 |
| 已弃用接口 | 保留兼容契约，移除 `x-fastgpt-sdk`，由替代接口声明 | 按[已发布契约](./syntax.md#契约兼容与跨仓联动)核对旧调用方 |
| 仅限系统管理员的一次性升级、迁移、修复或清洗 | 可省略 OpenAPI 声明、Path 和文件头信息 | 管理员接口使用 `authSystemAdmin`，仍须校验实际入参和业务响应 |

常规管理员产品接口（如模型配置、用户管理、系统配置）仍需维护文档。一次性清洗默认 dry-run，显式确认后才能写入。支持重复执行，分别报告成功、跳过和失败数量。无法确定修复值时跳过并报告。

## 请求与响应

- 接口专用 Schema 放在 `packages/global/openapi/` 的所属模块。文件头标明 API 名称、完整路径、方法、描述和标签。同一文件包含多个接口时分别标明。每个已定义的接口 Schema 都导出对应的 `z.infer` 类型，handler 显式声明返回类型。
- 按[Zod Schema 与 OpenAPI 风格](./syntax.md#zod-schema-与-openapi-风格)复用业务类型，按[枚举兼容规则](./syntax.md#zod-枚举变更与历史兼容)区分读写边界。接口字段补齐 `meta.description` 与 `meta.example`，包括嵌套对象与数组。区分允许缺省和允许 `null` 的字段。
- 有请求参数时，在同一次 `parseApiInput` 中传入实际使用的 `querySchema`、`bodySchema`、`paramsSchema`。无入参时省略校验和 OpenAPI 的请求声明。数据库记录、模型输出和业务响应分别用对应 Schema 校验，交给 [NextAPI](../../packages/service/common/http/entry.ts) 区分[请求错误与内部错误](../design/api/zod-request-parse-error-handling.md)。
- 有业务返回值时返回 `ResponseSchema.parse(result)`，Path 的成功响应复用该 Schema。空成功响应直接返回 `undefined`，Path 只保留状态码与说明。无业务值时不创建占位 Schema。
- 标准分页复用 [PaginationSchema](../../packages/global/openapi/api.ts)。有筛选条件时用 `createPaginationSchema` 保留 offset 和 pageNum 两种分支。响应优先用 `PaginationResponseSchema(itemSchema)`。专用兼容包装须就地说明原因。
- 根据[资源权限](./permission.md)选择鉴权函数和权限值，用鉴权结果中的团队与资源 ID 访问数据。关键写操作按[审计要求](./syntax.md#权限凭据与输入安全)记录，非关键或存在分歧时确认取舍。参考[应用日志列表](../../projects/app/src/pages/api/core/app/logs/list.ts)。

## OpenAPI 与 SDK

[应用日志合约](../../packages/global/openapi/core/app/log/api.ts)和[对应 Path](../../packages/global/openapi/core/app/log/index.ts)展示了请求、响应与方法的关联。模块须接入 [openAPIPaths](../../packages/global/openapi/path.ts)。

- 通用能力同时标注所属模块和使用它的业务模块。例如应用协作者接口同时标注协作者管理和应用权限管理。仅查询应用自身权限时只标注业务模块。仅实际开放接口加 API Key 标签。
- 开放接口通过 `authApiKey: true`、`authAppApiKey: true` 或等效封装支持 API Key。当前免鉴权例外为 `GET /core/ai/model/list`（`models.list()`），须同时登记在 [SDK 契约测试](../../packages/global/test/openapi/sdkContract.test.ts) 的 `SPECIAL_AUTH_OPEN_ROUTES` 和 `BaseClient` 运行时放行清单。
- 手动声明 `'x-fastgpt-sdk': { resource, method, streamMethod? }`。`resource` 使用小写点分路径，如 `apps.logs`；`method` 使用 camelCase。双模式 SSE 接口同时声明 `streamMethod`。方法名应稳定且全局无冲突，不从 URL 推断。非空成功响应声明 `responses[200].content`。

## 审查检查清单

以下项目按接口分类核对。标明具体路由、缺失项和调用方影响。

- [ ] 文档豁免有依据。非豁免接口的声明、Path、方法、标签与实际路由一致。
- [ ] 请求和业务响应有对应的运行时校验、导出类型与字段元信息。无业务值时未添加占位结构。
- [ ] 旧枚举可读，新写入和筛选按约束校验。新旧调用方均符合已发布契约。
- [ ] 权限范围、审计取舍和异常分类有依据。校验或权限失败时无业务写入。
- [ ] SDK 收录范围、鉴权与元数据一致。开放接口变更有生成结果、契约测试与产物一致性检查证据。

建议同时检查 Schema 复用、分页组合、字段约束与可空性。字段顺序及复杂逻辑注释按可读性评估。
