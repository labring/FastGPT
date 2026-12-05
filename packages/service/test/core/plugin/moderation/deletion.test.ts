import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import type {
  SystemModerationPluginDomainDTO,
  SystemModerationPluginRepository
} from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { connectionMongo } from '../../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../../common/mongo/sessionRun';
import {
  findOneSystemModerationPluginDoc,
  getSystemModerationPluginCollection,
  insertSystemModerationPluginDocs,
  withSystemModerationPluginRepoOverride
} from '@test/utils/systemModerationPluginFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  const { createSystemModerationPluginContainerMock } =
    await import('@test/utils/systemModerationPluginFixture');
  return createSystemModerationPluginContainerMock(actual);
});

import * as lifecycle from '../../../../thirdProvider/fastgptPlugin/lifecycle';
import * as fastgptPluginMod from '../../../../thirdProvider/fastgptPlugin/moderation';
import {
  deleteModerationPlugin,
  restoreModerationPlugin,
  getAdminModerationPluginList,
  getModerationPolicy,
  updateModerationPolicy
} from '../../../../core/plugin/moderation/service';

describe('moderation plugin deletion and filtering', () => {
  beforeEach(() => {
    vi.spyOn(lifecycle, 'disableSystemPlugin').mockResolvedValue(undefined);
    vi.spyOn(lifecycle, 'restoreSystemPlugin').mockResolvedValue(undefined);
    vi.spyOn(lifecycle, 'getRetainedModerationDetail').mockImplementation(
      async (pluginId) =>
        ({
          pluginId,
          source: 'system',
          type: 'moderation',
          name: pluginId,
          meta: { provider: 'test' },
          secretSchema: {}
        }) as any
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hides soft-uninstalled plugins but includes them for restoration', async () => {
    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockResolvedValue([
      {
        pluginId: 'plugin-active',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      },
      {
        pluginId: 'plugin-deleted',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      }
    ]);

    vi.spyOn(fastgptPluginMod, 'getModerationPluginDetail').mockImplementation(
      async ({ pluginId }) => ({
        pluginId,
        source: 'system',
        version: '1.0.0',
        name: pluginId,
        type: 'moderation',
        meta: { provider: 'test' },
        secretSchema: {}
      })
    );

    const buildPluginDto = (
      overrides: Partial<SystemModerationPluginDomainDTO> & { _id: string; pluginId: string }
    ): SystemModerationPluginDomainDTO => ({
      source: 'system',
      enabled: false,
      deleted: false,
      ...overrides
    });

    const list = await withSystemModerationPluginRepoOverride({
      method: 'listAll',
      override: async () => [
        buildPluginDto({
          _id: '000000000000000000000011',
          pluginId: 'plugin-active',
          enabled: false,
          deleted: false
        }),
        buildPluginDto({
          _id: '000000000000000000000012',
          pluginId: 'plugin-deleted',
          enabled: false,
          deleted: true,
          secretsVal: { apiKey: 'historical-secret' }
        })
      ],
      run: () => getAdminModerationPluginList()
    });
    expect(list.map((item) => item.pluginId)).toEqual(['plugin-active']);
    const all = await withSystemModerationPluginRepoOverride({
      method: 'listAll',
      override: async () => [
        buildPluginDto({
          _id: '000000000000000000000011',
          pluginId: 'plugin-active',
          enabled: false,
          deleted: false
        }),
        buildPluginDto({
          _id: '000000000000000000000012',
          pluginId: 'plugin-deleted',
          enabled: false,
          deleted: true,
          secretsVal: { apiKey: 'historical-secret' }
        })
      ],
      run: () => getAdminModerationPluginList({ includeDeleted: true })
    });
    expect(all.find((item) => item.pluginId === 'plugin-deleted')?.deleted).toBe(true);
  });

  it('soft-uninstalls an unconfigured installed plugin', async () => {
    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockResolvedValue([
      {
        pluginId: 'new-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      },
      {
        pluginId: 'other-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      }
    ]);
    const deleteConfigSpy = vi
      .fn<SystemModerationPluginRepository['softDelete']>()
      .mockResolvedValue({
        _id: '000000000000000000000013',
        pluginId: 'new-plugin',
        source: 'system',
        enabled: false,
        deleted: true
      });

    await expect(
      withSystemModerationPluginRepoOverride({
        method: 'findByPluginAndSource',
        override: async () => null,
        run: () =>
          withSystemModerationPluginRepoOverride({
            method: 'softDelete',
            override: async (params) => deleteConfigSpy(params),
            run: () => deleteModerationPlugin({ pluginId: 'new-plugin', source: 'system' })
          })
      })
    ).resolves.toEqual({
      auditSnapshot: { wasEnabled: false }
    });
    expect(deleteConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { pluginId: 'new-plugin', source: 'system' }
      })
    );
  });

  it('rejects deletion without disabling active plugin or global policy when inventory query fails', async () => {
    await insertSystemModerationPluginDocs([
      { pluginId: 'plugin-a', source: 'system', enabled: true, deleted: false },
      { pluginId: 'plugin-b', source: 'system', enabled: false, deleted: false }
    ]);
    await updateModerationPolicy({
      enabled: true,
      activePluginId: 'plugin-a',
      hooks: {
        userInput: true,
        modelInput: true,
        finalOutput: true
      },
      strategy: {
        streamInterval: 50,
        suspectedRiskAction: 'blockAndLog' as any,
        serviceExceptionAction: 'pass' as any
      }
    });

    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockRejectedValueOnce(
      new Error('Plugin server unavailable')
    );

    await expect(
      deleteModerationPlugin({ pluginId: 'plugin-b', source: 'system' })
    ).rejects.toThrow('Plugin server unavailable');

    expect(lifecycle.disableSystemPlugin).not.toHaveBeenCalled();
    expect(await getModerationPolicy()).toMatchObject({
      enabled: true,
      activePluginId: 'plugin-a'
    });
    expect(
      await findOneSystemModerationPluginDoc({ pluginId: 'plugin-a', source: 'system' })
    ).toMatchObject({ enabled: true, deleted: false });
    expect(
      await findOneSystemModerationPluginDoc({ pluginId: 'plugin-b', source: 'system' })
    ).toMatchObject({ enabled: false, deleted: false });
  });

  it('restores a moderation plugin without overwriting configuration', async () => {
    vi.spyOn(fastgptPluginMod, 'getModerationPluginDetail').mockResolvedValue({
      type: 'moderation'
    } as any);
    const restore = vi
      .fn<SystemModerationPluginRepository['restoreDeleted']>()
      .mockResolvedValue(1);
    await withSystemModerationPluginRepoOverride({
      method: 'restoreDeleted',
      override: async (params) => restore(params),
      run: () => restoreModerationPlugin({ pluginId: 'plugin-deleted' })
    });
    expect(restore).toHaveBeenCalledWith({
      data: { pluginIds: ['plugin-deleted'], source: 'system' }
    });
  });

  it('does not restore an unavailable package', async () => {
    vi.mocked(lifecycle.getRetainedModerationDetail).mockRejectedValue(new Error('missing'));
    const restore = vi.fn<SystemModerationPluginRepository['restoreDeleted']>();
    await withSystemModerationPluginRepoOverride({
      method: 'restoreDeleted',
      override: async (params) => restore(params),
      run: () => expect(restoreModerationPlugin({ pluginId: 'missing' })).rejects.toThrow('missing')
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it('restores tombstones without changing credentials, version or already active records', async () => {
    await insertSystemModerationPluginDocs([
      {
        pluginId: 'restore-saved',
        source: 'system',
        deleted: true,
        enabled: false,
        version: '1.0.0',
        secretsVal: { key: 'encrypted-fixture' }
      },
      { pluginId: 'restore-active', source: 'system', deleted: false, enabled: true },
      { pluginId: 'restore-saved', source: 'teamId:other', deleted: true }
    ]);
    await injectRepo(SystemModerationPluginRepoToken).restoreDeleted({
      data: { pluginIds: ['restore-saved', 'restore-active'] }
    });
    const restored = await findOneSystemModerationPluginDoc({
      pluginId: 'restore-saved',
      source: 'system'
    });
    expect(restored).toMatchObject({
      deleted: false,
      enabled: false,
      version: '1.0.0',
      secretsVal: { key: 'encrypted-fixture' }
    });
    expect(await findOneSystemModerationPluginDoc({ pluginId: 'restore-active' })).toMatchObject({
      enabled: true
    });
    expect(
      await findOneSystemModerationPluginDoc({
        pluginId: 'restore-saved',
        source: 'teamId:other'
      })
    ).toMatchObject({ deleted: true });
  });

  it('forwards optional session when restoring moderation configs', async () => {
    const updateManySpy = vi
      .spyOn(Object.getPrototypeOf(getSystemModerationPluginCollection()), 'updateMany')
      .mockResolvedValueOnce({ modifiedCount: 1 });
    const session = await connectionMongo.startSession();

    try {
      await injectRepo(SystemModerationPluginRepoToken).restoreDeleted({
        data: { pluginIds: ['restore-saved'], source: 'system' },
        tx: bridgeClientSessionToDbSession(session, 'main')
      });

      expect(updateManySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: { $in: ['restore-saved'] },
          deleted: true
        }),
        expect.any(Object),
        expect.objectContaining({ session })
      );
    } finally {
      updateManySpy.mockRestore();
      await session.endSession();
    }
  });

  it('rejects deletion if the plugin is currently enabled and other moderation plugins remain installed', async () => {
    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockResolvedValue([
      {
        pluginId: 'active-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      },
      {
        pluginId: 'backup-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      }
    ]);
    const deleteConfigSpy = vi.fn<SystemModerationPluginRepository['softDelete']>();

    await withSystemModerationPluginRepoOverride({
      method: 'findByPluginAndSource',
      override: async () => ({
        _id: '000000000000000000000014',
        pluginId: 'active-plugin',
        source: 'system',
        enabled: true,
        deleted: false
      }),
      run: () =>
        withSystemModerationPluginRepoOverride({
          method: 'softDelete',
          override: async (params) => deleteConfigSpy(params),
          run: () =>
            expect(deleteModerationPlugin({ pluginId: 'active-plugin' })).rejects.toBe(
              'Disable the moderation plugin before deleting it'
            )
        })
    });
    expect(deleteConfigSpy).not.toHaveBeenCalled();
  });

  it('allows uninstalling the last remaining moderation plugin even when enabled and turns off global moderation policy', async () => {
    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockResolvedValue([
      {
        pluginId: 'last-active-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0'
      }
    ]);
    await updateModerationPolicy({
      enabled: true,
      activePluginId: 'last-active-plugin',
      hooks: {
        userInput: true,
        modelInput: true,
        finalOutput: true
      },
      strategy: {
        streamInterval: 30,
        suspectedRiskAction: 'blockAndLog' as any,
        serviceExceptionAction: 'block' as any
      }
    });

    await expect(
      deleteModerationPlugin({ pluginId: 'last-active-plugin', source: 'system' })
    ).resolves.toEqual({
      auditSnapshot: { wasEnabled: true }
    });

    const deletedRecord = await findOneSystemModerationPluginDoc({
      pluginId: 'last-active-plugin'
    });
    expect(deletedRecord).toMatchObject({
      deleted: true,
      enabled: false
    });

    const policyAfterDelete = await getModerationPolicy();
    expect(policyAfterDelete).toMatchObject({
      enabled: false,
      activePluginId: undefined,
      hooks: {
        userInput: true,
        modelInput: true,
        finalOutput: true
      },
      strategy: {
        streamInterval: 30,
        suspectedRiskAction: 'blockAndLog',
        serviceExceptionAction: 'block'
      }
    });
  });

  it('preserves package etag from moderation detail and list fallback', async () => {
    vi.spyOn(fastgptPluginMod, 'listModerationPlugins').mockResolvedValue([
      {
        pluginId: 'keyword',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0',
        etag: 'etag-keyword-list'
      },
      {
        pluginId: 'broken-plugin',
        source: 'system',
        type: 'moderation' as any,
        version: '1.0.0',
        etag: 'etag-broken-list'
      }
    ] as any);

    vi.spyOn(fastgptPluginMod, 'getModerationPluginDetail').mockImplementation(
      async ({ pluginId }) => {
        if (pluginId === 'broken-plugin') {
          throw new Error('detail unavailable');
        }
        return {
          pluginId,
          source: 'system',
          version: '1.0.0',
          etag: 'etag-keyword-detail',
          name: pluginId,
          type: 'moderation',
          meta: { provider: 'keyword' },
          secretSchema: {}
        } as any;
      }
    );

    const list = await withSystemModerationPluginRepoOverride({
      method: 'listAll',
      override: async () => [],
      run: () => getAdminModerationPluginList()
    });
    expect(list.find((item) => item.pluginId === 'keyword')?.etag).toBe('etag-keyword-detail');
    expect(list.find((item) => item.pluginId === 'broken-plugin')?.etag).toBe('etag-broken-list');
  });
});
