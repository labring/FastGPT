import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { GroupMemberRepoToken } from '@fastgpt/dal/db/repos/groupMember/repo';
import { MemberGroupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { TeamRepoToken } from '@fastgpt/dal/db/repos/team/repo';
import { TeamAuditRepoToken } from '@fastgpt/dal/db/repos/teamAudit/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { TeamMemberLeaveTaskRepoToken } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo';
import type { TeamMemberLeaveTaskRepository } from '@fastgpt/dal/db/repos/teamMemberLeaveTask/repo.type';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  ManageRoleVal,
  NullRoleVal,
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { GroupMemberRole } from '@fastgpt/global/support/permission/memberGroup/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { TeamMemberStatusEnum } from '@fastgpt/global/support/user/team/constant';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import * as datasetTransfer from '@fastgpt/service/core/dataset/mongo/datasetTransfer';
import {
  processTeamMemberLeaveHandoverTask,
  TeamMemberLeaveTaskBusyError,
  TeamMemberLeaveTaskLeaseLostError
} from '@fastgpt/service/support/user/team/leaveHandover/processor';
import {
  initTeamMemberLeaveHandoverWorker,
  recoverTeamMemberLeaveHandoverJobs
} from '@fastgpt/service/support/user/team/leaveHandover/index';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import { getFakeUsers } from '@test/datas/users';
import {
  findOneResourcePermissionDoc,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';

const { taskRepoOverrides, realTaskRepo, withTeamLockMock, addJobMock, getWorkerMock } = vi.hoisted(
  () => ({
    taskRepoOverrides: {} as Partial<TeamMemberLeaveTaskRepository>,
    realTaskRepo: { current: undefined as TeamMemberLeaveTaskRepository | undefined },
    withTeamLockMock: vi.fn(),
    addJobMock: vi.fn(),
    getWorkerMock: vi.fn()
  })
);

vi.mock('@fastgpt/dal/redis/bullmq/services/teamMemberLeaveHandover', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@fastgpt/dal/redis/bullmq/services/teamMemberLeaveHandover')
    >();
  return {
    ...actual,
    teamMemberLeaveHandoverMQService: {
      ...actual.teamMemberLeaveHandoverMQService,
      addJob: addJobMock,
      getWorker: getWorkerMock
    }
  };
});

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, { TeamMemberLeaveTaskRepoToken: token }, actual] =
    await Promise.all([
      import('@fastgpt/service/test/utils/dalRepoMock'),
      import('@fastgpt/dal/db/repos/teamMemberLeaveTask/repo'),
      vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
    ]);
  realTaskRepo.current = actual.injectRepo(token);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'TeamMemberLeaveTaskRepository',
    overrides: taskRepoOverrides
  });
});

vi.unmock('@fastgpt/service/support/user/audit/util');

vi.mock('@fastgpt/service/support/user/lock', () => ({
  withTeamLock: withTeamLockMock,
  withUserLock: vi.fn()
}));

const createMockLeaseContext = () => ({
  signal: new AbortController().signal,
  assertValid: vi.fn()
});

const markMemberLeft = async (teamId: string, tmbId: string) => {
  await injectRepo(TeamMemberRepoToken).updateStatusByTeamAndId({
    teamId,
    id: tmbId,
    status: TeamMemberStatusEnum.leave,
    updateTime: new Date()
  });
};

const createCollection = async ({
  teamId,
  datasetId,
  tmbId,
  name
}: {
  teamId: string;
  datasetId: string;
  tmbId: string;
  name: string;
}) => {
  const [col] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        teamId,
        datasetId,
        tmbId,
        name,
        nameSortKey: buildDatasetCollectionNameSortKey(name),
        type: DatasetCollectionTypeEnum.virtual
      }
    ]
  });
  return col;
};

