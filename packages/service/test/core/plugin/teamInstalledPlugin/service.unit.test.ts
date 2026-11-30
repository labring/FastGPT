import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  TeamPluginInstallSourceEnum,
  TeamPluginPolicyStatusEnum
} from '@fastgpt/global/core/plugin/schema/type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type {
  TeamInstalledPluginDomainDTO,
  TeamInstalledPluginRepository
} from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type';
import { TeamInstalledPluginService } from '@fastgpt/service/core/plugin/teamInstalledPlugin/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const buildSamplePolicy = (
  overrides: Partial<TeamInstalledPluginDomainDTO> = {}
): TeamInstalledPluginDomainDTO => ({
  _id: createEntityId(),
  teamId: createEntityId(),
  pluginType: 'tool',
  pluginId: 'weather',
  version: '1.0.0',
  etag: 'etag-1',
  installSource: TeamPluginInstallSourceEnum.marketplace,
  status: TeamPluginPolicyStatusEnum.installed,
  confirmedPermissions: ['read'],
  installed: true,
  ...overrides
});

const createMockRepo = () => {
  const findById = vi.fn<TeamInstalledPluginRepository['findById']>(async () => null);
  const findByTeamAndPlugin = vi.fn<TeamInstalledPluginRepository['findByTeamAndPlugin']>(
    async () => null
  );
  const listByTeam = vi.fn<TeamInstalledPluginRepository['listByTeam']>(async () => []);
  const upsertInstalled = vi.fn<TeamInstalledPluginRepository['upsertInstalled']>(
    async ({ data }): Promise<TeamInstalledPluginDomainDTO> => ({
      _id: data._id ?? createEntityId(),
      teamId: data.teamId,
      pluginType: 'tool',
      pluginId: data.pluginId,
      version: data.version,
      etag: data.etag,
      installSource: data.installSource,
      status: TeamPluginPolicyStatusEnum.installed,
      packageSource: data.packageSource,
      confirmedPermissions: data.confirmedPermissions ?? [],
      permissionsConfirmedAt: data.now,
      installedByTmbId: data.tmbId,
      installedAt: data.now,
      updatedByTmbId: data.tmbId,
      updatedAt: data.now,
      createTime: data.now,
      updateTime: data.now,
      installed: true
    })
  );
  const markDeleted = vi.fn<TeamInstalledPluginRepository['markDeleted']>(async () => null);
  const deleteByTeam = vi.fn<TeamInstalledPluginRepository['deleteByTeam']>(async () => 0);

  const repo: TeamInstalledPluginRepository = {
    findById,
    findByTeamAndPlugin,
    listByTeam,
    upsertInstalled,
    markDeleted,
    deleteByTeam
  };

  return {
    repo,
    findById,
    findByTeamAndPlugin,
    listByTeam,
    upsertInstalled,
    markDeleted,
    deleteByTeam
  };
};

