import { Readable } from 'node:stream';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { RedisLeaseAcquireError, RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import {
  memberWriteBarrier,
  MemberWriteBarrierDrainTimeoutError,
  MemberWriteBarrierFenceUnavailableError
} from '@fastgpt/dal/redis/lease/memberWriteBarrier';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  AgentSkillCategoryEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { AuthUserTypeEnum, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as s3Deletion from '@fastgpt/service/common/s3/utils';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { importSkill } from '@fastgpt/service/core/ai/skill/manage/import';
import * as skillStorage from '@fastgpt/service/core/ai/skill/package/storage';
import {
  bulkInsertFolderCollections,
  createCollectionAndInsertData,
  createOneCollection
} from '@fastgpt/service/core/dataset/collection/controller';
import * as trainingRuntime from '@fastgpt/service/core/dataset/training/runtime';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberLeaveWriteFence,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import { getFakeUsers } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { findAgentSkillById, findAgentSkillDocs } from '@test/utils/agentSkillFixture';
import { findAppById } from '@test/utils/appFixture';
import { findResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';

describe('memberWriteBarrier service orchestration', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('commits in-flight member writes before leave drains, then hands over all created resources to target', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;

    const writeEntered = Promise.withResolvers<void>();
    const allowWriteCommit = Promise.withResolvers<void>();
    const events: string[] = [];

    const baseDataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Shared Dataset',
        type: DatasetTypeEnum.dataset
      }
    });

    // 1. A 的在途资源创建（应用 + 知识库 + 外链）先进入写屏障，在提交前暂停。
    let enteredOnce = false;
    const createPromise = withMemberResourceWriteBarrier({
      teamId,
      tmbId: leaving.tmbId,
      fn: (barrier) =>
        runInTransaction(
          async (tx) => {
            if (!enteredOnce) {
              enteredOnce = true;
              events.push('create-entered');
              writeEntered.resolve();
            }
            await allowWriteCommit.promise;

            await assertActiveMemberInTx({ teamId, tmbId: leaving.tmbId, tx });
            const app = await injectRepo(AppRepoToken).create({
              data: {
                teamId,
                tmbId: leaving.tmbId,
                name: 'In-flight App',
                type: AppTypeEnum.simple,
                version: 'v2'
              },
              tx
            });
            await createResourceDefaultCollaborators({
              resource: app,
              resourceType: PerResourceTypeEnum.app,
              tmbId: leaving.tmbId,
              tx
            });
            const dataset = await injectRepo(DatasetRepoToken).create({
              data: {
                teamId,
                tmbId: leaving.tmbId,
                name: 'In-flight Dataset',
                type: DatasetTypeEnum.dataset
              },
              tx
            });
            const outLink = await injectRepo(OutLinkRepoToken).create({
              data: {
                shareId: `inflight-share-${Date.now()}`,
                teamId,
                tmbId: leaving.tmbId,
                appId: String(app._id),
                type: PublishChannelEnum.share,
                name: 'In-flight Share'
              },
              tx
            });
            await barrier.verifyValid();
            tx.afterCommit(() => {
              events.push('create-committed');
            });
            return {
              appId: String(app._id),
              datasetId: String(dataset._id),
              outLinkId: outLink._id
            };
          },
          {
            repos: [
              TeamMemberRepoToken,
              AppRepoToken,
              DatasetRepoToken,
              OutLinkRepoToken,
              ResourcePermissionRepoToken
            ]
          }
        )
    });

    await writeEntered.promise;

    // 2. A 离职交接并发到达：必须先拦截后续新创建，并等待在途创建提交后再转移资源。
    const leavePromise = transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    }).then((res) => {
      events.push('leave-committed');
      return res;
    });

    // 先用无写入探测等待离职栅栏生效，再触发真实 createOneCollection 验证立即拦截。
    await vi.waitFor(async () => {
      await expect(
        withMemberResourceWriteBarrier({
          teamId,
          tmbId: leaving.tmbId,
          fn: async () => 'probe'
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    });

    await expect(
      createOneCollection({
        teamId,
        tmbId: leaving.tmbId,
        datasetId: String(baseDataset._id),
        name: 'Blocked Late Collection',
        type: DatasetCollectionTypeEnum.virtual
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    expect(events).toEqual(['create-entered']);

    // 3. 放行在途创建后，离职交接自动接管并把所有新创建资源一并转移给 target。
    allowWriteCommit.resolve();
    const created = await createPromise;
    await leavePromise;

    expect(events).toEqual(['create-entered', 'create-committed', 'leave-committed']);
    expect(String((await findAppById(created.appId))?.tmbId)).toBe(target.tmbId);
    expect((await injectRepo(DatasetRepoToken).findById({ id: created.datasetId }))?.tmbId).toBe(
      target.tmbId
    );
    expect(
      (await injectRepo(OutLinkRepoToken).findByIdInTeam({ id: created.outLinkId, teamId }))?.tmbId
    ).toBe(target.tmbId);
    expect(
      await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId,
        datasetId: String(baseDataset._id)
      })
    ).toHaveLength(0);
  });

  it('rejects writes for left members across collection and skill import and verifies zero skill/version/ACL residue', async () => {
    const {
      owner,
      members: [leaving]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;

    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Post-leave Dataset',
        type: DatasetTypeEnum.dataset
      }
    });

    await injectRepo(TeamMemberRepoToken).updateStatusByTeamAndId({
      teamId,
      id: leaving.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    // 1. 集合创建被事务内活跃校验拒绝，无孤儿集合。
    await expect(
      createOneCollection({
        teamId,
        tmbId: leaving.tmbId.toUpperCase(),
        datasetId: String(dataset._id),
        name: 'Orphan Collection',
        type: DatasetCollectionTypeEnum.virtual
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);

    expect(
      await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId,
        datasetId: String(dataset._id)
      })
    ).toHaveLength(0);

    // 2. Skill 导入在流式上传 S3 之后进入屏障，事务内识别成员已离职并回滚，按真实集合核对 Skill、版本与 ACL 均零残留。
    vi.spyOn(skillStorage, 'uploadSkillPackageStream').mockResolvedValue({
      key: `agent-skills/${teamId}/mock-import.zip`
    });
    vi.spyOn(skillStorage, 'removeSkillPackageTTL').mockResolvedValue(undefined);

    await expect(
      importSkill({
        skill: {
          name: 'Orphan Skill',
          description: 'desc',
          category: [AgentSkillCategoryEnum.other]
        },
        teamId,
        tmbId: leaving.tmbId,
        packageStream: Readable.from(Buffer.from('fake-zip'))
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);

    const remainingSkills = await findAgentSkillDocs({ teamId });
    expect(remainingSkills).toHaveLength(0);
    const remainingVersions = await connectionMongo.connection
      .db!.collection('agent_skills_versions')
      .countDocuments({ tmbId: new Types.ObjectId(leaving.tmbId) });
    expect(remainingVersions).toBe(0);
    const perms = await findResourcePermissionDocs({
      teamId,
      resourceType: PerResourceTypeEnum.agentSkill,
      tmbId: leaving.tmbId
    });
    expect(perms).toHaveLength(0);
  });

  it('never blocks another active member B from creating resources while member A is fenced for leave', async () => {
    const {
      owner,
      members: [memberA, memberB]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Team Shared Dataset',
        type: DatasetTypeEnum.dataset
      }
    });

    const fenceHeld = Promise.withResolvers<void>();
    const releaseFence = Promise.withResolvers<void>();

    const fencePromise = withMemberLeaveWriteFence({
      teamId,
      tmbId: memberA.tmbId,
      fn: async () => {
        fenceHeld.resolve();
        await releaseFence.promise;
      }
    });
    await fenceHeld.promise;

    await expect(
      createOneCollection({
        teamId,
        tmbId: memberA.tmbId,
        datasetId: String(dataset._id),
        name: 'Blocked A',
        type: DatasetCollectionTypeEnum.virtual
      })
    ).rejects.toBe(TeamErrEnum.userNotActive);

    const createdByB = await createOneCollection({
      teamId,
      tmbId: memberB.tmbId,
      datasetId: String(dataset._id),
      name: 'Allowed B',
      type: DatasetCollectionTypeEnum.virtual
    });
    expect(String(createdByB.tmbId)).toBe(memberB.tmbId);

    releaseFence.resolve();
    await fencePromise;
  });

  it('rolls back cleanly on business failure or pre-commit lease loss and verifies zero Skill/Version/ACL residue by exact ID', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;

    // 1. 事务中途抛出业务异常回滚后，资源与 ACL 均不残留，且写槽位已释放。
    await expect(
      withMemberResourceWriteBarrier({
        teamId,
        tmbId: member.tmbId,
        fn: (barrier) =>
          runInTransaction(
            async (tx) => {
              await assertActiveMemberInTx({ teamId, tmbId: member.tmbId, tx });
              const app = await injectRepo(AppRepoToken).create({
                data: {
                  teamId,
                  tmbId: member.tmbId,
                  name: 'Rolled Back App',
                  type: AppTypeEnum.simple,
                  version: 'v2'
                },
                tx
              });
              await createResourceDefaultCollaborators({
                resource: app,
                resourceType: PerResourceTypeEnum.app,
                tmbId: member.tmbId,
                tx
              });
              await barrier.verifyValid();
              throw new Error('simulated-tx-rollback');
            },
            { repos: [TeamMemberRepoToken, AppRepoToken, ResourcePermissionRepoToken] }
          )
      })
    ).rejects.toThrow('simulated-tx-rollback');

    expect(await injectRepo(AppRepoToken).count({ teamId, types: [AppTypeEnum.simple] })).toBe(0);
    expect(
      await findResourcePermissionDocs({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        tmbId: member.tmbId
      })
    ).toHaveLength(0);

    await expect(
      withMemberLeaveWriteFence({
        teamId,
        tmbId: member.tmbId,
        drainTimeoutMs: 50,
        fn: async () => 'drained-immediately'
      })
    ).resolves.toBe('drained-immediately');

    // 2. 提交前失租时 await barrier.verifyValid() 触发事务回滚：按预分配 skillId 精确核对 Skill、版本与 ACL 全部零残留。
    const preallocatedSkillId = createEntityId();
    vi.spyOn(memberWriteBarrier, 'withWriteSlot').mockImplementationOnce(async ({ fn }) =>
      fn({
        signal: AbortSignal.abort(
          new RedisLeaseLostError({ key: 'member-write-inflight:test', label: 'test' })
        ),
        assertValid: () => {
          throw new RedisLeaseLostError({ key: 'member-write-inflight:test', label: 'test' });
        },
        verifyValid: async () => {
          throw new RedisLeaseLostError({ key: 'member-write-inflight:test', label: 'test' });
        }
      })
    );

    await expect(
      withMemberResourceWriteBarrier({
        teamId,
        tmbId: member.tmbId,
        fn: (barrier) =>
          runInTransaction(
            async (tx) => {
              await assertActiveMemberInTx({ teamId, tmbId: member.tmbId, tx });
              const created = await injectRepo(AgentSkillRepoToken).create({
                data: {
                  id: preallocatedSkillId,
                  teamId,
                  tmbId: member.tmbId,
                  name: 'Lease Lost Skill',
                  description: 'desc',
                  type: AgentSkillTypeEnum.skill,
                  source: AgentSkillSourceEnum.personal,
                  category: [AgentSkillCategoryEnum.other]
                },
                tx
              });
              expect(created._id).toBe(preallocatedSkillId);
              await injectRepo(AgentSkillsVersionRepoToken).create({
                data: {
                  skillId: created._id,
                  versionName: 'v0',
                  storageKey: `agent-skills/${teamId}/lost.zip`,
                  tmbId: member.tmbId,
                  createdAt: new Date()
                },
                tx
              });
              await createResourceDefaultCollaborators({
                resource: {
                  _id: created._id,
                  teamId,
                  parentId: created.parentId,
                  inheritPermission: created.inheritPermission,
                  type: AgentSkillTypeEnum.skill
                },
                resourceType: PerResourceTypeEnum.agentSkill,
                tmbId: member.tmbId,
                tx
              });
              await barrier.verifyValid();
            },
            {
              repos: [
                TeamMemberRepoToken,
                AgentSkillRepoToken,
                AgentSkillsVersionRepoToken,
                ResourcePermissionRepoToken
              ]
            }
          )
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);

    expect(await findAgentSkillById(preallocatedSkillId)).toBeNull();
    expect(
      (
        await injectRepo(AgentSkillsVersionRepoToken).findPageBySkillId({
          skillId: preallocatedSkillId
        })
      ).total
    ).toBe(0);
    expect(
      await findResourcePermissionDocs({
        teamId,
        resourceType: PerResourceTypeEnum.agentSkill,
        resourceId: preallocatedSkillId
      })
    ).toHaveLength(0);
  });

  it('preserves promoted S3 rawText and enqueues training on post-commit lease loss, and preserves unknown commit errors without destructive S3 delete', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const defaults = getModelTestDefaults();
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: member.tmbId,
        name: 'Async Staging Dataset',
        type: DatasetTypeEnum.dataset,
        agentModel: defaults.llm!.model,
        vectorModel: defaults.embedding!.model
      }
    });

    const uploadedKey = `dataset/${String(dataset._id)}/parse-source.txt`;
    vi.spyOn(teamLimit, 'checkDatasetIndexLimit').mockResolvedValue({
      totalPoints: 1000,
      usedPoints: 0
    });
    vi.spyOn(getS3DatasetSource(), 'upload').mockResolvedValue(uploadedKey);
    const scheduleDeleteSpy = vi
      .spyOn(s3Deletion, 'scheduleS3Deletion')
      .mockResolvedValue(undefined);
    const enqueueSpy = vi
      .spyOn(trainingRuntime, 'enqueueDatasetTrainingBatch')
      .mockResolvedValue(undefined);

    // 通过拦截 renew-write 脚本返回 0，确定性触发真实心跳失租与 signal.abort（不再依赖模糊 sleep）。
    let failRenewScript = false;
    const origEvalScript = redisCacheAdapter.evalScript.bind(redisCacheAdapter);
    const evalSpy = vi.spyOn(redisCacheAdapter, 'evalScript').mockImplementation(async (params) => {
      if (failRenewScript && params.script.includes('member-write-barrier:renew-write')) {
        return 0;
      }
      return origEvalScript(params);
    });

    const origWithWriteSlot = memberWriteBarrier.withWriteSlot.bind(memberWriteBarrier);
    const slotSpy = vi.spyOn(memberWriteBarrier, 'withWriteSlot');

    const waitUntilAborted = (signal: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', () => resolve(), { once: true });
      });

    try {
      // 1. 事务提交成功后确定性触发失租（signal.aborted === true）：
      //    必须保留已提交 collectionId、继续投递训练队列，且严禁调用 scheduleS3Deletion(delayMs: 0) 误删已转正正文。
      let postCommitSignal: AbortSignal | undefined;
      failRenewScript = false;
      slotSpy.mockImplementationOnce((opts) =>
        origWithWriteSlot({
          ...opts,
          ttlMs: 120,
          renewIntervalMs: 15,
          fn: async (ctx) => {
            postCommitSignal = ctx.signal;
            const res = await opts.fn(ctx);
            // 事务已真实提交，此刻主动令下次心跳续租返回 0 并等待真实 AbortSignal 触发。
            failRenewScript = true;
            await waitUntilAborted(ctx.signal);
            return res;
          }
        })
      );

      const created = await createCollectionAndInsertData({
        dataset,
        rawText: 'Promoted website body text',
        asyncStaging: true,
        createCollectionParams: {
          teamId,
          tmbId: member.tmbId,
          datasetId: String(dataset._id),
          name: 'Committed Page',
          type: DatasetCollectionTypeEnum.link,
          rawLink: 'https://example.com/committed'
        }
      });

      expect(postCommitSignal?.aborted).toBe(true);
      expect(postCommitSignal?.reason).toBeInstanceOf(RedisLeaseLostError);
      expect(created.collectionId).toBeTruthy();
      expect(scheduleDeleteSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).toHaveBeenCalledExactlyOnceWith({
        teamId,
        collectionIds: [created.collectionId]
      });

      // 2. 数据库提交抛 DbTransactionOutcomeUnknownError 且确定性触发失租（signal.aborted === true）：
      //    原样透传 DbTransactionOutcomeUnknownError（绝不被 RedisLeaseLostError 覆盖），且不触发 S3 立即删除。
      scheduleDeleteSpy.mockClear();
      enqueueSpy.mockClear();
      let unknownOutcomeSignal: AbortSignal | undefined;
      failRenewScript = false;
      const unknownOutcomeErr = new DbTransactionOutcomeUnknownError({
        dialect: 'mongo',
        datasource: 'main',
        message: 'commit outcome unknown'
      });
      slotSpy.mockImplementationOnce((opts) =>
        origWithWriteSlot({
          ...opts,
          ttlMs: 120,
          renewIntervalMs: 15,
          fn: async (ctx) => {
            unknownOutcomeSignal = ctx.signal;
            failRenewScript = true;
            await waitUntilAborted(ctx.signal);
            throw unknownOutcomeErr;
          }
        })
      );

      await expect(
        createCollectionAndInsertData({
          dataset,
          rawText: 'Ambiguous commit body text',
          asyncStaging: true,
          createCollectionParams: {
            teamId,
            tmbId: member.tmbId,
            datasetId: String(dataset._id),
            name: 'Unknown Outcome Page',
            type: DatasetCollectionTypeEnum.link,
            rawLink: 'https://example.com/unknown'
          }
        })
      ).rejects.toBe(unknownOutcomeErr);

      expect(unknownOutcomeSignal?.aborted).toBe(true);
      expect(unknownOutcomeSignal?.reason).toBeInstanceOf(RedisLeaseLostError);
      expect(scheduleDeleteSpy).not.toHaveBeenCalled();
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      evalSpy.mockRestore();
      slotSpy.mockRestore();
    }
  });

  it('propagates Redis barrier errors and unknown commit outcomes from bulkInsertFolderCollections without downgrading to failedApiFileIds', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: member.tmbId,
        name: 'Folder Batch Dataset',
        type: DatasetTypeEnum.dataset
      }
    });
    const docs = [
      {
        _id: createEntityId(),
        name: 'folder-a',
        type: DatasetCollectionTypeEnum.folder,
        apiFileId: 'api-folder-a',
        apiFileParentId: null,
        parentId: null
      }
    ];

    const acquireErr = new RedisLeaseAcquireError({
      key: 'member-write-inflight:test',
      label: 'test',
      cause: new Error('redis down')
    });
    vi.spyOn(memberWriteBarrier, 'withWriteSlot').mockRejectedValueOnce(acquireErr);
    await expect(
      bulkInsertFolderCollections({
        teamId,
        tmbId: member.tmbId,
        datasetId: String(dataset._id),
        docs
      })
    ).rejects.toBe(acquireErr);

    const unknownErr = new DbTransactionOutcomeUnknownError({
      dialect: 'mongo',
      datasource: 'main',
      message: 'commit unknown'
    });
    vi.spyOn(dalTransaction, 'runInTransaction').mockRejectedValueOnce(unknownErr);
    await expect(
      bulkInsertFolderCollections({
        teamId,
        tmbId: member.tmbId,
        datasetId: String(dataset._id),
        docs
      })
    ).rejects.toBe(unknownErr);
  });

  it('enforces active, activeOrPendingLeave, and notLeft check modes consistently including legacy waiting and unknown statuses', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);

    expect(resolveMemberWriteCheckModeFromAuthType(AuthUserTypeEnum.token)).toBe('active');
    expect(resolveMemberWriteCheckModeFromAuthType(AuthUserTypeEnum.apikey)).toBe(
      'activeOrPendingLeave'
    );

    // 1. active 状态：三种模式均放行。
    for (const mode of ['active', 'activeOrPendingLeave', 'notLeft'] as const) {
      await expect(
        assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode })
      ).resolves.toBeUndefined();
    }

    // 2. pendingLeave（非停用转入）：active 拒，activeOrPendingLeave 与 notLeft 放行。
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.pendingLeave,
      updateTime: new Date()
    });
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'active' })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'activeOrPendingLeave' })
    ).resolves.toBeUndefined();
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'notLeft' })
    ).resolves.toBeUndefined();

    // 3. forbidden 状态：active 与 activeOrPendingLeave 拒，仅后台同步 notLeft 放行。
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.forbidden,
      updateTime: new Date()
    });
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'active' })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'activeOrPendingLeave' })
    ).rejects.toBe(TeamErrEnum.userNotActive);
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'notLeft' })
    ).resolves.toBeUndefined();

    // 4. leave / 历史 waiting / 未知未来状态：三种模式全部 fail-closed 拒绝。
    const rawCol = connectionMongo.connection.db!.collection('team_members');
    for (const blockedStatus of [TeamMemberStatusEnum.leave, 'waiting', 'future_unknown_status']) {
      await rawCol.updateOne(
        { _id: new Types.ObjectId(member.tmbId) },
        { $set: { status: blockedStatus } }
      );
      for (const mode of ['active', 'activeOrPendingLeave', 'notLeft'] as const) {
        await expect(assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode })).rejects.toBe(
          TeamErrEnum.userNotActive
        );
      }
    }
  });

  it('maps fence contention timeout and drain timeout uniformly to HTTP 409 in withMemberLeaveWriteFence', async () => {
    vi.spyOn(memberWriteBarrier, 'withLeaveFence').mockRejectedValueOnce(
      new MemberWriteBarrierFenceUnavailableError({ teamId: 't1', tmbId: 'm1' })
    );
    await expect(
      withMemberLeaveWriteFence({
        teamId: 't1',
        tmbId: 'm1',
        fn: async () => 'never'
      })
    ).rejects.toMatchObject({ name: ApiHttpError.name, statusCode: 409 });

    vi.spyOn(memberWriteBarrier, 'withLeaveFence').mockRejectedValueOnce(
      new MemberWriteBarrierDrainTimeoutError({ teamId: 't1', tmbId: 'm1', remaining: 2 })
    );
    await expect(
      withMemberLeaveWriteFence({
        teamId: 't1',
        tmbId: 'm1',
        fn: async () => 'never'
      })
    ).rejects.toMatchObject({ name: ApiHttpError.name, statusCode: 409 });
  });
});
