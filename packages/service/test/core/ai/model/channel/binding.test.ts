import { AxiosError } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LeaseCache,
  RedisLeaseAcquireError,
  RedisLeaseWaitTimeoutError
} from '@fastgpt/dal/redis/caches/lease';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isServerConfigError } from '@fastgpt/global/common/error/utils';
import type { AiproxyGroupChannel } from '@fastgpt/service/thirdProvider/aiproxy/type';

const mocks = vi.hoisted(() => {
  const createClient = () => ({
    get: vi.fn(),
    list: vi.fn(),
    listAll: vi.fn(),
    update: vi.fn()
  });
  return {
    group: createClient(),
    system: createClient()
  };
});

vi.mock('@fastgpt/service/thirdProvider/aiproxy/client', () => ({
  aiProxyClient: {
    system: { channels: mocks.system },
    group: () => ({ channels: mocks.group })
  }
}));

import {
  removeModelsFromChannels,
  syncModelNameInChannels,
  updateModelChannelBindings
} from '@fastgpt/service/core/ai/model/channel/binding';
import { createModel, updateModel } from '@fastgpt/service/core/ai/model/service';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { findAIModelDocById } from '@test/utils/aiModelFixture';
import { withChannelWriteLock } from '@fastgpt/service/core/ai/model/channel/lock';
import { updateChannel } from '@fastgpt/service/core/ai/model/channel/service';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

const TMB_ID = '60000000000000000000000a';

