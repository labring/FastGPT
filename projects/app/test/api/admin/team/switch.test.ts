import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as switchTeamApi from '@/pages/api/admin/team/switch';
import * as listAppsApi from '@/pages/api/core/app/list';
import * as listDatasetsApi from '@/pages/api/core/dataset/list';
import * as listMcpApi from '@/pages/api/support/mcp/list';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { AuthUserTypeEnum, ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { insertAppDoc } from '@test/utils/appFixture';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { injectRepo } from '@fastgpt/dal/db/container';
import { McpKeyRepoToken } from '@fastgpt/dal/db/repos/mcpKey/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { authApp } from '@fastgpt/service/support/permission/app/auth';
import { authDataset } from '@fastgpt/service/support/permission/dataset/auth';
import { authMcp } from '@fastgpt/service/support/permission/mcp/auth';
import { authOutLinkCrud } from '@fastgpt/service/support/permission/publish/authLink';
import { addAuditLog } from '@fastgpt/service/support/user/audit/util';
import * as sessionService from '@fastgpt/service/support/user/session';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { Call } from '@test/utils/request';

vi.mock('@fastgpt/service/support/user/session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/user/session')>()),
  getTeamSwitchSession: vi.fn(),
  rekeyUserSession: vi.fn()
}));

