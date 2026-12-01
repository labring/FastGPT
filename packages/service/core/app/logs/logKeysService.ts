import { injectRepo } from '@fastgpt/dal/db/container';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import type {
  AppLogKeysRecordDTO,
  AppLogKeysRepository
} from '@fastgpt/dal/db/repos/appLogKeys/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { AppLogKeysType } from '@fastgpt/global/core/app/logs/type';
import { normalizeAppLogKeys } from '@fastgpt/global/core/app/logs/utils';

export type AppLogKeysServiceDeps = {
  repo?: AppLogKeysRepository;
};

/** 应用日志列配置领域服务，通过构造函数依赖注入实现单测零 Mock 隔离。 */
export class AppLogKeysService {
  private readonly repo: AppLogKeysRepository;

  constructor(deps: AppLogKeysServiceDeps = {}) {
    this.repo = deps.repo ?? injectRepo(AppLogKeysRepoToken);
  }

  /** 按团队与应用 ID 查询原始日志列配置记录（不做归一化或补齐）。 */
  async findByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppLogKeysRecordDTO | null> {
    return this.repo.findByTeamAndApp({ teamId, appId, tx, useReadReplica });
  }

  /** 读取应用日志列配置并补齐缺失默认列（纯读操作，不写回数据库）。 */
  async getLogKeys({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppLogKeysType[]> {
    const record = await this.repo.findByTeamAndApp({ teamId, appId, tx, useReadReplica });
    return normalizeAppLogKeys(record?.logKeys);
  }

  /** 归一化日志列配置并持久化到仓储。 */
  async updateLogKeys({
    teamId,
    appId,
    logKeys,
    tx
  }: {
    teamId: string;
    appId: string;
    logKeys: readonly AppLogKeysType[];
    tx?: DbSession;
  }): Promise<AppLogKeysType[]> {
    const normalized = normalizeAppLogKeys(logKeys);
    await this.repo.upsert({
      data: {
        teamId,
        appId,
        logKeys: normalized
      },
      tx
    });
    return normalized;
  }

  /** 按团队与应用 ID 删除日志列配置记录。 */
  async deleteByTeamAndApp({
    teamId,
    appId,
    tx
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    return this.repo.deleteByTeamAndApp({ teamId, appId, tx });
  }
}

export const appLogKeysService = new AppLogKeysService();
