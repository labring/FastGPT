import {
  TeamApikeyCreateRoleVal,
  TeamAppCreateRoleVal,
  TeamDatasetCreateRoleVal,
  TeamSkillCreateRoleVal
} from '@fastgpt/global/support/permission/user/constant';

import type { TeamRepository } from '@fastgpt/dal/db/repos/team/repo.type';
import type { UserRepository } from '@fastgpt/dal/db/repos/user/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { DefaultGroupName } from '@fastgpt/global/support/user/team/group/constant';
import { connectionMongo } from '@fastgpt/service/common/mongo';

import { findOneResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { PRIVATE_URL_TEXT } from '@fastgpt/global/common/system/network';
import {
  TeamMemberCollectionName,
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import { buildTeamMemberNameSortKey } from '@fastgpt/service/support/user/team/sortKey';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const teamRepoOverrides = vi.hoisted<Partial<TeamRepository>>(() => ({}));
const userRepoOverrides = vi.hoisted<Partial<UserRepository>>(() => ({}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withTeamMock = createDalRepoContainerMock({
    actual,
    tokenName: 'TeamRepository',
    overrides: teamRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withTeamMock,
    tokenName: 'UserRepository',
    overrides: userRepoOverrides
  });
});

vi.resetModules();

const [
  { serviceEnv },
  { injectRepo },
  { MemberGroupRepoToken },
  { OrgRepoToken },
  { TeamRepoToken },
  { TeamMemberRepoToken },
  { UserRepoToken },
  { runInTransaction },
  { resourcePermissionService },
  {
    assertTargetMemberNotRoot,
    countEffectiveTeamMembers,
    createDefaultTeam,
    createUserLoginTeam,
    ensureRootTeamMember,
    getForeignRootMemberInfo,
    getTeamOwner,
    getTmbInfoByTmbId,
    updateTeam
  },
  { checkTeamMemberLimit },
  walletSubUtils,
  { processError },
  { getLogger, LogCategories },
  { default: OpenAI },
  { ServerConfigError, UserConfigError }
] = await Promise.all([
  import('@fastgpt/service/env'),
  import('@fastgpt/dal/db/container'),
  import('@fastgpt/dal/db/repos/memberGroup/repo'),
  import('@fastgpt/dal/db/repos/org/repo'),
  import('@fastgpt/dal/db/repos/team/repo'),
  import('@fastgpt/dal/db/repos/teamMember/repo'),
  import('@fastgpt/dal/db/repos/user/repo'),
  import('@fastgpt/dal/db/transaction'),
  import('@fastgpt/service/support/permission/resourcePermissionService'),
  import('@fastgpt/service/support/user/team/controller'),
  import('@fastgpt/service/support/permission/teamLimit'),
  import('@fastgpt/service/support/wallet/sub/utils'),
  import('@fastgpt/service/common/response'),
  import('@fastgpt/service/common/logger'),
  import('@fastgpt/global/core/ai'),
  import('@fastgpt/global/common/error/utils')
]);

const originalDefaultPermissionsEnabled = serviceEnv.DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED;
const defaultBasicRole =
  TeamAppCreateRoleVal |
  TeamSkillCreateRoleVal |
  TeamDatasetCreateRoleVal |
  TeamApikeyCreateRoleVal;
const setDefaultPermissionsEnabled = (enabled: boolean) =>
  Reflect.set(serviceEnv, 'DEFAULT_TEAM_BASIC_PERMISSIONS_ENABLED', enabled);

describe('createDefaultTeam', () => {
  beforeEach(() => {
    setDefaultPermissionsEnabled(true);
  });

  afterEach(() => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
    vi.restoreAllMocks();
  });

  it('creates the root team and initializes its default group permissions', async () => {
    const owner = await injectRepo(UserRepoToken).create({
      data: {
        username: 'root-team-owner',
        password: 'password'
      }
    });

    const member = await runInTransaction((tx) =>
      createDefaultTeam({
        userId: String(owner._id),
        teamName: 'Root team',
        avatar: '/root-team.svg',
        tx
      })
    );
    const teamId = String(member?.teamId);
    const [team, defaultGroupId, rootOrg] = await Promise.all([
      injectRepo(TeamRepoToken).findById({ id: teamId }),
      injectRepo(MemberGroupRepoToken).findIdByTeamAndName({ teamId, name: DefaultGroupName }),
      injectRepo(OrgRepoToken).findRootByTeam({ teamId })
    ]);
    const group = defaultGroupId
      ? await injectRepo(MemberGroupRepoToken).findDisplayById({ id: defaultGroupId, teamId })
      : null;
    const permission = await findOneResourcePermissionDoc({
      teamId,
      groupId: group?._id,
      resourceType: 'team',
      resourceId: null
    });

    expect(member).toMatchObject({ name: 'Owner', role: 'owner', status: 'active' });
    expect(team).toMatchObject({ name: 'Root team', avatar: '/root-team.svg' });
    expect(String(team?.ownerId)).toBe(String(owner._id));
    expect(group).toMatchObject({ name: DefaultGroupName, avatar: '/root-team.svg' });
    expect(rootOrg).not.toBeNull();
    expect(permission?.permission).toBe(defaultBasicRole);
  });

  it('rolls back the root team when default permission initialization fails', async () => {
    const owner = await injectRepo(UserRepoToken).create({
      data: {
        username: 'root-team-rollback-owner',
        password: 'password'
      }
    });
    vi.spyOn(resourcePermissionService, 'updateTeamCollaborator').mockRejectedValueOnce(
      new Error('permission write failed')
    );

    await expect(
      runInTransaction((tx) =>
        createDefaultTeam({
          userId: String(owner._id),
          teamName: 'Rollback root team',
          tx
        })
      )
    ).rejects.toThrow('permission write failed');

    await expect(
      Promise.all([
        injectRepo(TeamRepoToken).findOldestByOwner({ ownerId: String(owner._id) }),
        injectRepo(TeamMemberRepoToken).findFirstByUser({ userId: String(owner._id) }),
        connectionMongo.connection
          .collection('team_member_groups')
          .findOne({ teamId: { $ne: null } }),
        findOneResourcePermissionDoc({ teamId: { $ne: null } }),
        connectionMongo.connection.collection('team_orgs').findOne({ teamId: { $ne: null } })
      ])
    ).resolves.toEqual([null, null, null, null, null]);
  });
});

describe('createUserLoginTeam', () => {
  afterEach(() => {
    setDefaultPermissionsEnabled(originalDefaultPermissionsEnabled);
  });

  it.each([true, false])(
    'applies default group creation permissions to ordinary members when enabled is %s',
    async (enabled) => {
      setDefaultPermissionsEnabled(enabled);
      const userRepo = injectRepo(UserRepoToken);
      const owner = await userRepo.create({
        data: { username: 'fallback-owner', password: 'password' }
      });
      const user = await userRepo.create({
        data: { username: 'fallback-member', password: 'password' }
      });

      const ownerTmbId = await runInTransaction((tx) =>
        createUserLoginTeam({ userId: String(owner._id), username: owner.username, tx })
      );
      const ownerTmb = await injectRepo(TeamMemberRepoToken).findTeamIdById({ id: ownerTmbId });
      expect(ownerTmb).not.toBeNull();
      const teamId = ownerTmb!.teamId;
      const groupId = await injectRepo(MemberGroupRepoToken).findIdByTeamAndName({
        teamId,
        name: DefaultGroupName
      });
      expect(groupId).not.toBeNull();
      const acl = await findOneResourcePermissionDoc({
        teamId,
        groupId: groupId!,
        resourceType: 'team',
        resourceId: null
      });
      const member = await injectRepo(TeamMemberRepoToken).create({
        data: {
          teamId,
          userId: String(user._id),
          name: 'Member',
          nameSortKey: buildTeamMemberNameSortKey('Member'),
          status: TeamMemberStatusEnum.active
        }
      });
      const { permission } = await getTmbInfoByTmbId({ tmbId: member._id });

      expect(acl?.permission ?? null).toBe(enabled ? defaultBasicRole : null);
      expect(permission).toMatchObject({
        hasAppCreatePer: enabled,
        hasSkillCreatePer: enabled,
        hasDatasetCreatePer: enabled,
        hasApikeyCreatePer: enabled,
        hasManagePer: false
      });
    }
  );

  it('rolls back the fallback team and default permissions with the caller transaction', async () => {
    setDefaultPermissionsEnabled(true);
    const owner = await injectRepo(UserRepoToken).create({
      data: { username: 'fallback-rollback', password: 'password' }
    });

    await expect(
      runInTransaction(async (tx) => {
        await createUserLoginTeam({ userId: String(owner._id), username: owner.username, tx });
        throw new Error('caller transaction failed');
      })
    ).rejects.toThrow('caller transaction failed');

    await expect(
      Promise.all([
        injectRepo(TeamRepoToken).findOldestByOwner({ ownerId: String(owner._id) }),
        injectRepo(TeamMemberRepoToken).findFirstByUser({ userId: String(owner._id) }),
        connectionMongo.connection.collection('team_member_groups').findOne({}),
        findOneResourcePermissionDoc({}),
        connectionMongo.connection.collection('team_orgs').findOne({}),
        connectionMongo.connection.collection('team_subscriptions').findOne({})
      ])
    ).resolves.toEqual([null, null, null, null, null, null]);
  });
});

describe('updateTeam', () => {
  afterEach(() => {
    resetDalRepoOverrides(teamRepoOverrides);
    resetDalRepoOverrides(userRepoOverrides);
    vi.restoreAllMocks();
  });

  it('rejects a restricted OpenAI address before checking the key or saving settings', async () => {
    const config = await import('@fastgpt/service/core/ai/config');
    const getAIApi = vi.spyOn(config, 'getAIApi').mockImplementation(() => {
      throw new Error('Unexpected OpenAI request');
    });
    const update = vi.fn();
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await expect(
      updateTeam({
        teamId: '507f1f77bcf86cd799439011',
        openaiAccount: { key: 'user-key', baseUrl: 'http://127.0.0.1/v1' }
      })
    ).rejects.toMatchObject({
      name: 'UserConfigError',
      message: `openaiAccount.baseUrl: ${PRIVATE_URL_TEXT}`
    });
    expect(getAIApi).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  const mockOpenAICompletionCreate = async (
    baseUrl: string,
    implementation: (spy: ReturnType<typeof vi.spyOn>) => void
  ) => {
    const config = await import('@fastgpt/service/core/ai/config');
    const ai = new OpenAI({ apiKey: 'mock-key', baseURL: baseUrl, maxRetries: 0 });
    const createSpy = vi.spyOn(ai.chat.completions, 'create');
    implementation(createSpy);
    vi.spyOn(config, 'getAIApi').mockReturnValue({
      ai,
      requestMeta: { usedUserOpenAIKey: true, baseUrl }
    });
    return createSpy;
  };

  it('normalizes 401 AuthenticationError to UserConfigError without leaking key snippets or logging System unexpected error', async () => {
    const leakedSnippet = 'sk-proj-****9472';
    const rawKey = 'sk-proj-secret-test-9472';
    const authError = new OpenAI.AuthenticationError(
      401,
      {
        error: {
          code: 'invalid_api_key',
          type: 'invalid_request_error',
          message: `Incorrect API key provided: ${leakedSnippet}.`
        }
      },
      `401 Incorrect API key provided: ${leakedSnippet}.`,
      new Headers()
    );
    await mockOpenAICompletionCreate('https://api.openai.com/v1', (spy) => {
      spy.mockRejectedValue(authError);
    });
    const update = vi.fn();
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
    const infoSpy = vi.spyOn(httpErrorLogger, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(httpErrorLogger, 'error').mockImplementation(() => {});

    const caughtError = await updateTeam({
      teamId: '507f1f77bcf86cd799439011',
      openaiAccount: { key: rawKey, baseUrl: 'https://api.openai.com/v1' }
    }).catch((err: unknown) => err);

    expect(caughtError).toBeInstanceOf(UserConfigError);
    expect(caughtError).toMatchObject({
      name: 'UserConfigError',
      message: ModelErrEnum.authFailed
    });
    expect(caughtError instanceof Error ? caughtError.cause : undefined).toBeUndefined();
    expect(update).not.toHaveBeenCalled();

    const processed = processError({
      error: caughtError,
      url: '/api/support/user/team/update',
      defaultCode: 500
    });
    expect(processed).toMatchObject({
      code: ERROR_RESPONSE[ModelErrEnum.authFailed].code,
      statusText: ModelErrEnum.authFailed,
      message: ERROR_RESPONSE[ModelErrEnum.authFailed].message,
      httpStatus: 400
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      'API response error',
      expect.objectContaining({
        url: '/api/support/user/team/update',
        statusText: ModelErrEnum.authFailed
      })
    );

    const serializedResponseAndLogs = JSON.stringify({
      processed,
      infoCalls: infoSpy.mock.calls,
      errorCalls: errorSpy.mock.calls
    });
    expect(serializedResponseAndLogs).not.toContain(leakedSnippet);
    expect(serializedResponseAndLogs).not.toContain(rawKey);
  });

  it.each([
    {
      label: '403 PermissionDeniedError',
      upstreamError: () =>
        new OpenAI.PermissionDeniedError(
          403,
          { error: { code: 'permission_denied', message: 'Permission denied' } },
          '403 Permission denied',
          new Headers()
        ),
      expectedCode: ModelErrEnum.permissionDenied
    },
    {
      label: '404 NotFoundError',
      upstreamError: () =>
        new OpenAI.NotFoundError(
          404,
          { error: { code: 'model_not_found', message: 'The model gpt-4o-mini does not exist' } },
          '404 The model gpt-4o-mini does not exist',
          new Headers()
        ),
      expectedCode: ModelErrEnum.modelNotFound
    },
    {
      label: '429 RateLimitError',
      upstreamError: () =>
        new OpenAI.RateLimitError(
          429,
          { error: { code: 'rate_limit_exceeded', message: 'Rate limit reached' } },
          '429 Rate limit reached',
          new Headers()
        ),
      expectedCode: ModelErrEnum.rateLimited
    },
    {
      label: 'APIConnectionError (network failure)',
      upstreamError: () =>
        new OpenAI.APIConnectionError({
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
        }),
      expectedCode: ModelErrEnum.networkError
    },
    {
      label: 'redirect SSRF blocked inside APIConnectionError',
      upstreamError: () =>
        new OpenAI.APIConnectionError({
          cause: new Error(PRIVATE_URL_TEXT)
        }),
      expectedCode: ModelErrEnum.privateEndpointBlocked
    }
  ])(
    'normalizes $label to UserConfigError($expectedCode) with HTTP 400',
    async ({ upstreamError, expectedCode }) => {
      await mockOpenAICompletionCreate('https://api.example.com/v1', (spy) => {
        spy.mockRejectedValue(upstreamError());
      });
      const update = vi.fn();
      teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

      const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
      vi.spyOn(httpErrorLogger, 'info').mockImplementation(() => {});
      const errorSpy = vi.spyOn(httpErrorLogger, 'error').mockImplementation(() => {});

      const caughtError = await updateTeam({
        teamId: '507f1f77bcf86cd799439011',
        openaiAccount: { key: 'sk-test-key', baseUrl: 'https://api.example.com/v1' }
      }).catch((err: unknown) => err);

      expect(caughtError).toBeInstanceOf(UserConfigError);
      expect(caughtError).toMatchObject({ message: expectedCode });
      expect(update).not.toHaveBeenCalled();

      const processed = processError({
        error: caughtError,
        url: '/api/support/user/team/update',
        defaultCode: 500
      });
      expect(processed).toMatchObject({
        code: ERROR_RESPONSE[expectedCode].code,
        statusText: expectedCode,
        httpStatus: 400
      });
      expect(errorSpy).not.toHaveBeenCalled();
    }
  );

  it('normalizes empty completion response to UserConfigError(invalidResponse) with HTTP 400', async () => {
    await mockOpenAICompletionCreate('https://api.example.com/v1', (spy) => {
      spy.mockResolvedValue({ choices: [{ message: {} }] });
    });
    const update = vi.fn();
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
    vi.spyOn(httpErrorLogger, 'info').mockImplementation(() => {});
    const errorSpy = vi.spyOn(httpErrorLogger, 'error').mockImplementation(() => {});

    const caughtError = await updateTeam({
      teamId: '507f1f77bcf86cd799439011',
      openaiAccount: { key: 'sk-test-key', baseUrl: 'https://api.example.com/v1' }
    }).catch((err: unknown) => err);

    expect(caughtError).toBeInstanceOf(UserConfigError);
    expect(caughtError).toMatchObject({ message: ModelErrEnum.invalidResponse });
    expect(update).not.toHaveBeenCalled();

    const processed = processError({
      error: caughtError,
      url: '/api/support/user/team/update',
      defaultCode: 500
    });
    expect(processed).toMatchObject({
      code: ERROR_RESPONSE[ModelErrEnum.invalidResponse].code,
      statusText: ModelErrEnum.invalidResponse,
      httpStatus: 400
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('preserves ServerConfigError and local resource exhaustion errors as HTTP 500 system errors', async () => {
    const proxyConfigError = new ServerConfigError('Invalid outbound proxy URL configuration');
    const emfileError = new OpenAI.APIConnectionError({
      cause: Object.assign(new Error('too many open files'), { code: 'EMFILE' })
    });
    await mockOpenAICompletionCreate('https://api.example.com/v1', (spy) => {
      spy
        .mockRejectedValueOnce(new OpenAI.APIConnectionError({ cause: proxyConfigError }))
        .mockRejectedValueOnce(emfileError);
    });
    const update = vi.fn();
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    const httpErrorLogger = getLogger(LogCategories.HTTP.ERROR);
    const errorSpy = vi.spyOn(httpErrorLogger, 'error').mockImplementation(() => {});

    const caughtProxyError = await updateTeam({
      teamId: '507f1f77bcf86cd799439011',
      openaiAccount: { key: 'sk-test-key', baseUrl: 'https://api.example.com/v1' }
    }).catch((err: unknown) => err);
    expect(caughtProxyError).toBe(proxyConfigError);
    expect(
      processError({
        error: caughtProxyError,
        url: '/api/support/user/team/update',
        defaultCode: 500
      }).httpStatus
    ).toBe(500);

    const caughtEmfileError = await updateTeam({
      teamId: '507f1f77bcf86cd799439011',
      openaiAccount: { key: 'sk-test-key', baseUrl: 'https://api.example.com/v1' }
    }).catch((err: unknown) => err);
    expect(caughtEmfileError).toBe(emfileError);
    expect(
      processError({
        error: caughtEmfileError,
        url: '/api/support/user/team/update',
        defaultCode: 500
      }).httpStatus
    ).toBe(500);

    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
  });

  it('saves normalized openaiAccount when upstream returns a valid completion', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({ data: { name: 'Valid OpenAI key team' } });
    const createSpy = await mockOpenAICompletionCreate('https://api.openai.com/v1', (spy) => {
      spy.mockResolvedValue({
        choices: [{ message: { content: 'hi' } }]
      });
    });

    await updateTeam({
      teamId: team._id,
      openaiAccount: { key: 'sk-valid-key', baseUrl: '' }
    });

    expect(createSpy).toHaveBeenCalledOnce();
    expect((await teamRepo.findById({ id: team._id }))?.openaiAccount).toEqual({
      key: 'sk-valid-key',
      baseUrl: 'https://api.openai.com/v1'
    });
  });

  it('clears the AI account without an empty $set', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({
      data: {
        name: 'AI account team',
        openaiAccount: { key: 'existing-key', baseUrl: 'https://api.openai.com/v1' }
      }
    });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id, openaiAccount: { key: '', baseUrl: '' } });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { openaiAccount: { key: '', baseUrl: '' } },
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.openaiAccount).toBeUndefined();
  });

  it('clears a workflow variable without an empty $set', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({
      data: {
        name: 'Workflow variable team',
        externalWorkflowVariables: { testVar: 'existing-value' }
      }
    });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({
      teamId: team._id,
      externalWorkflowVariable: { key: 'testVar', value: '' }
    });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { externalWorkflowVariable: { key: 'testVar', value: '' } },
      tx: expect.anything()
    });
    expect(
      (await teamRepo.findById({ id: team._id }))?.externalWorkflowVariables
    ).not.toHaveProperty('testVar');
  });

  it('reads the team without issuing an empty update', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({ data: { name: 'Unchanged team' } });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: {},
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.name).toBe('Unchanged team');
  });

  it('preserves non-empty team updates', async () => {
    const teamRepo = injectRepo(TeamRepoToken);
    const team = await teamRepo.create({ data: { name: 'Original team' } });
    const actualContainer = await vi.importActual<typeof import('@fastgpt/dal/db/container')>(
      '@fastgpt/dal/db/container'
    );
    const update = vi.fn(
      (params: Parameters<TeamRepository['updateSettingsAndReturnPreviousAvatarById']>[0]) =>
        actualContainer.injectRepo(TeamRepoToken).updateSettingsAndReturnPreviousAvatarById(params)
    );
    teamRepoOverrides.updateSettingsAndReturnPreviousAvatarById = update;

    await updateTeam({ teamId: team._id, name: 'Renamed team' });

    expect(update).toHaveBeenCalledExactlyOnceWith({
      id: team._id,
      data: { name: 'Renamed team' },
      tx: expect.anything()
    });
    expect((await teamRepo.findById({ id: team._id }))?.name).toBe('Renamed team');
  });
});

