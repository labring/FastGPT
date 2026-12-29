import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

/** 统计活跃且引用指定第三方知识库插件的知识库数量（停用/卸载前提醒，绝不级联删除）。 */
export const countExternalDatasetsByPluginIds = async (pluginIds: readonly string[]) => {
  if (!pluginIds.length) return new Map<string, number>();
  const datasetRepo = injectRepo(DatasetRepoToken);
  if (!datasetRepo.countActiveByExternalPluginIds) {
    throw new DbConfigurationError(
      'DatasetRepository.countActiveByExternalPluginIds is not implemented for current dialect'
    );
  }
  return datasetRepo.countActiveByExternalPluginIds({ pluginIds });
};

/** 断言目标知识库非只读第三方知识库，防止写操作 API 绕过前端拦截。 */
export const assertWritableDataset = (dataset?: { type?: DatasetTypeEnum } | null) => {
  if (dataset?.type === DatasetTypeEnum.externalDataset) {
    throw new UserConfigError(
      'External datasets are read-only and do not support local collections or data mutations',
      i18nT('dataset:external_dataset_readonly')
    );
  }
};
