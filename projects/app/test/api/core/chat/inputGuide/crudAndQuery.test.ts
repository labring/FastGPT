import { beforeEach, describe, expect, it, vi } from 'vitest';
import createHandler from '@/pages/api/core/chat/inputGuide/create';
import deleteHandler from '@/pages/api/core/chat/inputGuide/delete';
import deleteAllHandler from '@/pages/api/core/chat/inputGuide/deleteAll';
import listHandler from '@/pages/api/core/chat/inputGuide/list';
import queryHandler from '@/pages/api/core/chat/inputGuide/query';
import updateHandler from '@/pages/api/core/chat/inputGuide/update';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { MongoApp } from '@fastgpt/service/core/app/schema';
import { getZodParseErrorInputSource } from '@fastgpt/service/common/zod/requestParseError';
import { chatInputGuideService } from '@fastgpt/service/core/chat/inputGuide/service';
import { MongoResourcePermission } from '@fastgpt/service/support/permission/schema';
import { getUser } from '@test/datas/users';
import { Call } from '@test/utils/request';

describe('ChatInputGuide CRUD & query API regression', () => {
  let owner: Awaited<ReturnType<typeof getUser>>;
  let member: Awaited<ReturnType<typeof getUser>>;
  let outsider: Awaited<ReturnType<typeof getUser>>;
  let appId: string;
  let otherAppId: string;

  beforeEach(async () => {
    vi.restoreAllMocks();
    owner = await getUser('ig-owner');
    member = await getUser('ig-member', owner.teamId);
    outsider = await getUser('ig-outsider');
    const app = await MongoApp.create({
      name: 'InputGuide Main App',
      type: AppTypeEnum.simple,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const otherApp = await MongoApp.create({
      name: 'InputGuide Other App',
      type: AppTypeEnum.simple,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    appId = String(app._id);
    otherAppId = String(otherApp._id);
  });

  it('creates deduplicated guides, enforces write auth, and propagates non-duplicate errors', async () => {
    const unauthorizedRes = await Call(createHandler, {
      auth: member,
      body: { appId, textList: ['blocked'] }
    });
    expect(unauthorizedRes).toMatchObject({ code: 500, error: AppErrEnum.unAuthApp });

    await MongoResourcePermission.create({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: WriteRoleVal
    });

    const firstCreate = await Call(createHandler, {
      auth: member,
      body: { appId, textList: ['A+B', 'A+B', 'ABC', 'A+B 使用方式'] }
    });
    expect(firstCreate).toMatchObject({ code: 200, data: { insertLength: 3 } });

    const secondCreate = await Call(createHandler, {
      auth: owner,
      body: { appId, textList: ['A+B', '全新问题'] }
    });
    expect(secondCreate).toMatchObject({ code: 200, data: { insertLength: 1 } });

    const createSpy = vi
      .spyOn(chatInputGuideService, 'createMany')
      .mockRejectedValueOnce(new Error('unexpected backend error'));
    const failedCreate = await Call(createHandler, {
      auth: owner,
      body: { appId, textList: ['should-fail'] }
    });
    expect(failedCreate.code).toBe(500);
    createSpy.mockRestore();
  });

  it('lists paginated guides with literal searchKey and queries up to 6 suggestions excluding exact match', async () => {
    await Call(createHandler, {
      auth: owner,
      body: {
        appId,
        textList: ['A+B', 'ABC', 'A+B 使用方式', 'Q1', 'Q2', 'Q3', 'Q4', 'Q5']
      }
    });
    await Call(createHandler, {
      auth: owner,
      body: { appId: otherAppId, textList: ['A+B 他应用'] }
    });

    await MongoResourcePermission.create({
      teamId: owner.teamId,
      tmbId: member.tmbId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: appId,
      permission: ReadRoleVal
    });

    const listRes = await Call(listHandler, {
      auth: member,
      body: { appId, searchKey: 'a+b', pageNum: 1, pageSize: 10 }
    });
    expect(listRes.code).toBe(200);
    expect(listRes.data.total).toBe(2);
    expect(listRes.data.list.map((item: { text: string }) => item.text)).toEqual([
      'A+B 使用方式',
      'A+B'
    ]);

    const pagedRes = await Call(listHandler, {
      auth: owner,
      body: { appId, offset: 1, pageSize: 2 }
    });
    expect(pagedRes.code).toBe(200);
    expect(pagedRes.data.total).toBe(8);
    expect(pagedRes.data.list).toHaveLength(2);
    expect(pagedRes.data.list.map((item: { text: string }) => item.text)).toEqual(['Q4', 'Q3']);

    // query 接口：精确命中 'A+B' 被排除，仅返回 'A+B 使用方式'；空 searchKey 最多返回 6 条
    const queryFiltered = await Call(queryHandler, {
      auth: owner,
      body: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        searchKey: 'A+B'
      }
    });
    expect(queryFiltered).toMatchObject({ code: 200, data: ['A+B 使用方式'] });

    const queryDefault = await Call(queryHandler, {
      auth: owner,
      body: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        searchKey: ''
      }
    });
    expect(queryDefault.code).toBe(200);
    expect(queryDefault.data).toHaveLength(6);

    const crossTeamQuery = await Call(queryHandler, {
      auth: outsider,
      body: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        searchKey: ''
      }
    });
    expect(crossTeamQuery.code).toBe(500);
  });

  it('updates, batch-deletes, and clears all guides within app scope', async () => {
    await Call(createHandler, {
      auth: owner,
      body: { appId, textList: ['guide-1', 'guide-2', 'guide-3'] }
    });
    await Call(createHandler, {
      auth: owner,
      body: { appId: otherAppId, textList: ['other-1'] }
    });

    const listed = await Call(listHandler, {
      auth: owner,
      body: { appId, pageNum: 1, pageSize: 10 }
    });
    const guide1 = listed.data.list.find((item: { text: string }) => item.text === 'guide-1');
    const guide2 = listed.data.list.find((item: { text: string }) => item.text === 'guide-2');
    const guide3 = listed.data.list.find((item: { text: string }) => item.text === 'guide-3');
    const otherListed = await Call(listHandler, {
      auth: owner,
      body: { appId: otherAppId, pageNum: 1, pageSize: 10 }
    });
    const otherItem = otherListed.data.list[0];

    // 正常更新
    const okUpdate = await Call(updateHandler, {
      auth: owner,
      body: { appId, dataId: guide1._id, text: 'guide-1-updated' }
    });
    expect(okUpdate.code).toBe(200);

    // 非法 dataId 在 API 边界显式拒绝，不得静默返回 200
    const invalidUpdateRes = await Call(updateHandler, {
      auth: owner,
      body: { appId, dataId: 'invalid-guide-id', text: 'should-reject' }
    });
    expect(invalidUpdateRes.code).not.toBe(200);
    expect(getZodParseErrorInputSource(invalidUpdateRes.error)).toEqual({ inputSource: 'body' });

    // 跨应用 ID 不可更新
    await Call(updateHandler, {
      auth: owner,
      body: { appId, dataId: otherItem._id, text: 'hacked' }
    });
    const otherAfterCrossUpdate = await Call(listHandler, {
      auth: owner,
      body: { appId: otherAppId, pageNum: 1, pageSize: 10 }
    });
    expect(otherAfterCrossUpdate.data.list[0].text).toBe('other-1');

    // 更新成同应用已存在文本触发唯一冲突报错
    const conflictUpdate = await Call(updateHandler, {
      auth: owner,
      body: { appId, dataId: guide1._id, text: 'guide-2' }
    });
    expect(conflictUpdate.code).toBe(500);

    // 批量删除（混合他应用 ID 不误删）
    const delRes = await Call(deleteHandler, {
      auth: owner,
      body: { appId, dataIdList: [guide1._id, otherItem._id] }
    });
    expect(delRes.code).toBe(200);
    const afterDel = await Call(listHandler, {
      auth: owner,
      body: { appId, pageNum: 1, pageSize: 10 }
    });
    expect(afterDel.data.total).toBe(2);
    expect(afterDel.data.list.map((item: { _id: string }) => item._id)).not.toContain(guide1._id);
    expect(afterDel.data.list.map((item: { _id: string }) => item._id)).toContain(guide2._id);

    // 批量删除包含非法 ID 或嵌套单元素数组时均在 API 边界整批拒绝，不执行任何删除
    const invalidDelRes = await Call(deleteHandler, {
      auth: owner,
      body: { appId, dataIdList: [guide2._id, 'invalid-id'] }
    });
    expect(invalidDelRes.code).not.toBe(200);
    expect(getZodParseErrorInputSource(invalidDelRes.error)).toEqual({ inputSource: 'body' });

    const nestedArrayDelRes = await Call(deleteHandler, {
      auth: owner,
      body: { appId, dataIdList: [guide2._id, [guide3._id]] }
    });
    expect(nestedArrayDelRes.code).not.toBe(200);
    expect(getZodParseErrorInputSource(nestedArrayDelRes.error)).toEqual({ inputSource: 'body' });

    const afterInvalidDel = await Call(listHandler, {
      auth: owner,
      body: { appId, pageNum: 1, pageSize: 10 }
    });
    expect(afterInvalidDel.data.total).toBe(2);
    expect(afterInvalidDel.data.list.map((item: { _id: string }) => item._id)).toEqual(
      expect.arrayContaining([guide2._id, guide3._id])
    );

    // 清空本应用引导词不误删他应用
    const delAllRes = await Call(deleteAllHandler, {
      auth: owner,
      body: { appId }
    });
    expect(delAllRes.code).toBe(200);
    const afterDelAll = await Call(listHandler, {
      auth: owner,
      body: { appId, pageNum: 1, pageSize: 10 }
    });
    expect(afterDelAll.data.total).toBe(0);

    const otherAfterDelAll = await Call(listHandler, {
      auth: owner,
      body: { appId: otherAppId, pageNum: 1, pageSize: 10 }
    });
    expect(otherAfterDelAll.data.total).toBe(1);
  });
});
