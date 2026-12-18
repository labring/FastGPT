import { isProVersion } from '@fastgpt/service/common/system/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import type { DatasetCollectionRepository } from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import type { DatasetSearchParams } from '@fastgpt/global/core/dataset/search/type';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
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
import { submitNewUsage } from '@fastgpt/service/support/wallet/usage/submit';
import { pushChatItemUsage } from '@fastgpt/service/support/wallet/usage/controller';
import { buildDatasetSearchUsageItems } from './search';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { pushTrack } from '@fastgpt/service/common/middle/tracks/utils';
import { isDebugInvokeToolId } from '@fastgpt/service/support/invoke/invoke';
import type { InvokeSessionType } from '@fastgpt/service/support/invoke/type';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);
const defaultDatasetRepo = injectRepo(DatasetRepoToken);
const defaultDatasetCollectionRepo = injectRepo(DatasetCollectionRepoToken);

const isAutoRerankAuthFallbackError = (error: unknown): boolean => {
  if (error instanceof UserError) return true;
  if (error === TeamErrEnum.unAuthTeam || error === ModelErrEnum.unAuthModel) return true;
  if (typeof error === 'object' && error !== null) {
    const statusText = 'statusText' in error ? error.statusText : undefined;
    const message = 'message' in error ? error.message : undefined;
    if (
      statusText === TeamErrEnum.unAuthTeam ||
      statusText === ModelErrEnum.unAuthModel ||
      message === TeamErrEnum.unAuthTeam ||
      message === ModelErrEnum.unAuthModel
    ) {
      return true;
    }
  }
  return false;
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
  hasVerifiedMember = false,
  isAnonymousVisitor = false,
  modelHandle,
  datasetRepo = defaultDatasetRepo,
  datasetCollectionRepo = defaultDatasetCollectionRepo
}: {
  authorizedDatasetIds?: string[];
  authorizedModelIds?: string[];
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  modelHandle?: ModelHandle;
  datasetRepo?: Pick<DatasetRepository, 'findActiveSearchTargetById'>;
  datasetCollectionRepo?: Pick<DatasetCollectionRepository, 'findNonFolderIdsByDatasetIds'>;
}): DatasetSearchRuntime => {
  const allowMemberAclFallback = hasVerifiedMember && !isAnonymousVisitor;
  const authorizedDatasetIdSet = new Set(
    authorizedDatasetIds.map((id) => normalizeEntityId(id.trim()))
  );
  const isAuthorizedDataset = (datasetId: string) =>
    authorizedDatasetIdSet.has(normalizeEntityId(datasetId.trim()));
  const authorizedModelIdSet = new Set(
    authorizedModelIds.map((id) => normalizeEntityId(id.trim()))
  );
  const baseRuntime = createDatasetSearchRuntime({ modelHandle });

  return {
    permissions: {
      loadReadableDataset: async ({ actor, datasetId }) => {
        if (isAuthorizedDataset(datasetId)) {
          const dataset = await datasetRepo.findActiveSearchTargetById({
            datasetId,
            teamId: actor.teamId
          });
          if (!dataset) {
            throw DatasetErrEnum.unExist;
          }
          return dataset;
        }
        if (!allowMemberAclFallback) {
          throw DatasetErrEnum.unAuthDataset;
        }

        return baseRuntime.permissions.loadReadableDataset({ actor, datasetId });
      },
      resolveReadableCollectionIds: async ({ actor, datasetIds }) => {
        const snapshotIds = datasetIds.filter((id) => isAuthorizedDataset(id));
        const uncheckedIds = datasetIds.filter((id) => !isAuthorizedDataset(id));

        if (uncheckedIds.length === 0) {
          return undefined;
        }
        if (!allowMemberAclFallback) {
          throw DatasetErrEnum.unAuthDataset;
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
    resolveModels: async ({ actor, datasets, rerank, queryExtension, allowAutoRerank = false }) => {
      const handle = modelHandle ?? (await getTeamModelHandle({ teamId: actor.teamId }));
      const hasUncheckedDataset = datasets.some(
        (dataset) => !isAuthorizedDataset(String(dataset._id))
      );
      const isPreAuthorizedRerankModel = Boolean(
        rerank.enabled &&
        rerank.modelId &&
        authorizedModelIdSet.has(normalizeEntityId(rerank.modelId.trim()))
      );
      const isPreAuthorizedExtensionModel = Boolean(
        queryExtension.enabled &&
        queryExtension.modelId &&
        authorizedModelIdSet.has(normalizeEntityId(queryExtension.modelId.trim()))
      );
      if (!allowMemberAclFallback) {
        if (hasUncheckedDataset) {
          throw DatasetErrEnum.unAuthDataset;
        }
        if (
          (rerank.enabled && rerank.modelId && !isPreAuthorizedRerankModel) ||
          (queryExtension.enabled && queryExtension.modelId && !isPreAuthorizedExtensionModel)
        ) {
          throw ModelErrEnum.unAuthModel;
        }
      }
      const needMemberModelAuth =
        allowMemberAclFallback &&
        (hasUncheckedDataset ||
          (rerank.enabled && !isPreAuthorizedRerankModel) ||
          (queryExtension.enabled && !isPreAuthorizedExtensionModel));

      const loadMemberModelAuth = async () => {
        const nextActor = actor.isRoot
          ? actor
          : {
              ...actor,
              teamPermission: (await getTmbInfoByTmbId({ tmbId: actor.tmbId })).permission
            };
        const nextAuthorizedIds = await getAuthorizedModelIds({ actor: nextActor, handle });
        return { modelActor: nextActor, authorizedIds: nextAuthorizedIds };
      };
      const initialMemberAuth = needMemberModelAuth ? await loadMemberModelAuth() : undefined;
      const modelActor = initialMemberAuth?.modelActor;
      const authorizedIds = initialMemberAuth?.authorizedIds;

      const embeddings = datasets.map((dataset) => {
        const isSnapshotDataset = isAuthorizedDataset(String(dataset._id));
        return handle.getModelData(getDatasetModelReference(dataset, 'embedding'), {
          type: 'embedding',
          ...(isSnapshotDataset ? {} : { authorizedIds })
        });
      });

      const explicitRerankModel = rerank.enabled
        ? isPreAuthorizedRerankModel
          ? handle.getModelData({ modelId: rerank.modelId }, { type: 'rerank' })
          : handle.getModelData(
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

      if (!allowMemberAclFallback) {
        const hasUnauthorizedResolvedModel =
          (explicitRerankModel &&
            !authorizedModelIdSet.has(normalizeEntityId(explicitRerankModel.modelId.trim()))) ||
          (extensionModel &&
            !authorizedModelIdSet.has(normalizeEntityId(extensionModel.modelId.trim())));
        if (hasUnauthorizedResolvedModel) {
          throw ModelErrEnum.unAuthModel;
        }
      }

      const modelIdsToAuth = [
        isPreAuthorizedRerankModel ? undefined : explicitRerankModel?.modelId,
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

      // 跨 Embedding 模型未显式开启重排时尝试自动解析默认 Rerank：
      // 统一先查快照白名单（命中 authorizedModelIdSet 时匿名外链与已认证成员均直接放行），
      // 未命中且允许成员 ACL 回退时再查运行成员默认模型，成员失效/无权限优雅降级 RRF，基础设施异常原样上抛。
      const hasMultipleEmbeddings = new Set(embeddings.map((model) => model.modelId)).size >= 2;
      let autoRerankModel = undefined;
      if (!rerank.enabled && allowAutoRerank && hasMultipleEmbeddings) {
        const snapshotCandidate = handle.getDefaultModelData('rerank', { optional: true });
        if (
          snapshotCandidate &&
          authorizedModelIdSet.has(normalizeEntityId(snapshotCandidate.modelId.trim()))
        ) {
          autoRerankModel = snapshotCandidate;
        } else if (allowMemberAclFallback) {
          try {
            const memberAuth = initialMemberAuth ?? (await loadMemberModelAuth());
            const candidate = handle.getDefaultModelData('rerank', {
              authorizedIds: memberAuth.authorizedIds,
              optional: true
            });
            if (candidate) {
              await assertAuthModels({
                actor: memberAuth.modelActor,
                handle,
                modelIds: [candidate.modelId],
                action: 'use'
              });
              autoRerankModel = candidate;
            }
          } catch (error) {
            if (!isAutoRerankAuthFallbackError(error)) {
              throw error;
            }
          }
        }
      }

      return {
        embeddings,
        rerank: explicitRerankModel ?? autoRerankModel,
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
        hasVerifiedMember: session.hasVerifiedMember,
        isAnonymousVisitor: session.isAnonymousVisitor,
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
          const toolName = await resolveToolName();
          const { list, totalPoints } = buildDatasetSearchUsageItems(items);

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

          await submitNewUsage({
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