describe('root cross-team member helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('provisions a persistent JIT root member without overwriting tenant team owner', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'tenant-alice', password: 'password' }
      ]
    });
    const tenantTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Alice Tenant Team'
      }
    });
    const tenantOwnerTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        userId: String(tenantOwner._id),
        name: 'Alice',
        nameSortKey: buildTeamMemberNameSortKey('Alice'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active,
        isSetMemberName: true
      }
    });

    const { team, tmb } = await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(String(team._id)).toBe(String(tenantTeam._id));
    expect(tmb.status).toBe(TeamMemberStatusEnum.active);
    expect(tmb.name).toBe('root');
    expect(tmb.isSetMemberName).toBe(true);
    expect(tmb.lastSwitchTime).toBeInstanceOf(Date);
    // 跨租户团队不应持久化写入 role='owner'，保证真实 owner 唯一
    expect(tmb.role).toBeUndefined();

    const resolvedOwner = await getTeamOwner(String(tenantTeam._id));
    expect(String(resolvedOwner?._id)).toBe(String(tenantOwnerTmb._id));

    const rootTmbInfo = await getTmbInfoByTmbId({ tmbId: String(tmb._id) });
    expect(rootTmbInfo.permission.isOwner).toBe(true);
    expect(rootTmbInfo.permission.hasManagePer).toBe(true);

    // 真实事务内传入 tx 读取 tmb 信息（串行执行）结果一致
    const txRootTmbInfo = await runInTransaction((tx) =>
      getTmbInfoByTmbId({ tmbId: String(tmb._id), tx })
    );
    expect(txRootTmbInfo.permission.isOwner).toBe(true);
    expect(txRootTmbInfo.permission.hasManagePer).toBe(true);
    expect(txRootTmbInfo.teamId).toBe(String(tenantTeam._id));
  });

  it('reactivates non-active root member and preserves owner role on root own team', async () => {
    const rootUser = await injectRepo(UserRepoToken).create({
      data: { username: 'root', password: 'password' }
    });
    const rootOwnTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: rootUser._id,
        name: 'Root Own Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(rootOwnTeam._id),
        userId: String(rootUser._id),
        name: 'Owner',
        nameSortKey: buildTeamMemberNameSortKey('Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.forbidden,
        isSetMemberName: true
      }
    });

    const { tmb } = await ensureRootTeamMember({
      targetTeamId: String(rootOwnTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(tmb.status).toBe(TeamMemberStatusEnum.active);
    expect(tmb.role).toBe(TeamMemberRoleEnum.owner);
  });

  it('rejects deleted or missing teams and recovers from duplicate-key race', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'race-owner', password: 'password' }
      ]
    });
    const deletedTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Deleted Team',
        deleteTime: new Date()
      }
    });

    await expect(
      ensureRootTeamMember({
        targetTeamId: String(deletedTeam._id),
        rootUserId: String(rootUser._id)
      })
    ).rejects.toBe(CommonErrEnum.invalidResource);

    const activeTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Race Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(activeTeam._id),
        userId: String(rootUser._id),
        name: 'root',
        nameSortKey: buildTeamMemberNameSortKey('root'),
        status: TeamMemberStatusEnum.leave,
        isSetMemberName: true
      }
    });

    const teamMemberModel = connectionMongo.connection.models[TeamMemberCollectionName];
    const origFindOneAndUpdate = teamMemberModel.findOneAndUpdate.bind(teamMemberModel);
    vi.spyOn(teamMemberModel, 'findOneAndUpdate')
      .mockImplementationOnce((() => ({
        lean: () => Promise.reject(Object.assign(new Error('dup key'), { code: 11000 }))
      })) as any)
      .mockImplementation(origFindOneAndUpdate as any);

    const recovered = await ensureRootTeamMember({
      targetTeamId: String(activeTeam._id),
      rootUserId: String(rootUser._id)
    });
    expect(recovered.tmb.status).toBe(TeamMemberStatusEnum.active);
  });

  it('excludes foreign root JIT, pendingLeave, and leave members from seat counts while counting active and forbidden', async () => {
    const [rootUser, tenantOwner, forbiddenUser, pendingLeaveUser, leftUser] = await injectRepo(
      UserRepoToken
    ).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'quota-owner', password: 'password' },
        { username: 'quota-forbidden', password: 'password' },
        { username: 'quota-pending-leave', password: 'password' },
        { username: 'quota-left', password: 'password' }
      ]
    });
    const tenantTeam = await injectRepo(TeamRepoToken).create({
      data: {
        ownerId: tenantOwner._id,
        name: 'Quota Team'
      }
    });
    await injectRepo(TeamMemberRepoToken).createMany({
      items: [
        {
          teamId: String(tenantTeam._id),
          userId: String(tenantOwner._id),
          name: 'Owner',
          nameSortKey: buildTeamMemberNameSortKey('Owner'),
          role: TeamMemberRoleEnum.owner,
          status: TeamMemberStatusEnum.active
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(forbiddenUser._id),
          name: 'Bob',
          nameSortKey: buildTeamMemberNameSortKey('Bob'),
          status: TeamMemberStatusEnum.forbidden
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(pendingLeaveUser._id),
          name: 'Pending',
          nameSortKey: buildTeamMemberNameSortKey('Pending'),
          status: TeamMemberStatusEnum.pendingLeave
        },
        {
          teamId: String(tenantTeam._id),
          userId: String(leftUser._id),
          name: 'Left',
          nameSortKey: buildTeamMemberNameSortKey('Left'),
          status: TeamMemberStatusEnum.leave
        }
      ]
    });

    // 即使团队套餐上限为 2（已满员），root 仍可进入，且有效席位数仅计 active + forbidden（共 2）
    vi.spyOn(walletSubUtils, 'getTeamStandPlan').mockResolvedValue({
      standard: { maxTeamMember: 2 }
    } as any);

    await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(await countEffectiveTeamMembers(String(tenantTeam._id))).toBe(2);
    await expect(checkTeamMemberLimit(String(tenantTeam._id), 0)).resolves.toBeUndefined();
    await expect(checkTeamMemberLimit(String(tenantTeam._id), 1)).rejects.toBe(
      TeamErrEnum.teamOverSize
    );
  });

  it('protects root member from mutation and identifies foreign root info accurately', async () => {
    const [rootUser, tenantOwner] = await injectRepo(UserRepoToken).createMany({
      items: [
        { username: 'root', password: 'password' },
        { username: 'guard-owner', password: 'password' }
      ]
    });
    const teamRepo = injectRepo(TeamRepoToken);
    const [rootTeam, tenantTeam] = await Promise.all([
      teamRepo.create({ data: { ownerId: rootUser._id, name: 'Root Team' } }),
      teamRepo.create({ data: { ownerId: tenantOwner._id, name: 'Guard Tenant Team' } })
    ]);
    const tenantOwnerTmb = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(tenantTeam._id),
        userId: String(tenantOwner._id),
        name: 'Guard Owner',
        nameSortKey: buildTeamMemberNameSortKey('Guard Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });
    const { tmb: rootTmb } = await ensureRootTeamMember({
      targetTeamId: String(tenantTeam._id),
      rootUserId: String(rootUser._id)
    });

    expect(await getForeignRootMemberInfo(String(rootTeam._id))).toBeNull();
    expect(await getForeignRootMemberInfo(String(tenantTeam._id))).toEqual({
      rootUserId: String(rootUser._id),
      rootTmbId: String(rootTmb._id),
      rootStatus: TeamMemberStatusEnum.active
    });

    await expect(
      assertTargetMemberNotRoot({ tmbIds: [String(tenantOwnerTmb._id)] })
    ).resolves.toBeUndefined();
    await expect(assertTargetMemberNotRoot({ tmbIds: [String(rootTmb._id)] })).rejects.toBe(
      TeamErrEnum.unPermission
    );
    await expect(assertTargetMemberNotRoot({ userIds: [String(rootUser._id)] })).rejects.toBe(
      TeamErrEnum.unPermission
    );
  });
});

