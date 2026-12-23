import { afterEach, describe, expect, it, vi } from 'vitest';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { OwnerRoleVal, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/db/testing';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { Types } from '@fastgpt/service/common/mongo';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { AppRegistrationService } from '@fastgpt/service/support/appRegistration/service';

// 验证真实事务路由与外方言拒绝行为，取消全局 sessionRun mock。
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const { bridgeClientSessionToDbSession, mongoSessionRun } =
  await import('@fastgpt/service/common/mongo/sessionRun');
const { applyApiDatasetSyncAll } = await import('@fastgpt/service/core/dataset/apiDataset/service');
const { applyCollectionPermissionStates } =
  await import('@fastgpt/service/core/dataset/apiDataset/permission/writer');

describe('OceanBase mixed-mode routing after PR OB-14 and PR OB-19', () => {
  afterEach(async () => {
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('routes all-OB applyApiDatasetSyncAll and applyCollectionPermissionStates to OceanBase while rejecting foreign Mongo tx', async () => {
    await closeDbRuntime();

    const teamId = String(new Types.ObjectId());
    const tmbId = String(new Types.ObjectId());
    const readerTmbId = String(new Types.ObjectId());
    const datasetId = String(new Types.ObjectId());
    const childFileId = String(new Types.ObjectId());
    const apiDatasetServer = {
      apiServer: { baseUrl: 'https://example.com' },
      permissionSync: true
    };
    const mockOb = createMockOceanBaseKysely((query) => {
      const lower = query.sql.trimStart().toLowerCase();
      if (!lower.startsWith('select')) {
        return { rows: [], numAffectedRows: BigInt(1) };
      }
      if (query.sql.includes('`datasets`')) {
        return {
          rows: [
            {
              _id: datasetId,
              api_dataset_server_json: JSON.stringify(apiDatasetServer),
              collection_permission_task_enable: null
            }
          ]
        };
      }
      return { rows: [] };
    });
    const oceanBaseTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: oceanBaseTxSpy
    });

    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');

    // 1. 外部 Mongo 事务传入已具备 OB 能力的 DatasetRepoToken 必须 fail-closed 拒绝，零 OB SQL。
    await expect(
      mongoSessionRun(async (session) => {
        await applyApiDatasetSyncAll({
          teamId,
          datasetId,
          tx: bridgeClientSessionToDbSession(session),
          updateDataset: true
        });
      })
    ).rejects.toThrow(DbConfigurationError);
    expect(oceanBaseTxSpy).not.toHaveBeenCalled();
    expect(mockOb.queries).toHaveLength(0);

    // 2. 自建事务路径：applyApiDatasetSyncAll 仅声明 [DatasetRepoToken, DatasetCollectionRepoToken]，直接走 OceanBase。
    await applyApiDatasetSyncAll({ teamId, datasetId, updateDataset: true });
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(1);
    expect(mockOb.queries.some((q) => q.sql.includes('`datasets`'))).toBe(true);
    expect(mockOb.queries.some((q) => q.sql.includes('`dataset_collections`'))).toBe(true);

    // 3. applyCollectionPermissionStates 声明 [DatasetRepoToken, DatasetCollectionRepoToken, ResourcePermissionRepoToken]，
    //    OB-14 + OB-19 均已就绪后全部走 OceanBase。
    const obCallsBeforePerm = oceanBaseTxSpy.mock.calls.length;
    await applyCollectionPermissionStates({
      teamId,
      datasetId,
      states: [
        {
          collectionId: childFileId,
          type: DatasetCollectionTypeEnum.apiFile,
          parentId: null,
          collaborators: [
            { tmbId, permission: OwnerRoleVal },
            { tmbId: readerTmbId, permission: ReadRoleVal }
          ],
          currentCollaborators: [],
          isIndependent: false,
          changed: true
        }
      ],
      expectedApiDatasetServer: apiDatasetServer
    });
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(obCallsBeforePerm + 1);

    // 4. 默认事务与双引擎服务（AppRegistration）继续严格走 OceanBase。
    const defaultTxDialect = await runInTransaction(async (tx) => tx.dialect);
    expect(defaultTxDialect).toBe('oceanbase');
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(obCallsBeforePerm + 2);

    const appRegService = new AppRegistrationService();
    const registered = await appRegService.registerApp({
      teamId,
      tmbId,
      appId: String(new Types.ObjectId())
    });
    expect(registered.teamId).toBe(teamId);
    expect(oceanBaseTxSpy).toHaveBeenCalledTimes(obCallsBeforePerm + 3);
    expect(mockOb.queries.some((q) => q.sql.includes('app_registrations'))).toBe(true);
    expect(DatasetTypeEnum.apiDataset).toBe('apiDataset');
  });
});
