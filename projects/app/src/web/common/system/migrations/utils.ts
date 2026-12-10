import { SystemMigrationStatusEnum } from '@fastgpt/global/migration/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { getErrText } from '@fastgpt/global/common/error/utils';
import {
  SystemMigrationDependencyErrorResponseSchema,
  SystemMigrationStatusSchema,
  type SystemMigrationListItem,
  type SystemMigrationListResponse,
  type SystemMigrationProgressListItem
} from '@fastgpt/global/migration/schema';

/** API 依赖错误携带名称 key；展示时翻译正文与名称，普通错误沿用通用错误文本。 */
export const getSystemMigrationErrorText = (
  error: unknown,
  t: (key: string, options?: { name: string }) => string
): string => {
  const result = SystemMigrationDependencyErrorResponseSchema.safeParse(error);
  if (result.success) {
    return t(result.data.message, { name: t(result.data.data.prerequisiteNameKey) });
  }
  return t(getErrText(error, 'common:error.unKnow'));
};

export type SystemMigrationDisplayStatus =
  | SystemMigrationStatusEnum
  | 'reclaiming'
  | typeof UNKNOWN_ENUM_VALUE;

const displayStatusPriority: Record<SystemMigrationDisplayStatus, number> = {
  [SystemMigrationStatusEnum.failed]: 0,
  reclaiming: 1,
  [SystemMigrationStatusEnum.waiting]: 2,
  [SystemMigrationStatusEnum.running]: 3,
  [SystemMigrationStatusEnum.pending]: 4,
  [SystemMigrationStatusEnum.succeeded]: 5,
  [UNKNOWN_ENUM_VALUE]: 6
};

/** 将跨版本或非法状态字符串统一归一化为合法枚举或 unknown，避免前端查表越界。 */
export const normalizeSystemMigrationStatus = (
  status: unknown
): SystemMigrationListItem['status'] => SystemMigrationStatusSchema.parse(status);

/** 列表响应读边界归一化：保留 JSON 时间字段原样，仅归一化任务与阶段状态枚举。 */
export const normalizeSystemMigrationListResponse = (
  response: SystemMigrationListResponse
): SystemMigrationListResponse => ({
  ...response,
  migrations: response.migrations.map((migration) => ({
    ...migration,
    status: normalizeSystemMigrationStatus(migration.status),
    progress: migration.progress.map((progress) => ({
      ...progress,
      status: normalizeSystemMigrationStatus(progress.status)
    }))
  }))
});

/** 将过期 running 映射为等待接管态，避免页面仍把失联节点展示为正常执行中。 */
export const getSystemMigrationDisplayStatus = ({
  migration,
  serverTime
}: {
  migration: SystemMigrationListItem;
  serverTime: Date | string;
}): SystemMigrationDisplayStatus => {
  const status = normalizeSystemMigrationStatus(migration.status);
  if (
    status === SystemMigrationStatusEnum.running &&
    (!migration.leaseExpireAt ||
      new Date(migration.leaseExpireAt).getTime() <= new Date(serverTime).getTime())
  ) {
    return 'reclaiming';
  }
  return status;
};

/**
 * 按排查优先级排序升级任务列表：
 * 异常（执行失败、等待重试）→ 待执行（待手动执行）→ 执行中 → 等待中（等待执行）→ 已完成；
 * 同状态保持原始默认顺序，且不修改原数组。
 */
export const sortSystemMigrationsForDisplay = ({
  migrations,
  serverTime
}: {
  migrations: readonly SystemMigrationListItem[];
  serverTime: Date | string;
}): SystemMigrationListItem[] =>
  migrations
    .map((migration, index) => ({
      migration,
      index,
      priority: displayStatusPriority[getSystemMigrationDisplayStatus({ migration, serverTime })]
    }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .map(({ migration }) => migration);

/** 未提供完整计数时不计算百分比；已处理数由页面单独展示，显式空任务完成后为 100%。 */
export const getSystemMigrationProgressPercent = (progress: SystemMigrationProgressListItem) => {
  const status = normalizeSystemMigrationStatus(progress.status);
  const current = progress.current;
  const total = progress.total;
  if (current === undefined || total === undefined) return undefined;
  if (total === 0) return status === SystemMigrationStatusEnum.succeeded ? 100 : 0;
  return Math.min(100, Math.round((current / total) * 100));
};
