import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppLogKeysEnum, DefaultAppLogKeys } from '@fastgpt/global/core/app/logs/constants';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  UpsertAppLogKeysWriteSchema,
  type AppLogKeysRecordDTO,
  type AppLogKeysRepository
} from '@fastgpt/dal/db/repos/appLogKeys/repo.type';
import { AppLogKeysService } from '@fastgpt/service/core/app/logs/logKeysService';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findByTeamAndApp = vi.fn<AppLogKeysRepository['findByTeamAndApp']>(async () => null);
  const upsert = vi.fn<AppLogKeysRepository['upsert']>(async ({ data }) => {
    UpsertAppLogKeysWriteSchema.parse(data);
  });
  const deleteByAppId = vi.fn<AppLogKeysRepository['deleteByAppId']>(async () => 0);

  const repo: AppLogKeysRepository = {
    findByTeamAndApp,
    upsert,
    deleteByAppId
  };

  return {
    repo,
    findByTeamAndApp,
    upsert,
    deleteByAppId
  };
};

describe('AppLogKeysService (DI unit tests)', () => {
  it('returns DefaultAppLogKeys when record does not exist without writing back to repo', async () => {
    const mocks = createMockRepo();
    const service = new AppLogKeysService({ repo: mocks.repo });
    const teamId = createEntityId();
    const appId = createEntityId();

    const keys = await service.getLogKeys({ teamId, appId });

    expect(keys).toEqual(DefaultAppLogKeys);
    expect(mocks.findByTeamAndApp).toHaveBeenCalledExactlyOnceWith({
      teamId,
      appId,
      tx: undefined,
      useReadReplica: undefined
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('normalizes legacy partial and unknown keys on read without mutating DB', async () => {
    const mocks = createMockRepo();
    const service = new AppLogKeysService({ repo: mocks.repo });
    const teamId = createEntityId();
    const appId = createEntityId();
    const fakeTx = createTestDbSession();

    const legacyRecord: AppLogKeysRecordDTO = {
      teamId,
      appId,
      logKeys: [
        { key: 'legacyRemovedKey', enable: true },
        { key: AppLogKeysEnum.USER, enable: false },
        { key: AppLogKeysEnum.TITLE, enable: true },
        { key: AppLogKeysEnum.USER, enable: true }
      ]
    };
    mocks.findByTeamAndApp.mockResolvedValueOnce(legacyRecord);

    const result = await service.getLogKeys({
      teamId,
      appId,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(result.slice(0, 3)).toEqual([
      { key: AppLogKeysEnum.USER, enable: false },
      { key: AppLogKeysEnum.AUTH_USER, enable: false },
      { key: AppLogKeysEnum.TITLE, enable: true }
    ]);
    expect(result).toHaveLength(DefaultAppLogKeys.length);
    expect(mocks.findByTeamAndApp).toHaveBeenCalledExactlyOnceWith({
      teamId,
      appId,
      tx: fakeTx,
      useReadReplica: true
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it('normalizes logKeys before persisting via upsert in updateLogKeys', async () => {
    const mocks = createMockRepo();
    const service = new AppLogKeysService({ repo: mocks.repo });
    const teamId = createEntityId();
    const appId = createEntityId();
    const fakeTx = createTestDbSession();

    const saved = await service.updateLogKeys({
      teamId,
      appId,
      logKeys: [
        { key: AppLogKeysEnum.AUTH_USER, enable: true },
        { key: AppLogKeysEnum.USER, enable: false }
      ],
      tx: fakeTx
    });

    expect(saved.slice(0, 2)).toEqual([
      { key: AppLogKeysEnum.AUTH_USER, enable: true },
      { key: AppLogKeysEnum.USER, enable: false }
    ]);
    expect(saved).toHaveLength(DefaultAppLogKeys.length);
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      data: {
        teamId,
        appId,
        logKeys: saved
      },
      tx: fakeTx
    });
  });

  it('forwards deleteByAppId with optional tx and returns deleted count', async () => {
    const mocks = createMockRepo();
    const service = new AppLogKeysService({ repo: mocks.repo });
    const appId = createEntityId();
    const fakeTx = createTestDbSession();
    mocks.deleteByAppId.mockResolvedValueOnce(2);

    await expect(service.deleteByAppId({ appId, tx: fakeTx })).resolves.toBe(2);
    expect(mocks.deleteByAppId).toHaveBeenCalledExactlyOnceWith({
      appId,
      tx: fakeTx
    });
  });
});
