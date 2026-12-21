import pLimit from 'p-limit';
import type {
  AddChannelData,
  AiproxyChannel,
  AiproxyGroupChannel,
  UpdateChannelData
} from '../../../../thirdProvider/aiproxy/type';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import type { ChannelType } from '@fastgpt/global/core/ai/model/scope';
import {
  isAiproxyAmbiguousWriteError,
  tolerateNotFound
} from '../../../../thirdProvider/aiproxy/error';
import { resolveChannelForOperation, resolveChannelsForOperation } from './resolve';
import { getAiproxyClientByScope } from './client';
import { withChannelWriteLock } from './lock';
import { writeScopedModelAudit, type ModelAuditActor } from '../audit';
const CHANNEL_BINDING_CONCURRENCY = 5;

/** 从渠道配置中剔除指定模型名及其 model_mapping 条目；没有任何变化时返回 undefined。 */
const stripModelsFromChannel = (
  channel: AiproxyChannel | AiproxyGroupChannel,
  modelNames: Set<string>
): Pick<AddChannelData, 'models' | 'model_mapping'> | undefined => {
  const currentModels = channel.models ?? [];
  const models = currentModels.filter((name) => !modelNames.has(name));
  const mappingEntries = Object.entries(channel.model_mapping ?? {});
  const model_mapping = Object.fromEntries(
    mappingEntries.filter(([name]) => !modelNames.has(name))
  );
  const mappingChanged = mappingEntries.length !== Object.keys(model_mapping).length;
  if (models.length === currentModels.length && !mappingChanged) return undefined;
  // 空映射必须显式写回，省略字段会让 AI Proxy 保留最后一个旧别名。
  return {
    models,
    ...(mappingChanged && { model_mapping })
  };
};

/** 导入直接使用上游 ID，渠道若把同名别名映射到其他上游模型则视为冲突。 */
export const hasChannelModelMappingConflict = (
  mapping: AiproxyChannel['model_mapping'],
  model: string
): boolean => Boolean(mapping && Object.hasOwn(mapping, model) && mapping[model] !== model);

/** 按渠道快照批量追加缺失模型，透传已有别名配置；全部已关联时不写入。 */
const getChannelModelsBindingPatch = ({
  channel,
  models
}: {
  channel: Pick<AiproxyChannel, 'models' | 'model_mapping'>;
  models: readonly string[];
}): Pick<UpdateChannelData, 'models' | 'model_mapping'> | undefined => {
  const currentModels = channel.models ?? [];
  const existingModels = new Set(currentModels);
  const missingModels = Array.from(new Set(models)).filter((model) => !existingModels.has(model));
  if (missingModels.length === 0) return;

  return {
    models: [...currentModels, ...missingModels],
    ...(channel.model_mapping !== undefined && { model_mapping: channel.model_mapping })
  };
};

/** 从最新渠道快照迁移旧名及别名，保留目标已有的手动映射。 */
const buildChannelModelRenamePlan = ({
  channel,
  oldModel,
  newModel
}: {
  channel: AiproxyChannel | AiproxyGroupChannel;
  oldModel: string;
  newModel: string;
}): UpdateChannelData | undefined => {
  const currentModels = channel.models ?? [];

  const nextModels = Array.from(
    new Set(currentModels.map((modelName) => (modelName === oldModel ? newModel : modelName)))
  );
  const modelsChanged =
    nextModels.length !== currentModels.length ||
    nextModels.some((modelName, index) => modelName !== currentModels[index]);

  const currentMapping = channel.model_mapping;
  const mappingHasOldModel = currentMapping ? Object.hasOwn(currentMapping, oldModel) : false;
  const hadNewModelInMapping = currentMapping ? Object.hasOwn(currentMapping, newModel) : false;
  const nextMapping = (() => {
    if (!currentMapping || !mappingHasOldModel) return currentMapping;
    const oldMappingValue = currentMapping[oldModel];
    return Object.fromEntries([
      ...Object.entries(currentMapping).filter(([modelName]) => modelName !== oldModel),
      ...(!hadNewModelInMapping ? [[newModel, oldMappingValue] as const] : [])
    ]);
  })();

  if (!modelsChanged && !mappingHasOldModel) return undefined;
  return {
    ...(modelsChanged && { models: nextModels }),
    ...(mappingHasOldModel && { model_mapping: nextMapping })
  };
};

export type ModelChannelBindingResult = {
  addedChannelIds: number[];
  removedChannelIds: number[];
  addedChannels: string[];
  removedChannels: string[];
};

