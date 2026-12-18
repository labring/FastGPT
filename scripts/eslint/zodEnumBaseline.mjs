// @ts-check

/**
 * 存量裸写 `z.enum()` / `z.nativeEnum()` 文件基线（按 P1–P3 分批迁移收口）。
 *
 * - 本清单内文件暂按 `warn` 告警，不阻断无关 PR；完成某个文件改造后应将其从本清单移除，自动升级为 `error` 门禁。
 * - 严禁向本清单新增文件；所有新增或新建的源码文件默认强制执行 `error`。
 */
export const legacyZodEnumFiles = [
  'packages/dal/db/repos/appTemplate/repo.type.ts',
  'packages/dal/db/repos/teamDiscountCoupon/repo.type.ts',
  'packages/dal/db/repos/teamSubCoupon/repo.type.ts',
  'packages/global/core/ai/agent/type.ts',
  'packages/global/core/ai/auxiliaryGeneration/type.ts',
  'packages/global/core/ai/llm/type.ts',
  'packages/global/core/ai/skill/type.ts',
  'packages/global/core/app/formEdit/type.ts',
  'packages/global/core/app/jsonschema.ts',
  'packages/global/core/app/tool/httpTool/type.ts',
  'packages/global/core/app/tool/systemTool/type/admin.ts',
  'packages/global/core/app/tool/systemTool/type/base.ts',
  'packages/global/core/app/type.ts',
  'packages/global/core/app/variable/type.ts',
  'packages/global/core/chat/type.ts',
  'packages/global/core/workflow/builder/type.ts',
  'packages/global/core/workflow/editor/issueCode.ts',
  'packages/global/core/workflow/migration/legacy/schema.ts',
  'packages/global/core/workflow/migration/schema.ts',
  'packages/global/core/workflow/runtime/type.ts',
  'packages/global/core/workflow/template/system/aiChat/type.ts',
  'packages/global/core/workflow/template/type.ts',
  'packages/global/core/workflow/type/edge.ts',
  'packages/global/core/workflow/type/io.ts',
  'packages/global/core/workflow/type/node.ts',
  'packages/global/openapi/admin/wallet/coupon/api.ts',
  'packages/global/openapi/core/ai/api.ts',
  'packages/global/openapi/core/ai/model/api.ts',
  'packages/global/openapi/core/ai/model/summary.ts',
  'packages/global/openapi/core/ai/skill/api.ts',
  'packages/global/openapi/core/app/common/api.ts',
  'packages/global/openapi/core/app/folder/api.ts',
  'packages/global/openapi/core/app/httpTools/api.ts',
  'packages/global/openapi/core/app/template/api.ts',
  'packages/global/openapi/core/app/tool/api.ts',
  'packages/global/openapi/core/app/toolSet/api.ts',
  'packages/global/openapi/core/chat/controler/api.ts',
  'packages/global/openapi/core/workflow/api.ts',
  'packages/global/openapi/core/workflow/builder/api.ts',
  'packages/global/openapi/support/wallet/discountCoupon/api.ts',
  'packages/global/support/wallet/usage/filter.ts',
  'packages/service/core/ai/embedding/index.ts',
  'packages/service/core/workflow/dispatch/ai/agent/type.ts',
  'packages/workflow-core/src/domain/diagnostic.ts'
];
