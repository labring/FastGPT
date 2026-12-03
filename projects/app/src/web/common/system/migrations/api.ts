import type {
  GetSystemMigrationFailedRecordsQuery,
  RetrySystemMigrationBody,
  StartSystemMigrationBody,
  SystemMigrationFailedRecordsResponse,
  SystemMigrationListResponse
} from '@fastgpt/global/migration/schema';
import { GET, POST } from '@/web/common/api/request';

const systemMigrationPath = '/admin/migrations';

/** 获取用于轮询的轻量任务列表，不包含 failedRecords 正文。 */
export const getSystemMigrationList = () =>
  GET<SystemMigrationListResponse>({ url: `${systemMigrationPath}/list` });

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
