import { beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const mocks = vi.hoisted(() => {
  const createClient = () => ({
    get: vi.fn(),
    update: vi.fn(),
    list: vi.fn(),
    listAll: vi.fn(),
    create: vi.fn(),
    delete: vi.fn(),
    updateStatus: vi.fn(),
    batchDelete: vi.fn(),
    batchUpdateStatus: vi.fn()
  });
  const group = createClient();
  const system = createClient();
  const getChannelsAffectedModels = vi.fn().mockResolvedValue([]);
  return {
    getTypeMetas: vi.fn(),
    group,
    system,
    getChannelsAffectedModels,
    groupFactory: vi.fn((_groupId: string) => ({ channels: group }))
  };
});

vi.mock('@fastgpt/service/thirdProvider/aiproxy/client', () => ({
  aiProxyClient: {
    getTypeMetas: mocks.getTypeMetas,
    system: { channels: mocks.system },
    group: mocks.groupFactory
  }
}));

vi.mock('@fastgpt/service/core/ai/model/channel/association', () => ({
  getChannelsAffectedModels: mocks.getChannelsAffectedModels
}));

import {
  createChannel,
  updateChannel,
  updateChannelStatus,
  batchOperateChannels,
  deleteChannel,
  getChannelTypeMetas
} from '@fastgpt/service/core/ai/model/channel/service';
import { resetChannelCache } from '@fastgpt/service/core/ai/model/channel/cache';
import { withChannelWriteLock } from '@fastgpt/service/core/ai/model/channel/lock';
import { resolveChannelObservabilityScope } from '@fastgpt/service/core/ai/model/channel/resolve';
import {
  getMemberGroupId,
  parseTmbIdFromGroupId
} from '@fastgpt/service/thirdProvider/aiproxy/group';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';

const TEAM_ID = '60000000000000000000000b';
const TMB_ID = '60000000000000000000000a';
const GROUP_ID = `fastgpt:tmb:${TMB_ID}`;

const makeChannel = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  name: `ch-${id}`,
  type: 1,
  key: `sk-${id}`,
  status: 1,
  priority: 5,
  models: [] as string[],
  group_id: GROUP_ID,
  ...overrides
});

const notFound = () => Promise.reject({ response: { status: 404 } });

