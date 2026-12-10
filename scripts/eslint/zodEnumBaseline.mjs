// @ts-check

/**
 * 存量裸写 `z.enum()` / `z.nativeEnum()` 文件基线（按 P1–P3 分批迁移收口）。
 *
 * - 本清单内文件暂按 `warn` 告警，不阻断无关 PR；完成某个文件改造后应将其从本清单移除，自动升级为 `error` 门禁。
 * - 严禁向本清单新增文件；所有新增或新建的源码文件默认强制执行 `error`。
 */
export const legacyZodEnumFiles = [
  'packages/dal/db/repos/chatItemResponse/repo.type.ts',
  'packages/dal/db/repos/dataset/repo.type.ts',
  'packages/dal/db/repos/datasetTrainingError/repo.type.ts',
  'packages/dal/db/repos/teamSubCoupon/repo.type.ts',
  'packages/dal/db/repos/workflowCheckpoint/repo.type.ts',
  'packages/global/core/ai/auxiliaryGeneration/type.ts',
  'packages/global/core/ai/llm/type.ts',
  'packages/global/core/app/type.ts',
  'packages/global/core/chat/type.ts',
  'packages/global/core/dataset/type.ts',
  'packages/global/core/workflow/migration/legacy/schema.ts',
  'packages/global/core/workflow/runtime/type.ts',
  'packages/global/core/workflow/template/system/interactive/type.ts',
  'packages/global/core/workflow/type/io.ts',
  'packages/global/core/workflow/type/node.ts',
  'packages/global/openapi/admin/dashboard/api.ts',
  'packages/global/openapi/admin/wallet/coupon/api.ts',
  'packages/global/openapi/admin/wallet/pay/api.ts',
  'packages/global/openapi/admin/wallet/plan/api.ts',
  'packages/global/openapi/core/ai/model/references.ts',
  'packages/global/openapi/core/ai/model/summary.ts',
  'packages/global/openapi/core/ai/sandbox/api.ts',
  'packages/global/openapi/core/app/common/api.ts',
  'packages/global/openapi/core/app/folder/api.ts',
  'packages/global/openapi/core/app/template/api.ts',
  'packages/global/openapi/core/app/tool/api.ts',
  'packages/global/openapi/core/app/toolSet/api.ts',
  'packages/global/openapi/core/chat/api.ts',
  'packages/global/openapi/core/chat/controler/api.ts',
  'packages/global/openapi/core/dataset/api.ts',
  'packages/global/openapi/core/dataset/apiDataset/api.ts',
  'packages/global/openapi/core/dataset/data/api.ts',
  'packages/global/openapi/core/dataset/training/api.ts',
  'packages/global/openapi/plugin/invoke.ts',
  'packages/global/openapi/support/outLink/api.ts',
  'packages/global/openapi/support/user/team/member/api.ts',
  'packages/global/openapi/support/wallet/bill/api.ts',
  'packages/global/support/user/audit/type.ts',
  'packages/global/support/user/team/type.ts',
  'packages/global/support/wallet/bill/type.ts',
  'packages/global/support/wallet/sub/type.ts',
  'packages/global/support/wallet/usage/filter.ts',
  'packages/service/common/s3/sources/chat/type.ts',
  'packages/service/core/ai/sandbox/application/preview.ts',
  'projects/app/src/migration/tasks/4180/20261125_migrate_dataset_document_training/records.ts',
  'projects/app/src/pages/api/core/ai/sandbox/verifyTicket.ts'
];
