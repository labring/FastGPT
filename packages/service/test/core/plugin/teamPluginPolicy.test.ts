import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  TeamPluginInstallSourceEnum,
  TeamPluginPolicyStatusEnum,
  TeamPluginRegistrySourceEnum
} from '@fastgpt/global/core/plugin/schema/type';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';

const mocks = vi.hoisted(() => ({
  getPolicy: vi.fn(),
  getPolicyMap: vi.fn(),
  upsertInstalledPolicy: vi.fn(),
  markPluginDeleted: vi.fn(),
  getInstance: vi.fn()
}));

vi.mock('@fastgpt/service/core/plugin/teamInstalledPlugin/service', () => ({
  teamInstalledPluginService: {
    getPolicy: mocks.getPolicy,
    getPolicyMap: mocks.getPolicyMap,
    upsertInstalledPolicy: mocks.upsertInstalledPolicy,
    markPluginDeleted: mocks.markPluginDeleted
  }
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: mocks.getInstance
  }
}));

import {
  assertDebugToolSourceAccess,
  assertTeamPluginInstallEnabled,
  assertTeamPluginInstalled,
  assertTeamPluginSourceAccess,
  getTeamPluginPolicy,
  getTeamPluginPolicyMap,
  getTeamPluginPolicyStatus,
  resolveTeamPluginList,
  setTeamPluginDeleted,
  upsertTeamInstalledPluginPolicy
} from '@fastgpt/service/core/plugin/teamPluginPolicy';

describe('assertTeamPluginInstallEnabled', () => {
  const originalConfig = global.systemInstanceConfig;

  afterEach(() => {
    global.systemInstanceConfig = originalConfig;
  });

  it('allows installation only when the feature is explicitly enabled', () => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    getTestInstanceConfig().feature.enableTeamPluginUpload = true;

    expect(() => assertTeamPluginInstallEnabled()).not.toThrow();
  });

  it.each([false, undefined])('rejects when the feature flag is %s', (enabled) => {
    global.systemInstanceConfig = createDefaultInstanceConfig();
    if (enabled !== undefined) getTestInstanceConfig().feature.enableTeamPluginUpload = enabled;

    expect(() => assertTeamPluginInstallEnabled()).toThrow(TeamErrEnum.teamPluginInstallDisabled);
  });
});

