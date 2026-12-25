import { AxiosError } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LeaseCache,
  RedisLeaseAcquireError,
  RedisLeaseWaitTimeoutError
} from '@fastgpt/dal/redis/caches/lease';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { isServerConfigError, UserError } from '@fastgpt/global/common/error/utils';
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
  appendModelsToChannels,
  bindImportedModelsToChannel,
  removeModelsFromChannels,
  syncModelNameInChannels,
  updateModelChannelBindings
} from '@fastgpt/service/core/ai/model/channel/binding';
import { findOneAIModelDoc } from '@test/utils/aiModelFixture';
import * as channelLock from '@fastgpt/service/core/ai/model/channel/lock';
import * as templates from '@fastgpt/service/core/ai/model/template';
import { importFromChannel } from '@fastgpt/service/core/ai/model/importFromChannel';
import {
  createModel,
  createModelsFromTemplates,
  updateModel
} from '@fastgpt/service/core/ai/model/service';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { updateChannel } from '@fastgpt/service/core/ai/model/channel/service';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

const { withChannelWriteLock } = channelLock;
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

  beforeEach(async () => {
    vi.clearAllMocks();
    const teamRepo = injectRepo(TeamRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const defaultTeamId = '60000000000000000000000b';
    await Promise.all([
      teamRepo.deleteById({ id: defaultTeamId }),
      teamMemberRepo.deleteByTeam({ teamId: defaultTeamId })
    ]);
    await teamRepo.create({ data: { _id: defaultTeamId, name: 'Binding Test Team' } });
    await teamMemberRepo.create({
      data: {
        _id: TMB_ID,
        teamId: defaultTeamId,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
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

  describe('model identity during channel edits', () => {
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

    it.each([
      ['template', false],
      ['template', true],
      ['import', false],
      ['import', true]
    ] as const)('skips a renamed %s target before locking (name reused=%s)', async (via, reuse) => {
      const channel = setChannel(1);
      const original = draft('a');
      if (via === 'template') await createModel({ ...owner, modelData: original });
      const templateSpy = vi
        .spyOn(templates, 'refreshModelTemplates')
        .mockResolvedValue([original]);
      const audit = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      let originalId = '';
      // 在模型提交后、取得渠道锁前改名，模拟请求排队时模型的归属变化。
      const queued = vi
        .spyOn(channelLock, 'withChannelWriteLock')
        .mockImplementationOnce(async (args) => {
          const row = await findOneAIModelDoc({ model: 'a', tmbId: TMB_ID });
          if (!row) throw new Error('Expected a committed model before binding');
          originalId = row._id;
          await updateModel({ ...owner, modelId: originalId, modelData: draft('b') });
          if (reuse) await createModel({ ...owner, modelData: original });
          return withChannelWriteLock(args);
        });
      try {
        if (via === 'template') {
          await createModelsFromTemplates({
            ...owner,
            templates: [{ type: original.type, model: original.model }],
            channelIds: [1],
            audit: { userId: 'u1', teamId: owner.teamId, tmbId: TMB_ID }
          });
          expect(audit).not.toHaveBeenCalled();
          expect(mocks.group.update).not.toHaveBeenCalled();
        } else {
          const { results } = await importFromChannel({
            ...owner,
            channelId: 1,
            models: [original, draft('other')]
          });
          expect(results).toEqual([
            { status: 'failed', model: 'a', modelId: originalId, error: ModelErrEnum.unExist },
            { status: 'success', model: 'other', modelId: expect.any(String) }
          ]);
          expect(mocks.group.update).toHaveBeenCalledTimes(1);
        }
        expect(channel.models).toEqual(via === 'template' ? [] : ['other']);
        expect((await findOneAIModelDoc({ model: 'b', tmbId: TMB_ID }))?._id).toBe(originalId);
        expect(!!(await findOneAIModelDoc({ model: 'a', tmbId: TMB_ID }))).toBe(reuse);
      } finally {
        queued.mockRestore();
        audit.mockRestore();
        templateSpy.mockRestore();
      }
    });

    const startRename = async () => {
      const { modelId } = await createModel({ ...owner, modelData: draft('a') });
      setChannel(1, { models: ['a'] });
      setChannel(2, { models: ['a'] });
      mocks.group.update.mockRejectedValueOnce(new Error('rename unavailable'));
      await updateModel({ ...owner, modelId, modelData: draft('b') });
      expect(channels.get(1)?.models).toEqual(['a']);
      expect(channels.get(2)?.models).toEqual(['b']);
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
        await updateModel({ ...owner, modelId, modelData: draft('c') });
        expect(channels.get(1)?.models).toEqual(applied ? ['c'] : []);
      }
    );

    it.each(['model', 'channel'])('does not replay a rejected unlink via %s', async (via) => {
      // 渠道 1 改名失败，渠道 2 已经同步为 b，两个页面分别操作新旧名。
      const modelId = await startRename();
      const error = new Error('unlink rejected');
      mocks.group.update.mockRejectedValueOnce(error);
      await expect(
        via === 'model'
          ? updateModelChannelBindings({ ...owner, model: 'b', removeChannelIds: [2] })
          : updateChannel({ ...owner, id: 1, channelData: { removeModels: ['a'] } })
      ).rejects.toBe(error);
      await updateModel({ ...owner, modelId, modelData: draft('c') });
      expect(channels.get(1)?.models).toEqual(['a']);
      expect(channels.get(2)?.models).toEqual(['c']);
    });
  });

  it('continues after a failed channel write without reverting or retrying any channel', async () => {
    setChannel(1, { models: ['old'] });
    setChannel(2, { models: ['old'] });
    setChannel(3, { models: ['old', 'new'], model_mapping: { old: 'before', new: 'manual' } });
    mocks.group.update.mockImplementation(async (id, patch) => {
      if (id === 2) throw new Error('channel 2 update failed');
      Object.assign(channels.get(id)!, patch);
    });
    await expect(
      syncModelNameInChannels({
        canWrite: async () => true,
        oldModel: 'old',
        newModel: 'new',
        channelType: 'team',
        tmbId: TMB_ID
      })
    ).rejects.toThrow('channel 2 update failed');
    expect(mocks.group.update.mock.calls.map(([id]) => id)).toEqual([1, 2, 3]);
    expect(channels.get(1)?.models).toEqual(['new']);
    expect(channels.get(2)?.models).toEqual(['old']);
    expect(channels.get(3)).toMatchObject({ models: ['new'], model_mapping: { new: 'manual' } });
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

  it('aggregates multiple models into a single write per channel (M×N -> N) and isolates per-channel failures', async () => {
    setChannel(1, { name: 'Channel A', models: ['existing-a'] });
    setChannel(2, { name: 'Channel B', models: ['existing-b', 'model-1'] });
    setChannel(3, { name: 'Channel C', models: [] });

    const baseUpdate = mocks.group.update.getMockImplementation()!;
    mocks.group.update.mockImplementation(async (id, patch) => {
      if (id === 3) throw new Error('channel 3 write failed');
      return baseUpdate(id, patch);
    });

    const result = await appendModelsToChannels({
      models: ['model-1', 'model-2', 'model-1', 'model-3'],
      channelIds: [1, 2, 3, 1],
      channelType: 'team',
      tmbId: TMB_ID
    });

    expect(mocks.group.update).toHaveBeenCalledTimes(3);
    expect(channels.get(1)?.models).toEqual(['existing-a', 'model-1', 'model-2', 'model-3']);
    expect(channels.get(2)?.models).toEqual(['existing-b', 'model-1', 'model-2', 'model-3']);
    expect(result.addedModelsByChannel).toEqual(
      expect.arrayContaining([
        {
          channelId: 1,
          channelName: 'Channel A',
          addedModels: ['model-1', 'model-2', 'model-3']
        },
        {
          channelId: 2,
          channelName: 'Channel B',
          addedModels: ['model-2', 'model-3']
        }
      ])
    );
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ channelId: 3 });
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
    try {
      await expect(
        updateModelChannelBindings({
          model: 'partial-model',
          addChannelIds: [1, 2],
          channelType: 'team',
          tmbId: TMB_ID,
          audit: { userId: 'u1', teamId: 'team-1', tmbId: TMB_ID },
          auditModel: { modelId: 'm-1', name: 'Partial Model', provider: 'OpenAI' }
        })
      ).rejects.toThrow('channel 2 unavailable');

      expect(channels.get(1)?.models).toEqual(['partial-model']);
      expect(channels.get(2)?.models).toEqual([]);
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

  describe('channel model capacity enforcement across all binding entrypoints', () => {
    const makeModels = (count: number) => Array.from({ length: count }, (_, i) => `m-${i}`);

    it('allows reaching 2000 models, treats duplicate binds as no-ops, and rejects growth past 2000 or legacy oversized channels across manual, batch append, and import paths', async () => {
      // 1. 1999 -> 2000: 三条绑定路径均允许恰好达到 2000。
      setChannel(1, { name: 'Manual-1999', models: makeModels(1999) });
      await updateModelChannelBindings({
        model: 'm-1999',
        addChannelIds: [1],
        channelType: 'team',
        tmbId: TMB_ID
      });
      expect(channels.get(1)?.models).toHaveLength(2000);

      setChannel(2, { name: 'Batch-1999', models: makeModels(1999) });
      const batchTo2000 = await appendModelsToChannels({
        models: ['m-1999'],
        channelIds: [2],
        channelType: 'team',
        tmbId: TMB_ID
      });
      expect(batchTo2000.failures).toEqual([]);
      expect(channels.get(2)?.models).toHaveLength(2000);

      setChannel(3, { name: 'Import-1999', models: makeModels(1999) });
      const importTo2000 = await bindImportedModelsToChannel({
        channelId: 3,
        channelType: 'team',
        tmbId: TMB_ID,
        models: [{ model: 'm-1999', modelId: 'id-1999' }],
        currentModelIds: async () => new Set(['id-1999'])
      });
      expect(importTo2000.get('id-1999')).toEqual({ status: 'success' });
      expect(channels.get(3)?.models).toHaveLength(2000);

      // 2. 满额（2000）与历史超限（2001）：重复绑定幂等不写，新增模型拒绝且不写、不计成功审计。
      const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      try {
        for (const [channelId, count] of [
          [10, 2000],
          [11, 2001]
        ] as const) {
          setChannel(channelId, { name: `Full-${count}`, models: makeModels(count) });
          mocks.group.update.mockClear();
          addAuditSpy.mockClear();

          // 重复绑定已有模型：不占位、不发 PUT、不报错、不写审计。
          await updateModelChannelBindings({
            model: 'm-0',
            addChannelIds: [channelId],
            channelType: 'team',
            tmbId: TMB_ID,
            audit: { userId: 'u1', teamId: 'team-1', tmbId: TMB_ID },
            auditModel: { modelId: 'm-0-id', name: 'm-0', provider: 'OpenAI' }
          });
          const dupBatch = await appendModelsToChannels({
            models: ['m-0'],
            channelIds: [channelId],
            channelType: 'team',
            tmbId: TMB_ID
          });
          expect(dupBatch).toEqual({ addedModelsByChannel: [], failures: [] });
          const dupImport = await bindImportedModelsToChannel({
            channelId,
            channelType: 'team',
            tmbId: TMB_ID,
            models: [{ model: 'm-0', modelId: 'id-0' }],
            currentModelIds: async () => new Set(['id-0'])
          });
          expect(dupImport.get('id-0')).toEqual({ status: 'success' });
          expect(mocks.group.update).not.toHaveBeenCalled();
          expect(addAuditSpy).not.toHaveBeenCalled();

          // 新增模型超限：三条入口均拒绝，零 PUT，零成功审计。
          const manualError = await updateModelChannelBindings({
            model: 'm-overflow',
            addChannelIds: [channelId],
            channelType: 'team',
            tmbId: TMB_ID,
            audit: { userId: 'u1', teamId: 'team-1', tmbId: TMB_ID },
            auditModel: { modelId: 'm-ov-id', name: 'm-overflow', provider: 'OpenAI' }
          }).catch((error) => error);
          expect(manualError).toBeInstanceOf(UserError);
          expect(manualError.message).toBe(ModelErrEnum.invalidModelConfig);

          const batchOverflow = await appendModelsToChannels({
            models: ['m-overflow'],
            channelIds: [channelId],
            channelType: 'team',
            tmbId: TMB_ID
          });
          expect(batchOverflow.addedModelsByChannel).toEqual([]);
          expect(batchOverflow.failures).toHaveLength(1);
          expect(batchOverflow.failures[0].channelId).toBe(channelId);
          const batchOverflowError = batchOverflow.failures[0].error;
          expect(batchOverflowError).toBeInstanceOf(UserError);
          if (batchOverflowError instanceof UserError) {
            expect(batchOverflowError.message).toBe(ModelErrEnum.invalidModelConfig);
          }

          const importOverflow = await bindImportedModelsToChannel({
            channelId,
            channelType: 'team',
            tmbId: TMB_ID,
            models: [{ model: 'm-overflow', modelId: 'id-ov' }],
            currentModelIds: async () => new Set(['id-ov'])
          });
          expect(importOverflow.get('id-ov')).toEqual({
            status: 'failed',
            error: ModelErrEnum.invalidModelConfig
          });

          expect(mocks.group.update).not.toHaveBeenCalled();
          expect(addAuditSpy).not.toHaveBeenCalled();
          expect(channels.get(channelId)?.models).toHaveLength(count);
        }

        // 3. 部分成功 + 部分满额：仅审计成功渠道，失败渠道不计入成功审计并抛出容量错误。
        setChannel(20, { name: 'Has-Space', models: [] });
        setChannel(21, { name: 'Full-2000', models: makeModels(2000) });
        mocks.group.update.mockClear();
        addAuditSpy.mockClear();

        const partialError = await updateModelChannelBindings({
          model: 'm-new',
          addChannelIds: [20, 21],
          channelType: 'team',
          tmbId: TMB_ID,
          audit: { userId: 'u1', teamId: 'team-1', tmbId: TMB_ID },
          auditModel: { modelId: 'm-new-id', name: 'm-new', provider: 'OpenAI' }
        }).catch((error) => error);

        expect(partialError).toBeInstanceOf(UserError);
        expect(partialError.message).toBe(ModelErrEnum.invalidModelConfig);
        expect(mocks.group.update).toHaveBeenCalledTimes(1);
        expect(channels.get(20)?.models).toEqual(['m-new']);
        expect(channels.get(21)?.models).toHaveLength(2000);
        expect(addAuditSpy).toHaveBeenCalledTimes(1);
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            event: AuditEventEnum.UPDATE_MODEL,
            params: { addedChannels: ['Has-Space'] }
          })
        );
      } finally {
        addAuditSpy.mockRestore();
      }
    });
  });
});