/**
 * 调整一个模型与若干渠道的关联：addChannelIds 追加模型名，removeChannelIds 剔除模型名及映射。
 * 渠道只在当前操作者的 system/成员桶内解析，其他成员的渠道一律按不存在处理；操作幂等。
 * 与创建时的快捷关联不同，这里是用户显式操作，失败必须抛出让前端提示。
 * 每个渠道的读改写都在统一渠道写锁内执行，避免与批量导入或其他写入互相覆盖。
 * 部分渠道写入成功而其他渠道失败时，先按实际成功的增删落审计并通知调用方，再抛出原错误。
 */
export const updateModelChannelBindings = async ({
  model,
  addChannelIds = [],
  removeChannelIds = [],
  channelType,
  tmbId,
  audit,
  auditModel,
  canBind,
  onSettled
}: {
  model: string;
  addChannelIds?: number[];
  removeChannelIds?: number[];
  channelType: ChannelType;
  tmbId: string;
  audit?: ModelAuditActor;
  auditModel?: {
    modelId: string;
    name?: string;
    provider?: string;
  };
  /** 创建和模板追加在写锁内核对目标，排队期间已失效时跳过本次写入和审计。 */
  canBind?: () => Promise<boolean>;
  onSettled?: (result: ModelChannelBindingResult) => void;
}): Promise<void> => {
  const trimmedModel = model.trim();
  if (!trimmedModel) return Promise.reject(ModelErrEnum.invalidModelConfig);

  const uniqueAddIds = Array.from(new Set(addChannelIds));
  const addIdSet = new Set(uniqueAddIds);
  const uniqueRemoveIds = Array.from(new Set(removeChannelIds)).filter((id) => !addIdSet.has(id));
  const targetChannelIds = [...uniqueAddIds, ...uniqueRemoveIds];
  if (targetChannelIds.length === 0) {
    onSettled?.({
      addedChannelIds: [],
      removedChannelIds: [],
      addedChannels: [],
      removedChannels: []
    });
    return;
  }

  // 手动操作先校验所有渠道。创建后逐个处理，单个渠道已删不影响其余渠道。
  if (!canBind) {
    await resolveChannelsForOperation({ ids: targetChannelIds, channelType, tmbId });
  }
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const addedChannelIds: number[] = [];
  const removedChannelIds: number[] = [];
  const addedChannels: string[] = [];
  const removedChannels: string[] = [];

  // 在单渠道写锁内读取最新快照并计算增量，避免覆盖并发导入或手动修改。
  const runBindingWrite = (channelId: number, action: 'add' | 'remove') =>
    withChannelWriteLock({
      channelId,
      channelType,
      tmbId,
      fn: async ({ assertValid }) => {
        const latestChannel = await resolveChannelForOperation({
          id: channelId,
          channelType,
          tmbId
        });
        const patch =
          action === 'add'
            ? getChannelModelsBindingPatch({ channel: latestChannel, models: [trimmedModel] })
            : stripModelsFromChannel(latestChannel, new Set([trimmedModel]));
        if (!patch || (canBind && !(await canBind()))) return;
        assertValid();
        await client.update(channelId, patch);
        const channelLabel = latestChannel.name?.trim() || String(channelId);
        if (action === 'add') {
          addedChannelIds.push(channelId);
          addedChannels.push(channelLabel);
        } else {
          removedChannelIds.push(channelId);
          removedChannels.push(channelLabel);
        }
      }
    });

  const limit = pLimit(CHANNEL_BINDING_CONCURRENCY);
  const settled = await Promise.allSettled([
    ...uniqueAddIds.map((channelId) => limit(() => runBindingWrite(channelId, 'add'))),
    ...uniqueRemoveIds.map((channelId) => limit(() => runBindingWrite(channelId, 'remove')))
  ]);
  const result: ModelChannelBindingResult = {
    addedChannelIds,
    removedChannelIds,
    addedChannels,
    removedChannels
  };
  onSettled?.(result);

  if (audit && auditModel && (addedChannels.length > 0 || removedChannels.length > 0)) {
    await writeScopedModelAudit({
      action: 'updateModel',
      channelType,
      audit,
      model: {
        modelId: auditModel.modelId,
        name: auditModel.name,
        model: trimmedModel,
        provider: auditModel.provider
      },
      params: {
        ...(addedChannels.length > 0 ? { addedChannels } : {}),
        ...(removedChannels.length > 0 ? { removedChannels } : {})
      }
    });
  }

  const firstFailure = settled.find(
    (item): item is PromiseRejectedResult => item.status === 'rejected'
  );
  if (firstFailure) {
    throw firstFailure.reason;
  }
};

export type ChannelBatchAppendResult = {
  addedModelsByChannel: Array<{
    channelId: number;
    channelName: string;
    addedModels: string[];
  }>;
  failures: Array<{
    channelId: number;
    error: unknown;
  }>;
};

