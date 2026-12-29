import { getRootUser } from '@test/datas/users';
import { readXlsxRows } from '@test/utils/xlsx';
import { ApiKeyTypeEnum } from '@fastgpt/global/support/openapi/constants';
import { OpenApiRepoToken } from '@fastgpt/dal/db/repos/openApi/repo';
import { withDownloadTicket } from '@test/utils/exportDownload';
import signExport from '@/pages/api/core/app/logs/exportLogs/getDownloadTicket';
import downloadExport from '@/pages/api/core/app/logs/exportLogs';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { AppReadChatLogRoleVal } from '@fastgpt/global/support/permission/app/constant';
import {
  AuthUserTypeEnum,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import { parseHeaderCert } from '@fastgpt/service/support/permission/auth/common';
import { processError } from '@fastgpt/service/common/response';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { AppLogKeysEnum } from '@fastgpt/global/core/app/logs/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppLogKeysRepoToken } from '@fastgpt/dal/db/repos/appLogKeys/repo';
import getLogKeys from '@/pages/api/core/app/logs/getLogKeys';
import updateLogKeys from '@/pages/api/core/app/logs/updateLogKeys';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import * as listApi from '@/pages/api/core/app/logs/list';
import { insertAppDoc } from '@test/utils/appFixture';
import {
  findChatDocById,
  insertChatDoc,
  insertChatDocs,
  insertRawChatDocs,
  updateOneChatDoc
} from '@test/utils/chatFixture';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatRepository } from '@fastgpt/dal/db/repos/chat/repo.type';
import { AppVersionRepoToken } from '@fastgpt/dal/db/repos/appVersion/repo';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { createAppVersionDoc } from '@test/utils/appVersionFixture';
import { insertChatItemDocs } from '@test/utils/chatItemFixture';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { Call, StreamCall } from '@test/utils/request';
import type {
  getAppChatLogsBody,
  getAppChatLogsResponseType
} from '@fastgpt/global/openapi/core/app/log/api';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';

const exportLogs = withDownloadTicket(signExport, downloadExport);

vi.unmock('@fastgpt/service/common/response');
const chatRepoOverrides = vi.hoisted((): Partial<ChatRepository> => ({}));
const chatItemResponseRepoOverrides = vi.hoisted((): Partial<ChatItemResponseRepository> => ({}));
const appVersionRepoOverrides = vi.hoisted((): Partial<AppVersionRepository> => ({}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withChat = createDalRepoContainerMock({
    actual,
    tokenName: 'ChatRepository',
    overrides: chatRepoOverrides
  });
  const withChatItemResponse = createDalRepoContainerMock({
    actual: withChat,
    tokenName: 'ChatItemResponseRepository',
    overrides: chatItemResponseRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withChatItemResponse,
    tokenName: 'AppVersionRepository',
    overrides: appVersionRepoOverrides
  });
});
vi.mock('@fastgpt/service/common/rateLimit/interface/member', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/rateLimit/interface/member')>()),
  // 连续导出验证查询一致性；成员导出的频控由 rateLimit 自身的用例覆盖。
  assertMemberRateLimit: vi.fn(async () => {})
}));

type EmptyQuery = Record<string, never>;

const expectXlsxRows = (rows: string[][], expected: unknown[][]) => {
  const prefixes = rows.map((row) => row.slice(0, expected[0].length));
  expect(prefixes).toEqual(expect.arrayContaining(expected));
};

