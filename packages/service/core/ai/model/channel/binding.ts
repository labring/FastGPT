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
import { injectRepo } from '@fastgpt/dal/db/container';
import { AIModelRepoToken } from '@fastgpt/dal/db/repos/aiModel/repo';
import { channelTypeToScope } from '@fastgpt/global/core/ai/model/utils';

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

/** 按渠道快照追加单个模型，透传已有别名配置；已关联时不写入。 */
const getChannelModelBindingPatch = ({
  channel,
  model
}: {
  channel: Pick<AiproxyChannel, 'models' | 'model_mapping'>;
  model: string;
}): Pick<UpdateChannelData, 'models' | 'model_mapping'> | undefined =>
  getChannelModelsBindingPatch({ channel, models: [model] });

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

/**
 * 在渠道写锁内，按 AI Proxy 已确认的手动操作调整待办。
 * 幂等请求无需 PUT，锁内快照也能确认绑定状态，仍需修正尚未完成的待办。
 */
export const applyManualChannelEdit = async ({
  channelType,
  tmbId,
  channelId,
  editedModels,
  boundModels,
  write,
  assertValid
}: {
  channelType: ChannelType;
  tmbId: string;
  channelId: number;
  editedModels: string[];
  boundModels: string[];
  write?: () => Promise<void>;
  assertValid: () => void;
}) => {
  const recordBindings = async (models: string[]) => {
    if (!editedModels.length) return;
    assertValid();
    await injectRepo(AIModelRepoToken).applyManualChannelBindings({
      scope: channelTypeToScope(channelType),
      tmbId,
      channelId,
      editedModels,
      boundModels: models
    });
  };

  if (!write) return recordBindings(boundModels);
  assertValid();
  try {
    await write();
  } catch (error) {
    // 丢失回执时只认锁内读回的绑定结果。密钥等其他字段不可读，仍向调用方抛出原错误。
    if (!editedModels.length || !isAiproxyAmbiguousWriteError(error)) throw error;
    assertValid();
    const observed = await resolveChannelForOperation({ id: channelId, channelType, tmbId }).catch(
      () => undefined
    );
    if (!observed) throw error;
    const actual = new Set(observed.models);
    const expected = new Set(boundModels);
    if (editedModels.every((name) => actual.has(name) === expected.has(name))) {
      await recordBindings(observed.models ?? []);
    }
    throw error;
  }
  await recordBindings(boundModels);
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

  // 1. 先校验全部目标渠道在当前作用域存在，避免部分写入后才因无效 ID 失败。
  // 事务登记的渠道逐个处理，已被删除的目标不能阻塞同批其他渠道。
  if (!canBind) await resolveChannelsForOperation({ ids: targetChannelIds, channelType, tmbId });
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const addedChannelIds: number[] = [];
  const removedChannelIds: number[] = [];
  const addedChannels: string[] = [];
  const removedChannels: string[] = [];

  // 2. 在单渠道写锁内读取最新快照并计算增量，避免覆盖并发导入或手动修改。
  const runBindingWrite = (channelId: number, action: 'add' | 'remove') =>
    withChannelWriteLock({
      channelId,
      channelType,
      tmbId,
      fn: async ({ assertValid }) => {
        const target = { id: channelId, channelType, tmbId };
        const latestChannel = await resolveChannelForOperation(target).catch((error) => {
          if (canBind && error === ModelErrEnum.channelNotExist) return;
          throw error;
        });
        if (!latestChannel || (canBind && !(await canBind()))) return;
        const patch =
          action === 'add'
            ? getChannelModelBindingPatch({ channel: latestChannel, model: trimmedModel })
            : stripModelsFromChannel(latestChannel, new Set([trimmedModel]));
        if (!canBind) {
          await applyManualChannelEdit({
            channelType,
            tmbId,
            channelId,
            editedModels: [trimmedModel],
            boundModels: patch?.models ?? latestChannel.models ?? [],
            write: patch ? () => client.update(channelId, patch) : undefined,
            assertValid
          });
        } else if (patch) {
          // 待补绑定由补偿流程按版本确认，不作为人工编辑改写自己的待办。
          assertValid();
          await client.update(channelId, patch).catch(async (error) => {
            if (action !== 'add' || !isAiproxyAmbiguousWriteError(error)) throw error;
            assertValid();
            const observed = await resolveChannelForOperation(target).catch(() => undefined);
            assertValid();
            if (!observed?.models?.includes(trimmedModel)) throw error;
          });
        }
        if (!patch) return;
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

  const settled = await Promise.allSettled([
    ...uniqueAddIds.map((channelId) => runBindingWrite(channelId, 'add')),
    ...uniqueRemoveIds.map((channelId) => runBindingWrite(channelId, 'remove'))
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

type ChannelReferenceScope = {
  channelType: ChannelType;
  tmbId: string;
  pendingChannelIds?: number[];
  assertRecoveryValid?: () => void;
  onChannelFailure?: (channelId: number) => void;
};

/**
 * 列表只能用来筛选候选渠道。之前的 PUT 可能还在执行，已登记的渠道须等待写锁后重读。
 * 已成功写入的渠道不回滚，下一次仅处理还未对齐的引用。
 */
const patchReferencingChannels = async ({
  channelType,
  tmbId,
  pendingChannelIds,
  assertRecoveryValid,
  onChannelFailure,
  models,
  buildPatch
}: ChannelReferenceScope & {
  models: Set<string>;
  buildPatch: (
    channel: AiproxyChannel | AiproxyGroupChannel
  ) => Promise<UpdateChannelData | undefined>;
}) => {
  const client = getAiproxyClientByScope({ channelType, tmbId }).channels;
  const failures: unknown[] = [];
  // 列表不可用时仍逐个检查已登记的目标，保留待办以便后续发现其他旧引用。
  const channels = await tolerateNotFound(() => client.listAll(), []).catch((error) => {
    assertRecoveryValid?.();
    failures.push(error);
    return [];
  });
  const candidates = new Set(pendingChannelIds);
  for (const channel of channels ?? []) {
    if (
      (channel.models ?? []).some((name) => models.has(name)) ||
      Object.keys(channel.model_mapping ?? {}).some((name) => models.has(name))
    ) {
      candidates.add(channel.id);
    }
  }
  for (const channelId of candidates) {
    assertRecoveryValid?.();
    await withChannelWriteLock({
      channelType,
      tmbId,
      channelId,
      fn: async ({ assertValid }) => {
        const latest = await tolerateNotFound(() => client.get(channelId));
        if (!latest) return;
        const patch = await buildPatch(latest);
        if (!patch) return;
        assertRecoveryValid?.();
        assertValid();
        await client.update(channelId, patch);
      }
    }).catch((error) => {
      // 单渠道失败不影响其他渠道，统一补偿租约失效则立即结束本轮。
      assertRecoveryValid?.();
      onChannelFailure?.(channelId);
      failures.push(error);
    });
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'Channel synchronization failed');
};

export const syncModelNameInChannels = async ({
  oldModel,
  newModel,
  unboundChannelIds,
  canWrite,
  ...scope
}: ChannelReferenceScope & {
  oldModel: string;
  newModel: string;
  unboundChannelIds?: number[];
  canWrite: () => Promise<boolean>;
}) =>
  patchReferencingChannels({
    ...scope,
    models: new Set([oldModel, newModel]),
    buildPatch: async (channel) => {
      const patch = unboundChannelIds?.includes(channel.id)
        ? stripModelsFromChannel(channel, new Set([oldModel]))
        : buildChannelModelRenamePlan({ channel, oldModel, newModel });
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
 * 与手动绑定、改名同步、删模型清理和渠道编辑共用同一写锁，防止并发覆盖。
 */
export const bindImportedModelsToChannel = async ({
  channelId,
  channelType,
  tmbId,
  models,
  currentModels
}: {
  channelId: number;
  channelType: ChannelType;
  tmbId: string;
  models: readonly string[];
  currentModels: () => Promise<Set<string>>;
}): Promise<Map<string, ChannelBatchBindItemResult>> => {
  const uniqueModels = Array.from(new Set(models));
  const outcome = new Map<string, ChannelBatchBindItemResult>();
  if (uniqueModels.length === 0) return outcome;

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
        const pending = await currentModels();
        const boundModels = new Set(currentChannel.models);
        for (const model of uniqueModels) {
          if (hasChannelModelMappingConflict(currentChannel.model_mapping, model)) {
            outcome.set(model, {
              status: 'failed',
              error: ModelErrEnum.channelModelMappingConflict
            });
          } else if (boundModels.has(model)) {
            // 同批导入尚在建模时，补偿轮次可能已完成该项并清除了登记。
            outcome.set(model, { status: 'success' });
          } else if (!pending.has(model)) {
            outcome.set(model, { status: 'failed', error: ModelErrEnum.unExist });
          }
        }

        const toBind = uniqueModels.filter((model) => !outcome.has(model));
        if (toBind.length === 0) return;

        const patch = getChannelModelsBindingPatch({
          channel: currentChannel,
          models: toBind
        });
        if (!patch) {
          for (const model of toBind) outcome.set(model, { status: 'success' });
          return;
        }

        assertValid();
        await channels.update(channelId, patch).catch((error) => {
          if (isAiproxyAmbiguousWriteError(error)) ambiguousWrite = error;
          throw error;
        });
        for (const model of toBind) outcome.set(model, { status: 'success' });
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

    for (const model of uniqueModels) {
      if (outcome.has(model)) continue;
      outcome.set(
        model,
        observedModels.has(model) && !hasChannelModelMappingConflict(observed?.model_mapping, model)
          ? { status: 'success' }
          : { status: ambiguousWrite !== undefined ? 'unknown' : 'failed', error: message }
      );
    }
  }

  return outcome;
};