/**
 * 按渠道维度聚合追加多个模型：每个目标渠道仅获取一次写锁并提交一次全量合并 patch，
 * 将批量创建/模板安装场景的渠道写入复杂度从 `M×N` 收敛为 `N`（并限制跨渠道并发）。
 * 单个渠道已删除或写入失败不影响其余渠道，且在写锁内通过 `selectBindableModels` 复核有效模型。
 */
export const appendModelsToChannels = async ({
  models,
  channelIds,
  channelType,
  tmbId,
  selectBindableModels
}: {
  models: readonly string[];
  channelIds: readonly number[];
  channelType: ChannelType;
  tmbId: string;
  selectBindableModels?: (models: string[]) => Promise<Set<string>>;
}): Promise<ChannelBatchAppendResult> => {
  const uniqueModels = Array.from(new Set(models.map((name) => name.trim()).filter(Boolean)));
  const uniqueChannelIds = Array.from(new Set(channelIds));
  if (uniqueModels.length === 0 || uniqueChannelIds.length === 0) {
    return { addedModelsByChannel: [], failures: [] };
  }

  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const limit = pLimit(CHANNEL_BINDING_CONCURRENCY);

  const outcomes = await Promise.all(
    uniqueChannelIds.map((channelId) =>
      limit(
        async (): Promise<
          | {
              kind: 'added';
              entry: ChannelBatchAppendResult['addedModelsByChannel'][number];
            }
          | { kind: 'noop' }
          | { kind: 'failed'; entry: ChannelBatchAppendResult['failures'][number] }
        > => {
          try {
            return await withChannelWriteLock({
              channelId,
              channelType,
              tmbId,
              fn: async ({ assertValid }) => {
                const latestChannel = await resolveChannelForOperation({
                  id: channelId,
                  channelType,
                  tmbId
                });
                const existingModels = new Set(latestChannel.models ?? []);
                let candidateModels = uniqueModels.filter((model) => !existingModels.has(model));
                if (candidateModels.length === 0) return { kind: 'noop' as const };

                if (selectBindableModels) {
                  const bindable = await selectBindableModels(candidateModels);
                  candidateModels = candidateModels.filter((model) => bindable.has(model));
                  if (candidateModels.length === 0) return { kind: 'noop' as const };
                }

                const patch = getChannelModelsBindingPatch({
                  channel: latestChannel,
                  models: candidateModels
                });
                if (!patch) return { kind: 'noop' as const };

                assertValid();
                await client.update(channelId, patch);
                return {
                  kind: 'added' as const,
                  entry: {
                    channelId,
                    channelName: latestChannel.name?.trim() || String(channelId),
                    addedModels: candidateModels
                  }
                };
              }
            });
          } catch (error) {
            return { kind: 'failed' as const, entry: { channelId, error } };
          }
        }
      )
    )
  );

  // 按输入渠道顺序汇总结果，保证并发执行下审计日志与返回顺序确定。
  const addedModelsByChannel: ChannelBatchAppendResult['addedModelsByChannel'] = [];
  const failures: ChannelBatchAppendResult['failures'] = [];
  for (const outcome of outcomes) {
    if (outcome.kind === 'added') {
      addedModelsByChannel.push(outcome.entry);
    } else if (outcome.kind === 'failed') {
      failures.push(outcome.entry);
    }
  }

  return { addedModelsByChannel, failures };
};

type ChannelReferenceScope = {
  channelType: ChannelType;
  tmbId: string;
};

