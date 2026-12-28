import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { OwnerRoleVal, PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import { TeamDatasetCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { S3PrivateBucket } from '@fastgpt/service/common/s3/buckets/private';
import * as teamLimit from '@fastgpt/service/support/permission/teamLimit';
import * as memberWriteBarrierService from '@fastgpt/service/support/user/memberWriteBarrier';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import { getFakeUsers } from '@test/datas/users';
import { findAppById } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { Call } from '@test/utils/request';
import { onCreateApp } from '@/pages/api/core/app/create';
import createDatasetWithFilesHandler from '@/pages/api/core/dataset/createWithFiles';
import createOutLinkHandler from '@/pages/api/support/outLink/create';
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

type MockStorageClient = {
  __putObject: (key: string, obj: { body: Buffer } & Record<string, unknown>) => void;
};

const isMockStorageClient = (value: unknown): value is MockStorageClient =>
  typeof value === 'object' &&
  value !== null &&
  '__putObject' in value &&
  typeof Reflect.get(value, '__putObject') === 'function';

const seedTempFile = (teamId: string, filename: string) => {
  const fileId = `temp/${teamId}/${filename}`;
  const bucket = new S3PrivateBucket();
  const storage: unknown = Reflect.get(bucket, 'client');
  if (!isMockStorageClient(storage)) {
    throw new Error('Expected mock S3 client with __putObject');
  }
  storage.__putObject(fileId, {
    body: Buffer.from(filename),
    metadata: { originFilename: encodeURIComponent(filename) },
    contentType: 'application/pdf'
  });
  return fileId;
};

describe('production create APIs with member write barrier', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drains real onCreateApp before transferTeamMemberResources hands over ownership and blocks late outLink/create during fence', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;

    // 预先创建一个共享应用，用于在离职栅栏期间测试迟到的 outLink/create 被阻断。
    const sharedAppId = await onCreateApp({
      teamId,
      tmbId: owner.tmbId,
      name: 'Shared App For OutLink',
      type: AppTypeEnum.simple
    });
    await insertResourcePermissionDoc({
      teamId,
      resourceType: PerResourceTypeEnum.app,
      resourceId: sharedAppId,
      tmbId: leaving.tmbId,
      permission: OwnerRoleVal
    });

    const origRunInTx = dalTransaction.runInTransaction;
    const appEntered = createDeferred();
    const allowAppCommit = createDeferred();
    let pausedAppCreate = false;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, opts) => {
        if (!pausedAppCreate && opts?.repos?.includes(AppRepoToken)) {
          pausedAppCreate = true;
          return origRunInTx(async (tx) => {
            appEntered.resolve();
            await allowAppCommit.promise;
            return fn(tx);
          }, opts);
        }
        return origRunInTx(fn, opts);
      });

    // 1. 真实生产入口 onCreateApp 进入写屏障后在落库前暂停。
    const appCreatePromise = onCreateApp({
      teamId,
      tmbId: leaving.tmbId,
      name: 'In-Flight Prod App',
      type: AppTypeEnum.simple
    });
    await appEntered.promise;

    // 2. 并发触发离职交接：必须等待在途 onCreateApp 提交后接管，同时立即拦截迟到的 outLink/create。
    const leavePromise = transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    // 先用无写入探测等待离职栅栏生效，再触发真实 outLink/create 验证立即拦截且零孤儿外链。
    await vi.waitFor(async () => {
      await expect(
        memberWriteBarrierService.withMemberResourceWriteBarrier({
          teamId,
          tmbId: leaving.tmbId,
          fn: async () => 'probe'
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    });

    const blockedOutLink = await Call(createOutLinkHandler, {
      auth: leaving,
      body: {
        appId: sharedAppId,
        type: PublishChannelEnum.share,
        name: 'Blocked Late Share'
      }
    });
    expect(blockedOutLink.error).toBe(TeamErrEnum.userNotActive);

    allowAppCommit.resolve();
    const createdAppId = await appCreatePromise;
    await leavePromise;
    txSpy.mockRestore();

    // 在途 onCreateApp 产生的新应用已完整交接给 target，迟到 outLink 未落库。
    expect(String((await findAppById(createdAppId))?.tmbId)).toBe(target.tmbId);
    const outLinks = await injectRepo(OutLinkRepoToken).listByAppAndType({
      appId: sharedAppId,
      type: PublishChannelEnum.share
    });
    expect(outLinks).toHaveLength(0);
  });

  it('runs checkDatasetIndexLimit once strictly before member write barrier and DB transaction in createWithFiles', async () => {
    const {
      members: [member]
    } = await getFakeUsers(1);
    await insertResourcePermissionDoc({
      resourceType: 'team',
      teamId: member.teamId,
      resourceId: null,
      tmbId: member.tmbId,
      permission: TeamDatasetCreatePermissionVal
    });

    const file1 = seedTempFile(member.teamId, 'doc-1.pdf');
    const file2 = seedTempFile(member.teamId, 'doc-2.pdf');

    const events: string[] = [];
    const origIndexLimit = teamLimit.checkDatasetIndexLimit;
    vi.spyOn(teamLimit, 'checkDatasetIndexLimit').mockImplementation(async (params) => {
      events.push('checkDatasetIndexLimit');
      return origIndexLimit(params);
    });
    const origBarrier = memberWriteBarrierService.withMemberResourceWriteBarrier;
    vi.spyOn(memberWriteBarrierService, 'withMemberResourceWriteBarrier').mockImplementation(
      async (params) => {
        events.push('barrier:enter');
        try {
          return await origBarrier(params);
        } finally {
          events.push('barrier:exit');
        }
      }
    );
    const origRunInTx = dalTransaction.runInTransaction;
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation(async (fn, options) => {
      events.push('tx:enter');
      try {
        return await origRunInTx(fn, options);
      } finally {
        events.push('tx:exit');
      }
    });

    const res = await Call(createDatasetWithFilesHandler, {
      auth: member,
      body: {
        datasetParams: { name: 'Multi-File Dataset', avatar: '' },
        files: [
          { name: 'doc-1.pdf', fileId: file1 },
          { name: 'doc-2.pdf', fileId: file2 }
        ]
      }
    });

    expect(res.code).toBe(200);
    // 2 个文件也只做 1 次向量额度检查，且严格在进入成员写屏障与主持久化事务之前完成（屏障内零调用）。
    expect(events.filter((e) => e === 'checkDatasetIndexLimit')).toHaveLength(1);
    const barrierEnterIdx = events.indexOf('barrier:enter');
    const barrierExitIdx = events.indexOf('barrier:exit');
    expect(events.indexOf('checkDatasetIndexLimit')).toBeLessThan(barrierEnterIdx);
    expect(events.slice(barrierEnterIdx, barrierExitIdx)).not.toContain('checkDatasetIndexLimit');
    expect(events.slice(barrierEnterIdx, barrierExitIdx)).toContain('tx:enter');
  });
});
