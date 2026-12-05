import { describe, expect, it, vi } from 'vitest';
import type { SystemModerationPluginRepository } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo.type';
import { connectionMongo } from '../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../common/mongo/sessionRun';
import {
  createSystemModerationPluginContainerMock,
  findOneSystemModerationPluginDoc,
  insertSystemModerationPluginDocs,
  withSystemModerationPluginRepoOverride
} from '@test/utils/systemModerationPluginFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemModerationPluginContainerMock(actual);
});

import { restoreLocalPluginConfigs } from '../../../core/plugin/restoreLocalConfigs';
import { MongoSystemTool } from '../../../core/plugin/tool/systemToolSchema';

describe('restoreLocalPluginConfigs', () => {
  it('restores only confirmed parent and child configs while retaining secrets', async () => {
    await MongoSystemTool.create([
      {
        pluginId: 'systemTool-restore.example',
        status: 'Offline',
        secretsVal: { key: 'encrypted-fixture' }
      },
      { pluginId: 'systemTool-restore.example/child', status: 'Offline' },
      { pluginId: 'systemTool-restoreXexample', status: 'Offline' }
    ]);
    await insertSystemModerationPluginDocs({
      pluginId: 'restore.example',
      source: 'system',
      deleted: true,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });
    await restoreLocalPluginConfigs({ pluginIds: ['restore.example'] });
    expect(
      (await MongoSystemTool.findOne({ pluginId: 'systemTool-restore.example' }))?.status
    ).toBe('Normal');
    expect(
      (await MongoSystemTool.findOne({ pluginId: 'systemTool-restore.example/child' }))?.status
    ).toBe('Normal');
    expect(
      (await MongoSystemTool.findOne({ pluginId: 'systemTool-restoreXexample' }))?.status
    ).toBe('Offline');
    expect(await findOneSystemModerationPluginDoc({ pluginId: 'restore.example' })).toMatchObject({
      deleted: false,
      enabled: false,
      secretsVal: { key: 'encrypted-fixture' }
    });
  });

  it('forwards optional session sequentially across moderation and system tool updates', async () => {
    const session = await connectionMongo.startSession();
    const toolUpdateSpy = vi.spyOn(MongoSystemTool, 'updateMany').mockResolvedValue({
      acknowledged: true,
      matchedCount: 1,
      modifiedCount: 1,
      upsertedCount: 0,
      upsertedId: null
    });

    try {
      let capturedTxSession: unknown;
      const moderationSpy = vi.fn<SystemModerationPluginRepository['restoreDeleted']>(
        async (params) => {
          capturedTxSession = bridgeDbSessionToClientSession(params.tx, 'main');
          return 1;
        }
      );
      await withSystemModerationPluginRepoOverride({
        method: 'restoreDeleted',
        override: moderationSpy,
        run: () =>
          restoreLocalPluginConfigs({
            pluginIds: ['restore.example'],
            session
          })
      });

      expect(moderationSpy).toHaveBeenCalledTimes(1);
      expect(toolUpdateSpy).toHaveBeenCalledTimes(1);
      expect(moderationSpy.mock.invocationCallOrder[0]).toBeLessThan(
        toolUpdateSpy.mock.invocationCallOrder[0]
      );
      expect(capturedTxSession).toBe(session);
      expect(toolUpdateSpy).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), {
        session
      });
    } finally {
      toolUpdateSpy.mockRestore();
      await session.endSession();
    }
  });
});