describe('PUT /api/admin/team/switch', () => {
  let rootUser: any;
  let rootOwnTeam: any;
  let rootOwnTmb: any;
  let tenantUser: any;
  let tenantTeam: any;
  let tenantOwnerTmb: any;

  beforeEach(async () => {
    [rootUser, tenantUser] = await injectRepo(UserRepoToken).createMany({
      items: [
        {
          username: 'root',
          password: 'rootpassword',
          status: UserStatusEnum.active
        },
        {
          username: 'tenant_user',
          password: 'userpassword',
          status: UserStatusEnum.active
        }
      ]
    });

    const teamRepo = injectRepo(TeamRepoToken);
    [rootOwnTeam, tenantTeam] = await Promise.all([
      teamRepo.create({
        data: {
          name: 'Root Default Team',
          ownerId: rootUser._id
        }
      }),
      teamRepo.create({
        data: {
          name: 'Customer Production Team',
          ownerId: tenantUser._id
        }
      })
    ]);

    [rootOwnTmb, tenantOwnerTmb] = await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(rootOwnTeam._id),
          userId: String(rootUser._id),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active,
          isSetMemberName: true
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(tenantUser._id),
          name: 'Tenant Owner',
          nameSortKey: buildTeamMemberNameSortKey('Tenant Owner'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active,
          isSetMemberName: true
        }
      ]
    });

    vi.clearAllMocks();
    const now = Date.now();
    vi.mocked(sessionService.rekeyUserSession).mockResolvedValue({
      token: `${String(rootUser._id)}:rekeyed`,
      refreshToken: `rt.${String(rootUser._id)}:stable.2.2.${'r'.repeat(43)}`,
      session: {
        sessionId: `${String(rootUser._id)}:stable`,
        serverTime: now,
        createdAt: now,
        accessExpiresAt: now + 900_000,
        refreshExpiresAt: now + 604_800_000,
        absoluteExpiresAt: now + 2_592_000_000,
        generation: 2,
        contextVersion: 2
      }
    });
  });

  it('rejects a stale root session before creating a member or changing login preference', async () => {
    vi.mocked(sessionService.getTeamSwitchSession).mockRejectedValueOnce(
      new Error(SessionErrEnum.revoked)
    );
    const userId = rootUser._id;
    const teamId = tenantTeam._id;
    const repo = injectRepo(UserRepoToken);
    const before = await repo.findLoginById({ id: userId });
    const response = await Call(switchTeamApi.default, {
      method: 'PUT',
      body: { teamId },
      auth: {
        userId,
        teamId: rootOwnTeam._id,
        tmbId: rootOwnTmb._id,
        isRoot: true,
        sessionId: 'old-root-session-id',
        appId: '',
        authType: AuthUserTypeEnum.token,
        sourceName: undefined,
        apikey: ''
      }
    });
    expect(response.error).toMatchObject({ message: SessionErrEnum.revoked });
    expect(
      await injectRepo(TeamMemberRepoToken).findIdByTeamAndUser({ teamId, userId })
    ).toBeNull();
    expect((await repo.findLoginById({ id: userId }))?.lastLoginTmbId).toBe(before?.lastLoginTmbId);
    expect(sessionService.rekeyUserSession).not.toHaveBeenCalled();
    expect(addAuditLog).not.toHaveBeenCalled();
  });

  it('switches root into any tenant team, preserves stable session identity and logs audit', async () => {
    const createSessionSpy = vi.spyOn(sessionService, 'rekeyUserSession');
    const delSessionSpy = vi.spyOn(sessionService, 'delUserSession');
    const oldSessionId = 'old-root-session-id';

    const res = await Call(switchTeamApi.default, {
      method: 'PUT',
      body: {
        teamId: String(tenantTeam._id)
      },
      headers: {
        'x-forwarded-for': '10.0.0.8'
      },
      auth: {
        userId: String(rootUser._id),
        teamId: String(rootOwnTeam._id),
        tmbId: String(rootOwnTmb._id),
        isRoot: true,
        sessionId: oldSessionId
      } as any
    });

    expect(res.code).toBe(200);
    expect(res.data.teamId).toBe(String(tenantTeam._id));
    expect(res.data.token).toContain(`${String(rootUser._id)}:`);

    // 重签当前稳定会话；root 身份由已有会话保留，不另建或删除设备记录。
    expect(createSessionSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: oldSessionId,
        teamId: String(tenantTeam._id),
        tmbId: res.data.tmbId
      })
    );
    expect(delSessionSpy).not.toHaveBeenCalled();

    const updatedRoot = await injectRepo(UserRepoToken).findLoginById({ id: rootUser._id });
    expect(updatedRoot?.lastLoginTmbId).toBe(res.data.tmbId);

    const switchedRootTmb = await injectRepo(
      TeamMemberRepoToken
    ).findActiveOrPendingLeaveSessionById({
      id: res.data.tmbId
    });
    expect(switchedRootTmb?.lastSwitchTime).toBeInstanceOf(Date);

    await vi.waitFor(() =>
      expect(addAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          tmbId: res.data.tmbId,
          teamId: String(tenantTeam._id),
          event: AdminAuditEventEnum.ADMIN_SWITCH_TEAM,
          params: expect.objectContaining({
            name: 'root',
            sourceTeamId: String(rootOwnTeam._id),
            targetTeamId: String(tenantTeam._id),
            targetTeamName: 'Customer Production Team'
          })
        })
      )
    );
  });

  it('grants switched root full visibility and owner permissions on private apps, datasets, outlinks and mcp keys', async () => {
    const switchRes = await Call(switchTeamApi.default, {
      method: 'PUT',
      body: { teamId: String(tenantTeam._id) },
      auth: {
        userId: String(rootUser._id),
        teamId: String(rootOwnTeam._id),
        tmbId: String(rootOwnTmb._id),
        isRoot: true,
        sessionId: 'root-init-session'
      } as any
    });
    expect(switchRes.code).toBe(200);

    // 租户成员创建的私有应用、私有知识库、外链与 MCP 发布记录（无 root ACL 记录）
    const privateApp = await insertAppDoc({
      teamId: tenantTeam._id,
      tmbId: tenantOwnerTmb._id,
      name: 'Private Tenant Workflow',
      type: AppTypeEnum.workflow,
      modules: []
    });
    const privateDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        tmbId: String(tenantOwnerTmb._id),
        name: 'Private Tenant Dataset',
        type: DatasetTypeEnum.dataset,
        vectorModel: 'text-embedding-3-small',
        agentModel: 'gpt-4o-mini'
      }
    });
    const tenantOutLink = await injectRepo(OutLinkRepoToken).create({
      data: {
        shareId: 'share-tenant-1',
        teamId: String(tenantTeam._id),
        tmbId: String(tenantOwnerTmb._id),
        appId: String(privateApp._id),
        name: 'Tenant Share Link',
        type: PublishChannelEnum.share
      }
    });
    const tenantMcp = await injectRepo(McpKeyRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        tmbId: String(tenantOwnerTmb._id),
        name: 'Tenant MCP Server',
        key: 'mcp-key-1',
        apps: []
      }
    });

    const switchedRootAuth = {
      userId: String(rootUser._id),
      teamId: String(tenantTeam._id),
      tmbId: switchRes.data.tmbId,
      isRoot: true,
      sessionId: switchRes.data.token
    } as any;

    const [appsRes, datasetsRes, mcpRes] = await Promise.all([
      Call(listAppsApi.default, { body: {}, auth: switchedRootAuth }),
      Call(listDatasetsApi.default, { body: {}, auth: switchedRootAuth }),
      Call(listMcpApi.default, { auth: switchedRootAuth })
    ]);

    expect(appsRes.code).toBe(200);
    expect(appsRes.data.map((a: any) => String(a._id))).toContain(String(privateApp._id));
    expect(appsRes.data[0].permission.isOwner).toBe(true);

    expect(datasetsRes.code).toBe(200);
    expect(datasetsRes.data.map((d: any) => String(d._id))).toContain(String(privateDataset._id));
    expect(datasetsRes.data[0].permission.isOwner).toBe(true);

    expect(mcpRes.code).toBe(200);
    expect(mcpRes.data.map((m: any) => String(m._id))).toContain(String(tenantMcp._id));

    const [appAuth, datasetAuth, outLinkAuth, mcpAuth] = await Promise.all([
      authApp({
        req: { auth: switchedRootAuth } as any,
        authToken: true,
        appId: String(privateApp._id),
        per: ReadPermissionVal
      }),
      authDataset({
        req: { auth: switchedRootAuth } as any,
        authToken: true,
        datasetId: String(privateDataset._id),
        per: ReadPermissionVal
      }),
      authOutLinkCrud({
        req: { auth: switchedRootAuth } as any,
        authToken: true,
        outLinkId: String(tenantOutLink._id)
      }),
      authMcp({
        req: { auth: switchedRootAuth } as any,
        authToken: true,
        mcpId: String(tenantMcp._id),
        per: ReadPermissionVal
      })
    ]);

    expect(appAuth.permission.isOwner).toBe(true);
    expect(datasetAuth.permission.isOwner).toBe(true);
    expect(outLinkAuth.app.permission.isOwner).toBe(true);
    expect(mcpAuth.permission.isOwner).toBe(true);
  });

  it('rejects non-root users and invalid HTTP methods', async () => {
    const nonRootRes = await Call(switchTeamApi.default, {
      method: 'PUT',
      body: { teamId: String(rootOwnTeam._id) },
      auth: {
        userId: String(tenantUser._id),
        teamId: String(tenantTeam._id),
        tmbId: String(tenantOwnerTmb._id),
        isRoot: false,
        sessionId: 'tenant-session'
      } as any
    });
    expect(nonRootRes.code).toBe(500);
    expect(nonRootRes.error).toBe(ERROR_ENUM.unAuthorization);

    const wrongMethodRes = await Call(switchTeamApi.default, {
      method: 'POST',
      body: { teamId: String(tenantTeam._id) },
      auth: {
        userId: String(rootUser._id),
        teamId: String(rootOwnTeam._id),
        tmbId: String(rootOwnTmb._id),
        isRoot: true,
        sessionId: 'root-session'
      } as any
    });
    expect(wrongMethodRes.code).toBe(500);
    expect(wrongMethodRes.error).toBe(CommonErrEnum.invalidParams);
  });
});
