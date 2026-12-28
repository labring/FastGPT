import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import * as imageController from '@fastgpt/service/common/file/image/controller';
import * as skillStorageModule from '@fastgpt/service/core/ai/skill/package/storage';
import { getS3SkillSource } from '@fastgpt/service/common/s3/sources/skill';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import * as sandboxSourceCleanupModule from '@fastgpt/service/core/ai/sandbox/interface/resource/sourceCleanup';
import * as skillUpdateModule from '@fastgpt/service/core/ai/skill/manage/update';
import {
  countAgentSkillDocs,
  deleteAgentSkillDocs,
  deleteOneAgentSkillDoc,
  findAgentSkillById,
  findAgentSkillDocs,
  insertAgentSkillDoc
} from '@test/utils/agentSkillFixture';
import {
  createSkill,
  createSkillFolder,
  updateSkill,
  getSkillById,
  canModifySkill,
  markSkillSubtreeDeleted,
  importSkill
} from '@fastgpt/service/core/ai/skill/manage';
import { completePendingSkillCreation } from '@fastgpt/service/core/ai/skill/manage/creation';
import { agentSkillDeleteProcessor } from '@fastgpt/service/core/ai/skill/delete/processor';
import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillCategoryEnum
} from '@fastgpt/global/core/ai/skill/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal
} from '@fastgpt/global/support/permission/constant';
import {
  deleteResourcePermissionDocs,
  findOneResourcePermissionDoc,
  findResourcePermissionDocs,
  insertResourcePermissionDoc
} from '@test/utils/resourcePermissionFixture';
import JSZip from 'jszip';
import { Readable } from 'node:stream';

