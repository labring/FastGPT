import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppLogKeysEnum, DefaultAppLogKeys } from '@fastgpt/global/core/app/logs/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { deleteAppDataProcessor } from '@fastgpt/service/core/app/controller';
import { appLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';

// `test/mocks/common/mongo.ts` 默认将 mongoSessionRun 降级为无事务执行；此处解除 mock 以实测真实副本集事务回滚。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

const cleanupMocks = vi.hoisted(() => ({
  deleteAppSandboxes: vi.fn().mockResolvedValue(undefined),
  scheduleChatFilesDeletionByPrefix: vi.fn().mockResolvedValue([]),
  removeImageByPath: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/resource/sourceCleanup', () => ({
  deleteAppSandboxes: cleanupMocks.deleteAppSandboxes
}));
vi.mock('@fastgpt/service/common/s3/sources/chat', () => ({
  getS3ChatSource: () => ({
    scheduleChatFilesDeletionByPrefix: cleanupMocks.scheduleChatFilesDeletionByPrefix
  })
}));
vi.mock('@fastgpt/service/common/file/image/controller', () => ({
  removeImageByPath: cleanupMocks.removeImageByPath
}));

describe('appLogKeysService (MongoDB integration & mongoSessionRun bridge)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads defaults without writing, persists normalized logKeys, and deletes all team configs by appId', async () => {
    const repo = injectRepo(AppLogKeysRepoToken);
    const teamId1 = createEntityId();
    const teamId2 = createEntityId();
    const appId1 = createEntityId();
    const appId2 = createEntityId();

    // 1. 缺省时 getLogKeys 返回默认列配置且不写回数据库
    expect(await appLogKeysService.getLogKeys({ teamId: teamId1, appId: appId1 })).toEqual(
      DefaultAppLogKeys
    );
    expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId1 })).toBeNull();

    // 2. 更新配置后持久化并在下次读取保留显式选择
    await appLogKeysService.updateLogKeys({
      teamId: teamId1,
      appId: appId1,
      logKeys: [
        { key: AppLogKeysEnum.AUTH_USER, enable: true },
        { key: AppLogKeysEnum.USER, enable: false }
      ]
    });
    await appLogKeysService.updateLogKeys({
      teamId: teamId2,
      appId: appId1,
      logKeys: [{ key: AppLogKeysEnum.TITLE, enable: false }]
    });
    await appLogKeysService.updateLogKeys({
      teamId: teamId1,
      appId: appId2,
      logKeys: [{ key: AppLogKeysEnum.REGION, enable: false }]
    });

    const loaded = await appLogKeysService.getLogKeys({ teamId: teamId1, appId: appId1 });
    expect(loaded.slice(0, 2)).toEqual([
      { key: AppLogKeysEnum.AUTH_USER, enable: true },
      { key: AppLogKeysEnum.USER, enable: false }
    ]);

    // 3. 按 appId 删除该应用的全部配置（含跨团队管理写入），不误删其他应用配置
    expect(await appLogKeysService.deleteByAppId({ appId: appId1 })).toBe(2);
    expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId1 })).toBeNull();
    expect(await repo.findByTeamAndApp({ teamId: teamId2, appId: appId1 })).toBeNull();
    expect(await repo.findByTeamAndApp({ teamId: teamId1, appId: appId2 })).not.toBeNull();
  });

  it('participates in mongoSessionRun commit and rollback via bridgeClientSessionToDbSession', async () => {
    const repo = injectRepo(AppLogKeysRepoToken);
    const teamId = createEntityId();
    const appId = createEntityId();

    await appLogKeysService.updateLogKeys({
      teamId,
      appId,
      logKeys: [{ key: AppLogKeysEnum.USER, enable: true }]
    });

    await expect(
      mongoSessionRun(async (session) => {
        const tx = bridgeClientSessionToDbSession(session, 'main');
        const deleted = await appLogKeysService.deleteByAppId({ appId, tx });
        expect(deleted).toBe(1);
        expect(await repo.findByTeamAndApp({ teamId, appId, tx })).toBeNull();
        throw new Error('rollback bridged appLogKeys delete');
      })
    ).rejects.toThrow('rollback bridged appLogKeys delete');

    expect(await repo.findByTeamAndApp({ teamId, appId })).not.toBeNull();

    await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      await appLogKeysService.updateLogKeys({
        teamId,
        appId,
        logKeys: [{ key: AppLogKeysEnum.TITLE, enable: false }],
        tx
      });
    });

    const refreshed = await appLogKeysService.getLogKeys({ teamId, appId });
    expect(refreshed[0]).toEqual({ key: AppLogKeysEnum.TITLE, enable: false });
  });

  it('cleans all team app_log_keys for target app inside deleteAppDataProcessor without affecting sibling apps', async () => {
    const repo = injectRepo(AppLogKeysRepoToken);
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const tmbId = createEntityId();

    const appRepo = injectRepo(AppRepoToken);
    const targetApp = await appRepo.create({
      data: {
        name: 'App Log Keys Cleanup Target',
        teamId,
        tmbId,
        type: AppTypeEnum.simple
      }
    });
    const siblingApp = await appRepo.create({
      data: {
        name: 'App Log Keys Sibling',
        teamId,
        tmbId,
        type: AppTypeEnum.simple
      }
    });
    const targetAppId = String(targetApp._id);
    const siblingAppId = String(siblingApp._id);

    await appLogKeysService.updateLogKeys({
      teamId,
      appId: targetAppId,
      logKeys: [{ key: AppLogKeysEnum.USER, enable: false }]
    });
    await appLogKeysService.updateLogKeys({
      teamId,
      appId: siblingAppId,
      logKeys: [{ key: AppLogKeysEnum.TITLE, enable: true }]
    });
    await appLogKeysService.updateLogKeys({
      teamId: otherTeamId,
      appId: targetAppId,
      logKeys: [{ key: AppLogKeysEnum.SOURCE, enable: true }]
    });

    await deleteAppDataProcessor({ app: targetApp, teamId });

    expect(await repo.findByTeamAndApp({ teamId, appId: targetAppId })).toBeNull();
    expect(await repo.findByTeamAndApp({ teamId: otherTeamId, appId: targetAppId })).toBeNull();
    expect(await repo.findByTeamAndApp({ teamId, appId: siblingAppId })).not.toBeNull();
  });
});
