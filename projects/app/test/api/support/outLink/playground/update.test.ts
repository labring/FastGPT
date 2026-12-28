import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  PerResourceTypeEnum,
  WritePermissionVal
} from '@fastgpt/global/support/permission/constant';
import { transferTeamMemberResources } from '@fastgpt/service/support/user/team/transfer';
import {
  withMemberLeaveWriteFence,
  withMemberResourceWriteBarrier
} from '@fastgpt/service/support/user/memberWriteBarrier';
import { getFakeUsers } from '@test/datas/users';
import { insertAppDoc } from '@test/utils/appFixture';
import { insertResourcePermissionDoc } from '@test/utils/resourcePermissionFixture';
import { Call } from '@test/utils/request';
import handler from '@/pages/api/support/outLink/playground/update';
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

describe('POST /api/support/outLink/playground/update write barrier', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('drains in-flight first playground save before leave handover so playground outLink transfers to target, and rejects fenced first saves', async () => {
    const {
      owner,
      members: [leaving, target]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;

    const app1 = await insertAppDoc({
      teamId,
      tmbId: owner.tmbId,
      name: 'Playground Race App 1',
      type: AppTypeEnum.simple
    });
    const app2 = await insertAppDoc({
      teamId,
      tmbId: owner.tmbId,
      name: 'Playground Race App 2',
      type: AppTypeEnum.simple
    });
    for (const app of [app1, app2]) {
      await insertResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: String(app._id),
        tmbId: leaving.tmbId,
        permission: WritePermissionVal
      });
    }

    const outLinkRepo = injectRepo(OutLinkRepoToken);
    const origRunInTx = dalTransaction.runInTransaction;
    const entered = createDeferred();
    const allowFinish = createDeferred();
    let pausedFirst = false;
    const txSpy = vi
      .spyOn(dalTransaction, 'runInTransaction')
      .mockImplementation(async (fn, opts) => {
        if (!pausedFirst && opts?.repos?.includes(OutLinkRepoToken)) {
          pausedFirst = true;
          return origRunInTx(async (tx) => {
            entered.resolve();
            await allowFinish.promise;
            return fn(tx);
          }, opts);
        }
        return origRunInTx(fn, opts);
      });

    // 1. 首次保存进入写屏障但尚未提交，此时离职交接并发到达并排空等待。
    const savePromise = Call(handler, {
      auth: leaving,
      body: {
        appId: String(app1._id),
        showRunningStatus: true,
        showSkillReferences: false,
        showCite: true,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: true
      }
    });
    await entered.promise;

    const leavePromise = transferTeamMemberResources({
      teamId,
      fromTmbId: leaving.tmbId,
      toTmbId: target.tmbId
    });

    // 先用无写入探测等待离职栅栏生效，避免首轮探测在栅栏建立前意外落库。
    await vi.waitFor(async () => {
      await expect(
        withMemberResourceWriteBarrier({
          teamId,
          tmbId: leaving.tmbId,
          fn: async () => 'probe'
        })
      ).rejects.toBe(TeamErrEnum.userNotActive);
    });

    // 离职栅栏生效后，app2 的首次 Playground 保存必须立即被拒为 userNotActive，绝不落库孤儿记录。
    const blocked = await Call(handler, {
      auth: leaving,
      body: {
        appId: String(app2._id),
        showRunningStatus: false,
        showSkillReferences: false,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: false
      }
    });
    expect(blocked.error).toBe(TeamErrEnum.userNotActive);

    // 放行 app1 首次保存后，离职交接排空完成并按应用归属将该 Playground OutLink 转移给 app1 所有者 owner（零旧成员残留）。
    allowFinish.resolve();
    const saveRes = await savePromise;
    expect(saveRes.code).toBe(200);
    await leavePromise;
    txSpy.mockRestore();

    const [playground1] = await outLinkRepo.listByAppAndType({
      appId: String(app1._id),
      type: PublishChannelEnum.playground
    });
    expect(playground1).toBeDefined();
    expect(playground1?.type).toBe(PublishChannelEnum.playground);
    expect(playground1?.tmbId).toBe(owner.tmbId);
    expect(playground1?.tmbId).not.toBe(leaving.tmbId);
    expect(playground1?.showWholeResponse).toBe(true);

    const playground2List = await outLinkRepo.listByAppAndType({
      appId: String(app2._id),
      type: PublishChannelEnum.playground
    });
    expect(playground2List).toHaveLength(0);
  });

  it('updates existing playground visibility config without overwriting original owner, while still blocking fenced writers', async () => {
    const {
      owner,
      members: [editorA, editorB]
    } = await getFakeUsers(2);
    const teamId = owner.teamId;

    const app = await insertAppDoc({
      teamId,
      tmbId: owner.tmbId,
      name: 'Existing Playground App',
      type: AppTypeEnum.simple
    });
    for (const member of [editorA, editorB]) {
      await insertResourcePermissionDoc({
        teamId,
        resourceType: PerResourceTypeEnum.app,
        resourceId: String(app._id),
        tmbId: member.tmbId,
        permission: WritePermissionVal
      });
    }

    // editorA 首次创建配置，成为初始 owner。
    const first = await Call(handler, {
      auth: editorA,
      body: {
        appId: String(app._id),
        showRunningStatus: true,
        showSkillReferences: false,
        showCite: false,
        showFullText: false,
        canDownloadSource: false,
        showWholeResponse: false
      }
    });
    expect(first.code).toBe(200);

    // editorB 更新已有配置：更新展示字段，绝不篡改原所有者 editorA。
    const second = await Call(handler, {
      auth: editorB,
      body: {
        appId: String(app._id),
        showRunningStatus: false,
        showSkillReferences: true,
        showCite: true,
        showFullText: true,
        canDownloadSource: true,
        showWholeResponse: true
      }
    });
    expect(second.code).toBe(200);

    const [outLink] = await injectRepo(OutLinkRepoToken).listByAppAndType({
      appId: String(app._id),
      type: PublishChannelEnum.playground
    });
    expect(outLink?.tmbId).toBe(editorA.tmbId);
    expect(outLink?.showSkillReferences).toBe(true);
    expect(outLink?.showWholeResponse).toBe(true);

    // 成员处于离职栅栏期间被拒绝。
    const held = createDeferred();
    const release = createDeferred();
    const fence = withMemberLeaveWriteFence({
      teamId,
      tmbId: editorB.tmbId,
      fn: async () => {
        held.resolve();
        await release.promise;
      }
    });
    await held.promise;
    try {
      const blocked = await Call(handler, {
        auth: editorB,
        body: {
          appId: String(app._id),
          showRunningStatus: true,
          showSkillReferences: false,
          showCite: false,
          showFullText: false,
          canDownloadSource: false,
          showWholeResponse: false
        }
      });
      expect(blocked.error).toBe(TeamErrEnum.userNotActive);
    } finally {
      release.resolve();
      await fence;
    }
  });
});
