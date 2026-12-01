import { isProVersion } from '@fastgpt/service/common/system/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetSearchRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetSearchRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionSearchRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionSearchRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetSearchParams } from '@fastgpt/global/core/dataset/search/type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { isDebugToolSource } from '@fastgpt/global/core/app/tool/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { search } from '@fastgpt/service/core/dataset/search/service';
import { createDatasetSearchRuntime } from '@fastgpt/service/core/dataset/search/runtime';
import type { DatasetSearchRuntime } from '@fastgpt/service/core/dataset/search/type';
import { findFirstDatasetSearchVlmModel } from '@fastgpt/service/core/dataset/search/vlm';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { getTmbInfoByTmbId } from '@fastgpt/service/support/user/team/controller';
import {
  assertAuthModels,
  getAuthorizedModelIds
} from '@fastgpt/service/support/permission/model/auth';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import type { ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import {
  assertTeamFrequencyLimit,
  LimitTypeEnum
} from '@fastgpt/service/common/api/frequencyLimit';
import { checkTeamAIPoints } from '@fastgpt/service/support/permission/teamLimit';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';
import { createUsage, pushChatItemUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import type { InvokeSessionType } from '@fastgpt/service/support/invoke/type';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);
const defaultDatasetRepo = injectRepo(DatasetSearchRepoToken);
const defaultDatasetCollectionRepo = injectRepo(DatasetCollectionSearchRepoToken);

const isDebugInvokeToolId = (toolId?: string): boolean => {
  const trimmedToolId = toolId?.trim() ?? '';
  if (trimmedToolId === '') {
    return false;
  }
  return (
    trimmedToolId.startsWith('debug:') ||
    trimmedToolId.startsWith('debug-') ||
    isDebugToolSource(trimmedToolId)
  );
};

/**
 * 组装反向调用场景的知识库检索运行时适配：
 * - 命中当前工作流发布快照中 `authorizedDatasetIds` 的知识库，仅校验存在、未删除及团队归属，
 *   跳过成员级 Dataset / Collection / Embedding 模型 ACL（沿用应用发布者授权）；
 * - 未命中快照的知识库严格回退到运行成员的读权限与模型权限校验；
 * - 混合目标场景下，对快照知识库的非目录集合取并集，防止受限集合过滤误伤快照知识库召回。
 */
export const createInvokeDatasetSearchRuntime = ({
  authorizedDatasetIds = [],
  authorizedModelIds = [],
  modelHandle,
  datasetRepo = defaultDatasetRepo,
  datasetCollectionRepo = defaultDatasetCollectionRepo
}: {
  authorizedDatasetIds?: string[];
  authorizedModelIds?: string[];
  modelHandle?: ModelHandle;
  datasetRepo?: DatasetSearchRepository;
  datasetCollectionRepo?: DatasetCollectionSearchRepository;
}): DatasetSearchRuntime => {
  const authorizedDatasetIdSet = new Set(authorizedDatasetIds);
  const authorizedModelIdSet = new Set(
    authorizedModelIds.map((id) => normalizeEntityId(id.trim()))
  );
  const baseRuntime = createDatasetSearchRuntime({ modelHandle });

  return {
    permissions: {
      loadReadableDataset: async ({ actor, datasetId }) => {
        if (authorizedDatasetIdSet.has(datasetId)) {
          const dataset = await datasetRepo.findActiveSearchTargetById({
            datasetId,
            teamId: actor.teamId
          });
          if (!dataset) {
            throw DatasetErrEnum.unExist;
          }
          return dataset;
        }

        return baseRuntime.permissions.loadReadableDataset({ actor, datasetId });
      },
      resolveReadableCollectionIds: async ({ actor, datasetIds }) => {
        const snapshotIds = datasetIds.filter((id) => authorizedDatasetIdSet.has(id));
        const uncheckedIds = datasetIds.filter((id) => !authorizedDatasetIdSet.has(id));

        if (uncheckedIds.length === 0) {
          return undefined;
        }

        const uncheckedReadable = await baseRuntime.permissions.resolveReadableCollectionIds({
          actor,
          datasetIds: uncheckedIds
        });
        if (uncheckedReadable === undefined) {
          return undefined;
        }
        if (snapshotIds.length === 0) {
          return uncheckedReadable;
        }

        const snapshotCollectionIds = await datasetCollectionRepo.findNonFolderIdsByDatasetIds({
          teamId: actor.teamId,
          datasetIds: snapshotIds
        });

        return Array.from(new Set([...uncheckedReadable, ...snapshotCollectionIds]));
      }
    },
    resolveModels: async ({ actor, datasets, rerank, queryExtension }) => {
      const handle = modelHandle ?? (await getTeamModelHandle({ teamId: actor.teamId }));
      const hasUncheckedDataset = datasets.some(
        (dataset) => !authorizedDatasetIdSet.has(String(dataset._id))
      );
      const isPreAuthorizedExtensionModel = Boolean(
        queryExtension.enabled &&
        queryExtension.modelId &&
        authorizedModelIdSet.has(normalizeEntityId(queryExtension.modelId.trim()))
      );
      const needMemberModelAuth =
        hasUncheckedDataset ||
        rerank.enabled ||
        (queryExtension.enabled && !isPreAuthorizedExtensionModel);

      const modelActor = needMemberModelAuth
        ? actor.isRoot
          ? actor
          : {
              ...actor,
              teamPermission: (await getTmbInfoByTmbId({ tmbId: actor.tmbId })).permission
            }
        : undefined;
      const authorizedIds =
        needMemberModelAuth && modelActor
          ? await getAuthorizedModelIds({ actor: modelActor, handle })
          : undefined;

      const embeddings = datasets.map((dataset) => {
        const isSnapshotDataset = authorizedDatasetIdSet.has(String(dataset._id));
        return handle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
          type: 'embedding',
          ...(isSnapshotDataset ? {} : { authorizedIds })
        });
      });

      const rerankModel = rerank.enabled
        ? handle.getModelData(
            { modelId: rerank.modelId },
            { type: 'rerank', authorizedIds, fallbackToDefault: rerank.modelId === undefined }
          )
        : undefined;

      const extensionModel = queryExtension.enabled
        ? isPreAuthorizedExtensionModel
          ? handle.getModelData({ modelId: queryExtension.modelId }, { type: 'llm' })
          : handle.getModelData(
              { modelId: queryExtension.modelId },
              {
                type: 'llm',
                authorizedIds,
                fallbackToDefault: queryExtension.modelId === undefined
              }
            )
        : undefined;

      const modelIdsToAuth = [
        rerankModel?.modelId,
        isPreAuthorizedExtensionModel ? undefined : extensionModel?.modelId
      ].filter((id): id is string => Boolean(id));

      if (modelIdsToAuth.length > 0 && modelActor) {
        await assertAuthModels({
          actor: modelActor,
          handle,
          modelIds: modelIdsToAuth,
          action: 'use'
        });
      }

      return {
        embeddings,
        rerank: rerankModel,
        queryExtension: extensionModel,
        imageCaption: findFirstDatasetSearchVlmModel(datasets, handle)
      };
    },
    images: baseRuntime.images,
    recall: baseRuntime.recall
  };
};

