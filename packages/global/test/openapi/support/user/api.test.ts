import { describe, expect, it } from 'vitest';
import { XLSX_CONTENT_TYPE } from '@fastgpt/global/common/file/constants';
import { openAPIDocument } from '@fastgpt/global/openapi/provider/devapi';
import { UpdateContactResponseSchema } from '@fastgpt/global/openapi/support/user/account/update/api';
import { DevApiTagsMap } from '@fastgpt/global/openapi/tag';
import {
  AuditListBodySchema,
  AuditListResponseSchema
} from '@fastgpt/global/openapi/support/user/team/audit/api';
import {
  GetUnreadInformResponseSchema,
  GetUserInformListBodySchema,
  GetUserInformListResponseSchema,
  ReadInformQuerySchema
} from '@fastgpt/global/openapi/support/user/inform/api';
import {
  GetTeamListQuerySchema,
  GetTeamListResponseSchema,
  SearchMembersOrgsGroupsQuerySchema,
  SearchMembersOrgsGroupsResponseSchema,
  SwitchTeamBodySchema,
  SwitchTeamResponseSchema,
  TeamChangeOwnerBodySchema,
  TeamChangeOwnerResponseSchema,
  UpdateNotificationAccountBodySchema,
  UpdateNotificationAccountResponseSchema,
  UserSyncBodySchema,
  UserSyncResponseSchema
} from '@fastgpt/global/openapi/support/user/team/api';
import {
  DeleteTeamMemberQuerySchema,
  ForbidTeamMemberBodySchema,
  LeaveTeamQuerySchema,
  ListTeamMembersBodySchema,
  ListTeamMembersResponseSchema,
  RestoreTeamMemberBodySchema,
  UpdateTeamMemberNameBodySchema,
  UpdateTeamMemberNameByManagerBodySchema
} from '@fastgpt/global/openapi/support/user/team/member/api';
import {
  DeleteTeamCollaboratorQuerySchema,
  UpdateTeamCollaboratorBodySchema,
  UpdateTeamCollaboratorOneBodySchema
} from '@fastgpt/global/openapi/support/user/team/collaborator/api';
import { UpdateAppCollaboratorBodySchema } from '@fastgpt/global/openapi/support/permission/api';
import { CollaboratorUpdateListSchema } from '@fastgpt/global/support/permission/collaborator.schema';
import {
  AcceptInvitationWithMemberNameBodySchema,
  CreateInvitationLinkBodySchema,
  GetInvitationLinkInfoResponseSchema,
  GetInvitationLinkListResponseSchema
} from '@fastgpt/global/openapi/support/user/team/invitationLink/api';
import { ReferencedAppsResponseSchema } from '@fastgpt/global/core/app/type';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ListSkillsResponseSchema } from '@fastgpt/global/openapi/core/ai/skill/api';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { GetUsageResponseSchema } from '@fastgpt/global/openapi/support/wallet/usage/api';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { AuditEventEnum, TeamAuditEventList } from '@fastgpt/global/support/user/audit/constants';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import { InformLevelEnum } from '@fastgpt/global/support/user/inform/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';

const objectId = '68ad85a7463006c963799a05';
const secondObjectId = '68ad85a7463006c963799a06';
const thirdObjectId = '68ad85a7463006c963799a07';