describe('TeamInstalledPluginService (DI unit tests)', () => {
  it('lists policies and builds pluginId -> policy map while forwarding tx and useReadReplica', async () => {
    const mocks = createMockRepo();
    const service = new TeamInstalledPluginService({ teamInstalledPluginRepo: mocks.repo });
    const teamId = createEntityId();
    const fakeTx = createTestDbSession();

    const p1 = buildSamplePolicy({ teamId, pluginId: 'weather' });
    const p2 = buildSamplePolicy({
      teamId,
      pluginId: 'search',
      status: TeamPluginPolicyStatusEnum.deleted,
      installed: false
    });
    mocks.listByTeam.mockResolvedValueOnce([p1, p2]);

    const list = await service.listByTeam({
      teamId,
      status: TeamPluginPolicyStatusEnum.installed,
      tx: fakeTx,
      useReadReplica: true
    });
    expect(list).toEqual([p1, p2]);
    expect(mocks.listByTeam).toHaveBeenCalledWith({
      teamId,
      status: TeamPluginPolicyStatusEnum.installed,
      tx: fakeTx,
      useReadReplica: true
    });

    mocks.listByTeam.mockResolvedValueOnce([p1, p2]);
    const policyMap = await service.getPolicyMap({
      teamId,
      tx: fakeTx,
      useReadReplica: true
    });
    expect(policyMap.size).toBe(2);
    expect(policyMap.get('weather')).toEqual(p1);
    expect(policyMap.get('search')).toEqual(p2);
  });

  it('forwards getPolicy arguments and handles hit/miss', async () => {
    const mocks = createMockRepo();
    const service = new TeamInstalledPluginService({ teamInstalledPluginRepo: mocks.repo });
    const teamId = createEntityId();
    const fakeTx = createTestDbSession();
    const policy = buildSamplePolicy({ teamId, pluginId: 'weather' });

    mocks.findByTeamAndPlugin.mockResolvedValueOnce(policy);
    expect(
      await service.getPolicy({
        teamId,
        pluginId: 'weather',
        tx: fakeTx,
        useReadReplica: false
      })
    ).toEqual(policy);
    expect(mocks.findByTeamAndPlugin).toHaveBeenCalledWith({
      teamId,
      pluginId: 'weather',
      tx: fakeTx,
      useReadReplica: false
    });

    mocks.findByTeamAndPlugin.mockResolvedValueOnce(null);
    expect(await service.getPolicy({ teamId, pluginId: 'missing' })).toBeNull();
  });

  it('injects clock and default confirmedPermissions on upsertInstalledPolicy', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitNow = new Date('2026-11-30T08:00:00.000Z');
    const teamId = createEntityId();
    const fakeTx = createTestDbSession();
    const service = new TeamInstalledPluginService({
      teamInstalledPluginRepo: mocks.repo,
      now: () => fixedNow
    });

    const saved = await service.upsertInstalledPolicy({
      teamId,
      tmbId: 'tmb-1',
      pluginId: 'weather',
      version: '1.0.0',
      etag: 'etag-1',
      installSource: TeamPluginInstallSourceEnum.upload,
      packageSource: { uploadedFileName: 'weather.pkg' },
      tx: fakeTx
    });

    expect(saved.confirmedPermissions).toEqual([]);
    expect(saved.updateTime).toEqual(fixedNow);
    expect(mocks.upsertInstalled).toHaveBeenCalledWith({
      data: {
        teamId,
        tmbId: 'tmb-1',
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-1',
        installSource: TeamPluginInstallSourceEnum.upload,
        confirmedPermissions: [],
        packageSource: { uploadedFileName: 'weather.pkg' },
        now: fixedNow
      },
      tx: fakeTx
    });

    await service.upsertInstalledPolicy({
      teamId,
      tmbId: 'tmb-2',
      pluginId: 'search',
      installSource: TeamPluginInstallSourceEnum.marketplace,
      confirmedPermissions: ['user:read'],
      now: explicitNow
    });

    expect(mocks.upsertInstalled).toHaveBeenLastCalledWith({
      data: {
        teamId,
        tmbId: 'tmb-2',
        pluginId: 'search',
        version: undefined,
        etag: undefined,
        installSource: TeamPluginInstallSourceEnum.marketplace,
        confirmedPermissions: ['user:read'],
        packageSource: undefined,
        now: explicitNow
      },
      tx: undefined
    });
  });

  it('delegates markPluginDeleted with injected or explicit clock and tx', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:30:00.000Z');
    const teamId = createEntityId();
    const fakeTx = createTestDbSession();
    const service = new TeamInstalledPluginService({
      teamInstalledPluginRepo: mocks.repo,
      now: () => fixedNow
    });

    const deleted = buildSamplePolicy({
      teamId,
      pluginId: 'weather',
      status: TeamPluginPolicyStatusEnum.deleted,
      installed: false,
      deletedByTmbId: 'tmb-admin',
      deletedAt: fixedNow
    });
    mocks.markDeleted.mockResolvedValueOnce(deleted);

    expect(
      await service.markPluginDeleted({
        teamId,
        tmbId: 'tmb-admin',
        pluginId: 'weather',
        tx: fakeTx
      })
    ).toEqual(deleted);
    expect(mocks.markDeleted).toHaveBeenCalledWith({
      data: {
        teamId,
        pluginId: 'weather',
        deletedByTmbId: 'tmb-admin',
        now: fixedNow
      },
      tx: fakeTx
    });

    mocks.markDeleted.mockResolvedValueOnce(null);
    expect(
      await service.markPluginDeleted({
        teamId,
        tmbId: 'tmb-admin',
        pluginId: 'missing'
      })
    ).toBeNull();
  });

  it('delegates deleteByTeam with tx', async () => {
    const mocks = createMockRepo();
    const teamId = createEntityId();
    const fakeTx = createTestDbSession();
    const service = new TeamInstalledPluginService({
      teamInstalledPluginRepo: mocks.repo
    });

    mocks.deleteByTeam.mockResolvedValueOnce(3);
    expect(await service.deleteByTeam({ teamId, tx: fakeTx })).toBe(3);
    expect(mocks.deleteByTeam).toHaveBeenCalledWith({
      teamId,
      tx: fakeTx
    });
  });
});
