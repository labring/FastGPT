import {
  SystemMigrationPluginCategoryStatusSchema,
  SystemMigrationStatusSchema,
  type GetSystemMigrationFailedRecordsQuery,
  type RetrySystemMigrationBody,
  type StartSystemMigrationBody,
  type SystemMigrationFailedRecordsResponse,
  type SystemMigrationListResponse,
  type SystemMigrationPluginAvailabilityResponse,
  type SystemMigrationPluginCategorySummary
} from '@fastgpt/global/migration/schema';
import { GET, POST } from '@/web/common/api/request';
import { assertResponseObject, normalizeArrayResponse } from '@/web/common/api/readBoundary';

const systemMigrationPath = '/admin/migrations';

/** 获取用于轮询的轻量任务列表，不包含 failedRecords 正文，并在读边界校验响应结构与归一化跨版本状态。 */
export const getSystemMigrationList = async (): Promise<SystemMigrationListResponse> => {
  const response = assertResponseObject(
    await GET<SystemMigrationListResponse>({ url: `${systemMigrationPath}/list` }),
    'system migration list'
  );
  // 保留 JSON 时间字段原样，仅在读边界把任务与阶段跨版本状态归一化为合法枚举或 unknown。
  return {
    ...response,
    migrations: normalizeArrayResponse(response.migrations, (rawMigration) => {
      const migration = assertResponseObject(rawMigration, 'system migration item');
      return {
        ...migration,
        status: SystemMigrationStatusSchema.parse(migration.status),
        progress: normalizeArrayResponse(migration.progress, (rawProgress) => {
          const progress = assertResponseObject(rawProgress, 'system migration progress');
          return {
            ...progress,
            status: SystemMigrationStatusSchema.parse(progress.status)
          };
        })
      };
    })
  };
};

/** 仅请求把failed 重置为 pending，任务仍由 runner 获取 lease 后执行。 */
export const retrySystemMigration = (body: RetrySystemMigrationBody) =>
  POST({ url: `${systemMigrationPath}/retry`, data: body });

/** 用户打开错误弹窗时按需读取最近一次失败明细。 */
export const getSystemMigrationFailedRecords = ({
  migrationId,
  stageKey
}: GetSystemMigrationFailedRecordsQuery) =>
  GET<SystemMigrationFailedRecordsResponse>({
    url: `${systemMigrationPath}/failedRecords`,
    params: {
      migrationId,
      stageKey
    }
  });

/** 首次手动执行：仅入队，进度和恢复由 runner 统一管理。 */
export const startSystemMigration = (body: StartSystemMigrationBody) =>
  POST({ url: `${systemMigrationPath}/start`, data: body });

const normalizePluginCategorySummary = (
  rawCategory: SystemMigrationPluginCategorySummary,
  label: string
): SystemMigrationPluginCategorySummary => {
  const category = assertResponseObject(rawCategory, label);
  const status = SystemMigrationPluginCategoryStatusSchema.optional().parse(category.status);
  return {
    ...category,
    ...(status !== undefined ? { status } : {})
  };
};

/** 获取版本升级页的插件分类可用性与 Marketplace 连通汇总，并在读边界归一化跨版本分类状态枚举。 */
export const getSystemMigrationPluginAvailability =
  async (): Promise<SystemMigrationPluginAvailabilityResponse> => {
    const response = assertResponseObject(
      await GET<SystemMigrationPluginAvailabilityResponse>({
        url: `${systemMigrationPath}/pluginAvailability`
      }),
      'system migration plugin availability'
    );

    return {
      ...response,
      systemTools: normalizePluginCategorySummary(
        response.systemTools,
        'systemTools plugin availability'
      ),
      teamTools: normalizePluginCategorySummary(
        response.teamTools,
        'teamTools plugin availability'
      ),
      moderation: normalizePluginCategorySummary(
        response.moderation,
        'moderation plugin availability'
      )
    };
  };