describe('support user OpenAPI contracts', () => {
  it.each([
    {
      path: '/proApi/support/user/account/updateContact',
      response: UpdateContactResponseSchema,
      field: 'contact',
      example: 'user@example.com'
    },
    {
      path: '/proApi/support/user/team/updateNotificationAccount',
      response: UpdateNotificationAccountResponseSchema,
      field: 'notificationAccount',
      example: 'team@example.com'
    }
  ])('documents the empty and opt-in responses for $path', ({ path, response, field, example }) => {
    // jsonRes 将未请求更新结果时的 undefined 序列化为 null。
    expect(response.parse(undefined)).toBeUndefined();
    expect(response.parse(null)).toBeNull();
    expect(response.parse({ [field]: '' })).toEqual({ [field]: '' });
    expect(response.safeParse({}).success).toBe(false);
    const put = openAPIDocument.paths?.[path]?.put;
    for (const branch of [0, 1]) {
      expect(put?.requestBody).toHaveProperty(
        [
          'content',
          'application/json',
          'schema',
          'anyOf',
          branch,
          'properties',
          'returnChanges',
          'example'
        ],
        true
      );
    }
    expect(put?.responses?.[200]?.content?.['application/json']?.schema).toMatchObject({
      anyOf: [
        {
          type: 'object',
          required: [field],
          properties: { contact: { example }, notificationAccount: { example } }
        },
        { type: 'null' }
      ]
    });
  });

  it('registers all requested Pro user routes', () => {
    expect(openAPIDocument.paths?.['/proApi/support/user/team/audit/list']?.post).toBeDefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/audit/export']?.get?.responses?.[200]
        ?.content?.['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']?.schema
    ).toMatchObject({ type: 'string', format: 'binary' });
    expect(openAPIDocument.paths?.['/proApi/support/user/inform/list']?.post).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/inform/countUnread']?.get).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/inform/read']?.get).toBeDefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/searchMembersOrgsGroups']?.get
    ).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/team/search']).toBeUndefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/team/sync']?.post).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/team/list']?.get).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/team/switch']?.put).toBeDefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/team/changeOwner']?.put).toBeDefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/collaborator/delete']?.delete?.tags
    ).toEqual([DevApiTagsMap.teamPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/collaborator/list']?.get?.tags
    ).toEqual([DevApiTagsMap.teamPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/collaborator/update']?.post?.tags
    ).toEqual([DevApiTagsMap.teamPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/collaborator/updateOne']?.put?.tags
    ).toEqual([DevApiTagsMap.teamPermission]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/acceptWithMemberName']?.post
        ?.tags
    ).toEqual([DevApiTagsMap.teamInvitationLink]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/accept']
    ).toBeUndefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/create']?.post?.tags
    ).toEqual([DevApiTagsMap.teamInvitationLink]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/forbid']?.put?.tags
    ).toEqual([DevApiTagsMap.teamInvitationLink]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/info']?.get?.tags
    ).toEqual([DevApiTagsMap.teamInvitationLink]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/list']?.get?.tags
    ).toEqual([DevApiTagsMap.teamInvitationLink]);
    expect(openAPIDocument.paths?.['/proApi/support/user/team/member/count']?.get?.tags).toEqual([
      DevApiTagsMap.teamMember
    ]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/delete']?.delete?.tags
    ).toEqual([DevApiTagsMap.teamMember]);
    expect(openAPIDocument.paths?.['/proApi/support/user/team/member/forbid']?.post?.tags).toEqual([
      DevApiTagsMap.teamMember
    ]);
    const memberExport = openAPIDocument.paths?.['/proApi/support/user/team/member/export']?.get;
    expect(memberExport?.tags).toEqual([DevApiTagsMap.teamMember]);
    expect(memberExport?.responses?.[200]?.content?.[XLSX_CONTENT_TYPE]?.schema).toMatchObject({
      type: 'string',
      format: 'binary'
    });
    expect(openAPIDocument.paths?.['/proApi/support/user/team/member/leave']?.delete?.tags).toEqual(
      [DevApiTagsMap.teamMember]
    );
    expect(openAPIDocument.paths?.['/proApi/support/user/team/member/list']?.post?.tags).toEqual([
      DevApiTagsMap.teamMember
    ]);
    expect(openAPIDocument.paths?.['/proApi/support/user/team/member/restore']?.post?.tags).toEqual(
      [DevApiTagsMap.teamMember]
    );
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/updateInvite']?.put?.tags
    ).toEqual([DevApiTagsMap.teamMember]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/updateName']?.put?.tags
    ).toEqual([DevApiTagsMap.teamMember]);
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/updateNameByManager']?.put?.tags
    ).toEqual([DevApiTagsMap.teamMember]);
    expect(openAPIDocument.paths?.['/proApi/support/user/search']).toBeUndefined();
    expect(openAPIDocument.paths?.['/proApi/support/user/sync']).toBeUndefined();

    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/collaborator/list']?.get?.parameters
    ).toBeUndefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/invitationLink/list']?.get?.parameters
    ).toBeUndefined();
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/leave']?.delete?.requestBody
    ).toBeUndefined();
  });

  it('accepts every dataset audit event in filter and response', () => {
    // 配置/标签事件与 upstream 已合入的训练事件共用团队审计合同；每个事件都必须能通过筛选和响应校验。
    const datasetEvents = Object.values(DatasetAuditEventEnum);

    expect(TeamAuditEventList).toEqual(expect.arrayContaining(datasetEvents));

    expect(
      AuditListBodySchema.parse({
        dateStart: '2026-01-01T00:00:00.000Z',
        dateEnd: '2026-01-07T23:59:59.999Z',
        events: datasetEvents
      }).events
    ).toEqual(datasetEvents);

    for (const event of datasetEvents) {
      const parsed = AuditListResponseSchema.parse({
        total: 1,
        list: [
          {
            _id: objectId,
            sourceMember: {
              name: '张三',
              avatar: null,
              status: TeamMemberStatusEnum.active
            },
            event,
            timestamp: '2026-01-02T00:00:00.000Z',
            metadata: { name: '张三' }
          }
        ]
      });
      expect(parsed.list[0].event).toBe(event);
    }
  });

  it('parses audit filters and responses', () => {
    expect(
      AuditListBodySchema.parse({
        dateStart: '2026-01-01T00:00:00.000Z',
        dateEnd: '2026-01-07T23:59:59.999Z',
        pageSize: '20',
        pageNum: '1',
        tmbIds: [objectId],
        events: [AuditEventEnum.UPDATE_APP_INFO]
      })
    ).toMatchObject({
      pageSize: 20,
      pageNum: 1,
      tmbIds: [objectId]
    });

    expect(
      AuditListResponseSchema.parse({
        total: 1,
        list: [
          {
            _id: objectId,
            sourceMember: {
              name: '张三',
              avatar: null,
              status: TeamMemberStatusEnum.active
            },
            event: AuditEventEnum.UPDATE_APP_INFO,
            timestamp: '2026-01-02T00:00:00.000Z',
            metadata: { name: '张三' }
          }
        ]
      }).total
    ).toBe(1);

    expect(
      AuditListResponseSchema.parse({
        total: 1,
        list: [
          {
            _id: objectId,
            sourceMember: {
              name: '张三',
              avatar: null,
              status: TeamMemberStatusEnum.active
            },
            event: AuditEventEnum.ACCOUNT_CANCELLATION_FINALIZE,
            timestamp: '2026-01-02T00:00:00.000Z',
            metadata: {
              requestedAt: new Date('2026-01-01T10:00:00.000Z'),
              scheduledCancelAt: new Date('2026-01-16T16:00:00.000Z'),
              finalizedAt: new Date('2026-01-17T00:00:00.000Z')
            }
          }
        ]
      })
    ).toMatchObject({
      list: [
        {
          metadata: {
            requestedAt: '2026-01-01T10:00:00.000Z',
            scheduledCancelAt: '2026-01-16T16:00:00.000Z',
            finalizedAt: '2026-01-17T00:00:00.000Z'
          }
        }
      ]
    });
  });

  it.each([
    { event: AuditEventEnum.CREATE_APP_PUBLISH_CHANNEL, authProxy: true },
    { event: AuditEventEnum.UPDATE_APP_PUBLISH_CHANNEL, authProxy: false }
  ])(
    'preserves the MCP identity proxy flag in list responses for $event',
    ({ event, authProxy }) => {
      const metadata = { channelName: '客服 MCP', authProxy };
      const response = AuditListResponseSchema.parse({
        total: 1,
        list: [
          {
            _id: objectId,
            sourceMember: { name: '张三', status: TeamMemberStatusEnum.active },
            event,
            timestamp: '2026-01-02T00:00:00.000Z',
            metadata
          }
        ]
      });

      expect(response.list[0].metadata).toEqual(metadata);
    }
  );

  it.each([
    {
      caseName: 'CREATE_TOOL_SECRET with private sharedCount 0',
      event: AuditEventEnum.CREATE_TOOL_SECRET,
      metadata: {
        secretId: objectId,
        secretName: 'bocha-private',
        pluginId: 'bocha',
        source: 'systemTool',
        sharedCount: 0
      }
    },
    {
      caseName: 'UPDATE_TOOL_SECRET with shared collaborators and count',
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretId: objectId,
        secretName: 'bocha-shared',
        pluginId: 'bocha',
        source: 'systemTool',
        rotatedSecret: true,
        collaboratorsUpdated: true,
        sharedCount: 2,
        tmbList: ['member-a', 'member-b']
      }
    },
    {
      caseName: 'UPDATE_TOOL_SECRET clearing collaborators to sharedCount 0',
      event: AuditEventEnum.UPDATE_TOOL_SECRET,
      metadata: {
        secretId: objectId,
        secretName: 'bocha-shared',
        pluginId: 'bocha',
        source: 'systemTool',
        rotatedSecret: false,
        collaboratorsUpdated: true,
        sharedCount: 0
      }
    }
  ])('preserves numeric metadata values in list responses for $caseName', ({ event, metadata }) => {
    const response = AuditListResponseSchema.parse({
      total: 1,
      list: [
        {
          _id: objectId,
          sourceMember: { name: '张三', status: TeamMemberStatusEnum.active },
          event,
          timestamp: '2026-01-02T00:00:00.000Z',
          metadata
        }
      ]
    });

    expect(response.list[0].metadata).toEqual(metadata);
    expect(typeof response.list[0].metadata.sharedCount).toBe('number');
  });

  it.each([
    { caseName: 'NaN', invalidValue: Number.NaN },
    { caseName: 'Infinity', invalidValue: Number.POSITIVE_INFINITY },
    { caseName: 'null', invalidValue: null },
    { caseName: 'nested object', invalidValue: { count: 1 } }
  ])('rejects unsupported metadata value ($caseName) in list responses', ({ invalidValue }) => {
    const parsed = AuditListResponseSchema.safeParse({
      total: 1,
      list: [
        {
          _id: objectId,
          sourceMember: { name: '张三', status: TeamMemberStatusEnum.active },
          event: AuditEventEnum.CREATE_TOOL_SECRET,
          timestamp: '2026-01-02T00:00:00.000Z',
          metadata: { sharedCount: invalidValue }
        }
      ]
    });

    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(['list', 0, 'metadata', 'sharedCount']);
    }
  });

  it('parses inform list, unread summary, and read query', () => {
    expect(GetUserInformListBodySchema.parse({ pageSize: '10', pageNum: '2' })).toEqual({
      pageSize: 10,
      pageNum: 2
    });
    expect(
      GetUserInformListResponseSchema.parse({
        total: 1,
        list: [
          {
            _id: objectId,
            userId: objectId,
            time: '2026-01-02T00:00:00.000Z',
            level: InformLevelEnum.important,
            title: '通知',
            content: '通知内容',
            read: false
          }
        ]
      }).list
    ).toHaveLength(1);
    expect(GetUnreadInformResponseSchema.parse(0)).toBe(0);
    expect(
      GetUnreadInformResponseSchema.parse({
        unReadCount: 1,
        importantInforms: []
      })
    ).toMatchObject({ unReadCount: 1 });
    expect(ReadInformQuerySchema.parse({ id: objectId })).toEqual({ id: objectId });
  });

  it('parses historical team members and empty sync contracts', () => {
    expect(
      SearchMembersOrgsGroupsQuerySchema.parse({
        searchKey: '张三',
        members: 'false',
        orgs: 'true',
        groups: '1'
      })
    ).toMatchObject({
      searchKey: '张三',
      members: false,
      orgs: true,
      groups: true
    });
    const searchResponse = SearchMembersOrgsGroupsResponseSchema.parse({
      members: [
        {
          tmbId: objectId,
          userId: objectId,
          teamId: objectId,
          name: '历史成员',
          memberName: '历史成员',
          createTime: '2026-01-01T00:00:00.000Z'
        }
      ],
      orgs: [],
      groups: []
    });
    expect(searchResponse).toMatchObject({
      members: [
        {
          name: '历史成员',
          status: TeamMemberStatusEnum.active
        }
      ],
      orgs: [],
      groups: []
    });
    expect(searchResponse.members[0]).not.toHaveProperty('avatar');
    expect(
      SearchMembersOrgsGroupsResponseSchema.parse({
        members: [
          {
            tmbId: objectId,
            userId: objectId,
            teamId: objectId,
            name: '空联系方式成员',
            memberName: '空联系方式成员',
            avatar: null,
            status: TeamMemberStatusEnum.active,
            contact: null,
            createTime: '2026-01-01T00:00:00.000Z'
          }
        ],
        orgs: [],
        groups: []
      }).members[0].contact
    ).toBeNull();
    expect(
      SearchMembersOrgsGroupsResponseSchema.parse({
        members: [
          {
            tmbId: objectId,
            userId: objectId,
            teamId: objectId,
            name: '空头像成员',
            memberName: '空头像成员',
            avatar: null,
            contact: null,
            createTime: '2026-01-01T00:00:00.000Z'
          }
        ],
        orgs: [],
        groups: [
          {
            _id: objectId,
            teamId: objectId,
            name: '空头像用户组',
            avatar: null,
            updateTime: '2026-01-02T00:00:00.000Z'
          }
        ]
      })
    ).toMatchObject({
      members: [{ avatar: null, contact: null }],
      groups: [{ avatar: null }]
    });
    expect(
      SearchMembersOrgsGroupsResponseSchema.parse({
        members: [],
        orgs: [],
        groups: []
      })
    ).toEqual({
      members: [],
      orgs: [],
      groups: []
    });
    expect(UserSyncBodySchema.parse(undefined)).toEqual({});
    expect(UserSyncResponseSchema.parse(undefined)).toBeUndefined();
  });

  it('parses invitation details and requires a valid member name when accepting', () => {
    expect(
      GetInvitationLinkInfoResponseSchema.parse({
        _id: objectId,
        linkId: 'invite-link-id',
        teamId: secondObjectId,
        expires: '2026-08-26T00:00:00.000Z',
        description: '邀请加入团队',
        creatorUsername: 'root',
        members: [],
        teamAvatar: null,
        teamName: 'FastGPT 团队',
        alreadyJoined: true
      })
    ).toMatchObject({ alreadyJoined: true, creatorUsername: 'root' });

    expect(
      AcceptInvitationWithMemberNameBodySchema.parse({
        linkId: 'invite-link-id',
        memberName: '  张三  '
      })
    ).toEqual({ linkId: 'invite-link-id', memberName: '张三' });
    expect(
      AcceptInvitationWithMemberNameBodySchema.safeParse({
        linkId: 'invite-link-id',
        memberName: 'a'.repeat(21)
      }).success
    ).toBe(false);
  });

  it.each([
    { memberName: undefined, expected: 'Member' },
    { memberName: null, expected: 'Member' },
    { memberName: '', expected: '' },
    { memberName: '张三', expected: '张三' }
  ])(
    'normalizes member name $memberName in team response contracts',
    ({ memberName, expected }) => {
      const member = {
        tmbId: objectId,
        userId: objectId,
        teamId: objectId,
        name: memberName,
        memberName,
        status: TeamMemberStatusEnum.active,
        createTime: '2026-01-01T00:00:00.000Z'
      };

      const searchResponse = SearchMembersOrgsGroupsResponseSchema.parse({
        members: [member],
        orgs: [],
        groups: []
      });
      expect(searchResponse.members[0]).toMatchObject({ name: expected, memberName: expected });

      expect(
        GetTeamListResponseSchema.parse([
          {
            userId: objectId,
            teamId: objectId,
            teamName: 'FastGPT 团队',
            memberName,
            tmbId: objectId,
            status: TeamMemberStatusEnum.active,
            permission: {
              role: 1,
              isOwner: false,
              hasManagePer: false,
              hasWritePer: false,
              hasReadPer: true,
              hasManageRole: false,
              hasWriteRole: false,
              hasReadRole: true
            }
          }
        ])[0].memberName
      ).toBe(expected);

      expect(
        ListTeamMembersResponseSchema.parse({
          total: 1,
          list: [
            {
              userId: objectId,
              username: 'member-account',
              tmbId: objectId,
              teamId: objectId,
              memberName,
              isSetMemberName: true,
              status: TeamMemberStatusEnum.active,
              createTime: '2026-01-01T00:00:00.000Z'
            }
          ]
        }).list[0].memberName
      ).toBe(expected);
    }
  );

  it('parses team management list and write contracts', () => {
    expect(GetTeamListQuerySchema.parse({ status: 'active' })).toEqual({ status: 'active' });
    expect(GetTeamListQuerySchema.parse({})).toEqual({});
    expect(SwitchTeamBodySchema.parse({ teamId: objectId })).toEqual({ teamId: objectId });
    expect(
      SwitchTeamResponseSchema.parse({
        token: 'session-token',
        session: {
          sessionId: `${objectId}:device`,
          serverTime: 1_762_752_000_000,
          createdAt: 1_762_752_000_000,
          accessExpiresAt: 1_762_752_900_000,
          refreshExpiresAt: 1_763_356_800_000,
          absoluteExpiresAt: 1_765_344_000_000,
          generation: 2,
          contextVersion: 2
        }
      })
    ).toMatchObject({
      token: 'session-token',
      session: {
        sessionId: `${objectId}:device`,
        generation: 2,
        contextVersion: 2
      }
    });
    expect(() => SwitchTeamResponseSchema.parse('session-token')).toThrow();
    expect(
      UpdateNotificationAccountBodySchema.parse({
        account: 'team@example.com',
        verifyCode: '123456'
      })
    ).toMatchObject({ account: 'team@example.com', verifyCode: '123456' });
    expect(TeamChangeOwnerBodySchema.parse({ userId: objectId })).toEqual({ userId: objectId });
    expect(TeamChangeOwnerResponseSchema.parse(undefined)).toBeUndefined();
    expect(
      GetTeamListResponseSchema.parse([
        {
          userId: objectId,
          teamId: objectId,
          teamAvatar: null,
          teamName: 'FastGPT 团队',
          memberName: '张三',
          avatar: null,
          tmbId: objectId,
          role: 'owner',
          status: 'active',
          accountCancellation: {
            status: 'pending',
            scheduledCancelAt: '2026-09-01T00:00:00.000Z'
          },
          notificationAccount: null,
          permission: {
            role: 1,
            isOwner: true,
            hasManagePer: true,
            hasWritePer: true,
            hasReadPer: true,
            hasManageRole: true,
            hasWriteRole: true,
            hasReadRole: true
          }
        },
        {
          userId: objectId,
          teamId: objectId,
          teamAvatar: null,
          teamName: 'FastGPT 团队',
          memberName: '普通成员',
          avatar: null,
          tmbId: objectId,
          role: null,
          status: 'active',
          permission: {
            role: 1,
            isOwner: false,
            hasManagePer: false,
            hasWritePer: false,
            hasReadPer: true,
            hasManageRole: false,
            hasWriteRole: false,
            hasReadRole: true
          }
        }
      ])
    ).toMatchObject([
      {
        notificationAccount: null,
        accountCancellation: {
          status: 'pending',
          scheduledCancelAt: '2026-09-01T00:00:00.000Z'
        }
      },
      {
        role: null,
        memberName: '普通成员'
      }
    ]);
  });

  it('rejects missing team write parameters at the schema boundary', () => {
    expect(UpdateTeamCollaboratorBodySchema.safeParse({}).success).toBe(false);
    expect(UpdateTeamCollaboratorBodySchema.safeParse({ collaborators: [] }).success).toBe(false);
    expect(RestoreTeamMemberBodySchema.safeParse({}).success).toBe(false);
    expect(UpdateTeamMemberNameBodySchema.safeParse({}).success).toBe(false);
    expect(UpdateTeamMemberNameBodySchema.safeParse({ name: '' }).success).toBe(false);
    expect(UpdateTeamMemberNameByManagerBodySchema.safeParse({ name: '张三' }).success).toBe(false);
    expect(UpdateTeamMemberNameByManagerBodySchema.safeParse({ tmbId: objectId }).success).toBe(
      false
    );
  });

  it('requires exactly one team collaborator target', () => {
    expect(DeleteTeamCollaboratorQuerySchema.safeParse({}).success).toBe(false);
    expect(DeleteTeamCollaboratorQuerySchema.safeParse({ tmbId: objectId }).success).toBe(true);
    expect(DeleteTeamCollaboratorQuerySchema.safeParse({ groupId: objectId }).success).toBe(true);
    expect(DeleteTeamCollaboratorQuerySchema.safeParse({ orgId: objectId }).success).toBe(true);
    expect(
      DeleteTeamCollaboratorQuerySchema.safeParse({
        tmbId: objectId,
        groupId: secondObjectId
      }).success
    ).toBe(false);
    expect(
      DeleteTeamCollaboratorQuerySchema.safeParse({
        tmbId: objectId,
        groupId: secondObjectId,
        orgId: thirdObjectId
      }).success
    ).toBe(false);

    expect(
      UpdateTeamCollaboratorOneBodySchema.safeParse({ tmbId: objectId, permission: 4 }).success
    ).toBe(true);
    expect(
      UpdateTeamCollaboratorOneBodySchema.safeParse({
        tmbId: objectId,
        groupId: secondObjectId,
        permission: 4
      }).success
    ).toBe(false);
    expect(
      UpdateTeamCollaboratorBodySchema.safeParse({
        collaborators: [
          {
            tmbId: objectId,
            orgId: thirdObjectId,
            permission: 4
          }
        ]
      }).success
    ).toBe(false);
  });

  it('rejects duplicate collaborator targets across case variants and principal types', () => {
    const duplicateCases = [
      [
        { tmbId: objectId.toLowerCase(), permission: 1 },
        { tmbId: objectId.toUpperCase(), permission: 2 }
      ],
      [
        { groupId: secondObjectId.toLowerCase(), permission: 1 },
        { groupId: secondObjectId.toUpperCase(), permission: 2 }
      ],
      [
        { orgId: thirdObjectId.toLowerCase(), permission: 1 },
        { orgId: thirdObjectId.toUpperCase(), permission: 2 }
      ],
      [
        { tmbId: objectId.toLowerCase(), permission: 1 },
        { groupId: objectId.toLowerCase(), permission: 2 }
      ],
      [
        { tmbId: objectId.toLowerCase(), permission: 1 },
        { groupId: objectId.toUpperCase(), permission: 2 }
      ],
      [
        { groupId: secondObjectId.toLowerCase(), permission: 1 },
        { orgId: secondObjectId.toLowerCase(), permission: 2 }
      ],
      [
        { groupId: secondObjectId.toLowerCase(), permission: 1 },
        { orgId: secondObjectId.toUpperCase(), permission: 2 }
      ]
    ];

    for (const collaborators of duplicateCases) {
      const listResult = CollaboratorUpdateListSchema.safeParse(collaborators);
      expect(listResult.success).toBe(false);
      if (!listResult.success) {
        expect(listResult.error.issues).toEqual([
          expect.objectContaining({
            code: 'custom',
            path: [1],
            message: 'The collaborator target must be unique'
          })
        ]);
      }

      const teamBodyResult = UpdateTeamCollaboratorBodySchema.safeParse({ collaborators });
      expect(teamBodyResult.success).toBe(false);
      if (!teamBodyResult.success) {
        expect(teamBodyResult.error.issues).toEqual([
          expect.objectContaining({
            code: 'custom',
            path: ['collaborators', 1],
            message: 'The collaborator target must be unique'
          })
        ]);
      }

      const appBodyResult = UpdateAppCollaboratorBodySchema.safeParse({
        appId: objectId,
        collaborators
      });
      expect(appBodyResult.success).toBe(false);
      if (!appBodyResult.success) {
        expect(appBodyResult.error.issues).toEqual([
          expect.objectContaining({
            code: 'custom',
            path: ['collaborators', 1],
            message: 'The collaborator target must be unique'
          })
        ]);
      }
    }

    const distinctCollaborators = [
      { tmbId: objectId, permission: 1 },
      { groupId: secondObjectId, permission: 2 },
      { orgId: thirdObjectId, permission: 4 }
    ];
    expect(CollaboratorUpdateListSchema.safeParse(distinctCollaborators).success).toBe(true);
    expect(
      UpdateAppCollaboratorBodySchema.safeParse({
        appId: objectId,
        collaborators: distinctCollaborators
      }).success
    ).toBe(true);
  });

  it('accepts the root organization value for team member filtering', () => {
    expect(
      ListTeamMembersBodySchema.parse({
        pageSize: '20',
        orgId: ''
      })
    ).toMatchObject({
      pageSize: 20,
      orgId: ''
    });
  });

  it('accepts tmbIds member filter including an empty array', () => {
    expect(
      ListTeamMembersBodySchema.parse({
        tmbIds: []
      })
    ).toMatchObject({
      tmbIds: []
    });
    expect(
      ListTeamMembersBodySchema.parse({
        tmbIds: [objectId, secondObjectId]
      }).tmbIds
    ).toEqual([objectId, secondObjectId]);
    expect(ListTeamMembersBodySchema.safeParse({ tmbIds: ['not-an-id'] }).success).toBe(false);
  });

  it('accepts statuses multi-status filter on team member list', () => {
    expect(
      ListTeamMembersBodySchema.parse({
        statuses: [TeamMemberStatusEnum.pendingLeave, TeamMemberStatusEnum.leave]
      }).statuses
    ).toEqual([TeamMemberStatusEnum.pendingLeave, TeamMemberStatusEnum.leave]);
    expect(ListTeamMembersBodySchema.safeParse({ statuses: ['invalid'] }).success).toBe(false);
  });

  it('requires a login username in team member responses', () => {
    const member = {
      userId: objectId,
      tmbId: objectId,
      teamId: objectId,
      memberName: 'Member',
      status: 'active',
      createTime: '2025-01-13T05:34:31.329Z'
    };

    expect(
      ListTeamMembersResponseSchema.parse({
        total: 1,
        list: [{ ...member, username: 'member-account' }]
      }).list[0].username
    ).toBe('member-account');

    for (const username of [undefined, null]) {
      expect(
        ListTeamMembersResponseSchema.safeParse({
          total: 1,
          list: [{ ...member, username }]
        }).success
      ).toBe(false);
    }
  });

  it('accepts nullable contact values for historical team members', () => {
    expect(
      ListTeamMembersResponseSchema.parse({
        total: 1,
        list: [
          {
            userId: objectId,
            username: 'member-account',
            tmbId: objectId,
            teamId: objectId,
            memberName: '历史成员',
            isSetMemberName: true,
            avatar: null,
            status: 'active',
            contact: null,
            createTime: '2025-01-13T05:34:31.329Z'
          }
        ]
      }).list[0].contact
    ).toBeNull();
  });

  it('accepts the deprecated waiting status for historical team members', () => {
    expect(
      ListTeamMembersResponseSchema.parse({
        total: 1,
        list: [
          {
            userId: objectId,
            username: 'member-account',
            tmbId: objectId,
            teamId: objectId,
            memberName: '历史成员',
            isSetMemberName: true,
            avatar: null,
            status: 'waiting',
            contact: null,
            createTime: '2025-01-13T05:34:31.329Z'
          }
        ]
      }).list[0]
    ).toMatchObject({
      status: 'waiting',
      contact: null
    });
  });

  it('requires transferTmbId on member delete/leave and parses forbid body contracts', () => {
    for (const action of ['remove', 'confirmLeave'] as const) {
      expect(
        DeleteTeamMemberQuerySchema.parse({
          tmbId: objectId.toUpperCase(),
          transferTmbId: secondObjectId.toUpperCase(),
          action
        })
      ).toEqual({ tmbId: objectId, transferTmbId: secondObjectId, action });
    }
    for (const bad of [
      { tmbId: objectId },
      { tmbId: objectId, transferTmbId: secondObjectId, action: 'forbid' },
      { tmbId: objectId, transferTmbId: secondObjectId, action: 'invalid' },
      { tmbId: objectId, transferTmbId: 'invalid' }
    ]) {
      expect(DeleteTeamMemberQuerySchema.safeParse(bad).success).toBe(false);
    }

    expect(ForbidTeamMemberBodySchema.parse({ tmbId: objectId.toUpperCase() })).toEqual({
      tmbId: objectId
    });
    expect(ForbidTeamMemberBodySchema.safeParse({}).success).toBe(false);

    expect(LeaveTeamQuerySchema.parse({ transferTmbId: secondObjectId.toUpperCase() })).toEqual({
      transferTmbId: secondObjectId
    });
    for (const bad of [{}, { transferTmbId: 'invalid' }]) {
      expect(LeaveTeamQuerySchema.safeParse(bad).success).toBe(false);
    }
    expect(
      openAPIDocument.paths?.['/proApi/support/user/team/member/leave']?.delete?.parameters
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'transferTmbId', required: true })])
    );
  });

  it('distinguishes omitted vs explicit unknown member statuses, degrades unknown roles/limits, and rejects invalid writes', () => {
    // 聚合搜索：历史缺省 status 仍按 active，显式未知状态降级为 unknown（绝不误判为 active）
    const searchRes = SearchMembersOrgsGroupsResponseSchema.parse({
      members: [
        {
          tmbId: objectId,
          userId: objectId,
          teamId: objectId,
          name: 'Legacy',
          memberName: 'Legacy',
          createTime: '2026-01-01T00:00:00Z'
        },
        {
          tmbId: secondObjectId,
          userId: secondObjectId,
          teamId: objectId,
          name: 'Suspended',
          memberName: 'Suspended',
          status: 'future_suspended',
          createTime: '2026-01-01T00:00:00Z'
        }
      ],
      orgs: [],
      groups: []
    });
    expect(searchRes.members.map((m) => m.status)).toEqual([
      TeamMemberStatusEnum.active,
      'unknown'
    ]);

    // 团队列表筛选严格拒绝非法状态；响应对未知状态降级 unknown，保留 role: null，未知 role 降级 undefined
    expect(GetTeamListQuerySchema.safeParse({ status: 'future_status' }).success).toBe(false);
    const teamList = GetTeamListResponseSchema.parse([
      {
        userId: objectId,
        teamId: objectId,
        teamName: 'T1',
        memberName: 'M1',
        tmbId: objectId,
        role: null,
        status: 'future_status',
        permission: {
          value: 0,
          role: 0,
          isOwner: false,
          hasManagePer: false,
          hasWritePer: false,
          hasReadPer: false,
          hasManageRole: false,
          hasWriteRole: false,
          hasReadRole: false
        }
      },
      {
        userId: objectId,
        teamId: secondObjectId,
        teamName: 'T2',
        memberName: 'M2',
        tmbId: secondObjectId,
        role: 'future_role',
        status: TeamMemberStatusEnum.active,
        permission: {
          value: 0,
          role: 0,
          isOwner: false,
          hasManagePer: false,
          hasWritePer: false,
          hasReadPer: false,
          hasManageRole: false,
          hasWriteRole: false,
          hasReadRole: false
        }
      }
    ]);
    expect(teamList[0]?.role).toBeNull();
    expect(teamList[0]?.status).toBe('unknown');
    expect(teamList[1]?.role).toBeUndefined();

    // 成员列表：未知状态与未知 groupRole 均显式降级为 unknown，缺省 groupRole 保持 undefined
    const memberPage = ListTeamMembersResponseSchema.parse({
      total: 2,
      list: [
        {
          userId: objectId,
          username: 'u1',
          tmbId: objectId,
          teamId: objectId,
          memberName: 'M1',
          status: 'future_status',
          groupRole: 'future_role',
          createTime: '2026-01-01T00:00:00Z'
        },
        {
          userId: secondObjectId,
          username: 'u2',
          tmbId: secondObjectId,
          teamId: objectId,
          memberName: 'M2',
          status: 'waiting',
          createTime: '2026-01-01T00:00:00Z'
        }
      ]
    });
    expect(memberPage.list[0]?.status).toBe('unknown');
    expect(memberPage.list[0]?.groupRole).toBe('unknown');
    expect(memberPage.list[1]?.status).toBe('waiting');
    expect(memberPage.list[1]?.groupRole).toBeUndefined();

    // 邀请链接：管理列表对未知数字 usedTimesLimit 降级为 undefined；邀请详情与创建写路径严格拒绝未知限制，同时保留存量缺省
    const linkList = GetInvitationLinkListResponseSchema.parse([
      {
        _id: objectId,
        linkId: 'link-1',
        teamId: objectId,
        usedTimesLimit: 99,
        expires: '2026-08-26T00:00:00.000Z',
        description: 'invite',
        members: []
      }
    ]);
    expect(linkList[0]?.usedTimesLimit).toBeUndefined();
    expect(
      GetInvitationLinkInfoResponseSchema.safeParse({
        _id: objectId,
        linkId: 'link-1',
        teamId: objectId,
        teamName: 'FastGPT Team',
        alreadyJoined: false,
        usedTimesLimit: 99,
        expires: '2026-08-26T00:00:00.000Z',
        description: 'invite',
        members: []
      }).success
    ).toBe(false);
    expect(
      GetInvitationLinkInfoResponseSchema.parse({
        _id: objectId,
        linkId: 'link-1',
        teamId: objectId,
        teamName: 'FastGPT Team',
        alreadyJoined: false,
        expires: '2026-08-26T00:00:00.000Z',
        description: 'invite',
        members: []
      }).usedTimesLimit
    ).toBeUndefined();
    expect(
      CreateInvitationLinkBodySchema.safeParse({
        description: 'invite',
        expires: '99d',
        usedTimesLimit: 1
      }).success
    ).toBe(false);
    expect(
      CreateInvitationLinkBodySchema.safeParse({
        description: 'invite',
        expires: '7d',
        usedTimesLimit: 99
      }).success
    ).toBe(false);

    // 用量、Skill 列表与应用引用列表经 SourceMemberSchema 复用成员状态读契约：保留历史 waiting，未知状态降级为 unknown 而不中断整页
    const usagePage = GetUsageResponseSchema.parse({
      context: {
        canManageMembers: true,
        scope: 'team',
        subjectFilter: { type: 'member', ids: [] },
        selectedItems: [],
        notices: [],
        selectionChanged: false,
        scopeChanged: false,
        resetPagination: false
      },
      total: 3,
      list: [
        {
          id: objectId,
          time: '2026-01-01T08:00:00.000Z',
          appName: 'App 1',
          source: UsageSourceEnum.fastgpt,
          totalPoints: 1,
          list: [],
          sourceMember: { name: 'Legacy', avatar: null, status: 'waiting' }
        },
        {
          id: secondObjectId,
          time: '2026-01-01T08:01:00.000Z',
          appName: 'App 2',
          source: UsageSourceEnum.fastgpt,
          totalPoints: 2,
          list: [],
          sourceMember: { name: 'Future', avatar: null, status: 'future_status' }
        },
        {
          id: thirdObjectId,
          time: '2026-01-01T08:02:00.000Z',
          appName: 'App 3',
          source: UsageSourceEnum.fastgpt,
          totalPoints: 3,
          list: [],
          sourceMember: { name: 'Active', avatar: null, status: TeamMemberStatusEnum.active }
        }
      ]
    });
    expect(usagePage.list.map((item) => item.sourceMember?.status)).toEqual([
      'waiting',
      'unknown',
      TeamMemberStatusEnum.active
    ]);

    const skillPage = ListSkillsResponseSchema.parse({
      total: 2,
      list: [
        {
          _id: objectId,
          name: 'Skill 1',
          description: '',
          category: [],
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          createTime: '2026-01-01T08:00:00.000Z',
          updateTime: '2026-01-01T08:00:00.000Z',
          permission: {
            value: 0,
            role: 0,
            isOwner: true,
            hasManagePer: true,
            hasWritePer: true,
            hasReadPer: true,
            hasManageRole: true,
            hasWriteRole: true,
            hasReadRole: true
          },
          sourceMember: { name: 'Legacy', avatar: null, status: 'waiting' }
        },
        {
          _id: secondObjectId,
          name: 'Skill 2',
          description: '',
          category: [],
          source: AgentSkillSourceEnum.personal,
          type: AgentSkillTypeEnum.skill,
          createTime: '2026-01-01T08:00:00.000Z',
          updateTime: '2026-01-01T08:00:00.000Z',
          permission: {
            value: 0,
            role: 0,
            isOwner: true,
            hasManagePer: true,
            hasWritePer: true,
            hasReadPer: true,
            hasManageRole: true,
            hasWriteRole: true,
            hasReadRole: true
          },
          sourceMember: { name: 'Future', avatar: null, status: 'future_status' }
        }
      ]
    });
    expect(skillPage.list.map((item) => item.sourceMember?.status)).toEqual(['waiting', 'unknown']);

    const referencedApps = ReferencedAppsResponseSchema.parse({
      list: [
        {
          _id: objectId,
          name: 'App 1',
          intro: '',
          tmbId: objectId,
          type: AppTypeEnum.workflow,
          updateTime: '2026-01-01T08:00:00.000Z',
          sourceMember: { name: 'Future', avatar: null, status: 'future_status' }
        }
      ],
      hiddenApps: [{ sourceMember: { name: 'Legacy', avatar: null, status: 'waiting' } }],
      hiddenCount: 1
    });
    expect(referencedApps.list[0]?.sourceMember?.status).toBe('unknown');
    expect(referencedApps.hiddenApps[0]?.sourceMember?.status).toBe('waiting');
  });
});
