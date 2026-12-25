// @ts-check

/**
 * OceanBase 三态哨兵列存量白名单（只缩不扩棘轮）。
 *
 * 仅登记 CS-0 落盘时已存在 `/_is_null$/`、`/^explicit_null_mask$/`、`/^null_fields$/`、`/_set$/` 或 `/^indexes_state$/`
 * 物理列的 `oceanbase/table.ts`（主仓 12 个 + Pro 1 个 = 13 个）。
 * 后续 CS-1~CS-7 逐域原地清理 DDL 时只能从中删除对应路径，严禁新增或替换条目。
 *
 * 明确作用域：仅覆盖 `oceanbase/table.ts`（逐域单文件可收缩）；共享聚合文件 `oceanbase/migrations/registry.ts`
 * 不纳入文件级白名单，须随 `table.ts` 同步原地精简（`schema-drift-guard` 保障表名/DDL 合规与建表幂等，
 * 列级一致性当前由 PR 审查与实库对账保障）。
 *
 * 供根 `eslint.config.mjs` 的 `fastgpt/no-ob-null-sentinel-columns` 规则消费。
 */
export const OCEANBASE_NULL_SENTINEL_ALLOWLIST = Object.freeze([
  'packages/dal/db/repos/aiModel/oceanbase/table.ts',
  'packages/dal/db/repos/app/oceanbase/table.ts',
  'packages/dal/db/repos/chat/oceanbase/table.ts',
  'packages/dal/db/repos/chatItem/oceanbase/table.ts',
  'packages/dal/db/repos/datasetData/oceanbase/table.ts',
  'packages/dal/db/repos/resourcePermission/oceanbase/table.ts',
  'packages/dal/db/repos/team/oceanbase/table.ts',
  'packages/dal/db/repos/teamMember/oceanbase/table.ts',
  'packages/dal/db/repos/teamSubCoupon/oceanbase/table.ts',
  'packages/dal/db/repos/teamSubscription/oceanbase/table.ts',
  'packages/dal/db/repos/usage/oceanbase/table.ts',
  'packages/dal/db/repos/user/oceanbase/table.ts',
  'pro/admin/src/dal/db/repos/modelDeprecationInform/oceanbase/table.ts'
]);