describe('channel binding write serialization', () => {
  let channels: Map<number, AiproxyGroupChannel>;

  const setChannel = (id: number, overrides: Partial<AiproxyGroupChannel> = {}) => {
    const channel: AiproxyGroupChannel = {
      id,
      name: `channel-${id}`,
      type: 1,
      status: 1,
      models: [],
      group_id: `fastgpt:tmb:${TMB_ID}`,
      ...overrides
    };
    channels.set(id, channel);
    return channel;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    channels = new Map();
    mocks.group.list.mockImplementation(async () => ({
      channels: Array.from(channels.values()),
      total: channels.size
    }));
    mocks.group.listAll.mockImplementation(async () =>
      Array.from(channels.values()).map((channel) => ({ ...channel }))
    );
    mocks.group.get.mockImplementation(async (id: number) => {
      const channel = channels.get(id);
      if (!channel) throw { response: { status: 404 } };
      return {
        ...channel,
        models: [...channel.models],
        ...(channel.model_mapping !== undefined && {
          model_mapping: { ...channel.model_mapping }
        }),
        ...(channel.configs !== undefined && { configs: { ...channel.configs } })
      };
    });
    mocks.group.update.mockImplementation(
      async (id: number, patch: Partial<AiproxyGroupChannel>) => {
        const channel = channels.get(id);
        if (!channel) throw { response: { status: 404 } };
        Object.assign(channel, patch);
      }
    );
  });

  it('serializes concurrent manual binding and channel config updates on the same channel', async () => {
    setChannel(1, { models: ['base-model'], configs: { custom: 'kept' } });
    const editStarted = Promise.withResolvers<void>();
    const completeEdit = Promise.withResolvers<void>();

    mocks.group.update.mockImplementationOnce(async (id, patch) => {
      editStarted.resolve();
      await completeEdit.promise;
      Object.assign(channels.get(id)!, patch);
    });

    const editPromise = updateChannel({
      id: 1,
      channelType: 'team',
      tmbId: TMB_ID,
      channelData: { configs: { chat_upstream_protocol: 'responses' } }
    });
    await Promise.race([editStarted.promise, editPromise]);

    const bindPromise = updateModelChannelBindings({
      model: 'added-model',
      addChannelIds: [1],
      channelType: 'team',
      tmbId: TMB_ID
    });
    await Promise.resolve();
    expect(mocks.group.update).toHaveBeenCalledTimes(1);

    completeEdit.resolve();
    await Promise.all([editPromise, bindPromise]);

    expect(channels.get(1)).toMatchObject({
      models: ['base-model', 'added-model'],
      configs: { custom: 'kept', chat_upstream_protocol: 'responses' }
    });
  });

  it('preserves concurrently imported bindings when saving a stale edit form with metadata or incremental binding changes', async () => {
    setChannel(1, {
      name: 'old-name',
      models: ['base-model', 'drop-model'],
      model_mapping: { 'base-model': 'up/base-v1', 'drop-model': 'up/drop' }
    });

    // 模拟渠道编辑弹窗打开后，另一并发流程向同一渠道导入并绑定了新模型。
    await updateModelChannelBindings({
      model: 'imported-model',
      addChannelIds: [1],
      channelType: 'team',
      tmbId: TMB_ID
    });

    // 1. 仅改名保存不提交 models/model_mapping，导入绑定保持不变。
    await updateChannel({
      id: 1,
      channelType: 'team',
      tmbId: TMB_ID,
      channelData: { name: 'renamed-channel' }
    });
    expect(channels.get(1)).toMatchObject({
      name: 'renamed-channel',
      models: ['base-model', 'drop-model', 'imported-model']
    });

    // 2. 基于旧快照修改模型与映射时提交增删差异，同样保留并发导入的模型。
    await updateChannel({
      id: 1,
      channelType: 'team',
      tmbId: TMB_ID,
      channelData: {
        addModels: ['manual-added'],
        removeModels: ['drop-model'],
        setModelMapping: { 'base-model': 'up/base-v2' },
        removeModelMappingKeys: ['drop-model']
      }
    });
    expect(channels.get(1)).toMatchObject({
      name: 'renamed-channel',
      models: ['base-model', 'imported-model', 'manual-added'],
      model_mapping: { 'base-model': 'up/base-v2' }
    });
  });

  describe('manual edits during a pending rename', () => {
    const owner = {
      channelType: 'team' as const,
      teamId: '60000000000000000000000b',
      tmbId: TMB_ID
    };
    const draft = (model: string) => ({
      scope: ModelScopeEnum.team as const,
      type: ModelTypeEnum.llm as const,
      provider: 'OpenAI',
      model,
      name: model,
      config: { maxContext: 16000, maxResponse: 8000, quoteMaxToken: 12000 }
    });
    const startRename = async () => {
      const { modelId } = await createModel({ ...owner, modelData: draft('a') });
      setChannel(1, { models: ['a'] });
      setChannel(2, { models: ['a'] });
      mocks.group.update.mockRejectedValueOnce(new Error('rename unavailable'));
      await updateModel({ ...owner, modelId, modelData: draft('b') });
      expect((await findAIModelDocById(modelId))?.pendingChannelChanges).toMatchObject({
        previousModels: ['a']
      });
      return modelId;
    };

    it.each(['model', 'delta', 'full'])(
      'preserves a manual rebind via %s on the next rename',
      async (via) => {
        const modelId = await startRename();
        await updateChannel({ ...owner, id: 1, channelData: { removeModels: ['a'] } });
        expect(channels.get(1)?.models).toEqual([]);
        if (via === 'model') {
          await updateModelChannelBindings({ ...owner, model: 'b', addChannelIds: [1] });
        } else {
          await updateChannel({
            ...owner,
            id: 1,
            channelData: via === 'delta' ? { addModels: ['b'] } : { models: ['b'] }
          });
        }
        expect(channels.get(1)?.models).toEqual(['b']);
        await updateModel({ ...owner, modelId, modelData: draft('c') });
        expect(channels.get(1)?.models).toEqual(['c']);
        expect((await findAIModelDocById(modelId))?.pendingChannelChanges).toBeUndefined();
      }
    );

    it.each(['same save', 'separate saves'])(
      'keeps the current binding when removing the old name (%s)',
      async (via) => {
        const modelId = await startRename();
        if (via === 'separate saves') {
          await updateModelChannelBindings({ ...owner, model: 'b', addChannelIds: [1] });
          expect(channels.get(1)?.models).toEqual(['a', 'b']);
        }
        await updateChannel({ ...owner, id: 1, channelData: { models: ['b'] } });
        await updateModel({ ...owner, modelId, modelData: draft('c') });
        expect(channels.get(1)?.models).toEqual(['c']);
      }
    );

    it.each([true, false])(
      'uses the observed binding after a lost rebind response (applied=%s)',
      async (applied) => {
        const modelId = await startRename();
        await updateChannel({ ...owner, id: 1, channelData: { removeModels: ['a'] } });
        const error = new AxiosError('connection interrupted', 'ECONNRESET');
        mocks.group.update.mockImplementationOnce(async (id, patch) => {
          if (applied) Object.assign(channels.get(id)!, patch);
          throw error;
        });
        await expect(
          updateModelChannelBindings({ ...owner, model: 'b', addChannelIds: [1] })
        ).rejects.toBe(error);
        const pending = (await findAIModelDocById(modelId))?.pendingChannelChanges;
        expect(pending).toMatchObject({ unboundChannelIds: applied ? [] : [1] });
        await updateModel({ ...owner, modelId, modelData: draft('c') });
        expect(channels.get(1)?.models).toEqual(applied ? ['c'] : []);
      }
    );

    it.each(['model', 'channel'])('does not replay a rejected unlink via %s', async (via) => {
      // 渠道 1 改名失败，渠道 2 已经同步为 b，两个页面分别操作新旧名。
      const modelId = await startRename();
      const before = (await findAIModelDocById(modelId))?.pendingChannelChanges;
      const error = new Error('unlink rejected');
      mocks.group.update.mockRejectedValueOnce(error);
      await expect(
        via === 'model'
          ? updateModelChannelBindings({ ...owner, model: 'b', removeChannelIds: [2] })
          : updateChannel({ ...owner, id: 1, channelData: { removeModels: ['a'] } })
      ).rejects.toBe(error);
      expect((await findAIModelDocById(modelId))?.pendingChannelChanges).toEqual(before);
      await updateModel({ ...owner, modelId, modelData: draft('c') });
      expect(channels.get(1)?.models).toEqual(['c']);
      expect(channels.get(2)?.models).toEqual(['c']);
    });
  });

  it('preserves concurrently added models across a partial rename and retry', async () => {
    setChannel(1, {
      models: ['old-model', 'keep-model'],
      model_mapping: { 'old-model': 'upstream/old' }
    });
    setChannel(2, { models: ['old-model'] });

    mocks.group.update.mockImplementation(async (id, patch) => {
      if (id === 2) {
        // 模拟渠道 1 改名后、重试前，有另一并发写入向渠道 1 追加了新模型。
        channels.get(1)!.models.push('concurrent-model');
        throw new Error('channel 2 update failed');
      }
      Object.assign(channels.get(id)!, patch);
    });

    await expect(
      syncModelNameInChannels({
        canWrite: async () => true,
        oldModel: 'old-model',
        newModel: 'new-model',
        channelType: 'team',
        tmbId: TMB_ID
      })
    ).rejects.toThrow('channel 2 update failed');

    expect(channels.get(1)?.models).toEqual(['new-model', 'keep-model', 'concurrent-model']);
    expect(channels.get(1)?.model_mapping).toEqual({ 'new-model': 'upstream/old' });
    mocks.group.update.mockImplementation(async (id, patch) =>
      Object.assign(channels.get(id)!, patch)
    );
    await syncModelNameInChannels({
      canWrite: async () => true,
      oldModel: 'old-model',
      newModel: 'new-model',
      channelType: 'team',
      tmbId: TMB_ID
    });
    expect(channels.get(2)?.models).toEqual(['new-model']);
    expect(mocks.group.update).toHaveBeenCalledTimes(3);
  });

  it('stops processing further channels when the recovery lease expires', async () => {
    setChannel(1, { models: ['deleted'] });
    setChannel(2, { models: ['deleted'] });
    let expired = false;
    mocks.group.update.mockImplementationOnce(async () => {
      expired = true;
      throw new Error('write failed');
    });
    await expect(
      removeModelsFromChannels({
        channelType: 'team',
        tmbId: TMB_ID,
        models: ['deleted'],
        selectUnclaimed: async (names) => new Set(names),
        assertRecoveryValid: () => {
          if (expired) throw new Error('recovery lease lost');
        }
      })
    ).rejects.toThrow('recovery lease lost');
    expect(mocks.group.get).toHaveBeenCalledTimes(1);
  });

  it('removes deleted models against the latest channel state without clobbering concurrent additions', async () => {
    setChannel(1, {
      models: ['delete-me', 'stay-model'],
      model_mapping: { 'delete-me': 'upstream/del', 'stay-model': 'upstream/stay' }
    });

    const addStarted = Promise.withResolvers<void>();
    const completeAdd = Promise.withResolvers<void>();
    mocks.group.update.mockImplementationOnce(async (id, patch) => {
      addStarted.resolve();
      await completeAdd.promise;
      Object.assign(channels.get(id)!, patch);
    });

    const addPromise = updateModelChannelBindings({
      model: 'fresh-model',
      addChannelIds: [1],
      channelType: 'team',
      tmbId: TMB_ID
    });
    await Promise.race([addStarted.promise, addPromise]);

    const removePromise = removeModelsFromChannels({
      selectUnclaimed: async (names) => new Set(names),
      models: ['delete-me'],
      channelType: 'team',
      tmbId: TMB_ID
    });

    completeAdd.resolve();
    await Promise.all([addPromise, removePromise]);

    expect(channels.get(1)?.models).toEqual(['stay-model', 'fresh-model']);
    expect(channels.get(1)?.model_mapping).toEqual({ 'stay-model': 'upstream/stay' });
  });

  it('normalizes wait timeout to 409 UserError and Redis acquire error to 500 ServerConfigError without leaking keys', async () => {
    const timeoutSpy = vi.spyOn(LeaseCache.prototype, 'withConcurrency').mockRejectedValueOnce(
      new RedisLeaseWaitTimeoutError({
        key: `model-channel-write:team:${TMB_ID}:1`,
        label: 'test'
      })
    );
    try {
      const timeoutError = await withChannelWriteLock({
        channelId: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        fn: async () => undefined
      }).catch((error) => error);
      expect(timeoutError).toMatchObject({
        name: 'UserError',
        message: ModelErrEnum.channelWriteBusy
      });
      expect(isServerConfigError(timeoutError)).toBe(false);
    } finally {
      timeoutSpy.mockRestore();
    }

    const acquireSpy = vi.spyOn(LeaseCache.prototype, 'withConcurrency').mockRejectedValueOnce(
      new RedisLeaseAcquireError({
        key: `model-channel-write:team:${TMB_ID}:1`,
        label: 'test',
        cause: new Error('redis down')
      })
    );
    try {
      const acquireError = await withChannelWriteLock({
        channelId: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        fn: async () => undefined
      }).catch((error) => error);
      expect(acquireError).toMatchObject({
        name: 'ServerConfigError',
        message: ModelErrEnum.serviceUnavailable
      });
      expect(isServerConfigError(acquireError)).toBe(true);
    } finally {
      acquireSpy.mockRestore();
    }
  });

  it('audits succeeded channel bindings even when another channel write fails and rethrows the original error', async () => {
    setChannel(1, { name: 'Channel A', models: [] });
    setChannel(2, { name: 'Channel B', models: [] });

    const originalUpdate = mocks.group.update.getMockImplementation()!;
    mocks.group.update.mockImplementation(async (id, patch) => {
      if (id === 2) throw new Error('channel 2 unavailable');
      return originalUpdate(id, patch);
    });

    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const settledResults: Array<{ addedChannelIds: number[]; addedChannels: string[] }> = [];
    try {
      await expect(
        updateModelChannelBindings({
          model: 'partial-model',
          addChannelIds: [1, 2],
          channelType: 'team',
          tmbId: TMB_ID,
          audit: { userId: 'u1', teamId: 'team-1', tmbId: TMB_ID },
          auditModel: { modelId: 'm-1', name: 'Partial Model', provider: 'OpenAI' },
          onSettled: (result) => settledResults.push(result)
        })
      ).rejects.toThrow('channel 2 unavailable');

      expect(channels.get(1)?.models).toEqual(['partial-model']);
      expect(channels.get(2)?.models).toEqual([]);
      expect(settledResults).toEqual([
        expect.objectContaining({
          addedChannelIds: [1],
          addedChannels: ['Channel A']
        })
      ]);
      expect(addAuditSpy).toHaveBeenCalledTimes(1);
      expect(addAuditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          teamId: 'team-1',
          tmbId: TMB_ID,
          event: AuditEventEnum.UPDATE_MODEL,
          params: { addedChannels: ['Channel A'] }
        })
      );
    } finally {
      addAuditSpy.mockRestore();
    }
  });
});
