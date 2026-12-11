import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as listTeamsApi from '@/pages/api/admin/team/list';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AdminTeamSelectorRepoToken } from '@fastgpt/dal/db/repos/adminTeamSelector/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { Call } from '@test/utils/request';

describe('GET /api/admin/team/list', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  let rootUser: any;
  let normalUser: any;
  let rootTeam: any;
  let alphaTeam: any;
  let betaTeam: any;
  let normalTmb: any;

  beforeEach(async () => {
    [rootUser, normalUser] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password', status: UserStatusEnum.active },
        { username: 'bob', password: 'password', status: UserStatusEnum.active }
      ]
    });

    rootTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Root Base Team',
        ownerId: rootUser._id,
        createTime: new Date('2025-01-01T00:00:00Z')
      }
    });
    alphaTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Alpha [Prod] Team',
        ownerId: normalUser._id,
        createTime: new Date('2026-01-01T00:00:00Z')
      }
    });
    betaTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Beta Staging Team',
        ownerId: normalUser._id,
        createTime: new Date('2026-06-01T00:00:00Z')
      }
    });
    await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Deleted Legacy Team',
        ownerId: normalUser._id,
        deleteTime: new Date()
      }
    });

    normalTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(alphaTeam._id),
        userId: String(normalUser._id),
        name: 'Bob',
        nameSortKey: buildTeamMemberNameSortKey('Bob'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
  });

  it('paginates all active teams without duplicates or skips while pinning current team first', async () => {
    const rootAuth = {
      userId: String(rootUser._id),
      teamId: String(rootTeam._id),
      tmbId: String(normalTmb._id),
      isRoot: true,
      sessionId: 'root-session'
    } as any;

    const allRes = await Call(listTeamsApi.default, {
      method: 'GET',
      query: {},
      auth: rootAuth
    });
    expect(allRes.code).toBe(200);
    expect(allRes.data.total).toBe(3);
    expect(
      allRes.data.list.map((t: any) => ({ teamName: t.teamName, isOwner: t.isOwner }))
    ).toEqual([
      { teamName: 'Root Base Team', isOwner: true },
      { teamName: 'Beta Staging Team', isOwner: false },
      { teamName: 'Alpha [Prod] Team', isOwner: false }
    ]);

    // 分页滚动：pageSize=1 连续按 offset=0,1,2 拉取全部 3 页，当前所在团队置顶且无遗漏、无重复；
    // 同时传入有效 offset 与无效 pageNum 时应忽略 pageNum 而非返回 400
    const page1 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '0', pageSize: '1', pageNum: '0' } as any,
      auth: rootAuth
    });
    const page2 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '1', pageSize: '1', pageNum: 'invalid' } as any,
      auth: rootAuth
    });
    const page3 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { pageNum: '3', pageSize: '1' },
      auth: rootAuth
    });
    expect(page1.data.total).toBe(3);
    expect(page1.data.list.map((t: any) => t.teamId)).toEqual([String(rootTeam._id)]);
    expect(page2.data.list.map((t: any) => t.teamId)).toEqual([String(betaTeam._id)]);
    expect(page3.data.list.map((t: any) => t.teamId)).toEqual([String(alphaTeam._id)]);

    // 即使切换到其他团队，自己作为 Owner 的团队仍然置顶，当前所在团队紧随其后
    const switchedAuth = {
      ...rootAuth,
      teamId: String(alphaTeam._id)
    };
    const switchedRes = await Call(listTeamsApi.default, {
      method: 'GET',
      query: {},
      auth: switchedAuth
    });
    expect(switchedRes.code).toBe(200);
    expect(
      switchedRes.data.list.map((t: any) => ({ teamName: t.teamName, isOwner: t.isOwner }))
    ).toEqual([
      { teamName: 'Root Base Team', isOwner: true },
      { teamName: 'Alpha [Prod] Team', isOwner: false },
      { teamName: 'Beta Staging Team', isOwner: false }
    ]);

    const searchRes = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { search: '[Prod]' },
      auth: rootAuth
    });
    expect(searchRes.code).toBe(200);
    expect(searchRes.data.total).toBe(1);
    expect(searchRes.data.list).toHaveLength(1);
    expect(searchRes.data.list[0].teamId).toBe(String(alphaTeam._id));
    expect(searchRes.data.list[0].isOwner).toBe(false);

    // 搜索关键词同时命中自有团队与非自有团队时，自有团队仍置顶
    const searchTeamRes = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { search: 'Team' },
      auth: rootAuth
    });
    expect(searchTeamRes.code).toBe(200);
    expect(
      searchTeamRes.data.list.map((t: any) => ({ teamName: t.teamName, isOwner: t.isOwner }))
    ).toEqual([
      { teamName: 'Root Base Team', isOwner: true },
      { teamName: 'Beta Staging Team', isOwner: false },
      { teamName: 'Alpha [Prod] Team', isOwner: false }
    ]);

    // 最近切过的非自有团队应排在未切过的团队之前（即使后者 createTime 更晚），且不影响分页边界
    const gammaTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'Gamma New Team',
        ownerId: normalUser._id,
        createTime: new Date('2026-08-01T00:00:00Z')
      }
    });
    await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(alphaTeam._id),
          userId: String(rootUser._id),
          name: 'root',
          nameSortKey: buildTeamMemberNameSortKey('root'),
          status: TeamMemberStatusEnum.active,
          lastSwitchTime: new Date('2026-04-17T09:00:00Z')
        },
        {
          teamId: String(betaTeam._id),
          userId: String(rootUser._id),
          name: 'root',
          nameSortKey: buildTeamMemberNameSortKey('root'),
          status: TeamMemberStatusEnum.active,
          lastSwitchTime: new Date('2026-04-17T08:00:00Z')
        }
      ]
    });

    const recentRes = await Call(listTeamsApi.default, {
      method: 'GET',
      query: {},
      auth: rootAuth
    });
    expect(recentRes.code).toBe(200);
    expect(recentRes.data.total).toBe(4);
    expect(recentRes.data.list.map((t: any) => t.teamName)).toEqual([
      'Root Base Team',
      'Alpha [Prod] Team',
      'Beta Staging Team',
      'Gamma New Team'
    ]);

    const recentPage2 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '2', pageSize: '2' },
      auth: rootAuth
    });
    expect(recentPage2.data.list.map((t: any) => String(t.teamId))).toEqual([
      String(betaTeam._id),
      String(gammaTeam._id)
    ]);
  });

  it('paginates visited and unvisited segments in DB without loading full visited history into Node.js', async () => {
    const visitedTeams = await Promise.all(
      Array.from({ length: 15 }, (_, index) =>
        injectRepo(TeamRepoToken).create({
          data: {
            name: `Visited Team ${String(index).padStart(2, '0')}`,
            ownerId: normalUser._id,
            createTime: new Date(`2026-01-${String(index + 1).padStart(2, '0')}T00:00:00Z`)
          }
        })
      )
    );
    await injectRepo(TeamMemberRepoToken).createMany({
      items: visitedTeams.map((team, index) => ({
        teamId: String(team._id),
        userId: String(rootUser._id),
        name: 'root',
        nameSortKey: buildTeamMemberNameSortKey('root'),
        status:
          index === 0
            ? TeamMemberStatusEnum.leave
            : index === 1
              ? TeamMemberStatusEnum.pendingLeave
              : TeamMemberStatusEnum.active,
        lastSwitchTime: new Date(`2026-05-${String(index + 1).padStart(2, '0')}T00:00:00Z`)
      }))
    });

    const rootAuth = {
      userId: String(rootUser._id),
      teamId: String(betaTeam._id),
      tmbId: String(normalTmb._id),
      isRoot: true,
      sessionId: 'root-session'
    } as any;

    injectRepo(AdminTeamSelectorRepoToken);
    const selectorModel = connectionMongo.connection.models.dal_admin_team_selector_view;
    const aggregateSpy = vi.spyOn(selectorModel, 'aggregate');
    const pageSize1Res = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '2', pageSize: '1' },
      auth: rootAuth
    });
    expect(pageSize1Res.code).toBe(200);
    expect(pageSize1Res.data.total).toBe(18);
    expect(pageSize1Res.data.list).toHaveLength(1);
    expect(pageSize1Res.data.list[0].teamName).toBe('Visited Team 14');
    const visitedFacetResults = await aggregateSpy.mock.results[0].value;
    expect(visitedFacetResults[0].list).toHaveLength(1);
    aggregateSpy.mockRestore();

    // 逐页拉取全部分段（owned -> current -> visited 14..1 -> unvisited beta/alpha/Visited 00 按 createTime desc）
    const collectedIds: string[] = [];
    for (let offset = 0; offset < 18; offset += 4) {
      const res = await Call(listTeamsApi.default, {
        method: 'GET',
        query: { offset: String(offset), pageSize: '4' },
        auth: rootAuth
      });
      expect(res.code).toBe(200);
      expect(res.data.total).toBe(18);
      collectedIds.push(...res.data.list.map((item: any) => item.teamId));
    }
    expect(collectedIds).toHaveLength(18);
    expect(new Set(collectedIds).size).toBe(18);
    expect(collectedIds.slice(0, 3)).toEqual([
      String(rootTeam._id),
      String(betaTeam._id),
      String(visitedTeams[14]._id)
    ]);
    // leave 与 pendingLeave 状态的成员记录均不进入最近切换置顶段，回到剩余团队按 createTime 倒序
    expect(collectedIds.indexOf(String(visitedTeams[0]._id))).toBeGreaterThan(
      collectedIds.indexOf(String(visitedTeams[2]._id))
    );
    expect(collectedIds.indexOf(String(visitedTeams[1]._id))).toBeGreaterThan(
      collectedIds.indexOf(String(visitedTeams[2]._id))
    );
  });

  it('paginates across >200 switched teams without skipping record 201 at pageSize=201', async () => {
    const totalSwitched = 205;
    const baseTimeMs = Date.parse('2026-01-01T00:00:00.000Z');
    const switchedTeams = await Promise.all(
      Array.from({ length: totalSwitched }, (_, index) =>
        injectRepo(TeamRepoToken).create({
          data: {
            name: `BulkSwitched ${String(index).padStart(3, '0')}`,
            ownerId: normalUser._id,
            createTime: new Date(baseTimeMs + index * 1000)
          }
        })
      )
    );
    const unvisitedTeam = await injectRepo(TeamRepoToken).create({
      data: {
        name: 'BulkSwitched Unvisited',
        ownerId: normalUser._id,
        createTime: new Date(baseTimeMs - 1000)
      }
    });

    await injectRepo(TeamMemberRepoToken).createMany({
      items: switchedTeams.map((team, index) => ({
        teamId: String(team._id),
        userId: String(rootUser._id),
        name: 'root',
        nameSortKey: buildTeamMemberNameSortKey('root'),
        status: TeamMemberStatusEnum.active,
        lastSwitchTime: new Date(baseTimeMs + (index + 1) * 60_000)
      }))
    });

    const rootAuth = {
      userId: String(rootUser._id),
      teamId: String(rootTeam._id),
      tmbId: String(normalTmb._id),
      isRoot: true,
      sessionId: 'root-session'
    } as any;

    // search='BulkSwitched' 过滤自有 rootTeam，使 visitedLimit 精确等于 pageSize=201
    const page1 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '0', pageSize: '201', search: 'BulkSwitched' },
      auth: rootAuth
    });
    expect(page1.code).toBe(200);
    expect(page1.data.total).toBe(totalSwitched + 1);
    expect(page1.data.list).toHaveLength(201);

    const page2 = await Call(listTeamsApi.default, {
      method: 'GET',
      query: { offset: '201', pageSize: '201', search: 'BulkSwitched' },
      auth: rootAuth
    });
    expect(page2.code).toBe(200);
    expect(page2.data.total).toBe(totalSwitched + 1);
    expect(page2.data.list).toHaveLength(5);

    const expectedOrderIds = [
      ...switchedTeams.map((t) => String(t._id)).reverse(),
      String(unvisitedTeam._id)
    ];
    const collectedIds = [...page1.data.list, ...page2.data.list].map((item: any) =>
      String(item.teamId)
    );
    expect(collectedIds).toEqual(expectedOrderIds);
    expect(new Set(collectedIds).size).toBe(totalSwitched + 1);
  });

  it('rejects non-root callers and non-GET methods', async () => {
    const forbidden = await Call(listTeamsApi.default, {
      method: 'GET',
      query: {},
      auth: {
        userId: String(normalUser._id),
        teamId: String(alphaTeam._id),
        tmbId: String(normalTmb._id),
        isRoot: false,
        sessionId: 'bob-session'
      } as any
    });
    expect(forbidden.code).toBe(500);
    expect(forbidden.error).toBe(ERROR_ENUM.unAuthorization);

    const wrongMethod = await Call(listTeamsApi.default, {
      method: 'POST',
      query: {},
      auth: {
        userId: String(rootUser._id),
        teamId: String(rootTeam._id),
        tmbId: String(normalTmb._id),
        isRoot: true,
        sessionId: 'root-session'
      } as any
    });
    expect(wrongMethod.code).toBe(500);
    expect(wrongMethod.error).toBe(CommonErrEnum.invalidParams);
  });
});