describe('getTmbInfoByTmbId concurrent and transactional reads', () => {
  afterEach(() => {
    resetDalRepoOverrides(teamRepoOverrides);
    resetDalRepoOverrides(userRepoOverrides);
    vi.restoreAllMocks();
  });

  it('prevents unhandledRejection when a concurrent read throws synchronously without tx and serializes reads inside runInTransaction', async () => {
    const user = await injectRepo(UserRepoToken).create({
      data: { username: 'tmb-info-owner', password: 'password' }
    });
    const team = await injectRepo(TeamRepoToken).create({
      data: { ownerId: user._id, name: 'Tmb Info Team' }
    });
    const member = await injectRepo(TeamMemberRepoToken).create({
      data: {
        teamId: String(team._id),
        userId: String(user._id),
        name: 'Tmb Owner',
        nameSortKey: buildTeamMemberNameSortKey('Tmb Owner'),
        role: TeamMemberRoleEnum.owner,
        status: TeamMemberStatusEnum.active
      }
    });

    // 1. 实库事务内串行读取未提交修改，无单会话并发竞态
    const inTxInfo = await runInTransaction(async (tx) => {
      await injectRepo(TeamRepoToken).updateProfileById({
        id: String(team._id),
        data: { name: 'Tmb Info Team Updated In Tx' },
        tx
      });
      return getTmbInfoByTmbId({ tmbId: String(member._id), tx });
    });
    expect(inTxInfo.teamName).toBe('Tmb Info Team Updated In Tx');

    // 2. 无 tx 并发读时：先发查询异步 reject、后发查询同步 throw，不得遗留 unhandledRejection
    teamRepoOverrides.listOwnersByIds = vi.fn<TeamRepository['listOwnersByIds']>(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new Error('async-cancellation-read-failed')), 5);
        })
    );
    userRepoOverrides.findUsernameById = vi.fn<UserRepository['findUsernameById']>(() => {
      throw new Error('sync-user-read-failed');
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(getTmbInfoByTmbId({ tmbId: String(member._id) })).rejects.toThrow(
        'sync-user-read-failed'
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
