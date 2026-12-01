import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  UpsertAppRecordWriteSchema,
  type AppRecordDomainDTO,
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
  const findById = vi.fn<AppRecordRepository['findById']>(async () => null);
  const findByMemberAndApp = vi.fn<AppRecordRepository['findByMemberAndApp']>(async () => null);
  const upsertUsage = vi.fn<AppRecordRepository['upsertUsage']>(
    async ({ data }): Promise<AppRecordDomainDTO> => {
      const parsed = UpsertAppRecordWriteSchema.parse(data);
      return {
        _id: createEntityId(),
        tmbId: parsed.tmbId,
        teamId: parsed.teamId,
        appId: parsed.appId,
        lastUsedTime: parsed.lastUsedTime ?? new Date()
      };
    }
  );
  const findRecentByMember = vi.fn<AppRecordRepository['findRecentByMember']>(async () => []);
  const deleteByMemberAndApp = vi.fn<AppRecordRepository['deleteByMemberAndApp']>(async () => 0);
  const deleteByTeamAndAppIds = vi.fn<AppRecordRepository['deleteByTeamAndAppIds']>(async () => 0);

  const repo: AppRecordRepository = {
    findById,
    findByMemberAndApp,
    upsertUsage,
    findRecentByMember,
    deleteByMemberAndApp,
    deleteByTeamAndAppIds
  };

  return {
    repo,
    findById,
    findByMemberAndApp,
    upsertUsage,
    findRecentByMember,
    deleteByMemberAndApp,
    deleteByTeamAndAppIds
  };
};

const createMockLogger = (): AppRecordLogger & { error: ReturnType<typeof vi.fn> } => ({
  error: vi.fn()
});

describe('AppRecordService (DI unit tests)', () => {
  it('records usage via upsertUsage with injected clock and forwards tx', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fixedNow = new Date('2026-12-01T10:00:00.000Z');
    const fakeTx = createTestDbSession();
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const appId = createEntityId();

    const service = new AppRecordService({
      appRecordRepo: mocks.repo,
      now: () => fixedNow,
      logger
    });

    await expect(
      service.recordUsage({ appId, tmbId, teamId, tx: fakeTx })
    ).resolves.toBeUndefined();

    expect(mocks.upsertUsage).toHaveBeenCalledExactlyOnceWith({
      data: {
        appId,
        tmbId,
        teamId,
        lastUsedTime: fixedNow
      },
      tx: fakeTx
    });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('degrades silently and logs structured error on persistence failure or invalid ID input', async () => {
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
    const sampleRows: RecentAppRecordDTO[] = [
      {
        _id: createEntityId(),
        appId: createEntityId(),
        lastUsedTime: new Date('2026-12-01T09:00:00.000Z')
      }
    ];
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
  });
});
