import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import type { DatasetSynonymDomainDTO } from '@fastgpt/dal/db/repos/datasetSynonym/repo.type';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { UsageItemRepoToken } from '@fastgpt/dal/db/repos/usageItem/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { NormalizedSynonymMappingType } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetSynonymMutationTypeEnum,
  DatasetSynonymSchemaVersion
} from '@fastgpt/global/core/dataset/synonym';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService,
  invalidateDatasetSynonymMatcherCache
} from '@fastgpt/service/core/dataset/synonym/service';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import path from 'node:path';

import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { cleanupUnusedDatasetSynonymMappings } from '@fastgpt/service/core/dataset/synonym/controller';
import {
  hasBlockingDatasetTrainingTask,
  markDatasetDocumentRebuild
} from '@fastgpt/service/core/dataset/training/orchestration';
import { enqueueDatasetTrainingBatch } from '@fastgpt/service/core/dataset/training/runtime';

type DatasetSynonymMutationProps = {
  req: ApiRequestProps;
  datasetId: string;
  mappings: NormalizedSynonymMappingType[];
  fileName: string;
  size: number;
  /** 调用方（如 delete 路由）已完成写权限鉴权与配置读取时透传，避免重复鉴权与查库。 */
  auth?: { teamId: string; tmbId: string };
  current?: DatasetSynonymDomainDTO | null;
} & (
  | {
      type: DatasetSynonymMutationTypeEnum.upload;
      expectedSynonymId?: never;
      expectedFileVersion?: never;
    }
  | {
      type: DatasetSynonymMutationTypeEnum.update | DatasetSynonymMutationTypeEnum.delete;
      expectedSynonymId: string;
      expectedFileVersion: number;
    }
);

/** 同义词切换事务实际触及的全部仓储（含训练阻塞校验、重建标记、账单与历史映射回收）。 */
const DATASET_SYNONYM_MUTATION_TX_REPOS = [
  DatasetRepoToken,
  DatasetCollectionRepoToken,
  DatasetDataRepoToken,
  DatasetQaTrainingRepoToken,
  UsageRepoToken,
  UsageItemRepoToken,
  DatasetSynonymRepoToken,
  DatasetSynonymMappingRepoToken
] as const;

/**
 * 原子切换当前同义词 matcher，并创建独立的同义词重建任务。
 * mapping、配置、data 标记和账单在同一事务中提交；保留历史词表供差量比较。
 *
 * 管理面边界：路由层只负责入参校验、鉴权和 response schema，本函数承载事务、
 * 队列忙校验、提交后入队和 matcher 缓存失效。管理页面由宿主产品实现（agent-builder
 * UI 已消费这套 API），本仓库只提供 API 契约，避免维护第二份管理实现；独立部署
 * 需要页面时直接调用 `pages/api/core/dataset/synonym/*` 即可，不需要改引擎。
 */
