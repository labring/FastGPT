import { describe, expect, it } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { insertActiveTestRawRow } from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { Types } from '@fastgpt/service/common/mongo';
import initHandler from '@/pages/api/core/chat/init';
import recentlyUsedHandler from '@/pages/api/core/chat/recentlyUsed';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppRecordService } from '@fastgpt/service/core/app/record/service';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('recentlyUsed chat apps API', () => {
  it('returns empty list when user has no usage records', async () => {
    const user = await getUser('recent-empty-user');
    const res = await Call(recentlyUsedHandler, { auth: user });
    expect(res.code).toBe(200);
    expect(res.data).toEqual([]);
  });

  it('orders by lastUsedTime desc, caps at 20, skips deleted apps, and cleans unauthorized app on init', async () => {
    const owner = await getUser('recent-owner');
    const otherUser = await getUser('recent-other');

    const appRepo = injectRepo(AppRepoToken);
    const apps = await Promise.all(
      Array.from({ length: 22 }, (_, index) =>
        appRepo.create({
          data: {
            name: `Recent App ${index}`,
            avatar: index % 2 === 0 ? `/avatar-${index}.png` : undefined,
            teamId: owner.teamId,
            tmbId: owner.tmbId,
            type: AppTypeEnum.simple
          }
        })
      )
    );

    const baseMs = Date.UTC(2026, 11, 1, 0, 0, 0);
    for (let index = 0; index < apps.length; index += 1) {
      const timedService = new AppRecordService({
        now: () => new Date(baseMs + index * 1000)
      });
      await timedService.recordUsage({
        appId: String(apps[index]!._id),
        tmbId: owner.tmbId,
        teamId: owner.teamId
      });
    }

    // 另一用户的记录不得混入当前用户列表
    await new AppRecordService({ now: () => new Date(baseMs + 99_000) }).recordUsage({
      appId: String(apps[0]!._id),
      tmbId: otherUser.tmbId,
      teamId: otherUser.teamId
    });

    // 1. 返回最近 20 条，严格按最后使用时间倒序（index 21 -> 2）
    const top20Res = await Call(recentlyUsedHandler, { auth: owner });
    expect(top20Res.code).toBe(200);
    expect(top20Res.data).toHaveLength(20);
    expect(top20Res.data.map((item: { appId: string }) => item.appId)).toEqual(
      apps
        .slice(2)
        .reverse()
        .map((app) => String(app._id))
    );
    expect(top20Res.data[0]).toMatchObject({
      appId: String(apps[21]!._id),
      name: 'Recent App 21'
    });

    // 2. 删除其中一条 App 元数据后，列表自动跳过已缺失应用
    await appRepo.deleteById({ id: apps[21]!._id });
    const afterAppDeleted = await Call(recentlyUsedHandler, { auth: owner });
    expect(afterAppDeleted.code).toBe(200);
    expect(afterAppDeleted.data).toHaveLength(19);
    expect(afterAppDeleted.data[0]?.appId).toBe(String(apps[20]!._id));

    // 3. 当用户失去某 App 权限并调用 chat/init 时，自动清理对应 AppRecord
    const lostPerApp = await appRepo.create({
      data: {
        name: 'Other Team App',
        teamId: otherUser.teamId,
        tmbId: otherUser.tmbId,
        type: AppTypeEnum.simple
      }
    });
    await new AppRecordService({ now: () => new Date(baseMs + 200_000) }).recordUsage({
      appId: String(lostPerApp._id),
      tmbId: owner.tmbId,
      teamId: owner.teamId
    });
    expect((await Call(recentlyUsedHandler, { auth: owner })).data[0]?.appId).toBe(
      String(lostPerApp._id)
    );

    const initFailedRes = await Call(initHandler, {
      auth: owner,
      query: { appId: String(lostPerApp._id), chatId: 'lost-per-chat' }
    });
    expect(initFailedRes.error).toBe(AppErrEnum.unAuthApp);

    const afterInitCleanup = await Call(recentlyUsedHandler, { auth: owner });
    expect(
      afterInitCleanup.data.some((item: { appId: string }) => item.appId === String(lostPerApp._id))
    ).toBe(false);
  });

  it('keeps legacy app_records with null lastUsedTime in recentlyUsed response', async () => {
    const legacyUser = await getUser('recent-legacy-null-user');
    const appRepo = injectRepo(AppRepoToken);
    const datedApp = await appRepo.create({
      data: {
        name: 'Dated Recent App',
        teamId: legacyUser.teamId,
        tmbId: legacyUser.tmbId,
        type: AppTypeEnum.simple
      }
    });
    const nullTimeApp = await appRepo.create({
      data: {
        name: 'Legacy Null Time App',
        teamId: legacyUser.teamId,
        tmbId: legacyUser.tmbId,
        type: AppTypeEnum.simple
      }
    });

    await new AppRecordService({ now: () => new Date('2026-12-01T10:00:00.000Z') }).recordUsage({
      appId: datedApp._id,
      tmbId: legacyUser.tmbId,
      teamId: legacyUser.teamId
    });
    const legacyRecordId = createEntityId();
    await insertActiveTestRawRow({
      mongo: {
        collection: 'app_records',
        doc: {
          _id: new Types.ObjectId(legacyRecordId),
          tmbId: new Types.ObjectId(legacyUser.tmbId),
          teamId: new Types.ObjectId(legacyUser.teamId),
          appId: new Types.ObjectId(nullTimeApp._id),
          lastUsedTime: null
        }
      },
      oceanbase: {
        table: 'app_records',
        row: {
          _id: legacyRecordId,
          tmb_id: legacyUser.tmbId,
          team_id: legacyUser.teamId,
          app_id: nullTimeApp._id,
          last_used_time: null
        }
      }
    });

    const res = await Call(recentlyUsedHandler, { auth: legacyUser });
    expect(res.code).toBe(200);
    expect(res.data.map((item: { appId: string }) => item.appId)).toEqual([
      String(datedApp._id),
      String(nullTimeApp._id)
    ]);
  });
});
