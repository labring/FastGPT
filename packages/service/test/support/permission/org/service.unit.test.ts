import { describe, expect, it, vi } from 'vitest';
import type { OrgDTO, OrgRepository } from '@fastgpt/dal/db/repos/org/repo.type';
import type { OrgMemberRepository } from '@fastgpt/dal/db/repos/orgMember/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OrgService } from '@fastgpt/service/support/permission/org/service';

const createStubOrgRepo = (overrides: Partial<OrgRepository> = {}): OrgRepository => ({
  findTreeDisplayById: vi.fn(),
  findTreeNodeById: vi.fn(),
  findDisplayById: vi.fn(),
  findRootByTeam: vi.fn(),
  findTeamOrgIds: vi.fn(),
  listIdsByTeamAndPathIds: vi.fn(),
  listPathsByIds: vi.fn(),
  listPathsByTeamAndPathPrefix: vi.fn(),
  listPathIdsByTeam: vi.fn(),
  existsByTeamAndPathPrefix: vi.fn(),
  listNamesByIds: vi.fn(),
  listNamePathIdsByIds: vi.fn(),
  listNamesByTeam: vi.fn(),
  listDisplaysByIds: vi.fn(),
  listAuditDisplaysByIds: vi.fn(),
  listTreeDisplaysByTeam: vi.fn(),
  listTreeNodesByIds: vi.fn(),
  listTreeNodesByTeamPathIds: vi.fn(),
  listByTeam: vi.fn(),
  countByTeamAndPath: vi.fn(),
  create: vi.fn(),
  createMany: vi.fn(),
  updateNonRootById: vi.fn(),
  updatePaths: vi.fn(),
  deleteById: vi.fn(),
  deleteByTeam: vi.fn(),
  ...overrides
});

const createStubOrgMemberRepo = (
  overrides: Partial<OrgMemberRepository> = {}
): OrgMemberRepository => ({
  listOrgIdsByTeamAndTmb: vi.fn(),
  listTmbIdsByTeamAndOrgIds: vi.fn(),
  listByOrgIds: vi.fn(),
  listByTeam: vi.fn(),
  listByTmbs: vi.fn(),
  existsByTeamOrgAndTmb: vi.fn(),
  countByTeamAndOrg: vi.fn(),
  createMany: vi.fn(),
  replaceByTeamAndOrg: vi.fn(),
  deleteOne: vi.fn(),
  deleteByTeamAndOrg: vi.fn(),
  deleteByTeamAndTmb: vi.fn(),
  deleteByTeam: vi.fn(),
  ...overrides
});

const makeOrgDto = (overrides: Partial<OrgDTO> = {}): OrgDTO => ({
  _id: createEntityId(),
  teamId: createEntityId(),
  pathId: 'org-1',
  path: '/root',
  name: 'Engineering',
  updateTime: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides
});

describe('OrgService (L0 unit)', () => {
  it('short-circuits getOrgIdSetWithParentByTmbId when member belongs to no orgs', async () => {
    const listOrgIdsByTeamAndTmb = vi
      .fn<OrgMemberRepository['listOrgIdsByTeamAndTmb']>()
      .mockResolvedValueOnce([]);
    const listPathsByIds = vi.fn<OrgRepository['listPathsByIds']>();
    const listIdsByTeamAndPathIds = vi.fn<OrgRepository['listIdsByTeamAndPathIds']>();
    const service = new OrgService({
      orgRepo: createStubOrgRepo({ listPathsByIds, listIdsByTeamAndPathIds }),
      orgMemberRepo: createStubOrgMemberRepo({ listOrgIdsByTeamAndTmb })
    });
    const teamId = createEntityId();
    const tmbId = createEntityId();

    const result = await service.getOrgIdSetWithParentByTmbId({ teamId, tmbId });
    expect(result).toEqual(new Set());
    expect(listPathsByIds).not.toHaveBeenCalled();
    expect(listIdsByTeamAndPathIds).not.toHaveBeenCalled();
  });

  it('merges direct org IDs and ancestor org IDs while forwarding tx', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const rootId = createEntityId();
    const parentId = createEntityId();
    const leafId = createEntityId();
    const listOrgIdsByTeamAndTmb = vi
      .fn<OrgMemberRepository['listOrgIdsByTeamAndTmb']>()
      .mockResolvedValueOnce([
        { _id: createEntityId(), orgId: leafId },
        { _id: createEntityId(), orgId: leafId }
      ]);
    const listPathsByIds = vi
      .fn<OrgRepository['listPathsByIds']>()
      .mockResolvedValueOnce([{ _id: leafId, path: '/root/parent' }]);
    const listIdsByTeamAndPathIds = vi
      .fn<OrgRepository['listIdsByTeamAndPathIds']>()
      .mockResolvedValueOnce([rootId, parentId]);
    const service = new OrgService({
      orgRepo: createStubOrgRepo({ listPathsByIds, listIdsByTeamAndPathIds }),
      orgMemberRepo: createStubOrgMemberRepo({ listOrgIdsByTeamAndTmb })
    });
    const managed = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: { id: 'tx-org' }
    });

    try {
      const result = await service.getOrgIdSetWithParentByTmbId({
        teamId,
        tmbId,
        tx: managed.session
      });
      expect(result).toEqual(new Set([leafId, rootId, parentId]));
      expect(listPathsByIds).toHaveBeenCalledWith({
        ids: [leafId],
        tx: managed.session
      });
      expect(listIdsByTeamAndPathIds).toHaveBeenCalledWith({
        teamId,
        pathIds: ['root', 'parent'],
        tx: managed.session
      });
    } finally {
      managed.dispose('committed');
    }
  });

  it('skips ancestor query when member only belongs to root org with empty path', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const rootId = createEntityId();
    const listOrgIdsByTeamAndTmb = vi
      .fn<OrgMemberRepository['listOrgIdsByTeamAndTmb']>()
      .mockResolvedValueOnce([{ _id: createEntityId(), orgId: rootId }]);
    const listPathsByIds = vi
      .fn<OrgRepository['listPathsByIds']>()
      .mockResolvedValueOnce([{ _id: rootId, path: '' }]);
    const listIdsByTeamAndPathIds = vi.fn<OrgRepository['listIdsByTeamAndPathIds']>();
    const service = new OrgService({
      orgRepo: createStubOrgRepo({ listPathsByIds, listIdsByTeamAndPathIds }),
      orgMemberRepo: createStubOrgMemberRepo({ listOrgIdsByTeamAndTmb })
    });

    const result = await service.getOrgIdSetWithParentByTmbId({ teamId, tmbId });
    expect(result).toEqual(new Set([rootId]));
    expect(listIdsByTeamAndPathIds).not.toHaveBeenCalled();
  });

  it('creates root org with ROOT name and empty path', async () => {
    const teamId = createEntityId();
    const created = makeOrgDto({ teamId, name: 'ROOT', path: '' });
    const create = vi.fn<OrgRepository['create']>().mockResolvedValueOnce(created);
    const service = new OrgService({
      orgRepo: createStubOrgRepo({ create }),
      orgMemberRepo: createStubOrgMemberRepo()
    });

    expect(await service.createRootOrg({ teamId })).toEqual(created);
    expect(create).toHaveBeenCalledWith({
      data: { teamId, name: 'ROOT', path: '' },
      tx: undefined
    });
  });
});
