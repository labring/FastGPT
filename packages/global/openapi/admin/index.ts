import type { OpenAPIPath } from '../type';
import { AdminAppsPath } from './app';
import { DashboardPath } from './dashboard';
import { AdminDatasetsPath } from './dataset';
import { AdminLicensePath } from './license';
import { AdminOpsAgentSandboxPath } from './ops/agentSandboxPath';
import { AdminOpsPerformancePath } from './ops/performancePath';
import { AdminOpsQueuePath } from './ops/queuePath';
import { AdminAppRegistrationPath } from './support/appRegistration';
import { AdminSystemPath } from './system';
import { AdminModelStatusPath } from './system/model/statusPath';
import { AdminTeamsPath } from './team';
import { AdminUsersPath } from './user';
import { AdminWalletPath } from './wallet';

/** 管理员接口总路由，统一作为 DevAPI 的管理员接口入口。 */
export const AdminPath: NonNullable<OpenAPIPath> = {
  ...AdminAppsPath,
  ...AdminAppRegistrationPath,
  ...DashboardPath,
  ...AdminDatasetsPath,
  ...AdminLicensePath,
  ...AdminOpsAgentSandboxPath,
  ...AdminOpsPerformancePath,
  ...AdminOpsQueuePath,
  ...AdminSystemPath,
  ...AdminModelStatusPath,
  ...AdminTeamsPath,
  ...AdminUsersPath,
  ...AdminWalletPath
};
