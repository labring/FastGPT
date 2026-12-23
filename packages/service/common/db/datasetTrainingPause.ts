import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import {
  createOceanBaseDatasetTrainingPauseRepository,
  type DatasetTrainingPause,
  type DatasetTrainingPauseIdentity,
  type DatasetTrainingPauseRepository,
  type DatasetTrainingPauseState
} from '@fastgpt/dal/db/oceanbase/datasetTrainingPause/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { getConfiguredDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { resolveTransactionDialect } from '@fastgpt/dal/db/transaction';

export type {
  DatasetTrainingPause,
  DatasetTrainingPauseIdentity,
  DatasetTrainingPauseRepository,
  DatasetTrainingPauseState
};

/**
 * 判断当前数据库上下文下的知识库/集合训练编排是否应启用 OceanBase 有界编排路径。
 * - Mongo 主方言或混库模式下 `Dataset` / `DatasetCollection` 仍为 Mongo-only 时返回 `false`，保持原 Mongo 路径零改动；
 * - 混库下若仅一方支持 OceanBase，会由 `resolveTransactionDialect` 按既有 fail-closed 规则抛 `DbConfigurationError`。
 */
export const isOceanBaseDatasetTrainingOrchestrationActive = (): boolean =>
  resolveTransactionDialect([DatasetRepoToken, DatasetCollectionRepoToken]) === 'oceanbase';

/**
 * 用于后台恢复/团队删除收尾等非请求关键路径的无异常判定：仅当主方言为 `oceanbase`
 * 且 `Dataset` / `DatasetCollection` 均已提供 OceanBase 实现时返回 `true`。
 */
export const canRunOceanBaseDatasetTrainingOrchestrationRecovery = (): boolean =>
  getConfiguredDbRuntime()?.dialect === 'oceanbase' &&
  DatasetRepoToken.supportsDialect('oceanbase') &&
  DatasetCollectionRepoToken.supportsDialect('oceanbase');

/** 获取 OceanBase 专用 `dataset_training_pauses` 内部协调表仓储实例。 */
export const getOceanBaseDatasetTrainingPauseRepo = (): DatasetTrainingPauseRepository =>
  createOceanBaseDatasetTrainingPauseRepository(getDbRuntime('oceanbase'));

/** 在 OceanBase 有界编排路径内校验 `DatasetRepository` 已提供必需的可选编排方法，缺失时 fail-closed。 */
export const requireOceanBaseDatasetRepoMethod = <
  K extends 'findTrainingGate' | 'lockForTrainingCommit'
>(
  repo: DatasetRepository,
  method: K
): NonNullable<DatasetRepository[K]> => {
  const fn = repo[method];
  if (typeof fn !== 'function') {
    throw new DbConfigurationError(
      `OceanBase DatasetRepository is missing required bounded-orchestration method "${method}"`
    );
  }
  return fn.bind(repo) as NonNullable<DatasetRepository[K]>;
};

/** 在 OceanBase 有界编排路径内校验 `DatasetCollectionRepository` 已提供必需的可选编排方法，缺失时 fail-closed。 */
export const requireOceanBaseDatasetCollectionRepoMethod = <
  K extends
    | 'bumpOrInitializeTrainingWithPauseGuard'
    | 'revokeActiveTrainingCollections'
    | 'pauseOwnedTrainingRunWithDatasetId'
    | 'listActiveTeamTrainingPageForOrchestration'
    | 'pauseTeamTrainingCollectionsForOrchestration'
>(
  repo: DatasetCollectionRepository,
  method: K
): NonNullable<DatasetCollectionRepository[K]> => {
  const fn = repo[method];
  if (typeof fn !== 'function') {
    throw new DbConfigurationError(
      `OceanBase DatasetCollectionRepository is missing required bounded-orchestration method "${method}"`
    );
  }
  return fn.bind(repo) as NonNullable<DatasetCollectionRepository[K]>;
};
