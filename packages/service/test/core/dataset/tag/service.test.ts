import { describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { DatasetCollectionTagRepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTag/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { ensureDatasetTagMigrationCarrier } from '@fastgpt/service/core/dataset/collection/utils';
import { datasetCollectionTagService } from '@fastgpt/service/core/dataset/tag/service';
import {
  getDatasetCollectionTagV2Collection,
  withDatasetCollectionTagV2RepoOverride
} from '@test/utils/datasetCollectionTagV2Fixture';

// 验证真实 MongoDB 副本集事务内的搬迁载体初始化与删除清理
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createDatasetCollectionTagV2ContainerMock } =
    await import('@test/utils/datasetCollectionTagV2Fixture');
  return createDatasetCollectionTagV2ContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>()
  );
});

describe('DatasetCollectionTagService & ensureDatasetTagMigrationCarrier (MongoDB replica set integration)', () => {
  it('initializes carrier options from legacy dataset_collection_tags outside tx and honors mongoSessionRun commit/rollback', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const otherTeamId = new Types.ObjectId().toHexString();
    const datasetId = new Types.ObjectId().toHexString();
    const otherDatasetId = new Types.ObjectId().toHexString();

    const rawCollection = connectionMongo.connection.db!.collection('dataset_collection_tags');
    await rawCollection.insertMany([
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: '  security  '
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'compliance'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'security'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: '   '
      },
      // 损坏旧记录与隔离对照组不应泄漏到当前承载记录
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: null
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(otherTeamId),
        datasetId: new Types.ObjectId(datasetId),
        tag: 'other-team-secret'
      },
      {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(otherDatasetId),
        tag: 'other-dataset-secret'
      }
    ]);

    const tagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);

    // 1. 直接读取验证去重/去空/隔离效果（原始 '  security  ' 因首字符空格按字典序排在 'compliance' 之前）
    expect(await datasetCollectionTagService.listLegacyTagNames({ teamId, datasetId })).toEqual([
      'security',
      'compliance'
    ]);

    // 2. 事务回滚时，创建的 v2 承载记录随事务回滚
    await expect(
      runInTransaction(async (tx) => {
        const carrier = await ensureDatasetTagMigrationCarrier({
          teamId,
          datasetId,
          tx
        });
        expect(carrier.options).toEqual(['security', 'compliance']);
        expect(carrier.fromMigration).toBe(true);
        throw new Error('rollback-carrier');
      })
    ).rejects.toThrow('rollback-carrier');

    expect(await tagV2Repo.findMigrationCarrier({ teamId, datasetId })).toBeNull();

    // 3. 事务提交后 v2 承载记录落库且包含去重/去空后的历史标签选项
    const committed = await runInTransaction((tx) =>
      ensureDatasetTagMigrationCarrier({
        teamId,
        datasetId,
        tx
      })
    );
    expect(committed.options).toEqual(['security', 'compliance']);

    const persisted = await tagV2Repo.findMigrationCarrier({ teamId, datasetId });
    expect(persisted?.options).toEqual(['security', 'compliance']);

    // 4. 清理验证仅删除指定团队指定知识库记录
    expect(
      await datasetCollectionTagService.deleteByDatasets({ teamId, datasetIds: [datasetId] })
    ).toBe(5);
    expect(
      await datasetCollectionTagService.listLegacyTagNames({
        teamId: otherTeamId,
        datasetId
      })
    ).toEqual(['other-team-secret']);
    expect(
      await datasetCollectionTagService.listLegacyTagNames({
        teamId,
        datasetId: otherDatasetId
      })
    ).toEqual(['other-dataset-secret']);
  });

  it('recovers from concurrent E11000 inside runInTransaction via DbTransactionConflictError without reusing aborted tx', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const datasetId = new Types.ObjectId().toHexString();
    const rawV2 = getDatasetCollectionTagV2Collection();
    const tagV2Repo = injectRepo(DatasetCollectionTagV2RepoToken);

    let attempts = 0;
    const carrier = await withDatasetCollectionTagV2RepoOverride({
      method: 'create',
      override: async (params, original) => {
        attempts += 1;
        if (attempts === 1) {
          // 模拟另一并发事务抢先提交迁移承载记录，触发本事务内 E11000
          await rawV2.insertOne({
            _id: new Types.ObjectId(),
            teamId: new Types.ObjectId(params.teamId),
            datasetId: new Types.ObjectId(params.datasetId),
            tag: params.tag,
            tagType: 'array',
            options: ['raced-legacy'],
            fromMigration: true
          });
        }
        return original(params);
      },
      run: () =>
        runInTransaction((tx) =>
          ensureDatasetTagMigrationCarrier({
            teamId,
            datasetId,
            tx
          })
        )
    });

    expect(attempts).toBe(1);
    expect(carrier.options).toEqual(['raced-legacy']);
    expect(carrier.fromMigration).toBe(true);
    expect((await tagV2Repo.findMigrationCarrier({ teamId, datasetId }))?._id).toBe(carrier._id);
  });

  it('returns empty results in pure OceanBase runtime without touching unimplemented Mongo repo or throwing on OB tx', async () => {
    const teamId = new Types.ObjectId().toHexString();
    const datasetId = new Types.ObjectId().toHexString();
    const mongoUri = process.env.MONGODB_URI;
    if (!mongoUri) {
      throw new Error('MONGODB_URI must be set by test setup');
    }
    const oceanBaseTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    }).session;

    await closeDbRuntime();
    try {
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://127.0.0.1:2881/fastgpt'
      });

      expect(() =>
        injectRepo(DatasetCollectionTagRepoToken).listByDataset({
          teamId,
          datasetId
        })
      ).toThrow(DbConfigurationError);

      await expect(
        datasetCollectionTagService.listLegacyTagNames({
          teamId,
          datasetId,
          tx: oceanBaseTx,
          useReadReplica: true
        })
      ).resolves.toEqual([]);
      await expect(
        datasetCollectionTagService.deleteByDatasets({
          teamId,
          datasetIds: [datasetId],
          tx: oceanBaseTx
        })
      ).resolves.toBe(0);
    } finally {
      await closeDbRuntime();
      configureDalRuntime({
        dialect: 'mongo',
        mainWriteUrl: mongoUri,
        logWriteUrl: process.env.MONGODB_LOG_URI
      });
    }
  });
});
