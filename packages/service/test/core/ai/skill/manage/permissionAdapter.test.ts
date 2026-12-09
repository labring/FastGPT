import { describe, expect, it, vi } from 'vitest';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import type {
  AgentSkillRepository,
  AgentSkillTransferItemDTO,
  AgentSkillTreeLinkDTO
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { bridgeClientSessionToDbSession } from '@fastgpt/service/common/mongo/sessionRun';
import { findSkillAndAllChildren } from '@fastgpt/service/core/ai/skill/manage/folder';
import { createAgentSkillTreePermissionAdapter } from '@fastgpt/service/core/ai/skill/manage/permissionAdapter';
import { transferMemberSkills } from '@fastgpt/service/core/ai/skill/manage/transfer';
import { updateCurrentVersion } from '@fastgpt/service/core/ai/skill/manage/update';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const agentSkillRepoOverrides = vi.hoisted(
  (): Partial<
    Pick<
      AgentSkillRepository,
      'listTeamTransferItems' | 'reassignOwnerByIds' | 'bindCurrentVersion' | 'findSubtree'
    >
  > => ({})
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AgentSkillRepository',
    overrides: agentSkillRepoOverrides
  });
});

const createTreeLink = (overrides: Partial<AgentSkillTreeLinkDTO> = {}): AgentSkillTreeLinkDTO => ({
  _id: '68ad85a7463006c963799a01',
  parentId: null,
  type: AgentSkillTypeEnum.skill,
  inheritPermission: true,
  ...overrides
});

const createTransferItem = (
  overrides: Partial<AgentSkillTransferItemDTO> = {}
): AgentSkillTransferItemDTO => ({
  _id: '68ad85a7463006c963799a01',
  name: 'Skill A',
  type: AgentSkillTypeEnum.skill,
  deleteTime: null,
  ...overrides
});

describe('createAgentSkillTreePermissionAdapter', () => {
  it('short-circuits empty parentIds and forwards findDirectChildren / setInheritPermission with tx', async () => {
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const findChildrenLinksByParentIds = vi
      .fn<AgentSkillRepository['findChildrenLinksByParentIds']>()
      .mockResolvedValue([
        createTreeLink({
          _id: '68ad85a7463006c963799a02',
          parentId: '68ad85a7463006c963799a01',
          inheritPermission: false
        })
      ]);
    const setInheritPermission = vi
      .fn<AgentSkillRepository['setInheritPermission']>()
      .mockResolvedValue(true);

    const adapter = createAgentSkillTreePermissionAdapter({
      agentSkillRepo: {
        findChildrenLinksByParentIds,
        setInheritPermission
      }
    });

    await expect(
      adapter.findDirectChildren({ teamId: '68ad85a7463006c963799a00', parentIds: [], tx })
    ).resolves.toEqual([]);
    expect(findChildrenLinksByParentIds).not.toHaveBeenCalled();

    const children = await adapter.findDirectChildren({
      teamId: '68ad85a7463006c963799a00',
      parentIds: ['68ad85a7463006c963799a01'],
      tx
    });
    expect(findChildrenLinksByParentIds).toHaveBeenCalledExactlyOnceWith({
      teamId: '68ad85a7463006c963799a00',
      parentIds: ['68ad85a7463006c963799a01'],
      includeDeleted: true,
      tx
    });
    expect(children).toEqual([
      {
        _id: '68ad85a7463006c963799a02',
        parentId: '68ad85a7463006c963799a01',
        inheritPermission: false
      }
    ]);

    await adapter.setInheritPermission({
      teamId: '68ad85a7463006c963799a00',
      resourceId: '68ad85a7463006c963799a02',
      inheritPermission: true,
      tx
    });
    expect(setInheritPermission).toHaveBeenCalledExactlyOnceWith({
      id: '68ad85a7463006c963799a02',
      teamId: '68ad85a7463006c963799a00',
      inheritPermission: true,
      tx
    });
  });

  it('completes without throwing when setInheritPermission matches zero rows (parity with Mongoose updateOne)', async () => {
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const setInheritPermission = vi
      .fn<AgentSkillRepository['setInheritPermission']>()
      .mockResolvedValue(false);

    const adapter = createAgentSkillTreePermissionAdapter({
      agentSkillRepo: {
        findChildrenLinksByParentIds: vi.fn<AgentSkillRepository['findChildrenLinksByParentIds']>(),
        setInheritPermission
      }
    });

    await expect(
      adapter.setInheritPermission({
        teamId: '68ad85a7463006c963799a00',
        resourceId: '68ad85a7463006c963799a02',
        inheritPermission: true,
        tx
      })
    ).resolves.toBeUndefined();
  });
});