describe('assertTeamPluginSourceAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects a source owned by another team before reading policy', async () => {
    await expect(
      assertTeamPluginSourceAccess({
        teamId: 'team-a',
        source: 'teamId:team-b',
        pluginId: 'weather'
      })
    ).rejects.toBe('plugin.team_source_forbidden');

    expect(mocks.getPolicy).not.toHaveBeenCalled();
  });

  it('allows an installed plugin from the current team source', async () => {
    mocks.getPolicy.mockResolvedValueOnce({
      _id: createEntityId(),
      teamId: 'team-a',
      pluginId: 'weather',
      pluginType: 'tool',
      status: TeamPluginPolicyStatusEnum.installed,
      confirmedPermissions: [],
      installed: true
    });

    await expect(
      assertTeamPluginSourceAccess({
        teamId: 'team-a',
        source: 'teamId:team-a',
        pluginId: 'weather'
      })
    ).resolves.toBe('teamId:team-a');

    expect(mocks.getPolicy).toHaveBeenCalledWith({
      teamId: 'team-a',
      pluginId: 'weather',
      tx: undefined,
      useReadReplica: undefined
    });
  });

  it('rejects when policy is missing or deleted', async () => {
    mocks.getPolicy.mockResolvedValueOnce(null);
    await expect(
      assertTeamPluginSourceAccess({
        teamId: 'team-a',
        source: 'teamId:team-a',
        pluginId: 'weather'
      })
    ).rejects.toBe('plugin.team_not_installed');

    mocks.getPolicy.mockResolvedValueOnce({
      _id: createEntityId(),
      teamId: 'team-a',
      pluginId: 'weather',
      pluginType: 'tool',
      status: TeamPluginPolicyStatusEnum.deleted,
      confirmedPermissions: [],
      installed: false
    });
    await expect(
      assertTeamPluginSourceAccess({
        teamId: 'team-a',
        source: 'teamId:team-a',
        pluginId: 'weather'
      })
    ).rejects.toBe('plugin.team_not_installed');
  });

  it('fails closed when policy status degrades to unknown even if legacy installed boolean is true', async () => {
    const unknownPolicy = {
      _id: createEntityId(),
      teamId: 'team-a',
      pluginId: 'weather',
      pluginType: 'tool' as const,
      status: UNKNOWN_ENUM_VALUE,
      confirmedPermissions: [],
      installed: true
    };
    expect(getTeamPluginPolicyStatus(unknownPolicy)).toBe(UNKNOWN_ENUM_VALUE);

    mocks.getPolicy.mockResolvedValueOnce(unknownPolicy);
    await expect(assertTeamPluginInstalled({ teamId: 'team-a', pluginId: 'weather' })).rejects.toBe(
      'plugin.team_not_installed'
    );

    // 保留 v4.14.10 仅写 installed 布尔值、缺失 status 的历史兼容语义
    expect(
      getTeamPluginPolicyStatus({
        _id: createEntityId(),
        teamId: 'team-a',
        pluginId: 'legacy-installed',
        pluginType: 'tool',
        installed: true
      })
    ).toBe(TeamPluginPolicyStatusEnum.installed);
    expect(
      getTeamPluginPolicyStatus({
        _id: createEntityId(),
        teamId: 'team-a',
        pluginId: 'legacy-deleted',
        pluginType: 'tool',
        installed: false
      })
    ).toBe(TeamPluginPolicyStatusEnum.deleted);
  });
});

describe('resolveTeamPluginList unknown policy status handling', () => {
  const createTeamTool = (pluginId: string) => ({
    id: `systemTool-${pluginId}`,
    version: '1.0.0',
    status: PluginStatusEnum.Normal,
    source: 'teamId:team-a',
    isToolSet: false,
    avatar: '',
    name: pluginId,
    intro: '',
    author: '',
    tags: [],
    currentCost: 0,
    systemKeyCost: 0,
    hasTokenFee: false,
    hasSystemSecret: false,
    systemSecretStatus: SystemToolSystemSecretStatusEnum.none
  });

  it('hides unknown-status team plugins by default and surfaces unknown without fabricating deleted placeholders when includeDeleted is true', () => {
    const policyMap = new Map([
      [
        'suspended-live',
        {
          _id: createEntityId(),
          teamId: 'team-a',
          pluginId: 'suspended-live',
          pluginType: 'tool' as const,
          status: UNKNOWN_ENUM_VALUE,
          installed: true
        }
      ],
      [
        'suspended-orphan',
        {
          _id: createEntityId(),
          teamId: 'team-a',
          pluginId: 'suspended-orphan',
          pluginType: 'tool' as const,
          status: UNKNOWN_ENUM_VALUE,
          installed: true
        }
      ]
    ]);

    expect(
      resolveTeamPluginList({
        teamId: 'team-a',
        tools: [createTeamTool('suspended-live')],
        policyMap,
        canManage: true
      })
    ).toEqual([]);

    const withDeleted = resolveTeamPluginList({
      teamId: 'team-a',
      tools: [createTeamTool('suspended-live')],
      policyMap,
      filter: { includeDeleted: true, source: 'team' },
      canManage: true
    });
    expect(withDeleted).toHaveLength(1);
    expect(withDeleted[0]).toMatchObject({
      id: 'systemTool-suspended-live',
      registrySource: TeamPluginRegistrySourceEnum.team,
      teamInstallStatus: UNKNOWN_ENUM_VALUE
    });
  });
});