describe('getChannelTypeMetas', () => {
  beforeEach(() => {
    resetChannelCache();
    mocks.getTypeMetas.mockReset();
    global.aiproxyChannelsCache = [];
  });

  it('merges display metadata and restricts creation to the intersection without leaking upstream extras', async () => {
    const name = { en: 'Custom', 'zh-CN': '自定义', 'zh-Hant': '自訂' };
    const displayChannels = [
      { channelId: 1, name, avatar: 'custom.svg', website: 'https://custom.example.com' },
      { channelId: 2, name, avatar: 'legacy.svg' },
      { channelId: 4, name, avatar: 'bad-website.svg', website: 123 }
    ];
    global.aiproxyChannelsCache = displayChannels;
    const upstream = {
      1: {
        name: 'Upstream',
        defaultBaseUrl: 'https://api.example.com',
        keyHelp: 'sk-*',
        key: 'secret'
      },
      3: { name: 'Unknown', defaultBaseUrl: '', keyHelp: '' }
    };
    mocks.getTypeMetas.mockResolvedValue(upstream);

    expect(await getChannelTypeMetas()).toEqual({
      1: {
        name: 'Upstream',
        defaultBaseUrl: 'https://api.example.com',
        keyHelp: 'sk-*',
        displayName: name,
        avatar: 'custom.svg',
        order: 0,
        website: 'https://custom.example.com',
        canCreate: true
      },
      2: {
        name: 'Custom',
        defaultBaseUrl: '',
        keyHelp: '',
        displayName: name,
        avatar: 'legacy.svg',
        order: 1,
        website: undefined,
        canCreate: false
      },
      3: { name: 'Unknown', defaultBaseUrl: '', keyHelp: '', canCreate: false },
      4: {
        name: 'Custom',
        defaultBaseUrl: '',
        keyHelp: '',
        displayName: name,
        avatar: 'bad-website.svg',
        order: 2,
        website: undefined,
        canCreate: false
      }
    });
    expect(upstream[1].key).toBe('secret');

    // 上游缓存命中时，Plugin 的展示更新仍须立即生效。
    global.aiproxyChannelsCache[0].avatar = 'updated.svg';
    global.aiproxyChannelsCache.reverse();
    expect((await getChannelTypeMetas())[1]).toMatchObject({ avatar: 'updated.svg', order: 2 });
    expect(mocks.getTypeMetas).toHaveBeenCalledTimes(1);
  });

  it('supports empty and uninitialized display caches', async () => {
    mocks.getTypeMetas.mockResolvedValue({});
    expect(await getChannelTypeMetas()).toEqual({});
    vi.stubGlobal('aiproxyChannelsCache', undefined);
    try {
      expect(await getChannelTypeMetas()).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('propagates upstream errors and allows a subsequent retry', async () => {
    const error = new Error('AI Proxy unavailable');
    mocks.getTypeMetas.mockRejectedValueOnce(error).mockResolvedValueOnce({});
    await expect(getChannelTypeMetas()).rejects.toBe(error);
    await expect(getChannelTypeMetas()).resolves.toEqual({});
  });
});

describe('channel service', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
    const teamRepo = injectRepo(TeamRepoToken);
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    await Promise.all([
      teamRepo.deleteById({ id: TEAM_ID }),
      teamMemberRepo.deleteByTeam({ teamId: TEAM_ID })
    ]);
    await teamRepo.create({ data: { _id: TEAM_ID, name: 'Test Channel Team' } });
    await teamMemberRepo.create({
      data: {
        _id: TMB_ID,
        teamId: TEAM_ID,
        userId: createEntityId(),
        status: TeamMemberStatusEnum.active
      }
    });
    mocks.group.list.mockResolvedValue({ channels: [], total: 0 });
    mocks.group.listAll.mockResolvedValue([]);
    mocks.group.batchUpdateStatus.mockImplementation(async (ids: number[]) => ({
      succeededIds: ids,
      failures: []
    }));
    mocks.system.list.mockResolvedValue({ channels: [], total: 0 });
    mocks.system.listAll.mockResolvedValue([]);
    mocks.system.batchUpdateStatus.mockImplementation(async (ids: number[]) => ({
      succeededIds: ids,
      failures: []
    }));
  });

  describe('createChannel', () => {
    it('applies protocol defaults on the server and preserves explicit overrides', async () => {
      mocks.group.create.mockResolvedValue({ id: 12 });
      const channelData = { name: '  normalized  ', type: 1, key: 'sk-new', models: [] };
      await expect(
        createChannel({ channelType: 'team', tmbId: TMB_ID, channelData })
      ).resolves.toEqual({ id: 12 });
      expect(mocks.group.create).toHaveBeenLastCalledWith({
        ...channelData,
        name: 'normalized',
        configs: { map_reasoning_to_reasoning_content: true, chat_upstream_protocol: 'auto' }
      });
      await createChannel({
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: {
          ...channelData,
          configs: { map_reasoning_to_reasoning_content: false, custom: 1 }
        }
      });
      expect(mocks.group.create).toHaveBeenLastCalledWith(
        expect.objectContaining({
          configs: {
            map_reasoning_to_reasoning_content: false,
            chat_upstream_protocol: 'auto',
            custom: 1
          }
        })
      );
      await createChannel({
        channelType: 'system',
        tmbId: TMB_ID,
        channelData: { ...channelData, type: 14, configs: { custom: 2 } }
      });
      expect(mocks.system.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ configs: { custom: 2 } })
      );
    });

    it.each([1, 3, 4])(
      'defaults channel type %s to auto and preserves explicit overrides',
      async (type) => {
        const channelData = {
          name: 'protocol-channel',
          type,
          key: 'sk-new',
          models: ['gpt-5.4-nano']
        };
        await createChannel({ channelType: 'system', tmbId: TMB_ID, channelData });
        expect(mocks.system.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            configs: expect.objectContaining({ chat_upstream_protocol: 'auto' })
          })
        );
        await createChannel({
          channelType: 'system',
          tmbId: TMB_ID,
          channelData: {
            ...channelData,
            configs: { chat_upstream_protocol: 'chat_completions' }
          }
        });
        expect(mocks.system.create).toHaveBeenLastCalledWith(
          expect.objectContaining({
            configs: expect.objectContaining({ chat_upstream_protocol: 'chat_completions' })
          })
        );
      }
    );

    it('rejects creation if a channel with the same name already exists', async () => {
      mocks.group.listAll.mockResolvedValue([makeChannel(1, { name: 'first-channel' })]);

      await expect(
        createChannel({
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: {
            name: 'first-channel',
            type: 1,
            key: 'sk-new',
            models: ['model-1']
          }
        })
      ).rejects.toBe(ModelErrEnum.channelNameConflict);

      expect(mocks.group.create).not.toHaveBeenCalled();
    });

    it('maps storage-level duplicate error to channelNameConflict on concurrent creation', async () => {
      mocks.group.listAll.mockResolvedValue([]);
      mocks.group.create.mockRejectedValue(new Error('channel name duplicated'));

      await expect(
        createChannel({
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: {
            name: 'concurrent-channel',
            type: 1,
            key: 'sk-new',
            models: ['model-1']
          }
        })
      ).rejects.toBe(ModelErrEnum.channelNameConflict);
    });

    it('enforces resource.teamModel.maxChannelsPerMember for team channels while leaving system channels unlimited', async () => {
      getTestInstanceConfig().resource.teamModel.maxChannelsPerMember = 2;
      mocks.group.list.mockResolvedValue({ channels: [makeChannel(1)], total: 2 });

      await expect(
        createChannel({
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { name: 'over-limit', type: 1, key: 'sk-new', models: [] }
        })
      ).rejects.toThrow(ModelErrEnum.teamChannelLimitExceeded);
      expect(mocks.group.create).not.toHaveBeenCalled();

      mocks.system.list.mockResolvedValue({ channels: [makeChannel(1)], total: 500 });
      mocks.system.create.mockResolvedValue({ id: 501 });
      await expect(
        createChannel({
          channelType: 'system',
          tmbId: TMB_ID,
          channelData: { name: 'sys-ch', type: 1, key: 'sk-sys', models: [] }
        })
      ).resolves.toEqual({ id: 501 });
    });

    it('serializes concurrent team channel creation for the same member so the last quota slot cannot be oversold', async () => {
      getTestInstanceConfig().resource.teamModel.maxChannelsPerMember = 2;
      const existingChannels = [makeChannel(1, { name: 'existing-ch' })];
      const firstCreateStarted = Promise.withResolvers<void>();
      const releaseFirstCreate = Promise.withResolvers<void>();

      mocks.group.list.mockImplementation(async () => ({
        channels: existingChannels.slice(0, 1),
        total: existingChannels.length
      }));
      mocks.group.listAll.mockImplementation(async () => [...existingChannels]);
      mocks.group.create.mockImplementation(async (data: { name: string }) => {
        if (existingChannels.length === 1) {
          firstCreateStarted.resolve();
          await releaseFirstCreate.promise;
        }
        const created = makeChannel(existingChannels.length + 1, { name: data.name });
        existingChannels.push(created);
        return { id: created.id };
      });

      const firstPromise = createChannel({
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { name: 'concurrent-a', type: 1, key: 'sk-a', models: [] }
      });
      await Promise.race([firstCreateStarted.promise, firstPromise]);

      const secondPromise = createChannel({
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { name: 'concurrent-b', type: 1, key: 'sk-b', models: [] }
      });

      // 第二个请求必须等待成员创建锁，不得在第一个请求落库前并发进入 create。
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(mocks.group.create).toHaveBeenCalledTimes(1);

      releaseFirstCreate.resolve();
      const [firstResult, secondResult] = await Promise.allSettled([firstPromise, secondPromise]);

      expect(firstResult).toEqual({ status: 'fulfilled', value: { id: 2 } });
      expect(secondResult.status).toBe('rejected');
      if (secondResult.status === 'rejected') {
        expect(secondResult.reason).toBeInstanceOf(UserError);
        expect(secondResult.reason.message).toBe(ModelErrEnum.teamChannelLimitExceeded);
      }
      expect(mocks.group.create).toHaveBeenCalledTimes(1);
      expect(existingChannels).toHaveLength(2);
    });

    it('rejects private/loopback/metadata base_url for team channels (SSRF protection) while allowing system channels', async () => {
      for (const unsafeUrl of [
        'http://127.0.0.1:8080/v1',
        'http://169.254.169.254/latest/meta-data'
      ]) {
        await expect(
          createChannel({
            channelType: 'team',
            tmbId: TMB_ID,
            channelData: {
              name: 'ssrf-ch',
              type: 1,
              key: 'sk-new',
              base_url: unsafeUrl,
              models: []
            }
          })
        ).rejects.toThrow('base_url');
      }
      expect(mocks.group.create).not.toHaveBeenCalled();

      mocks.system.create.mockResolvedValue({ id: 77 });
      await expect(
        createChannel({
          channelType: 'system',
          tmbId: TMB_ID,
          channelData: {
            name: 'local-vllm',
            type: 1,
            key: 'sk-sys',
            base_url: 'http://127.0.0.1:8000/v1',
            models: []
          }
        })
      ).resolves.toEqual({ id: 77 });
    });
  });

  describe('updateChannel', () => {
    it.each(['system', 'team'] as const)(
      'merges protocol changes without dropping other %s channel configs',
      async (channelType) => {
        const client = channelType === 'system' ? mocks.system : mocks.group;
        client.get.mockResolvedValue(
          makeChannel(1, {
            configs: {
              chat_upstream_protocol: 'responses',
              map_reasoning_to_reasoning_content: false,
              responses_first_event_timeout: 10,
              vendor_option: { enabled: true }
            }
          })
        );
        await updateChannel({
          id: 1,
          channelType,
          tmbId: TMB_ID,
          channelData: {
            configs: { chat_upstream_protocol: 'chat_completions' }
          }
        });
        expect(client.update).toHaveBeenCalledWith(1, {
          configs: {
            chat_upstream_protocol: 'chat_completions',
            map_reasoning_to_reasoning_content: false,
            responses_first_event_timeout: 10,
            vendor_option: { enabled: true }
          }
        });
      }
    );

    it('forwards only explicitly provided fields and preserves key when key is omitted', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { name: 'ch-1', key: 'sk-1' }));
      mocks.group.list.mockResolvedValue({
        channels: [makeChannel(1, { name: 'ch-1' })],
        total: 1
      });

      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: {
          name: 'renamed-channel',
          type: 1,
          models: ['m1']
        }
      });

      expect(mocks.group.update).toHaveBeenCalledWith(1, {
        name: 'renamed-channel',
        type: 1,
        models: ['m1']
      });
    });

    it('updates key when new key is explicitly provided', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1));
      mocks.group.list.mockResolvedValue({
        channels: [makeChannel(1)],
        total: 1
      });

      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { key: 'new-sk' }
      });

      expect(mocks.group.update).toHaveBeenCalledWith(1, { key: 'new-sk' });
    });

    it('rejects update if renamed channel conflicts with an existing channel name', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { name: 'old-name' }));
      mocks.group.listAll.mockResolvedValue([
        makeChannel(1, { name: 'old-name' }),
        makeChannel(2, { name: 'conflict-name' })
      ]);

      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { name: 'conflict-name' }
        })
      ).rejects.toBe(ModelErrEnum.channelNameConflict);

      expect(mocks.group.update).not.toHaveBeenCalled();
    });

    it('rejects unsafe base_url on team channel update', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { name: 'ch-1' }));

      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { base_url: 'http://127.0.0.1:6379' }
        })
      ).rejects.toThrow('base_url');
      expect(mocks.group.update).not.toHaveBeenCalled();
    });

    it('allows keeping the same name without triggering conflict', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { name: 'same-name' }));
      mocks.group.list.mockResolvedValue({
        channels: [makeChannel(1, { name: 'same-name' })],
        total: 1
      });

      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { name: 'same-name', type: 1 }
        })
      ).resolves.toBeUndefined();

      expect(mocks.group.update).toHaveBeenCalledWith(1, {
        name: 'same-name',
        type: 1
      });
    });

    it('maps storage-level duplicate error to channelNameConflict on concurrent rename', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { name: 'old-name' }));
      mocks.group.list.mockResolvedValue({
        channels: [makeChannel(1, { name: 'old-name' })],
        total: 1
      });
      mocks.group.update.mockRejectedValueOnce(new Error('channel name duplicated'));

      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { name: 'concurrent-rename' }
        })
      ).rejects.toBe(ModelErrEnum.channelNameConflict);
    });

    it('routes system scope to system channels and rejects non-existent channel', async () => {
      mocks.system.get.mockImplementation(notFound);

      await expect(
        updateChannel({
          id: 99,
          channelType: 'system',
          tmbId: '',
          channelData: { name: 'any' }
        })
      ).rejects.toBe(ModelErrEnum.channelNotExist);

      expect(mocks.groupFactory).not.toHaveBeenCalled();
      expect(mocks.system.update).not.toHaveBeenCalled();
    });

    it('merges incremental model and mapping deltas against the latest channel state without clobbering concurrent additions', async () => {
      mocks.group.get.mockResolvedValue(
        makeChannel(1, {
          models: ['base-model', 'removed-model', 'concurrently-imported'],
          model_mapping: {
            'base-model': 'up/base-old',
            'removed-model': 'up/removed',
            'concurrently-imported': 'up/imported'
          }
        })
      );

      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: {
          addModels: ['added-model'],
          removeModels: ['removed-model'],
          setModelMapping: { 'base-model': 'up/base-new', 'added-model': 'up/added' },
          removeModelMappingKeys: ['removed-model']
        }
      });

      expect(mocks.group.update).toHaveBeenCalledWith(1, {
        models: ['base-model', 'concurrently-imported', 'added-model'],
        model_mapping: {
          'concurrently-imported': 'up/imported',
          'base-model': 'up/base-new',
          'added-model': 'up/added'
        }
      });
    });

    it('skips AI Proxy writes when an update patch has no effective changes', async () => {
      mocks.group.get.mockResolvedValue(makeChannel(1, { models: ['m1'], model_mapping: {} }));

      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: {}
      });
      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { addModels: ['m1'], removeModelMappingKeys: ['missing'] }
      });

      expect(mocks.group.update).not.toHaveBeenCalled();
    });

    it('rejects mixing full models or model_mapping with incremental deltas', async () => {
      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { models: ['m1'], addModels: ['m2'] }
        })
      ).rejects.toBe(ModelErrEnum.invalidModelConfig);

      await expect(
        updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { model_mapping: {}, setModelMapping: { m1: 'up' } }
        })
      ).rejects.toBe(ModelErrEnum.invalidModelConfig);

      expect(mocks.group.update).not.toHaveBeenCalled();
    });
  });

  describe('updateChannelStatus', () => {
    it.each(['team', 'system'] as const)('updates status in %s scope', async (channelType) => {
      const client = channelType === 'team' ? mocks.group : mocks.system;
      client.get.mockResolvedValue(makeChannel(1));
      await updateChannelStatus({ id: 1, status: 2, channelType, tmbId: TMB_ID });
      expect(client.updateStatus).toHaveBeenCalledWith(1, 2);
    });

    it('rejects if channel does not exist', async () => {
      mocks.group.get.mockImplementation(notFound);

      await expect(
        updateChannelStatus({
          id: 99,
          status: 2,
          channelType: 'team',
          tmbId: TMB_ID
        })
      ).rejects.toBe(ModelErrEnum.channelNotExist);

      expect(mocks.group.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('deleteChannel', () => {
    it.each(['team', 'system'] as const)(
      'deletes channels in %s scope with affected models',
      async (channelType) => {
        const client = channelType === 'team' ? mocks.group : mocks.system;
        const affected = [{ modelId: 'm-1', name: 'M1', model: 'gpt-4o' }];
        client.get.mockResolvedValue(makeChannel(1));
        mocks.getChannelsAffectedModels.mockResolvedValue(affected);

        const result = await deleteChannel({ teamId: TEAM_ID, id: 1, channelType, tmbId: TMB_ID });
        expect(mocks.getChannelsAffectedModels).toHaveBeenCalledWith({
          channels: [expect.objectContaining({ id: 1 })],
          channelType,
          teamId: TEAM_ID,
          tmbId: TMB_ID
        });
        expect(client.delete).toHaveBeenCalledWith(1);
        expect(result).toEqual({ affectedModels: affected });
      }
    );

    it('rejects if channel does not exist', async () => {
      mocks.group.get.mockImplementation(notFound);

      await expect(
        deleteChannel({
          teamId: TEAM_ID,
          id: 99,
          channelType: 'team',
          tmbId: TMB_ID
        })
      ).rejects.toBe(ModelErrEnum.channelNotExist);

      expect(mocks.group.delete).not.toHaveBeenCalled();
    });
  });

  describe('batchOperateChannels', () => {
    it.each(['team', 'system'] as const)(
      'batch deletes channels in %s scope',
      async (channelType) => {
        const client = channelType === 'team' ? mocks.group : mocks.system;
        const affected = [{ modelId: 'm-1', name: 'M1', model: 'gpt-4o' }];
        client.get.mockImplementation((id: number) => Promise.resolve(makeChannel(id)));
        mocks.getChannelsAffectedModels.mockResolvedValue(affected);

        const result = await batchOperateChannels({
          teamId: TEAM_ID,
          body: { ids: [1, 2], action: 'delete', channelType },
          tmbId: TMB_ID
        });
        expect(mocks.getChannelsAffectedModels).toHaveBeenCalledWith({
          channels: [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })],
          channelType,
          teamId: TEAM_ID,
          tmbId: TMB_ID
        });
        expect(client.batchDelete).toHaveBeenCalledWith([1, 2]);
        expect(result).toEqual({ affectedModels: affected });
      }
    );

    it.each(['team', 'system'] as const)(
      'batch updates status in %s scope',
      async (channelType) => {
        const client = channelType === 'team' ? mocks.group : mocks.system;
        client.get.mockImplementation((id: number) => Promise.resolve(makeChannel(id)));
        const result = await batchOperateChannels({
          teamId: TEAM_ID,
          body: { ids: [1, 2], action: 'status', status: 2, channelType },
          tmbId: TMB_ID
        });
        expect(client.batchUpdateStatus).toHaveBeenCalledWith([1, 2], 2);
        expect(mocks.getChannelsAffectedModels).not.toHaveBeenCalled();
        expect(result).toEqual({});
      }
    );

    it('rejects if any channel does not exist in batch operation', async () => {
      mocks.group.get.mockImplementation((id: number) =>
        id === 1 ? Promise.resolve(makeChannel(1)) : notFound()
      );

      await expect(
        batchOperateChannels({
          teamId: TEAM_ID,
          body: { ids: [1, 2], action: 'delete', channelType: 'team' },
          tmbId: TMB_ID
        })
      ).rejects.toBe(ModelErrEnum.channelNotExist);

      expect(mocks.group.batchDelete).not.toHaveBeenCalled();
    });

    it('audits confirmed succeeded status changes before rethrowing when batchUpdateStatus partially fails', async () => {
      const ids = Array.from({ length: 12 }, (_, i) => i + 1);
      const firstError = new Error('channel 1 status failed');
      mocks.group.get.mockImplementation((id: number) =>
        Promise.resolve(makeChannel(id, { name: `ch-${id}`, status: id === 12 ? 2 : 1 }))
      );
      mocks.group.batchUpdateStatus.mockResolvedValueOnce({
        succeededIds: ids.slice(1),
        failures: [{ id: 1, error: firstError }]
      });

      const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      try {
        await expect(
          batchOperateChannels({
            teamId: TEAM_ID,
            body: { ids, action: 'status', status: 2, channelType: 'team' },
            tmbId: TMB_ID,
            audit: { userId: 'u-1', teamId: TEAM_ID, tmbId: TMB_ID }
          })
        ).rejects.toBe(firstError);

        // 1 失败未审计，12 原状态已为 2 未变化，仅记录 2..11 共 10 条确认成功变更。
        expect(addAuditSpy).toHaveBeenCalledTimes(1);
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId: TEAM_ID,
            tmbId: TMB_ID,
            event: AuditEventEnum.UPDATE_MODEL_CHANNEL_STATUS,
            params: { status: '2', count: '10' }
          })
        );
      } finally {
        addAuditSpy.mockRestore();
      }
    });
  });

  describe('updateChannel audit diffing', () => {
    it('skips audit when submitted patch values match the current channel snapshot and logs only actually changed fields', async () => {
      const current = makeChannel(1, { name: 'Alpha', priority: 5 });
      mocks.group.get.mockResolvedValue(current);
      mocks.group.list.mockResolvedValue({ channels: [current], total: 1 });
      mocks.group.update.mockResolvedValue(undefined);

      const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
      const audit = { userId: 'u-1', teamId: TEAM_ID, tmbId: TMB_ID };
      try {
        await updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { priority: 5 },
          audit
        });
        expect(addAuditSpy).not.toHaveBeenCalled();

        await updateChannel({
          id: 1,
          channelType: 'team',
          tmbId: TMB_ID,
          channelData: { priority: 10 },
          audit
        });
        expect(addAuditSpy).toHaveBeenCalledTimes(1);
        expect(addAuditSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            teamId: TEAM_ID,
            tmbId: TMB_ID,
            event: AuditEventEnum.UPDATE_MODEL_CHANNEL,
            params: { changedFields: ['priority'] }
          })
        );
      } finally {
        addAuditSpy.mockRestore();
      }
    });
  });

  describe('member groupId 24-hex normalization', () => {
    it('normalizes uppercase 24-hex tmbId in member groupId helpers while preserving non-hex IDs', () => {
      expect(getMemberGroupId(TMB_ID.toUpperCase())).toBe(GROUP_ID);
      expect(parseTmbIdFromGroupId(`fastgpt:tmb:${TMB_ID.toUpperCase()}`)).toBe(TMB_ID);
      expect(getMemberGroupId('Member-Alpha')).toBe('fastgpt:tmb:Member-Alpha');
      expect(parseTmbIdFromGroupId('fastgpt:tmb:Member-Alpha')).toBe('Member-Alpha');
      expect(parseTmbIdFromGroupId('other:group')).toBeUndefined();
    });

    it('routes uppercase 24-hex tmbId team channel updates and observability to canonical lowercase groupId', async () => {
      const current = makeChannel(1, { name: 'Alpha', priority: 5 });
      mocks.groupFactory.mockClear();
      mocks.group.get.mockResolvedValue(current);
      mocks.group.list.mockResolvedValue({ channels: [current], total: 1 });
      mocks.group.update.mockResolvedValue(undefined);

      await updateChannel({
        id: 1,
        channelType: 'team',
        tmbId: TMB_ID.toUpperCase(),
        channelData: { priority: 9 }
      });

      expect(mocks.groupFactory).toHaveBeenCalled();
      expect(mocks.groupFactory.mock.calls.every(([groupId]) => groupId === GROUP_ID)).toBe(true);
      await expect(
        resolveChannelObservabilityScope({
          channelType: 'team',
          tmbId: TMB_ID.toUpperCase(),
          channelId: 1
        })
      ).resolves.toEqual({ groupId: GROUP_ID });
    });

    it('rejects incremental addModels or setModelMapping when merged size exceeds 2000 while allowing legacy shrink', async () => {
      const fullModels = Array.from({ length: 2000 }, (_, i) => `m-${i}`);
      const fullMapping = Object.fromEntries(fullModels.map((m) => [m, `up/${m}`]));
      const fullChannel = makeChannel(10, {
        name: 'FullChannel',
        models: fullModels,
        model_mapping: fullMapping
      });
      mocks.group.get.mockResolvedValue(fullChannel);
      mocks.group.update.mockClear();

      const addModelsError = await updateChannel({
        id: 10,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { addModels: ['m-2000'] }
      }).catch((error) => error);
      expect(addModelsError).toBeInstanceOf(UserError);
      expect(addModelsError.message).toBe(ModelErrEnum.invalidModelConfig);

      const setMappingError = await updateChannel({
        id: 10,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { setModelMapping: { 'm-2000': 'up/m-2000' } }
      }).catch((error) => error);
      expect(setMappingError).toBeInstanceOf(UserError);
      expect(setMappingError.message).toBe(ModelErrEnum.invalidModelConfig);
      expect(mocks.group.update).not.toHaveBeenCalled();

      // 存量超过 2000 的渠道允许继续缩减
      const legacyOversized = makeChannel(11, {
        name: 'LegacyOversized',
        models: [...fullModels, 'm-legacy-1', 'm-legacy-2']
      });
      mocks.group.get.mockResolvedValue(legacyOversized);
      mocks.group.update.mockResolvedValue(undefined);

      await updateChannel({
        id: 11,
        channelType: 'team',
        tmbId: TMB_ID,
        channelData: { removeModels: ['m-legacy-2'] }
      });
      expect(mocks.group.update).toHaveBeenCalledWith(
        11,
        expect.objectContaining({
          models: [...fullModels, 'm-legacy-1']
        })
      );
    });
  });

  describe('channel write lock ownership', () => {
    it('does not mis-normalize nested channel id=12 lease-lost error under outer channel id=1 lock, while still normalizing own lease loss (P3-1)', async () => {
      const otherChannelLeaseLost = new RedisLeaseLostError({
        key: 'lock:concurrency:model-channel-write:system:12',
        label: 'model-channel-write'
      });

      await expect(
        withChannelWriteLock({
          channelId: 1,
          channelType: 'system',
          tmbId: TMB_ID,
          fn: async () => {
            throw otherChannelLeaseLost;
          }
        })
      ).rejects.toBe(otherChannelLeaseLost);

      const ownLeaseLost = new RedisLeaseLostError({
        key: 'lock:concurrency:model-channel-write:system:1',
        label: 'model-channel-write'
      });
      const ownError = await withChannelWriteLock({
        channelId: 1,
        channelType: 'system',
        tmbId: TMB_ID,
        fn: async () => {
          throw ownLeaseLost;
        }
      }).catch((error) => error);
      expect(ownError).toBeInstanceOf(UserError);
      expect(ownError.message).toBe(ModelErrEnum.channelWriteBusy);
    });
  });
});
