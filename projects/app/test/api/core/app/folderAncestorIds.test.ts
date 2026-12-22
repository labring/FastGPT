import { describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/app/folder/create';
import { moveApp } from '@/service/core/app/move';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { createOceanBaseTestHarness } from '@fastgpt/dal/testing';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { TeamAppCreatePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import * as appController from '@fastgpt/service/core/app/controller';
import * as auditUtil from '@fastgpt/service/support/user/audit/util';
import { findOneAppDoc, getAppCollection, insertAppDoc } from '@test/utils/appFixture';
import { spyOnRunInTransaction } from '@test/utils/dalTransactionSpy';
import { getFakeUsers } from '@test/datas/users';
import { Call } from '@test/utils/request';
import {
  HYBRID_AUTH_OCEANBASE_TABLES,
  restoreMongoRuntime,
  seedOceanBaseTeamPermissionRow,
  selectCoreOceanBaseDdls,
  withHybridOceanBaseMongoRuntime
} from '#fastgpt/app/test/utils/hybridAuthOceanBaseFixture';

describe('POST /api/core/app/folder/create ancestorIds', () => {
  it('stores paths for App and tool folders but not for non-folder documents', async () => {
    const { owner } = await getFakeUsers(1);
    const createFolder = async (name: string, type: AppTypeEnum, parentId?: string) =>
      Call(handler, {
        auth: owner,
        body: { name, type, parentId, intro: '' }
      });

    await expect(createFolder('App root', AppTypeEnum.folder)).resolves.toMatchObject({
      code: 200
    });
    const appRoot = await findOneAppDoc({
      teamId: owner.teamId,
      name: 'App root',
      type: AppTypeEnum.folder
    });
    expect(appRoot?.ancestorIds?.map(String)).toEqual([]);

    await expect(
      createFolder('App child', AppTypeEnum.folder, String(appRoot?._id))
    ).resolves.toMatchObject({ code: 200 });
    const appChild = await findOneAppDoc({
      teamId: owner.teamId,
      name: 'App child',
      type: AppTypeEnum.folder
    });
    expect(appChild?.ancestorIds?.map(String)).toEqual([String(appRoot?._id)]);

    await expect(createFolder('Tool root', AppTypeEnum.toolFolder)).resolves.toMatchObject({
      code: 200
    });
    const toolRoot = await findOneAppDoc({
      teamId: owner.teamId,
      name: 'Tool root',
      type: AppTypeEnum.toolFolder
    });
    expect(toolRoot?.ancestorIds?.map(String)).toEqual([]);
    await expect(
      createFolder('Tool child', AppTypeEnum.toolFolder, String(toolRoot?._id))
    ).resolves.toMatchObject({ code: 200 });
    const toolChild = await findOneAppDoc({
      teamId: owner.teamId,
      name: 'Tool child',
      type: AppTypeEnum.toolFolder
    });
    expect(toolChild?.ancestorIds?.map(String)).toEqual([String(toolRoot?._id)]);

    const app = await insertAppDoc({
      name: 'Leaf app',
      type: AppTypeEnum.workflow,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    expect(await getAppCollection().findOne({ _id: app._id })).not.toHaveProperty('ancestorIds');
  });

  it('rejects cross-tree folder creation', async () => {
    const { owner } = await getFakeUsers(1);
    const createFolder = async (name: string, type: AppTypeEnum, parentId?: string) =>
      Call(handler, {
        auth: owner,
        body: { name, type, parentId, intro: '' }
      });

    const appRoot = await insertAppDoc({
      name: 'app-root',
      type: AppTypeEnum.folder,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });
    const toolRoot = await insertAppDoc({
      name: 'tool-root',
      type: AppTypeEnum.toolFolder,
      teamId: owner.teamId,
      tmbId: owner.tmbId
    });

    // 普通文件夹不能建在工具文件夹下
    const appFolderIntoTool = await createFolder(
      'app-folder-in-tool',
      AppTypeEnum.folder,
      String(toolRoot._id)
    );
    expect(appFolderIntoTool.error).toBe(AppErrEnum.parentFolderTypeMismatch);

    // 工具文件夹不能建在普通文件夹下
    const toolFolderIntoApp = await createFolder(
      'tool-folder-in-app',
      AppTypeEnum.toolFolder,
      String(appRoot._id)
    );
    expect(toolFolderIntoApp.error).toBe(AppErrEnum.parentFolderTypeMismatch);

    // 同树创建仍然正常
    await expect(
      createFolder('app-folder-in-app', AppTypeEnum.folder, String(appRoot._id))
    ).resolves.toMatchObject({ code: 200 });
    await expect(
      createFolder('tool-folder-in-tool', AppTypeEnum.toolFolder, String(toolRoot._id))
    ).resolves.toMatchObject({ code: 200 });
  });

  it('preserves explicit null intro vs omitted intro when creating a folder', async () => {
    const { owner } = await getFakeUsers(1);

    await expect(
      Call(handler, {
        auth: owner,
        body: { name: 'Null Intro Folder', type: AppTypeEnum.folder, intro: null }
      })
    ).resolves.toMatchObject({ code: 200 });
    await expect(
      Call(handler, {
        auth: owner,
        body: { name: 'Omitted Intro Folder', type: AppTypeEnum.folder }
      })
    ).resolves.toMatchObject({ code: 200 });

    const [nullIntroFolder, omittedIntroFolder] = await Promise.all([
      findOneAppDoc({ teamId: owner.teamId, name: 'Null Intro Folder', type: AppTypeEnum.folder }),
      findOneAppDoc({
        teamId: owner.teamId,
        name: 'Omitted Intro Folder',
        type: AppTypeEnum.folder
      })
    ]);
    expect(nullIntroFolder?.intro).toBeNull();
    expect(omittedIntroFolder?.intro).toBe('');
  });

  it('creates folders and moves apps on OceanBase without commit-only timeoutScope rejection', async () => {
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error('FASTGPT_TEST_OCEANBASE_URI is required');
      }
      return;
    }

    const tables = ['apps', 'app_ancestors', 'app_model_issues', ...HYBRID_AUTH_OCEANBASE_TABLES];
    const harness = await createOceanBaseTestHarness({
      uri: obUri,
      tables,
      ddls: selectCoreOceanBaseDdls(tables)
    });
    const dbNameRow = await harness.db
      .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
      .executeTakeFirstOrThrow();
    const obUrl = new URL(obUri);
    obUrl.pathname = `/${dbNameRow.db}`;
    const oceanBaseUrl = obUrl.toString();
    // createOceanBaseTestHarness 会将全局 DbRuntime 切到无 fallbackMongo 的 OceanBase 模式；先恢复 Mongo 供 getFakeUsers 建夹具。
    await restoreMongoRuntime();

    const { owner } = await getFakeUsers(1);
    await seedOceanBaseTeamPermissionRow({
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      permission: TeamAppCreatePermissionVal,
      oceanBaseUrl
    });
    const { calls: txCalls } = spyOnRunInTransaction();
    vi.spyOn(appController, 'updateParentFoldersUpdateTime').mockImplementation(() => undefined);
    vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);

    try {
      await withHybridOceanBaseMongoRuntime(
        async () => {
          const parentCreateStart = txCalls.length;
          const parentRes = await Call(handler, {
            auth: owner,
            body: { name: 'OB Parent', type: AppTypeEnum.folder, intro: '' }
          });
          expect(parentRes.code).toBe(200);
          const childRes = await Call(handler, {
            auth: owner,
            body: { name: 'OB Child', type: AppTypeEnum.folder, intro: '' }
          });
          expect(childRes.code).toBe(200);

          const appRepo = injectRepo(AppRepoToken);
          const links = await appRepo.listParentLinksByTeam({
            teamId: String(owner.teamId)
          });
          const createdFolders = await appRepo.listBasicInfoByIds({
            teamId: String(owner.teamId),
            ids: links.map((link) => link._id)
          });
          const parentFolder = createdFolders.find((item) => item.name === 'OB Parent');
          const childFolder = createdFolders.find((item) => item.name === 'OB Child');
          expect(parentFolder).toBeDefined();
          expect(childFolder).toBeDefined();

          const moveStart = txCalls.length;
          await moveApp({
            req: { auth: owner } as any,
            appId: String(childFolder!._id),
            parentId: String(parentFolder!._id)
          });

          const createTxs = txCalls.slice(parentCreateStart, moveStart);
          expect(createTxs).toHaveLength(2);
          for (const tx of createTxs) {
            expect(tx.repos).toEqual([AppRepoToken, ResourcePermissionRepoToken]);
            expect(tx.callbackRan).toBe(true);
            expect(tx.error).toBeUndefined();
          }

          const moveTxs = txCalls.slice(moveStart);
          expect(moveTxs).toHaveLength(1);
          expect(moveTxs[0]?.repos).toEqual([AppRepoToken, ResourcePermissionRepoToken]);
          expect(moveTxs[0]?.callbackRan).toBe(true);
          expect(moveTxs[0]?.error).toBeUndefined();

          const movedChild = await appRepo.findById({ id: String(childFolder!._id) });
          expect(movedChild?.parentId).toBe(String(parentFolder!._id));
          expect(movedChild?.ancestorIds).toEqual([String(parentFolder!._id)]);
        },
        {
          oceanBaseUrl,
          owner: {
            userId: String(owner.userId),
            teamId: String(owner.teamId),
            tmbId: String(owner.tmbId)
          }
        }
      );
    } finally {
      await restoreMongoRuntime();
      await harness.close();
      await restoreMongoRuntime();
    }
  }, 120_000);
});