describe('AgentSkill Controller', () => {
  let testTeamId: string;
  let testTmbId: string;

  beforeAll(async () => {
    testTeamId = new Types.ObjectId().toHexString();
    testTmbId = new Types.ObjectId().toHexString();
  });

  beforeEach(async () => {
    // Clean up test data before each test
    const skillIds = await findAgentSkillDocs({ teamId: testTeamId });
    await Promise.all([
      deleteAgentSkillDocs({ teamId: testTeamId }),
      injectRepo(AgentSkillsVersionRepoToken).deleteBySkillIds({
        skillIds: skillIds.map((skill) => String(skill._id))
      }),
      deleteResourcePermissionDocs({
        teamId: testTeamId,
        resourceType: PerResourceTypeEnum.agentSkill
      }),
      injectRepo(TeamMemberRepoToken).deleteByTeam({ teamId: testTeamId })
    ]);
    await injectRepo(TeamMemberRepoToken).create({
      data: {
        _id: testTmbId,
        teamId: testTeamId,
        userId: new Types.ObjectId().toHexString(),
        status: TeamMemberStatusEnum.active
      }
    });
  });

  afterAll(async () => {
    // Clean up all test data
    const skillIds = await findAgentSkillDocs({ teamId: testTeamId });
    await Promise.all([
      deleteAgentSkillDocs({ teamId: testTeamId }),
      injectRepo(AgentSkillsVersionRepoToken).deleteBySkillIds({
        skillIds: skillIds.map((skill) => String(skill._id))
      }),
      deleteResourcePermissionDocs({
        teamId: testTeamId,
        resourceType: PerResourceTypeEnum.agentSkill
      }),
      injectRepo(TeamMemberRepoToken).deleteByTeam({ teamId: testTeamId })
    ]);
  });
  describe('createSkill', () => {
    it('should create a personal skill with valid data', async () => {
      const skillData = {
        name: 'Test Skill',
        description: 'A test skill',
        category: [AgentSkillCategoryEnum.tool],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);

      expect(skillId).toBeDefined();
      expect(typeof skillId).toBe('string');

      // Verify skill was created
      const skill = await findAgentSkillById(skillId);
      expect(skill).toBeDefined();
      expect(skill?.name).toBe(skillData.name);
      expect(skill?.source).toBe(AgentSkillSourceEnum.personal);
      expect(skill?.description).toBe(skillData.description);
    });

    it('should create skill with default category when not provided', async () => {
      const skillData = {
        name: 'Test Skill No Category',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);
      const skill = await findAgentSkillById(skillId);

      expect(skill).toBeDefined();
      expect(skill?.category).toEqual([]);
    });
  });

  it('rejects a leaf parent for both direct skill creation and package import', async () => {
    const parentId = await createSkill({
      name: 'leaf-parent',
      description: '',
      category: [],
      teamId: testTeamId,
      tmbId: testTmbId
    });
    await expect(
      createSkill({
        name: 'invalid-child',
        description: '',
        category: [],
        parentId,
        teamId: testTeamId,
        tmbId: testTmbId
      })
    ).rejects.toBe(CommonErrEnum.invalidParams);
    await expect(
      importSkill({
        skill: { name: 'invalid-import', description: '', category: [] },
        parentId,
        teamId: testTeamId,
        tmbId: testTmbId,
        packageStream: Readable.from('opaque')
      })
    ).rejects.toBe(CommonErrEnum.invalidParams);
    expect(await countAgentSkillDocs({ parentId })).toBe(0);
  });

  // ==================== Get Skill ====================
  describe('getSkillById', () => {
    it('should return skill by ID', async () => {
      const skillData = {
        name: 'Get Test Skill',
        description: 'A test skill',
        category: [AgentSkillCategoryEnum.tool],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);
      const skill = await getSkillById(skillId);

      expect(skill).toBeDefined();
      expect(skill?.name).toBe(skillData.name);
      expect(skill?.description).toBe(skillData.description);
    });

    it('should return null for non-existent skill', async () => {
      const skill = await getSkillById('507f1f77bcf86cd799439011');

      expect(skill).toBeNull();
    });

    it('should return null for deleted skill', async () => {
      const skillData = {
        name: 'Deleted Skill',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);
      await markSkillSubtreeDeleted(skillId);

      const skill = await getSkillById(skillId);
      expect(skill).toBeNull();
    });
  });

  // ==================== Update Skill ====================
  describe('updateSkill', () => {
    it('should update skill name', async () => {
      const skillData = {
        name: 'Original Name',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);

      await updateSkill({ skillId, data: { name: 'Updated Name' } });

      const updatedSkill = await findAgentSkillById(skillId);
      expect(updatedSkill?.name).toBe('Updated Name');
      expect(updatedSkill?.description).toBe(skillData.description); // Unchanged
    });

    it('should update skill description', async () => {
      const skillData = {
        name: 'Update Test',
        description: 'Original description',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);

      await updateSkill({
        skillId,
        data: {
          description: 'Updated description'
        }
      });

      const updatedSkill = await findAgentSkillById(skillId);
      expect(updatedSkill?.description).toBe('Updated description');
    });

    it('should update updateTime on modification', async () => {
      const skillData = {
        name: 'Time Test',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);
      const originalSkill = await findAgentSkillById(skillId);
      const originalUpdateTime = originalSkill?.updateTime;

      // Wait a bit to ensure time difference
      await new Promise((resolve) => setTimeout(resolve, 100));

      await updateSkill({ skillId, data: { name: 'Time Updated' } });

      const updatedSkill = await findAgentSkillById(skillId);
      expect(updatedSkill?.updateTime?.getTime()).toBeGreaterThan(
        originalUpdateTime?.getTime() || 0
      );
    });
  });

  // ==================== Delete Skill ====================
  describe('markSkillSubtreeDeleted', () => {
    it('should soft delete personal skill', async () => {
      const skillData = {
        name: 'Delete Test',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      };

      const skillId = await createSkill(skillData);

      // Verify skill exists
      let skill = await findAgentSkillById(skillId);
      expect(skill?.deleteTime).toBeNull();

      // Delete skill
      await markSkillSubtreeDeleted(skillId);

      // Verify soft delete
      skill = await findAgentSkillById(skillId);
      expect(skill?.deleteTime).toBeDefined();
      expect(skill?.deleteTime).not.toBeNull();
    });

    it('should mark a folder subtree as deleted without changing child version state', async () => {
      const folder = await createSkillFolder({
        name: 'Delete Folder',
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const childSkillId = await createSkill({
        parentId: folder._id.toString(),
        name: 'Child Skill',
        description: 'A child skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });

      await injectRepo(AgentSkillsVersionRepoToken).create({
        data: {
          skillId: childSkillId,
          versionName: 'v0',
          storageKey: 'test-key',
          tmbId: testTmbId,
          createdAt: new Date()
        }
      });

      await markSkillSubtreeDeleted(folder._id.toString());

      const [deletedFolder, deletedChild, childVersionsPage] = await Promise.all([
        findAgentSkillById(folder._id),
        findAgentSkillById(childSkillId),
        injectRepo(AgentSkillsVersionRepoToken).findPageBySkillId({ skillId: childSkillId })
      ]);

      expect(deletedFolder?.deleteTime).toBeInstanceOf(Date);
      expect(deletedChild?.deleteTime).toBeInstanceOf(Date);
      expect(deletedChild?.deleteTime?.getTime()).toBe(deletedFolder?.deleteTime?.getTime());
      expect(childVersionsPage.total).toBe(1);
    });

    it('should soft delete root skill and folder with corrupted non-node fields', async () => {
      const rootSkillId = await createSkill({
        name: 'Corrupted Root Skill',
        description: 'Corrupted runtime cache',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const folder = await createSkillFolder({
        name: 'Corrupted Root Folder',
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const childSkillId = await createSkill({
        parentId: folder._id,
        name: 'Healthy Child Skill',
        description: '',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });

      // 直接写入损坏的非节点历史字段，验证根节点与子树删除均走窄节点读而不被阻断
      await connectionMongo.connection.db!.collection('agent_skills').updateMany(
        { _id: { $in: [new Types.ObjectId(rootSkillId), new Types.ObjectId(folder._id)] } },
        {
          $set: {
            currentRuntimeSkills: [{ name: 999, path: null }],
            category: ['legacy_unknown_category'],
            creationStatus: 'corrupted_status'
          }
        }
      );

      await markSkillSubtreeDeleted(rootSkillId);
      await markSkillSubtreeDeleted(folder._id);

      const [deletedRootSkill, deletedFolder, deletedChild] = await Promise.all([
        findAgentSkillById(rootSkillId),
        findAgentSkillById(folder._id),
        findAgentSkillById(childSkillId)
      ]);
      expect(deletedRootSkill?.deleteTime).toBeInstanceOf(Date);
      expect(deletedFolder?.deleteTime).toBeInstanceOf(Date);
      expect(deletedChild?.deleteTime).toBeInstanceOf(Date);
    });

    it('should throw error when deleting non-existent skill', async () => {
      await expect(markSkillSubtreeDeleted('507f1f77bcf86cd799439011')).rejects.toThrow(
        'Skill not found'
      );
    });

    it('should throw error when deleting system skill', async () => {
      // Create a system skill directly
      const systemSkill = await insertAgentSkillDoc({
        source: AgentSkillSourceEnum.system,
        name: 'System Skill',
        description: 'A system skill',
        category: [],
        createTime: new Date(),
        updateTime: new Date(),
        deleteTime: null
      });

      await expect(markSkillSubtreeDeleted(systemSkill._id.toString())).rejects.toThrow(
        'Cannot delete system skill'
      );

      // Cleanup
      await deleteOneAgentSkillDoc({ _id: systemSkill._id });
    });

    it('should fail closed when deleting a skill with unknown source or unknown type', async () => {
      const unknownSourceSkill = await insertAgentSkillDoc({
        source: AgentSkillSourceEnum.personal,
        name: 'Unknown Source Skill',
        description: '',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const unknownTypeSkill = await insertAgentSkillDoc({
        source: AgentSkillSourceEnum.personal,
        name: 'Unknown Type Skill',
        description: '',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const collection = connectionMongo.connection.db!.collection('agent_skills');
      await collection.updateOne(
        { _id: unknownSourceSkill._id },
        { $set: { source: 'future_source' } }
      );
      await collection.updateOne({ _id: unknownTypeSkill._id }, { $set: { type: 'future_type' } });

      await expect(markSkillSubtreeDeleted(unknownSourceSkill._id.toString())).rejects.toThrow(
        'Cannot delete skill with unknown source'
      );
      await expect(markSkillSubtreeDeleted(unknownTypeSkill._id.toString())).rejects.toThrow(
        'Cannot delete skill with unknown type'
      );

      expect((await findAgentSkillById(unknownSourceSkill._id))?.deleteTime).toBeNull();
      expect((await findAgentSkillById(unknownTypeSkill._id))?.deleteTime).toBeNull();
    });
  });

  // ==================== Permission Checks ====================
  describe('canModifySkill', () => {
    it('should return true for skill owner', async () => {
      const skillId = await createSkill({
        name: 'Permission Test',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });

      expect(await canModifySkill(skillId, testTmbId)).toBe(true);
    });

    it('should return false for non-owner', async () => {
      const skillId = await createSkill({
        name: 'Permission Test 2',
        description: 'A test skill',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });

      expect(await canModifySkill(skillId, 'different-tmb-id')).toBe(false);
    });

    it('should return false for system skill', async () => {
      const systemSkill = await insertAgentSkillDoc({
        source: AgentSkillSourceEnum.system,
        name: 'System Permission Test',
        description: 'A system skill',
        category: [],
        createTime: new Date(),
        updateTime: new Date(),
        deleteTime: null
      });

      expect(await canModifySkill(systemSkill._id.toString(), testTmbId)).toBe(false);
      await deleteOneAgentSkillDoc({ _id: systemSkill._id });
    });

    it('should return false for unknown source skill even when tmbId matches', async () => {
      const unknownSourceSkill = await insertAgentSkillDoc({
        source: AgentSkillSourceEnum.personal,
        name: 'Unknown Source Modify Test',
        description: '',
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });
      await connectionMongo.connection
        .db!.collection('agent_skills')
        .updateOne({ _id: unknownSourceSkill._id }, { $set: { source: 'future_source' } });

      expect(await canModifySkill(unknownSourceSkill._id.toString(), testTmbId)).toBe(false);
    });
  });

  // ==================== Import Skill ====================
  describe('importSkill', () => {
    const createValidSkillZipBuffer = async () => {
      const zip = new JSZip();
      zip.file('SKILL.md', '---\nname: imported-skill\ndescription: An imported skill\n---\n');
      return zip.generateAsync({ type: 'nodebuffer' });
    };

    it('should import skill from package', async () => {
      const packageContent = await createValidSkillZipBuffer();
      const skillData = {
        name: 'Imported Skill',
        description: 'An imported skill',
        category: [AgentSkillCategoryEnum.tool]
      };

      const skillId = await importSkill({
        skill: skillData,
        teamId: testTeamId,
        tmbId: testTmbId,
        packageStream: Readable.from(packageContent),
        contentLength: packageContent.length
      });

      expect(skillId).toBeDefined();

      const skill = await findAgentSkillById(skillId);
      expect(skill?.name).toBe(skillData.name);
      expect(skill?.description).toBe(skillData.description);
      expect(skill?.source).toBe(AgentSkillSourceEnum.personal);
      expect(skill?.currentRuntimeSkills).toHaveLength(0);
      await expect(
        findOneResourcePermissionDoc({
          teamId: testTeamId,
          resourceType: PerResourceTypeEnum.agentSkill,
          resourceId: skillId,
          tmbId: testTmbId
        })
      ).resolves.toMatchObject({ permission: OwnerRoleVal });
    });

    it('should allow importing duplicate name without error', async () => {
      const packageContent = await createValidSkillZipBuffer();
      const skillData = {
        name: 'Duplicate Import',
        description: 'A skill',
        category: []
      };

      // First import
      const firstSkillId = await importSkill({
        skill: skillData,
        teamId: testTeamId,
        tmbId: testTmbId,
        packageStream: Readable.from(packageContent),
        contentLength: packageContent.length
      });

      // Second import should succeed with a different ID
      const secondSkillId = await importSkill({
        skill: skillData,
        teamId: testTeamId,
        tmbId: testTmbId,
        packageStream: Readable.from(packageContent),
        contentLength: packageContent.length
      });

      expect(firstSkillId).toBeDefined();
      expect(secondSkillId).toBeDefined();
      expect(firstSkillId).not.toBe(secondSkillId);
    });

    it('should create owner permission and inherit parent collaborators', async () => {
      const packageContent = await createValidSkillZipBuffer();
      const folder = await createSkillFolder({
        name: 'Import Parent',
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const collaboratorTmbId = new Types.ObjectId();
      await insertResourcePermissionDoc({
        teamId: testTeamId,
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceId: folder._id,
        tmbId: collaboratorTmbId,
        permission: ReadRoleVal
      });

      const skillId = await importSkill({
        skill: {
          name: 'Imported Child',
          description: 'A child imported into a folder',
          category: []
        },
        teamId: testTeamId,
        tmbId: testTmbId,
        parentId: folder._id.toString(),
        packageStream: Readable.from(packageContent),
        contentLength: packageContent.length
      });

      const permissions = await findResourcePermissionDocs({
        teamId: testTeamId,
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceId: skillId
      });
      expect(
        new Map(permissions.map((permission) => [String(permission.tmbId), permission.permission]))
      ).toEqual(
        new Map([
          [testTmbId, OwnerRoleVal],
          [String(collaboratorTmbId), ReadRoleVal]
        ])
      );
    });

    it('constructs a fresh skill document on transaction retry after save rollback', async () => {
      const packageContent = await createValidSkillZipBuffer();
      const updateSpy = vi
        .spyOn(skillUpdateModule, 'updateCurrentVersion')
        .mockRejectedValueOnce(new Error('Simulated TransientTransactionError'));
      const origRunInTransaction = dalTransaction.runInTransaction;
      const txRetrySpy = vi
        .spyOn(dalTransaction, 'runInTransaction')
        .mockImplementationOnce(async (fn, options) => {
          try {
            return await origRunInTransaction(fn, options);
          } catch {
            await Promise.all([
              deleteAgentSkillDocs({ teamId: testTeamId }),
              deleteResourcePermissionDocs({
                teamId: testTeamId,
                resourceType: PerResourceTypeEnum.agentSkill
              })
            ]);
            return await origRunInTransaction(fn, options);
          }
        });

      try {
        const skillId = await importSkill({
          skill: {
            name: 'Retried Import Skill',
            description: 'Succeeds across transaction retry',
            category: []
          },
          teamId: testTeamId,
          tmbId: testTmbId,
          packageStream: Readable.from(packageContent),
          contentLength: packageContent.length
        });

        expect(skillId).toBeDefined();
        const saved = await findAgentSkillById(skillId);
        expect(saved?.name).toBe('Retried Import Skill');
        expect(updateSpy).toHaveBeenCalledTimes(2);
      } finally {
        txRetrySpy.mockRestore();
        updateSpy.mockRestore();
      }
    });
  });

  describe('completePendingSkillCreation & agentSkillDeleteProcessor', () => {
    it('creates initial blank workspace version and hard-deletes skill versions and avatar in the final transaction', async () => {
      const avatar = `/api/system/img/avatar/${testTeamId}/del-skill.png`;
      const skillId = await createSkill({
        name: 'Pending Lifecycle Skill',
        description: 'Lifecycle test',
        avatar,
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });

      await completePendingSkillCreation({
        skillId,
        teamId: testTeamId,
        tmbId: testTmbId
      });

      const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
      const readySkill = await findAgentSkillById(skillId);
      expect(readySkill?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
      expect(readySkill?.currentVersionId).toBeTruthy();

      const versionsAfterCreate = await versionRepo.findPageBySkillId({ skillId });
      expect(versionsAfterCreate.total).toBe(1);
      const createdVersion = await versionRepo.findByIdAndSkillId({
        id: String(readySkill!.currentVersionId),
        skillId
      });
      expect(createdVersion?.versionName).toBe('Initial blank workspace');
      expect(createdVersion?.storageKey).toMatch(/\.tar\.zst$/);

      const origRunInTransaction = dalTransaction.runInTransaction;
      const txSpy = vi
        .spyOn(dalTransaction, 'runInTransaction')
        .mockImplementation((fn, options) => origRunInTransaction(fn, options));
      const removeAvatarSpy = vi.spyOn(imageController, 'removeImageByPath');

      try {
        await markSkillSubtreeDeleted(skillId);
        await agentSkillDeleteProcessor({
          data: { teamId: testTeamId, skillId }
        });

        expect(removeAvatarSpy).toHaveBeenCalledExactlyOnceWith(avatar, expect.anything());
        expect((await versionRepo.findPageBySkillId({ skillId })).total).toBe(0);
        expect(await findAgentSkillById(skillId)).toBeNull();
      } finally {
        removeAvatarSpy.mockRestore();
        txSpy.mockRestore();
      }
    });

    it('preserves ready status and single initial version when ambiguous commit error occurs after commit', async () => {
      const skillId = await createSkill({
        name: 'Pending Ambiguous Commit Skill',
        description: 'Ambiguous commit test',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });

      const origRunInTransaction = dalTransaction.runInTransaction;
      const deleteObjectSpy = vi.spyOn(getS3SkillSource().client, 'deleteObject');
      const txSpy = vi
        .spyOn(dalTransaction, 'runInTransaction')
        .mockImplementationOnce(async (fn, options) => {
          await origRunInTransaction(fn, options);
          throw new Error('ambiguous commit timeout');
        });

      try {
        await expect(
          completePendingSkillCreation({
            skillId,
            teamId: testTeamId,
            tmbId: testTmbId
          })
        ).rejects.toThrow('ambiguous commit timeout');

        expect(deleteObjectSpy).not.toHaveBeenCalled();

        const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
        const committedSkill = await findAgentSkillById(skillId);
        expect(committedSkill?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
        expect(committedSkill?.currentVersionId).toBeTruthy();
        expect(committedSkill?.creationError).toBeUndefined();
        expect((await versionRepo.findPageBySkillId({ skillId })).total).toBe(1);

        // 重投同名任务应命中 ready && currentVersionId 幂等退出，不重复创建第二个初始版本
        await completePendingSkillCreation({
          skillId,
          teamId: testTeamId,
          tmbId: testTmbId
        });

        const skillAfterRetry = await findAgentSkillById(skillId);
        expect(skillAfterRetry?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
        expect(String(skillAfterRetry?.currentVersionId)).toBe(
          String(committedSkill?.currentVersionId)
        );
        expect((await versionRepo.findPageBySkillId({ skillId })).total).toBe(1);
      } finally {
        txSpy.mockRestore();
        deleteObjectSpy.mockRestore();
      }
    });

    it('marks skill failed without deleting S3 package when binding transaction fails before commit', async () => {
      const skillId = await createSkill({
        name: 'Pending Failure Skill',
        description: 'Binding failure test',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });

      const deleteObjectSpy = vi.spyOn(getS3SkillSource().client, 'deleteObject');
      const txSpy = vi
        .spyOn(dalTransaction, 'runInTransaction')
        .mockRejectedValueOnce(new Error('tx aborted before commit'));

      try {
        await expect(
          completePendingSkillCreation({
            skillId,
            teamId: testTeamId,
            tmbId: testTmbId
          })
        ).rejects.toThrow('tx aborted before commit');

        expect(deleteObjectSpy).not.toHaveBeenCalled();

        const failedSkill = await findAgentSkillById(skillId);
        expect(failedSkill?.creationStatus).toBe(AgentSkillCreationStatusEnum.failed);
        expect(failedSkill?.creationError).toBe('tx aborted before commit');
        expect(failedSkill?.currentVersionId).toBeUndefined();
      } finally {
        txSpy.mockRestore();
        deleteObjectSpy.mockRestore();
      }
    });

    it('skips future-version type/source/archiving skills without S3 upload or DB mutation while preserving legal failed retries', async () => {
      const normalCreatingId = await createSkill({
        name: 'Normal Creating For Recovery',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const futureTypeSkillId = await createSkill({
        name: 'Future Type Creating',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const futureSourceSkillId = await createSkill({
        name: 'Future Source Creating',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const archivingSkillId = await createSkill({
        name: 'Archiving With Existing Version',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.creating,
        teamId: testTeamId,
        tmbId: testTmbId
      });
      // 先为 archiving 用例生成真实初始版本，再把状态改为未来版本的 archiving
      await completePendingSkillCreation({
        skillId: archivingSkillId,
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const archivingInitialVersionId = String(
        (await findAgentSkillById(archivingSkillId))?.currentVersionId
      );
      const failedRetrySkillId = await createSkill({
        name: 'Failed Retryable Skill',
        description: '',
        category: [],
        creationStatus: AgentSkillCreationStatusEnum.failed,
        teamId: testTeamId,
        tmbId: testTmbId
      });

      const rawCollection = connectionMongo.connection.db!.collection('agent_skills');
      await Promise.all([
        rawCollection.updateOne(
          { _id: new Types.ObjectId(futureTypeSkillId) },
          { $set: { type: 'bundle_v2' } }
        ),
        rawCollection.updateOne(
          { _id: new Types.ObjectId(futureSourceSkillId) },
          { $set: { source: 'external_v2' } }
        ),
        rawCollection.updateOne(
          { _id: new Types.ObjectId(archivingSkillId) },
          { $set: { creationStatus: 'archiving' } }
        ),
        rawCollection.updateOne(
          { _id: new Types.ObjectId(failedRetrySkillId) },
          { $set: { creationError: 'previous transient error' } }
        )
      ]);

      // 1. 恢复扫描仅返回本版本可处理的 normalCreatingId，过滤 bundle_v2 与 external_v2
      const pendingRows = await Array.fromAsync(
        injectRepo(AgentSkillRepoToken).iteratePendingCreationSkills()
      );
      const scannedIds = pendingRows
        .filter((row) => row.teamId === testTeamId)
        .map((row) => row._id);
      expect(scannedIds).toEqual([normalCreatingId]);

      const uploadSpy = vi.spyOn(skillStorageModule, 'uploadSkillPackage');
      const versionRepo = injectRepo(AgentSkillsVersionRepoToken);
      try {
        // 2. 直接投递 bundle_v2 / external_v2 / archiving：0 次上传、0 新增版本、不改写为 ready 或 failed
        for (const unsupportedId of [futureTypeSkillId, futureSourceSkillId, archivingSkillId]) {
          await expect(
            completePendingSkillCreation({
              skillId: unsupportedId,
              teamId: testTeamId,
              tmbId: testTmbId
            })
          ).resolves.toBeUndefined();
        }
        expect(uploadSpy).not.toHaveBeenCalled();

        const rawFutureType = await rawCollection.findOne({
          _id: new Types.ObjectId(futureTypeSkillId)
        });
        const rawFutureSource = await rawCollection.findOne({
          _id: new Types.ObjectId(futureSourceSkillId)
        });
        const rawArchiving = await rawCollection.findOne({
          _id: new Types.ObjectId(archivingSkillId)
        });
        expect(rawFutureType?.creationStatus).toBe('creating');
        expect(rawFutureType?.currentVersionId).toBeUndefined();
        expect(rawFutureSource?.creationStatus).toBe('creating');
        expect(rawFutureSource?.currentVersionId).toBeUndefined();
        expect(rawArchiving?.creationStatus).toBe('archiving');
        expect(String(rawArchiving?.currentVersionId)).toBe(archivingInitialVersionId);
        expect((await versionRepo.findPageBySkillId({ skillId: futureTypeSkillId })).total).toBe(0);
        expect((await versionRepo.findPageBySkillId({ skillId: futureSourceSkillId })).total).toBe(
          0
        );
        expect((await versionRepo.findPageBySkillId({ skillId: archivingSkillId })).total).toBe(1);

        // 3. 正常创建与失败重跑均可正常完成并进入 ready
        await completePendingSkillCreation({
          skillId: normalCreatingId,
          teamId: testTeamId,
          tmbId: testTmbId
        });
        await completePendingSkillCreation({
          skillId: failedRetrySkillId,
          teamId: testTeamId,
          tmbId: testTmbId
        });
        expect(uploadSpy).toHaveBeenCalledTimes(2);

        const readyNormal = await findAgentSkillById(normalCreatingId);
        const readyRetried = await findAgentSkillById(failedRetrySkillId);
        expect(readyNormal?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
        expect(readyNormal?.currentVersionId).toBeTruthy();
        expect(readyRetried?.creationStatus).toBe(AgentSkillCreationStatusEnum.ready);
        expect(readyRetried?.currentVersionId).toBeTruthy();
        expect(readyRetried?.creationError).toBeUndefined();
      } finally {
        uploadSpy.mockRestore();
      }
    });

    it('hard-deletes a soft-deleted folder subtree when a child skill has corrupted non-consumed name, and rethrows corrupted consumed fields to the queue', async () => {
      const folder = await createSkillFolder({
        name: 'Dirty Child Name Folder',
        teamId: testTeamId,
        tmbId: testTmbId
      });
      const childAvatar = `/api/system/img/avatar/${testTeamId}/dirty-name-child.png`;
      const childSkillId = await createSkill({
        name: 'Child Skill Before Corruption',
        description: 'Valid child before name corruption',
        avatar: childAvatar,
        parentId: String(folder._id),
        category: [],
        teamId: testTeamId,
        tmbId: testTmbId
      });

      // 仅污染清理过程未消费的 name 字段，保持 type 与 avatar 合法
      await connectionMongo.connection
        .db!.collection('agent_skills')
        .updateOne({ _id: new Types.ObjectId(childSkillId) }, { $set: { name: 12345 } });

      await markSkillSubtreeDeleted(String(folder._id));

      const origRunInTransaction = dalTransaction.runInTransaction;
      const txSpy = vi
        .spyOn(dalTransaction, 'runInTransaction')
        .mockImplementation((fn, options) => origRunInTransaction(fn, options));
      const sandboxCleanupSpy = vi
        .spyOn(sandboxSourceCleanupModule, 'deleteSkillEditSandboxes')
        .mockResolvedValue(undefined);
      const removeAvatarSpy = vi.spyOn(imageController, 'removeImageByPath');

      try {
        await agentSkillDeleteProcessor({
          data: { teamId: testTeamId, skillId: String(folder._id) }
        });

        expect(sandboxCleanupSpy).toHaveBeenCalledExactlyOnceWith([childSkillId]);
        expect(removeAvatarSpy).toHaveBeenCalledWith(childAvatar, expect.anything());
        expect(await findAgentSkillById(folder._id)).toBeNull();
        expect(await findAgentSkillById(childSkillId)).toBeNull();

        // 目标真正不存在时按空结果幂等返回
        await expect(
          agentSkillDeleteProcessor({
            data: { teamId: testTeamId, skillId: String(folder._id) }
          })
        ).resolves.toBeUndefined();

        // 消费的非枚举字段（avatar）损坏时不得吞错当“不存在”，必须抛回队列触发重试
        const brokenFolder = await createSkillFolder({
          name: 'Corrupt Consumed Avatar Folder',
          teamId: testTeamId,
          tmbId: testTmbId
        });
        const brokenChildId = await createSkill({
          name: 'Corrupt Avatar Child',
          description: '',
          parentId: String(brokenFolder._id),
          category: [],
          teamId: testTeamId,
          tmbId: testTmbId
        });
        await markSkillSubtreeDeleted(String(brokenFolder._id));
        await connectionMongo.connection
          .db!.collection('agent_skills')
          .updateOne({ _id: new Types.ObjectId(brokenChildId) }, { $set: { avatar: 12345 } });

        await expect(
          agentSkillDeleteProcessor({
            data: { teamId: testTeamId, skillId: String(brokenFolder._id) }
          })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        // 抛错后不应把未清理的软删记录误判为已完成
        expect(await findAgentSkillById(brokenFolder._id)).not.toBeNull();
        expect(await findAgentSkillById(brokenChildId)).not.toBeNull();

        // 修复 avatar 并将 type 置为跨版本未知枚举后，已软删子树可安全完成后台清理而不卡死队列
        await connectionMongo.connection
          .db!.collection('agent_skills')
          .updateOne(
            { _id: new Types.ObjectId(brokenChildId) },
            { $set: { avatar: '/api/system/img/repaired.png', type: 'future_type' } }
          );
        await agentSkillDeleteProcessor({
          data: { teamId: testTeamId, skillId: String(brokenFolder._id) }
        });
        expect(await findAgentSkillById(brokenFolder._id)).toBeNull();
        expect(await findAgentSkillById(brokenChildId)).toBeNull();
      } finally {
        removeAvatarSpy.mockRestore();
        sandboxCleanupSpy.mockRestore();
        txSpy.mockRestore();
      }
    });
  });
});
