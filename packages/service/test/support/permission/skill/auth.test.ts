import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import {
  ManagePermissionVal,
  OwnerPermissionVal,
  OwnerRoleVal,
  ReadPermissionVal,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';

import type {
  AgentSkillListItemDTO,
  AgentSkillNodeDTO,
  AgentSkillRepository
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const agentSkillRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillRepository, 'findActiveById' | 'findNodeById'>> => ({})
);

const {
  mockFindActiveById,
  mockFindNodeById,
  mockGetTmbInfoByTmbId,
  mockGetTmbPermission,
  mockParseHeaderCert
} = vi.hoisted(() => ({
  mockFindActiveById: vi.fn<AgentSkillRepository['findActiveById']>(),
  mockFindNodeById: vi.fn<AgentSkillRepository['findNodeById']>(),
  mockGetTmbInfoByTmbId: vi.fn(),
  mockGetTmbPermission: vi.fn(),
  mockParseHeaderCert: vi.fn()
}));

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

vi.mock('@fastgpt/service/support/user/team/controller', () => ({
  getTmbInfoByTmbId: mockGetTmbInfoByTmbId
}));

vi.mock('@fastgpt/service/support/permission/controller', () => ({
  getTmbPermission: mockGetTmbPermission
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  parseHeaderCert: mockParseHeaderCert
}));

import { authSkillByTmbId, authSkillNode } from '@fastgpt/service/support/permission/skill/auth';

const skillId = '507f1f77bcf86cd799439011';

const createSkillDto = (overrides: Partial<AgentSkillListItemDTO> = {}): AgentSkillListItemDTO => ({
  _id: skillId,
  parentId: null,
  type: AgentSkillTypeEnum.skill,
  inheritPermission: true,
  source: AgentSkillSourceEnum.personal,
  name: 'Personal skill',
  description: '',
  teamId: 'team-a',
  tmbId: 'owner-tmb',
  category: [],
  createTime: new Date('2026-01-01T00:00:00.000Z'),
  updateTime: new Date('2026-01-01T00:00:00.000Z'),
  deleteTime: null,
  creationStatus: AgentSkillCreationStatusEnum.ready,
  ...overrides
});

const systemSkill: AgentSkillListItemDTO = createSkillDto({
  _id: 'system-skill',
  source: AgentSkillSourceEnum.system,
  type: AgentSkillTypeEnum.skill,
  name: 'System skill',
  description: '',
  teamId: undefined,
  tmbId: undefined,
  inheritPermission: true
});

const mockSkillQuery = (skill: Partial<AgentSkillListItemDTO> | null) => {
  mockFindActiveById.mockResolvedValue(skill ? createSkillDto(skill) : null);
};

const setup = () => {
  resetDalRepoOverrides(agentSkillRepoOverrides);
  agentSkillRepoOverrides.findActiveById = mockFindActiveById;
  agentSkillRepoOverrides.findNodeById = mockFindNodeById;
  mockGetTmbInfoByTmbId.mockResolvedValue({
    teamId: 'team-a',
    permission: { isOwner: false }
  });
  mockGetTmbPermission.mockResolvedValue(ReadPermissionVal);
  mockParseHeaderCert.mockResolvedValue({
    userId: 'user-a',
    teamId: 'team-a',
    tmbId: 'owner-tmb',
    isRoot: false,
    authType: 'token'
  });
  mockSkillQuery({
    _id: skillId,
    teamId: 'team-a',
    tmbId: 'owner-tmb',
    source: AgentSkillSourceEnum.personal,
    deleteTime: null
  });
};

describe('authSkillByTmbId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setup();
  });

  it('uses resource ACL roles for personal skills', async () => {
    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ skill: { permission: { hasReadPer: true, isOwner: false } } });
    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: WritePermissionVal })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
  });

  it('falls back to the parent ACL when inheritance is missing', async () => {
    mockSkillQuery({
      _id: skillId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      source: AgentSkillSourceEnum.personal,
      parentId: 'parent-id',
      deleteTime: null
    });
    mockGetTmbPermission.mockResolvedValueOnce(ReadPermissionVal).mockResolvedValueOnce(0);

    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: ReadPermissionVal })
    ).resolves.toMatchObject({ skill: { permission: { hasReadPer: true } } });
  });

  it('does not inherit owner from the parent folder ACL', async () => {
    mockSkillQuery({
      _id: skillId,
      teamId: 'team-a',
      tmbId: 'skill-owner',
      source: AgentSkillSourceEnum.personal,
      parentId: 'parent-id',
      inheritPermission: true,
      deleteTime: null
    });
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);

    await expect(
      authSkillByTmbId({ tmbId: 'folder-owner', skillId, per: OwnerPermissionVal })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
    mockGetTmbPermission.mockResolvedValueOnce(OwnerRoleVal).mockResolvedValueOnce(0);
    await expect(
      authSkillByTmbId({ tmbId: 'folder-owner', skillId, per: ManagePermissionVal })
    ).resolves.toMatchObject({ skill: { permission: { isOwner: false } } });
  });

  it('allows team members to read global system skills but rejects writes', async () => {
    mockSkillQuery(systemSkill);

    await expect(
      authSkillByTmbId({
        tmbId: 'member-tmb',
        skillId: String(systemSkill._id),
        per: ReadPermissionVal
      })
    ).resolves.toMatchObject({
      skill: { _id: systemSkill._id, permission: { hasReadPer: true, isOwner: false } }
    });
    await expect(
      authSkillByTmbId({
        tmbId: 'member-tmb',
        skillId: String(systemSkill._id),
        per: OwnerPermissionVal
      })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
    expect(mockGetTmbPermission).not.toHaveBeenCalled();
  });

  it('allows root access and rejects cross-team access', async () => {
    mockSkillQuery({
      _id: skillId,
      teamId: 'team-b',
      tmbId: 'owner-tmb',
      source: AgentSkillSourceEnum.personal,
      deleteTime: null
    });

    await expect(
      authSkillByTmbId({ tmbId: 'root-tmb', skillId, per: ManagePermissionVal, isRoot: true })
    ).resolves.toMatchObject({ skill: { permission: { isOwner: true } } });
    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: ReadPermissionVal })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
    expect(mockGetTmbPermission).not.toHaveBeenCalled();
  });

  it('treats deleted skills as nonexistent', async () => {
    mockSkillQuery(null);

    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: ReadPermissionVal })
    ).rejects.toBe(SkillErrEnum.unExist);
    expect(mockFindActiveById).toHaveBeenCalledWith({ id: skillId });
  });

  it('reuses provided tmbInfo without querying getTmbInfoByTmbId', async () => {
    await expect(
      authSkillByTmbId({
        tmbId: 'member-tmb',
        skillId,
        per: ReadPermissionVal,
        tmbInfo: {
          teamId: 'team-a',
          permission: { isOwner: false } as any
        }
      })
    ).resolves.toMatchObject({ skill: { permission: { hasReadPer: true } } });
    expect(mockGetTmbInfoByTmbId).not.toHaveBeenCalled();
  });

  it('uses narrow findNodeById in authSkillNode without invoking full metadata read', async () => {
    const node: AgentSkillNodeDTO = {
      _id: skillId,
      parentId: null,
      type: AgentSkillTypeEnum.skill,
      inheritPermission: true,
      source: AgentSkillSourceEnum.personal,
      name: 'Narrow Node Skill',
      avatar: undefined,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      deleteTime: null
    };
    mockFindNodeById.mockResolvedValueOnce(node);

    const res = await authSkillNode({
      req: {} as any,
      skillId,
      per: OwnerPermissionVal,
      authToken: true
    });

    expect(res.skill).toMatchObject({
      _id: skillId,
      name: 'Narrow Node Skill',
      permission: { isOwner: true }
    });
    expect(mockFindNodeById).toHaveBeenCalledExactlyOnceWith({ id: skillId });
    expect(mockFindActiveById).not.toHaveBeenCalled();
  });

  it('fails closed when skill source is unknown even for team owner or creator', async () => {
    mockGetTmbInfoByTmbId.mockResolvedValue({
      teamId: 'team-a',
      permission: { isOwner: true }
    });
    mockSkillQuery({
      _id: skillId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      source: UNKNOWN_ENUM_VALUE,
      deleteTime: null
    });

    await expect(
      authSkillByTmbId({ tmbId: 'owner-tmb', skillId, per: ReadPermissionVal })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
    expect(mockGetTmbPermission).not.toHaveBeenCalled();
  });

  it('does not inherit parent folder permissions when skill type is unknown', async () => {
    mockSkillQuery({
      _id: skillId,
      teamId: 'team-a',
      tmbId: 'owner-tmb',
      source: AgentSkillSourceEnum.personal,
      type: UNKNOWN_ENUM_VALUE,
      parentId: 'parent-folder',
      inheritPermission: true,
      deleteTime: null
    });
    // 仅自身 ACL（0）被读取，不应查询父目录权限，因此鉴权失败
    mockGetTmbPermission.mockResolvedValueOnce(0);

    await expect(
      authSkillByTmbId({ tmbId: 'member-tmb', skillId, per: ReadPermissionVal })
    ).rejects.toBe(SkillErrEnum.unAuthSkill);
    expect(mockGetTmbPermission).toHaveBeenCalledTimes(1);
    expect(mockGetTmbPermission).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: skillId })
    );
  });
});