describe('logs list API - errorFilter', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;
  let testUserId: string;
  let authUser: any;

  beforeEach(async () => {
    // Create test user
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-user-logs-list',
        password: 'test-password'
      }
    });
    testUserId = String(user._id);

    // Create test team
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team Logs List',
        ownerId: user._id,
        avatar: 'test-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    testTeamId = String(team._id);

    // Create team member
    const teamMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Test Member Logs List',
        nameSortKey: buildTeamMemberNameSortKey('Test Member Logs List'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    testTmbId = String(teamMember._id);

    // Create a test app
    const app = await insertAppDoc({
      name: 'Test App Logs List',
      type: AppTypeEnum.simple,
      teamId: team._id,
      tmbId: teamMember._id,
      avatar: 'test-avatar',
      intro: 'Test intro'
    });
    testAppId = String(app._id);

    authUser = {
      userId: testUserId,
      teamId: testTeamId,
      tmbId: testTmbId,
      isRoot: false
    };
  });

  it('跨团队 root 导出日志时按应用所属团队补齐授权成员名', async () => {
    const root = await getRootUser();
    expect(root.teamId).not.toBe(testTeamId);
    await insertChatDoc({
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.online,
      chatId: 'cross-team-export',
      title: 'cross-team',
      updateTime: new Date()
    });
    const result = await StreamCall(exportLogs, {
      auth: root,
      headers: {},
      body: {
        appId: testAppId,
        dateStart: '2020-01-01',
        dateEnd: '2099-01-01',
        title: '授权人',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.AUTH_USER]
      }
    });
    expect(result.code, String(result.error)).toBe(200);
    expect(readXlsxRows(result.buffer)[1][0]).toBe(`${testTmbId}:Test Member Logs List`);
  });

  it('断开连接使游标提前结束时不再为最后一批日志查询积分', async () => {
    const closed = Promise.withResolvers<void>();
    const close = vi.fn(async () => closed.resolve());
    const sumPoints = vi.fn().mockResolvedValue(new Map());
    chatItemResponseRepoOverrides.sumPointsByChatIds = sumPoints;
    try {
      await StreamCall(
        (req, res) => {
          chatRepoOverrides.openAppLogExportStream = () => ({
            close,
            async *[Symbol.asyncIterator]() {
              yield { _id: testAppId, chatId: 'partial', source: ChatSourceEnum.online };
              res.destroy();
              await closed.promise;
            }
          });
          return exportLogs(req, res);
        },
        {
          auth: authUser,
          headers: {},
          body: {
            appId: testAppId,
            dateStart: '2020-01-01',
            dateEnd: '2099-01-01',
            title: '积分',
            sourcesMap: {},
            logKeys: [AppLogKeysEnum.POINTS]
          }
        }
      );
      expect(close).toHaveBeenCalled();
      expect(sumPoints).not.toHaveBeenCalled();
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
      resetDalRepoOverrides(chatItemResponseRepoOverrides);
    }
  });

  it('历史日志按游标翻页、列表计数与导出保留同一批有效记录', async () => {
    const { default: search } = await import('@/pages/api/core/app/logs/search');
    const { GetAppChatLogsResponseSchema, SearchAppChatLogsResponseSchema } =
      await import('@fastgpt/global/openapi/core/app/log/api');
    const time = Date.now();
    const records = Array.from({ length: 65 }, (_, i) => ({
      _id: new Types.ObjectId(),
      appId: new Types.ObjectId(testAppId),
      teamId: new Types.ObjectId(testTeamId),
      tmbId: new Types.ObjectId(testTmbId),
      // 缺来源的旧会话与显式 App 分别覆盖缺失和 null，避免复合唯一键冲突。
      ...(i === 63
        ? {}
        : { chatId: i === 64 ? null : 'page-' + i, sourceType: ChatSourceTypeEnum.app }),
      source: ChatSourceEnum.online,
      title: 'history-' + i,
      sourceName: i === 50 ? 23 : 'source',
      createTime: new Date(time - 70000),
      updateTime: new Date(time - i * 1000)
    }));
    // 预读位置先混入两条不可用的物理键，随后是渠道名异常但应保留的有效会话。
    const boundary = records[49].updateTime.getTime();
    await insertRawChatDocs([
      ...records,
      {
        ...records[49],
        _id: new Types.ObjectId(),
        chatId: 42,
        updateTime: new Date(boundary - 100)
      },
      {
        ...records[49],
        _id: new Types.ObjectId(),
        chatId: 'bad-time',
        updateTime: [new Date(boundary - 200)]
      }
    ]);
    const body = { appId: testAppId, dateStart: '2020-01-01', dateEnd: '2099-01-01' };
    const res = await Call(search, { auth: authUser, headers: {}, body });
    expect(res.code, String(res.error)).toBe(200);
    const { list, nextCursor } = SearchAppChatLogsResponseSchema.parse(res.data);
    const cursor = { timestamp: records[49].updateTime.getTime(), id: String(records[49]._id) };
    expect(list).toHaveLength(50);
    expect(nextCursor).toEqual(cursor);
    const second = await Call(search, {
      auth: authUser,
      headers: {},
      body: { ...body, cursor: nextCursor }
    });
    const next = SearchAppChatLogsResponseSchema.parse(second.data);
    expect(next.list).toHaveLength(15);
    expect(next.nextCursor).toBeUndefined();
    const expected = records.map((row) => [row.title, row.chatId ?? '']);
    expect([...list, ...next.list].map((row) => [row.title, row.chatId])).toEqual(expected);

    const page = await Call(listApi.default, {
      auth: authUser,
      headers: {},
      body: { ...body, pageNum: 1, pageSize: 100 }
    });
    const result = GetAppChatLogsResponseSchema.parse(page.data);
    expect(result.total).toBe(65);
    expect(result.list.map((row) => [row.title, row.chatId])).toEqual(expected);

    const exported = await StreamCall(exportLogs, {
      auth: authUser,
      headers: {},
      body: {
        ...body,
        title: '标题,会话',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.TITLE, AppLogKeysEnum.SESSION_ID]
      }
    });
    expect(exported.code).toBe(200);
    const rows = readXlsxRows(exported.buffer)
      .slice(1)
      .map((row) => row.slice(0, 2));
    expect(rows).toEqual(expected.map(([title, id]) => [title, id || '-']));
  });

  it('历史及未知来源在未筛选列表、未知筛选和 XLSX 中一致归类，且不改原记录', async () => {
    const now = new Date();
    const records = [
      { chatId: 'legacy-source' },
      { chatId: 'migrated-source', publishSource: { type: 'unknown' } },
      { chatId: 'future-source', publishSource: { type: 'future' } },
      { chatId: 'known-source', publishSource: { type: 'api' } }
    ].map((row) => ({
      ...row,
      _id: new Types.ObjectId(),
      appId: new Types.ObjectId(testAppId),
      teamId: new Types.ObjectId(testTeamId),
      tmbId: new Types.ObjectId(testTmbId),
      sourceType: ChatSourceTypeEnum.app,
      source: '历史渠道名',
      sourceName: '历史入口',
      title: '历史对话',
      createTime: now,
      updateTime: now
    }));
    await insertRawChatDocs(records);

    const body = { appId: testAppId, dateStart: '2020-01-01', dateEnd: '2099-01-01' };
    const result = await Call(listApi.default, {
      auth: authUser,
      headers: {},
      body
    });
    expect(result.code, String(result.error)).toBe(200);
    expect(result.data.list).toHaveLength(4);
    expect(result.data.list.every((row: any) => row.source === 'unknown')).toBe(true);
    const unknownIds = ['future-source', 'legacy-source', 'migrated-source'];
    for (const chatId of unknownIds) {
      expect(result.data.list.find((row: any) => row.chatId === chatId)?.publishSource).toEqual({
        type: 'unknown',
        name: '历史入口'
      });
    }
    const filtered = await Call(listApi.default, {
      auth: authUser,
      headers: {},
      body: { ...body, sources: ['unknown'] }
    });
    expect(filtered.code, String(filtered.error)).toBe(200);
    expect(filtered.data.total).toBe(unknownIds.length);
    expect(filtered.data.list.map((row: any) => row.chatId).sort()).toEqual(unknownIds);

    for (const sources of [undefined, ['unknown']]) {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          ...body,
          ...(sources ? { sources } : {}),
          title: '会话,来源',
          sourcesMap: { unknown: { label: '未知' }, api: { label: 'API调用' } },
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.PUBLISH_SOURCE_TYPE]
        }
      });
      expect(exported.code).toBe(200);
      const rows = readXlsxRows(exported.buffer)
        .slice(1)
        .map((row) => row.slice(0, 2));
      for (const chatId of unknownIds) expect(rows).toContainEqual([chatId, '未知']);
      if (sources) {
        expect(rows.some(([chatId]) => chatId === 'known-source')).toBe(false);
      } else {
        expect(rows).toContainEqual(['known-source', 'API调用']);
      }
    }
    for (const record of records) {
      expect(await findChatDocById(record._id)).toEqual(record);
    }
  });

  it('扩展渠道当前名、兼容旧名，来源筛选与 XLSX 使用最新分类', async () => {
    const key = await injectRepo(OpenApiRepoToken).create({
      data: {
        type: ApiKeyTypeEnum.personal,
        teamId: testTeamId,
        tmbId: testTmbId,
        apiKey: 'logs-source-key',
        name: '当前名称'
      }
    });
    const now = new Date();
    await insertChatDocs(
      [
        {
          chatId: 'channel-api',
          publishSource: { type: 'api', id: key._id },
          source: 'share',
          sourceName: '旧名称'
        },
        { chatId: 'channel-old', source: 'api', sourceName: '历史入口' },
        {
          chatId: 'channel-deleted',
          publishSource: { type: 'api', id: new Types.ObjectId() },
          source: 'api',
          sourceName: ' '
        },
        { chatId: 'channel-online', publishSource: { type: 'online' }, source: 'online' },
        {
          chatId: 'channel-online-legacy',
          publishSource: { type: 'online' },
          source: 'api',
          sourceName: '不应作为渠道名的旧应用名'
        },
        {
          chatId: 'channel-test',
          publishSource: { type: 'test' },
          source: 'test',
          sourceName: '不应作为渠道名的旧应用名'
        },
        {
          chatId: 'channel-cron',
          publishSource: { type: 'cronJob' },
          source: 'cronJob',
          sourceName: '不应作为渠道名的旧应用名'
        }
      ].map((row) => ({
        ...row,
        teamId: testTeamId,
        tmbId: testTmbId,
        appId: testAppId,
        sourceType: ChatSourceTypeEnum.app,
        createTime: now,
        updateTime: now
      }))
    );
    const body = {
      appId: testAppId,
      dateStart: new Date(now.getTime() - 1000).toISOString(),
      dateEnd: new Date(now.getTime() + 1000).toISOString(),
      sources: ['api'],
      pageNum: 1,
      pageSize: 20
    };
    const result = await Call(listApi.default, { auth: authUser, headers: {}, body });
    expect(result.data.total).toBe(3);
    const rows = result.data.list;
    expect(rows.find((r: any) => r.chatId === 'channel-api')?.publishSource).toEqual({
      type: 'api',
      id: String(key._id),
      name: '当前名称'
    });
    expect(rows.find((r: any) => r.chatId === 'channel-old')?.publishSource).toEqual({
      name: '历史入口'
    });
    expect(
      rows.find((r: any) => r.chatId === 'channel-deleted')?.publishSource?.name
    ).toBeUndefined();
    const internalRows = await Call(listApi.default, {
      auth: authUser,
      headers: {},
      body: { ...body, sources: ['online', 'test', 'cronJob'] }
    });
    expect(internalRows.data.total).toBe(4);
    expect(
      internalRows.data.list.every((row: any) => !row.publishSource?.name && !row.sourceName)
    ).toBe(true);
    const exported = await StreamCall(exportLogs, {
      auth: authUser,
      headers: {},
      body: {
        ...body,
        title: 'source-test',
        sources: ['api', 'online', 'test', 'cronJob'],
        sourcesMap: {
          api: { label: 'API调用' },
          online: { label: '在线使用' },
          test: { label: '在线调试' },
          cronJob: { label: '定时任务' }
        },
        logKeys: [
          AppLogKeysEnum.SESSION_ID,
          AppLogKeysEnum.PUBLISH_SOURCE_TYPE,
          AppLogKeysEnum.SOURCE
        ]
      }
    });
    const exportedRows = readXlsxRows(exported.buffer);
    expectXlsxRows(exportedRows, [
      ['channel-api', 'API调用', '当前名称'],
      ['channel-old', '-', '历史入口'],
      ['channel-deleted', 'API调用', '-'],
      ['channel-online', '在线使用', '-'],
      ['channel-online-legacy', '在线使用', '-'],
      ['channel-test', '在线调试', '-'],
      ['channel-cron', '定时任务', '-']
    ]);
    expect(exportedRows.some(([, , name]) => name === '不应作为渠道名的旧应用名')).toBe(false);
    expect(
      (await Call(listApi.default, { auth: authUser, headers: {}, body: { ...body, sources: [] } }))
        .data.total
    ).toBe(0);
  });

  it('should return all chats when errorFilter is not set', async () => {
    const now = new Date();

    // Create chats - some with errors, some without
    await insertChatDoc({
      chatId: 'chat-all-1',
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: 'online',
      updateTime: now,
      title: 'Chat without error',
      errorCount: 0
    });

    await insertChatDoc({
      chatId: 'chat-all-2',
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: 'online',
      updateTime: now,
      title: 'Chat with error',
      errorCount: 1
    });

    // Create chat items - one with error
    await insertChatItemDocs([
      {
        chatId: 'chat-all-1',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Normal response' } }],
        responseData: []
      },
      {
        chatId: 'chat-all-2',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Error response' } }],
        responseData: [
          {
            nodeId: 'node-1',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Chat',
            runningTime: 1.0,
            errorText: 'API rate limit exceeded'
          }
        ]
      }
    ]);

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: {
          cookie: 'NEXT_LOCALE=zh-CN'
        },
        body: {
          appId: testAppId,
          dateStart,
          dateEnd
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.total).toBe(2);
    expect(res.data.list).toHaveLength(2);
  });

  it('should return only chats with errors when errorFilter is has_error', async () => {
    const now = new Date();

    // Create chats
    await insertChatDocs([
      {
        chatId: 'chat-error-filter-1',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'Chat without error',
        errorCount: 0
      },
      {
        chatId: 'chat-error-filter-2',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'Chat with error',
        errorCount: 1
      },
      {
        chatId: 'chat-error-filter-3',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'Another chat without error',
        errorCount: 0
      }
    ]);

    // Create chat items
    await insertChatItemDocs([
      {
        chatId: 'chat-error-filter-1',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Normal response' } }],
        responseData: []
      },
      {
        chatId: 'chat-error-filter-2',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Error response' } }],
        responseData: [
          {
            nodeId: 'node-1',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Chat',
            runningTime: 1.0,
            errorText: 'API rate limit exceeded'
          }
        ]
      },
      {
        chatId: 'chat-error-filter-3',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Another normal response' } }],
        responseData: []
      }
    ]);

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: {
          cookie: 'NEXT_LOCALE=zh-CN'
        },
        body: {
          appId: testAppId,
          dateStart,
          dateEnd,
          errorFilter: 'has_error'
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].chatId).toBe('chat-error-filter-2');
    expect(res.data.list[0].errorCount).toBeGreaterThan(0);
  });

  it('should return correct total count with errorFilter pagination', async () => {
    const now = new Date();

    // Create multiple chats with errors
    const chatsWithErrors = [];
    const chatsWithoutErrors = [];

    for (let i = 0; i < 5; i++) {
      chatsWithErrors.push({
        chatId: `chat-pagination-error-${i}`,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: new Date(now.getTime() - i * 1000),
        title: `Chat with error ${i}`,
        errorCount: 1
      });
    }

    for (let i = 0; i < 10; i++) {
      chatsWithoutErrors.push({
        chatId: `chat-pagination-normal-${i}`,
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: new Date(now.getTime() - (i + 5) * 1000),
        title: `Chat without error ${i}`,
        errorCount: 0
      });
    }

    await insertChatDocs([...chatsWithErrors, ...chatsWithoutErrors]);

    // Create chat items
    const errorChatItems = chatsWithErrors.map((chat) => ({
      chatId: chat.chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'Error response' } }],
      responseData: [
        {
          nodeId: 'node-1',
          moduleType: FlowNodeTypeEnum.chatNode,
          moduleName: 'Chat',
          runningTime: 1.0,
          errorText: 'Error occurred'
        }
      ]
    }));

    const normalChatItems = chatsWithoutErrors.map((chat) => ({
      chatId: chat.chatId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      obj: ChatRoleEnum.AI,
      value: [{ text: { content: 'Normal response' } }],
      responseData: []
    }));

    await insertChatItemDocs([...errorChatItems, ...normalChatItems]);

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    // Request first page with errorFilter
    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: {
          cookie: 'NEXT_LOCALE=zh-CN'
        },
        body: {
          appId: testAppId,
          dateStart,
          dateEnd,
          errorFilter: 'has_error',
          pageSize: 3
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.total).toBe(5); // Total chats with errors
    expect(res.data.list).toHaveLength(3); // First page
    res.data.list.forEach((item) => {
      expect(item.errorCount).toBeGreaterThan(0);
    });
  });

  it('should filter by both user and errorFilter', async () => {
    const now = new Date();

    // Create another team member
    const user2 = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-user-2',
        password: 'test-password'
      }
    });
    const teamMember2 = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(user2._id),
        name: 'Test Member 2',
        nameSortKey: buildTeamMemberNameSortKey('Test Member 2'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });

    // Create chats for different users
    await insertChatDocs([
      // User 1 with error
      {
        chatId: 'chat-user-error-1',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'User 1 with error',
        errorCount: 1
      },
      // User 1 without error
      {
        chatId: 'chat-user-error-2',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'User 1 without error',
        errorCount: 0
      },
      // User 2 with error
      {
        chatId: 'chat-user-error-3',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: teamMember2._id,
        sourceType: ChatSourceTypeEnum.app,
        source: 'online',
        updateTime: now,
        title: 'User 2 with error',
        errorCount: 1
      }
    ]);

    // Create chat items
    await insertChatItemDocs([
      {
        chatId: 'chat-user-error-1',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Error' } }],
        responseData: [
          {
            nodeId: 'node-1',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Chat',
            runningTime: 1.0,
            errorText: 'Error'
          }
        ]
      },
      {
        chatId: 'chat-user-error-2',
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Normal' } }],
        responseData: []
      },
      {
        chatId: 'chat-user-error-3',
        teamId: testTeamId,
        tmbId: teamMember2._id,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'Error' } }],
        responseData: [
          {
            nodeId: 'node-1',
            moduleType: FlowNodeTypeEnum.chatNode,
            moduleName: 'Chat',
            runningTime: 1.0,
            errorText: 'Error'
          }
        ]
      }
    ]);

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    // Filter by user 1 AND has_error
    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: {
          cookie: 'NEXT_LOCALE=zh-CN'
        },
        body: {
          appId: testAppId,
          dateStart,
          dateEnd,
          tmbIds: [testTmbId],
          errorFilter: 'has_error'
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0].chatId).toBe('chat-user-error-1');
  });

  it('returns empty list when user filter is unselected', async () => {
    const now = new Date();
    await insertChatDoc({
      chatId: 'chat-unselected-user',
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: 'online',
      updateTime: now,
      title: 'Should be hidden'
    });

    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: {
          cookie: 'NEXT_LOCALE=zh-CN'
        },
        body: {
          appId: testAppId,
          dateStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString(),
          dateEnd: new Date(now.getTime() + 1000).toISOString(),
          tmbIds: [],
          outLinkUids: []
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data).toEqual({ list: [], total: 0 });
  });

  it('does not expose members outside the app team and keeps former share members visible', async () => {
    const userRepo = injectRepo(UserRepoToken);
    const foreignUser = await userRepo.create({
      data: {
        username: 'foreign-user-logs-list',
        password: 'test-password'
      }
    });
    const foreignTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Foreign Team Logs List',
        ownerId: foreignUser._id,
        avatar: 'foreign-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    const foreignMember = await teamMemberRepo.create({
      data: {
        teamId: String(foreignTeam._id),
        userId: String(foreignUser._id),
        name: 'Foreign Member',
        nameSortKey: buildTeamMemberNameSortKey('Foreign Member'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    const inactiveUser = await userRepo.create({
      data: {
        username: 'inactive-user-logs-list',
        password: 'test-password'
      }
    });
    const inactiveMember = await teamMemberRepo.create({
      data: {
        teamId: testTeamId,
        userId: String(inactiveUser._id),
        name: 'Inactive Member',
        nameSortKey: buildTeamMemberNameSortKey('Inactive Member'),
        status: TeamMemberStatusEnum.leave,
        createTime: new Date()
      }
    });
    const now = new Date();
    const foreignTmbId = String(foreignMember._id);
    const inactiveTmbId = String(inactiveMember._id);
    await insertChatDocs([
      {
        chatId: 'share-foreign-member',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        outLinkUid: foreignTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'share',
        updateTime: now,
        title: 'Foreign share chat'
      },
      {
        chatId: 'share-inactive-member',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        outLinkUid: inactiveTmbId,
        sourceType: ChatSourceTypeEnum.app,
        source: 'share',
        updateTime: now,
        title: 'Inactive share chat'
      }
    ]);

    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: { cookie: 'NEXT_LOCALE=zh-CN' },
        body: {
          appId: testAppId,
          dateStart: new Date(now.getTime() - 1000).toISOString(),
          dateEnd: new Date(now.getTime() + 1000).toISOString()
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.list.find((item) => item.chatId === 'share-foreign-member')?.sourceMember).toBe(
      undefined
    );
    expect(
      res.data.list.find((item) => item.chatId === 'share-inactive-member')?.sourceMember
    ).toEqual(expect.objectContaining({ name: 'Inactive Member', status: 'leave' }));
    expect(
      res.data.list.find((item) => item.chatId === 'share-inactive-member')?.authMember
    ).toEqual(expect.objectContaining({ name: 'Test Member Logs List', status: 'active' }));
  });

  it('uses the source-member fallback for a share visitor with a missing name', async () => {
    const visitor = await injectRepo(UserRepoToken).create({
      data: {
        username: 'nameless-share-visitor',
        password: 'test-password'
      }
    });
    const visitorMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(visitor._id),
        name: 'Temporary name',
        nameSortKey: buildTeamMemberNameSortKey('Temporary name'),
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    await connectionMongo.connection
      .collection(TeamMemberCollectionName)
      .updateOne({ _id: new Types.ObjectId(visitorMember._id) }, { $unset: { name: 1 } });

    const now = new Date();
    await insertChatDoc({
      chatId: 'share-nameless-member',
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      outLinkUid: String(visitorMember._id),
      sourceType: ChatSourceTypeEnum.app,
      source: 'share',
      updateTime: now,
      title: 'Nameless share chat'
    });

    const res = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: { cookie: 'NEXT_LOCALE=zh-CN' },
        body: {
          appId: testAppId,
          dateStart: new Date(now.getTime() - 1000).toISOString(),
          dateEnd: new Date(now.getTime() + 1000).toISOString()
        }
      }
    );

    expect(res.code, String(res.error)).toBe(200);
    expect(
      res.data.list.find((item) => item.chatId === 'share-nameless-member')?.sourceMember
    ).toEqual(expect.objectContaining({ name: 'unknown', status: 'active' }));
  });
  it('keeps API authorizer independent of customUid and excludes foreign authorizers', async () => {
    const foreignUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'foreign-authorizer',
        password: 'password'
      }
    });
    const foreignTeam = await injectRepo(TeamRepoToken).create({
      data: { name: 'Foreign', ownerId: foreignUser._id }
    });
    const foreign = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(foreignTeam._id),
        userId: String(foreignUser._id),
        name: 'Foreign secret',
        nameSortKey: buildTeamMemberNameSortKey('Foreign secret'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
    await insertChatDocs([
      {
        chatId: 'api-custom',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: 'app',
        source: 'api',
        outLinkUid: 'customer-42'
      },
      {
        chatId: 'foreign-authorizer',
        appId: testAppId,
        teamId: testTeamId,
        tmbId: foreign._id,
        sourceType: 'app',
        source: 'api'
      }
    ]);
    const res = await Call(listApi.default, {
      auth: authUser,
      headers: {},
      body: { appId: testAppId, dateStart: '2020-01-01', dateEnd: '2099-01-01' }
    });
    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.list.find((item: any) => item.chatId === 'api-custom')).toMatchObject({
      tmbId: testTmbId,
      outLinkUid: 'customer-42',
      authMember: { name: 'Test Member Logs List' }
    });
    expect(
      res.data.list.find((item: any) => item.chatId === 'foreign-authorizer').authMember
    ).toBeUndefined();
  });

  it('lists and exports the same users with feedback, search and source filters combined', async () => {
    const base = {
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: 'app',
      source: 'api',
      title: 'needle',
      outLinkUid: 'customer,"42"',
      hasGoodFeedback: true,
      errorCount: 1
    };
    await insertChatDocs([
      { ...base, chatId: 'match' },
      { ...base, chatId: 'wrong-user', outLinkUid: 'another' },
      { ...base, chatId: 'no-feedback', hasGoodFeedback: false },
      { ...base, chatId: 'wrong-title', title: 'unrelated' },
      { ...base, chatId: 'wrong-source', source: 'share' },
      { ...base, chatId: 'wrong-resource', sourceType: ChatSourceTypeEnum.skillEdit }
    ]);
    const body = {
      appId: testAppId,
      dateStart: '2020-01-01',
      dateEnd: '2099-01-01',
      tmbIds: [],
      outLinkUids: ['customer,"42"'],
      chatSearch: 'needle',
      feedbackType: 'has_feedback',
      sources: ['api'],
      errorFilter: 'has_error'
    };
    const listed = await Call(listApi.default, { auth: authUser, headers: {}, body });
    expect(listed.code, String(listed.error)).toBe(200);
    expect(listed.data.list.map((item: any) => item.chatId)).toEqual(['match']);
    const exported = await StreamCall(exportLogs, {
      auth: authUser,
      headers: {},
      body: {
        ...body,
        title: 'User,Authorizer,Session,Details',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.USER, AppLogKeysEnum.AUTH_USER, AppLogKeysEnum.SESSION_ID]
      }
    });
    expect(exported.code).toBe(200);
    const rows = readXlsxRows(exported.buffer);
    expect(rows).toHaveLength(2);
    expect(rows[1].slice(0, 3)).toEqual([
      'customer,"42"',
      `${testTmbId}:Test Member Logs List`,
      'match'
    ]);
  });

  it('exports identities as id:name and keeps only the ID when no member name is available', async () => {
    const missingId = String(new Types.ObjectId());
    const base = {
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: 'api'
    };
    await insertChatDocs([
      { ...base, chatId: 'member-identity' },
      { ...base, chatId: 'external-identity', outLinkUid: 'customer-42' },
      { ...base, chatId: 'missing-identity', tmbId: missingId }
    ]);

    const exportIdentities = () =>
      StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'User,Authorizer,Session,Details',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.USER, AppLogKeysEnum.AUTH_USER, AppLogKeysEnum.SESSION_ID]
        }
      });
    const named = await exportIdentities();
    expect(named.code).toBe(200);
    const memberIdentity = `${testTmbId}:Test Member Logs List`;
    expectXlsxRows(readXlsxRows(named.buffer), [
      [memberIdentity, memberIdentity, 'member-identity'],
      ['customer-42', memberIdentity, 'external-identity'],
      [missingId, missingId, 'missing-identity']
    ]);

    for (const name of ['   ', undefined]) {
      await connectionMongo.connection
        .collection(TeamMemberCollectionName)
        .updateOne(
          { _id: new Types.ObjectId(testTmbId) },
          name === undefined ? { $unset: { name: 1 } } : { $set: { name } }
        );
      const nameless = await exportIdentities();
      expect(nameless.code).toBe(200);
      expectXlsxRows(readXlsxRows(nameless.buffer), [
        [testTmbId, testTmbId, 'member-identity'],
        ['customer-42', testTmbId, 'external-identity']
      ]);
    }
  });

  it('normalizes old team columns on read and write while retaining explicit choices', async () => {
    await injectRepo(AppLogKeysRepoToken).upsert({
      data: {
        teamId: testTeamId,
        appId: testAppId,
        logKeys: [
          { key: AppLogKeysEnum.USER, enable: false },
          { key: AppLogKeysEnum.TITLE, enable: true }
        ]
      }
    });
    const res = await Call(getLogKeys, { auth: authUser, query: { appId: testAppId } });
    expect(res.code, String(res.error)).toBe(200);
    expect(res.data.logKeys.slice(0, 3)).toEqual([
      { key: 'user', enable: false },
      { key: 'authUser', enable: false },
      { key: 'title', enable: true }
    ]);
    expect(
      (
        await injectRepo(AppLogKeysRepoToken).findByTeamAndApp({
          teamId: testTeamId,
          appId: testAppId
        })
      )?.logKeys
    ).toHaveLength(2);
    const saved = await Call(updateLogKeys, {
      auth: authUser,
      headers: {},
      body: {
        appId: testAppId,
        logKeys: [
          { key: 'authUser', enable: true },
          { key: 'user', enable: false }
        ]
      }
    });
    expect(saved.code).toBe(200);
    const refreshed = await Call(getLogKeys, { auth: authUser, query: { appId: testAppId } });
    expect(refreshed.data.logKeys.slice(0, 2)).toEqual([
      { key: 'authUser', enable: true },
      { key: 'user', enable: false }
    ]);
  });

  it('keeps feedback and unread filters consistent in the list and XLSX export', async () => {
    const base = {
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: 'api',
      title: 'feedback needle',
      outLinkUid: 'customer-42'
    };
    await insertChatDocs([
      { ...base, chatId: 'read-good', hasGoodFeedback: true },
      { ...base, chatId: 'read-bad', hasBadFeedback: true },
      { ...base, chatId: 'unread-good', hasGoodFeedback: true, hasUnreadGoodFeedback: true },
      { ...base, chatId: 'unread-bad', hasBadFeedback: true, hasUnreadBadFeedback: true },
      { ...base, chatId: 'another-user', outLinkUid: 'another', hasUnreadBadFeedback: true }
    ]);
    // 旧数据没有 sourceType，也必须参与相同的筛选和导出。
    await updateOneChatDoc(
      { appId: testAppId, chatId: 'read-good' },
      { $unset: { sourceType: 1 } }
    );
    for (const { feedbackType, unreadOnly, expected } of [
      { feedbackType: 'has_feedback', unreadOnly: true, expected: ['unread-bad', 'unread-good'] },
      { feedbackType: 'good', unreadOnly: false, expected: ['read-good', 'unread-good'] },
      { feedbackType: 'bad', unreadOnly: true, expected: ['unread-bad'] }
    ]) {
      const body = {
        appId: testAppId,
        dateStart: '2020-01-01',
        dateEnd: '2099-01-01',
        outLinkUids: ['customer-42'],
        chatSearch: 'needle',
        feedbackType,
        unreadOnly
      };
      const listed = await Call(listApi.default, { auth: authUser, headers: {}, body });
      expect(listed.code, String(listed.error)).toBe(200);
      expect(listed.data.list.map((item: any) => item.chatId).sort()).toEqual(expected);
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          ...body,
          title: 'Session,Details',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID]
        }
      });
      expect(exported.code).toBe(200);
      expect(
        readXlsxRows(exported.buffer)
          .slice(1)
          .map(([chatId]) => chatId)
          .sort()
      ).toEqual(expected);
    }
  });

  it('导出版本名按需批量查缓存，缺失 appVersionId 的历史会话正常留空且不走 $lookup', async () => {
    const version = await createAppVersionDoc({
      tmbId: testTmbId,
      appId: testAppId,
      versionName: 'version-with-id',
      nodes: [],
      edges: []
    });
    const versionObjectId = new Types.ObjectId(version._id);
    const now = new Date();
    const base = {
      appId: new Types.ObjectId(testAppId),
      teamId: new Types.ObjectId(testTeamId),
      tmbId: new Types.ObjectId(testTmbId),
      sourceType: ChatSourceTypeEnum.app,
      source: 'api',
      createTime: now,
      updateTime: now
    };
    // 用 collection 写入，确保历史会话真的不带 appVersionId 字段。
    await insertRawChatDocs([
      { ...base, chatId: 'chat-with-version-1', appVersionId: versionObjectId },
      { ...base, chatId: 'chat-with-version-2', appVersionId: versionObjectId },
      { ...base, chatId: 'chat-without-version' },
      { ...base, chatId: 'chat-deleted-version', appVersionId: new Types.ObjectId() }
    ]);

    const chatRepo = injectRepo(ChatRepoToken);
    const realOpenAppLogExportStream = chatRepo.openAppLogExportStream.bind(chatRepo);
    const openExportCursorSpy = vi.fn(
      (...args: Parameters<ChatRepository['openAppLogExportStream']>) =>
        realOpenAppLogExportStream(...args)
    );
    chatRepoOverrides.openAppLogExportStream = openExportCursorSpy;
    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindNamesByIds = appVersionRepo.findNamesByIds.bind(appVersionRepo);
    const versionFindSpy = vi.fn((...args: Parameters<AppVersionRepository['findNamesByIds']>) =>
      realFindNamesByIds(...args)
    );
    appVersionRepoOverrides.findNamesByIds = versionFindSpy;
    const sumPointsSpy = vi.fn().mockResolvedValue(new Map<string, number>());
    chatItemResponseRepoOverrides.sumPointsByChatIds = sumPointsSpy;
    try {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session,Version',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.VERSION_NAME]
        }
      });
      expect(exported.code).toBe(200);
      expectXlsxRows(readXlsxRows(exported.buffer), [
        ['chat-with-version-1', 'version-with-id'],
        ['chat-with-version-2', 'version-with-id'],
        ['chat-without-version', ''],
        ['chat-deleted-version', '']
      ]);

      expect(openExportCursorSpy).toHaveBeenCalledTimes(1);
      expect(versionFindSpy).toHaveBeenCalledTimes(1);
      expect(sumPointsSpy).not.toHaveBeenCalled();

      versionFindSpy.mockClear();
      const exportedWithoutVersion = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID]
        }
      });
      expect(exportedWithoutVersion.code).toBe(200);
      expect(versionFindSpy).not.toHaveBeenCalled();
      expect(sumPointsSpy).not.toHaveBeenCalled();
    } finally {
      resetDalRepoOverrides(chatRepoOverrides);
      resetDalRepoOverrides(appVersionRepoOverrides);
      resetDalRepoOverrides(chatItemResponseRepoOverrides);
    }
  });

  it('导出版本名跨 200+ 批次复用内存缓存，整个导出只查 1 次版本集合', async () => {
    const version = await createAppVersionDoc({
      tmbId: testTmbId,
      appId: testAppId,
      versionName: 'v-replica-sync',
      nodes: [],
      edges: []
    });
    const versionObjectId = new Types.ObjectId(version._id);
    const baseTime = Date.now();
    await insertRawChatDocs(
      Array.from({ length: 203 }, (_, idx) => ({
        appId: new Types.ObjectId(testAppId),
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        chatId: `chat-batch-${idx}`,
        sourceType: ChatSourceTypeEnum.app,
        source: 'api',
        appVersionId: versionObjectId,
        createTime: new Date(baseTime - idx * 1000),
        updateTime: new Date(baseTime - idx * 1000)
      }))
    );

    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindNamesByIds = appVersionRepo.findNamesByIds.bind(appVersionRepo);
    const versionFindSpy = vi.fn((...args: Parameters<AppVersionRepository['findNamesByIds']>) =>
      realFindNamesByIds(...args)
    );
    appVersionRepoOverrides.findNamesByIds = versionFindSpy;

    try {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session,Version',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.VERSION_NAME]
        }
      });
      expect(exported.code).toBe(200);
      const dataRows = readXlsxRows(exported.buffer).slice(1);
      expect(dataRows).toHaveLength(203);
      expect(dataRows.every((line) => line[1] === 'v-replica-sync')).toBe(true);
      expect(versionFindSpy).toHaveBeenCalledTimes(1);
    } finally {
      resetDalRepoOverrides(appVersionRepoOverrides);
    }
  });

  it('导出版本名在首批从库短暂查空时不永久负缓存，副本追平后次批自动恢复并复用缓存', async () => {
    const version = await createAppVersionDoc({
      tmbId: testTmbId,
      appId: testAppId,
      versionName: 'v-recovered',
      nodes: [],
      edges: []
    });
    const versionObjectId = new Types.ObjectId(version._id);
    const baseTime = Date.now();
    await insertRawChatDocs(
      Array.from({ length: 403 }, (_, idx) => ({
        appId: new Types.ObjectId(testAppId),
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        chatId: `chat-recover-${idx}`,
        sourceType: ChatSourceTypeEnum.app,
        source: 'api',
        appVersionId: versionObjectId,
        createTime: new Date(baseTime - idx * 1000),
        updateTime: new Date(baseTime - idx * 1000)
      }))
    );

    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindNamesByIds = appVersionRepo.findNamesByIds.bind(appVersionRepo);
    let findCalls = 0;
    appVersionRepoOverrides.findNamesByIds = vi.fn(async (params) => {
      findCalls++;
      // 模拟第 1 批选中滞后从库查空，第 2 批副本追平后命中并缓存，第 3 批直接复用缓存
      if (findCalls === 1) {
        return [];
      }
      return realFindNamesByIds(params);
    });

    try {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session,Version',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.VERSION_NAME]
        }
      });
      expect(exported.code).toBe(200);
      const dataRows = readXlsxRows(exported.buffer).slice(1);
      expect(dataRows).toHaveLength(403);
      // 第 1 批 200 行查空留空，第 2/3 批共 203 行自动恢复为 v-recovered
      expect(dataRows.slice(0, 200).every((line) => line[1] === '')).toBe(true);
      expect(dataRows.slice(200).every((line) => line[1] === 'v-recovered')).toBe(true);
      // 仅查 2 次：第 1 批查空 + 第 2 批命中并缓存；第 3 批 0 次查库
      expect(findCalls).toBe(2);
    } finally {
      resetDalRepoOverrides(appVersionRepoOverrides);
    }
  });

  it('导出版本名在连续两批从库查空后不永久负缓存，后续退避探测追平并复用缓存', async () => {
    const version = await createAppVersionDoc({
      tmbId: testTmbId,
      appId: testAppId,
      versionName: 'v-recovered-2x',
      nodes: [],
      edges: []
    });
    const versionObjectId = new Types.ObjectId(version._id);
    const baseTime = Date.now();
    await insertRawChatDocs(
      Array.from({ length: 803 }, (_, idx) => ({
        appId: new Types.ObjectId(testAppId),
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        chatId: `chat-recover2x-${idx}`,
        sourceType: ChatSourceTypeEnum.app,
        source: 'api',
        appVersionId: versionObjectId,
        createTime: new Date(baseTime - idx * 1000),
        updateTime: new Date(baseTime - idx * 1000)
      }))
    );

    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindNamesByIds = appVersionRepo.findNamesByIds.bind(appVersionRepo);
    let findCalls = 0;
    appVersionRepoOverrides.findNamesByIds = vi.fn(async (params) => {
      findCalls++;
      // 模拟第 1、2 批连续选中滞后从库查空；第 3 批退避跳过；第 4 批探测时从库已追平并写入命中缓存
      if (findCalls <= 2) {
        return [];
      }
      return realFindNamesByIds(params);
    });

    try {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session,Version',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.VERSION_NAME]
        }
      });
      expect(exported.code).toBe(200);
      const dataRows = readXlsxRows(exported.buffer).slice(1);
      expect(dataRows).toHaveLength(803);
      // 前 3 批（600 行）查空或退避留空；第 4/5 批（203 行）在追平后恢复为 v-recovered-2x
      expect(dataRows.slice(0, 600).every((line) => line[1] === '')).toBe(true);
      expect(dataRows.slice(600).every((line) => line[1] === 'v-recovered-2x')).toBe(true);
      // 共查 3 次：第 1、2 批查空 + 第 4 批命中并缓存；第 3 批退避跳过，第 5 批直接命中缓存
      expect(findCalls).toBe(3);
    } finally {
      resetDalRepoOverrides(appVersionRepoOverrides);
    }
  });

  it('导出版本名对已删除历史版本按批次指数退避降频查询，避免数百批次线性空查', async () => {
    const deletedVersionId = new Types.ObjectId();
    const baseTime = Date.now();
    await insertRawChatDocs(
      Array.from({ length: 1003 }, (_, idx) => ({
        appId: new Types.ObjectId(testAppId),
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        chatId: `chat-deleted-ver-${idx}`,
        sourceType: ChatSourceTypeEnum.app,
        source: 'api',
        appVersionId: deletedVersionId,
        createTime: new Date(baseTime - idx * 1000),
        updateTime: new Date(baseTime - idx * 1000)
      }))
    );

    const appVersionRepo = injectRepo(AppVersionRepoToken);
    const realFindNamesByIds = appVersionRepo.findNamesByIds.bind(appVersionRepo);
    const versionFindSpy = vi.fn((...args: Parameters<AppVersionRepository['findNamesByIds']>) =>
      realFindNamesByIds(...args)
    );
    appVersionRepoOverrides.findNamesByIds = versionFindSpy;

    try {
      const exported = await StreamCall(exportLogs, {
        auth: authUser,
        headers: {},
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01',
          title: 'Session,Version',
          sourcesMap: {},
          logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.VERSION_NAME]
        }
      });
      expect(exported.code).toBe(200);
      const dataRows = readXlsxRows(exported.buffer).slice(1);
      expect(dataRows).toHaveLength(1003);
      expect(dataRows.every((line) => line[1] === '')).toBe(true);
      // 1003 行共 6 批：按 1 -> 2 -> 4 批次指数退避，仅在第 1/2/4 批查库（3 次而非 6 次）
      expect(versionFindSpy).toHaveBeenCalledTimes(3);
    } finally {
      resetDalRepoOverrides(appVersionRepoOverrides);
    }
  });

  it('导出与列表查询兼容历史非字符串 originIp，不中断后续正常记录导出', async () => {
    const baseTime = Date.now();
    const base = {
      appId: new Types.ObjectId(testAppId),
      teamId: new Types.ObjectId(testTeamId),
      tmbId: new Types.ObjectId(testTmbId),
      sourceType: ChatSourceTypeEnum.app,
      source: 'api'
    };
    // 通过原生 collection 写入非字符串 originIp，且将 updateTime 置前，确保先于正常记录被流式导出读取。
    await insertRawChatDocs([
      {
        ...base,
        chatId: 'ip-legacy-number',
        metadata: { originIp: 12345 },
        createTime: new Date(baseTime),
        updateTime: new Date(baseTime)
      },
      {
        ...base,
        chatId: 'ip-legacy-object',
        metadata: { originIp: { raw: '139.162.20.230' } },
        createTime: new Date(baseTime - 1000),
        updateTime: new Date(baseTime - 1000)
      },
      {
        ...base,
        chatId: 'ip-public',
        metadata: { originIp: '139.162.20.230' },
        createTime: new Date(baseTime - 2000),
        updateTime: new Date(baseTime - 2000)
      },
      {
        ...base,
        chatId: 'ip-private',
        metadata: { originIp: '192.168.1.1' },
        createTime: new Date(baseTime - 3000),
        updateTime: new Date(baseTime - 3000)
      },
      {
        ...base,
        chatId: 'ip-missing',
        createTime: new Date(baseTime - 4000),
        updateTime: new Date(baseTime - 4000)
      }
    ] as any);

    const listed = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: { cookie: 'NEXT_LOCALE=zh-CN' },
        body: {
          appId: testAppId,
          dateStart: '2020-01-01',
          dateEnd: '2099-01-01'
        }
      }
    );
    expect(listed.code, String(listed.error)).toBe(200);
    expect(listed.data.list).toHaveLength(5);
    expect(
      listed.data.list.find((item) => item.chatId === 'ip-legacy-number')?.originIp
    ).toBeUndefined();
    expect(
      listed.data.list.find((item) => item.chatId === 'ip-legacy-object')?.originIp
    ).toBeUndefined();
    expect(listed.data.list.find((item) => item.chatId === 'ip-public')).toMatchObject({
      originIp: '139.162.20.230',
      region: '新加坡，新加坡'
    });

    const exportedZh = await StreamCall(exportLogs, {
      auth: authUser,
      headers: { cookie: 'NEXT_LOCALE=zh-CN' },
      body: {
        appId: testAppId,
        dateStart: '2020-01-01',
        dateEnd: '2099-01-01',
        title: 'Session,IP及属地',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.REGION]
      }
    });
    expect(exportedZh.code).toBe(200);
    const zhRows = readXlsxRows(exportedZh.buffer);
    expect(zhRows).toHaveLength(6);
    expectXlsxRows(zhRows, [
      ['ip-legacy-number', '-'],
      ['ip-legacy-object', '-'],
      ['ip-public', '新加坡，新加坡: 139.162.20.230'],
      ['ip-private', '其他: 192.168.1.1'],
      ['ip-missing', '-']
    ]);

    const exportedEn = await StreamCall(exportLogs, {
      auth: authUser,
      headers: { cookie: 'NEXT_LOCALE=en' },
      body: {
        appId: testAppId,
        dateStart: '2020-01-01',
        dateEnd: '2099-01-01',
        title: 'Session,IP & Region',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.REGION]
      }
    });
    expect(exportedEn.code).toBe(200);
    const enRows = readXlsxRows(exportedEn.buffer);
    expect(enRows).toHaveLength(6);
    expectXlsxRows(enRows, [
      ['ip-legacy-number', '-'],
      ['ip-legacy-object', '-'],
      ['ip-public', expect.stringMatching(/^Singapore, ?Singapore: 139\.162\.20\.230$/)],
      ['ip-private', 'Other: 192.168.1.1'],
      ['ip-missing', '-']
    ]);
  });

  it('exportLogs preserves feedback.dataId for both legacy and new adminFeedback records', async () => {
    const legacyChatId = `legacy-mark-chat-${Date.now()}`;
    const newChatId = `new-mark-chat-${Date.now()}`;
    const datasetId = new Types.ObjectId().toString();
    const collectionId = new Types.ObjectId().toString();
    const legacyFeedbackId = new Types.ObjectId().toString();
    const newFeedbackId = new Types.ObjectId().toString();

    await insertChatDocs([
      {
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId: legacyChatId,
        source: ChatSourceEnum.online,
        title: 'Legacy Mark Chat',
        updateTime: new Date()
      },
      {
        teamId: testTeamId,
        tmbId: testTmbId,
        sourceType: ChatSourceTypeEnum.app,
        appId: testAppId,
        chatId: newChatId,
        source: ChatSourceEnum.online,
        title: 'New Mark Chat',
        updateTime: new Date()
      }
    ]);

    await insertChatItemDocs([
      {
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        userId: new Types.ObjectId(testUserId),
        sourceType: ChatSourceTypeEnum.app,
        appId: new Types.ObjectId(testAppId),
        chatId: legacyChatId,
        dataId: 'legacy-item-1',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'legacy reply' } }],
        adminFeedback: {
          datasetId,
          dataId: legacyFeedbackId,
          q: 'legacy q',
          a: 'legacy a'
        },
        time: new Date()
      },
      {
        teamId: new Types.ObjectId(testTeamId),
        tmbId: new Types.ObjectId(testTmbId),
        userId: new Types.ObjectId(testUserId),
        sourceType: ChatSourceTypeEnum.app,
        appId: new Types.ObjectId(testAppId),
        chatId: newChatId,
        dataId: 'new-item-1',
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'new reply' } }],
        adminFeedback: {
          datasetId,
          collectionId,
          feedbackDataId: newFeedbackId,
          q: 'new q',
          a: 'new a'
        },
        time: new Date()
      }
    ]);

    const exported = await StreamCall(exportLogs, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart: '2020-01-01',
        dateEnd: '2099-01-01',
        title: 'Session,Annotated',
        sourcesMap: {},
        logKeys: [AppLogKeysEnum.SESSION_ID, AppLogKeysEnum.ANNOTATED_COUNT]
      }
    });

    expect(exported.code).toBe(200);
    const [, ...rows] = readXlsxRows(exported.buffer);
    const annotations = new Map(rows.map(([chatId, feedback]) => [chatId, JSON.parse(feedback)]));
    expect(annotations.get(legacyChatId)).toMatchObject([
      { feedback: { dataId: legacyFeedbackId } }
    ]);
    expect(annotations.get(newChatId)).toMatchObject([
      { feedback: { dataId: newFeedbackId, feedbackDataId: newFeedbackId, collectionId } }
    ]);
  });

  it('exportLogs rejects both app API keys and personal API keys, while allowing logged-in members with AppReadChatLogPerVal', async () => {
    const now = new Date();
    await insertChatDoc({
      teamId: testTeamId,
      tmbId: testTmbId,
      sourceType: ChatSourceTypeEnum.app,
      appId: testAppId,
      chatId: 'export-auth-chat-1',
      source: ChatSourceEnum.online,
      title: 'Export Auth Chat',
      updateTime: now
    });

    const openApiRepo = injectRepo(OpenApiRepoToken);
    await openApiRepo.create({
      data: {
        teamId: testTeamId,
        tmbId: testTmbId,
        type: ApiKeyTypeEnum.app,
        appId: testAppId,
        apiKey: 'export-logs-app-key'
      }
    });
    await openApiRepo.create({
      data: {
        teamId: testTeamId,
        tmbId: testTmbId,
        type: ApiKeyTypeEnum.personal,
        apiKey: 'export-logs-personal-key'
      }
    });

    const exportBody = {
      appId: testAppId,
      dateStart: '2020-01-01',
      dateEnd: '2099-01-01',
      title: 'Session',
      sourcesMap: {},
      logKeys: [AppLogKeysEnum.SESSION_ID]
    };

    const actualAuthCommon = await vi.importActual<
      typeof import('@fastgpt/service/support/permission/auth/common')
    >('@fastgpt/service/support/permission/auth/common');
    const mockParseHeaderCert = vi.mocked(parseHeaderCert);
    const originalImpl = mockParseHeaderCert.getMockImplementation();
    mockParseHeaderCert.mockImplementation(actualAuthCommon.parseHeaderCert);
    try {
      // 1. 单应用 Key 省略 appId 在入参校验阶段即被拒绝。
      const { appId: _omitted, ...bodyWithoutAppId } = exportBody;
      const missingAppIdRes = await StreamCall(exportLogs, {
        headers: { authorization: 'Bearer export-logs-app-key' },
        body: bodyWithoutAppId
      });
      expect(missingAppIdRes.error).toBeInstanceOf(ApiRequestInputParseError);

      // 2. 单应用 Key 与个人 Key 即使携带 appId，也被仅登录态校验拒绝（HTTP 401）。
      for (const apiKey of ['export-logs-app-key', 'export-logs-personal-key']) {
        const denied = await StreamCall(exportLogs, {
          headers: { authorization: `Bearer ${apiKey}` },
          body: exportBody
        });
        expect(denied.error).toBeInstanceOf(Error);
        expect(denied.error instanceof Error ? denied.error.message : undefined).toBe(
          SessionErrEnum.accessMissing
        );
        expect(processError({ error: denied.error }).httpStatus).toBe(401);
        expect(denied.buffer.length).toBe(0);
      }
    } finally {
      if (originalImpl) {
        mockParseHeaderCert.mockImplementation(originalImpl);
      }
    }

    // 3. 登录态成员：仅具 ReadRoleVal 被拒绝，具备 AppReadChatLogRoleVal 正常导出 XLSX。
    const memberUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-log-viewer-export',
        password: 'test-password'
      }
    });
    const memberTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(memberUser._id),
        name: 'Log Viewer',
        nameSortKey: buildTeamMemberNameSortKey('Log Viewer'),
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    const memberAuth = {
      userId: String(memberUser._id),
      teamId: testTeamId,
      tmbId: String(memberTmb._id),
      appId: '',
      authType: AuthUserTypeEnum.token,
      sourceName: undefined,
      apikey: '',
      isRoot: false,
      sessionId: ''
    };
    const resourcePerRepo = injectRepo(ResourcePermissionRepoToken);
    await resourcePerRepo.upsertCollaborator({
      teamId: testTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: testAppId,
      collaborator: { tmbId: String(memberTmb._id) },
      permission: ReadRoleVal
    });
    const readOnlyDenied = await StreamCall(exportLogs, {
      auth: memberAuth,
      headers: {},
      body: exportBody
    });
    expect(readOnlyDenied.error).toBe(AppErrEnum.unAuthApp);

    await resourcePerRepo.upsertCollaborator({
      teamId: testTeamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: testAppId,
      collaborator: { tmbId: String(memberTmb._id) },
      permission: AppReadChatLogRoleVal
    });
    // 4. 参数层校验与规范化：非法 appId 返回 400；大写合法 ObjectId 规范化并复用鉴权返回的 appId 正常导出。
    const invalidAppIdRes = await StreamCall(exportLogs, {
      auth: memberAuth,
      headers: {},
      body: { ...exportBody, appId: 'invalid' }
    });
    expect(invalidAppIdRes.error).toBeInstanceOf(ApiRequestInputParseError);
    expect(invalidAppIdRes.buffer.length).toBe(0);

    const allowed = await StreamCall(exportLogs, {
      auth: memberAuth,
      headers: {},
      body: { ...exportBody, appId: testAppId.toUpperCase() }
    });
    expect(allowed.code, String(allowed.error)).toBe(200);
    const rows = readXlsxRows(allowed.buffer);
    expect(rows.slice(1).map((row) => row[0])).toEqual(['export-auth-chat-1']);
  });
});
