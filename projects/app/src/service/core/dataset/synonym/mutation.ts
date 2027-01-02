import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { DatasetQaTrainingRepoToken } from '@fastgpt/dal/db/repos/datasetQaTraining/repo';
import { DatasetSynonymRepoToken } from '@fastgpt/dal/db/repos/datasetSynonym/repo';
import type { DatasetSynonymDomainDTO } from '@fastgpt/dal/db/repos/datasetSynonym/repo.type';
import { DatasetSynonymMappingRepoToken } from '@fastgpt/dal/db/repos/datasetSynonymMapping/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { NormalizedSynonymMappingType } from '@fastgpt/global/core/dataset/synonym';
import {
  DatasetSynonymMutationTypeEnum,
  DatasetSynonymSchemaVersion
} from '@fastgpt/global/core/dataset/synonym';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import {
  assertDatasetSynonymEnabled,
  datasetSynonymService,
  invalidateDatasetSynonymMatcherCache
} from '@fastgpt/service/core/dataset/synonym/service';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { assertWritableDataset } from '@fastgpt/service/core/dataset/externalDataset/service';
import path from 'node:path';
import { registerRebuild, runRebuild } from '@fastgpt/service/core/dataset/training/rebuild';

import { hasBlockingDatasetTrainingTask } from '@fastgpt/service/core/dataset/training/orchestration';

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

/**
 * 原子切换当前同义词 matcher，并创建独立的同义词重建任务。
 * mapping、配置与重建任务在同一事务中提交；保留历史词表供差量比较。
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

  const { teamId, tmbId } = preAuthed
    ? preAuthed
    : await (async () => {
        const authed = await authDataset({
          req,
          authToken: true,
          authApiKey: true,
          datasetId,
          per: WritePermissionVal
        });
        assertWritableDataset(authed.dataset);
        return authed;
      })();
  const current =
    preloadedCurrent !== undefined
      ? preloadedCurrent
      : await datasetSynonymService.getConfig({ teamId, datasetId });

  if (type === DatasetSynonymMutationTypeEnum.delete && !current) {
    throw new ApiHttpError(404, '同义词配置不存在');
  }
  if (
    expectedSynonymId &&
    (current?._id !== normalizeEntityId(expectedSynonymId) ||
      current?.version !== expectedFileVersion)
  ) {
    throw new ApiHttpError(409, '同义词配置已变化，请刷新页面后重试');
  }
  if (type === DatasetSynonymMutationTypeEnum.upload && current?.enabled) {
    throw new ApiHttpError(409, '知识库已配置同义词，请使用更新接口');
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
  const scope = { teamId: String(teamId), datasetId: String(datasetId) };
  const task = await runInTransaction(
    async (tx) => {
      const dataset = await injectRepo(DatasetRepoToken).findById({
        id: String(datasetId),
        teamId: String(teamId),
        activeOnly: true,
        tx
      });
      if (!dataset) throw new ApiHttpError(404, 'Dataset not found');
      if (await hasBlockingDatasetTrainingTask(scope, tx)) {
        // 并发上传的另一方可能已提交词表并开始重建。仍优先提示旧快照已失效，避免用户直接重试覆盖。
        const latest = await datasetSynonymService.getConfig({ ...scope, tx });
        if (latest?._id !== current?._id || latest?.version !== current?.version)
          throw new ApiHttpError(409, '同义词配置已变化，请刷新页面后重试');
        throw new ApiHttpError(409, '知识库正在训练或者重建中，请稍后再修改同义词');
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
          throw new ApiHttpError(409, '同义词配置已变化，请刷新页面后重试');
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
            throw new ApiHttpError(409, '同义词配置已变化，请刷新页面后重试');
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
      const result = await registerRebuild({
        scope,
        target: {
          kind: 'synonym',
          tmbId: String(tmbId),
          vectorModelId: vectorModelData.modelId!,
          synonymVersion: fileVersion
        },
        tx
      });
      // 仅在事务成功提交后失效本地缓存，避免事务回滚期间误清或缓存旧状态。
      tx.afterCommit(() => invalidateDatasetSynonymMatcherCache({ teamId, datasetId }));
      return result;
    },
    {
      repos: [
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        DatasetDataRepoToken,
        DatasetQaTrainingRepoToken,
        DatasetSynonymRepoToken,
        DatasetSynonymMappingRepoToken
      ]
    }
  );
  const affectedDataCount = await runRebuild({ scope, task });

  return {
    synonymId,
    fileName: mappings.length > 0 ? normalizedFileName : '',
    size,
    uploadTime: now,
    fileVersion,
    affectedDataCount
  };
};