describe('skill manage dual-session fail-closed guard', () => {
  it('rejects mismatched ClientSession and DbSession before hitting repository', async () => {
    resetDalRepoOverrides(agentSkillRepoOverrides);
    const bindCurrentVersion = vi.fn<AgentSkillRepository['bindCurrentVersion']>();
    const findSubtreeCalls: unknown[] = [];
    agentSkillRepoOverrides.bindCurrentVersion = bindCurrentVersion;
    agentSkillRepoOverrides.findSubtree = async (params: unknown) => {
      findSubtreeCalls.push(params);
      throw new Error('findSubtree should not be called');
    };

    const sessionA = await connectionMongo.startSession();
    const sessionB = await connectionMongo.startSession();
    try {
      const txA = bridgeClientSessionToDbSession(sessionA, 'main')!;
      const { session: nonMongoTx } = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });

      await expect(
        updateCurrentVersion({
          skillId: '68ad85a7463006c963799a01',
          currentVersionId: '68ad85a7463006c963799a09',
          runtimeSkills: [],
          tx: txA,
          session: sessionB
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        findSkillAndAllChildren({
          teamId: '68ad85a7463006c963799a00',
          skillId: '68ad85a7463006c963799a01',
          tx: nonMongoTx,
          session: sessionA
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        findSkillAndAllChildren({
          teamId: '68ad85a7463006c963799a00',
          skillId: '68ad85a7463006c963799a01',
          fields: '_id',
          tx: nonMongoTx,
          session: sessionA
        })
      ).rejects.toThrow(DbConfigurationError);

      await expect(
        findSkillAndAllChildren({
          teamId: '68ad85a7463006c963799a00',
          skillId: '68ad85a7463006c963799a01',
          fields: '_id parentId',
          tx: nonMongoTx,
          session: sessionA
        })
      ).rejects.toThrow(DbConfigurationError);

      expect(bindCurrentVersion).not.toHaveBeenCalled();
      expect(findSubtreeCalls).toEqual([]);
    } finally {
      await sessionA.endSession();
      await sessionB.endSession();
    }
  });
});

describe('transferMemberSkills', () => {
  it('transfers owned skill rows in transaction and reports active skills and folders', async () => {
    resetDalRepoOverrides(agentSkillRepoOverrides);
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    const listTeamTransferItems = vi
      .fn<AgentSkillRepository['listTeamTransferItems']>()
      .mockResolvedValue([
        createTransferItem({ _id: '68ad85a7463006c963799a01', name: 'Active Skill' }),
        createTransferItem({
          _id: '68ad85a7463006c963799a02',
          type: AgentSkillTypeEnum.folder,
          name: 'Owned Folder'
        }),
        createTransferItem({
          _id: '68ad85a7463006c963799a03',
          name: 'Soft Deleted Skill',
          deleteTime: new Date('2026-01-01T00:00:00.000Z')
        })
      ]);
    const reassignOwnerByIds = vi
      .fn<AgentSkillRepository['reassignOwnerByIds']>()
      .mockResolvedValue(3);
    agentSkillRepoOverrides.listTeamTransferItems = listTeamTransferItems;
    agentSkillRepoOverrides.reassignOwnerByIds = reassignOwnerByIds;

    const result = await transferMemberSkills({
      teamId: '68ad85a7463006c963799a00',
      fromTmbId: '68ad85a7463006c963799a10',
      toTmbId: '68ad85a7463006c963799a20',
      tx
    });

    expect(listTeamTransferItems).toHaveBeenCalledExactlyOnceWith({
      teamId: '68ad85a7463006c963799a00',
      tmbId: '68ad85a7463006c963799a10',
      includeDeleted: true,
      tx
    });
    expect(reassignOwnerByIds).toHaveBeenCalledExactlyOnceWith({
      teamId: '68ad85a7463006c963799a00',
      ids: ['68ad85a7463006c963799a01', '68ad85a7463006c963799a02', '68ad85a7463006c963799a03'],
      fromTmbId: '68ad85a7463006c963799a10',
      toTmbId: '68ad85a7463006c963799a20',
      tx
    });
    expect(result).toEqual({
      ids: ['68ad85a7463006c963799a01', '68ad85a7463006c963799a02', '68ad85a7463006c963799a03'],
      resources: [
        { kind: 'skill', name: 'Active Skill' },
        { kind: 'skillFolder', name: 'Owned Folder' }
      ]
    });
  });

  it('short-circuits write when member owns no skills', async () => {
    resetDalRepoOverrides(agentSkillRepoOverrides);
    const listTeamTransferItems = vi
      .fn<AgentSkillRepository['listTeamTransferItems']>()
      .mockResolvedValue([]);
    const reassignOwnerByIds = vi.fn<AgentSkillRepository['reassignOwnerByIds']>();
    agentSkillRepoOverrides.listTeamTransferItems = listTeamTransferItems;
    agentSkillRepoOverrides.reassignOwnerByIds = reassignOwnerByIds;

    await expect(
      transferMemberSkills({
        teamId: '68ad85a7463006c963799a00',
        fromTmbId: '68ad85a7463006c963799a10',
        toTmbId: '68ad85a7463006c963799a20'
      })
    ).resolves.toEqual({ ids: [], resources: [] });
    expect(reassignOwnerByIds).not.toHaveBeenCalled();
  });
});