/**
 * 插件反向调用知识库检索应用服务：
 * 复用统一知识库检索领域服务，并按 invoke session 注入快照授权、额度校验、插件/对话计费与埋点。
 */
export const searchDatasetForInvoke = ({
  params,
  session,
  resolveToolName,
  modelHandle
}: {
  params: DatasetSearchParams;
  session: InvokeSessionType;
  resolveToolName: () => Promise<string>;
  modelHandle?: ModelHandle;
}) =>
  search({
    params,
    context: {
      actor: {
        teamId: session.teamId,
        tmbId: session.tmbId,
        isRoot: session.isRoot ?? false
      },
      capabilities: { metadataFilter: Boolean(isProVersion()) }
    },
    deps: {
      ...createInvokeDatasetSearchRuntime({
        authorizedDatasetIds: session.authorizedDatasetIds,
        authorizedModelIds: session.authorizedModelIds,
        modelHandle
      }),
      beforeSearch: async () => {
        await assertTeamFrequencyLimit({
          teamId: session.teamId,
          type: LimitTypeEnum.chat
        });
        await checkTeamAIPoints(session.teamId);
      },
      onUsage: async ({ items }) => {
        if (items.length === 0) return;

        try {
          const phaseModuleNames = {
            embedding: i18nT('account_usage:embedding_index'),
            rerank: i18nT('account_usage:rerank'),
            queryExtension: i18nT('common:core.module.template.Query extension'),
            queryExtensionEmbedding: i18nT('account_usage:ai.query_extension_embedding'),
            imageCaption: i18nT('account_usage:image_parse')
          };
          const toolName = await resolveToolName();
          const list = items.map((item) => ({
            moduleName: phaseModuleNames[item.phase],
            modelId: item.model.modelId,
            inputTokens: item.inputTokens,
            outputTokens: item.outputTokens,
            cacheReadTokens: item.cacheReadTokens,
            cacheCreationTokens: item.cacheCreationTokens,
            amount: item.usedUserOpenAIKey ? 0 : formatModelChars2Points(item).totalPoints
          }));
          const totalPoints = list.reduce((sum, item) => sum + item.amount, 0);

          const usageId = session.usageId?.trim() ?? '';
          if (usageId !== '') {
            await pushChatItemUsage({
              teamId: session.teamId,
              usageId,
              nodeUsages: list.map((item) => ({
                moduleName: toolName,
                modelId: item.modelId,
                inputTokens: item.inputTokens,
                outputTokens: item.outputTokens,
                cacheReadTokens: item.cacheReadTokens,
                cacheCreationTokens: item.cacheCreationTokens,
                totalPoints: item.amount
              }))
            });
            return;
          }

          if (isDebugInvokeToolId(session.toolId)) {
            return;
          }

          await createUsage({
            teamId: session.teamId,
            tmbId: session.tmbId,
            appName: toolName,
            source: UsageSourceEnum.plugin,
            list,
            totalPoints
          });
        } catch (error) {
          logger.error('Failed to settle invoke dataset search usage', { error });
        }
      },
      onSearched: async ({ datasets }) => {
        try {
          pushTrack.datasetSearch({
            teamId: session.teamId,
            datasetIds: datasets.map((dataset) => String(dataset._id))
          });
        } catch (error) {
          logger.warn('Invoke dataset search tracking failed', { error });
        }
      }
    }
  });