export const createDatasetSynonymMutation = async ({
  req,
  datasetId,
  mappings,
  fileName,
  size,
  expectedSynonymId,
  expectedFileVersion,
  type,
  auth: preAuthed,
  current: preloadedCurrent
}: DatasetSynonymMutationProps) => {
  assertDatasetSynonymEnabled();

  const { teamId, tmbId } =
    preAuthed ??
    (await authDataset({
      req,
      authToken: true,
      authApiKey: true,
      datasetId,
      per: WritePermissionVal
    }));
  const current =
    preloadedCurrent !== undefined
      ? preloadedCurrent
      : await datasetSynonymService.getConfig({ teamId, datasetId });

  if (type === DatasetSynonymMutationTypeEnum.delete && !current) {
    throw new Error('同义词配置不存在');
  }
  if (
    expectedSynonymId &&
    (current?._id !== normalizeEntityId(expectedSynonymId) ||
      current?.version !== expectedFileVersion)
  ) {
    throw new Error('同义词配置已变化，请刷新页面后重试');
  }
  if (type === DatasetSynonymMutationTypeEnum.upload && current?.enabled) {
    throw new Error('知识库已配置同义词，请使用更新接口');
  }

  const synonymId = current?._id ?? createEntityId();
  const fileVersion = (current?.version ?? 0) + 1;
  // 空词表版本记为「按原文索引」，后续差量重建不能把它当作快照丢失而全量重算。
  const emptyVersions =
    mappings.length === 0
      ? [...new Set([...(current?.emptyVersions ?? []), fileVersion])]
      : (current?.emptyVersions ?? []).filter((version) => version !== fileVersion);
  const now = new Date();
  const normalizedFileName = path.basename(fileName) || 'synonyms.csv';
  const modelHandle = await getTeamModelHandle({ teamId });
  const { affectedDataCount, collectionIds } = await runInTransaction(
    async (tx) => {
      const dataset = await injectRepo(DatasetRepoToken).findById({
        id: String(datasetId),
        teamId: String(teamId),
        activeOnly: true,
        tx
      });
      if (!dataset) throw new Error('Dataset not found');
      if (await hasBlockingDatasetTrainingTask({ teamId, datasetId }, tx)) {
        throw new Error('知识库正在训练或者重建中，请稍后再修改同义词');
      }
      // 事务内先争用/切换聚合根配置版本再写 mappings：防止双并发首传相同标准词时先撞上映射唯一索引而暴露底层错误。
      if (current) {
        const updated =
          mappings.length > 0
            ? await datasetSynonymService.activateVersion({
                data: {
                  id: synonymId,
                  teamId,
                  datasetId,
                  expectedVersion: current.version,
                  version: fileVersion,
                  fileName: normalizedFileName,
                  size,
                  uploadTime: now,
                  uploaderId: tmbId,
                  emptyVersions,
                  schemaVersion: DatasetSynonymSchemaVersion,
                  updateTime: now
                },
                tx
              })
            : await datasetSynonymService.disableVersion({
                data: {
                  id: synonymId,
                  teamId,
                  datasetId,
                  expectedVersion: current.version,
                  version: fileVersion,
                  emptyVersions,
                  schemaVersion: DatasetSynonymSchemaVersion,
                  updateTime: now
                },
                tx
              });
        if (!updated) {
          throw new Error('同义词配置已变化，请刷新页面后重试');
        }
      } else {
        try {
          await datasetSynonymService.createConfig({
            data: {
              _id: synonymId,
              teamId,
              datasetId,
              fileName: normalizedFileName,
              size,
              uploadTime: now,
              uploaderId: tmbId,
              version: fileVersion,
              enabled: true,
              emptyVersions,
              schemaVersion: DatasetSynonymSchemaVersion,
              updateTime: now
            },
            tx
          });
        } catch (error) {
          // 首次上传双并发命中 (teamId, datasetId) 唯一索引时，与版本更新冲突统一提示文案。
          if (isDbUniqueConflictError(error)) {
            throw new Error('同义词配置已变化，请刷新页面后重试');
          }
          throw error;
        }
      }

      // 复用 DAL 分块顺序写入，避免单个批量命令接近 MongoDB 上限；任一失败均随外层事务回滚配置变更。
      if (mappings.length > 0) {
        await datasetSynonymService.createMappings({
          items: mappings.map((mapping) => ({
            logicalMappingId: createEntityId(),
            teamId,
            datasetId,
            synonymFileId: synonymId,
            fileVersion,
            standardizedTerm: mapping.standardizedTerm,
            normalizedStandardizedTerm: mapping.normalizedStandardizedTerm,
            synonymTerms: mapping.synonymTerms,
            normalizedSynonymTerms: mapping.normalizedSynonymTerms,
            allTerms: mapping.allTerms,
            fingerprint: mapping.fingerprint,
            createTime: now,
            updateTime: now
          })),
          tx
        });
      }

      const vectorModelData = modelHandle.getModelData(
        getDatasetModelReference(dataset, 'embedding'),
        {
          type: 'embedding'
        }
      );
      const result = await markDatasetDocumentRebuild(
        {
          teamId,
          tmbId,
          datasetId,
          vectorModelId: vectorModelData.modelId!,
          indexStatus: DatasetDataIndexStageEnum.rebuildSynonymPending,
          synonymVersion: fileVersion
        },
        tx
      );
      if (result.affectedDataCount === 0) {
        await cleanupUnusedDatasetSynonymMappings({ teamId, datasetId, tx });
      }
      // 仅在事务成功提交后失效本地缓存，避免事务回滚期间误清或缓存旧状态。
      tx.afterCommit(() => invalidateDatasetSynonymMatcherCache({ teamId, datasetId }));
      return result;
    },
    { repos: DATASET_SYNONYM_MUTATION_TX_REPOS }
  );
  await enqueueDatasetTrainingBatch({ teamId, collectionIds });

  return {
    synonymId,
    fileName: mappings.length > 0 ? normalizedFileName : '',
    size,
    uploadTime: now,
    fileVersion,
    affectedDataCount
  };
};
