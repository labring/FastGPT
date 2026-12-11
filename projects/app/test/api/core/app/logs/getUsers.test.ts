import { describe, expect, it, beforeEach } from 'vitest';
import * as getUsers from '@/pages/api/core/app/logs/getUsers';
import * as listApi from '@/pages/api/core/app/logs/list';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertAppChatLogDocs, updateOneAppChatLogDoc } from '@test/utils/appChatLogFixture';
import { insertChatDoc } from '@test/utils/chatFixture';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { Call } from '@test/utils/request';
import type {
  GetLogUsersBody,
  GetLogUsersResponse,
  getAppChatLogsBody,
  getAppChatLogsResponseType
} from '@fastgpt/global/openapi/core/app/log/api';
import { ChatSourceEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

type EmptyQuery = Record<string, never>;
type TestChatLog = {
  chatId: string;
  userId: string;
  source: ChatSourceEnum;
};

describe('getUsers API', () => {
  let testAppId: string;
  let testTeamId: string;
  let testTmbId: string;
  let testUserId: string;
  let authUser: any;

  const createAppChatLogs = (logs: TestChatLog[], updateTime: Date) =>
    insertAppChatLogDocs(
      logs.map((log) => ({
        ...log,
        appId: testAppId,
        teamId: testTeamId,
        createTime: updateTime,
        updateTime
      }))
    );

  beforeEach(async () => {
    // Create test user
    const user = await injectRepo(UserRepoToken).create({
      data: {
        username: 'test-user-logs',
        password: 'test-password'
      }
    });
    testUserId = String(user._id);

    // Create test team
    const team = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Test Team Logs',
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
        name: 'Test Member Logs',
        nameSortKey: buildTeamMemberNameSortKey('Test Member Logs'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    testTmbId = String(teamMember._id);

    // Create a test app
    const app = await insertAppDoc({
      name: 'Test App Logs',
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

  it('should return empty list when no chats exist', async () => {
    const now = new Date();
    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = now.toISOString();

    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toHaveLength(0);
  });

  it('should return users with chat counts', async () => {
    const now = new Date();

    // Create chats with different users
    await createAppChatLogs(
      [
        {
          chatId: 'chat-1',
          userId: testTmbId,
          source: ChatSourceEnum.online
        },
        {
          chatId: 'chat-2',
          userId: testTmbId,
          source: ChatSourceEnum.online
        },
        {
          chatId: 'chat-3',
          userId: 'external-user-1',
          source: ChatSourceEnum.share
        }
      ],
      now
    );

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list.length).toBeGreaterThan(0);

    // Check tmbId user has count 2
    const tmbUser = res.data.list.find((u) => u.tmbId === testTmbId);
    expect(tmbUser).toBeDefined();
    expect(tmbUser?.count).toBe(2);

    // Check outLinkUid user
    const outLinkUser = res.data.list.find((u) => u.outLinkUid === 'external-user-1');
    expect(outLinkUser).toBeDefined();
    expect(outLinkUser?.count).toBe(1);
  });

  it('returns a protected share visitor as an out-link filter that finds their chat', async () => {
    const visitor = await injectRepo(UserRepoToken).create({
      data: {
        username: 'protected-share-visitor',
        password: 'test-password'
      }
    });
    const visitorMember = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(visitor._id),
        name: 'Protected Share Visitor',
        nameSortKey: buildTeamMemberNameSortKey('Protected Share Visitor'),
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });
    const visitorTmbId = String(visitorMember._id);
    const now = new Date();
    await createAppChatLogs(
      [
        {
          chatId: 'protected-share-chat',
          userId: visitorTmbId,
          source: ChatSourceEnum.share
        }
      ],
      now
    );
    await insertChatDoc({
      chatId: 'protected-share-chat',
      appId: testAppId,
      teamId: testTeamId,
      tmbId: testTmbId,
      outLinkUid: visitorTmbId,
      sourceType: ChatSourceTypeEnum.app,
      source: ChatSourceEnum.share,
      updateTime: now,
      title: 'Protected share chat'
    });
    const dateStart = new Date(now.getTime() - 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    const users = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: { appId: testAppId, dateStart, dateEnd }
    });

    expect(users.code).toBe(200);
    const shareVisitor = users.data.list.find((item) => item.outLinkUid === visitorTmbId);
    expect(shareVisitor).toMatchObject({ tmbId: null, name: 'Protected Share Visitor' });

    const logs = await Call<getAppChatLogsBody, EmptyQuery, getAppChatLogsResponseType>(
      listApi.default,
      {
        auth: authUser,
        headers: { cookie: 'NEXT_LOCALE=zh-CN' },
        body: {
          appId: testAppId,
          dateStart,
          dateEnd,
          outLinkUids: [visitorTmbId]
        }
      }
    );

    expect(logs.code).toBe(200);
    expect(logs.data.list).toEqual(
      expect.arrayContaining([expect.objectContaining({ chatId: 'protected-share-chat' })])
    );
  });

  it('does not resolve an out-link UID to a member from another team', async () => {
    const foreignUser = await injectRepo(UserRepoToken).create({
      data: {
        username: 'foreign-user-logs',
        password: 'test-password'
      }
    });
    const foreignTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Foreign Team Logs',
        ownerId: foreignUser._id,
        avatar: 'foreign-avatar',
        createTime: new Date(),
        balance: 0
      }
    });
    const foreignMember = await injectRepo(TeamMemberRepoToken).create({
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
    const now = new Date();
    const foreignTmbId = String(foreignMember._id);
    await createAppChatLogs(
      [{ chatId: 'foreign-member-chat', userId: foreignTmbId, source: ChatSourceEnum.share }],
      now
    );

    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart: new Date(now.getTime() - 1000).toISOString(),
        dateEnd: new Date(now.getTime() + 1000).toISOString()
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.list).toContainEqual(
      expect.objectContaining({
        outLinkUid: foreignTmbId,
        name: foreignTmbId
      })
    );
  });

  it('should filter users by searchKey', async () => {
    const now = new Date();

    // Create another team member
    const user2 = await injectRepo(UserRepoToken).create({
      data: {
        username: 'john-doe',
        password: 'test-password'
      }
    });
    const teamMember2 = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: testTeamId,
        userId: String(user2._id),
        name: 'John Doe',
        nameSortKey: buildTeamMemberNameSortKey('John Doe'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        createTime: new Date()
      }
    });

    // Create chats
    await createAppChatLogs(
      [
        {
          chatId: 'chat-search-1',
          userId: String(teamMember2._id),
          source: ChatSourceEnum.online
        },
        {
          chatId: 'chat-search-2',
          userId: 'alice-user',
          source: ChatSourceEnum.share
        }
      ],
      now
    );

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    // Search for "John"
    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd,
        searchKey: 'John'
      }
    });

    expect(res.code).toBe(200);
    // Should find John Doe
    const johnUser = res.data.list.find((u) => u.name === 'John Doe');
    expect(johnUser).toBeDefined();

    // Search for "alice"
    const res2 = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd,
        searchKey: 'alice'
      }
    });

    expect(res2.code).toBe(200);
    const aliceUser = res2.data.list.find((u) => u.outLinkUid === 'alice-user');
    expect(aliceUser).toBeDefined();
  });

  it('should sort users by chat count descending', async () => {
    const now = new Date();

    // Create chats with different frequencies
    await createAppChatLogs(
      [
        // User A: 3 chats
        {
          chatId: 'sort-1',
          userId: 'user-a',
          source: ChatSourceEnum.share
        },
        {
          chatId: 'sort-2',
          userId: 'user-a',
          source: ChatSourceEnum.share
        },
        {
          chatId: 'sort-3',
          userId: 'user-a',
          source: ChatSourceEnum.share
        },
        // User B: 1 chat
        {
          chatId: 'sort-4',
          userId: 'user-b',
          source: ChatSourceEnum.share
        }
      ],
      now
    );

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd
      }
    });

    expect(res.code).toBe(200);
    // First user should have the highest count
    const userA = res.data.list.find((u) => u.outLinkUid === 'user-a');
    const userB = res.data.list.find((u) => u.outLinkUid === 'user-b');

    expect(userA).toBeDefined();
    expect(userB).toBeDefined();
    expect(userA!.count).toBeGreaterThan(userB!.count);
  });

  it('should filter users by sources', async () => {
    const now = new Date();

    // Create chats with different sources
    await createAppChatLogs(
      [
        {
          chatId: 'source-1',
          userId: 'online-user',
          source: ChatSourceEnum.online
        },
        {
          chatId: 'source-2',
          userId: 'share-user',
          source: ChatSourceEnum.share
        },
        {
          chatId: 'source-3',
          userId: 'api-user',
          source: ChatSourceEnum.api
        }
      ],
      now
    );

    const dateStart = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const dateEnd = new Date(now.getTime() + 1000).toISOString();

    // Filter by 'share' source only
    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd,
        sources: ['share']
      }
    });

    expect(res.code).toBe(200);
    // Should only find share-user
    const shareUser = res.data.list.find((u) => u.outLinkUid === 'share-user');
    expect(shareUser).toBeDefined();

    // Should not find online-user or api-user
    const onlineUser = res.data.list.find((u) => u.outLinkUid === 'online-user');
    const apiUser = res.data.list.find((u) => u.outLinkUid === 'api-user');
    expect(onlineUser).toBeUndefined();
    expect(apiUser).toBeUndefined();

    // Filter by multiple sources
    const res2 = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart,
        dateEnd,
        sources: ['online', 'api']
      }
    });

    expect(res2.code).toBe(200);
    // Should find online-user and api-user
    const onlineUser2 = res2.data.list.find((u) => u.outLinkUid === 'online-user');
    const apiUser2 = res2.data.list.find((u) => u.outLinkUid === 'api-user');
    expect(onlineUser2).toBeDefined();
    expect(apiUser2).toBeDefined();

    // Should not find share-user
    const shareUser2 = res2.data.list.find((u) => u.outLinkUid === 'share-user');
    expect(shareUser2).toBeUndefined();

    // Preserves published v4.18.1 string[] contract for sources: mixed known + future channel passes validation and matches known source
    const resMixed = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(
      getUsers.default,
      {
        auth: authUser,
        body: {
          appId: testAppId,
          dateStart,
          dateEnd,
          sources: ['online', 'future_channel']
        }
      }
    );
    expect(resMixed.code).toBe(200);
    expect(resMixed.data.list.map((u) => u.outLinkUid)).toEqual(['online-user']);
  });

  it('should paginate users and search beyond the first 100 users', async () => {
    const now = new Date();
    const logs = Array.from({ length: 101 }, (_, index) => {
      const userId = `bulk-user-${String(index).padStart(3, '0')}`;
      return [
        {
          chatId: `bulk-${index}-1`,
          userId,
          source: ChatSourceEnum.share
        },
        {
          chatId: `bulk-${index}-2`,
          userId,
          source: ChatSourceEnum.share
        }
      ];
    }).flat();
    logs.push({
      chatId: 'search-target',
      userId: 'search-target-user',
      source: ChatSourceEnum.share
    });
    await createAppChatLogs(logs, now);

    const page1 = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart: new Date(now.getTime() - 1000).toISOString(),
        dateEnd: new Date(now.getTime() + 1000).toISOString(),
        pageSize: 1,
        offset: 0
      }
    });
    expect(page1.code).toBe(200);
    expect(page1.data.total).toBe(102);
    expect(page1.data.list).toHaveLength(1);

    const page2 = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart: new Date(now.getTime() - 1000).toISOString(),
        dateEnd: new Date(now.getTime() + 1000).toISOString(),
        pageSize: 1,
        offset: 1
      }
    });
    expect(page2.code).toBe(200);
    expect(page2.data.total).toBe(102);
    expect(page2.data.list).toHaveLength(1);
    expect(page2.data.list[0].outLinkUid).not.toBe(page1.data.list[0].outLinkUid);

    const searched = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(
      getUsers.default,
      {
        auth: authUser,
        body: {
          appId: testAppId,
          dateStart: new Date(now.getTime() - 1000).toISOString(),
          dateEnd: new Date(now.getTime() + 1000).toISOString(),
          searchKey: 'search-target-user',
          pageSize: 1,
          offset: 0
        }
      }
    );
    expect(searched.code).toBe(200);
    expect(searched.data.total).toBe(1);
    expect(searched.data.list[0].outLinkUid).toBe('search-target-user');
  });

  it('includes records with malformed array publishSource.type when filtering unknown source so list matches total', async () => {
    const now = new Date();
    await createAppChatLogs(
      [
        {
          chatId: 'malformed-array-source',
          userId: 'malformed-source-user',
          source: ChatSourceEnum.api
        }
      ],
      now
    );
    await updateOneAppChatLogDoc(
      { appId: testAppId, chatId: 'malformed-array-source' },
      { $set: { 'publishSource.type': ['api'] } }
    );

    const res = await Call<GetLogUsersBody, EmptyQuery, GetLogUsersResponse>(getUsers.default, {
      auth: authUser,
      body: {
        appId: testAppId,
        dateStart: new Date(now.getTime() - 1000).toISOString(),
        dateEnd: new Date(now.getTime() + 1000).toISOString(),
        sources: [ChatSourceEnum.unknown]
      }
    });

    expect(res.code).toBe(200);
    expect(res.data.total).toBe(1);
    expect(res.data.list).toHaveLength(1);
    expect(res.data.list[0]).toMatchObject({
      outLinkUid: 'malformed-source-user',
      count: 1
    });
  });
});
