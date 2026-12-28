import { Readable } from 'node:stream';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { RedisLeaseLostError } from '@fastgpt/dal/redis/caches/lease';
import { memberWriteBarrier } from '@fastgpt/dal/redis/lease/memberWriteBarrier';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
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
import { importSkill } from '@fastgpt/service/core/ai/skill/manage/import';
import * as skillStorage from '@fastgpt/service/core/ai/skill/package/storage';
import { createOneCollection } from '@fastgpt/service/core/dataset/collection/controller';
import { createResourceDefaultCollaborators } from '@fastgpt/service/support/permission/controller';
import {
  assertActiveMemberInTx,
  resolveMemberWriteCheckModeFromAuthType,
  withMemberLeaveWriteFence,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import { getFakeUsers } from '@test/datas/users';
import { findAppById } from '@test/utils/appFixture';
import { findResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { afterEach, describe, expect, it, vi } from 'vitest';

const createDeferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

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

    const writeEntered = createDeferred();
    const allowWriteCommit = createDeferred();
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
            barrier.assertValid();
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

    // 等待离职栅栏生效：此时 A 的任何新创建（以集合为例）立即被拒为 TeamErrEnum.userNotActive。
    await vi.waitFor(async () => {
      await expect(
        createOneCollection({
          teamId,
          tmbId: leaving.tmbId,
          datasetId: String(baseDataset._id),
          name: 'Blocked Late Collection',
          type: DatasetCollectionTypeEnum.virtual
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    });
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
    // 被拦截的迟到集合绝不能落库成为孤儿记录。
    expect(
      await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId,
        datasetId: String(baseDataset._id)
      })
    ).toHaveLength(0);
  });

  it('rejects writes for left members across collection and skill import without leaving orphan records', async () => {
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

    // 模拟成员已完成离职（状态为 leave）。
    await injectRepo(TeamMemberRepoToken).updateStatusByTeamAndId({
      teamId,
      id: leaving.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });

    // 1. 集合创建被事务内活跃校验拒绝，无孤儿集合与 ACL。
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

    // 2. Skill 导入在流式上传 S3 之后进入屏障，事务内识别成员已离职并回滚，无孤儿 Skill / ACL。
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

    const skills = await injectRepo(AgentSkillRepoToken).listActivePersonalFolders({ teamId });
    expect(skills).toHaveLength(0);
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

    const fenceHeld = createDeferred();
    const releaseFence = createDeferred();

    const fencePromise = withMemberLeaveWriteFence({
      teamId,
      tmbId: memberA.tmbId,
      fn: async () => {
        fenceHeld.resolve();
        await releaseFence.promise;
      }
    });
    await fenceHeld.promise;

    // A 被立即拦截，同团队 B 创建集合零阻塞且归属 B。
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

  it('rolls back cleanly and releases write slot when transaction fails or barrier lease is lost', async () => {
    const {
      owner,
      members: [member]
    } = await getFakeUsers(1);
    const teamId = owner.teamId;

    // 1. 事务中途抛出业务异常回滚后，资源与 ACL 均不残留，且写槽位已释放（后续离职栅栏立即通过）。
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
              barrier.assertValid();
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

    // 槽位已释放，极短 drainTimeout 即可立即拿到离职栅栏。
    await expect(
      withMemberLeaveWriteFence({
        teamId,
        tmbId: member.tmbId,
        drainTimeoutMs: 50,
        fn: async () => 'drained-immediately'
      })
    ).resolves.toBe('drained-immediately');

    // 2. 失租时 barrier.assertValid() 触发事务回滚且不落库孤儿资源。
    vi.spyOn(memberWriteBarrier, 'withWriteSlot').mockImplementationOnce(async ({ fn }) =>
      fn({
        signal: AbortSignal.abort(
          new RedisLeaseLostError({ key: 'member-write-inflight:test', label: 'test' })
        ),
        assertValid: () => {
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
              await injectRepo(AgentSkillRepoToken).create({
                data: {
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
              barrier.assertValid();
            },
            { repos: [TeamMemberRepoToken, AgentSkillRepoToken] }
          )
      })
    ).rejects.toBeInstanceOf(RedisLeaseLostError);

    expect(
      await injectRepo(AgentSkillRepoToken).listActivePersonalFolders({ teamId })
    ).toHaveLength(0);
  });

  it('enforces active, activeOrPendingLeave, and notLeft check modes consistently', async () => {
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
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'active' })
    ).resolves.toBeUndefined();
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'activeOrPendingLeave' })
    ).resolves.toBeUndefined();
    await expect(
      assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode: 'notLeft' })
    ).resolves.toBeUndefined();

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

    // 4. leave 状态：三种模式全部 fail-closed 拒绝。
    await teamMemberRepo.updateStatusByTeamAndId({
      teamId,
      id: member.tmbId,
      status: TeamMemberStatusEnum.leave,
      updateTime: new Date()
    });
    for (const mode of ['active', 'activeOrPendingLeave', 'notLeft'] as const) {
      await expect(assertActiveMemberInTx({ teamId, tmbId: member.tmbId, mode })).rejects.toBe(
        TeamErrEnum.userNotActive
      );
    }
  });
});
