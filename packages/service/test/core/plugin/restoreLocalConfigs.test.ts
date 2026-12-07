import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import type { SystemModerationPluginRepository } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { SystemPluginToolRepoToken } from '@fastgpt/dal/db/repos/systemPluginTool/repo';
import type { SystemPluginToolRepository } from '@fastgpt/dal/db/repos/systemPluginTool/repo.type';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { connectionMongo } from '../../../common/mongo';
import { resetDalRepoOverrides } from '../../utils/dalRepoMock';
import {
  findOneSystemModerationPluginDoc,
  insertSystemModerationPluginDocs
} from '@test/utils/systemModerationPluginFixture';

const { moderationOverrides, systemToolOverrides } = vi.hoisted(
  (): {
    moderationOverrides: Partial<Pick<SystemModerationPluginRepository, 'restoreDeleted'>>;
    systemToolOverrides: Partial<
      Pick<SystemPluginToolRepository, 'restoreOfflineByPluginPrefixes'>
    >;
  } => ({
    moderationOverrides: {},
    systemToolOverrides: {}
  })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('../../utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withModeration = createDalRepoContainerMock({
    actual,
    tokenName: 'SystemModerationPluginRepository',
    overrides: moderationOverrides
  });
  return createDalRepoContainerMock({
    actual: withModeration,
    tokenName: 'SystemPluginToolRepository',
    overrides: systemToolOverrides
  });
});

import { restoreLocalPluginConfigs } from '../../../core/plugin/restoreLocalConfigs';

describe('restoreLocalPluginConfigs', () => {
  afterEach(async () => {
    resetDalRepoOverrides(moderationOverrides);
    resetDalRepoOverrides(systemToolOverrides);
    await connectionMongo.connection.db?.collection('system_plugin_tools').deleteMany({
      pluginId: { $regex: '^systemTool-restore' }
    });
    await connectionMongo.connection.db?.collection('system_moderation_plugins').deleteMany({
      pluginId: { $regex: '^restore' }
    });
  });

  it('restores only confirmed parent and child configs while retaining secrets', async () => {
    const systemToolRepo = injectRepo(SystemPluginToolRepoToken);
    await systemToolRepo.create({
      data: {
        pluginId: 'systemTool-restore.example',
        status: PluginStatusEnum.Offline,
        secretsVal: { key: 'encrypted-fixture' }
      }
    });
    await systemToolRepo.create({
      data: {
        pluginId: 'systemTool-restore.example/child',
        status: PluginStatusEnum.Offline
      }
    });
    await systemToolRepo.create({
      data: {
        pluginId: 'systemTool-restoreXexample',
        status: PluginStatusEnum.Offline
      }
    });
    await insertSystemModerationPluginDocs({
      pluginId: 'restore.example',
      source: 'system',
      deleted: true,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });

    await restoreLocalPluginConfigs({ pluginIds: ['restore.example'] });

    const parentTool = await systemToolRepo.findByPluginId({
      pluginId: 'systemTool-restore.example'
    });
    expect(parentTool?.status).toBe(PluginStatusEnum.Normal);
    expect(parentTool?.secretsVal).toEqual({ key: 'encrypted-fixture' });
    expect(
      (await systemToolRepo.findByPluginId({ pluginId: 'systemTool-restore.example/child' }))
        ?.status
    ).toBe(PluginStatusEnum.Normal);
    expect(
      (await systemToolRepo.findByPluginId({ pluginId: 'systemTool-restoreXexample' }))?.status
    ).toBe(PluginStatusEnum.Offline);
    expect(await findOneSystemModerationPluginDoc({ pluginId: 'restore.example' })).toMatchObject({
      deleted: false,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });
  });

  it('forwards optional tx sequentially across moderation and system tool updates', async () => {
    let capturedModerationTx: DbSession | undefined;
    let capturedToolTx: DbSession | undefined;

    const moderationSpy = vi.fn<SystemModerationPluginRepository['restoreDeleted']>(
      async (params) => {
        capturedModerationTx = params.tx;
        return 1;
      }
    );
    const toolSpy = vi.fn<SystemPluginToolRepository['restoreOfflineByPluginPrefixes']>(
      async (params) => {
        capturedToolTx = params.tx;
        return 1;
      }
    );
    moderationOverrides.restoreDeleted = moderationSpy;
    systemToolOverrides.restoreOfflineByPluginPrefixes = toolSpy;

    let outerTx: DbSession | undefined;
    await runInTransaction(
      async (tx) => {
        outerTx = tx;
        await restoreLocalPluginConfigs({
          pluginIds: ['restore.example'],
          tx
        });
      },
      { repos: [SystemModerationPluginRepoToken, SystemPluginToolRepoToken] }
    );

    expect(moderationSpy).toHaveBeenCalledTimes(1);
    expect(toolSpy).toHaveBeenCalledTimes(1);
    expect(moderationSpy.mock.invocationCallOrder[0]).toBeLessThan(
      toolSpy.mock.invocationCallOrder[0]
    );
    expect(capturedModerationTx).toBe(outerTx);
    expect(capturedToolTx).toBe(outerTx);
    expect(toolSpy).toHaveBeenCalledWith({
      pluginPrefixes: ['systemTool-restore.example'],
      tx: outerTx
    });
  });

  it('rolls back moderation restoration when system tool restoration fails in shared transaction', async () => {
    await insertSystemModerationPluginDocs({
      pluginId: 'restore.rollback',
      source: 'system',
      deleted: true,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });

    systemToolOverrides.restoreOfflineByPluginPrefixes = vi.fn<
      SystemPluginToolRepository['restoreOfflineByPluginPrefixes']
    >(async () => {
      throw new Error('simulated system tool restore failure');
    });

    await expect(restoreLocalPluginConfigs({ pluginIds: ['restore.rollback'] })).rejects.toThrow(
      'simulated system tool restore failure'
    );

    expect(await findOneSystemModerationPluginDoc({ pluginId: 'restore.rollback' })).toMatchObject({
      deleted: true,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });
  });
});
