import handler from '@/pages/api/core/ai/skill/resumeInheritPermission';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  findAgentSkillById,
  insertAgentSkillDoc,
  updateOneAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import * as skillAuth from '@fastgpt/service/support/permission/skill/auth';
import { findOneTeamAuditDoc } from '@test/utils/teamAuditFixture';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import {
  findResourcePermissions,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { Call } from '@test/utils/request';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/support/user/audit/util');

describe('resume agent skill inherit permission api', () => {
  it('restores inheritance for a root skill and persists the flag', async () => {
    const users = await getFakeUsers(1);
    const skill = await insertAgentSkillDoc({
      name: 'resume-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: users.owner,
      query: { skillId: String(skill._id) }
    });

    expect(res.code).toBe(200);
    await expect(findAgentSkillById(skill._id)).resolves.toMatchObject({
      inheritPermission: true
    });

    await vi.waitFor(async () => {
      const audit = await findOneTeamAuditDoc({
        teamId: users.owner.teamId,
        event: AuditEventEnum.RESUME_INHERIT_PERMISSION
      });
      expect(audit?.metadata).toEqual({ targetResource: 'resume-skill' });
    });
  });

  it('rejects a caller without skill manage permission', async () => {
    const users = await getFakeUsers(1);
    const skill = await insertAgentSkillDoc({
      name: 'protected-resume-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: users.members[0],
      query: { skillId: String(skill._id) }
    });

    expect(res.code).not.toBe(200);
    await expect(findAgentSkillById(skill._id)).resolves.toMatchObject({
      inheritPermission: false
    });
  });

  it('restores inheritance for a child skill and materializes the parent ACL', async () => {
    const users = await getFakeUsers(2);
    const parent = await insertAgentSkillDoc({
      name: 'resume-child-skill-parent',
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId
    });
    const child = await insertAgentSkillDoc({
      name: 'resume-child-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      parentId: parent._id,
      inheritPermission: false
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(parent._id),
        tmbId: users.owner.tmbId,
        permission: OwnerRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(parent._id),
        tmbId: users.members[0].tmbId,
        permission: ReadRoleVal
      },
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(child._id),
        tmbId: users.owner.tmbId,
        permission: OwnerRoleVal
      }
    ]);

    const res = await Call(handler, {
      auth: users.owner,
      query: { skillId: String(child._id) }
    });

    expect(res.code).toBe(200);
    await expect(findAgentSkillById(child._id)).resolves.toMatchObject({
      inheritPermission: true
    });
    await expect(
      findResourcePermissions({
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(child._id)
      })
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: users.owner.tmbId, permission: OwnerRoleVal }),
        expect.objectContaining({ tmbId: users.members[0].tmbId, permission: ReadRoleVal })
      ])
    );

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: users.owner.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION
        });
        expect(audit?.resources).toEqual([
          expect.objectContaining({
            type: 'skill',
            id: String(child._id),
            name: 'resume-child-skill'
          })
        ]);
        expect(audit?.metadata).toEqual({
          targetResource: 'resume-child-skill',
          parentResource: 'resume-child-skill-parent'
        });
      },
      { timeout: 5000 }
    );
  });

  it('allows system root from another team to resume inheritance on foreign root and child skills', async () => {
    const [users, root] = await Promise.all([getFakeUsers(2), getRootUser()]);
    const foreignRootSkill = await insertAgentSkillDoc({
      name: 'foreign-root-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      inheritPermission: false
    });
    const foreignParent = await insertAgentSkillDoc({
      name: 'foreign-parent-folder',
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId
    });
    const foreignChild = await insertAgentSkillDoc({
      name: 'foreign-child-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      parentId: foreignParent._id,
      inheritPermission: false
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(foreignParent._id),
        tmbId: users.members[0].tmbId,
        permission: ReadRoleVal
      }
    ]);

    const rootSkillRes = await Call(handler, {
      auth: root,
      query: { skillId: String(foreignRootSkill._id) }
    });
    expect(rootSkillRes.code).toBe(200);
    await expect(findAgentSkillById(foreignRootSkill._id)).resolves.toMatchObject({
      inheritPermission: true
    });

    const childSkillRes = await Call(handler, {
      auth: root,
      query: { skillId: String(foreignChild._id) }
    });
    expect(childSkillRes.code).toBe(200);
    await expect(findAgentSkillById(foreignChild._id)).resolves.toMatchObject({
      inheritPermission: true
    });
    await expect(
      findResourcePermissions({
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(foreignChild._id)
      })
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tmbId: users.members[0].tmbId, permission: ReadRoleVal })
      ])
    );

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: root.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
          'metadata.targetResource': 'foreign-child-skill'
        });
        expect(audit?.metadata).toEqual({
          targetResource: 'foreign-child-skill',
          parentResource: 'foreign-parent-folder'
        });
      },
      { timeout: 5000 }
    );
  });

  it('allows system root to resume inheritance on a global system skill without teamId and persists it', async () => {
    const root = await getRootUser();
    const systemSkill = await insertAgentSkillDoc({
      name: 'global-system-resume-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.system,
      inheritPermission: false
    });

    const res = await Call(handler, {
      auth: root,
      query: { skillId: String(systemSkill._id) }
    });

    expect(res.code).toBe(200);
    await expect(findAgentSkillById(systemSkill._id)).resolves.toMatchObject({
      inheritPermission: true
    });

    await vi.waitFor(
      async () => {
        const audit = await findOneTeamAuditDoc({
          teamId: root.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
          'metadata.targetResource': 'global-system-resume-skill'
        });
        expect(audit?.metadata).toEqual({ targetResource: 'global-system-resume-skill' });
      },
      { timeout: 5000 }
    );
  });

  it('rejects with unExist and skips audit log when root setInheritPermission matches no live record', async () => {
    const users = await getFakeUsers(1);
    const skill = await insertAgentSkillDoc({
      name: 'concurrently-deleted-resume-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      inheritPermission: false
    });

    const originalAuthSkillNode = skillAuth.authSkillNode;
    const authSpy = vi.spyOn(skillAuth, 'authSkillNode').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthSkillNode(params);
      await updateOneAgentSkillDoc({
        filter: { _id: skill._id },
        update: { $set: { deleteTime: new Date() } }
      });
      return authResult;
    });

    try {
      const res = await Call(handler, {
        auth: users.owner,
        query: { skillId: String(skill._id) }
      });

      expect(res.code).toBe(500);
      expect(res.error).toBe(SkillErrEnum.unExist);
      await expect(findAgentSkillById(skill._id)).resolves.toMatchObject({
        inheritPermission: false
      });
      await expect(
        findOneTeamAuditDoc({
          teamId: users.owner.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
          'metadata.targetResource': 'concurrently-deleted-resume-skill'
        })
      ).resolves.toBeNull();
    } finally {
      authSpy.mockRestore();
    }
  });

  it('rejects with unExist, rolls back ACL changes, and skips audit log when child skill is soft-deleted after auth', async () => {
    const users = await getFakeUsers(2);
    const parent = await insertAgentSkillDoc({
      name: 'concurrently-deleted-child-parent',
      type: AgentSkillTypeEnum.folder,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId
    });
    const child = await insertAgentSkillDoc({
      name: 'concurrently-deleted-child-resume-skill',
      type: AgentSkillTypeEnum.skill,
      source: AgentSkillSourceEnum.personal,
      teamId: users.owner.teamId,
      tmbId: users.owner.tmbId,
      parentId: parent._id,
      inheritPermission: false
    });
    await insertResourcePermissionDocs([
      {
        resourceType: PerResourceTypeEnum.agentSkill,
        teamId: users.owner.teamId,
        resourceId: String(parent._id),
        tmbId: users.members[0].tmbId,
        permission: ReadRoleVal
      }
    ]);

    const originalAuthSkillNode = skillAuth.authSkillNode;
    const authSpy = vi.spyOn(skillAuth, 'authSkillNode').mockImplementationOnce(async (params) => {
      const authResult = await originalAuthSkillNode(params);
      await updateOneAgentSkillDoc({
        filter: { _id: child._id },
        update: { $set: { deleteTime: new Date() } }
      });
      return authResult;
    });

    try {
      const res = await Call(handler, {
        auth: users.owner,
        query: { skillId: String(child._id) }
      });

      expect(res.code).toBe(500);
      expect(res.error).toBe(SkillErrEnum.unExist);
      await expect(findAgentSkillById(child._id)).resolves.toMatchObject({
        inheritPermission: false
      });
      await expect(
        findResourcePermissions({
          resourceType: PerResourceTypeEnum.agentSkill,
          teamId: users.owner.teamId,
          resourceId: String(child._id)
        })
      ).resolves.toEqual([]);
      await expect(
        findOneTeamAuditDoc({
          teamId: users.owner.teamId,
          event: AuditEventEnum.RESUME_INHERIT_PERMISSION,
          'metadata.targetResource': 'concurrently-deleted-child-resume-skill'
        })
      ).resolves.toBeNull();
    } finally {
      authSpy.mockRestore();
    }
  });
});