describe('assertDebugToolSourceAccess', () => {
  it('allows debug source owned by the current member', async () => {
    await expect(
      assertDebugToolSourceAccess({
        tmbId: 'tmb-a',
        source: 'debug:tmbId:tmb-a'
      })
    ).resolves.toBe('debug:tmbId:tmb-a');
  });

  it('rejects missing or empty tmbId', async () => {
    await expect(
      assertDebugToolSourceAccess({
        source: 'debug:tmbId:tmb-a'
      })
    ).rejects.toBe('plugin.debug_tmb_id_required');

    await expect(
      assertDebugToolSourceAccess({
        tmbId: '',
        source: 'debug:tmbId:tmb-a'
      })
    ).rejects.toBe('plugin.debug_tmb_id_required');
  });

  it('rejects debug source owned by another member or malformed source', async () => {
    await expect(
      assertDebugToolSourceAccess({
        tmbId: 'tmb-attacker',
        source: 'debug:tmbId:tmb-victim'
      })
    ).rejects.toBe('plugin.debug_source_forbidden');

    await expect(
      assertDebugToolSourceAccess({
        tmbId: 'tmb-a',
        source: 'debug:tmbId:tmb-a:extra'
      })
    ).rejects.toBe('plugin.debug_source_forbidden');
  });
});

describe('teamPluginPolicy service delegation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('delegates policy reads, upserts, and deletes to teamInstalledPluginService with tx', async () => {
    const fakeTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const teamId = createEntityId();
    const policyMap = new Map();
    const samplePolicy = {
      _id: createEntityId(),
      teamId,
      pluginType: 'tool' as const,
      pluginId: 'weather',
      status: TeamPluginPolicyStatusEnum.installed,
      confirmedPermissions: ['read']
    };

    mocks.getPolicyMap.mockResolvedValueOnce(policyMap);
    mocks.getPolicy.mockResolvedValueOnce(samplePolicy);
    mocks.upsertInstalledPolicy.mockResolvedValueOnce(samplePolicy);
    mocks.markPluginDeleted.mockResolvedValueOnce({
      ...samplePolicy,
      status: TeamPluginPolicyStatusEnum.deleted,
      installed: false
    });

    expect(await getTeamPluginPolicyMap(teamId, { tx: fakeTx, useReadReplica: true })).toBe(
      policyMap
    );
    expect(mocks.getPolicyMap).toHaveBeenCalledWith({
      teamId,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(
      await getTeamPluginPolicy({ teamId, pluginId: 'weather', tx: fakeTx, useReadReplica: false })
    ).toBe(samplePolicy);
    expect(mocks.getPolicy).toHaveBeenCalledWith({
      teamId,
      pluginId: 'weather',
      tx: fakeTx,
      useReadReplica: false
    });

    expect(
      await upsertTeamInstalledPluginPolicy({
        teamId,
        tmbId: 'tmb-1',
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-1',
        installSource: TeamPluginInstallSourceEnum.upload,
        confirmedPermissions: ['read'],
        packageSource: { uploadedFileName: 'weather.pkg' },
        tx: fakeTx
      })
    ).toBe(samplePolicy);
    expect(mocks.upsertInstalledPolicy).toHaveBeenCalledWith({
      teamId,
      tmbId: 'tmb-1',
      pluginId: 'weather',
      version: '1.0.0',
      etag: 'etag-1',
      installSource: TeamPluginInstallSourceEnum.upload,
      confirmedPermissions: ['read'],
      packageSource: { uploadedFileName: 'weather.pkg' },
      tx: fakeTx
    });

    const deleted = await setTeamPluginDeleted({
      teamId,
      tmbId: 'tmb-1',
      pluginId: 'weather',
      tx: fakeTx
    });
    expect(deleted?.status).toBe(TeamPluginPolicyStatusEnum.deleted);
    expect(mocks.markPluginDeleted).toHaveBeenCalledWith({
      teamId,
      tmbId: 'tmb-1',
      pluginId: 'weather',
      tx: fakeTx
    });
  });
});
