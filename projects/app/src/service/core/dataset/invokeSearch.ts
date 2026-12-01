import { isProVersion } from '@fastgpt/service/common/system/constants';
import type { DatasetSearchParams } from '@fastgpt/global/core/dataset/search/type';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { isDebugToolSource } from '@fastgpt/global/core/app/tool/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { search } from '@fastgpt/service/core/dataset/search/service';
import type {
  DatasetSearchActor,
  DatasetSearchRuntime
} from '@fastgpt/service/core/dataset/search/type';
import { defaultSearchDatasetData } from '@fastgpt/service/core/dataset/search/index';
import { findFirstDatasetSearchVlmModel } from '@fastgpt/service/core/dataset/search/vlm';
import { getDatasetModelReference } from '@fastgpt/service/core/dataset/model';
import { MongoDataset } from '@fastgpt/service/core/dataset/schema';
import { MongoDatasetCollection } from '@fastgpt/service/core/dataset/collection/schema';
import mongoose from '@fastgpt/service/common/mongo';
import { isAuthorizedTempFileS3Key } from '@fastgpt/service/common/s3/sources/temp/key';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { authDatasetByTmbId } from '@fastgpt/service/support/permission/dataset/auth';
import { resolveReadableCollectionIds } from '@fastgpt/service/support/permission/collection/auth';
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
  modelHandle
}: {
  authorizedDatasetIds?: string[];
  authorizedModelIds?: string[];
  modelHandle?: ModelHandle;
}): DatasetSearchRuntime => {
  const authorizedDatasetIdSet = new Set(authorizedDatasetIds);
  const authorizedModelIdSet = new Set(authorizedModelIds);
  const memberReads = new Map<string, ReturnType<typeof getTmbInfoByTmbId>>();

  const getTmbInfo = (actor: DatasetSearchActor) => {
    const key = JSON.stringify([actor.teamId, actor.tmbId]);
    const cached = memberReads.get(key);
    if (cached) return cached;
    const promise = getTmbInfoByTmbId({ tmbId: actor.tmbId });
    memberReads.set(key, promise);
    return promise;
  };

  return {
    permissions: {
      loadReadableDataset: async ({ actor, datasetId }) => {
        if (authorizedDatasetIdSet.has(datasetId)) {
          let dataset;
          try {
            dataset = await MongoDataset.findOne({
              _id: datasetId,
              teamId: actor.teamId,
              deleteTime: null
            }).lean();
          } catch (error) {
            if (error instanceof mongoose.Error.CastError) {
              throw DatasetErrEnum.unExist;
            }
            throw error;
          }
          if (!dataset) {
            throw DatasetErrEnum.unExist;
          }
          return dataset;
        }

        const { dataset } = await authDatasetByTmbId({
          ...actor,
          datasetId,
          per: ReadPermissionVal,
          tmbInfo: getTmbInfo(actor)
        });
        return dataset;
      },
      resolveReadableCollectionIds: async ({ actor, datasetIds }) => {
        const snapshotIds = datasetIds.filter((id) => authorizedDatasetIdSet.has(id));
        const uncheckedIds = datasetIds.filter((id) => !authorizedDatasetIdSet.has(id));

        if (uncheckedIds.length === 0) {
          return undefined;
        }

        const uncheckedReadable = await resolveReadableCollectionIds({
          ...actor,
          datasetIds: uncheckedIds,
          tmbInfo: await getTmbInfo(actor)
        });
        if (uncheckedReadable === undefined) {
          return undefined;
        }
        if (snapshotIds.length === 0) {
          return uncheckedReadable;
        }

        const snapshotCollections = await MongoDatasetCollection.find(
          {
            teamId: actor.teamId,
            datasetId: { $in: snapshotIds },
            type: { $ne: DatasetCollectionTypeEnum.folder }
          },
          '_id'
        ).lean();

        return Array.from(
          new Set([
            ...uncheckedReadable,
            ...snapshotCollections.map((collection) => String(collection._id))
          ])
        );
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
        authorizedModelIdSet.has(queryExtension.modelId)
      );
      const needMemberModelAuth =
        hasUncheckedDataset ||
        rerank.enabled ||
        (queryExtension.enabled && !isPreAuthorizedExtensionModel);

      const modelActor = needMemberModelAuth
        ? actor.isRoot
          ? actor
          : { ...actor, teamPermission: (await getTmbInfo(actor)).permission }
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
    images: {
      isAuthorizedKey: isAuthorizedTempFileS3Key,
      createQueryUrl: async ({ key }) => {
        const { url } = await getS3DatasetSource().createExternalUrl({ key, expiredHours: 1 });
        return url;
      }
    },
    recall: defaultSearchDatasetData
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
              nodeUsages: items.map((item, index) => ({
                moduleName: item.phase === 'embedding' ? toolName : phaseModuleNames[item.phase],
                modelId: list[index].modelId,
                inputTokens: list[index].inputTokens,
                outputTokens: list[index].outputTokens,
                cacheReadTokens: list[index].cacheReadTokens,
                cacheCreationTokens: list[index].cacheCreationTokens,
                totalPoints: list[index].amount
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
