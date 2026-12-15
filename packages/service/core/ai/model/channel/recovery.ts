import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import type { ModelChannelChange } from '@fastgpt/dal/db/repos/aiModel/repo.type';
import { ModelScopeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { getLogger, LogCategories } from '../../../../common/logger';
import type { ModelAuditActor } from '../audit';
import {
  bindImportedModelsToChannel,
  removeModelsFromChannels,
  syncModelNameInChannels,
  updateModelChannelBindings
} from './binding';

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

/** 渠道导入按渠道合并 PUT。只绑定锁内仍待导入的模型，未确认的写入留给补偿。 */
export const syncImportedModelChannels = async ({
  models,
  channelId,
  channelType,
  tmbId
}: {
  models: { modelId: string; model: string }[];
  channelId: number;
  channelType: 'system' | 'team';
  tmbId: string;
}) => {
  const repo = injectRepo(AIModelRepoToken);
  const rows = new Map<string, ModelChannelChange>();
  const results = await bindImportedModelsToChannel({
    channelId,
    channelType,
    tmbId,
    models: models.map((item) => item.model),
    currentModels: async () => {
      for await (const row of repo.iteratePendingChannelChanges(models.map((m) => m.modelId))) {
        const pending = row.pendingChannelChanges;
        if (
          row.scope === channelType &&
          (channelType === 'system' || row.tmbId === tmbId) &&
          !row.deleteTime &&
          pending.importChannelId === channelId &&
          !pending.unboundChannelIds?.includes(channelId)
        ) {
          rows.set(row.model, row);
        }
      }
      return new Set(rows.keys());
    }
  });
  const confirmed = Array.from(rows.values()).filter(
    ({ model, pendingChannelChanges }) =>
      results.get(model)?.status === 'success' &&
      !pendingChannelChanges.previousModels?.length &&
      !pendingChannelChanges.channelIds?.length
  );
  if (confirmed.length) {
    await repo.acknowledgeChannelChanges({ changes: confirmed }).catch((error) => {
      logger.error('Failed to acknowledge imported channel bindings', { channelId, error });
    });
  }
  return results;
};

const pendingChannelIds = ({
  pendingChannelChanges: { channelIds = [], importChannelId }
}: ModelChannelChange) => (importChannelId ? [...channelIds, importChannelId] : channelIds);

// 多次追加可合并到同一待办。按操作人分组后复用原有绑定审计，只记录实际新增的渠道。
const groupBindingsByActor = (
  { channelIds, bindingActors }: ModelChannelChange['pendingChannelChanges'],
  failedRenames: Set<number>
) => {
  const groups = new Map<string, { audit?: ModelAuditActor; ids: number[] }>();
  for (const id of channelIds ?? []) {
    if (failedRenames.has(id)) continue;
    const audit = bindingActors?.[id];
    const key = audit ? `${audit.userId}:${audit.tmbId}` : '';
    const group = groups.get(key);
    if (group) group.ids.push(id);
    else groups.set(key, { audit, ids: [id] });
  }
  return groups.values();
};

/** 同一成员的一批软删除共用一次渠道列表和每个渠道一次写入。 */
const syncDeletedModels = async (rows: ModelChannelChange[], assertValid?: () => void) => {
  const [first] = rows;
  if (!first) return;
  const repo = injectRepo(AIModelRepoToken);
  const { scope, teamId, tmbId } = first;
  const filter =
    scope === ModelScopeEnum.system
      ? ({ scope } as const)
      : teamId && tmbId
        ? ({ scope, teamId, tmbId } as const)
        : undefined;
  if (!filter) throw new Error('Missing model channel owner');
  await removeModelsFromChannels({
    channelType: scope,
    tmbId: tmbId ?? '',
    models: rows.flatMap((row) => [row.model, ...(row.pendingChannelChanges.previousModels ?? [])]),
    pendingChannelIds: rows.flatMap(pendingChannelIds),
    assertRecoveryValid: assertValid,
    selectUnclaimed: async (names) => {
      const live = await repo.listSummariesByModelNamesInScope({ models: names, scope: filter });
      const remaining = new Set(names);
      for (const item of live) remaining.delete(item.model);
      assertValid?.();
      return remaining;
    }
  });
  assertValid?.();
  await repo.acknowledgeChannelChanges({ changes: rows });
};

/**
 * 提交后立即执行和定时补偿共用入口。Mongo 决定最新模型名，AI Proxy 保留实际绑定和用户映射。
 * 渠道锁内再次校验待办版本，确认时按版本清理，较早的请求不能撤销后续改名或删除。
 */
const syncPendingModelChannels = async ({
  modelIds,
  assertValid
}: {
  modelIds?: string[];
  assertValid?: () => void;
}) => {
  const repo = injectRepo(AIModelRepoToken);
  const bound = new Set<number>();
  const deleted: ModelChannelChange[] = [];
  const flushDeleted = async () => {
    if (!deleted.length) return;
    await syncDeletedModels(deleted, assertValid).catch((error) => {
      assertValid?.();
      logger.error('Model channel cleanup pending', {
        modelIds: deleted.map((row) => row._id),
        error
      });
    });
    deleted.length = 0;
  };
  const rows = repo.iteratePendingChannelChanges(modelIds);
  for await (const row of rows) {
    assertValid?.();
    const { _id: modelId, model, pendingChannelChanges: pending } = row;
    const scope = {
      channelType: row.scope,
      tmbId: row.scope === ModelScopeEnum.team ? (row.tmbId ?? '') : ''
    };
    if (row.scope === ModelScopeEnum.team && !row.tmbId) {
      logger.error('Missing model channel owner', { modelId });
      continue;
    }
    if (row.deleteTime) {
      const first = deleted[0];
      if (
        first &&
        (first.scope !== row.scope ||
          first.tmbId !== row.tmbId ||
          first.teamId !== row.teamId ||
          deleted.length >= 100)
      )
        await flushDeleted();
      deleted.push(row);
      continue;
    }
    const canWrite = async (oldModel?: string) => {
      const current = await repo.canSyncChannelChange(row, oldModel);
      assertValid?.();
      return current;
    };
    // 不同旧名、导入和补绑可能涉及不同渠道。一项失败仍继续其他项，全部成功才确认待办。
    const failures: unknown[] = [];
    // 同一渠道的补绑依赖改名成功，否则会把新旧两个名称同时写进去。
    const failedRenames = new Set<number>();
    const recordFailure = (error: unknown) => {
      assertValid?.();
      failures.push(error);
    };
    try {
      for (const oldModel of pending.previousModels ?? []) {
        if (oldModel === model) continue;
        await syncModelNameInChannels({
          ...scope,
          oldModel,
          newModel: model,
          pendingChannelIds: pendingChannelIds(row),
          unboundChannelIds: pending.unboundChannelIds,
          assertRecoveryValid: assertValid,
          onChannelFailure: (id) => failedRenames.add(id),
          canWrite: () => canWrite(oldModel)
        }).catch(recordFailure);
      }
      const importId = pending.importChannelId;
      if (
        importId &&
        !failedRenames.has(importId) &&
        !pending.unboundChannelIds?.includes(importId)
      ) {
        const results = await bindImportedModelsToChannel({
          ...scope,
          channelId: importId,
          models: [model],
          currentModels: async () => new Set((await canWrite()) ? [model] : [])
        }).catch(recordFailure);
        assertValid?.();
        const result = results?.get(model);
        if (
          result &&
          result.status !== 'success' &&
          result.error !== ModelErrEnum.channelNotExist &&
          result.error !== ModelErrEnum.channelModelMappingConflict
        ) {
          recordFailure(new Error(result.error));
        }
      }
      if (pending.channelIds?.length) {
        await Promise.all(
          Array.from(groupBindingsByActor(pending, failedRenames), ({ audit, ids }) =>
            updateModelChannelBindings({
              ...scope,
              model,
              addChannelIds: ids,
              canBind: canWrite,
              ...(audit
                ? {
                    audit,
                    auditModel: { modelId, name: row.name, provider: row.provider }
                  }
                : {
                    onSettled: (result) => {
                      for (const id of result.addedChannelIds) bound.add(id);
                    }
                  })
            }).catch(recordFailure)
          )
        );
      }
      assertValid?.();
      if (failures.length)
        throw new AggregateError(failures, 'Model channel synchronization failed');
      await repo.acknowledgeChannelChanges({ changes: [row] });
    } catch (error) {
      assertValid?.();
      logger.error('Model channel synchronization pending', { modelId, error });
    }
  }
  await flushDeleted();
  return { boundChannelCount: bound.size };
};

/** Mongo 已提交，外部依赖或读取待办失败时不回滚模型，下一轮按当前记录补偿。 */
export const syncCommittedModelChannels = async (
  params: Parameters<typeof syncPendingModelChannels>[0]
) =>
  syncPendingModelChannels(params).catch((error) => {
    logger.error('Failed to read committed model channel changes', { error });
    return { boundChannelCount: 0 };
  });

export const recoverModelChannelChanges = async (assertValid: () => void) => {
  await syncPendingModelChannels({ assertValid });
};
