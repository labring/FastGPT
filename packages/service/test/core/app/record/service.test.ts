import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';
import { deleteAppsImmediate } from '@fastgpt/service/core/app/controller';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { appRecordService, AppRecordService } from '@fastgpt/service/core/app/record/service';

// `test/mocks/common/mongo.ts` 默认将 mongoSessionRun 降级为无事务执行；此处解除 mock 以实测真实副本集事务回滚。
vi.unmock(import('@fastgpt/service/common/mongo/sessionRun'));

describe('appRecordService (MongoDB integration & mongoSessionRun bridge)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('participates in mongoSessionRun commit and rollback via bridgeClientSessionToDbSession', async () => {
    const tmbId = createEntityId();
    const teamId = createEntityId();
    const committedAppId = createEntityId();
    const abortedAppId = createEntityId();

    await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      await appRecordService.recordUsage({
        appId: committedAppId,
        tmbId,
        teamId,
        tx
      });
    });

    const afterCommit = await appRecordService.findRecentByMember({ tmbId });
    expect(afterCommit.map((item) => item.appId)).toEqual([committedAppId]);

    await expect(
      mongoSessionRun(async (session) => {
        const tx = bridgeClientSessionToDbSession(session, 'main');
        await appRecordService.recordUsage({
          appId: abortedAppId,
          tmbId,
          teamId,
          tx
        });
        expect(
          (await appRecordService.findRecentByMember({ tmbId, tx })).map((item) => item.appId)
        ).toContain(abortedAppId);
        throw new Error('rollback bridged appRecord transaction');
      })
    ).rejects.toThrow('rollback bridged appRecord transaction');

    const afterRollback = await appRecordService.findRecentByMember({ tmbId });
    expect(afterRollback.map((item) => item.appId)).toEqual([committedAppId]);

    await expect(
      mongoSessionRun(async (session) => {
        const tx = bridgeClientSessionToDbSession(session, 'main');
        const deleted = await appRecordService.deleteByMemberAndApp({
          tmbId,
          appId: committedAppId,
          tx
        });
        expect(deleted).toBe(1);
        throw new Error('rollback bridged delete');
      })
    ).rejects.toThrow('rollback bridged delete');

    expect(
      (await appRecordService.findRecentByMember({ tmbId })).map((item) => item.appId)
    ).toEqual([committedAppId]);
  });

  it('silently logs invalid ID input in recordUsage without throwing', async () => {
    const errorLogger = vi.fn();
    const serviceWithSpyLogger = new AppRecordService({
      logger: { error: errorLogger }
    });

    await expect(
      serviceWithSpyLogger.recordUsage({
        appId: 'invalid-app-id',
        tmbId: createEntityId(),
        teamId: createEntityId()
      })
    ).resolves.toBeUndefined();

    expect(errorLogger).toHaveBeenCalledTimes(1);
    expect(errorLogger.mock.calls[0]?.[0]).toBe('Failed to record app usage');
  });

  it('deletes app_records atomically inside deleteAppsImmediate with mongoSessionRun rollback protection', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const otherTmbId = createEntityId();

    const app = await MongoApp.create({
      name: 'App For Record Cleanup',
      teamId,
      tmbId,
      type: AppTypeEnum.simple
    });
    const appId = String(app._id);

    await appRecordService.recordUsage({ appId, tmbId, teamId });
    await appRecordService.recordUsage({ appId, tmbId: otherTmbId, teamId });

    await expect(
      mongoSessionRun(async (session) => {
        await deleteAppsImmediate({ teamId, appIds: [appId], session });
        expect(
          await appRecordService.findRecentByMember({
            tmbId,
            tx: bridgeClientSessionToDbSession(session, 'main')
          })
        ).toEqual([]);
        throw new Error('abort deleteAppsImmediate');
      })
    ).rejects.toThrow('abort deleteAppsImmediate');

    expect((await appRecordService.findRecentByMember({ tmbId })).map((r) => r.appId)).toEqual([
      appId
    ]);
    expect(
      (await appRecordService.findRecentByMember({ tmbId: otherTmbId })).map((r) => r.appId)
    ).toEqual([appId]);

    await mongoSessionRun(async (session) => {
      await deleteAppsImmediate({ teamId, appIds: [appId], session });
    });

    expect(await appRecordService.findRecentByMember({ tmbId })).toEqual([]);
    expect(await appRecordService.findRecentByMember({ tmbId: otherTmbId })).toEqual([]);
  });
});
