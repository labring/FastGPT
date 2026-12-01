import { injectRepo } from '@fastgpt/dal/db/container';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import type { AppLogKeysRepository } from '@fastgpt/dal/db/repos/appLogKeys/repo.type';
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

  /** 按应用 ID 删除该应用下的全部日志列配置记录（含跨团队管理写入与历史记录）。 */
  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    return this.repo.deleteByAppId({ appId, tx });
  }
}

export const appLogKeysService = new AppLogKeysService();