describe('teamMemberLeaveHandover processor & recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(taskRepoOverrides);
    withTeamLockMock.mockImplementation(
      async (
        _teamId: string,
        fn: (ctx: ReturnType<typeof createMockLeaseContext>) => Promise<unknown>
      ) => fn(createMockLeaseContext())
    );
  });

  afterEach(() => {
    resetDalRepoOverrides(taskRepoOverrides);
  });

  it('transfers multi-batch owned collections, handles full external-managed batch without looping, merges collaborator ACLs, and prevents stale third-party Owner ACL resurrection', async () => {
    const {
      owner,
      members: [leaving, target, thirdParty]
    } = await getFakeUsers(3);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leaving.tmbId);

    const datasetRepo = injectRepo(DatasetRepoToken);
    const managedDataset = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'External Managed KB',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    const enabledDataset = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Enabled Perm KB',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true
      }
    });
    const disabledDataset = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Disabled Perm KB',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: false
      }
    });

    // 前 3 条全部属于外部托管库（batchSize=3 时第 1 整批全是托管集合，检验游标推进不死循环）
    const managedCols = [];
    for (let i = 0; i < 3; i++) {
      managedCols.push(
        await createCollection({
          teamId,
          datasetId: managedDataset._id,
          tmbId: leaving.tmbId,
          name: `managed-${i}`
        })
      );
    }
    // 后 2 条为普通库集合（1 开启权限、1 关闭权限）
    const enabledOwnedCol = await createCollection({
      teamId,
      datasetId: enabledDataset._id,
      tmbId: leaving.tmbId,
      name: 'enabled-owned'
    });
    const disabledOwnedCol = await createCollection({
      teamId,
      datasetId: disabledDataset._id,
      tmbId: leaving.tmbId,
      name: 'disabled-owned'
    });

    // 第三人拥有的集合：
    // 1. 普通协作者权限（ReadRoleVal）→ 应合并给 target
    // 2. 历史残留 OwnerRoleVal 但真实 Owner 是 thirdParty → 必须只删来源行、严禁给 target 合并 Owner 权限！
    // 3. 组继承已覆盖（target 所在组有 ManageRoleVal，leaving 只有 ReadRoleVal）→ 保留继承、不固化个人行
    // 4. 来源显式 0 权限（NullRoleVal）→ 仅删除来源，不覆盖 target 既有权限
    const thirdPartySharedCol = await createCollection({
      teamId,
      datasetId: enabledDataset._id,
      tmbId: thirdParty.tmbId,
      name: 'third-shared'
    });
    const thirdPartyStaleOwnerCol = await createCollection({
      teamId,
      datasetId: enabledDataset._id,
      tmbId: thirdParty.tmbId,
      name: 'third-stale-owner'
    });
    const thirdPartyInheritedCol = await createCollection({
      teamId,
      datasetId: enabledDataset._id,
      tmbId: thirdParty.tmbId,
      name: 'third-inherited'
    });
    const thirdPartyNullPerCol = await createCollection({
      teamId,
      datasetId: enabledDataset._id,
      tmbId: thirdParty.tmbId,
      name: 'third-null-per'
    });

    const targetGroup = await injectRepo(MemberGroupRepoToken).create({
      data: { teamId, name: 'Target Inherit Group' }
    });
    await injectRepo(GroupMemberRepoToken).create({
      data: { groupId: targetGroup._id, tmbId: target.tmbId, role: GroupMemberRole.member }
    });

    await insertResourcePermissionDocs([
      // 外部托管集合 ACL 必须原封不动
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: managedCols[0]._id,
        tmbId: leaving.tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: enabledOwnedCol._id,
        tmbId: leaving.tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: disabledOwnedCol._id,
        tmbId: leaving.tmbId,
        permission: ReadRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartySharedCol._id,
        tmbId: leaving.tmbId,
        permission: WriteRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyStaleOwnerCol._id,
        tmbId: thirdParty.tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyStaleOwnerCol._id,
        tmbId: leaving.tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyInheritedCol._id,
        groupId: targetGroup._id,
        permission: ManageRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyInheritedCol._id,
        tmbId: leaving.tmbId,
        permission: ReadRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyNullPerCol._id,
        tmbId: leaving.tmbId,
        permission: NullRoleVal
      }
    ]);

    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const task = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });

    await processTeamMemberLeaveHandoverTask({ taskId: task._id, teamId }, { batchSize: 3 });
    expect(await taskRepo.findById({ id: task._id, teamId })).toBeNull();

    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    // 托管集合保持原主与原 ACL
    for (const col of managedCols) {
      expect((await collectionRepo.findById({ id: col._id }))?.tmbId).toBe(leaving.tmbId);
    }
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: managedCols[0]._id,
          tmbId: leaving.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);

    // 普通自有集合：均转移 Owner；仅开启集合权限的集合授予 target Owner ACL，来源残留 ACL 均被清空
    expect((await collectionRepo.findById({ id: enabledOwnedCol._id }))?.tmbId).toBe(target.tmbId);
    expect((await collectionRepo.findById({ id: disabledOwnedCol._id }))?.tmbId).toBe(target.tmbId);
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: enabledOwnedCol._id,
          tmbId: target.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: disabledOwnedCol._id,
        tmbId: target.tmbId
      })
    ).toBeNull();
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: disabledOwnedCol._id,
        tmbId: leaving.tmbId
      })
    ).toBeNull();

    // 第三人集合协作者：
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: thirdPartySharedCol._id,
          tmbId: target.tmbId
        })
      )?.permission
    ).toBe(WriteRoleVal);
    // 严禁把第三人集合上的残留 Owner ACL 合并给 target！
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyStaleOwnerCol._id,
        tmbId: leaving.tmbId
      })
    ).toBeNull();
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyStaleOwnerCol._id,
        tmbId: target.tmbId
      })
    ).toBeNull();
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: thirdPartyStaleOwnerCol._id,
          tmbId: thirdParty.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);
    // 组继承已覆盖：删除来源行、不写 target 个人行
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyInheritedCol._id,
        tmbId: target.tmbId
      })
    ).toBeNull();
    // 显式 0 权限只删不转
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: thirdPartyNullPerCol._id,
        tmbId: target.tmbId
      })
    ).toBeNull();
  });

  it.each([
    'valid',
    'last page rollback',
    'missing permission',
    'string reference',
    'corrupt recipient'
  ] as const)(
    'only finishes after validating both sides of the ACL transfer (%s)',
    async (kind) => {
      const {
        owner,
        members: [leaving, target]
      } = await getFakeUsers(2);
      const { teamId } = owner;
      await markMemberLeft(teamId, leaving.tmbId);
      const ds = await injectRepo(DatasetRepoToken).create({
        data: {
          teamId,
          tmbId: owner.tmbId,
          name: 'Shared',
          type: DatasetTypeEnum.dataset,
          collectionPermissionEnabled: true
        }
      });
      const col = await createCollection({
        teamId,
        datasetId: ds._id,
        tmbId: owner.tmbId,
        name: 'Shared'
      });
      const source = {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(leaving.tmbId),
        resourceType: PerResourceTypeEnum.collection,
        resourceId: kind === 'string reference' ? col._id : new Types.ObjectId(col._id),
        ...(kind === 'missing permission' ? {} : { permission: ReadRoleVal })
      };
      const permissions = connectionMongo.connection.collection('resource_permissions');
      await permissions.insertOne(source);
      const corruptRecipient = kind === 'corrupt recipient' ? new Types.ObjectId() : undefined;
      if (corruptRecipient) {
        await permissions.insertOne({
          _id: corruptRecipient,
          teamId: source.teamId,
          tmbId: new Types.ObjectId(target.tmbId),
          resourceType: source.resourceType,
          resourceId: source.resourceId
        });
      }
      const repo = injectRepo(TeamMemberLeaveTaskRepoToken);
      const task = await repo.create({
        data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
      });
      const processTask = () => processTeamMemberLeaveHandoverTask({ teamId, taskId: task._id });
      if (kind === 'last page rollback') {
        // 权限写入并删除任务后、事务提交前中断，复邀守卫与来源权限必须一起恢复。
        taskRepoOverrides.advanceProgress = async (params) => {
          const advanced = await realTaskRepo.current!.advanceProgress(params);
          if (advanced && params.stage === 'acls' && params.nextCursor === null) {
            throw new Error('interrupt after final ACL write');
          }
          return advanced;
        };
        await expect(processTask()).rejects.toThrow('interrupt after final ACL write');
        resetDalRepoOverrides(taskRepoOverrides);
        expect((await repo.findById({ teamId, id: task._id }))?.stage).toBe('acls');
        expect(await permissions.countDocuments({ _id: source._id, tmbId: source.tmbId })).toBe(1);
        await connectionMongo.connection
          .collection('team_member_leave_tasks')
          .updateOne({ _id: new Types.ObjectId(task._id) }, { $set: { leaseUntil: new Date(0) } });
      }
      await processTask();
      const valid = kind === 'valid' || kind === 'last page rollback';
      const remaining = await repo.findById({ teamId, id: task._id });
      if (valid) expect(remaining).toBeNull();
      else {
        expect(remaining?.isolatedAt).toBeInstanceOf(Date);
        expect(remaining?.cursor).toBeUndefined();
        expect(remaining?.isolationError).toContain('resource_permissions');
        expect(remaining?.isolationError).toContain(String(corruptRecipient ?? source._id));
        expect(remaining?.runId).toBeUndefined();
        expect(remaining?.leaseUntil).toBeUndefined();
      }
      expect(await repo.existsByTeamAndTmb({ teamId, tmbId: leaving.tmbId })).toBe(!valid);
      expect(await permissions.countDocuments({ _id: source._id, tmbId: source.tmbId })).toBe(
        valid ? 0 : 1
      );
      const recipient = await findOneResourcePermissionDoc({
        teamId,
        tmbId: target.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: col._id
      });
      if (corruptRecipient) expect(recipient?._id).toEqual(corruptRecipient);
      expect(recipient?.permission).toBe(valid ? ReadRoleVal : undefined);
    }
  );

  it.each(['sync', 'async'] as const)(
    'reads only required collection IDs before handing over ACLs (%s)',
    async (mode) => {
      const {
        owner,
        members: [leaving, target]
      } = await getFakeUsers(2);
      const { teamId } = owner;
      const raw = connectionMongo.connection.collection('dataset_collections');
      for (const kind of ['invalid inheritance', 'managed', 'missing dataset'] as const) {
        const managed = kind === 'managed';
        const ds = await injectRepo(DatasetRepoToken).create({
          data: {
            teamId,
            tmbId: owner.tmbId,
            name: kind,
            type: managed ? DatasetTypeEnum.feishu : DatasetTypeEnum.dataset,
            collectionPermissionEnabled: true,
            ...(managed ? { apiDatasetServer: { permissionSync: true } } : {})
          }
        });
        const col = await createCollection({
          teamId,
          datasetId: ds._id,
          tmbId: owner.tmbId,
          name: kind
        });
        const query = { _id: new Types.ObjectId(col._id) };
        await raw.updateOne(
          query,
          kind === 'missing dataset'
            ? { $unset: { datasetId: 1 } }
            : { $set: { inheritPermission: 'invalid' } }
        );
        const acl = { teamId, resourceType: PerResourceTypeEnum.collection, resourceId: col._id };
        await insertResourcePermissionDocs([
          { ...acl, tmbId: leaving.tmbId, permission: ReadRoleVal }
        ]);
        const broken = kind === 'missing dataset';
        if (mode === 'sync') {
          const result = transferTeamMemberResources({
            teamId,
            fromTmbId: leaving.tmbId,
            toTmbId: target.tmbId
          });
          if (broken) await expect(result).rejects.toMatchObject({ recordId: col._id });
          else await result;
        } else {
          await markMemberLeft(teamId, leaving.tmbId);
          const repo = injectRepo(TeamMemberLeaveTaskRepoToken);
          const task = await repo.create({
            data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
          });
          await processTeamMemberLeaveHandoverTask({ teamId, taskId: task._id });
          const remaining = await repo.findById({ teamId, id: task._id });
          if (broken) expect(remaining?.isolatedAt).toBeInstanceOf(Date);
          else expect(remaining).toBeNull();
        }
        const permission = async (tmbId: string) =>
          (await findOneResourcePermissionDoc({ ...acl, tmbId }))?.permission;
        expect(await permission(leaving.tmbId)).toBe(managed || broken ? ReadRoleVal : undefined);
        expect(await permission(target.tmbId)).toBe(managed || broken ? undefined : ReadRoleVal);
      }
    }
  );

  it('enforces single execution lease on concurrent workers (busy) and rolls back batch mutations on lease loss', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leaving.tmbId);

    const dataset = await injectRepo(DatasetRepoToken).create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Lease Test KB',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true
      }
    });
    const col = await createCollection({
      teamId,
      datasetId: dataset._id,
      tmbId: leaving.tmbId,
      name: 'lease-col'
    });

    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const task = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });

    // 1. 模拟 Worker 1 正在持租执行，Worker 2 并发抢占必须报 TeamMemberLeaveTaskBusyError
    let releaseFirstWorker!: () => void;
    const firstWorkerEntered = new Promise<void>((resolve) => {
      withTeamLockMock.mockImplementationOnce(
        async (
          _teamId: string,
          fn: (ctx: ReturnType<typeof createMockLeaseContext>) => Promise<unknown>
        ) => {
          resolve();
          await new Promise<void>((done) => {
            releaseFirstWorker = done;
          });
          return fn(createMockLeaseContext());
        }
      );
    });

    const firstPromise = processTeamMemberLeaveHandoverTask({ taskId: task._id, teamId });
    await firstWorkerEntered;
    expect(withTeamLockMock).toHaveBeenCalledWith(
      { teamId, waitTimeoutMs: 5000 },
      expect.any(Function)
    );

    await expect(processTeamMemberLeaveHandoverTask({ taskId: task._id, teamId })).rejects.toThrow(
      TeamMemberLeaveTaskBusyError
    );

    releaseFirstWorker();
    await firstPromise;
    expect((await injectRepo(DatasetCollectionRepoToken).findById({ id: col._id }))?.tmbId).toBe(
      target.tmbId
    );

    // 2. 失租回滚：当 advanceProgress 返回 false（模拟过期或被抢占）时抛 TeamMemberLeaveTaskLeaseLostError 并回滚整批集合与 ACL 改动
    const col2 = await createCollection({
      teamId,
      datasetId: dataset._id,
      tmbId: leaving.tmbId,
      name: 'lease-loss-col'
    });
    const task2 = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });
    taskRepoOverrides.advanceProgress = vi.fn().mockResolvedValueOnce(false);

    await expect(processTeamMemberLeaveHandoverTask({ taskId: task2._id, teamId })).rejects.toThrow(
      TeamMemberLeaveTaskLeaseLostError
    );

    // 整批事务已回滚：集合仍归 leaving，target 无 Owner ACL，任务仍保留未推进
    expect((await injectRepo(DatasetCollectionRepoToken).findById({ id: col2._id }))?.tmbId).toBe(
      leaving.tmbId
    );
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: col2._id,
        tmbId: target.tmbId
      })
    ).toBeNull();
    const unchangedTask = await realTaskRepo.current!.findById({ id: task2._id, teamId });
    expect(unchangedTask?.stage).toBe('owners');
  });

  it('rolls back and retries on collectionPermissionBusy, and persists owner fallback without oscillating B -> D -> B', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leaving.tmbId);

    const datasetRepo = injectRepo(DatasetRepoToken);
    const dataset = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Fallback & Busy KB',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true
      }
    });

    const cols = [];
    for (let i = 0; i < 3; i++) {
      cols.push(
        await createCollection({
          teamId,
          datasetId: dataset._id,
          tmbId: leaving.tmbId,
          name: `col-${i}`
        })
      );
    }

    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const task = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });

    // 1. collectionPermissionTask 活跃时整批回滚并抛出 collectionPermissionBusy
    const busyTask = {
      enable: true,
      progress: {
        runId: 'perm-switch-run',
        step: 0
      }
    };
    expect(
      await datasetRepo.advancePermissionTask({
        datasetId: dataset._id,
        teamId,
        next: busyTask
      })
    ).toBe(true);
    await expect(
      processTeamMemberLeaveHandoverTask({ taskId: task._id, teamId }, { batchSize: 1 })
    ).rejects.toBe(DatasetErrEnum.collectionPermissionBusy);
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: cols[0]._id }))?.tmbId
    ).toBe(leaving.tmbId);
    expect(
      await datasetRepo.advancePermissionTask({
        datasetId: dataset._id,
        teamId,
        expected: busyTask
      })
    ).toBe(true);

    // 2. 分批执行（batchSize=1）：
    //    - 第 1 批（cols[0]）转给 target B；
    //    - 第 2 批前将 B 设为 pendingLeave → 第 2 批（cols[1]）回退到团队 Owner D 并持久化 effectiveTargetTmbId = D；
    //    - 第 3 批前将 B 恢复 active → 第 3 批（cols[2]）必须继续转给 D，绝不回切给 B！
    const teamMemberRepo = injectRepo(TeamMemberRepoToken);
    // 将前一次 busy 留下的租约拨至过期，允许同一任务继续恢复执行
    await connectionMongo.connection
      .collection('team_member_leave_tasks')
      .updateOne(
        { _id: new Types.ObjectId(task._id) },
        { $set: { leaseUntil: new Date(Date.now() - 60_000) } }
      );

    let batchIndex = 0;
    withTeamLockMock.mockImplementation(
      async (
        _teamId: string,
        fn: (ctx: ReturnType<typeof createMockLeaseContext>) => Promise<unknown>
      ) => {
        batchIndex += 1;
        if (batchIndex === 2) {
          await teamMemberRepo.updateStatusByTeamAndId({
            teamId,
            id: target.tmbId,
            status: TeamMemberStatusEnum.pendingLeave,
            updateTime: new Date()
          });
        } else if (batchIndex === 3) {
          const midTask = await taskRepo.findById({ id: task._id, teamId });
          expect(midTask?.effectiveTargetTmbId).toBe(owner.tmbId);
          expect(midTask?.fallbackReason).toBe('effective_target_inactive');
          expect(midTask?.fallbackAt).toBeInstanceOf(Date);
          await teamMemberRepo.updateStatusByTeamAndId({
            teamId,
            id: target.tmbId,
            status: TeamMemberStatusEnum.active,
            updateTime: new Date()
          });
        }
        return fn(createMockLeaseContext());
      }
    );

    await processTeamMemberLeaveHandoverTask({ taskId: task._id, teamId }, { batchSize: 1 });

    const collectionRepo = injectRepo(DatasetCollectionRepoToken);
    expect((await collectionRepo.findById({ id: cols[0]._id }))?.tmbId).toBe(target.tmbId);
    expect((await collectionRepo.findById({ id: cols[1]._id }))?.tmbId).toBe(owner.tmbId);
    expect((await collectionRepo.findById({ id: cols[2]._id }))?.tmbId).toBe(owner.tmbId);
    // 团队 Owner 接收已开启集合权限的集合时也必须补写 Owner ACL
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: cols[1]._id,
          tmbId: owner.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);
    expect(await taskRepo.findById({ id: task._id, teamId })).toBeNull();

    // 验证接收人失活回退到团队 Owner 时写入永久系统审计记录（包含 taskId、原目标、实际目标与回退原因）
    const { list: auditRows } = await injectRepo(TeamAuditRepoToken).findTeamPage({
      teamId,
      dateStart: new Date(Date.now() - 60_000),
      dateEnd: new Date(Date.now() + 60_000),
      events: [AuditEventEnum.CONFIRM_LEAVE_TEAM],
      offset: 0,
      limit: 10
    });
    const fallbackAudit = auditRows.find(
      (row) => row.scope === 'system' && row.metadata?.handoverTaskId === task._id
    );
    expect(fallbackAudit).toBeDefined();
    expect(fallbackAudit?.metadata).toMatchObject({
      handoverTaskId: task._id,
      originalTargetTmbId: target.tmbId,
      transferTmbId: owner.tmbId,
      fallbackReason: 'effective_target_inactive'
    });
  });

  it('recovers only stale tasks and discards work for a deleted team', async () => {
    const {
      owner,
      members: [leaving1, leaving2, target]
    } = await getFakeUsers(3);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leaving1.tmbId);
    await markMemberLeft(teamId, leaving2.tmbId);

    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);

    const staleTask = await taskRepo.create({
      data: {
        teamId,
        tmbId: leaving1.tmbId,
        targetTmbId: target.tmbId,
        createTime: new Date(Date.now() - 5 * 60_000)
      }
    });
    const freshTask = await taskRepo.create({
      data: {
        teamId,
        tmbId: leaving2.tmbId,
        targetTmbId: target.tmbId,
        createTime: new Date()
      }
    });
    addJobMock.mockReset().mockResolvedValue(undefined);
    await recoverTeamMemberLeaveHandoverJobs(() => undefined);
    expect(addJobMock).toHaveBeenCalledTimes(1);
    expect(addJobMock).toHaveBeenCalledWith({
      taskId: staleTask._id,
      teamId
    });

    // 团队被软删后 Worker 自动收敛删除任务
    await injectRepo(TeamRepoToken).markDeletedById({ id: teamId });
    await processTeamMemberLeaveHandoverTask({ taskId: freshTask._id, teamId });
    expect(await taskRepo.findById({ id: freshTask._id, teamId })).toBeNull();
  });

  it('re-converges collections when permissionSync turns off after Owner completion (with zero ACL) or after ACL cursor passes, and strictly caps Dataset write locks <= maxDatasetsPerBatch in every tx', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leaving.tmbId);

    const datasetRepo = injectRepo(DatasetRepoToken);
    const collectionRepo = injectRepo(DatasetCollectionRepoToken);

    // 1. 构造 5 个外部托管知识库（超过 maxDatasetsPerBatch = 2，触发分页截断）：
    //    - managedNoAclDs：集合 X 归 leaving 所有，但 leaving 没有任何个人 ACL（验证反例 ①：Owner 完成后关闭托管）；
    //    - managedPastAclDs：集合 Y 归 leaving 所有且含 leaving 个人 ACL（验证反例 ②：ACL 游标越过后再关闭托管）；
    //    - managedStaySyncedDs[0..2]：始终保持托管，验证每批锁数量受限。
    const managedNoAclDs = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Managed No-ACL Ds',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    const managedPastAclDs = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Managed Past-ACL Ds',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true,
        apiDatasetServer: {
          apiServer: { baseUrl: 'https://example.com' },
          permissionSync: true
        }
      }
    });
    const managedStaySyncedDsList = [];
    for (let i = 0; i < 3; i++) {
      managedStaySyncedDsList.push(
        await datasetRepo.create({
          data: {
            teamId,
            tmbId: owner.tmbId,
            name: `Stay Synced Ds ${i}`,
            type: DatasetTypeEnum.dataset,
            collectionPermissionEnabled: true,
            apiDatasetServer: {
              apiServer: { baseUrl: 'https://example.com' },
              permissionSync: true
            }
          }
        })
      );
    }
    const normalDs = await datasetRepo.create({
      data: {
        teamId,
        tmbId: owner.tmbId,
        name: 'Normal Companion Ds',
        type: DatasetTypeEnum.dataset,
        collectionPermissionEnabled: true
      }
    });

    // 集合 X：无 leaving 个人 ACL；集合 Y：有 leaving 个人 ACL；其余集合分布在不同库触发分页截断
    const noAclSyncedCol = await createCollection({
      teamId,
      datasetId: managedNoAclDs._id,
      tmbId: leaving.tmbId,
      name: 'synced-no-acl-col'
    });
    const pastAclSyncedCol = await createCollection({
      teamId,
      datasetId: managedPastAclDs._id,
      tmbId: leaving.tmbId,
      name: 'synced-past-acl-col'
    });
    const staySyncedCols = [];
    for (const ds of managedStaySyncedDsList) {
      staySyncedCols.push(
        await createCollection({
          teamId,
          datasetId: ds._id,
          tmbId: leaving.tmbId,
          name: `stay-synced-in-${ds.name}`
        })
      );
    }
    const normalCol = await createCollection({
      teamId,
      datasetId: normalDs._id,
      tmbId: leaving.tmbId,
      name: 'normal-col'
    });
    // 三个不同库触发 ACL 分页，确保关闭托管时游标已越过 pastAclSyncedCol。
    const collabCol = await createCollection({
      teamId,
      datasetId: normalDs._id,
      tmbId: owner.tmbId,
      name: 'normal-collab-col'
    });
    await insertResourcePermissionDocs([
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: pastAclSyncedCol._id,
        tmbId: leaving.tmbId,
        permission: OwnerRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: collabCol._id,
        tmbId: leaving.tmbId,
        permission: WriteRoleVal
      },
      {
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: staySyncedCols[0]._id,
        tmbId: leaving.tmbId,
        permission: ReadRoleVal
      }
    ]);

    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const task = await taskRepo.create({
      data: { teamId, tmbId: leaving.tmbId, targetTmbId: target.tmbId }
    });

    const maxDatasetsPerBatch = 2;
    const perTxLockCounts = new Map<unknown, number>();
    const originalLockMeta = datasetTransfer.lockDatasetCollectionPermissionMeta;
    const lockMetaSpy = vi.spyOn(datasetTransfer, 'lockDatasetCollectionPermissionMeta');
    lockMetaSpy.mockImplementation(async (params) => {
      const prev = perTxLockCounts.get(params.tx) ?? 0;
      perTxLockCounts.set(params.tx, prev + params.datasetIds.length);
      return originalLockMeta(params);
    });

    // 和 dataset/update 一样，同一事务修改托管配置并重置尚未完成的交接游标。
    const disableSync = (id: string) =>
      runInTransaction(
        async (tx) => {
          await datasetRepo.updateConfigById({
            id,
            data: { apiDatasetServerPatch: { permissionSync: false }, updateTime: new Date() },
            tx
          });
          expect(await taskRepo.reopenPendingCollectionsForTeam({ teamId, tx })).toBe(1);
        },
        { repos: [DatasetRepoToken, TeamMemberLeaveTaskRepoToken] }
      );

    let turnedOffNoAclAfterOwners = false;
    let turnedOffPastAclAfterCursorPassed = false;
    withTeamLockMock.mockImplementation(
      async (
        _teamId: string,
        fn: (ctx: ReturnType<typeof createMockLeaseContext>) => Promise<unknown>
      ) => {
        const snapshot = await taskRepo.findById({ id: task._id, teamId });
        if (snapshot?.stage === 'acls' && !turnedOffNoAclAfterOwners) {
          turnedOffNoAclAfterOwners = true;
          await disableSync(managedNoAclDs._id);
        } else if (
          snapshot?.stage === 'acls' &&
          snapshot.cursor &&
          !turnedOffPastAclAfterCursorPassed
        ) {
          turnedOffPastAclAfterCursorPassed = true;
          await disableSync(managedPastAclDs._id);
        }
        return fn(createMockLeaseContext());
      }
    );

    try {
      await processTeamMemberLeaveHandoverTask(
        { taskId: task._id, teamId },
        { batchSize: 10, maxDatasetsPerBatch }
      );
    } finally {
      lockMetaSpy.mockRestore();
    }

    expect(turnedOffNoAclAfterOwners).toBe(true);
    expect(turnedOffPastAclAfterCursorPassed).toBe(true);
    // 严格按单笔事务累计断言：每笔事务内累计获取的 Dataset 写锁总数均 <= maxDatasetsPerBatch（杜绝同事务多次加锁突破预算）
    const txCumulativeLockCounts = Array.from(perTxLockCounts.values());
    expect(txCumulativeLockCounts.length).toBeGreaterThanOrEqual(5);
    for (const cumulativeCount of txCumulativeLockCounts) {
      expect(cumulativeCount).toBeLessThanOrEqual(maxDatasetsPerBatch);
    }

    // 反例 ①（无来源 ACL）与反例 ②（ACL 游标越过后关闭托管）均已被重开扫描彻底接管
    expect((await collectionRepo.findById({ id: noAclSyncedCol._id }))?.tmbId).toBe(target.tmbId);
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: noAclSyncedCol._id,
          tmbId: target.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);

    expect((await collectionRepo.findById({ id: pastAclSyncedCol._id }))?.tmbId).toBe(target.tmbId);
    expect(
      await findOneResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: pastAclSyncedCol._id,
        tmbId: leaving.tmbId
      })
    ).toBeNull();
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: pastAclSyncedCol._id,
          tmbId: target.tmbId
        })
      )?.permission
    ).toBe(OwnerRoleVal);

    // 常规集合与协作者 ACL 正常交接；始终保持外部托管的 3 个知识库保持原样
    expect((await collectionRepo.findById({ id: normalCol._id }))?.tmbId).toBe(target.tmbId);
    expect(
      (
        await findOneResourcePermissionDoc({
          teamId,
          resourceType: PerResourceTypeEnum.collection,
          resourceId: collabCol._id,
          tmbId: target.tmbId
        })
      )?.permission
    ).toBe(WriteRoleVal);
    for (const stayCol of staySyncedCols) {
      expect((await collectionRepo.findById({ id: stayCol._id }))?.tmbId).toBe(leaving.tmbId);
    }
    expect(await taskRepo.findById({ id: task._id, teamId })).toBeNull();
  });

  it('persistently isolates corrupted collection/task rows and missing source member without infinite cron retries while preserving 409 guards, and skips worker registration on OceanBase', async () => {
    const {
      owner,
      members: [leavingBadCol, leavingMissing, target]
    } = await getFakeUsers(3);
    const teamId = owner.teamId;
    await markMemberLeft(teamId, leavingBadCol.tmbId);
    await markMemberLeft(teamId, leavingMissing.tmbId);

    // 1. 集合缺 datasetId 时必须持久化隔离任务（保留复邀守卫、从 Cron 补偿扫描排除、再次执行直接返回不再死循环）
    await connectionMongo.connection.collection('dataset_collections').insertOne({
      _id: new Types.ObjectId(),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(leavingBadCol.tmbId),
      type: DatasetCollectionTypeEnum.virtual,
      name: 'corrupted-col',
      nameSortKey: 'corrupted-col'
    });
    const taskRepo = injectRepo(TeamMemberLeaveTaskRepoToken);
    const oldCreateTime = new Date(Date.now() - 10 * 60_000);
    const badColTask = await taskRepo.create({
      data: {
        teamId,
        tmbId: leavingBadCol.tmbId,
        targetTmbId: target.tmbId,
        createTime: oldCreateTime
      }
    });
    // 隔离写入未命中时，不能向队列报告处理成功。
    taskRepoOverrides.isolateTask = vi.fn().mockResolvedValueOnce(false);
    await expect(
      processTeamMemberLeaveHandoverTask({ taskId: badColTask._id, teamId })
    ).rejects.toBeInstanceOf(TeamMemberLeaveTaskLeaseLostError);
    resetDalRepoOverrides(taskRepoOverrides);
    await connectionMongo.connection
      .collection('team_member_leave_tasks')
      .updateOne(
        { _id: new Types.ObjectId(badColTask._id) },
        { $set: { leaseUntil: new Date(0) } }
      );
    await processTeamMemberLeaveHandoverTask({ taskId: badColTask._id, teamId });

    const isolatedBadTask = await taskRepo.findById({ id: badColTask._id, teamId });
    expect(isolatedBadTask).not.toBeNull();
    expect(isolatedBadTask?.isolatedAt).toBeInstanceOf(Date);
    expect(isolatedBadTask?.isolationError).toContain('dataset_collections');
    expect(isolatedBadTask?.stage).toBe('owners');
    expect(isolatedBadTask?.runId).toBeUndefined();
    // 复邀与同步守卫继续有效
    expect(await taskRepo.existsByTeamAndTmb({ teamId, tmbId: leavingBadCol.tmbId })).toBe(true);
    // 再次调用直接识别 isolated 并返回，不进入团队锁
    withTeamLockMock.mockClear();
    await processTeamMemberLeaveHandoverTask({ taskId: badColTask._id, teamId });
    expect(withTeamLockMock).not.toHaveBeenCalled();

    // 2. 活跃团队下来源成员缺失必须持久化隔离任务，不得静默标完成删除
    const missingMemberTask = await taskRepo.create({
      data: {
        teamId,
        tmbId: leavingMissing.tmbId,
        targetTmbId: target.tmbId,
        createTime: oldCreateTime
      }
    });
    await connectionMongo.connection
      .collection('team_members')
      .deleteOne({ _id: new Types.ObjectId(leavingMissing.tmbId) });
    await processTeamMemberLeaveHandoverTask({ taskId: missingMemberTask._id, teamId });
    const isolatedMissingTask = await taskRepo.findById({ id: missingMemberTask._id, teamId });
    expect(isolatedMissingTask).not.toBeNull();
    expect(isolatedMissingTask?.isolatedAt).toBeInstanceOf(Date);
    expect(isolatedMissingTask?.isolationError).toMatch(/missing in active team/);
    expect(await taskRepo.existsByTeamAndTmb({ teamId, tmbId: leavingMissing.tmbId })).toBe(true);

    // 3. 损坏任务文档在 claimExecution 阶段同样持久化隔离
    const corruptedTaskTmbId = new Types.ObjectId();
    const corruptedTaskId = new Types.ObjectId();
    await connectionMongo.connection.collection('team_member_leave_tasks').insertOne({
      _id: corruptedTaskId,
      teamId: new Types.ObjectId(teamId),
      tmbId: corruptedTaskTmbId,
      targetTmbId: new Types.ObjectId(target.tmbId),
      effectiveTargetTmbId: 'corrupted-not-oid',
      stage: 'owners',
      createTime: oldCreateTime,
      updateTime: oldCreateTime
    });
    await processTeamMemberLeaveHandoverTask({
      taskId: corruptedTaskId.toHexString(),
      teamId
    });
    const rawCorruptedTask = await connectionMongo.connection
      .collection('team_member_leave_tasks')
      .findOne({ _id: corruptedTaskId });
    expect(rawCorruptedTask?.isolatedAt).toBeInstanceOf(Date);
    expect(typeof rawCorruptedTask?.isolationError).toBe('string');
    expect(
      await taskRepo.existsByTeamAndTmb({ teamId, tmbId: corruptedTaskTmbId.toHexString() })
    ).toBe(true);

    // 4. Cron 补偿扫描不再产出上述已隔离任务（杜绝死循环重投）
    addJobMock.mockClear();
    await recoverTeamMemberLeaveHandoverJobs(() => undefined);
    expect(addJobMock).not.toHaveBeenCalled();

    // 5. OceanBase 方言下 initTeamMemberLeaveHandoverWorker 不得注册 BullMQ Worker；Mongo 方言正常注册
    getWorkerMock.mockClear();
    initTeamMemberLeaveHandoverWorker();
    expect(getWorkerMock).toHaveBeenCalledTimes(1);

    getWorkerMock.mockClear();
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: async ({ execute }) => execute(mockOb.db)
      });
      expect(initTeamMemberLeaveHandoverWorker()).toBeUndefined();
      expect(getWorkerMock).not.toHaveBeenCalled();
    } finally {
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }
  });
});