/** 列表仅用于选择候选渠道。锁内按最新快照写一次，单个失败不回滚其他渠道。 */
const patchReferencingChannels = async ({
  channelType,
  tmbId,
  models,
  buildPatch
}: ChannelReferenceScope & {
  models: Set<string>;
  buildPatch: (
    channel: AiproxyChannel | AiproxyGroupChannel
  ) => Promise<UpdateChannelData | undefined>;
}) => {
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const channels = await tolerateNotFound(() => client.listAll(), []);
  const failures: unknown[] = [];
  for (const channel of channels ?? []) {
    if (
      !channel.models?.some((name) => models.has(name)) &&
      !Object.keys(channel.model_mapping ?? {}).some((name) => models.has(name))
    )
      continue;
    const channelId = channel.id;
    await withChannelWriteLock({
      channelType,
      tmbId,
      channelId,
      fn: async ({ assertValid }) => {
        const latest = await tolerateNotFound(() => client.get(channelId));
        if (!latest) return;
        const patch = await buildPatch(latest);
        if (!patch) return;
        assertValid();
        await client.update(channelId, patch);
      }
    }).catch((error) => failures.push(error));
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Channel synchronization failed');
};

/** 仅迁移本次改名前仍在渠道中的名称，不追溯历史别名。 */
export const syncModelNameInChannels = async ({
  oldModel,
  newModel,
  canWrite,
  ...scope
}: ChannelReferenceScope & {
  oldModel: string;
  newModel: string;
  canWrite: () => Promise<boolean>;
}) =>
  patchReferencingChannels({
    ...scope,
    models: new Set([oldModel]),
    buildPatch: async (channel) => {
      const patch = buildChannelModelRenamePlan({ channel, oldModel, newModel });
      return patch && (await canWrite()) ? patch : undefined;
    }
  });

export const removeModelsFromChannels = async ({
  models,
  selectUnclaimed,
  ...scope
}: ChannelReferenceScope & {
  models: string[];
  selectUnclaimed: (names: string[]) => Promise<Set<string>>;
}) => {
  const names = new Set(models);
  return patchReferencingChannels({
    ...scope,
    models: names,
    buildPatch: async (channel) => {
      const matched = [
        ...(channel.models ?? []),
        ...Object.keys(channel.model_mapping ?? {})
      ].filter((name) => names.has(name));
      if (!matched.length) return;
      return stripModelsFromChannel(channel, await selectUnclaimed(matched));
    }
  });
};

export type ChannelBatchBindItemResult =
  | { status: 'success' }
  | { status: 'failed'; error: string }
  | { status: 'unknown'; error: string };

/**
 * 在单渠道排队写锁内批量绑定新导入的模型，并对未确认的传输/5xx 写入做一次权威读回对账。
 * 在锁内一次核对本批模型，按模型 ID 返回结果，避免同名重建时误报成功。
 */
export const bindImportedModelsToChannel = async ({
  channelId,
  channelType,
  tmbId,
  models,
  currentModelIds
}: {
  channelId: number;
  channelType: ChannelType;
  tmbId: string;
  models: readonly { model: string; modelId: string }[];
  currentModelIds: () => Promise<Set<string>>;
}): Promise<Map<string, ChannelBatchBindItemResult>> => {
  const outcome = new Map<string, ChannelBatchBindItemResult>();
  if (models.length === 0) return outcome;

  const scope = { channelType, tmbId };
  const channelScope = { id: channelId, ...scope };
  const { channels } = getAiproxyClientByScope(scope);
  let ambiguousWrite: unknown;

  try {
    await withChannelWriteLock({
      channelId,
      ...scope,
      fn: async ({ assertValid }) => {
        const currentChannel = await resolveChannelForOperation(channelScope);
        const currentIds = await currentModelIds();
        const currentModels = new Set(currentChannel.models);
        for (const { model, modelId } of models) {
          // 即使渠道里已有同名绑定，也必须先确认它仍属于本次创建的模型。
          if (!currentIds.has(modelId)) {
            outcome.set(modelId, { status: 'failed', error: ModelErrEnum.unExist });
          } else if (hasChannelModelMappingConflict(currentChannel.model_mapping, model)) {
            outcome.set(modelId, {
              status: 'failed',
              error: ModelErrEnum.channelModelMappingConflict
            });
          } else if (currentModels.has(model)) {
            outcome.set(modelId, { status: 'success' });
          }
        }

        const toBind = models.filter(({ modelId }) => !outcome.has(modelId));
        const patch = getChannelModelsBindingPatch({
          channel: currentChannel,
          models: toBind.map(({ model }) => model)
        });
        if (!patch) return;

        assertValid();
        await channels.update(channelId, patch).catch((error) => {
          if (isAiproxyAmbiguousWriteError(error)) ambiguousWrite = error;
          throw error;
        });
        for (const { modelId } of toBind) outcome.set(modelId, { status: 'success' });
      }
    });
  } catch (error) {
    // 即使回调结束时失租，已确认的回执也有效；只对未确认的写入读回一次，避免重复提交。
    const observed =
      ambiguousWrite !== undefined
        ? await resolveChannelForOperation(channelScope).catch(() => undefined)
        : undefined;
    const observedModels = new Set(observed?.models);
    const message =
      ambiguousWrite !== undefined
        ? getErrorMessage(
            ambiguousWrite,
            ambiguousWrite instanceof Error ? ambiguousWrite.message : String(ambiguousWrite)
          )
        : error instanceof Error
          ? error.message
          : String(error);

    for (const { model, modelId } of models) {
      if (outcome.has(modelId)) continue;
      outcome.set(
        modelId,
        observedModels.has(model) && !hasChannelModelMappingConflict(observed?.model_mapping, model)
          ? { status: 'success' }
          : { status: ambiguousWrite !== undefined ? 'unknown' : 'failed', error: message }
      );
    }
  }

  return outcome;
};
