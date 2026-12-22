import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  UpsertAppRecordWriteSchema,
  type AppRecordRepository,
  type RecentAppRecordDTO
} from '@fastgpt/dal/db/repos/appRecord/repo.type';
import { AppRecordService, type AppRecordLogger } from '@fastgpt/service/core/app/record/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const upsertUsage = vi.fn<AppRecordRepository['upsertUsage']>(async ({ data }) => {
    UpsertAppRecordWriteSchema.parse(data);
  });
  const findRecentByMember = vi.fn<AppRecordRepository['findRecentByMember']>(async () => []);
  const countByTeamAndAppIds = vi.fn<AppRecordRepository['countByTeamAndAppIds']>(async () => 0);
  const deleteByMemberAndApp = vi.fn<AppRecordRepository['deleteByMemberAndApp']>(async () => 0);
  const deleteByTeamAndAppIds = vi.fn<AppRecordRepository['deleteByTeamAndAppIds']>(async () => 0);

  const repo: AppRecordRepository = {
    upsertUsage,
    findRecentByMember,
    countByTeamAndAppIds,
    deleteByMemberAndApp,
    deleteByTeamAndAppIds
  };

  return {
    repo,
    upsertUsage,
    findRecentByMember,
    countByTeamAndAppIds,
    deleteByMemberAndApp,
    deleteByTeamAndAppIds
  };
};

const createMockLogger = () => {
  const error = vi.fn<AppRecordLogger['error']>();
  return { error };
};

describe('AppRecordService (DI unit tests)', () => {
  it('records usage via upsertUsage with injected clock without tx', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fixedNow = new Date('2026-12-01T10:00:00.000Z');
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const appId = createEntityId();

    const service = new AppRecordService({
      appRecordRepo: mocks.repo,
      now: () => fixedNow,
      logger
    });

    await expect(service.recordUsage({ appId, tmbId, teamId })).resolves.toBeUndefined();

    expect(mocks.upsertUsage).toHaveBeenCalledExactlyOnceWith({
      data: {
        appId,
        tmbId,
        teamId,
        lastUsedTime: fixedNow
      }
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('degrades silently on ordinary errors but rethrows DbTransactionOutcomeUnknownError after logging', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fixedNow = new Date('2026-12-01T10:00:00.000Z');
    const service = new AppRecordService({
      appRecordRepo: mocks.repo,
      now: () => fixedNow,
      logger
    });

    const appId = createEntityId();
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const dbError = new Error('MongoDB connection timeout');
    mocks.upsertUsage.mockRejectedValueOnce(dbError);

    await expect(service.recordUsage({ appId, tmbId, teamId })).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed to record app usage', {
      appId,
      tmbId,
      teamId,
      error: dbError
    });

    // DbTransactionOutcomeUnknownError 严禁吞掉：记录日志后必须向上抛出
    logger.error.mockClear();
    const outcomeUnknownError = new DbTransactionOutcomeUnknownError();
    mocks.upsertUsage.mockRejectedValueOnce(outcomeUnknownError);
    await expect(service.recordUsage({ appId, tmbId, teamId })).rejects.toBe(outcomeUnknownError);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed to record app usage', {
      appId,
      tmbId,
      teamId,
      error: outcomeUnknownError
    });

    // 非法实体 ID 触发同步/异步校验错误时同样静默捕获并记录日志，不阻断对话主链路
    logger.error.mockClear();
    await expect(
      service.recordUsage({
        appId: 'not-a-valid-id',
        tmbId,
        teamId
      })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[0]).toBe('Failed to record app usage');
    expect(logger.error.mock.calls[0]?.[1]).toMatchObject({
      appId: 'not-a-valid-id',
      tmbId,
      teamId
    });
  });

  it('forwards findRecentByMember parameters including limit, tx, and useReadReplica', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fakeTx = createTestDbSession();
    const tmbId = createEntityId();
    const sampleRows: RecentAppRecordDTO[] = [{ appId: createEntityId() }];
    mocks.findRecentByMember.mockResolvedValueOnce(sampleRows);

    const service = new AppRecordService({
      appRecordRepo: mocks.repo,
      logger
    });

    const result = await service.findRecentByMember({
      tmbId,
      limit: 15,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(result).toEqual(sampleRows);
    expect(mocks.findRecentByMember).toHaveBeenCalledExactlyOnceWith({
      tmbId,
      limit: 15,
      tx: fakeTx,
      useReadReplica: true
    });

    await service.findRecentByMember({ tmbId });
    expect(mocks.findRecentByMember).toHaveBeenLastCalledWith({
      tmbId,
      limit: undefined,
      tx: undefined,
      useReadReplica: undefined
    });
  });

  it('forwards deleteByMemberAndApp and deleteByTeamAndAppIds with optional tx', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fakeTx = createTestDbSession();
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const appId1 = createEntityId();
    const appId2 = createEntityId();

    mocks.deleteByMemberAndApp.mockResolvedValueOnce(1);
    mocks.deleteByTeamAndAppIds.mockResolvedValueOnce(2);

    const service = new AppRecordService({
      appRecordRepo: mocks.repo,
      logger
    });

    await expect(service.deleteByMemberAndApp({ tmbId, appId: appId1, tx: fakeTx })).resolves.toBe(
      1
    );
    expect(mocks.deleteByMemberAndApp).toHaveBeenCalledExactlyOnceWith({
      tmbId,
      appId: appId1,
      tx: fakeTx
    });

    await expect(
      service.deleteByTeamAndAppIds({ teamId, appIds: [appId1, appId2], tx: fakeTx })
    ).resolves.toBe(2);
    expect(mocks.deleteByTeamAndAppIds).toHaveBeenCalledExactlyOnceWith({
      teamId,
      appIds: [appId1, appId2],
      tx: fakeTx
    });

    mocks.countByTeamAndAppIds.mockResolvedValueOnce(3);
    await expect(
      service.countByTeamAndAppIds({ teamId, appIds: [appId1, appId2], tx: fakeTx })
    ).resolves.toBe(3);
    expect(mocks.countByTeamAndAppIds).toHaveBeenCalledExactlyOnceWith({
      teamId,
      appIds: [appId1, appId2],
      tx: fakeTx
    });
  });
});
