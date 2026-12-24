import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { ZodError } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import {
  ChunkSettingModeEnum,
  DatasetCollectionDataProcessModeEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import {
  DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  getOceanBaseExecutor
} from '@fastgpt/dal/db/oceanbase/base';
import { PersistedBinarySchema } from '@fastgpt/dal/db/parse';
import {
  closeDbRuntime,
  configureDbRuntime,
  DbRuntime,
  getDbRuntime
} from '@fastgpt/dal/db/runtime';
import type { DbSession } from '@fastgpt/dal/db/types';
import { OceanBaseDatasetCollectionRepository } from '../../../../db/repos/datasetCollection/oceanbase/repo';
import {
  DatasetRepoToken,
  DatasetTrainingCommitLockRepoToken
} from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DATASET_ANCESTOR_OCEANBASE_DDL,
  DATASET_OCEANBASE_DDL,
  DatasetAncestorTableName,
  DatasetTableName
} from '../../../../db/repos/dataset/oceanbase/table';
import {
  DatasetCollectionRepoToken,
  DatasetCollectionTrainingOrchestrationRepoToken
} from '@fastgpt/dal/db/repos/datasetCollection/repo';
import {
  DatasetCollectionTrainingWriteSchema,
  type DatasetCollectionMetadataPatch,
  type DatasetCollectionRepository,
  type DatasetCollectionTrainingOrchestrationOperations
} from '@fastgpt/dal/db/repos/datasetCollection/repo.type';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import {
  createManagedDbSession,
  runInTransaction,
  unwrapNativeDbSession
} from '@fastgpt/dal/db/transaction';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertOceanBaseExplainEntries,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  withOceanBaseNoBackslashEscapesInTx,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  DatasetColCollectionName,
  datasetCollectionMongoCollection,
  type DatasetCollectionMongoDoc
} from '../../../../db/repos/datasetCollection/mongo/schema';
import {
  DATASET_COLLECTION_EXT_FILE_UNIQUE_KEY,
  DATASET_COLLECTION_OCEANBASE_DDL,
  DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
  DATASET_TRAINING_PAUSE_TEAM_KEY,
  DatasetCollectionTableName,
  DatasetCollectionTagValueTableName,
  DatasetTrainingPauseTableName,
  type DatasetCollectionDatabase
} from '../../../../db/repos/datasetCollection/oceanbase/table';
import { inspectOceanBaseDdlCompliance } from '../../../../testing/oceanbaseGuard';

const backends = createContractBackends({
  mongoCollections: [datasetCollectionMongoCollection],
  oceanBaseTables: [
    DatasetCollectionTableName,
    DatasetCollectionTagValueTableName,
    DatasetTrainingPauseTableName
  ],
  oceanBaseDdls: [
    DATASET_COLLECTION_OCEANBASE_DDL,
    DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL,
    DATASET_TRAINING_PAUSE_OCEANBASE_DDL
  ]
});

const obBackends = backends.filter((b) => b.dialect === 'oceanbase');

const assertOceanBaseNameSortKeyBytes = async (
  { id, expected }: { id: string; expected: string },
  tx?: DbSession
) => {
  const executor = getOceanBaseExecutor<DatasetCollectionDatabase>({ tx });
  const raw = await executor
    .selectFrom(DatasetCollectionTableName)
    .select(['name_sort_key'])
    .where('_id', '=', id)
    .executeTakeFirstOrThrow();
  const actualBuf = PersistedBinarySchema.parse(raw.name_sort_key);
  expect(Buffer.compare(actualBuf, Buffer.from(expected, 'utf8'))).toBe(0);
};

describe.each(backends)('DatasetCollectionRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetCollectionRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetCollectionRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('分批恢复文档继承仅影响指定 ID，空页不更新整库', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const tmbId = createEntityId();
    const [first, second] = await repo.createMany({
      items: ['first', 'second'].map((name) => ({
        ...scope,
        tmbId,
        name,
        nameSortKey: name,
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: false
      }))
    });
    await repo.resetInheritPermissionByDataset({ ...scope, ids: [] });
    const read = async (id: string) => (await repo.findById({ id }))?.inheritPermission;
    expect(await read(first._id)).toBe(false);
    await repo.resetInheritPermissionByDataset({ ...scope, ids: [first._id] });
    expect(await read(first._id)).toBe(true);
    expect(await read(second._id)).toBe(false);
  });

  it('列表重建按主键游标读取活跃集合，准备阶段仅清理活跃集合执行权', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const tmbId = createEntityId();
    const training = {
      status: 'active' as const,
      revision: 1,
      usageId: createEntityId(),
      runId: 'before',
      runningItems: { [createEntityId()]: TrainingModeEnum.index }
    };
    const [activeA, activeB, activeC, deleted] = await repo.createMany({
      items: ['a', 'b', 'c', 'deleted'].map((name) => ({
        ...scope,
        tmbId,
        name,
        nameSortKey: name,
        type: DatasetCollectionTypeEnum.file,
        imageIndex: true,
        training
      }))
    });
    const deletedId = deleted._id;
    expect(await repo.markForDeletion({ ...scope, collectionIds: [deletedId] })).toBe(1);
    const activeIds = [activeA._id, activeB._id, activeC._id].sort();

    expect(
      (
        await repo.listRebuildCollections({
          ...scope,
          inclusive: false,
          limit: 10
        })
      ).map((row) => row._id)
    ).toEqual(activeIds);
    const firstPage = await repo.listRebuildCollections({
      ...scope,
      inclusive: false,
      limit: 1
    });
    expect(firstPage.map((row) => row._id)).toEqual([activeIds[0]]);
    expect(
      (
        await repo.listRebuildCollections({
          ...scope,
          collectionId: firstPage[0]?._id,
          inclusive: true,
          limit: 10
        })
      ).map((row) => row._id)
    ).toEqual(activeIds);
    expect(
      (
        await repo.listRebuildCollections({
          ...scope,
          collectionId: firstPage[0]?._id,
          inclusive: false,
          limit: 10
        })
      ).map((row) => row._id)
    ).toEqual(activeIds.slice(1));

    const expectedInvalidErrorName = backend.dialect === 'mongo' ? 'BSONError' : 'ZodError';
    await expect(
      repo.listRebuildCollections({
        ...scope,
        collectionId: '',
        inclusive: false,
        limit: 1
      })
    ).rejects.toMatchObject({ name: expectedInvalidErrorName });
    await expect(
      repo.prepareRebuildCollections({
        ...scope,
        ids: ['invalid-id'],
        disableImageIndex: true
      })
    ).rejects.toMatchObject({ name: expectedInvalidErrorName });

    await repo.prepareRebuildCollections({
      ...scope,
      ids: [activeA._id, deletedId],
      disableImageIndex: true
    });
    const prepared = await repo.findById({ id: activeA._id });
    expect(prepared?.training).toEqual({
      status: 'active',
      revision: 1,
      usageId: training.usageId
    });
    expect(prepared?.imageIndex).toBe(false);
    expect((await repo.findById({ id: activeB._id }))?.training).toMatchObject(training);
    expect((await repo.findById({ id: activeB._id }))?.imageIndex).toBe(true);

    await repo.prepareRebuildCollections({ ...scope, ids: [], disableImageIndex: true });
    expect((await repo.findById({ id: activeC._id }))?.imageIndex).toBe(true);
    expect((await repo.findById({ id: activeB._id }))?.training).toMatchObject(training);
  });

  it('includes marked rows only for whole dataset cleanup and reads just the legacy image reference', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const id = createEntityId();
    if (backend.dialect === 'mongo') {
      await ctx.insertRawRow({
        table: DatasetColCollectionName,
        row: {
          _id: new Types.ObjectId(id),
          teamId: new Types.ObjectId(teamId),
          datasetId: new Types.ObjectId(datasetId),
          deleteTime: new Date(),
          chunkImagePrefixId: 42,
          metadata: { relatedImgId: 'legacy' }
        }
      });
    } else {
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: id,
          team_id: teamId,
          tmb_id: createEntityId(),
          dataset_id: datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'marked-row',
          delete_time: new Date(),
          chunk_image_prefix_id: '42',
          metadata_json: JSON.stringify({ relatedImgId: 'legacy' })
        }
      });
    }
    const ids = { teamId, collectionIds: [id] };
    expect(await repo.deleteByIds(ids)).toBe(0);
    expect(await repo.listDatasetDeletionBatch({ teamId, datasetId })).toMatchObject([
      { _id: id, metadata: { relatedImgId: 'legacy' } }
    ]);
    expect(await repo.deleteByIds({ ...ids, includeDeleting: true })).toBe(1);
  });

  it('creates, reads, updates metadata/nameSortKey, enforces externalFileId uniqueness, and strips nameSortKey from DTOs', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const presetId = createEntityId();

    const [created] = await repo.createMany({
      items: [
        {
          _id: presetId,
          teamId: teamId.toUpperCase(),
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Doc A',
          nameSortKey: '0:d:1:doc a',
          externalFileId: 'ext-1',
          trainingType: DatasetCollectionDataProcessModeEnum.chunk,
          chunkSettingMode: ChunkSettingModeEnum.custom,
          autoIndexes: true,
          metadata: { source: 'upload' }
        }
      ]
    });

    expect(created._id).toBe(presetId);
    expect(created.teamId).toBe(teamId);
    expect(created.parentId).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(created, 'nameSortKey')).toBe(false);

    // 同一知识库下重复 externalFileId 触发唯一键冲突映射为 DbUniqueConflictError
    await expect(
      repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc Dup',
            nameSortKey: '0:d:1:doc dup',
            externalFileId: 'ext-1'
          }
        ]
      })
    ).rejects.toThrow(DbUniqueConflictError);

    expect(await repo.findIdByExternalFileId({ datasetId, externalFileId: 'ext-1' })).toBe(
      presetId
    );
    expect(await repo.existsById({ id: presetId })).toBe(true);
    expect(await repo.existsById({ id: 'invalid-id' })).toBe(false);
    expect(await repo.findNameById({ id: presetId })).toBe('Doc A');
    expect(await repo.findDatasetIdById({ teamId, collectionId: presetId })).toBe(datasetId);

    // 局部元数据更新：改名必须同步更新 nameSortKey，不覆盖未提交字段
    await repo.updateMetadataById({
      id: presetId,
      name: 'Alpha Doc',
      nameSortKey: '0:a:1:alpha doc',
      forbid: true
    });
    const reloaded = await repo.findById({ id: presetId, excludeTraining: true });
    expect(reloaded?.name).toBe('Alpha Doc');
    expect(reloaded?.forbid).toBe(true);
    expect(reloaded?.autoIndexes).toBe(true);
    expect(reloaded?.metadata).toEqual({ source: 'upload' });
    expect(Object.prototype.hasOwnProperty.call(reloaded, 'nameSortKey')).toBe(false);

    // 换主原子 CAS：团队或旧负责人不匹配返回 false，匹配时更新并返回 true
    const nextOwnerId = createEntityId();
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId: createEntityId(),
        fromTmbId: tmbId,
        toTmbId: nextOwnerId
      })
    ).toBe(false);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: createEntityId(),
        toTmbId: nextOwnerId
      })
    ).toBe(false);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: tmbId,
        toTmbId: nextOwnerId
      })
    ).toBe(true);
    expect((await repo.findById({ id: presetId, excludeTraining: true }))?.tmbId).toBe(nextOwnerId);
    expect(
      await repo.transferOwnerById({
        id: presetId,
        teamId,
        fromTmbId: nextOwnerId,
        toTmbId: tmbId
      })
    ).toBe(true);

    // 通过名称索引排序验证底层确实落库了最新的 nameSortKey（原 0:d:1:doc a 会排在 Beta 之后）
    const [beta] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Beta Doc',
          nameSortKey: '0:b:1:beta doc'
        }
      ]
    });
    const sorted = await repo.listPage({
      filter: { teamId, datasetId, parentScope: { kind: 'root' } },
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    expect(sorted.map((item) => item._id)).toEqual([presetId, beta._id]);
    expect(
      await repo.listPage({
        filter: { teamId, datasetId, parentScope: { kind: 'root' } },
        sortBy: 'name',
        sortOrder: 'asc',
        offset: Number.MAX_SAFE_INTEGER,
        limit: 10
      })
    ).toEqual([]);

    // chunkImagePrefixId 原子初始化与核验
    const prefix = await repo.ensureChunkImagePrefixId({
      teamId,
      datasetId,
      collectionId: presetId
    });
    expect(prefix).toBe(presetId);
    expect(
      await repo.hasChunkImagePrefixId({
        teamId,
        datasetId,
        collectionId: presetId,
        chunkImagePrefixId: presetId
      })
    ).toBe(true);
  });

  it('keeps nameSortKey synchronized across all five name write paths and preserves it on non-rename updates', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const usageId = createEntityId();

    const expectedNames = new Map<string, string>();

    const listOrderedRows = async (sortOrder: 'asc' | 'desc') => {
      const page = await repo.listPage({
        filter: { teamId, datasetId, parentScope: { kind: 'root' } },
        sortBy: 'name',
        sortOrder,
        offset: 0,
        limit: 20
      });
      expect(page.every((row) => !Object.prototype.hasOwnProperty.call(row, 'nameSortKey'))).toBe(
        true
      );
      return page.map((row) => ({ _id: row._id, name: row.name }));
    };

    const assertOrder = async (expectedAsc: string[]) => {
      const expectedRows = expectedAsc.map((id) => ({ _id: id, name: expectedNames.get(id) }));
      expect(await listOrderedRows('asc')).toEqual(expectedRows);
      expect(await listOrderedRows('desc')).toEqual([...expectedRows].reverse());
    };

    const assertRawNameSortKey = async (id: string, expected: string) => {
      if (backend.dialect !== 'oceanbase') return;
      await assertOceanBaseNameSortKeyBytes({ id, expected });
    };

    // 1. createMany：写入倒置的 nameSortKey 与尾随空格排序键，验证 NO-PAD 字节序且 DTO 不泄露 nameSortKey
    const baseItem = { teamId, tmbId, datasetId, type: DatasetCollectionTypeEnum.file };
    const anchorKey = '0:m:1:anchor';
    const anchorSpacedKey = '0:m:1:anchor ';
    const [target, anchor, anchorSpaced, apiDoc, parseDoc, completeDoc] = await repo.createMany({
      items: [
        { ...baseItem, name: 'A-target-init', nameSortKey: '0:z:1:init' },
        { ...baseItem, name: 'M-anchor', nameSortKey: anchorKey },
        { ...baseItem, name: 'M-anchor-spaced', nameSortKey: anchorSpacedKey },
        { ...baseItem, name: 'B-api-init', nameSortKey: '0:d:1:api', apiFileId: 'api-file-1' },
        {
          ...baseItem,
          name: 'C-stage-init',
          nameSortKey: '0:p:1:stage-init',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            runId: 'run-stage-1',
            parse: { status: 'active' }
          }
        },
        {
          ...baseItem,
          name: 'D-complete-init',
          nameSortKey: '0:q:1:complete-init',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            runId: 'run-complete-1',
            parse: { status: 'active' }
          }
        }
      ]
    });
    expect(
      [target, anchor, anchorSpaced, apiDoc, parseDoc, completeDoc].every(
        (row) => !Object.prototype.hasOwnProperty.call(row, 'nameSortKey')
      )
    ).toBe(true);
    expectedNames.set(target._id, 'A-target-init');
    expectedNames.set(anchor._id, 'M-anchor');
    expectedNames.set(anchorSpaced._id, 'M-anchor-spaced');
    expectedNames.set(apiDoc._id, 'B-api-init');
    expectedNames.set(parseDoc._id, 'C-stage-init');
    expectedNames.set(completeDoc._id, 'D-complete-init');
    await assertOrder([
      apiDoc._id,
      anchor._id,
      anchorSpaced._id,
      parseDoc._id,
      completeDoc._id,
      target._id
    ]);
    await assertRawNameSortKey(target._id, '0:z:1:init');
    await assertRawNameSortKey(anchorSpaced._id, anchorSpacedKey);

    // 2a. updateMetadataById（无 tags 分支）：改名使用与 name 字典序相反的键，确保排序由新 nameSortKey 驱动
    await repo.updateMetadataById({
      id: target._id,
      name: 'Z-target-meta',
      nameSortKey: '0:a:1:meta'
    });
    expectedNames.set(target._id, 'Z-target-meta');
    await assertOrder([
      target._id,
      apiDoc._id,
      anchor._id,
      anchorSpaced._id,
      parseDoc._id,
      completeDoc._id
    ]);
    await assertRawNameSortKey(target._id, '0:a:1:meta');

    // 2b. updateMetadataById（带 tags 的事务分支）：同步更新 tags、name 与 nameSortKey
    await repo.updateMetadataById({
      id: target._id,
      name: 'A-target-tagged',
      nameSortKey: '0:n:1:tagged',
      tags: ['tag-renamed']
    });
    expectedNames.set(target._id, 'A-target-tagged');
    const taggedReloaded = await repo.findById({ id: target._id, teamId });
    expect(taggedReloaded?.name).toBe('A-target-tagged');
    expect(taggedReloaded?.tags).toEqual(['tag-renamed']);
    await assertOrder([
      apiDoc._id,
      anchor._id,
      anchorSpaced._id,
      target._id,
      parseDoc._id,
      completeDoc._id
    ]);
    await assertRawNameSortKey(target._id, '0:n:1:tagged');

    // 2c. updateMetadataById（非改名更新）：不得覆盖既有 nameSortKey
    await repo.updateMetadataById({
      id: target._id,
      forbid: true,
      updateTime: new Date('2026-12-01T00:00:00.000Z')
    });
    expect((await repo.findById({ id: target._id, teamId }))?.forbid).toBe(true);
    await assertOrder([
      apiDoc._id,
      anchor._id,
      anchorSpaced._id,
      target._id,
      parseDoc._id,
      completeDoc._id
    ]);
    await assertRawNameSortKey(target._id, '0:n:1:tagged');

    // 3. bulkRename：apiFileId 不匹配时不改动；匹配项（含反斜杠、\x1f、尾随空格）双写 name 与 nameSortKey
    const mismatchRes = await repo.bulkRename({
      teamId,
      datasetId,
      items: [
        {
          collectionId: apiDoc._id,
          apiFileId: 'wrong-api-id',
          name: 'Should-Not-Apply',
          nameSortKey: '0:x:1:wrong'
        }
      ]
    });
    expect(mismatchRes.modifiedCount).toBe(0);
    expect((await repo.findById({ id: apiDoc._id, teamId }))?.name).toBe('B-api-init');
    await assertOrder([
      apiDoc._id,
      anchor._id,
      anchorSpaced._id,
      target._id,
      parseDoc._id,
      completeDoc._id
    ]);
    await assertRawNameSortKey(apiDoc._id, '0:d:1:api');

    const bulkTargetKey = '0:b:0:bulk\\path\x1fraw ';
    const bulkApiKey = '0:y:1:bulk-api';
    const renameRes = await repo.bulkRename({
      teamId,
      datasetId,
      items: [
        { collectionId: target._id, name: 'Z-target-bulk', nameSortKey: bulkTargetKey },
        {
          collectionId: apiDoc._id,
          apiFileId: 'api-file-1',
          name: 'A-api-bulk',
          nameSortKey: bulkApiKey
        }
      ]
    });
    expect(renameRes.modifiedCount).toBe(2);
    expectedNames.set(target._id, 'Z-target-bulk');
    expectedNames.set(apiDoc._id, 'A-api-bulk');
    expect((await repo.findById({ id: target._id, teamId }))?.name).toBe('Z-target-bulk');
    expect((await repo.findById({ id: apiDoc._id, teamId }))?.name).toBe('A-api-bulk');
    await assertOrder([
      target._id,
      anchor._id,
      anchorSpaced._id,
      parseDoc._id,
      completeDoc._id,
      apiDoc._id
    ]);
    await assertRawNameSortKey(target._id, bulkTargetKey);
    await assertRawNameSortKey(apiDoc._id, bulkApiKey);

    // 4a. commitTrainingParseStaging（带 name）：双写 name 与 nameSortKey，hashRawText 暂存为 pendingHashRawText
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: parseDoc._id,
        runId: 'run-stage-1',
        parseRunId: 'parse-stage-1',
        stagedCount: 1,
        update: {
          name: 'Z-stage-renamed',
          nameSortKey: '0:c:1:stage',
          hashRawText: 'hash-stage-1'
        }
      })
    ).toBe(true);
    expectedNames.set(parseDoc._id, 'Z-stage-renamed');
    const stagedReloaded = await repo.findById({ id: parseDoc._id, teamId });
    expect(stagedReloaded?.name).toBe('Z-stage-renamed');
    expect(stagedReloaded?.hashRawText).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(stagedReloaded, 'nameSortKey')).toBe(false);
    await assertOrder([
      target._id,
      parseDoc._id,
      anchor._id,
      anchorSpaced._id,
      completeDoc._id,
      apiDoc._id
    ]);
    await assertRawNameSortKey(parseDoc._id, '0:c:1:stage');

    // 4b. commitTrainingParseStaging（非改名更新）：不得覆盖既有 nameSortKey
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: completeDoc._id,
        runId: 'run-complete-1',
        parseRunId: 'parse-complete-1',
        stagedCount: 1,
        update: { hashRawText: 'hash-complete-pending' }
      })
    ).toBe(true);
    await assertOrder([
      target._id,
      parseDoc._id,
      anchor._id,
      anchorSpaced._id,
      completeDoc._id,
      apiDoc._id
    ]);
    await assertRawNameSortKey(completeDoc._id, '0:q:1:complete-init');

    // 5a. completeTrainingParse（非改名更新）：发布 hashRawText 并保留既有 nameSortKey
    expect(
      await repo.completeTrainingParse({
        collectionId: parseDoc._id,
        runId: 'run-stage-1',
        expectedParseRunId: 'parse-stage-1',
        update: { hashRawText: 'hash-stage-1' }
      })
    ).toBe(true);
    expect((await repo.findById({ id: parseDoc._id, teamId }))?.hashRawText).toBe('hash-stage-1');
    await assertOrder([
      target._id,
      parseDoc._id,
      anchor._id,
      anchorSpaced._id,
      completeDoc._id,
      apiDoc._id
    ]);
    await assertRawNameSortKey(parseDoc._id, '0:c:1:stage');

    // 5b. completeTrainingParse（带 name）：双写 name 与 nameSortKey（移至首位）并发布 hashRawText
    expect(
      await repo.completeTrainingParse({
        collectionId: completeDoc._id,
        runId: 'run-complete-1',
        expectedParseRunId: 'parse-complete-1',
        update: {
          name: 'Z-complete-renamed',
          nameSortKey: '0:a:1:complete',
          hashRawText: 'hash-complete-final'
        }
      })
    ).toBe(true);
    expectedNames.set(completeDoc._id, 'Z-complete-renamed');
    const completedReloaded = await repo.findById({ id: completeDoc._id, teamId });
    expect(completedReloaded?.name).toBe('Z-complete-renamed');
    expect(completedReloaded?.hashRawText).toBe('hash-complete-final');
    await assertOrder([
      completeDoc._id,
      target._id,
      parseDoc._id,
      anchor._id,
      anchorSpaced._id,
      apiDoc._id
    ]);
    await assertRawNameSortKey(completeDoc._id, '0:a:1:complete');
  });

  it.runIf(backend.dialect === 'mongo')(
    'shallow merges sanitized metadata patch across legacy shapes and active rows',
    async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();

      const insertRaw = async (
        mode: 'object' | 'null' | 'missing' | 'array',
        metadata: Record<string, unknown> | unknown[] = {}
      ) => {
        const id = createEntityId();
        await ctx.insertRawRow({
          table: DatasetColCollectionName,
          row: {
            _id: new Types.ObjectId(id),
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(tmbId),
            datasetId: new Types.ObjectId(datasetId),
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'Doc',
            nameSortKey: '0:d:1:doc',
            ...(mode === 'object'
              ? { metadata }
              : mode === 'null'
                ? { metadata: null }
                : mode === 'array'
                  ? { metadata }
                  : {})
          }
        });
        return id;
      };

      const objectId = await insertRaw('object', {
        keep: '原始-$1',
        nested: { a: 1 },
        drop: 'x'
      });
      const nullId = await insertRaw('null');
      const missingId = await insertRaw('missing');
      const nullRemoveId = await insertRaw('null');
      const arrayRemoveId = await insertRaw('array', ['dirty']);

      // 名称与 metadata 补丁同批更新；顶层合并保留其他键及原始值、删除 undefined 键、显式 null 保留
      await repo.updateMetadataById({
        id: objectId,
        name: 'Renamed',
        nameSortKey: '0:r:1:renamed',
        metadata: {
          added: 'raw-$literal',
          nullKey: null,
          drop: undefined
        }
      });
      const objectRow = await repo.findById({ id: objectId, teamId, datasetId });
      expect(objectRow?.name).toBe('Renamed');
      expect(objectRow?.metadata).toEqual({
        keep: '原始-$1',
        nested: { a: 1 },
        added: 'raw-$literal',
        nullKey: null
      });

      // metadata: null 视为空对象后合并
      await repo.updateMetadataById({
        id: nullId,
        metadata: { first: '1', second: 2 }
      });
      expect((await repo.findById({ id: nullId, teamId, datasetId }))?.metadata).toEqual({
        first: '1',
        second: 2
      });
      await repo.updateMetadataById({
        id: nullId,
        metadata: { first: undefined }
      });
      expect((await repo.findById({ id: nullId, teamId, datasetId }))?.metadata).toEqual({
        second: 2
      });

      // metadata 缺失时写入变对象；纯删除缺失键保持缺失；已有对象删除最后一个键后为空对象
      await repo.updateMetadataById({
        id: missingId,
        metadata: { x: '1' }
      });
      expect((await repo.findById({ id: missingId, teamId, datasetId }))?.metadata).toEqual({
        x: '1'
      });
      await repo.updateMetadataById({
        id: missingId,
        metadata: { x: undefined }
      });
      expect((await repo.findById({ id: missingId, teamId, datasetId }))?.metadata).toEqual({});
      // 纯删除：缺失保持缺失，null/数组归一为空对象
      const untouchedMissingId = await insertRaw('missing');
      await repo.updateMetadataById({
        id: untouchedMissingId,
        metadata: { absent: undefined }
      });
      expect(
        (await repo.findById({ id: untouchedMissingId, teamId, datasetId }))?.metadata
      ).toBeUndefined();
      await repo.updateMetadataById({ id: nullRemoveId, metadata: { absent: undefined } });
      expect((await repo.findById({ id: nullRemoveId, teamId, datasetId }))?.metadata).toEqual({});
      await repo.updateMetadataById({ id: arrayRemoveId, metadata: { absent: undefined } });
      expect((await repo.findById({ id: arrayRemoveId, teamId, datasetId }))?.metadata).toEqual(
        {}
      );

      // 空补丁与非法 ID 均不写入
      await repo.updateMetadataById({ id: objectId, metadata: {} });
      await repo.updateMetadataById({
        id: 'invalid-id',
        metadata: { escaped: true }
      });
      expect((await repo.findById({ id: objectId, teamId, datasetId }))?.metadata).toEqual({
        keep: '原始-$1',
        nested: { a: 1 },
        added: 'raw-$literal',
        nullKey: null
      });

      // 事务内补丁可回滚
      await expect(
        runInTransaction(
          async (tx) => {
            await repo.updateMetadataById({
              id: objectId,
              metadata: { rolledBack: '1', keep: undefined },
              tx
            });
            throw new Error('rollback metadata patch');
          },
          { repos: [DatasetCollectionRepoToken] }
        )
      ).rejects.toThrow('rollback metadata patch');
      expect((await repo.findById({ id: objectId, teamId, datasetId }))?.metadata).toEqual({
        keep: '原始-$1',
        nested: { a: 1 },
        added: 'raw-$literal',
        nullKey: null
      });

      // 软删记录保持原 metadata 不被更新
      const [deleted] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'Deleted',
            nameSortKey: '0:d:1:deleted',
            metadata: { keep: 'soft' }
          }
        ]
      });
      await repo.markForDeletion({ teamId, datasetId, collectionIds: [deleted._id] });
      await repo.updateMetadataById({
        id: deleted._id,
        metadata: { keep: undefined, hacked: '1' }
      });
      const pending = await repo.listPendingDeletion({
        teamId,
        datasetId,
        excludedCollectionIds: []
      });
      const deletedRow = pending.find(
        (item): item is Extract<(typeof pending)[number], { metadata?: unknown }> =>
          '_id' in item && item._id === deleted._id
      );
      expect(deletedRow?.metadata).toEqual({ keep: 'soft' });
    }
  );

  it.runIf(backend.dialect === 'mongo')(
    'rejects non-JSON metadata writes and foreign-dialect transactions before writing',
    async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const [created] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc',
            nameSortKey: '0:d:1:doc',
            metadata: { keep: 'yes' }
          }
        ]
      });
      const updateRaw = (metadata: unknown, id = created._id) =>
        repo.updateMetadataById({
          id,
          metadata: metadata as DatasetCollectionMetadataPatch
        });
      const expectRejected = async ({
        metadata,
        expectedPath,
        messageIncludes
      }: {
        metadata: unknown;
        expectedPath: (string | number)[];
        messageIncludes?: string;
      }) => {
        let error: unknown;
        try {
          await updateRaw(metadata);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(ZodError);
        const issues = (error as ZodError).issues;
        expect(
          issues.some(
            (issue) =>
              expectedPath.every((segment, index) => issue.path[index] === segment) &&
              (messageIncludes === undefined || issue.message.includes(messageIncludes))
          )
        ).toBe(true);
      };

      await expectRejected({ metadata: { when: new Date() }, expectedPath: ['when'] });
      await expectRejected({ metadata: { nan: Number.NaN }, expectedPath: ['nan'] });
      await expectRejected({ metadata: { inf: Number.POSITIVE_INFINITY }, expectedPath: ['inf'] });
      await expectRejected({
        metadata: { nested: { bad: undefined } },
        expectedPath: ['nested']
      });
      await expectRejected({
        metadata: { buf: Buffer.from('x') },
        expectedPath: ['buf']
      });
      await expectRejected({ metadata: { fn: () => 1 }, expectedPath: ['fn'] });
      await expectRejected({ metadata: { big: 1n }, expectedPath: ['big'] });
      const protoPatch = JSON.parse('{"__proto__":"ref"}');
      expect(Object.hasOwn(protoPatch, '__proto__')).toBe(true);
      await expectRejected({
        metadata: protoPatch,
        expectedPath: [],
        messageIncludes: 'metadata 必须为仅含 JSON 值'
      });
      await expectRejected({
        metadata: { nested: JSON.parse('{"__proto__":"ref"}') },
        expectedPath: ['nested']
      });
      await expectRejected({
        metadata: { constructor: 'x' },
        expectedPath: [],
        messageIncludes: 'metadata 必须为仅含 JSON 值'
      });

      expect((await repo.findById({ id: created._id, teamId, datasetId }))?.metadata).toEqual({
        keep: 'yes'
      });

      const foreignSession = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      const invalidDateMetadata: unknown = { when: new Date() };
      try {
        await expect(
          repo.updateMetadataById({
            id: 'invalid-id',
            metadata: { escaped: true },
            tx: foreignSession.session
          })
        ).rejects.toThrow(DbConfigurationError);
        await expect(
          repo.updateMetadataById({
            id: created._id,
            metadata: invalidDateMetadata as DatasetCollectionMetadataPatch,
            tx: foreignSession.session
          })
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        await foreignSession.dispose('aborted');
      }
    }
  );

  it('supports training lifecycle state machine, runningItems Map normalization, pause/resume CAS, and archive cursor streaming', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const usageId = createEntityId();
    const folderId = createEntityId();
    const runId = 'run-1';
    const itemId = createEntityId();

    const [folder, doc] = await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Archive Folder',
          nameSortKey: '0:a:1:archive folder'
        },
        {
          teamId,
          tmbId,
          datasetId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Training Doc',
          nameSortKey: '0:t:1:training doc',
          fileId: 'dataset/file-1.pdf',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active' },
            runningItems: { [itemId]: TrainingModeEnum.index }
          }
        }
      ]
    });

    // createMany 返回的 runningItems 必须已从 Mongoose Map 归一为普通对象
    expect(doc.training?.runningItems).toEqual({ [itemId]: TrainingModeEnum.index });
    expect(folder._id).toBe(folderId);

    // 领取执行权会清空 runningItems 并递增 revision
    const claimed = await repo.claimTrainingRun({ collectionId: doc._id, runId });
    expect(claimed?.training?.runId).toBe(runId);
    expect(claimed?.training?.runningItems).toBeUndefined();
    expect(claimed?.training?.revision).toBe(2);

    expect(await repo.findActiveTrainingParseState({ collectionId: doc._id, runId })).toEqual({
      active: true
    });
    expect(
      await repo.findActiveTrainingParseState({ collectionId: doc._id, runId: 'wrong' })
    ).toBeNull();
    expect(
      await repo.markTrainingItemRunning({
        collectionId: doc._id,
        runId,
        itemId,
        stage: TrainingModeEnum.parse
      })
    ).toBe(true);
    expect(
      await repo.existsOwnedTrainingRun({
        collectionId: doc._id,
        runId,
        teamId,
        datasetId,
        usageId
      })
    ).toBe(true);

    const statusWithRunning = await repo.findTrainingStatusById({
      id: doc._id,
      teamId,
      datasetId,
      includeRunning: true
    });
    expect(statusWithRunning?.training?.runningItems).toEqual({ [itemId]: TrainingModeEnum.parse });

    // 暂停 -> 恢复 CAS（带精确 pausedAt 校验）
    const pausedAt = new Date('2026-12-01T12:00:00.000Z');
    expect(
      await repo.pauseOwnedTrainingRun({
        teamId,
        collectionId: doc._id,
        runId,
        status: 'paused_unpaid',
        pausedAt
      })
    ).toBe(true);

    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual(['paused_unpaid']);

    // 单复数作用域交集：命中返回结果，互斥或越界必须返回空
    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [doc._id, folder._id],
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual(['paused_unpaid']);
    expect(
      await repo.distinctPausedTrainingStatuses({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [folder._id],
        statuses: ['paused_unpaid', 'paused_capacity']
      })
    ).toEqual([]);

    const pausedItems: Array<{ _id: string; pausedAt?: Date }> = [];
    for await (const item of repo.iteratePausedTrainingForResume({
      teamId,
      datasetId,
      collectionId: doc._id,
      collectionIds: [doc._id, folder._id],
      statuses: ['paused_unpaid']
    })) {
      pausedItems.push({ _id: item._id, pausedAt: item.training?.pausedAt });
    }
    expect(pausedItems).toEqual([{ _id: doc._id, pausedAt }]);

    const disjointPausedItems: string[] = [];
    for await (const item of repo.iteratePausedTrainingForResume({
      teamId,
      datasetId,
      collectionId: doc._id,
      collectionIds: [folder._id],
      statuses: ['paused_unpaid']
    })) {
      disjointPausedItems.push(item._id);
    }
    expect(disjointPausedItems).toEqual([]);

    // 越界或交集为空的作用域必须拒绝恢复且不得修改目标文档状态
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: folder._id,
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionIds: [folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toBeNull();

    // 错误 pausedAt 的 CAS 必须拒绝
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: new Date('2026-12-01T12:05:00.000Z')
      })
    ).toBeNull();

    // 命中作用域交集且 pausedAt 匹配时必须成功恢复并返回 parseActive
    expect(
      await repo.resumePausedTrainingCas({
        teamId,
        datasetId,
        collectionId: doc._id,
        collectionIds: [doc._id, folder._id],
        id: doc._id,
        expectedStatus: 'paused_unpaid',
        expectedPausedAt: pausedAt
      })
    ).toEqual({ parseActive: true });

    // listPermissionSyncTargets 同时传 ids 与 parentIds 时必须同时生效（求交集）
    expect(
      (
        await repo.listPermissionSyncTargets({
          teamId,
          datasetId,
          ids: [doc._id, folder._id],
          parentIds: [folderId]
        })
      ).map((item) => item._id)
    ).toEqual([doc._id]);

    // listOwnedIdAndDatasetPage 基于 raw keyset 分页返回稳定 nextCursor
    const ownedPage1 = await repo.listOwnedIdAndDatasetPage({
      teamId,
      tmbId,
      limit: 1
    });
    expect(ownedPage1.items).toHaveLength(1);
    expect(ownedPage1.nextCursor).toBe(ownedPage1.items[0]._id);
    const ownedPage2 = await repo.listOwnedIdAndDatasetPage({
      teamId,
      tmbId,
      afterId: ownedPage1.nextCursor,
      limit: 1
    });
    expect(ownedPage2.items).toHaveLength(1);
    expect(ownedPage2.nextCursor).toBeUndefined();
    expect([...ownedPage1.items, ...ownedPage2.items].map((item) => item._id).sort()).toEqual(
      [doc._id, folder._id].sort()
    );

    // 归档流式游标读取
    const streamed: string[] = [];
    for await (const item of repo.iterateArchiveItemsByParentIds({
      teamId,
      datasetId,
      parentIds: [folderId],
      batchSize: 2
    })) {
      streamed.push(item._id);
    }
    expect(streamed).toEqual([doc._id]);
  });

  it('marks only active pages of one team and dataset, including legacy pages', async () => {
    const scope = { teamId: createEntityId(), datasetId: createEntityId() };
    const tmbId = createEntityId();
    const insertPage = async (fields: {
      deleteTime?: Date;
      teamId?: string;
      datasetId?: string;
    }) => {
      if (backend.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DatasetColCollectionName,
          row: {
            teamId: new Types.ObjectId(fields.teamId ?? scope.teamId),
            datasetId: new Types.ObjectId(fields.datasetId ?? scope.datasetId),
            ...(fields.deleteTime ? { deleteTime: fields.deleteTime } : {})
          }
        });
      } else {
        await ctx.insertRawRow({
          table: DatasetCollectionTableName,
          row: {
            _id: createEntityId(),
            team_id: fields.teamId ?? scope.teamId,
            tmb_id: tmbId,
            dataset_id: fields.datasetId ?? scope.datasetId,
            type: DatasetCollectionTypeEnum.link,
            name: 'page',
            delete_time: fields.deleteTime ?? null
          }
        });
      }
    };
    for (const fields of [
      {},
      { deleteTime: new Date() },
      { teamId: createEntityId() },
      { datasetId: createEntityId() }
    ]) {
      await insertPage(fields);
    }
    const expectedInvalidErrorName = backend.dialect === 'mongo' ? 'BSONError' : 'ZodError';
    await expect(
      repo.markForDeletion({ ...scope, datasetId: 'invalid', collectionIds: [] })
    ).rejects.toMatchObject({ name: expectedInvalidErrorName });
    await expect(
      repo.iterateActiveDeletionBatches({ ...scope, teamId: 'invalid' }).next()
    ).rejects.toMatchObject({ name: expectedInvalidErrorName });
    expect(await repo.markForDeletion({ ...scope, collectionIds: ['invalid'] })).toBe(0);
    const [pages] = await Array.fromAsync(repo.iterateActiveDeletionBatches(scope));
    expect(pages).toHaveLength(1);
    const collectionIds = pages.map((row) => row._id);
    expect(await repo.markForDeletion({ ...scope, collectionIds })).toBe(1);
    expect(await repo.markForDeletion({ ...scope, collectionIds })).toBe(0);
    expect(await Array.fromAsync(repo.iterateActiveDeletionBatches(scope))).toEqual([]);
    expect(await repo.listDeletingIds(scope)).toHaveLength(2);
  });

  it('handles chunked $in reads/deletes beyond MAX_MONGO_INSERT_CHUNK_SIZE and bulkUpdateParents partial failures', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const total = MAX_MONGO_INSERT_CHUNK_SIZE + 5;

    const items = Array.from({ length: total }, (_, idx) => ({
      teamId,
      tmbId: idx === total - 1 ? createEntityId() : tmbId,
      datasetId,
      type: DatasetCollectionTypeEnum.file,
      name: `Batch-${idx}`,
      nameSortKey: `0:b:1:batch-${idx}`
    }));

    const created = await repo.createMany({ items });
    expect(created).toHaveLength(total);

    const allIds = created.map((item) => item._id);
    const foundExisting = await repo.findExistingIds({ teamId, ids: allIds });
    expect(foundExisting).toHaveLength(total);

    const lookup = { teamId, collectionIds: [...allIds, 'invalid', allIds[0]] };
    const byId = (a: { _id: string }, b: { _id: string }) => a._id.localeCompare(b._id);
    const expected = [...created].sort(byId);
    const pairs = await repo.listIdAndDatasetByIds(lookup);
    expect(pairs.sort(byId)).toStrictEqual(
      expected.map(({ _id, datasetId }) => ({ _id, datasetId }))
    );
    if (backend.dialect === 'mongo') {
      const owners = await repo.listIdAndDatasetByIds({
        ...lookup,
        includeOwner: true,
        onRowError: 'strict'
      });
      expect(owners.sort(byId)).toStrictEqual(
        expected.map(({ _id, datasetId, tmbId }) => ({ _id, datasetId, tmbId }))
      );
    }

    // bulkUpdateParents 对非法 ID 单独标失败而不中断合法更新
    const folderId = createEntityId();
    const updateRes = await repo.bulkUpdateParents({
      teamId,
      updates: [
        { id: allIds[0], parentId: folderId, apiFileParentId: 'remote-parent-1' },
        { id: 'invalid-id', parentId: null, apiFileParentId: null },
        { id: allIds[1], parentId: null, apiFileParentId: null }
      ]
    });
    expect(updateRes.successIds).toEqual([allIds[0], allIds[1]]);
    expect(updateRes.failedIds).toEqual(['invalid-id']);
    expect(updateRes.matchedCount).toBe(2);

    const deletedCount = await repo.deleteByIds({ teamId, collectionIds: allIds });
    expect(deletedCount).toBe(total);
  });

  it.each(['future_unknown_mode', null])(
    'keeps pending retraining readable and cancellable with stored split mode %s',
    async (chunkSplitMode) => {
      const collectionId = createEntityId();
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const tmbId = createEntityId();
      const usageId = createEntityId();
      const retrainSettings = { chunkSplitMode, chunkSize: 500, autoIndexes: false };
      if (backend.dialect === 'mongo') {
        await ctx.insertRawRow({
          table: DatasetColCollectionName,
          row: {
            _id: new Types.ObjectId(collectionId),
            teamId: new Types.ObjectId(teamId),
            datasetId: new Types.ObjectId(datasetId),
            tmbId: new Types.ObjectId(tmbId),
            name: 'Pending retrain',
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'active',
              usageId: new Types.ObjectId(usageId),
              revision: 1,
              parse: { status: 'active', clearBeforePromote: true, retrainSettings }
            }
          }
        });
      } else {
        await ctx.insertRawRow({
          table: DatasetCollectionTableName,
          row: {
            _id: collectionId,
            team_id: teamId,
            dataset_id: datasetId,
            tmb_id: tmbId,
            name: 'Pending retrain',
            type: DatasetCollectionTypeEnum.file,
            training_status: 'active',
            training_usage_id: usageId,
            training_revision: 1,
            training_parse_status: 'active',
            training_parse_clear_before_promote: 1,
            training_json: JSON.stringify({
              status: 'active',
              usageId,
              revision: 1,
              parse: { status: 'active', clearBeforePromote: true, retrainSettings }
            })
          }
        });
      }

      const lookup = { teamId, datasetId, id: collectionId };
      const doc = await repo.findById(lookup);
      expect(doc?.training?.parse?.retrainSettings).toEqual(retrainSettings);
      expect(DatasetCollectionTrainingWriteSchema.safeParse(doc?.training).success).toBe(false);
      const admission = await repo.findTrainingAdmissionById(lookup);
      expect(admission?.training?.parse).toEqual({ status: 'active', clearBeforePromote: true });
      const run = await repo.claimTrainingRun({ collectionId, runId: 'retrain-run' });
      expect(run?.training).toMatchObject({ runId: 'retrain-run', parse: { retrainSettings } });
      expect(
        await repo.cancelTrainingTask({ teamId, datasetId, collectionId, cancelParse: true })
      ).toBe(true);
      expect((await repo.findById(lookup))?.training?.parse).toBeUndefined();
    }
  );

  it('enforces parse staging commit pointer (parseRunId) invariants across state transitions, cancel, and team quota pause', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const usageId = createEntityId();

    const retrainSettings = {
      trainingType: DatasetCollectionDataProcessModeEnum.chunk,
      autoIndexes: false,
      customPdfParse: false
    };
    const [promotingDoc, plainParseDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Promoting Doc',
          nameSortKey: '0:p:1:promoting doc',
          trainingType: DatasetCollectionDataProcessModeEnum.qa,
          qaPrompt: 'old QA prompt',
          customPdfParse: true,
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active', retrainSettings }
          }
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Plain Parse Doc',
          nameSortKey: '0:p:1:plain parse doc',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active' }
          }
        }
      ]
    });

    const runId = 'run-promote-1';
    const parseRunId = 'parse-run-1';
    expect(await repo.claimTrainingRun({ collectionId: promotingDoc._id, runId })).not.toBeNull();

    // 在途暂存阶段（尚未提交 parseRunId）：当前活跃 trainingRunId 必须受孤儿巡检保护，失权/错误 runId 不受保护
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: runId
      })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: 'stale-run-id'
      })
    ).toBe(false);

    expect(await repo.findById({ id: promotingDoc._id, teamId })).toMatchObject({
      trainingType: DatasetCollectionDataProcessModeEnum.qa,
      qaPrompt: 'old QA prompt',
      customPdfParse: true,
      training: { parse: { retrainSettings } }
    });
    // 提交暂存指针、预期总数并回写文档元信息；非法 stagedCount 或重复提交必须拒绝
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        stagedCount: 0
      })
    ).toBe(false);
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        stagedCount: 1200,
        retrainSettings,
        update: {
          name: 'Renamed After Parse',
          nameSortKey: '0:r:1:renamed after parse',
          rawTextLength: 1024,
          hashRawText: 'hash-1'
        }
      })
    ).toBe(true);
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: promotingDoc._id,
        runId,
        parseRunId: 'parse-run-2',
        stagedCount: 1200
      })
    ).toBe(false);
    expect(
      await repo.isTrainingParseRunProtected({ collectionId: promotingDoc._id, parseRunId })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId: 'parse-run-other'
      })
    ).toBe(false);

    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: true,
      parseRunId,
      stagedCount: 1200,
      nextPromoteSeq: 0,
      pendingHashRawText: 'hash-1'
    });
    // 提交暂存阶段不提前覆写顶层 hashRawText，仅寄存于 training.parse.pendingHashRawText
    const committedBeforePromote = await repo.findById({ id: promotingDoc._id, teamId });
    expect(committedBeforePromote).toMatchObject(retrainSettings);
    expect(committedBeforePromote?.qaPrompt).toBeUndefined();
    expect(committedBeforePromote?.training?.parse?.retrainSettings).toBeUndefined();
    expect(committedBeforePromote?.hashRawText).toBeUndefined();
    expect(committedBeforePromote?.training?.parse?.pendingHashRawText).toBe('hash-1');

    // 推进已转正连续序号：匹配 expectedNextSeq 成功，失配或倒退拒绝
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        expectedNextSeq: 500,
        nextSeq: 1000
      })
    ).toBe(false);
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: promotingDoc._id,
        runId,
        parseRunId,
        expectedNextSeq: 0,
        nextSeq: 500
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: true,
      parseRunId,
      stagedCount: 1200,
      nextPromoteSeq: 500,
      pendingHashRawText: 'hash-1'
    });

    const updatedDoc = await repo.findById({ id: promotingDoc._id, teamId });
    expect(updatedDoc).toMatchObject({
      name: 'Renamed After Parse',
      rawTextLength: 1024,
      parseIncomplete: true,
      training: {
        parse: {
          status: 'active',
          parseRunId,
          stagedCount: 1200,
          nextPromoteSeq: 500,
          pendingHashRawText: 'hash-1'
        }
      }
    });
    expect(updatedDoc?.hashRawText).toBeUndefined();

    // 已提交搬运转正的文档：禁止 failTrainingParse、禁止 cancelTrainingTask(cancelParse=true)、禁止团队配额暂停误停
    expect(
      await repo.failTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        errorMsg: 'should not overwrite'
      })
    ).toBe(false);
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: promotingDoc._id,
        cancelParse: true
      })
    ).toBe(false);

    const pausedAt = new Date('2026-12-16T00:00:00.000Z');
    expect(
      await repo.pauseTeamActiveParseTrainingRuns({
        teamId,
        status: 'paused_capacity',
        pausedAt
      })
    ).toBe(1);
    expect(
      await repo.listActiveTeamTrainingPage({
        teamId,
        limit: 10
      })
    ).toEqual({ items: [] });
    expect(
      await repo.pauseTeamTrainingCollections({
        teamId,
        collectionIds: [promotingDoc._id],
        status: 'paused_unpaid',
        pausedAt
      })
    ).toBe(0);

    // 未提交 parseRunId 的 plainParseDoc 已被暂停且可随时取消
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: plainParseDoc._id,
        cancelParse: true
      })
    ).toBe(true);

    // completeTrainingParse 校验 expectedParseRunId：不匹配拒绝，匹配则关闭 parse、发布 hashRawText 并清除 parseIncomplete
    expect(
      await repo.completeTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        expectedParseRunId: 'wrong-parse-run'
      })
    ).toBe(false);
    expect(
      await repo.completeTrainingParse({
        collectionId: promotingDoc._id,
        runId,
        expectedParseRunId: parseRunId,
        update: { hashRawText: 'hash-1' }
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: promotingDoc._id, runId })
    ).toEqual({
      active: false
    });
    const completedPromotingDoc = await repo.findById({ id: promotingDoc._id, teamId });
    expect(completedPromotingDoc?.hashRawText).toBe('hash-1');
    expect(completedPromotingDoc?.parseIncomplete).toBeUndefined();
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: promotingDoc._id,
        parseRunId,
        trainingRunId: runId
      })
    ).toBe(false);

    // 已提交批次的确定性完整性失败终态契约：
    // 仅显式传入匹配 expectedParseRunId 才允许落到 error 并保留 parseRunId；落错后不再受孤儿保护、禁止 retry 重解析、允许 cancel 与重新激活同步
    const [failedCommittedDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.link,
          name: 'Committed Integrity Failure Doc',
          nameSortKey: 'committed integrity failure doc',
          rawLink: 'https://example.com/corrupt',
          training: {
            status: 'active',
            usageId,
            revision: 1,
            parse: { status: 'active', clearBeforePromote: true }
          }
        }
      ]
    });
    const corruptRunId = 'run-corrupt-1';
    const corruptParseRunId = 'parse-run-corrupt-1';
    expect(
      await repo.claimTrainingRun({ collectionId: failedCommittedDoc._id, runId: corruptRunId })
    ).toBeTruthy();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        parseRunId: corruptParseRunId,
        stagedCount: 5
      })
    ).toBe(true);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        expectedParseRunId: 'wrong-parse-run',
        errorMsg: 'wrong run'
      })
    ).toBe(false);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId,
        expectedParseRunId: corruptParseRunId,
        errorMsg: 'Staged parse chunk sequence gap'
      })
    ).toBe(true);
    expect(
      await repo.isTrainingParseRunProtected({
        collectionId: failedCommittedDoc._id,
        parseRunId: corruptParseRunId,
        trainingRunId: corruptRunId
      })
    ).toBe(false);
    // retryTrainingParse 不得激活带 parseRunId 的失败态
    await repo.retryTrainingParse({ teamId, datasetId, collectionId: failedCommittedDoc._id });
    expect(
      (await repo.findById({ id: failedCommittedDoc._id, teamId }))?.training?.parse
    ).toMatchObject({
      status: 'error',
      parseRunId: corruptParseRunId,
      errorMsg: 'Staged parse chunk sequence gap'
    });
    // 允许 bumpOrInitializeTraining(activateParse=true) 覆盖失败态重新同步
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: failedCommittedDoc._id,
        mode: {
          kind: 'bump',
          resume: true,
          activateParse: true,
          parsePayload: { clearBeforePromote: true }
        }
      })
    ).toBe(true);
    // 再次模拟落错后，cancelTrainingTask(cancelParse=true) 允许清除失败态
    const corruptRunId2 = 'run-corrupt-2';
    expect(
      await repo.claimTrainingRun({ collectionId: failedCommittedDoc._id, runId: corruptRunId2 })
    ).toBeTruthy();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId2,
        parseRunId: 'parse-run-corrupt-2',
        stagedCount: 2
      })
    ).toBe(true);
    expect(
      await repo.failTrainingParse({
        collectionId: failedCommittedDoc._id,
        runId: corruptRunId2,
        expectedParseRunId: 'parse-run-corrupt-2',
        errorMsg: 'Committed staged parse chunks missing'
      })
    ).toBe(true);
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: failedCommittedDoc._id,
        cancelParse: true
      })
    ).toBe(true);
    expect(
      (await repo.findById({ id: failedCommittedDoc._id, teamId }))?.training?.parse
    ).toBeUndefined();

    // 普通无 training 集合与普通新建解析（无 clearBeforePromote）允许并发写分块
    const [syncDoc] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.link,
          name: 'In-Place Sync Page',
          nameSortKey: '0:i:1:in-place sync page'
        }
      ]
    });
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'initialize',
          usageId,
          activateParse: true,
          parsePayload: { rawTextS3Key: `dataset/${datasetId}/initial-raw.txt` }
        }
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);

    // bumpOrInitializeTraining 支持 parsePayload（rawTextS3Key / pendingName / clearBeforePromote），
    // 一旦设置 clearBeforePromote=true，整个待清空窗口（排队/暂存/失败待重试/清旧）都拒绝非解析写分块，直到取消或清旧完成
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);
    expect(await repo.listParseRawTextKeysByIds({ teamId, collectionIds: [syncDoc._id] })).toEqual([
      {
        _id: syncDoc._id,
        datasetId,
        training: {
          parse: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`
          }
        }
      }
    ]);
    // 排队/未提交 parseRunId 时已拦截普通追加与 lockForChunkWrite，但允许新同步覆盖未提交解析
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);

    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).not.toBeNull();
    expect(
      await repo.findActiveTrainingParseState({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).toEqual({
      active: true,
      rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
      pendingName: 'Renamed Sync Page',
      clearBeforePromote: true
    });

    // failTrainingParse 必须保留 rawTextS3Key / pendingName / clearBeforePromote 供重试与清理，且继续拦截并发写分块
    expect(
      await repo.failTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        errorMsg: 'temp quota error'
      })
    ).toBe(true);
    const failedSyncDoc = await repo.findById({ id: syncDoc._id, teamId });
    expect(failedSyncDoc?.training?.parse).toEqual({
      status: 'error',
      errorMsg: 'temp quota error',
      rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
      pendingName: 'Renamed Sync Page',
      clearBeforePromote: true
    });
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);

    // 取消未提交的待清空解析后立即解锁写入，随后再次挂载可进入正常重试与清旧
    expect(
      await repo.cancelTrainingTask({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        cancelParse: true
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: {
            rawTextS3Key: `dataset/${datasetId}/sync-raw.txt`,
            pendingName: 'Renamed Sync Page',
            clearBeforePromote: true
          }
        }
      })
    ).toBe(true);
    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).not.toBeNull();
    expect(
      await repo.failTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        errorMsg: 'temp quota error'
      })
    ).toBe(true);

    // 重试恢复并提交 parseRunId 进入 clearing：unset rawTextS3Key/pendingName，拦截并发追加与推进
    await repo.retryTrainingParse({ teamId, datasetId, collectionId: syncDoc._id });
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run',
        stagedCount: 5,
        update: {
          name: 'Renamed Sync Page',
          nameSortKey: '0:r:1:renamed sync page',
          hashRawText: 'hash-v2'
        }
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({ collectionId: syncDoc._id, runId: 'run-sync-1' })
    ).toEqual({
      active: true,
      parseRunId: 'sync-parse-run',
      stagedCount: 5,
      nextPromoteSeq: 0,
      pendingHashRawText: 'hash-v2',
      clearBeforePromote: true
    });
    // clearing 期间：bump(pushData)、bump(activateParse)、lockForChunkWrite、advancePromotion、completeParse 全部被原子拒绝
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(false);
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump', activateParse: true, parsePayload: { clearBeforePromote: true } }
      })
    ).toBe(false);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      false
    );
    expect(
      await repo.advanceTrainingParsePromotion({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run',
        expectedNextSeq: 0,
        nextSeq: 5
      })
    ).toBe(false);
    expect(
      await repo.completeTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        expectedParseRunId: 'sync-parse-run'
      })
    ).toBe(false);

    // 清旧完成后解锁转正与并发写分块
    expect(
      await repo.finishTrainingParseClearing({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        parseRunId: 'sync-parse-run'
      })
    ).toBe(true);
    expect(await repo.lockForChunkWrite({ teamId, datasetId, collectionId: syncDoc._id })).toBe(
      true
    );
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: { kind: 'bump' }
      })
    ).toBe(true);
    expect(
      await repo.completeTrainingParse({
        collectionId: syncDoc._id,
        runId: 'run-sync-1',
        expectedParseRunId: 'sync-parse-run'
      })
    ).toBe(true);

    // 空分块原地同步（stagedCount=0 + clearBeforePromote=true）由 finishTrainingParseClearing(completeParse=true) 直接收尾
    expect(
      await repo.bumpOrInitializeTraining({
        teamId,
        datasetId,
        collectionId: syncDoc._id,
        mode: {
          kind: 'bump',
          activateParse: true,
          parsePayload: { clearBeforePromote: true }
        }
      })
    ).toBe(true);
    expect(
      await repo.claimTrainingRun({ collectionId: syncDoc._id, runId: 'run-sync-empty' })
    ).not.toBeNull();
    expect(
      await repo.commitTrainingParseStaging({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty',
        parseRunId: 'sync-empty-run',
        stagedCount: 0
      })
    ).toBe(true);
    expect(
      await repo.finishTrainingParseClearing({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty',
        parseRunId: 'sync-empty-run',
        completeParse: true
      })
    ).toBe(true);
    expect(
      await repo.findActiveTrainingParseState({
        collectionId: syncDoc._id,
        runId: 'run-sync-empty'
      })
    ).toEqual({ active: false });
  }, 120_000);

  it('preserves exact space, backslash, and trailing-space semantics for tag_id across engines', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const spaceTag = ' ';
    const slashTag = 't\\g';
    const keyTag = 'k';
    const keySpaceTag = 'k ';

    const [colBoth, colOnlyK] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'TagBoth',
          nameSortKey: '0:tagboth',
          tags: [
            { tagId: spaceTag, value: 'sp' },
            { tagId: slashTag, value: 'bs' },
            { tagId: keyTag, value: 'vk' },
            { tagId: keySpaceTag, value: 'vksp' }
          ]
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'TagOnlyK',
          nameSortKey: '0:tagonlyk',
          tags: [{ tagId: keyTag, value: 'vk2' }]
        }
      ]
    });

    const aggBefore = await repo.aggregateUsedTagValues({ teamId, datasetId });
    const aggMapBefore = new Map(aggBefore.map((entry) => [entry.tagId, entry.values]));
    expect(aggMapBefore.get(spaceTag)).toEqual(['sp']);
    expect(aggMapBefore.get(slashTag)).toEqual(['bs']);
    expect(aggMapBefore.get(keyTag)?.slice().sort()).toEqual(['vk', 'vk2']);
    expect(aggMapBefore.get(keySpaceTag)).toEqual(['vksp']);

    expect(
      (
        await repo.listTagPrefilterCandidates({
          teamId,
          datasetId,
          requiredAllTagIds: [keySpaceTag]
        })
      ).map((r) => r._id)
    ).toEqual([colBoth._id]);
    expect(
      (
        await repo.listTagPrefilterCandidates({
          teamId,
          datasetId,
          requiredAllTagIds: [keyTag]
        })
      )
        .map((r) => r._id)
        .sort()
    ).toEqual([colBoth._id, colOnlyK._id].sort());
    expect(
      (
        await repo.listTagPrefilterCandidates({
          teamId,
          datasetId,
          requiredAllTagIds: [spaceTag, slashTag]
        })
      ).map((r) => r._id)
    ).toEqual([colBoth._id]);

    // 多分片 anyTagIds 预筛同样区分 'k ' 与 'k'。
    const multiChunkAnyTagIds = [
      keySpaceTag,
      ...Array.from({ length: 1600 }, (_, i) => `pad-tag-${i}`)
    ];
    expect(
      (
        await repo.listTagPrefilterCandidates({
          teamId,
          datasetId,
          anyTagIds: multiChunkAnyTagIds
        })
      ).map((r) => r._id)
    ).toEqual([colBoth._id]);

    expect(
      (
        await repo.listByTagOptionValues({
          teamId,
          datasetId,
          tagId: keySpaceTag,
          optionValues: ['vksp']
        })
      ).map((r) => r._id)
    ).toEqual([colBoth._id]);
    expect(
      await repo.listByTagOptionValues({
        teamId,
        datasetId,
        tagId: keySpaceTag,
        optionValues: ['vk']
      })
    ).toEqual([]);

    await repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [keyTag] });
    const reloadedBoth = await repo.findById({ id: colBoth._id, teamId });
    const reloadedOnlyK = await repo.findById({ id: colOnlyK._id, teamId });
    expect(reloadedBoth?.tags).toEqual([
      { tagId: spaceTag, value: 'sp' },
      { tagId: slashTag, value: 'bs' },
      { tagId: keySpaceTag, value: 'vksp' }
    ]);
    expect(reloadedOnlyK?.tags).toEqual([]);
    const aggAfter = await repo.aggregateUsedTagValues({ teamId, datasetId });
    const aggMapAfter = new Map(aggAfter.map((entry) => [entry.tagId, entry.values]));
    expect(aggMapAfter.has(keyTag)).toBe(false);
    expect(aggMapAfter.get(spaceTag)).toEqual(['sp']);
    expect(aggMapAfter.get(slashTag)).toEqual(['bs']);
    expect(aggMapAfter.get(keySpaceTag)).toEqual(['vksp']);
  });

  it('returns collection type in findRecallSourcesByIds for file, audio, video, and degrades unknown type to undefined (Mongo)', async () => {
    if (backend.dialect !== 'mongo') {
      return;
    }
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();

    const [fileCol, audioCol, videoCol] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'doc.pdf',
          nameSortKey: '0:d:1:doc.pdf'
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.audio,
          name: 'meeting.mp3',
          nameSortKey: '0:m:1:meeting.mp3',
          fileId: 'dataset/audio.mp3'
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.video,
          name: 'demo.mp4',
          nameSortKey: '0:d:1:demo.mp4',
          fileId: 'dataset/video.mp4'
        }
      ]
    });

    const unknownTypeId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(unknownTypeId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        type: 'future_collection_type',
        name: 'future-type.bin',
        nameSortKey: '0:f:1:future-type.bin',
        deleteTime: null
      }
    });

    const rows = await repo.findRecallSourcesByIds({
      ids: [fileCol._id, audioCol._id, videoCol._id, unknownTypeId],
      useReadReplica: false
    });
    expect(rows).toHaveLength(4);
    const byId = new Map(rows.map((row) => [row._id, row]));
    expect(byId.get(fileCol._id)).toMatchObject({
      name: 'doc.pdf',
      type: DatasetCollectionTypeEnum.file
    });
    expect(byId.get(audioCol._id)).toMatchObject({
      name: 'meeting.mp3',
      type: DatasetCollectionTypeEnum.audio,
      fileId: 'dataset/audio.mp3'
    });
    expect(byId.get(videoCol._id)).toMatchObject({
      name: 'demo.mp4',
      type: DatasetCollectionTypeEnum.video,
      fileId: 'dataset/video.mp4'
    });
    expect(byId.get(unknownTypeId)?.name).toBe('future-type.bin');
    expect(byId.get(unknownTypeId)?.type).toBeUndefined();
  });
});

describe('DatasetCollectionRepository Mongo-only legacy BSON, dirty records & index upgrade', () => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetCollectionRepository;
  const mongoBackend = createContractBackends({
    mongoCollections: [datasetCollectionMongoCollection]
  })[0]!;

  beforeAll(async () => {
    ctx = await mongoBackend.setup();
    repo = injectRepo(DatasetCollectionRepoToken);
  }, 60_000);

  afterAll(async () => {
    await mongoBackend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('probes active collections without parsing bad rows, but rejects corrupt handover pages', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const row = {
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(tmbId),
      type: DatasetCollectionTypeEnum.file,
      name: 'old'
    };
    const deletedId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: { ...row, _id: new Types.ObjectId(deletedId), deleteTime: new Date() }
    });
    expect(await repo.existsOwnedByMember?.({ teamId, tmbId })).toBe(false);
    const id = new Types.ObjectId();
    await ctx.insertRawRow({ table: DatasetColCollectionName, row: { ...row, _id: id } });
    expect(await repo.existsOwnedByMember?.({ teamId, tmbId })).toBe(true);
    const lookup = (collectionIds: string[]) =>
      repo.listIdAndDatasetByIds({
        teamId,
        collectionIds,
        includeOwner: true,
        onRowError: 'strict'
      });
    expect(await lookup([])).toEqual([]);
    expect(await lookup([deletedId, createEntityId()])).toEqual([]);
    const missingOwner = new Types.ObjectId();
    const datasetId = new Types.ObjectId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: { _id: missingOwner, teamId: row.teamId, datasetId }
    });
    const ids = [String(missingOwner)];
    expect(await repo.listIdAndDatasetByIds({ teamId, collectionIds: ids })).toStrictEqual([
      { _id: String(missingOwner), datasetId: String(datasetId) }
    ]);
    expect(
      await repo.listIdAndDatasetByIds({ teamId: createEntityId(), collectionIds: ids })
    ).toEqual([]);
    await expect(lookup(ids)).rejects.toMatchObject({
      recordId: String(missingOwner)
    });
    await expect(lookup([String(id)])).rejects.toMatchObject({ recordId: String(id) });
    const foreign = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: null
    });
    try {
      for (const collectionIds of [[], ['invalid'], [String(id)]]) {
        await expect(
          repo.listIdAndDatasetByIds({ teamId, collectionIds, tx: foreign.session })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      }
      for (const member of [tmbId, 'invalid']) {
        await expect(
          repo.existsOwnedByMember!({ teamId, tmbId: member, tx: foreign.session })
        ).rejects.toBeInstanceOf(DbConfigurationError);
      }
    } finally {
      await foreign.dispose('aborted');
    }
    const model = getDbRuntime('mongo').bindMongoModel<
      DatasetCollectionMongoDoc,
      Model<DatasetCollectionMongoDoc>
    >(datasetCollectionMongoCollection);
    const { explain } = await captureAndExplainMongoQuery({
      model,
      method: 'find',
      run: () => lookup([deletedId, createEntityId()])
    });
    expect(explain.hasCollscan).toBe(false);
    expect(explain.hasSort).toBe(false);
    expect(explain.usesIndex('_id_')).toBe(true);

    const plan = await captureAndExplainMongoQuery({
      model,
      method: 'findOne',
      run: () => repo.existsOwnedByMember!({ teamId, tmbId })
    });
    expect(plan.explain.hasCollscan).toBe(false);
    expect(plan.explain.hasSort).toBe(false);
    expect(plan.explain.usesIndex('fg_dataset_col_team_tmb_id')).toBe(true);

    expect(await repo.existsOwnedByMember?.({ teamId: 'invalid', tmbId })).toBe(false);
    expect(await repo.existsOwnedByMember?.({ teamId, tmbId: 'invalid' })).toBe(false);
    await expect(
      repo.listOwnedIdAndDatasetPage({ teamId, tmbId, limit: 10, onRowError: 'strict' })
    ).rejects.toMatchObject({ recordId: String(id) });
  });

  it('supports listPage nameSortKey indexed sort, tag prefilters, tag updates, and audit display fault tolerance', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const tagId = createEntityId();

    const [col1, col2, col3] = await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Beta',
          nameSortKey: '0:b:1:beta',
          tags: [{ tagId, value: ['v1', 'v2'] }, 'legacy-raw-tag']
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Alpha',
          nameSortKey: '0:a:1:alpha',
          tags: [{ tagId: tagId.toUpperCase(), value: ['v2'] }]
        },
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Folder Z',
          nameSortKey: '0:f:1:folder z'
        }
      ]
    });

    const baseFilter = {
      teamId,
      datasetId,
      parentScope: { kind: 'root' as const }
    };
    const ascPage = await repo.listPage({
      filter: baseFilter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    expect(ascPage.map((row) => row.name)).toEqual(['Alpha', 'Beta', 'Folder Z']);
    expect(ascPage.every((row) => !Object.prototype.hasOwnProperty.call(row, 'nameSortKey'))).toBe(
      true
    );

    // 统计非目录集合数量
    const countMap = await repo.countNonFolderByDatasetIds({
      teamId,
      datasetIds: [datasetId, 'invalid-id']
    });
    expect(countMap.get(datasetId)).toBe(2);
    expect(countMap.get('invalid-id')).toBe(0);

    // 标签预筛（$elemMatch arrayAll 与纯 tagId 前缀索引）与聚合去重
    const prefiltered = await repo.listTagPrefilterCandidates({
      teamId,
      datasetId,
      requiredAllTagIds: [tagId],
      andValueFilters: [{ kind: 'arrayAll', tagId, values: ['v1'] }]
    });
    expect(prefiltered.map((item) => item._id)).toEqual([col1._id]);

    const tagIdOnlyPrefiltered = await repo.listTagPrefilterCandidates({
      teamId,
      datasetId,
      requiredAllTagIds: [tagId]
    });
    expect(tagIdOnlyPrefiltered.map((item) => item._id)).toEqual([col1._id]);

    const usedTags = await repo.aggregateUsedTagValues({ teamId, datasetId });
    expect(usedTags).toHaveLength(2); // lower + upper tagId as stored

    // 大小写 tagId 选项查询与 $pull 删除（保留 legacy string 元素，不误删）
    const matchedByOption = await repo.listByTagOptionValues({
      teamId,
      datasetId,
      tagId,
      optionValues: ['v2']
    });
    expect(matchedByOption.map((item) => item._id).sort()).toEqual([col1._id, col2._id].sort());

    await repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [tagId] });
    const afterPull = await repo.listTagSnapshotsByIds({ teamId, ids: [col1._id, col2._id] });
    const col1Tags = afterPull.find((row) => row._id === col1._id)?.tags;
    const col2Tags = afterPull.find((row) => row._id === col2._id)?.tags;
    expect(col1Tags).toEqual(['legacy-raw-tag']);
    expect(col2Tags).toEqual([]);

    // 审计回表容错：插入包含脏展示字段（非字符串 name、未知 type、非法 datasetId）且无 nameSortKey 的历史文档
    const dirtyColId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(dirtyColId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        name: 12345,
        type: 'obsolete_legacy_type',
        tags: 'not-an-array-legacy'
      }
    });

    // pullTagsByTagIds 遇到非数组 tags 脏行绝不报错
    await expect(
      repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [createEntityId()] })
    ).resolves.toBeUndefined();

    // 审计展示必须保留存活记录（绝不因脏展示字段丢弃导致误标 deleted: true），但非法 teamId 必须抛错
    const auditRows = await repo.listAuditDisplaysByIds({
      teamId,
      ids: [col1._id, dirtyColId],
      useReadReplica: true
    });
    expect(auditRows).toEqual(
      expect.arrayContaining([
        { _id: col1._id, name: 'Beta', type: DatasetCollectionTypeEnum.file, datasetId },
        { _id: dirtyColId, name: undefined, type: undefined, datasetId }
      ])
    );
    await expect(
      repo.listAuditDisplaysByIds({ teamId: 'not-an-oid', ids: [col1._id] })
    ).rejects.toMatchObject({ name: 'ZodError' });

    // 插入中文已回填记录，验证 listPage 直接按 nameSortKey 索引排序（拼音分组 0 排在 ASCII 字母 1 之前）
    await repo.createMany({
      items: [
        {
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: '安全文档',
          nameSortKey: '0:a:0:an quan wen dang'
        }
      ]
    });
    const indexedSortPage = await repo.listPage({
      filter: baseFilter,
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    // 按 nameSortKey 升序排列；dirtyColId 缺 nameSortKey 且含非法字段，在读边界被安全跳过
    expect(indexedSortPage.map((row) => row.name)).toEqual([
      '安全文档',
      'Alpha',
      'Beta',
      'Folder Z'
    ]);
    expect(col3._id).toBeDefined();
  });

  it('reports skippedCount on listPermissionItems, preserves legacy nullable tags on list/detail, and isolates/fails-fast sync delete snapshots', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const tagId = createEntityId();
    const folderId = createEntityId();
    const childId = createEntityId();
    const badPermId = createEntityId();

    await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Parent Dir',
          nameSortKey: '0:p:1:parent dir',
          apiFileId: 'dir-1'
        }
      ]
    });

    // 1. 插入含历史空标签值 { tagId, value: null }、null 元素与损坏 training 字段的子节点
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(childId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Child With Legacy Tags',
        nameSortKey: '0:c:1:child with legacy tags',
        apiFileId: 'file-1',
        tags: [
          { tagId: new Types.ObjectId(tagId), value: 'valid-val' },
          { tagId, value: null },
          null,
          'legacy-string-tag'
        ],
        training: {
          status: 'corrupted_legacy_status',
          usageId: new Types.ObjectId(),
          revision: 1
        },
        createTime: new Date(),
        updateTime: new Date()
      }
    });

    // 列表、详情与 listByDataset 仅跳过损坏的标签元素，保留集合记录本身及同记录中的合法标签
    const listFilter = {
      teamId,
      datasetId,
      parentScope: { kind: 'parent' as const, parentId: folderId }
    };
    expect(await repo.countByListFilter({ filter: listFilter })).toBe(1);
    const listedPage = await repo.listPage({
      filter: listFilter,
      sortBy: 'updateTime',
      sortOrder: 'desc',
      offset: 0,
      limit: 10
    });
    expect(listedPage).toHaveLength(1);
    expect(listedPage[0]).toMatchObject({
      _id: childId,
      tags: [{ tagId, value: 'valid-val' }, 'legacy-string-tag']
    });

    const detailDoc = await repo.findById({ id: childId, excludeTraining: true });
    expect(detailDoc).toMatchObject({
      _id: childId,
      tags: [{ tagId, value: 'valid-val' }, 'legacy-string-tag']
    });

    // 移除损坏 training 字段后 listByDataset 亦能完整保留含历史空标签值的集合
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badPermId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        type: DatasetCollectionTypeEnum.file,
        name: 'Clean Training Legacy Tags',
        nameSortKey: '0:c:1:clean training legacy tags',
        tags: [{ tagId, value: null }, null, { tagId, value: 'kept' }],
        createTime: new Date(),
        updateTime: new Date()
      }
    });
    const byDataset = await repo.listByDataset({ teamId, datasetId });
    expect(byDataset.map((item) => item._id).sort()).toEqual([folderId, badPermId].sort());
    expect(byDataset.find((item) => item._id === badPermId)?.tags).toEqual([
      { tagId, value: 'kept' }
    ]);

    // 2. listSyncPlanSnapshotsByDataset 与 listSyncDeleteSnapshotsByDataset 隔离 tags/training 脏字段，保留父目录与子节点完整关系
    const planSnapshots = await repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId });
    expect(planSnapshots.map((item) => item._id).sort()).toEqual(
      [folderId, childId, badPermId].sort()
    );
    const syncSnapshots = await repo.listSyncDeleteSnapshotsByDataset({ teamId, datasetId });
    expect(syncSnapshots.map((item) => item._id).sort()).toEqual(
      [folderId, childId, badPermId].sort()
    );

    // 3. listPermissionItems 完整读出时 skippedCount === 0；写入无法解析行时准确上报 skippedCount > 0
    const cleanPermRes = await repo.listPermissionItems({
      teamId,
      datasetId,
      excludeFolder: true
    });
    expect(cleanPermRes.skippedCount).toBe(0);
    expect(cleanPermRes.items.map((item) => item._id).sort()).toEqual([childId, badPermId].sort());

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: 'corrupted-tmb-id',
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        type: 'corrupted_invalid_type',
        name: 'Corrupted Row'
      }
    });
    const partialPermRes = await repo.listPermissionItems({
      teamId,
      datasetId,
      excludeFolder: true
    });
    expect(partialPermRes.skippedCount).toBe(1);
    expect(partialPermRes.items.map((item) => item._id).sort()).toEqual(
      [childId, badPermId].sort()
    );

    // 4. listSyncPlanSnapshotsByDataset 与 listSyncDeleteSnapshotsByDataset 遇到核心规划/树/清理字段损坏时必须 Fail-Fast 抛 DbRecordCorruptedError
    await expect(repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId })).rejects.toThrow(
      DbRecordCorruptedError
    );
    await expect(repo.listSyncDeleteSnapshotsByDataset({ teamId, datasetId })).rejects.toThrow(
      DbRecordCorruptedError
    );
  });

  it('returns complete sync plan snapshots across dirty training fields and fails fast on corrupted planning fields', async () => {
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const folderId = createEntityId();
    const localChildId = createEntityId();
    const badStatusFileId = createEntityId();
    const badUsageFileId = createEntityId();

    await repo.createMany({
      items: [
        {
          _id: folderId,
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Plan Root',
          nameSortKey: '0:p:1:plan root',
          apiFileId: 'dir-plan',
          inheritPermission: true,
          syncChildren: false
        },
        {
          // 非 API 集合也必须被规划快照读出，供父级去环与旧树关系校验消费
          _id: localChildId,
          teamId,
          tmbId,
          datasetId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Manual Child',
          nameSortKey: '0:m:1:manual child'
        }
      ]
    });

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badStatusFileId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Dirty Status API File',
        nameSortKey: '0:d:1:dirty status api file',
        apiFileId: 'file-bad-status',
        apiFileParentId: 'dir-plan',
        training: {
          status: 'corrupted_legacy_status',
          usageId: new Types.ObjectId(),
          revision: 1
        },
        tags: [{ tagId: 'bad-tag', value: null }]
      }
    });

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(badUsageFileId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(folderId),
        type: DatasetCollectionTypeEnum.apiFile,
        name: 'Dirty Usage API File',
        nameSortKey: '0:d:1:dirty usage api file',
        apiFileId: 'file-bad-usage',
        apiFileParentId: 'dir-plan',
        inheritPermission: false,
        syncChildren: true,
        metadata: { apiFileSourceId: 'file-bad-usage' },
        training: {
          status: 'active',
          usageId: 'corrupted-usage-id',
          revision: 1
        }
      }
    });

    // listByDataset 会跳过含非法 training.status / training.usageId 的既有 apiFile 记录
    const fullList = await repo.listByDataset({ teamId, datasetId });
    expect(fullList.map((item) => item._id).sort()).toEqual([folderId, localChildId].sort());

    // listSyncPlanSnapshotsByDataset 隔离无关脏字段，完整保留既有 apiFile 与非 API 节点
    const snapshots = await repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId });
    expect(snapshots).toHaveLength(4);
    expect(snapshots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          _id: folderId,
          parentId: null,
          type: DatasetCollectionTypeEnum.folder,
          name: 'Plan Root',
          apiFileId: 'dir-plan',
          inheritPermission: true,
          syncChildren: false
        }),
        expect.objectContaining({
          _id: localChildId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Manual Child'
        }),
        expect.objectContaining({
          _id: badStatusFileId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.apiFile,
          name: 'Dirty Status API File',
          apiFileId: 'file-bad-status',
          apiFileParentId: 'dir-plan'
        }),
        expect.objectContaining({
          _id: badUsageFileId,
          parentId: folderId,
          type: DatasetCollectionTypeEnum.apiFile,
          name: 'Dirty Usage API File',
          apiFileId: 'file-bad-usage',
          apiFileParentId: 'dir-plan',
          inheritPermission: false,
          syncChildren: true,
          metadata: { apiFileSourceId: 'file-bad-usage' }
        })
      ])
    );

    // 规划所需字段（如 type 或 name）损坏时必须 Fail-Fast 抛 DbRecordCorruptedError 而非静默丢行
    const corruptedTypeDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(corruptedTypeDatasetId),
        parentId: null,
        type: 'corrupted_invalid_type',
        name: 'Bad Type'
      }
    });
    await expect(
      repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId: corruptedTypeDatasetId })
    ).rejects.toThrow(DbRecordCorruptedError);

    const corruptedNameDatasetId = createEntityId();
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(corruptedNameDatasetId),
        parentId: null,
        type: DatasetCollectionTypeEnum.apiFile,
        name: null,
        apiFileId: 'file-bad-name'
      }
    });
    await expect(
      repo.listSyncPlanSnapshotsByDataset({ teamId, datasetId: corruptedNameDatasetId })
    ).rejects.toThrow(DbRecordCorruptedError);
  });

  it('preserves recall sources in findRecallSourcesByIds when legacy Mongo collection type is missing or null', async () => {
    const teamOid = new Types.ObjectId();
    const tmbOid = new Types.ObjectId();
    const datasetOid = new Types.ObjectId();
    const missingTypeId = new Types.ObjectId();
    const nullTypeId = new Types.ObjectId();

    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: missingTypeId,
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        name: 'legacy-missing-type.txt',
        nameSortKey: '0:l:1:legacy-missing-type.txt',
        deleteTime: null
      }
    });
    await ctx.insertRawRow({
      table: DatasetColCollectionName,
      row: {
        _id: nullTypeId,
        teamId: teamOid,
        tmbId: tmbOid,
        datasetId: datasetOid,
        type: null,
        name: 'legacy-null-type.txt',
        nameSortKey: '0:l:1:legacy-null-type.txt',
        deleteTime: null
      }
    });

    const rows = await repo.findRecallSourcesByIds({
      ids: [missingTypeId.toHexString(), nullTypeId.toHexString()],
      useReadReplica: false
    });
    expect(rows).toHaveLength(2);
    const byId = new Map(rows.map((row) => [row._id, row]));
    expect(byId.get(missingTypeId.toHexString())?.name).toBe('legacy-missing-type.txt');
    expect(byId.get(missingTypeId.toHexString())?.type).toBeUndefined();
    expect(byId.get(nullTypeId.toHexString())?.name).toBe('legacy-null-type.txt');
    expect(byId.get(nullTypeId.toHexString())?.type).toBeUndefined();
  });

  it('uses the _id_ index for updateMetadataById with and without metadata patches', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetCollectionMongoCollection]
    });
    try {
      const repo = injectRepo(DatasetCollectionRepoToken);
      const model = harness.client.model(DatasetColCollectionName);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const [item] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Explain',
            nameSortKey: '0:e:1:explain',
            metadata: { keep: 'raw', drop: 'x' }
          }
        ]
      });

      const setPlan = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () => repo.updateMetadataById({ id: item._id, forbid: true })
      });
      expect(setPlan.filter).toMatchObject({ deleteTime: null });
      expect(setPlan.explain.hasCollscan).toBe(false);
      expect(setPlan.explain.usesIndex('_id_')).toBe(true);

      const patchPlan = await captureAndExplainMongoQuery({
        model,
        method: 'updateOne',
        run: () =>
          repo.updateMetadataById({
            id: item._id,
            metadata: { keep: undefined, added: 'raw' }
          })
      });
      expect(patchPlan.filter).toMatchObject({ deleteTime: null });
      expect(patchPlan.explain.hasCollscan).toBe(false);
      expect(patchPlan.explain.usesIndex('_id_')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('registers in coreMongoCollections, upgrades legacy indexes in place with zero drift, and hits IXSCAN on hot queries', async () => {
    expect(coreMongoCollections.some((item) => item.name === DatasetColCollectionName)).toBe(true);

    const harness = await createMongoTestHarness({
      collections: [datasetCollectionMongoCollection]
    });
    try {
      await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: datasetCollectionMongoCollection,
        legacyIndexes: [
          { key: { teamId: 1, fileId: 1 } },
          { key: { teamId: 1, datasetId: 1, parentId: 1, updateTime: -1 } },
          {
            key: { teamId: 1, datasetId: 1, parentId: 1, nameSortKey: 1, _id: 1 },
            options: { name: 'fg_dataset_col_parent_name_sort', background: true }
          },
          { key: { teamId: 1, datasetId: 1, type: 1, parentId: 1, inheritPermission: 1, _id: 1 } },
          { key: { teamId: 1, datasetId: 1, 'tags.tagId': 1, 'tags.value': 1 } },
          { key: { teamId: 1, datasetId: 1, 'tags.tagId': 1 } },
          { key: { teamId: 1, datasetId: 1, createTime: 1 } },
          {
            key: { datasetId: 1, externalFileId: 1 },
            options: {
              unique: true,
              partialFilterExpression: { externalFileId: { $exists: true } }
            }
          },
          {
            key: { teamId: 1, datasetId: 1, forbid: 1, _id: 1 },
            options: { partialFilterExpression: { forbid: true } }
          },
          {
            key: { 'training.status': 1, 'training.pausedAt': 1, _id: 1 },
            options: {
              name: 'fg_dataset_collection_training_pause',
              partialFilterExpression: { 'training.status': { $exists: true } }
            }
          }
        ]
      });

      const repo = injectRepo(DatasetCollectionRepoToken);
      const model = harness.client.model(DatasetColCollectionName);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const tagId = createEntityId();

      await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc 1',
            nameSortKey: '0:d:1:doc 1',
            forbid: true,
            tags: [{ tagId, value: 'alpha' }]
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Doc 2',
            nameSortKey: '0:d:1:doc 2',
            tags: [{ tagId, value: 'beta' }]
          }
        ]
      });

      const scope = { teamId, datasetId };
      const page = { ...scope, inclusive: false, limit: 1 };
      await expect(
        repo.listRebuildCollections({ ...page, collectionId: '' })
      ).rejects.toMatchObject({ name: 'BSONError' });
      const [first] = await repo.listRebuildCollections(page);
      const cursor = { ...page, collectionId: first._id };
      expect(await repo.listRebuildCollections({ ...cursor, inclusive: true })).toEqual([first]);
      const [second] = await repo.listRebuildCollections(cursor);
      expect(second._id).not.toBe(first._id);
      for (const params of [page, cursor]) {
        const { explain } = await captureAndExplainMongoQuery({
          model,
          method: 'find',
          run: () => repo.listRebuildCollections(params)
        });
        expect(explain.usesIndex('fg_dataset_col_rebuild_page')).toBe(true);
      }

      const training = {
        status: 'active' as const,
        revision: 1,
        usageId: createEntityId(),
        runId: 'before',
        runningItems: { [createEntityId()]: TrainingModeEnum.index }
      };
      const rebuildScope = { teamId, datasetId: createEntityId() };
      const [active, deleted, other] = await repo.createMany({
        items: ['active', 'deleted', 'other'].map((name) => ({
          ...rebuildScope,
          tmbId,
          name,
          nameSortKey: name,
          type: DatasetCollectionTypeEnum.file,
          imageIndex: true,
          training
        }))
      });
      expect(await repo.markForDeletion({ ...rebuildScope, collectionIds: [deleted._id] })).toBe(1);
      await repo.prepareRebuildCollections({
        ...rebuildScope,
        ids: [active._id, deleted._id],
        disableImageIndex: true
      });
      const prepared = await repo.findById({ id: active._id });
      expect(prepared?.training).toEqual({
        status: 'active',
        revision: 1,
        usageId: training.usageId
      });
      expect(prepared?.imageIndex).toBe(false);
      expect((await repo.findById({ id: other._id }))?.training).toMatchObject(training);
      // 软删本身会移除 training，保留下来的图片索引开关可验证重建跳过了该文档。
      const raw = await model.collection.findOne({ _id: new Types.ObjectId(deleted._id) });
      expect(raw?.imageIndex).toBe(true);

      // 1. 名称排序分页命中 fg_dataset_col_parent_name_sort，无 COLLSCAN
      const explainNameSort = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listPage({
            filter: { teamId, datasetId, parentScope: { kind: 'root' } },
            sortBy: 'name',
            sortOrder: 'asc',
            offset: 0,
            limit: 10
          })
      });
      expect(explainNameSort.explain.hasCollscan).toBe(false);
      expect(explainNameSort.explain.usesIndex('fg_dataset_col_parent_name_sort')).toBe(true);

      // 2. 禁用集合查询命中 forbid 部分索引，无 COLLSCAN
      const explainForbid = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listForbidIdsByDatasets({ teamId, datasetIds: [datasetId] })
      });
      expect(explainForbid.explain.hasCollscan).toBe(false);
      expect(explainForbid.explain.usesIndex('teamId_1_datasetId_1_forbid_1__id_1')).toBe(true);

      // 3. 移除已退役的 3 键旧索引后，纯 tagId 标签预筛无需 hint 仍前缀命中 4 键复合索引，无 COLLSCAN
      await model.collection.dropIndex('teamId_1_datasetId_1_tags.tagId_1');
      const explainTag = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listTagPrefilterCandidates({
            teamId,
            datasetId,
            requiredAllTagIds: [tagId]
          })
      });
      expect(explainTag.explain.hasCollscan).toBe(false);
      expect(explainTag.explain.usesIndex('teamId_1_datasetId_1_tags.tagId_1_tags.value_1')).toBe(
        true
      );

      // 4. 副本读必须显式透传 readPreference='secondaryPreferred' 与 readConcern={ level: 'local' }，
      //    审计展示默认主库读、仅在 useReadReplica=true 时切从库，
      //    活跃事务内不注入命令级 readConcern 且批量写强制 ordered: true
      const findSpy = vi.spyOn(model, 'find');
      const findOneSpy = vi.spyOn(model, 'findOne');
      const modelBulkWriteSpy = vi.spyOn(model, 'bulkWrite');
      const getCallOptions = (spy: { mock: { lastCall?: unknown[] } }) =>
        spy.mock.lastCall?.[2] as { readPreference?: unknown; readConcern?: unknown } | undefined;
      const getBulkWriteOptions = (spy: { mock: { lastCall?: unknown[] } }) =>
        spy.mock.lastCall?.[1] as { ordered?: unknown } | undefined;
      try {
        await repo.findRecallSourcesByIds({ ids: [createEntityId()], useReadReplica: true });
        expect(getCallOptions(findSpy)).toMatchObject({
          readPreference: 'secondaryPreferred',
          readConcern: { level: 'local' }
        });

        await repo.listAuditDisplaysByIds({ teamId, ids: [createEntityId()] });
        expect(getCallOptions(findSpy)?.readPreference).toBeUndefined();
        expect(getCallOptions(findSpy)?.readConcern).toBeUndefined();

        await repo.listAuditDisplaysByIds({
          teamId,
          ids: [createEntityId()],
          useReadReplica: true
        });
        expect(getCallOptions(findSpy)).toMatchObject({
          readPreference: 'secondaryPreferred',
          readConcern: { level: 'local' }
        });

        await runInTransaction(
          (tx) =>
            repo.findRecallSourcesByIds({ ids: [createEntityId()], useReadReplica: true, tx }),
          { repos: [DatasetCollectionRepoToken] }
        );
        expect(getCallOptions(findSpy)?.readConcern).toBeUndefined();
        expect(getCallOptions(findSpy)?.readPreference).toBeUndefined();

        await repo.findActiveTrainingForReconcile({ collectionId: createEntityId() });
        expect(getCallOptions(findOneSpy)).toMatchObject({
          readPreference: 'primary'
        });
        expect(getCallOptions(findOneSpy)?.readConcern).toBeUndefined();

        const updateTargetId = createEntityId();
        await repo.bulkUpdateParents({
          teamId,
          updates: [{ id: updateTargetId, parentId: null, apiFileParentId: null }]
        });
        expect(getBulkWriteOptions(modelBulkWriteSpy)?.ordered).toBe(false);

        await runInTransaction(
          (tx) =>
            repo.bulkUpdateParents({
              teamId,
              updates: [{ id: updateTargetId, parentId: null, apiFileParentId: null }],
              tx
            }),
          { repos: [DatasetCollectionRepoToken] }
        );
        expect(getBulkWriteOptions(modelBulkWriteSpy)?.ordered).toBe(true);
      } finally {
        findSpy.mockRestore();
        findOneSpy.mockRestore();
        modelBulkWriteSpy.mockRestore();
      }

      // 复用两条索引样本，跨过批次边界后回滚，所有页面都应继续可用。
      await repo.createMany({
        items: Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE - 1 }, (_, i) => ({
          teamId,
          tmbId,
          datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: String(i),
          nameSortKey: String(i)
        }))
      });
      const writes = vi.spyOn(model, 'updateMany');
      try {
        await expect(
          runInTransaction(
            async (tx) => {
              for await (const batch of repo.iterateActiveDeletionBatches({ ...scope, tx })) {
                const collectionIds = batch.map((row) => row._id);
                expect(await repo.markForDeletion({ ...scope, collectionIds, tx })).toBe(
                  batch.length
                );
              }
              expect(await repo.listRebuildCollections({ ...page, tx })).toEqual([]);
              throw new Error('rollback marks');
            },
            { repos: [DatasetCollectionRepoToken] }
          )
        ).rejects.toThrow('rollback marks');
        expect(writes).toHaveBeenCalledTimes(2);
        expect(writes.mock.calls[0][0]).toHaveProperty(
          '_id.$in.length',
          MAX_MONGO_INSERT_CHUNK_SIZE
        );
        expect(writes.mock.calls[1][0]).toHaveProperty('_id.$in.length', 1);
        expect(await repo.listDeletingIds(scope)).toEqual([]);
      } finally {
        writes.mockRestore();
      }
      const scan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateActiveDeletionBatches(scope))
      });
      expect(scan.explain.usesIndex('fg_dataset_col_parent_name_sort')).toBe(true);
      expect(scan.explain.hasSort).toBe(false);
    } finally {
      await harness.close();
    }
  }, 60_000);
});

describe.each(obBackends)(
  'DatasetCollectionRepository OceanBase SeekDB verification ($name)',
  (obBackend) => {
    let ctx!: ContractBackendContext;
    let repo!: DatasetCollectionRepository;

    beforeAll(async () => {
      ctx = await obBackend.setup();
      repo = injectRepo(DatasetCollectionRepoToken);
    }, 60_000);

    afterAll(async () => {
      await obBackend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('enforces externalFileId partial unique hash (NULLs coexist, trailing space distinct, conflict metadata, soft-delete release), tag child table semantics, NULL nameSortKey order, LIKE escape, MEDIUMTEXT, foreign-tx guard, and SeekDB EXPLAIN plans', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const tagA = createEntityId();
      const tagB = createEntityId();

      // 1. externalFileId 部分唯一索引：多 NULL 并存、尾随空格区分、重复冲突映射 DbUniqueConflictError、软删释放唯一性
      const [noExt1, noExt2, ext1, extTrail] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'NoExt1',
            nameSortKey: '0:n:1:noext1'
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'NoExt2',
            nameSortKey: '0:n:1:noext2'
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.externalFile,
            name: 'ExtExact',
            nameSortKey: '0:e:1:extexact',
            externalFileId: 'ext-key'
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.externalFile,
            name: 'ExtTrailingSpace',
            nameSortKey: '0:e:1:exttrailingspace',
            externalFileId: 'ext-key '
          }
        ]
      });
      expect(noExt1._id).not.toBe(noExt2._id);
      expect(ext1.externalFileId).toBe('ext-key');
      expect(extTrail.externalFileId).toBe('ext-key ');

      await expect(
        repo.createMany({
          items: [
            {
              teamId,
              tmbId,
              datasetId,
              type: DatasetCollectionTypeEnum.externalFile,
              name: 'ExtDup',
              nameSortKey: '0:e:1:extdup',
              externalFileId: 'ext-key'
            }
          ]
        })
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof DbUniqueConflictError &&
          err.table === DatasetCollectionTableName &&
          err.constraint === DATASET_COLLECTION_EXT_FILE_UNIQUE_KEY
      );

      // 软删释放 externalFileId 唯一约束，允许重建同 ID
      expect(await repo.markForDeletion({ teamId, datasetId, collectionIds: [ext1._id] })).toBe(1);
      const [extRecreated] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.externalFile,
            name: 'ExtRecreated',
            nameSortKey: '0:e:1:extrecreated',
            externalFileId: 'ext-key'
          }
        ]
      });
      expect(extRecreated.externalFileId).toBe('ext-key');

      // 2. 标签 ER 子表：arrayAll ($elemMatch)、尾空格区分、SELECT DISTINCT、遗留裸字符串保留、MEDIUMTEXT >64KB
      const longQaPrompt = '问'.repeat(25_000);
      const [tagged1, tagged2] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Tagged!_%\\One',
            nameSortKey: '0:t:1:tagged1',
            qaPrompt: longQaPrompt,
            tags: [
              { tagId: tagA, value: ['v1', 'v1 '] },
              { tagId: tagB, value: 'val' },
              'legacy-bare-tag'
            ]
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'Tagged Two',
            nameSortKey: '0:t:1:tagged2',
            tags: [
              { tagId: tagA, value: ['v1'] },
              { tagId: tagB, value: 'val ' }
            ]
          }
        ]
      });
      const nullSortDocId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: nullSortDocId,
          team_id: teamId,
          tmb_id: tmbId,
          dataset_id: datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'NullSortKeyDoc',
          name_sort_key: null,
          create_time: new Date(),
          update_time: new Date(),
          delete_time: null
        }
      });
      expect((await repo.findById({ id: tagged1._id, teamId }))?.qaPrompt).toBe(longQaPrompt);
      expect((await repo.findById({ id: tagged1._id, teamId }))?.tags).toEqual([
        { tagId: tagA, value: ['v1', 'v1 '] },
        { tagId: tagB, value: 'val' },
        'legacy-bare-tag'
      ]);

      const exactTagHits = await repo.listPage({
        filter: {
          teamId,
          datasetId,
          tagFilters: [{ tagId: tagB, values: ['val'] }]
        },
        sortBy: 'updateTime',
        sortOrder: 'desc',
        offset: 0,
        limit: 10
      });
      expect(exactTagHits.map((r) => r._id)).toEqual([tagged1._id]);

      // DISTINCT 必须区分仅相差尾空格的两个值。
      const allTagHits = await repo.listTagPrefilterCandidates({
        teamId,
        datasetId,
        andValueFilters: [{ kind: 'arrayAll', tagId: tagA, values: ['v1', 'v1 '] }]
      });
      expect(allTagHits.map((r) => r._id)).toEqual([tagged1._id]);

      const usedTags = await repo.aggregateUsedTagValues({ teamId, datasetId });
      expect(usedTags.find((entry) => entry.tagId === tagB)?.values.sort()).toEqual([
        'val',
        'val '
      ]);

      // 3. LIKE 非反斜杠 ESCAPE '!'（Case A1）
      const searchSpecial = await repo.listPage({
        filter: { teamId, datasetId, nameContains: 'Tagged!_%\\One' },
        sortBy: 'updateTime',
        sortOrder: 'desc',
        offset: 0,
        limit: 10
      });
      expect(searchSpecial.map((r) => r._id)).toEqual([tagged1._id]);

      // 4. name_sort_key NULL 值排序位置（ASC 时 NULL 排最前，DESC 时 NULL 排最后，与 Mongo 100% 一致）
      const ascPage = await repo.listPage({
        filter: { teamId, datasetId },
        sortBy: 'name',
        sortOrder: 'asc',
        offset: 0,
        limit: 20
      });
      expect(ascPage[0]?._id).toBe(nullSortDocId);

      const descPage = await repo.listPage({
        filter: { teamId, datasetId },
        sortBy: 'name',
        sortOrder: 'desc',
        offset: 0,
        limit: 20
      });
      expect(descPage[descPage.length - 1]?._id).toBe(nullSortDocId);

      // 5. pullTagsByTagIds 同步清理标签子表并保留遗留裸字符串
      await repo.pullTagsByTagIds({ teamId, datasetId, tagIds: [tagA] });
      expect((await repo.findById({ id: tagged1._id, teamId }))?.tags).toEqual([
        { tagId: tagB, value: 'val' },
        'legacy-bare-tag'
      ]);
      expect(
        await repo.listByTagOptionValues({ teamId, datasetId, tagId: tagA, optionValues: ['v1'] })
      ).toEqual([]);
      expect(
        (
          await repo.listByTagOptionValues({
            teamId,
            datasetId,
            tagId: tagB,
            optionValues: ['val']
          })
        ).map((r) => r._id)
      ).toEqual([tagged1._id]);
      expect(tagged2._id).toBeDefined();

      // 5b. 生成列 api_file_id_hash / api_file_source_id_hash 与 external_file_id_hash 精确匹配（含尾空格边界）
      const [apiExact, apiTrail, srcExact, srcTrail] = await repo.createMany({
        items: [
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'ApiExact',
            nameSortKey: '0:a:1:apiexact',
            apiFileId: 'api-key'
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'ApiTrail',
            nameSortKey: '0:a:1:apitrail',
            apiFileId: 'api-key '
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'SrcExact',
            nameSortKey: '0:s:1:srcexact',
            metadata: { apiFileSourceId: 'src-key' }
          },
          {
            teamId,
            tmbId,
            datasetId,
            type: DatasetCollectionTypeEnum.apiFile,
            name: 'SrcTrail',
            nameSortKey: '0:s:1:srctrail',
            metadata: { apiFileSourceId: 'src-key ' }
          }
        ]
      });
      expect(await repo.findIdByExternalFileId({ datasetId, externalFileId: 'ext-key' })).toBe(
        extRecreated._id
      );
      expect(await repo.findIdByExternalFileId({ datasetId, externalFileId: 'ext-key ' })).toBe(
        extTrail._id
      );
      expect(await repo.findIdByApiFileId({ teamId, datasetId, apiFileId: 'api-key' })).toBe(
        apiExact._id
      );
      expect(await repo.findIdByApiFileId({ teamId, datasetId, apiFileId: 'api-key ' })).toBe(
        apiTrail._id
      );
      expect(
        await repo.findExistingIdsByApiFileIds({
          teamId,
          datasetId,
          apiFileIds: ['api-key', 'missing-key']
        })
      ).toEqual([apiExact._id]);
      expect(
        (
          await repo.findIdAndParentByApiFileIdOrSource({
            teamId,
            datasetId,
            apiFileIds: ['api-key', 'src-key']
          })
        )
          .map((r) => r._id)
          .sort()
      ).toEqual([apiExact._id, srcExact._id].sort());
      expect(
        await repo.findIdAndParentByApiFileIdOrSource({
          teamId,
          datasetId,
          apiFileIds: ['src-key ']
        })
      ).toEqual([{ _id: srcTrail._id, parentId: null }]);

      // 5c. 软删待清理列表与暂停训练状态枚举
      const pendingItems = await repo.listPendingDeletion({
        teamId,
        datasetId,
        excludedCollectionIds: []
      });
      expect(pendingItems.some((item) => '_id' in item && item._id === ext1._id)).toBe(true);

      const pausedColId = createEntityId();
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: pausedColId,
          team_id: teamId,
          tmb_id: tmbId,
          dataset_id: datasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'PausedCol',
          name_sort_key: '0:p:1:pausedcol',
          training_status: 'paused_unpaid',
          training_paused_at: new Date('2026-01-01T00:00:00.000Z'),
          delete_time: null
        }
      });
      expect(
        await repo.distinctPausedTrainingStatuses({
          teamId,
          datasetId,
          statuses: ['paused_unpaid', 'paused_capacity']
        })
      ).toEqual(['paused_unpaid']);
      expect(
        await repo.distinctTeamIdsWithPausedTraining({
          statuses: ['paused_unpaid', 'paused_capacity']
        })
      ).toContain(teamId);

      // 5d. listTagPrefilterCandidates 参数预算分片（anyTagIds > 1,500 & arrayAll > 800 + orGroup 二次精筛）
      const tagChunkTeamId = createEntityId();
      const tagChunkDatasetId = createEntityId();
      const tagFirst = createEntityId();
      const tagSecond = createEntityId();
      const tagFallback = createEntityId();
      const bigValues = Array.from({ length: 900 }, (_, i) => `val-${i}`);
      const partialValues = bigValues.slice(0, 750);
      const [chunkDoc1, chunkDoc2, partialDoc, fallbackDoc] = await repo.createMany({
        items: [
          {
            teamId: tagChunkTeamId,
            tmbId,
            datasetId: tagChunkDatasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'BigTagAll',
            nameSortKey: '0:b:1:bigtagall',
            tags: [{ tagId: tagFirst, value: bigValues }]
          },
          {
            teamId: tagChunkTeamId,
            tmbId,
            datasetId: tagChunkDatasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'SecondChunkTag',
            nameSortKey: '0:s:1:secondchunktag',
            tags: [{ tagId: tagSecond, value: ['hit'] }]
          },
          {
            teamId: tagChunkTeamId,
            tmbId,
            datasetId: tagChunkDatasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'PartialTagAll',
            nameSortKey: '0:p:1:partialtagall',
            tags: [{ tagId: tagFirst, value: partialValues }]
          },
          {
            teamId: tagChunkTeamId,
            tmbId,
            datasetId: tagChunkDatasetId,
            type: DatasetCollectionTypeEnum.file,
            name: 'FallbackOrTag',
            nameSortKey: '0:f:1:fallbackortag',
            tags: [{ tagId: tagFallback, value: 'ok' }]
          }
        ]
      });
      const manyAnyTags = [
        tagFirst,
        ...Array.from({ length: 1550 }, () => createEntityId()),
        tagSecond
      ];
      const chunkedAnyHits = await repo.listTagPrefilterCandidates({
        teamId: tagChunkTeamId,
        datasetId: tagChunkDatasetId,
        anyTagIds: manyAnyTags
      });
      expect(chunkedAnyHits.map((r) => r._id).sort()).toEqual(
        [chunkDoc1._id, chunkDoc2._id, partialDoc._id].sort()
      );
      const bigArrayAllHits = await repo.listTagPrefilterCandidates({
        teamId: tagChunkTeamId,
        datasetId: tagChunkDatasetId,
        andValueFilters: [{ kind: 'arrayAll', tagId: tagFirst, values: bigValues }]
      });
      expect(bigArrayAllHits.map((r) => r._id)).toEqual([chunkDoc1._id]);
      const bigOrGroupHits = await repo.listTagPrefilterCandidates({
        teamId: tagChunkTeamId,
        datasetId: tagChunkDatasetId,
        andValueFilters: [
          {
            kind: 'orGroup',
            branches: [
              { kind: 'arrayAll', tagId: tagFirst, values: bigValues },
              { kind: 'hasTag', tagId: tagFallback }
            ]
          }
        ]
      });
      expect(bigOrGroupHits.map((r) => r._id).sort()).toEqual(
        [chunkDoc1._id, fallbackDoc._id].sort()
      );
      expect(partialDoc._id).toBeDefined();

      // 5e. listPage 超预算归并比较器：双 NULL 时间戳、1970 年前时间与 VARBINARY 精确字节序尾随空格 name_sort_key
      const mergeTeamId = createEntityId();
      const mergeDatasetId = createEntityId();
      const nullLowId = '000000000000000000000011';
      const nullHighId = '000000000000000000000012';
      const preEpochColId = '000000000000000000000013';
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: nullLowId,
          team_id: mergeTeamId,
          tmb_id: tmbId,
          dataset_id: mergeDatasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'NullLow',
          name_sort_key: '0:z:1:dup ',
          create_time: null,
          update_time: null,
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: nullHighId,
          team_id: mergeTeamId,
          tmb_id: tmbId,
          dataset_id: mergeDatasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'NullHigh',
          name_sort_key: '0:z:1:dup',
          create_time: null,
          update_time: null,
          delete_time: null
        }
      });
      await ctx.insertRawRow({
        table: DatasetCollectionTableName,
        row: {
          _id: preEpochColId,
          team_id: mergeTeamId,
          tmb_id: tmbId,
          dataset_id: mergeDatasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'PreEpochCol',
          name_sort_key: '0:a:1:first',
          create_time: new Date('1960-01-01T00:00:00.000Z'),
          update_time: new Date('1960-01-01T00:00:00.000Z'),
          delete_time: null
        }
      });
      const overBudgetAllowedIds = [
        nullLowId,
        nullHighId,
        preEpochColId,
        ...Array.from({ length: 2000 }, () => createEntityId())
      ];
      expect(
        (
          await repo.listPage({
            filter: {
              teamId: mergeTeamId,
              datasetId: mergeDatasetId,
              allowedCollectionIds: overBudgetAllowedIds
            },
            sortBy: 'updateTime',
            sortOrder: 'desc',
            offset: 0,
            limit: 10
          })
        ).map((r) => r._id)
      ).toEqual([preEpochColId, nullHighId, nullLowId]);
      expect(
        (
          await repo.listPage({
            filter: {
              teamId: mergeTeamId,
              datasetId: mergeDatasetId,
              allowedCollectionIds: overBudgetAllowedIds
            },
            sortBy: 'createTime',
            sortOrder: 'asc',
            offset: 0,
            limit: 10
          })
        ).map((r) => r._id)
      ).toEqual([nullLowId, nullHighId, preEpochColId]);
      expect(
        (
          await repo.listPage({
            filter: {
              teamId: mergeTeamId,
              datasetId: mergeDatasetId,
              allowedCollectionIds: overBudgetAllowedIds
            },
            sortBy: 'name',
            sortOrder: 'asc',
            offset: 0,
            limit: 10
          })
        ).map((r) => r._id)
      ).toEqual([preEpochColId, nullHighId, nullLowId]);
      expect(
        (
          await repo.listPage({
            filter: {
              teamId: mergeTeamId,
              datasetId: mergeDatasetId,
              allowedCollectionIds: overBudgetAllowedIds
            },
            sortBy: 'name',
            sortOrder: 'desc',
            offset: 0,
            limit: 10
          })
        ).map((r) => r._id)
      ).toEqual([nullLowId, nullHighId, preEpochColId]);

      // 6. 首行外方言事务拒绝（即使空数组或非法 ID）
      const fakeMongoTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      }).session;
      await expect(
        repo.listDatasetDeletionBatch({ teamId: 'invalid', datasetId, tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.listRebuildCollections({
          teamId: 'invalid',
          datasetId,
          inclusive: false,
          limit: 1,
          tx: fakeMongoTx
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.prepareRebuildCollections({
          teamId: 'invalid',
          datasetId,
          ids: [],
          disableImageIndex: true,
          tx: fakeMongoTx
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.resetInheritPermissionByDataset({
          teamId: 'invalid',
          datasetId,
          ids: [],
          tx: fakeMongoTx
        })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.markForDeletion({ teamId, datasetId, collectionIds: [], tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(
        repo.findById({ id: 'invalid', teamId: 'invalid', tx: fakeMongoTx })
      ).rejects.toThrow(DbConfigurationError);
      await expect(repo.deleteByIds({ collectionIds: [], tx: fakeMongoTx })).rejects.toThrow(
        DbConfigurationError
      );

      // 7. 灌入多租户噪声行 + ANALYZE TABLE + SeekDB EXPLAIN 索引命中验证
      const executor = getOceanBaseExecutor<DatasetCollectionDatabase>();
      const noiseCols = [];
      const noiseTags = [];
      for (let t = 0; t < 20; t += 1) {
        const noiseTeamId = createEntityId();
        const noiseDatasetId = createEntityId();
        const noiseTmbId = createEntityId();
        for (let i = 0; i < 40; i += 1) {
          const colId = createEntityId();
          noiseCols.push({
            _id: colId,
            parent_id: null,
            team_id: noiseTeamId,
            tmb_id: noiseTmbId,
            dataset_id: noiseDatasetId,
            type: DatasetCollectionTypeEnum.file,
            name: `Noise-${t}-${i}`,
            name_sort_key: Buffer.from(`0:n:1:noise-${t}-${i}`, 'utf8'),
            tags_json: null,
            create_time: new Date(),
            update_time: new Date(),
            delete_time: null
          });
          noiseTags.push({
            _id: createEntityId(),
            team_id: noiseTeamId,
            dataset_id: noiseDatasetId,
            collection_id: colId,
            entry_seq: 0,
            tag_id: Buffer.from(createEntityId(), 'utf8'),
            value_type: 'string',
            str_value: `nv-${i}`,
            num_value: null,
            raw_value_json: JSON.stringify(`nv-${i}`)
          });
        }
      }
      for (let i = 0; i < noiseCols.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetCollectionTableName)
          .values(noiseCols.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      for (let i = 0; i < noiseTags.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetCollectionTagValueTableName)
          .values(noiseTags.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTableName}\``).execute(executor);
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTagValueTableName}\``).execute(executor);

      // 构造 505 条活跃集合触发 iterateActiveDeletionBatches 第二页游标，以及软删行验证 listPendingDeletion。
      const batchTeamId = createEntityId();
      const batchDatasetId = createEntityId();
      const batchCols = Array.from({ length: 505 }, (_, i) => ({
        _id: createEntityId(),
        parent_id: null,
        team_id: batchTeamId,
        tmb_id: tmbId,
        dataset_id: batchDatasetId,
        type: DatasetCollectionTypeEnum.file,
        name: `Batch-${i}`,
        name_sort_key: Buffer.from(`0:b:${String(i).padStart(4, '0')}`, 'utf8'),
        tags_json: null,
        create_time: new Date(),
        update_time: new Date(),
        delete_time: null
      }));
      for (let i = 0; i < batchCols.length; i += DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE) {
        await executor
          .insertInto(DatasetCollectionTableName)
          .values(batchCols.slice(i, i + DEFAULT_OCEANBASE_INSERT_CHUNK_SIZE))
          .execute();
      }
      const forbidColId = createEntityId();
      await executor
        .insertInto(DatasetCollectionTableName)
        .values({
          _id: forbidColId,
          parent_id: null,
          team_id: batchTeamId,
          tmb_id: tmbId,
          dataset_id: batchDatasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Batch-Forbid',
          name_sort_key: Buffer.from('0:z:forbid', 'utf8'),
          tags_json: null,
          forbid: 1,
          create_time: new Date(),
          update_time: new Date(),
          delete_time: null
        })
        .execute();
      await executor
        .insertInto(DatasetCollectionTableName)
        .values({
          _id: createEntityId(),
          parent_id: null,
          team_id: batchTeamId,
          tmb_id: tmbId,
          dataset_id: batchDatasetId,
          type: DatasetCollectionTypeEnum.file,
          name: 'Batch-Deleted',
          name_sort_key: Buffer.from('0:z:del', 'utf8'),
          tags_json: null,
          create_time: new Date(),
          update_time: new Date(),
          delete_time: new Date()
        })
        .execute();
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTableName}\``).execute(executor);

      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetCollectionRepoToken
      });
      const hotQueries: Array<{
        name: string;
        minQueries?: number;
        expectedIndex: RegExp;
        run: () => Promise<void>;
      }> = [
        {
          name: 'listPage(parent+nameSortKey)',
          expectedIndex: /fg_dc_parent_name_sort/,
          run: async () => {
            const result = await repo.listPage({
              filter: { teamId, datasetId, parentScope: { kind: 'root' } },
              sortBy: 'name',
              sortOrder: 'asc',
              offset: 0,
              limit: 20
            });
            expect(result.length).toBeGreaterThan(0);
          }
        },
        {
          name: 'listForbidIdsByDatasets',
          expectedIndex: /fg_dc_forbid/,
          run: async () => {
            const result = await repo.listForbidIdsByDatasets({
              teamId: batchTeamId,
              datasetIds: [batchDatasetId]
            });
            expect(result).toEqual([forbidColId]);
          }
        },
        {
          name: 'listByTagOptionValues',
          expectedIndex: /fg_dctv_team_ds_tag_val|fg_dc_pending_delete/,
          run: async () => {
            const result = await repo.listByTagOptionValues({
              teamId,
              datasetId,
              tagId: tagB,
              optionValues: ['val']
            });
            expect(result.map((row) => row._id)).toContain(tagged1._id);
          }
        },
        {
          name: 'iterateActiveDeletionBatches(multi-page)',
          minQueries: 2,
          expectedIndex: /fg_dc_parent_name_sort/,
          run: async () => {
            const result = await Array.fromAsync(
              repo.iterateActiveDeletionBatches({
                teamId: batchTeamId,
                datasetId: batchDatasetId
              })
            );
            expect(result.length).toBeGreaterThanOrEqual(2);
          }
        },
        {
          name: 'listRebuildCollections(multi-page cursor)',
          minQueries: 3,
          expectedIndex: /fg_dc_pending_delete/,
          run: async () => {
            const page = await repo.listRebuildCollections({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              inclusive: false,
              limit: 1
            });
            expect(page).toHaveLength(1);
            const cursor = page[0]!._id;
            const nextPage = await repo.listRebuildCollections({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              collectionId: cursor,
              inclusive: false,
              limit: 1
            });
            expect(nextPage).toHaveLength(1);
            expect(nextPage[0]!._id > cursor).toBe(true);
            const inclusivePage = await repo.listRebuildCollections({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              collectionId: cursor,
              inclusive: true,
              limit: 1
            });
            expect(inclusivePage.map((row) => row._id)).toEqual([cursor]);
          }
        },
        {
          name: 'findIdByExternalFileId',
          expectedIndex: /fg_dc_ds_ext_file_hash/,
          run: async () => {
            const result = await repo.findIdByExternalFileId({
              datasetId,
              externalFileId: 'ext-key'
            });
            expect(result).toBe(extRecreated._id);
          }
        },
        {
          name: 'findIdByApiFileId',
          expectedIndex: /fg_dc_team_ds_api_hash/,
          run: async () => {
            const result = await repo.findIdByApiFileId({
              teamId,
              datasetId,
              apiFileId: 'api-key'
            });
            expect(result).toBe(apiExact._id);
          }
        },
        {
          name: 'findIdAndParentByApiFileIdOrSource',
          expectedIndex: /fg_dc_team_ds_api_hash|fg_dc_team_ds_src_hash|fg_dc_pending_delete/,
          run: async () => {
            const result = await repo.findIdAndParentByApiFileIdOrSource({
              teamId,
              datasetId,
              apiFileIds: ['api-key', 'src-key']
            });
            expect(result.map((row) => row._id).sort()).toEqual(
              [apiExact._id, srcExact._id].sort()
            );
          }
        },
        {
          name: 'findExistingIdsByApiFileIds',
          expectedIndex: /fg_dc_team_ds_api_hash/,
          run: async () => {
            const result = await repo.findExistingIdsByApiFileIds({
              teamId,
              datasetId,
              apiFileIds: ['api-key']
            });
            expect(result).toEqual([apiExact._id]);
          }
        },
        {
          name: 'listPendingDeletion',
          expectedIndex: /fg_dc_pending_delete|fg_dc_del_ds/,
          run: async () => {
            const result = await repo.listPendingDeletion({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              excludedCollectionIds: []
            });
            expect(result.length).toBeGreaterThanOrEqual(1);
          }
        },
        {
          name: 'listTagPrefilterCandidates',
          expectedIndex: /fg_dctv_team_ds_tag_val|fg_dc_pending_delete/,
          run: async () => {
            const result = await repo.listTagPrefilterCandidates({
              teamId,
              datasetId,
              andValueFilters: [{ kind: 'arrayAll', tagId: tagB, values: ['val'] }]
            });
            expect(result.map((row) => row._id)).toContain(tagged1._id);
          }
        },
        {
          name: 'aggregateUsedTagValues',
          expectedIndex: /fg_dctv_team_ds_tag_val|fg_dctv_team_ds_tag_num/,
          run: async () => {
            const result = await repo.aggregateUsedTagValues({ teamId, datasetId });
            expect(result.find((entry) => entry.tagId === tagB)?.values).toContain('val');
          }
        },
        {
          name: 'distinctPausedTrainingStatuses',
          expectedIndex: /fg_dc_team_ds_train|fg_dc_team_train_id|fg_dc_training_pause/,
          run: async () => {
            const result = await repo.distinctPausedTrainingStatuses({
              teamId,
              datasetId,
              statuses: ['paused_unpaid', 'paused_capacity']
            });
            expect(result).toEqual(['paused_unpaid']);
          }
        },
        {
          name: 'distinctTeamIdsWithPausedTraining',
          expectedIndex: /fg_dc_training_pause/,
          run: async () => {
            const result = await repo.distinctTeamIdsWithPausedTraining({
              statuses: ['paused_unpaid', 'paused_capacity']
            });
            expect(result).toContain(teamId);
          }
        }
      ];
      for (const target of hotQueries) {
        const captured = await captureNonTx(target.run);
        expect(captured.length, target.name).toBeGreaterThanOrEqual(target.minQueries ?? 1);
        const explains = await explainQueries(captured);
        for (const explain of explains) {
          expect(explain.plan, `${target.name}: ${explain.sql}`).not.toContain('TABLE FULL SCAN');
          expect(explain.plan, `${target.name}: ${explain.sql}`).toMatch(target.expectedIndex);
        }
      }

      // 真实训练条件更新、标签删除与物理删除 EXPLAIN（在回滚事务内捕获，零污染）。
      // 推进与清理状态互斥：expTrainDoc(clearBeforePromote=true) 专供清理，expPromoteDoc(clearBeforePromote=false) 专供推进。
      const [expTrainDoc, expPromoteDoc, expStageDoc, expDelDoc, expResetDoc] =
        await repo.createMany({
          items: [
            {
              teamId: batchTeamId,
              tmbId,
              datasetId: batchDatasetId,
              type: DatasetCollectionTypeEnum.file,
              name: 'ExplainTrain',
              nameSortKey: '0:explaintrain',
              training: {
                status: 'active',
                usageId: createEntityId(),
                revision: 1,
                runId: 'exp-run-1',
                parse: {
                  status: 'active',
                  parseRunId: 'exp-parse-1',
                  stagedCount: 1,
                  nextPromoteSeq: 0,
                  clearBeforePromote: true
                }
              }
            },
            {
              teamId: batchTeamId,
              tmbId,
              datasetId: batchDatasetId,
              type: DatasetCollectionTypeEnum.file,
              name: 'ExplainPromote',
              nameSortKey: '0:explainpromote',
              training: {
                status: 'active',
                usageId: createEntityId(),
                revision: 1,
                runId: 'exp-promote-run-1',
                parse: {
                  status: 'active',
                  parseRunId: 'exp-promote-parse-1',
                  stagedCount: 1,
                  nextPromoteSeq: 0,
                  clearBeforePromote: false
                }
              }
            },
            {
              teamId: batchTeamId,
              tmbId,
              datasetId: batchDatasetId,
              type: DatasetCollectionTypeEnum.file,
              name: 'ExplainStage',
              nameSortKey: '0:explainstage',
              training: {
                status: 'active',
                usageId: createEntityId(),
                revision: 1,
                runId: 'exp-run-2',
                parse: { status: 'active' }
              }
            },
            {
              teamId: batchTeamId,
              tmbId,
              datasetId: batchDatasetId,
              type: DatasetCollectionTypeEnum.file,
              name: 'ExplainDel',
              nameSortKey: '0:explaindel',
              tags: [{ tagId: 'exp-tag', value: 'v1' }]
            },
            {
              teamId: batchTeamId,
              tmbId,
              datasetId: batchDatasetId,
              type: DatasetCollectionTypeEnum.file,
              name: 'ExplainReset',
              nameSortKey: '0:explainreset',
              inheritPermission: false
            }
          ]
        });
      const dcPkPattern = /TABLE GET\s*\|\s*dataset_collections\s*\|/;
      const writeTargets: Array<{
        name: string;
        expectedIndex: RegExp;
        requiredSqlOps: RegExp[];
        run: (tx: Parameters<Parameters<typeof captureRolledBackTx>[0]>[0]) => Promise<unknown>;
        assertResult: (result: unknown) => void;
      }> = [
        {
          name: 'lockTrainingRun',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.lockTrainingRun({
              collectionId: expTrainDoc._id,
              runId: 'exp-run-1',
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'markTrainingParseFormalMutated',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.markTrainingParseFormalMutated({
              collectionId: expTrainDoc._id,
              runId: 'exp-run-1',
              parseRunId: 'exp-parse-1',
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'advanceTrainingParsePromotion',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.advanceTrainingParsePromotion({
              collectionId: expPromoteDoc._id,
              runId: 'exp-promote-run-1',
              parseRunId: 'exp-promote-parse-1',
              expectedNextSeq: 0,
              nextSeq: 1,
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'finishTrainingParseClearing',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.finishTrainingParseClearing({
              collectionId: expTrainDoc._id,
              runId: 'exp-run-1',
              parseRunId: 'exp-parse-1',
              completeParse: true,
              hashRawText: 'exp-hash',
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'commitTrainingParseStaging',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.commitTrainingParseStaging({
              collectionId: expStageDoc._id,
              runId: 'exp-run-2',
              parseRunId: 'exp-parse-2',
              stagedCount: 2,
              retrainSettings: { chunkSplitter: '\\n', qaPrompt: 'prompt' },
              tx
            }),
          assertResult: (result) => expect(result).toBe(true)
        },
        {
          name: 'pullTagsByTagIds',
          expectedIndex:
            /fg_dctv_team_ds_tag_val|fg_dctv_col_tag|TABLE GET\s*\|\s*dataset_collections\s*\|/,
          requiredSqlOps: [/^\s*delete\b/i, /^\s*update\b/i],
          run: (tx) =>
            repo.pullTagsByTagIds({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              tagIds: ['exp-tag'],
              tx
            }),
          assertResult: (result) => expect(result).toBeUndefined()
        },
        {
          name: 'deleteByIds',
          expectedIndex: /TABLE GET\s*\|\s*dataset_collections\s*\||fg_dctv_col_tag/,
          requiredSqlOps: [/^\s*delete\b/i],
          run: (tx) =>
            repo.deleteByIds({
              collectionIds: [expDelDoc._id],
              teamId: batchTeamId,
              tx
            }),
          assertResult: (result) => expect(result).toBe(1)
        },
        {
          name: 'resetInheritPermissionByDataset(targeted)',
          expectedIndex: /TABLE GET\s*\|\s*dataset_collections\s*\|/,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.resetInheritPermissionByDataset({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              ids: [expResetDoc._id],
              tx
            }),
          assertResult: (result) => expect(result).toBeUndefined()
        },
        {
          name: 'prepareRebuildCollections',
          expectedIndex: dcPkPattern,
          requiredSqlOps: [/^\s*update\b/i],
          run: (tx) =>
            repo.prepareRebuildCollections({
              teamId: batchTeamId,
              datasetId: batchDatasetId,
              ids: [expTrainDoc._id],
              disableImageIndex: true,
              tx
            }),
          assertResult: (result) => expect(result).toBeUndefined()
        }
      ];
      for (const target of writeTargets) {
        let lastResult: unknown;
        const captured = await captureRolledBackTx(async (tx) => {
          lastResult = await target.run(tx);
        });
        target.assertResult(lastResult);
        for (const opPattern of target.requiredSqlOps) {
          expect(
            captured.some((entry) => opPattern.test(entry.sql)),
            `${target.name}: expected SQL matching ${opPattern}, got ${captured.map((entry) => entry.sql).join(' | ')}`
          ).toBe(true);
        }
        expect(captured.length, target.name).toBeGreaterThanOrEqual(1);
        const explains = await explainQueries(captured);
        expect(explains.length, target.name).toBeGreaterThanOrEqual(1);
        for (const explain of explains) {
          expect(explain.plan, `${target.name}: ${explain.sql}`).not.toContain('TABLE FULL SCAN');
          expect(explain.plan, `${target.name}: ${explain.sql}`).toMatch(target.expectedIndex);
        }
      }
      const emptyResetCaptured = await captureRolledBackTx((tx) =>
        repo.resetInheritPermissionByDataset({
          teamId: batchTeamId,
          datasetId: batchDatasetId,
          ids: [],
          tx
        })
      );
      expect(emptyResetCaptured).toEqual([]);

      // 回归 Fix 2：700 requiredAllTagIds / 700 anyTagIds + 700 numeric OR 分支 / 单标签 700 OR 分支均不超过参数预算且结果精确。
      const budgetTeam = createEntityId();
      const budgetDs = createEntityId();
      const sharedNumTag = createEntityId();
      const [budgetHit] = await repo.createMany({
        items: [
          {
            teamId: budgetTeam,
            tmbId,
            datasetId: budgetDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'BudgetHit',
            nameSortKey: '0:budgethit',
            tags: [{ tagId: sharedNumTag, value: 500 }]
          },
          {
            teamId: budgetTeam,
            tmbId,
            datasetId: budgetDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'BudgetMiss',
            nameSortKey: '0:budgetmiss',
            tags: [{ tagId: sharedNumTag, value: -1 }]
          }
        ]
      });
      const reqTags = Array.from({ length: 700 }, (_, i) => `req-${i}`);
      const capturedReq = await captureNonTx(() =>
        repo.listTagPrefilterCandidates({
          teamId: budgetTeam,
          datasetId: budgetDs,
          requiredAllTagIds: reqTags
        })
      );
      expect(capturedReq.every((q) => q.parameters.length <= 2000)).toBe(true);
      expect(
        await repo.listTagPrefilterCandidates({
          teamId: budgetTeam,
          datasetId: budgetDs,
          requiredAllTagIds: reqTags
        })
      ).toEqual([]);

      const any700 = [sharedNumTag, ...Array.from({ length: 699 }, (_, i) => `any-${i}`)];
      const or700DifferentTags = any700.map((tagId, i) => ({
        kind: 'numericOrString' as const,
        tagId,
        op: 'eq' as const,
        value: i === 0 ? 500 : i
      }));
      const capturedAnyOr = await captureNonTx(() =>
        repo.listTagPrefilterCandidates({
          teamId: budgetTeam,
          datasetId: budgetDs,
          anyTagIds: any700,
          andValueFilters: [{ kind: 'orGroup', branches: or700DifferentTags }]
        })
      );
      expect(capturedAnyOr.every((q) => q.parameters.length <= 2000)).toBe(true);
      const anyOrRes = await repo.listTagPrefilterCandidates({
        teamId: budgetTeam,
        datasetId: budgetDs,
        anyTagIds: any700,
        andValueFilters: [{ kind: 'orGroup', branches: or700DifferentTags }]
      });
      expect(anyOrRes.map((r) => r._id)).toEqual([budgetHit._id]);

      const or700SameTag = Array.from({ length: 700 }, (_, i) => ({
        kind: 'numericOrString' as const,
        tagId: sharedNumTag,
        op: 'eq' as const,
        value: i
      }));
      const capturedSameOr = await captureNonTx(() =>
        repo.listTagPrefilterCandidates({
          teamId: budgetTeam,
          datasetId: budgetDs,
          andValueFilters: [{ kind: 'orGroup', branches: or700SameTag }]
        })
      );
      expect(capturedSameOr.every((q) => q.parameters.length <= 2000)).toBe(true);
      const sameOrRes = await repo.listTagPrefilterCandidates({
        teamId: budgetTeam,
        datasetId: budgetDs,
        andValueFilters: [{ kind: 'orGroup', branches: or700SameTag }]
      });
      expect(sameOrRes.map((r) => r._id)).toEqual([budgetHit._id]);

      // 回归 Fix 2（组合 AND）：700 个不同 requiredAllTagIds + 700 个 numericOrString eq AND
      // 不触发 SeekDB 11049，单条 SQL 参数 <= 2000 且 EXISTS <= 16，仅命中全部 700 个值均匹配的第 1 条集合。
      const comboTeam = createEntityId();
      const comboDs = createEntityId();
      const comboTagIds = Array.from({ length: 700 }, (_, i) => `combo-tag-${i}`);
      const [comboHit] = await repo.createMany({
        items: [
          {
            teamId: comboTeam,
            tmbId,
            datasetId: comboDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'ComboHit',
            nameSortKey: '0:combohit',
            tags: comboTagIds.map((tagId, i) => ({ tagId, value: i }))
          },
          {
            teamId: comboTeam,
            tmbId,
            datasetId: comboDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'ComboMiss700',
            nameSortKey: '0:combomiss700',
            tags: comboTagIds.map((tagId, i) => ({ tagId, value: i === 699 ? -1 : i }))
          }
        ]
      });
      const comboFilters = comboTagIds.map((tagId, i) => ({
        kind: 'numericOrString' as const,
        tagId,
        op: 'eq' as const,
        value: i
      }));
      const capturedCombo = await captureNonTx(() =>
        repo.listTagPrefilterCandidates({
          teamId: comboTeam,
          datasetId: comboDs,
          requiredAllTagIds: comboTagIds,
          andValueFilters: comboFilters
        })
      );
      expect(capturedCombo.length).toBeGreaterThanOrEqual(1);
      for (const q of capturedCombo) {
        expect(q.parameters.length).toBeLessThanOrEqual(2000);
        const existsCount = (q.sql.match(/\bexists\s*\(/gi) ?? []).length;
        expect(existsCount).toBeLessThanOrEqual(16);
      }
      const comboRes = await repo.listTagPrefilterCandidates({
        teamId: comboTeam,
        datasetId: comboDs,
        requiredAllTagIds: comboTagIds,
        andValueFilters: comboFilters
      });
      expect(comboRes.map((r) => r._id)).toEqual([comboHit._id]);

      // 回归 Fix 3：单父级 25+ 子集合 + 1,500 个 parentIds（无标签）：
      // countByListFilter 全走 COUNT(*) 且不含 tags_json/raw_link；
      // listPage({ offset: 0, limit: 5 }) 每条 SQL 带 LIMIT；
      // listPermissionCandidates 仅投影 6 权限窄列且带 LIMIT。
      const shardTeam = createEntityId();
      const shardDs = createEntityId();
      const hotParentId = createEntityId();
      const childItems = Array.from({ length: 26 }, (_, i) => ({
        teamId: shardTeam,
        tmbId,
        datasetId: shardDs,
        parentId: hotParentId,
        type: DatasetCollectionTypeEnum.file,
        name: `Child-${String(i).padStart(2, '0')}`,
        nameSortKey: `0:child-${String(i).padStart(2, '0')}`
      }));
      const createdChildren = await repo.createMany({ items: childItems });
      const bigParentIds = [hotParentId, ...Array.from({ length: 1499 }, () => createEntityId())];
      const shardFilter = {
        teamId: shardTeam,
        datasetId: shardDs,
        parentScope: { kind: 'parents' as const, parentIds: bigParentIds }
      };
      const countCaptured = await captureNonTx(() =>
        repo.countByListFilter({ filter: shardFilter })
      );
      expect(countCaptured.length).toBe(3);
      for (const q of countCaptured) {
        expect(q.sql).toMatch(/\bcount\s*\(\s*\*\s*\)/i);
        expect(q.sql).not.toContain('tags_json');
        expect(q.sql).not.toContain('raw_link');
      }
      expect(await repo.countByListFilter({ filter: shardFilter })).toBe(26);

      const pageCaptured = await captureNonTx(() =>
        repo.listPage({
          filter: shardFilter,
          sortBy: 'name',
          sortOrder: 'asc',
          offset: 0,
          limit: 5
        })
      );
      expect(pageCaptured.length).toBe(3);
      for (const q of pageCaptured) {
        expect(
          /\blimit\s+5\b/i.test(q.sql) ||
            (/\blimit\s+\?/i.test(q.sql) && q.parameters[q.parameters.length - 1] === 5)
        ).toBe(true);
      }
      const shardPage = await repo.listPage({
        filter: shardFilter,
        sortBy: 'name',
        sortOrder: 'asc',
        offset: 0,
        limit: 5
      });
      expect(shardPage.map((r) => r._id)).toEqual(createdChildren.slice(0, 5).map((r) => r._id));

      const permCaptured = await captureNonTx(() =>
        repo.listPermissionCandidates({ filter: shardFilter })
      );
      expect(permCaptured.length).toBe(3);
      for (const q of permCaptured) {
        const selectPart = q.sql.split(/\bfrom\b/i)[0] ?? '';
        expect(selectPart).toContain('_id');
        expect(selectPart).toContain('dataset_id');
        expect(selectPart).toContain('tmb_id');
        expect(selectPart).toContain('parent_id');
        expect(selectPart).toContain('inherit_permission');
        expect(selectPart).toContain('type');
        expect(selectPart).not.toContain('tags_json');
        expect(selectPart).not.toContain('raw_link');
        expect(selectPart).not.toContain('`name`');
        expect(/\blimit\s+(?:500|\?)/i.test(q.sql)).toBe(true);
      }
      const permRows = await repo.listPermissionCandidates({ filter: shardFilter });
      expect(permRows.map((r) => r._id).sort()).toEqual(createdChildren.map((r) => r._id).sort());

      // 回归 Fix 5a：VARBINARY name_sort_key 严格区分尾空格，直查 / 分片 / 删除游标顺序一致。
      const spaceTeam = createEntityId();
      const spaceDs = createEntityId();
      const shortKey = `0:${'a'.repeat(118)}`; // 120 字节无尾空格
      const spacedKey = `0:${'a'.repeat(118)} `; // 121 字节带尾空格
      const smallerId = '650000000000000000000001';
      const largerId = '650000000000000000000002';
      await repo.createMany({
        items: [
          {
            _id: smallerId,
            teamId: spaceTeam,
            tmbId,
            datasetId: spaceDs,
            type: DatasetCollectionTypeEnum.file,
            name: `${'a'.repeat(119)} b`,
            nameSortKey: spacedKey
          },
          {
            _id: largerId,
            teamId: spaceTeam,
            tmbId,
            datasetId: spaceDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'a'.repeat(119),
            nameSortKey: shortKey
          }
        ]
      });
      const directAsc = await repo.listPage({
        filter: { teamId: spaceTeam, datasetId: spaceDs },
        sortBy: 'name',
        sortOrder: 'asc',
        offset: 0,
        limit: 10
      });
      expect(directAsc.map((r) => r._id)).toEqual([largerId, smallerId]);
      const directDesc = await repo.listPage({
        filter: { teamId: spaceTeam, datasetId: spaceDs },
        sortBy: 'name',
        sortOrder: 'desc',
        offset: 0,
        limit: 10
      });
      expect(directDesc.map((r) => r._id)).toEqual([smallerId, largerId]);
      const paddedAllowedIds = [
        smallerId,
        largerId,
        ...Array.from({ length: 2000 }, () => createEntityId())
      ];
      const shardedAsc = await repo.listPage({
        filter: { teamId: spaceTeam, datasetId: spaceDs, allowedCollectionIds: paddedAllowedIds },
        sortBy: 'name',
        sortOrder: 'asc',
        offset: 0,
        limit: 10
      });
      expect(shardedAsc.map((r) => r._id)).toEqual([largerId, smallerId]);
      const delBatches = await Array.fromAsync(
        repo.iterateActiveDeletionBatches({ teamId: spaceTeam, datasetId: spaceDs })
      );
      expect(delBatches.flat().map((r) => r._id)).toEqual([largerId, smallerId]);

      // 回归 Fix 6a：revokeActiveTrainingByDatasets / pauseTeamActiveParseTrainingRuns 标量与 JSON 同步递增 revision。
      const trainTeam = createEntityId();
      const trainDs = createEntityId();
      const pausedAt = new Date('2026-12-01T12:00:00.500Z');
      const [activeTrain] = await repo.createMany({
        items: [
          {
            teamId: trainTeam,
            tmbId,
            datasetId: trainDs,
            type: DatasetCollectionTypeEnum.file,
            name: 'TrainActive',
            nameSortKey: '0:trainactive',
            training: {
              status: 'active',
              usageId: createEntityId(),
              revision: 3,
              runId: 'run-1',
              runningItems: { 'item-a': TrainingModeEnum.chunk },
              parse: { status: 'active' }
            }
          }
        ]
      });
      await repo.revokeActiveTrainingByDatasets({ teamId: trainTeam, datasetIds: [trainDs] });
      const afterRevoke = await repo.findById({ id: activeTrain._id, teamId: trainTeam });
      expect(afterRevoke?.training?.revision).toBe(4);
      expect(afterRevoke?.training?.runId).toBeUndefined();
      expect(afterRevoke?.training?.runningItems).toBeUndefined();
      expect(afterRevoke?.training?.parse?.status).toBe('active');
      const rawRevokeRow = await executor
        .selectFrom(DatasetCollectionTableName)
        .select(['training_revision', 'training_json'])
        .where('_id', '=', activeTrain._id)
        .executeTakeFirstOrThrow();
      expect(Number(rawRevokeRow.training_revision)).toBe(4);
      const parsedRevokeJson =
        typeof rawRevokeRow.training_json === 'string'
          ? JSON.parse(rawRevokeRow.training_json)
          : rawRevokeRow.training_json;
      expect(parsedRevokeJson.revision).toBe(4);
      expect(parsedRevokeJson.runId).toBeUndefined();

      const pausedCount = await repo.pauseTeamActiveParseTrainingRuns({
        teamId: trainTeam,
        status: 'paused_unpaid',
        pausedAt
      });
      expect(pausedCount).toBe(1);
      const afterPause = await repo.findById({ id: activeTrain._id, teamId: trainTeam });
      expect(afterPause?.training?.status).toBe('paused_unpaid');
      expect(afterPause?.training?.pausedAt?.getTime()).toBe(pausedAt.getTime());
      expect(afterPause?.training?.revision).toBe(5);
    }, 120_000);

    it('re-validates parent scope on deep-pagination final fetch and survives NO_BACKSLASH_ESCAPES writes', async () => {
      const executor = getOceanBaseExecutor();
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const datasetId = createEntityId();
      const parentId = createEntityId();
      const outsideParentId = createEntityId();
      const targetId = createEntityId();

      // 1. parents 分片深分页：501 行 + 1,500 个 parentIds；回表前将第 501 条移出子树并改名，不得返回。
      const rows = Array.from({ length: 500 }, (_, i) => ({
        _id: createEntityId(),
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        parent_id: parentId,
        type: DatasetCollectionTypeEnum.file,
        name: `p-${String(i).padStart(3, '0')}`,
        name_sort_key: Buffer.from(`0:p-${String(i).padStart(3, '0')}`, 'utf8'),
        delete_time: null
      }));
      rows.push({
        _id: targetId,
        team_id: teamId,
        tmb_id: tmbId,
        dataset_id: datasetId,
        parent_id: parentId,
        type: DatasetCollectionTypeEnum.file,
        name: 'p-999-target',
        name_sort_key: Buffer.from('0:p-999-target', 'utf8'),
        delete_time: null
      });
      await executor
        .insertInto(DatasetCollectionTableName)
        .values(rows as any)
        .execute();

      let mutated = false;
      const baseExecutor = executor.getExecutor();
      const origExecuteQuery = baseExecutor.executeQuery.bind(baseExecutor);
      const executeSpy = vi
        .spyOn(baseExecutor, 'executeQuery')
        .mockImplementation(async (compiledQuery, queryId) => {
          if (
            !mutated &&
            compiledQuery.sql.includes('`raw_link`') &&
            compiledQuery.sql.includes('`_id` in') &&
            compiledQuery.parameters.includes(targetId)
          ) {
            mutated = true;
            await executor
              .updateTable(DatasetCollectionTableName)
              .set({ parent_id: outsideParentId, name: 'moved' })
              .where('_id', '=', targetId)
              .execute();
          }
          return origExecuteQuery(compiledQuery, queryId);
        });
      const bigParentIds = [parentId, ...Array.from({ length: 1499 }, () => createEntityId())];
      let page;
      try {
        page = await repo.listPage({
          filter: {
            teamId,
            datasetId,
            parentScope: { kind: 'parents', parentIds: bigParentIds }
          },
          sortBy: 'name',
          sortOrder: 'asc',
          offset: 500,
          limit: 1
        });
      } finally {
        executeSpy.mockRestore();
      }
      expect(mutated).toBe(true);
      expect(page).toEqual([]);

      // 2. NO_BACKSLASH_ESCAPES 同会话写/读/标签哈希/训练 CAS 闭环（零 ERROR 3140 与零反斜杠翻倍）。
      const escTeamId = createEntityId();
      const escDatasetId = createEntityId();
      const escTagId = createEntityId();
      const escName = 'col\\a%b_c!d';
      const escExtId = 'ext\\dir\\file';
      const escApiId = 'api\\dir\\file';
      const escTagVal = 'tag\\val"q';
      const escRunId = 'run\\1';
      const escParseRunId = 'parse\\1';
      const escChunkSplitter = '\\n';
      const escQaPrompt = 'C:\\path\\to\\"file"\nline2';
      const escRawLink = 'https://example.com/a\\b\\c';
      const escApiParentId = 'dir\\sub\\1';
      const escFileId = 'file\\1';
      const escExternalUrl = 'https://ext.example.com/x\\y';
      const escHashRawText = 'hash\\1';
      const escRawTextS3Key = 's3\\raw\\text';
      const escNextApiParentId = 'new\\parent\\id';
      const escRetrainSplitter = '\\r\\n';
      const escRetrainQaPrompt = 'qa\\"path\\n';
      const escRetrainHash = 'hash\\2';
      await executor.connection().execute(async (conn) => {
        const [{ mode: originalMode }] = (
          await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn)
        ).rows;
        await sql
          .raw(`SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')`)
          .execute(conn);
        try {
          const singleRuntime = new DbRuntime({
            dialect: 'oceanbase',
            mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
            oceanBaseExecutorResolver: ({ nativeTx }) => nativeTx ?? conn,
            transactionRunner: async ({ execute }) => execute(conn)
          });
          const escRepo = new OceanBaseDatasetCollectionRepository(singleRuntime);
          const managedTx = createManagedDbSession({
            dialect: 'oceanbase',
            datasource: 'main',
            nativeTx: conn
          });
          try {
            const tx = managedTx.session;
            const [created, stageTarget, tagOnlyK] = await escRepo.createMany({
              items: [
                {
                  teamId: escTeamId,
                  tmbId,
                  datasetId: escDatasetId,
                  type: DatasetCollectionTypeEnum.file,
                  name: escName,
                  nameSortKey: '0:col',
                  fileId: escFileId,
                  rawLink: escRawLink,
                  externalFileId: escExtId,
                  externalFileUrl: escExternalUrl,
                  hashRawText: escHashRawText,
                  apiFileId: escApiId,
                  apiFileParentId: escApiParentId,
                  chunkSplitter: escChunkSplitter,
                  qaPrompt: escQaPrompt,
                  tags: [
                    { tagId: escTagId, value: escTagVal },
                    { tagId: ' ', value: 'sp' },
                    { tagId: 't\\g', value: 'bs' },
                    { tagId: 'k', value: 'vk' },
                    { tagId: 'k ', value: 'vksp' }
                  ],
                  metadata: { note: 'meta\\with"quotes', apiFileSourceId: 'src\\file' },
                  training: {
                    status: 'active',
                    usageId: createEntityId(),
                    revision: 1,
                    runId: escRunId,
                    parse: {
                      status: 'active',
                      parseRunId: escParseRunId,
                      rawTextS3Key: escRawTextS3Key
                    }
                  }
                },
                {
                  teamId: escTeamId,
                  tmbId,
                  datasetId: escDatasetId,
                  type: DatasetCollectionTypeEnum.file,
                  name: 'stage-target',
                  nameSortKey: '0:stage',
                  training: {
                    status: 'active',
                    usageId: createEntityId(),
                    revision: 1,
                    runId: 'stage\\run',
                    parse: { status: 'active' }
                  }
                },
                {
                  teamId: escTeamId,
                  tmbId,
                  datasetId: escDatasetId,
                  type: DatasetCollectionTypeEnum.file,
                  name: 'tag-only-k',
                  nameSortKey: '0:tagk',
                  tags: [{ tagId: 'k', value: 'vk2' }]
                }
              ],
              tx
            });
            expect(created.chunkSplitter).toBe(escChunkSplitter);
            expect(created.qaPrompt).toBe(escQaPrompt);
            expect(created.rawLink).toBe(escRawLink);
            expect(created.apiFileParentId).toBe(escApiParentId);
            const reloaded = await escRepo.findById({ id: created._id, teamId: escTeamId, tx });
            expect(reloaded?.name).toBe(escName);
            expect(reloaded?.fileId).toBe(escFileId);
            expect(reloaded?.rawLink).toBe(escRawLink);
            expect(reloaded?.externalFileId).toBe(escExtId);
            expect(reloaded?.externalFileUrl).toBe(escExternalUrl);
            expect(reloaded?.hashRawText).toBe(escHashRawText);
            expect(reloaded?.apiFileId).toBe(escApiId);
            expect(reloaded?.apiFileParentId).toBe(escApiParentId);
            expect(reloaded?.chunkSplitter).toBe(escChunkSplitter);
            expect(reloaded?.qaPrompt).toBe(escQaPrompt);
            expect(reloaded?.training?.parse?.rawTextS3Key).toBe(escRawTextS3Key);
            expect(reloaded?.tags).toEqual([
              { tagId: escTagId, value: escTagVal },
              { tagId: ' ', value: 'sp' },
              { tagId: 't\\g', value: 'bs' },
              { tagId: 'k', value: 'vk' },
              { tagId: 'k ', value: 'vksp' }
            ]);
            expect(reloaded?.metadata).toEqual({
              note: 'meta\\with"quotes',
              apiFileSourceId: 'src\\file'
            });
            const claimed = await escRepo.claimTrainingRun({
              collectionId: created._id,
              runId: escRunId,
              tx
            });
            expect(claimed?.training?.parse?.rawTextS3Key).toBe(escRawTextS3Key);
            expect(
              (
                await escRepo.bulkUpdateParents({
                  teamId: escTeamId,
                  updates: [
                    { id: created._id, parentId: null, apiFileParentId: escNextApiParentId }
                  ],
                  tx
                })
              ).matchedCount
            ).toBe(1);
            expect(
              (await escRepo.findById({ id: created._id, teamId: escTeamId, tx }))?.apiFileParentId
            ).toBe(escNextApiParentId);
            expect(
              await escRepo.commitTrainingParseStaging({
                collectionId: stageTarget._id,
                runId: 'stage\\run',
                parseRunId: 'stage\\parse',
                stagedCount: 1,
                retrainSettings: {
                  chunkSplitter: escRetrainSplitter,
                  qaPrompt: escRetrainQaPrompt
                },
                update: { hashRawText: escRetrainHash },
                tx
              })
            ).toBe(true);
            const reloadedStage = await escRepo.findById({
              id: stageTarget._id,
              teamId: escTeamId,
              tx
            });
            expect(reloadedStage?.chunkSplitter).toBe(escRetrainSplitter);
            expect(reloadedStage?.qaPrompt).toBe(escRetrainQaPrompt);
            expect(reloadedStage?.training?.parse?.pendingHashRawText).toBe(escRetrainHash);
            const escAgg = await escRepo.aggregateUsedTagValues({
              teamId: escTeamId,
              datasetId: escDatasetId,
              tx
            });
            const escAggMap = new Map(escAgg.map((e) => [e.tagId, e.values]));
            expect(escAggMap.get(' ')).toEqual(['sp']);
            expect(escAggMap.get('t\\g')).toEqual(['bs']);
            expect(escAggMap.get('k')?.slice().sort()).toEqual(['vk', 'vk2']);
            expect(escAggMap.get('k ')).toEqual(['vksp']);
            expect(
              (
                await escRepo.listTagPrefilterCandidates({
                  teamId: escTeamId,
                  datasetId: escDatasetId,
                  requiredAllTagIds: ['k '],
                  tx
                })
              ).map((r) => r._id)
            ).toEqual([created._id]);
            await escRepo.pullTagsByTagIds({
              teamId: escTeamId,
              datasetId: escDatasetId,
              tagIds: ['k'],
              tx
            });
            expect(
              (await escRepo.findById({ id: tagOnlyK._id, teamId: escTeamId, tx }))?.tags
            ).toEqual([]);
            const escAggAfter = await escRepo.aggregateUsedTagValues({
              teamId: escTeamId,
              datasetId: escDatasetId,
              tx
            });
            const escAggAfterMap = new Map(escAggAfter.map((e) => [e.tagId, e.values]));
            expect(escAggAfterMap.has('k')).toBe(false);
            expect(escAggAfterMap.get('k ')).toEqual(['vksp']);
            expect(escAggAfterMap.get('t\\g')).toEqual(['bs']);
            expect(escAggAfterMap.get(' ')).toEqual(['sp']);
            expect(
              await escRepo.findIdByExternalFileId({
                datasetId: escDatasetId,
                externalFileId: escExtId,
                tx
              })
            ).toBe(created._id);
            expect(
              await escRepo.findIdByApiFileId({
                teamId: escTeamId,
                datasetId: escDatasetId,
                apiFileId: escApiId,
                tx
              })
            ).toBe(created._id);
            const tagHits = await escRepo.listByTagOptionValues({
              teamId: escTeamId,
              datasetId: escDatasetId,
              tagId: escTagId,
              optionValues: [escTagVal],
              tx
            });
            expect(tagHits.map((r) => r._id)).toEqual([created._id]);
            const likeHits = await escRepo.listPage({
              filter: { teamId: escTeamId, datasetId: escDatasetId, nameContains: escName },
              sortBy: 'name',
              sortOrder: 'asc',
              offset: 0,
              limit: 10,
              tx
            });
            expect(likeHits.map((r) => r._id)).toEqual([created._id]);
            const recorded = await escRepo.markTrainingItemRunning({
              collectionId: created._id,
              runId: escRunId,
              itemId: 'item-1',
              stage: TrainingModeEnum.chunk,
              tx
            });
            expect(recorded).toBe(true);
            const failedParse = await escRepo.failTrainingParse({
              collectionId: created._id,
              runId: escRunId,
              expectedParseRunId: escParseRunId,
              errorMsg: 'err\\msg',
              tx
            });
            expect(failedParse).toBe(true);
          } finally {
            managedTx.dispose('committed');
          }
        } finally {
          await sql`SET SESSION sql_mode = ${originalMode}`.execute(conn);
        }
      });
    }, 120_000);

    it('preserves exact name_sort_key bytes across all five name write paths under NO_BACKSLASH_ESCAPES', async () => {
      const escTeamId = createEntityId();
      const escTmbId = createEntityId();
      const escDatasetId = createEntityId();
      const usageId = createEntityId();

      const keyCreate = '0:a:0:create\\dir\x1fraw ';
      const keyMetaPlain = '0:b:0:meta\\plain\x1fraw ';
      const keyMetaTags = '0:c:0:meta\\tags\x1fraw ';
      const keyBulk = '0:d:0:bulk\\rename\x1fraw ';
      const keyStage = '0:e:0:stage\\parse\x1fraw ';
      const keyComplete = '0:f:0:complete\\parse\x1fraw ';

      await runInTransaction(
        async (tx) =>
          withOceanBaseNoBackslashEscapesInTx({
            tx,
            run: async () => {
              const base = {
                teamId: escTeamId,
                tmbId: escTmbId,
                datasetId: escDatasetId,
                type: DatasetCollectionTypeEnum.file
              };
              const [created, parseDoc] = await repo.createMany({
                items: [
                  { ...base, name: 'init\\1', nameSortKey: keyCreate },
                  {
                    ...base,
                    name: 'parse\\init',
                    nameSortKey: keyCreate,
                    training: {
                      status: 'active',
                      usageId,
                      revision: 1,
                      runId: 'esc-run-1',
                      parse: { status: 'active' }
                    }
                  }
                ],
                tx
              });
              await assertOceanBaseNameSortKeyBytes({ id: created._id, expected: keyCreate }, tx);

              await repo.updateMetadataById({
                id: created._id,
                name: 'meta\\plain',
                nameSortKey: keyMetaPlain,
                tx
              });
              await assertOceanBaseNameSortKeyBytes(
                { id: created._id, expected: keyMetaPlain },
                tx
              );

              await repo.updateMetadataById({
                id: created._id,
                name: 'meta\\tags',
                nameSortKey: keyMetaTags,
                tags: ['tag\\esc'],
                tx
              });
              await assertOceanBaseNameSortKeyBytes({ id: created._id, expected: keyMetaTags }, tx);

              const renamed = await repo.bulkRename({
                teamId: escTeamId,
                datasetId: escDatasetId,
                items: [{ collectionId: created._id, name: 'bulk\\name', nameSortKey: keyBulk }],
                tx
              });
              expect(renamed.modifiedCount).toBe(1);
              await assertOceanBaseNameSortKeyBytes({ id: created._id, expected: keyBulk }, tx);

              expect(
                await repo.commitTrainingParseStaging({
                  collectionId: parseDoc._id,
                  runId: 'esc-run-1',
                  parseRunId: 'esc-parse-1',
                  stagedCount: 1,
                  update: { name: 'stage\\name', nameSortKey: keyStage },
                  tx
                })
              ).toBe(true);
              await assertOceanBaseNameSortKeyBytes({ id: parseDoc._id, expected: keyStage }, tx);

              expect(
                await repo.completeTrainingParse({
                  collectionId: parseDoc._id,
                  runId: 'esc-run-1',
                  expectedParseRunId: 'esc-parse-1',
                  update: { name: 'complete\\name', nameSortKey: keyComplete },
                  tx
                })
              ).toBe(true);
              await assertOceanBaseNameSortKeyBytes(
                { id: parseDoc._id, expected: keyComplete },
                tx
              );
            }
          }),
        { repos: [DatasetCollectionRepoToken] }
      );
    });
  }
);

describe('OceanBaseDatasetCollectionRepository unit regressions (replay safety, snapshot filter, narrow read)', () => {
  const createMockRuntime = (responder: Parameters<typeof createMockOceanBaseKysely>[0]) => {
    const mockOb = createMockOceanBaseKysely(responder);
    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mockOb.db,
      transactionRunner: async ({ execute }) => execute(mockOb.db)
    });
    return { mockOb, repo: new OceanBaseDatasetCollectionRepository(runtime) };
  };

  it('throws DbRecordCorruptedError (not ZodError) on corrupted narrow reads and returns null/undefined on miss', async () => {
    const { repo: missRepo } = createMockRuntime(() => ({ rows: [] }));
    expect(await missRepo.findNameById({ id: createEntityId() })).toBeNull();
    expect(
      await missRepo.findDatasetIdById({ teamId: createEntityId(), collectionId: createEntityId() })
    ).toBeUndefined();

    const { repo: badRepo } = createMockRuntime((q) => {
      if (q.sql.includes('`dataset_id`')) {
        return { rows: [{ dataset_id: 'not-a-valid-entity-id' }] };
      }
      return { rows: [{ name: 12345 }] };
    });
    await expect(
      badRepo.findDatasetIdById({ teamId: createEntityId(), collectionId: createEntityId() })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);
    await expect(badRepo.findNameById({ id: createEntityId() })).rejects.toBeInstanceOf(
      DbRecordCorruptedError
    );
  });

  it('does not leak rolled-back attempt results on 1213 deadlock retry', async () => {
    const teamId = createEntityId();
    const dsId = createEntityId();
    const idA = createEntityId();
    const idB = createEntityId();
    const parentId = createEntityId();

    let attempt = 0;
    let updateCalls = 0;
    const bulkMock = createMockOceanBaseKysely((q) => {
      if (q.sql.trimStart().toLowerCase().startsWith('update')) {
        updateCalls += 1;
        if (attempt === 1 && updateCalls === 2) {
          throw Object.assign(new Error('Deadlock found when trying to get lock'), {
            errno: 1213
          });
        }
        return { rows: [], numAffectedRows: 1n, numUpdatedRows: 1n };
      }
      return { rows: [] };
    });
    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_retry_test',
        oceanBaseExecutorResolver: () => bulkMock.db,
        transactionRunner: async ({ execute }) => {
          attempt += 1;
          return execute(bulkMock.db);
        }
      });
      const retryRepo = new OceanBaseDatasetCollectionRepository();
      const bulkRes = await retryRepo.bulkUpdateParents({
        teamId,
        updates: [
          { id: idA, parentId, apiFileParentId: null },
          { id: idB, parentId, apiFileParentId: null }
        ]
      });
      expect(attempt).toBe(2);
      expect(bulkRes).toEqual({
        successIds: [idA, idB],
        failedIds: [],
        matchedCount: 2
      });
    } finally {
      await closeDbRuntime();
    }

    let migAttempt = 0;
    let migUpdates = 0;
    const migMock = createMockOceanBaseKysely((q) => {
      const lower = q.sql.trimStart().toLowerCase();
      if (lower.startsWith('select')) {
        return { rows: [{ _id: idA, metadata_json: JSON.stringify({}) }] };
      }
      if (lower.startsWith('update')) {
        migUpdates += 1;
        if (migAttempt === 1 && migUpdates === 2) {
          throw Object.assign(new Error('Deadlock found when trying to get lock'), {
            errno: 1213
          });
        }
        return { rows: [], numAffectedRows: 1n, numUpdatedRows: 1n };
      }
      return { rows: [] };
    });
    try {
      await closeDbRuntime();
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_retry_test',
        oceanBaseExecutorResolver: () => migMock.db,
        transactionRunner: async ({ execute }) => {
          migAttempt += 1;
          return execute(migMock.db);
        }
      });
      const migRetryRepo = new OceanBaseDatasetCollectionRepository();
      const migRes = await migRetryRepo.applyLegacyApiFileFolderMigrations({
        teamId,
        datasetId: dsId,
        migrations: [
          { collectionId: idA, sourceId: 's1', directoryId: 'd1', oldParentId: null },
          { collectionId: idB, sourceId: 's2', directoryId: 'd2', oldParentId: null }
        ]
      });
      expect(migAttempt).toBe(2);
      expect(migRes).toEqual({ matchedCount: 2 });
    } finally {
      await closeDbRuntime();
    }
  });

  it('excludes mutated rows that no longer satisfy tagFilters on sharded listPage read', async () => {
    const teamId = createEntityId();
    const datasetId = createEntityId();
    const tagId = createEntityId();
    const mutatedId = createEntityId();
    const validId = createEntityId();
    const allowedIds = [mutatedId, validId];
    while (allowedIds.length < DEFAULT_OCEANBASE_MAX_BIND_PARAMS) {
      allowedIds.push(createEntityId());
    }
    const { repo: listRepo, mockOb } = createMockRuntime((q) => {
      const rows = [];
      if (q.parameters.includes(mutatedId)) {
        rows.push({
          _id: mutatedId,
          parent_id: null,
          tmb_id: createEntityId(),
          dataset_id: datasetId,
          name: 'v2-renamed',
          name_sort_key: Buffer.from('0:v2', 'utf8'),
          type: DatasetCollectionTypeEnum.file,
          forbid: 0,
          inherit_permission: 1,
          create_time: new Date(),
          update_time: new Date(),
          training_type: null,
          training_status: null,
          training_parse_status: null,
          file_id: null,
          raw_link: null,
          tags_json: JSON.stringify([{ tagId, value: 'B' }]),
          external_file_id: null,
          api_file_id: null,
          sync_children: null
        });
      }
      if (q.parameters.includes(validId)) {
        rows.push({
          _id: validId,
          parent_id: null,
          tmb_id: createEntityId(),
          dataset_id: datasetId,
          name: 'v1-match',
          name_sort_key: Buffer.from('0:v1', 'utf8'),
          type: DatasetCollectionTypeEnum.file,
          forbid: 0,
          inherit_permission: 1,
          create_time: new Date(),
          update_time: new Date(),
          training_type: null,
          training_status: null,
          training_parse_status: null,
          file_id: null,
          raw_link: null,
          tags_json: JSON.stringify([{ tagId, value: 'A' }]),
          external_file_id: null,
          api_file_id: null,
          sync_children: null
        });
      }
      return { rows };
    });
    const list = await listRepo.listPage({
      filter: {
        teamId,
        datasetId,
        allowedCollectionIds: allowedIds,
        tagFilters: [{ tagId, values: ['A'] }]
      },
      sortBy: 'name',
      sortOrder: 'asc',
      offset: 0,
      limit: 10
    });
    expect(list.map((r) => r._id)).toEqual([validId]);
    expect(
      mockOb.queries.every((q) => q.parameters.length <= DEFAULT_OCEANBASE_MAX_BIND_PARAMS)
    ).toBe(true);
  });
});

describe('dataset_training_pauses DDL & coreOceanBaseDdls parity', () => {
  it('registers byte-identical DDL in both coreOceanBaseDdls and coreOceanBaseDdlMigrations', () => {
    expect(coreOceanBaseDdls).toContain(DATASET_TRAINING_PAUSE_OCEANBASE_DDL);
    const migration = coreOceanBaseDdlMigrations.find(
      (item) => item.id === '20261222_0001_dataset_training_pause'
    );
    expect(migration).toBeDefined();
    expect(migration?.datasource).toBe('main');
    expect(migration?.up[0]).toBe(DATASET_TRAINING_PAUSE_OCEANBASE_DDL);
    expect(
      inspectOceanBaseDdlCompliance(
        DATASET_TRAINING_PAUSE_OCEANBASE_DDL,
        DatasetTrainingPauseTableName
      )
    ).toEqual([]);
  });
});

describe.each(backends)(
  'DatasetCollectionTrainingOrchestrationRepoToken container contract ($name)',
  (backend) => {
    beforeAll(async () => {
      await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    it('binds orchestration capability through container without extra WeakMap cache', () => {
      const orch = resolveRepoInstance(DatasetCollectionTrainingOrchestrationRepoToken);
      if (backend.dialect === 'mongo') {
        expect(orch.bounded).toBeUndefined();
      } else {
        expect(orch.bounded).toBe(resolveRepoInstance(DatasetCollectionRepoToken));
      }
    });
  }
);

const deadlockBackends = createContractBackends({
  mongoCollections: [],
  oceanBaseTables: [
    DatasetTableName,
    DatasetAncestorTableName,
    DatasetCollectionTableName,
    DatasetCollectionTagValueTableName,
    DatasetTrainingPauseTableName
  ],
  oceanBaseDdls: [
    DATASET_OCEANBASE_DDL,
    DATASET_ANCESTOR_OCEANBASE_DDL,
    DATASET_COLLECTION_OCEANBASE_DDL,
    DATASET_COLLECTION_TAG_VALUE_OCEANBASE_DDL,
    DATASET_TRAINING_PAUSE_OCEANBASE_DDL
  ]
}).filter((b) => b.dialect === 'oceanbase');

describe.each(deadlockBackends)(
  'Dataset/Collection/Pause lock ordering regression ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;

    beforeAll(async () => {
      ctx = await backend.setup();
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    it('completes concurrent append vs worker commit and pause vs resume with zero 1213 retries under dataset -> collection -> decision order', async () => {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const usageId = createEntityId();
      const runId = 'run-lock-order';
      const pausedAt = new Date('2026-12-22T06:00:00.123Z');
      const datasetRepo = injectRepo(DatasetRepoToken);
      const datasetCommitLock = injectRepo(DatasetTrainingCommitLockRepoToken).lock;
      const collectionRepo = injectRepo(DatasetCollectionRepoToken);
      const orch = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
      if (!orch || !datasetCommitLock) {
        throw new Error('Expected OceanBase bounded orchestration and commit lock');
      }

      const dataset = await datasetRepo.create({
        data: {
          teamId,
          tmbId,
          type: DatasetTypeEnum.dataset,
          avatar: '',
          name: 'lock-order-ds',
          intro: ''
        }
      });
      const [col] = await collectionRepo.createMany({
        items: [
          {
            teamId,
            datasetId: dataset._id,
            tmbId,
            name: 'lock-order-col',
            nameSortKey: 'lock-order-col',
            type: DatasetCollectionTypeEnum.file,
            training: {
              status: 'active',
              usageId,
              revision: 1,
              runId
            }
          }
        ]
      });

      const createBarrier = () => {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        return { promise, release };
      };
      const appendLockedDs = createBarrier();
      const workerEnteredTx = createBarrier();
      let appendAttempts = 0;
      let workerAttempts = 0;

      const appendTask = runInTransaction(
        async (tx) => {
          appendAttempts += 1;
          expect(
            await datasetRepo.lockForIndexWrite({
              teamId,
              datasetId: dataset._id,
              tx
            })
          ).toBe(true);
          appendLockedDs.release();
          // 等待 Worker 进入事务并留出窗口：正确锁序下 Worker 阻塞在 datasets；若回退为逆序，Worker 会先抢到 collection 并触发稳定 1213。
          await workerEnteredTx.promise;
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(
            await orch.bumpTrainingWithPauseGuard({
              teamId,
              datasetId: dataset._id,
              collectionId: col._id,
              resume: false,
              tx
            })
          ).toBe(true);
        },
        { repos: [DatasetRepoToken, DatasetCollectionRepoToken] }
      );

      const workerTask = (async () => {
        await appendLockedDs.promise;
        return runInTransaction(
          async (tx) => {
            workerAttempts += 1;
            workerEnteredTx.release();
            expect(
              await datasetCommitLock.lockForTrainingCommit({
                teamId,
                datasetId: dataset._id,
                tx
              })
            ).toBe(true);
            expect(
              await collectionRepo.lockTrainingRun({
                collectionId: col._id,
                runId,
                tx
              })
            ).toBe(true);
            expect(await orch.lockTrainingGate({ teamId, tx })).toBe(true);
          },
          { repos: [DatasetRepoToken, DatasetCollectionRepoToken] }
        );
      })();

      await Promise.all([appendTask, workerTask]);
      expect(appendAttempts).toBe(1);
      expect(workerAttempts).toBe(1);
      // lockTrainingRun（1->2）与 bumpTrainingWithPauseGuard（2->3）各执行一次，无 1213 重试。
      expect((await collectionRepo.findById({ id: col._id, teamId }))?.training?.revision).toBe(3);
      expect(await orch.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 0,
        gateVersion: 1
      });

      // 团队暂停门禁拒绝提交时业务回调 0 次执行（生产回滚由 dualDbOrchestration.parity 与 writeWhileOwned 直接回归）。
      const pauseState = await orch.setTeamTrainingPause({
        teamId,
        status: 'paused_unpaid',
        pausedAt
      });
      if (!pauseState) throw new Error('Expected pause decision');
      const businessWrite = vi.fn();
      const gatePassed = await runInTransaction(
        async (tx) => {
          if (
            !(await datasetCommitLock.lockForTrainingCommit({ teamId, datasetId: dataset._id, tx }))
          ) {
            return false;
          }
          if (!(await collectionRepo.lockTrainingRun({ collectionId: col._id, runId, tx }))) {
            return false;
          }
          if (!(await orch.lockTrainingGate({ teamId, tx }))) {
            return false;
          }
          businessWrite();
          return true;
        },
        { repos: [DatasetRepoToken, DatasetCollectionRepoToken] }
      );
      expect(gatePassed).toBe(false);
      expect(businessWrite).not.toHaveBeenCalled();

      let pauseBatchAttempts = 0;
      let resumeBatchAttempts = 0;
      await Promise.all([
        runInTransaction(
          async (tx) => {
            pauseBatchAttempts += 1;
            await orch.pauseTeamTrainingCollectionsForOrchestration({
              teamId,
              collectionIds: [col._id],
              status: 'paused_unpaid',
              pausedAt,
              tx
            });
            expect(
              await orch.touchTeamTrainingPause({
                teamId,
                status: pauseState.status,
                pausedAt: pauseState.pausedAt,
                version: pauseState.version,
                tx
              })
            ).toBe(true);
          },
          { repos: [DatasetCollectionRepoToken] }
        ),
        runInTransaction(
          async (tx) => {
            resumeBatchAttempts += 1;
            await collectionRepo.resumePausedTrainingCas({
              teamId,
              id: col._id,
              expectedStatus: 'paused_unpaid',
              expectedPausedAt: pausedAt,
              tx
            });
            expect(
              await orch.touchTeamTrainingPauseVersion({
                teamId,
                version: pauseState.version,
                tx
              })
            ).toBe(true);
          },
          { repos: [DatasetCollectionRepoToken] }
        )
      ]);
      expect(pauseBatchAttempts).toBe(1);
      expect(resumeBatchAttempts).toBe(1);
    });
  }
);

describe.each(obBackends)(
  'DatasetCollectionTrainingOrchestrationOperations contract ($name)',
  (backend) => {
    let ctx!: ContractBackendContext;
    let collectionRepo!: DatasetCollectionRepository;
    let orch!: DatasetCollectionTrainingOrchestrationOperations;

    beforeAll(async () => {
      ctx = await backend.setup();
      collectionRepo = injectRepo(DatasetCollectionRepoToken);
      const ops = injectRepo(DatasetCollectionTrainingOrchestrationRepoToken).bounded;
      if (!ops) throw new Error('Expected OceanBase collection training orchestration ops');
      orch = ops;
    }, 60_000);

    afterAll(async () => {
      await backend.teardown();
    });

    beforeEach(async () => {
      await ctx.clearAll();
    });

    const insertRawPauseRow = async ({
      teamId,
      status,
      pausedAt,
      version,
      gateVersion
    }: {
      teamId: string;
      status: 'paused_unpaid' | 'paused_capacity' | null;
      pausedAt: Date | null;
      version: number;
      gateVersion: number;
    }) => {
      const executor = getOceanBaseExecutor<DatasetCollectionDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const rowId = isValidEntityId(teamId) ? teamId.toLowerCase() : createEntityId();
      await executor
        .insertInto(DatasetTrainingPauseTableName)
        .values({
          _id: rowId,
          team_id: teamId,
          status,
          paused_at: pausedAt,
          version,
          gate_version: gateVersion
        })
        .execute();
    };

    const seedTrainingCollection = async ({
      teamId,
      datasetId,
      tmbId,
      name,
      training
    }: {
      teamId: string;
      datasetId: string;
      tmbId: string;
      name: string;
      training: Record<string, unknown>;
    }) => {
      const [created] = await collectionRepo.createMany({
        items: [
          {
            teamId,
            datasetId,
            tmbId,
            name,
            nameSortKey: name,
            type: DatasetCollectionTypeEnum.file
          }
        ]
      });
      const executor = getOceanBaseExecutor<DatasetCollectionDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const parse =
        typeof training.parse === 'object' && training.parse !== null
          ? (training.parse as Record<string, unknown>)
          : undefined;
      await executor
        .updateTable(DatasetCollectionTableName)
        .set({
          training_status: typeof training.status === 'string' ? training.status : null,
          training_paused_at: training.pausedAt instanceof Date ? training.pausedAt : null,
          training_revision: typeof training.revision === 'number' ? training.revision : 1,
          training_run_id: typeof training.runId === 'string' ? training.runId : null,
          training_usage_id: typeof training.usageId === 'string' ? training.usageId : null,
          training_parse_status: typeof parse?.status === 'string' ? parse.status : null,
          training_parse_run_id: typeof parse?.parseRunId === 'string' ? parse.parseRunId : null,
          training_json: JSON.stringify(training)
        })
        .where('_id', '=', created._id)
        .execute();
      return created._id;
    };

    it('implements bounded revoke, pauseOwnedWithDatasetId, listPage, pauseCollections, and resumeFrom guard', async () => {
      const teamId = createEntityId();
      const datasetId = createEntityId();
      const otherDatasetId = createEntityId();
      const tmbId = createEntityId();
      const usageId = createEntityId();
      const runId = 'run-active-1';
      const pausedAt1 = new Date('2026-12-22T01:00:00.123Z');
      const pausedAt2 = new Date('2026-12-22T02:00:00.456Z');

      const parseCol = await seedTrainingCollection({
        teamId,
        datasetId,
        tmbId,
        name: 'parse-active',
        training: {
          status: 'active',
          usageId,
          revision: 1,
          runId,
          parse: { status: 'active' }
        }
      });
      const promotingCol = await seedTrainingCollection({
        teamId,
        datasetId,
        tmbId,
        name: 'promoting',
        training: {
          status: 'active',
          usageId,
          revision: 1,
          runId: 'run-promote',
          parse: { status: 'active', parseRunId: 'pr-1' }
        }
      });
      const runningItemsOnlyCol = await seedTrainingCollection({
        teamId,
        datasetId: otherDatasetId,
        tmbId,
        name: 'running-items',
        training: {
          status: 'active',
          usageId,
          revision: 2,
          runningItems: ['item-1']
        }
      });
      const pausedCol = await seedTrainingCollection({
        teamId,
        datasetId,
        tmbId,
        name: 'paused',
        training: {
          status: 'paused_unpaid',
          pausedAt: pausedAt1,
          usageId,
          revision: 3
        }
      });

      const pageNoParsing = await orch.listActiveTeamTrainingPageForOrchestration({
        teamId,
        limit: 10
      });
      expect(pageNoParsing.items.map((i) => i.collectionId)).not.toContain(promotingCol);
      expect(pageNoParsing.items.find((i) => i.collectionId === parseCol)?.parseActive).toBe(true);
      expect(
        pageNoParsing.items.find((i) => i.collectionId === runningItemsOnlyCol)?.parseActive
      ).toBe(false);

      const pageWithParsing = await orch.listActiveTeamTrainingPageForOrchestration({
        teamId,
        datasetIds: [datasetId],
        includeParsing: true,
        limit: 10
      });
      expect(pageWithParsing.items.map((i) => i.collectionId).sort()).toEqual(
        [parseCol, promotingCol].sort()
      );
      expect(pageWithParsing.items.find((i) => i.collectionId === promotingCol)?.parseActive).toBe(
        false
      );

      // 超出 500 批量上限抛 RangeError。
      const overLimitIds = Array.from({ length: 501 }, () => createEntityId());
      await expect(
        orch.listActiveTeamTrainingPageForOrchestration({
          teamId,
          datasetIds: overLimitIds,
          limit: 10
        })
      ).rejects.toThrow(RangeError);
      await expect(
        orch.revokeActiveTrainingCollections({ teamId, collectionIds: overLimitIds })
      ).rejects.toThrow(RangeError);
      await expect(
        orch.pauseTeamTrainingCollectionsForOrchestration({
          teamId,
          collectionIds: overLimitIds,
          status: 'paused_unpaid',
          pausedAt: pausedAt1
        })
      ).rejects.toThrow(RangeError);

      // 撤权具备幂等性：首轮清空 runId/runningItems 并递增 revision，重放不再更新。
      expect(
        await orch.revokeActiveTrainingCollections({
          teamId,
          collectionIds: [parseCol, runningItemsOnlyCol, promotingCol]
        })
      ).toBe(3);
      expect(
        await orch.revokeActiveTrainingCollections({
          teamId,
          collectionIds: [parseCol, runningItemsOnlyCol, promotingCol]
        })
      ).toBe(0);
      const afterRevoke = await collectionRepo.findById({ id: runningItemsOnlyCol, teamId });
      expect(afterRevoke?.training?.revision).toBe(3);
      expect(afterRevoke?.training?.runId).toBeUndefined();
      expect(afterRevoke?.training?.runningItems).toBeUndefined();

      // 重新授予 runId 后测试 pauseOwnedTrainingRunWithDatasetId。
      const ownedCol = await seedTrainingCollection({
        teamId,
        datasetId,
        tmbId,
        name: 'owned-col',
        training: { status: 'active', usageId, revision: 1, runId: 'run-own' }
      });
      expect(
        await orch.pauseOwnedTrainingRunWithDatasetId({
          teamId,
          collectionId: ownedCol,
          runId: 'wrong-run',
          status: 'paused_unpaid',
          pausedAt: pausedAt1
        })
      ).toBeNull();
      expect(
        await orch.pauseOwnedTrainingRunWithDatasetId({
          teamId,
          collectionId: ownedCol,
          runId: 'run-own',
          status: 'paused_unpaid',
          pausedAt: pausedAt1
        })
      ).toBe(datasetId);

      // pauseTeamTrainingCollectionsForOrchestration 跳过已提交暂存转正集合。
      expect(
        await orch.pauseTeamTrainingCollectionsForOrchestration({
          teamId,
          collectionIds: [parseCol, promotingCol],
          status: 'paused_capacity',
          pausedAt: pausedAt2
        })
      ).toBe(1);
      expect((await collectionRepo.findById({ id: promotingCol, teamId }))?.training?.status).toBe(
        'active'
      );
      expect((await collectionRepo.findById({ id: parseCol, teamId }))?.training?.status).toBe(
        'paused_capacity'
      );

      // bumpTrainingWithPauseGuard 仅在暂停身份匹配时恢复。
      expect(
        await orch.bumpTrainingWithPauseGuard({
          teamId,
          datasetId,
          collectionId: pausedCol,
          resume: true,
          resumeFrom: { status: 'paused_unpaid', pausedAt: pausedAt2 }
        })
      ).toBe(false);
      expect(
        await orch.bumpTrainingWithPauseGuard({
          teamId,
          datasetId,
          collectionId: pausedCol,
          resume: true,
          resumeFrom: { status: 'paused_unpaid', pausedAt: pausedAt1 }
        })
      ).toBe(true);
      const resumedCol = await collectionRepo.findById({ id: pausedCol, teamId });
      expect(resumedCol?.training?.status).toBe('active');
      expect(resumedCol?.training?.pausedAt).toBeUndefined();

      // 窄读 Schema Fail-Fast：pauseOwnedTrainingRunWithDatasetId 遇到损坏的 dataset_id 抛 DbRecordCorruptedError。
      const mockDb = createMockOceanBaseKysely(async () => ({
        rows: [
          {
            dataset_id: 'not-an-entity-id',
            training_status: 'active',
            training_paused_at: null,
            training_revision: 1,
            training_run_id: 'run-corrupt',
            training_usage_id: usageId,
            training_parse_status: null,
            training_parse_run_id: null,
            training_json: JSON.stringify({
              status: 'active',
              usageId,
              revision: 1,
              runId: 'run-corrupt'
            })
          }
        ]
      }));
      const mockRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockDb.db,
        transactionRunner: async ({ execute }) => execute(mockDb.db)
      });
      const mockColRepo = new OceanBaseDatasetCollectionRepository(mockRuntime);
      const mockTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: mockDb.db
      });
      try {
        await expect(
          mockColRepo.pauseOwnedTrainingRunWithDatasetId({
            teamId,
            collectionId: ownedCol,
            runId: 'run-corrupt',
            status: 'paused_unpaid',
            pausedAt: pausedAt1,
            tx: mockTx.session
          })
        ).rejects.toThrow(DbRecordCorruptedError);
      } finally {
        mockTx.dispose('aborted');
      }

      // 铺多租户噪声集合并 ANALYZE TABLE，校验全部 5 个集合编排操作精确命中索引且无全扫。
      const executor = getOceanBaseExecutor<DatasetCollectionDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const noiseItems: Array<{
        teamId: string;
        datasetId: string;
        tmbId: string;
        name: string;
        nameSortKey: string;
        type: DatasetCollectionTypeEnum;
        training?: {
          status: 'active';
          usageId: string;
          revision: number;
          runId?: string;
        };
      }> = [];
      for (let i = 0; i < 320; i += 1) {
        const isSameTeam = i < 80;
        const rowTeam = isSameTeam ? teamId : createEntityId();
        const rowDs = isSameTeam && i < 40 ? datasetId : createEntityId();
        noiseItems.push({
          teamId: rowTeam,
          datasetId: rowDs,
          tmbId,
          name: `orch-noise-${i}`,
          nameSortKey: `orch-noise-${i}`,
          type: DatasetCollectionTypeEnum.file,
          training: {
            status: 'active',
            usageId,
            revision: 1,
            ...(i % 2 === 0 ? { runId: `noise-run-${i}` } : {})
          }
        });
      }
      for (let offset = 0; offset < noiseItems.length; offset += 80) {
        await collectionRepo.createMany({ items: noiseItems.slice(offset, offset + 80) });
      }
      const explainColId = await seedTrainingCollection({
        teamId,
        datasetId,
        tmbId,
        name: 'explain-target',
        training: { status: 'active', usageId, revision: 1, runId: 'run-explain' }
      });
      await sql.raw(`ANALYZE TABLE \`${DatasetCollectionTableName}\``).execute(executor);
      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetCollectionRepoToken
      });

      const assertNoFullScan = (entries: ReadonlyArray<{ plan: string }>) => {
        for (const entry of entries) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
      };

      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureNonTx(() =>
            orch.listActiveTeamTrainingPageForOrchestration({ teamId, limit: 10 })
          ),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'fg_dc_team_train_id' }],
              label: 'listActiveTeamTrainingPage(default)'
            }
          ],
          label: 'listActiveTeamTrainingPage(default)'
        })
      );
      let firstPage!: Awaited<ReturnType<typeof orch.listActiveTeamTrainingPageForOrchestration>>;
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureNonTx(async () => {
            firstPage = await orch.listActiveTeamTrainingPageForOrchestration({
              teamId,
              datasetIds: [datasetId],
              includeParsing: true,
              limit: 10
            });
          }),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'fg_dc_team_ds_train' }],
              label: 'listActiveTeamTrainingPage(datasetIds+page1)'
            }
          ],
          label: 'listActiveTeamTrainingPage(datasetIds+page1)'
        })
      );
      expect(firstPage.items.length).toBe(10);
      expect(firstPage.nextCursor).toBeDefined();

      let secondPage!: Awaited<ReturnType<typeof orch.listActiveTeamTrainingPageForOrchestration>>;
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureNonTx(async () => {
            secondPage = await orch.listActiveTeamTrainingPageForOrchestration({
              teamId,
              datasetIds: [datasetId],
              includeParsing: true,
              afterId: firstPage.nextCursor,
              limit: 10
            });
          }),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'fg_dc_team_ds_train' }],
              label: 'listActiveTeamTrainingPage(datasetIds+afterId)'
            }
          ],
          label: 'listActiveTeamTrainingPage(datasetIds+afterId)'
        })
      );
      expect(secondPage.items.length).toBe(10);
      const firstPageIds = new Set(firstPage.items.map((item) => item.collectionId));
      expect(secondPage.items.every((item) => !firstPageIds.has(item.collectionId))).toBe(true);
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureRolledBackTx((tx) =>
            orch.bumpTrainingWithPauseGuard({
              teamId,
              datasetId,
              collectionId: explainColId,
              resume: false,
              tx
            })
          ),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'bumpTrainingWithPauseGuard(select)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'bumpTrainingWithPauseGuard(update)'
            }
          ],
          label: 'bumpTrainingWithPauseGuard'
        })
      );
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureRolledBackTx((tx) =>
            orch.revokeActiveTrainingCollections({
              teamId,
              collectionIds: [explainColId],
              tx
            })
          ),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'update',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'revokeActiveTrainingCollections'
            }
          ],
          label: 'revokeActiveTrainingCollections'
        })
      );
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureRolledBackTx((tx) =>
            orch.pauseOwnedTrainingRunWithDatasetId({
              teamId,
              collectionId: explainColId,
              runId: 'run-explain',
              status: 'paused_unpaid',
              pausedAt: pausedAt1,
              tx
            })
          ),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'pauseOwnedTrainingRunWithDatasetId(select)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'pauseOwnedTrainingRunWithDatasetId(update)'
            }
          ],
          label: 'pauseOwnedTrainingRunWithDatasetId'
        })
      );
      assertNoFullScan(
        await assertOceanBaseExplainEntries({
          captured: await captureRolledBackTx((tx) =>
            orch.pauseTeamTrainingCollectionsForOrchestration({
              teamId,
              collectionIds: [explainColId],
              status: 'paused_capacity',
              pausedAt: pausedAt2,
              tx
            })
          ),
          explainQueries,
          rules: [
            {
              sqlPrefix: 'select',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'pauseTeamTrainingCollectionsForOrchestration(select)'
            },
            {
              sqlPrefix: 'update',
              scans: [{ table: DatasetCollectionTableName, index: 'PRIMARY' }],
              label: 'pauseTeamTrainingCollectionsForOrchestration(update)'
            }
          ],
          label: 'pauseTeamTrainingCollectionsForOrchestration'
        })
      );
    });

    it('records, touches, clears versioned pause decisions, handles backslash cursor under NO_BACKSLASH_ESCAPES, and checks EXPLAIN', async () => {
      const teamId = createEntityId();
      const upperTeamId = teamId.toUpperCase();
      const otherTeamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.123Z');

      expect(await orch.findTeamTrainingPause({ teamId })).toBeUndefined();
      expect(await orch.findTeamTrainingPauseState({ teamId })).toBeUndefined();
      expect(await orch.lockTrainingGate({ teamId: upperTeamId })).toBe(true);
      expect(await orch.findTeamTrainingPauseState({ teamId })).toStrictEqual({
        version: 0,
        gateVersion: 1
      });

      await expect(
        runInTransaction(
          async (tx) => {
            await orch.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt, tx });
            throw new Error('rollback pause');
          },
          { repos: [DatasetCollectionRepoToken] }
        )
      ).rejects.toThrow('rollback pause');
      expect(await orch.findTeamTrainingPause({ teamId })).toBeUndefined();

      const d1 = await orch.setTeamTrainingPause({
        teamId: upperTeamId,
        status: 'paused_unpaid',
        pausedAt
      });
      expect(d1).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
      const d2 = await orch.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt });
      expect(d2).toEqual({ status: 'paused_unpaid', pausedAt, version: 2 });
      if (!d2) throw new Error('Expected team pause decision');

      const identity = { teamId, ...d2 };
      expect(await orch.lockTrainingGate({ teamId })).toBe(false);
      expect(
        await orch.touchTeamTrainingPause({
          ...identity,
          pausedAt: new Date(pausedAt.getTime() + 1)
        })
      ).toBe(false);
      expect(await orch.touchTeamTrainingPause(identity)).toBe(true);
      expect(await orch.touchTeamTrainingPauseVersion({ teamId, version: d2.version })).toBe(true);
      expect(await orch.touchTeamTrainingPauseVersion({ teamId, version: d2.version - 1 })).toBe(
        false
      );
      expect(await orch.clearTrainingPause(identity)).toBe(true);
      const clearedState = await orch.findTeamTrainingPauseState({ teamId });
      expect(clearedState).toStrictEqual({ version: d2.version, gateVersion: 3 });
      expect(Object.prototype.hasOwnProperty.call(clearedState, 'status')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(clearedState, 'pausedAt')).toBe(false);

      // 并发登记与门禁初始化序列化到单行。
      const racePauseTeam = createEntityId();
      const raceGateTeam = createEntityId();
      const pauseRace = await Promise.all([
        orch.setTeamTrainingPause({ teamId: racePauseTeam, status: 'paused_unpaid', pausedAt }),
        orch.setTeamTrainingPause({ teamId: racePauseTeam, status: 'paused_unpaid', pausedAt })
      ]);
      expect(pauseRace.map((r) => r?.version).sort()).toEqual([1, 2]);
      expect(
        await Promise.all([
          orch.lockTrainingGate({ teamId: raceGateTeam }),
          orch.lockTrainingGate({ teamId: raceGateTeam })
        ])
      ).toEqual([true, true]);
      expect(await orch.findTeamTrainingPauseState({ teamId: raceGateTeam })).toStrictEqual({
        version: 0,
        gateVersion: 2
      });

      // 跨 int32 边界 BIGINT 递增 + 删除租户隔离。
      const boundaryTeam = createEntityId();
      await insertRawPauseRow({
        teamId: boundaryTeam,
        status: null,
        pausedAt: null,
        version: 2_147_483_647,
        gateVersion: 2_147_483_647
      });
      expect(await orch.lockTrainingGate({ teamId: boundaryTeam })).toBe(true);
      expect(await orch.findTeamTrainingPauseState({ teamId: boundaryTeam })).toStrictEqual({
        version: 2_147_483_647,
        gateVersion: 2_147_483_648
      });
      await orch.setTeamTrainingPause({ teamId: otherTeamId, status: 'paused_unpaid', pausedAt });
      expect(await orch.deleteTrainingPauseByTeam({ teamId })).toBe(1);
      expect(await orch.findTeamTrainingPauseState({ teamId })).toBeUndefined();
      expect(await orch.findTeamTrainingPause({ teamId: otherTeamId })).toEqual({
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      });

      // 错方言 / 错数据源事务首行拒绝（含非法 ID）。
      const wrongDialectTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      });
      const wrongDsTx = createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'log',
        nativeTx: {}
      });
      try {
        for (const tx of [wrongDialectTx.session, wrongDsTx.session]) {
          for (const id of [teamId, 'invalid']) {
            await expect(orch.findTeamTrainingPause({ teamId: id, tx })).rejects.toThrow(
              DbConfigurationError
            );
            await expect(orch.deleteTrainingPauseByTeam({ teamId: id, tx })).rejects.toThrow(
              DbConfigurationError
            );
            await expect(
              orch.revokeActiveTrainingCollections({ teamId: id, collectionIds: [teamId], tx })
            ).rejects.toThrow(DbConfigurationError);
          }
        }
      } finally {
        wrongDialectTx.dispose('aborted');
        wrongDsTx.dispose('aborted');
      }

      // NO_BACKSLASH_ESCAPES 下含反斜杠损坏尾行不得导致跨页重复扫描。
      await ctx.clearAll();
      const executor = getOceanBaseExecutor<DatasetCollectionDatabase>({
        datasource: 'main',
        useReadReplica: false
      });
      const validIds = Array.from({ length: 99 }, () => createEntityId()).sort();
      const backslashTailId = 'zzzzzzzzzzzzzzzzzzzzz\\zz';
      const afterBackslashId = createEntityId();
      await executor
        .insertInto(DatasetTrainingPauseTableName)
        .values([
          ...validIds.map((id) => ({
            _id: id,
            team_id: id,
            status: 'paused_capacity' as const,
            paused_at: pausedAt,
            version: 1,
            gate_version: 0
          })),
          {
            _id: createEntityId(),
            team_id: backslashTailId,
            status: 'paused_capacity' as const,
            paused_at: pausedAt,
            version: 1,
            gate_version: 0
          },
          {
            _id: afterBackslashId,
            team_id: afterBackslashId,
            status: 'paused_unpaid' as const,
            paused_at: pausedAt,
            version: 1,
            gate_version: 0
          }
        ])
        .execute();
      const pageCounts: number[] = [];
      const physicalTeamIds: string[] = [];
      const scanned = await runInTransaction(
        async (tx) =>
          withOceanBaseNoBackslashEscapesInTx({
            tx,
            run: async () => {
              const txDb = unwrapNativeDbSession<typeof executor>(tx, {
                dialect: 'oceanbase',
                datasource: 'main'
              });
              if (!txDb) throw new Error('Expected OceanBase tx');
              const txExecutor = txDb.getExecutor();
              const origTxQuery = txExecutor.executeQuery.bind(txExecutor);
              const spy = vi
                .spyOn(txExecutor, 'executeQuery')
                .mockImplementation(async (compiledQuery, queryId) => {
                  const res = await origTxQuery(compiledQuery, queryId);
                  if (
                    'sql' in compiledQuery &&
                    compiledQuery.sql.toLowerCase().includes(DatasetTrainingPauseTableName) &&
                    compiledQuery.sql.trimStart().toLowerCase().startsWith('select')
                  ) {
                    pageCounts.push(res.rows.length);
                    for (const row of res.rows) {
                      if (row && typeof row === 'object' && 'team_id' in row) {
                        physicalTeamIds.push(String(row.team_id));
                      }
                    }
                  }
                  return res;
                });
              try {
                return await Array.fromAsync(orch.iterateTrainingPauseTeamIds({ tx }));
              } finally {
                spy.mockRestore();
              }
            }
          }),
        { repos: [DatasetCollectionRepoToken] }
      );
      expect(new Set(scanned).size).toBe(scanned.length);
      expect(scanned).toContain(afterBackslashId);
      expect(scanned).not.toContain(backslashTailId);
      expect(scanned.length).toBe(100);
      // 断言物理读取精确为两页 [100, 1] 共 101 行且零重复 team_id（撤回 sqlOceanBaseUtf8Bin 会回读尾行变 102）。
      expect(pageCounts).toEqual([100, 1]);
      expect(new Set(physicalTeamIds).size).toBe(101);
      expect(physicalTeamIds.length).toBe(101);

      // ANALYZE TABLE + EXPLAIN 验证全部暂停表查询走预期索引、无 TABLE FULL SCAN。
      const clearedNoise: DatasetCollectionDatabase[typeof DatasetTrainingPauseTableName][] = [];
      for (let i = 0; i < 900; i += 1) {
        const nid = createEntityId();
        clearedNoise.push({
          _id: nid,
          team_id: nid,
          status: null,
          paused_at: null,
          version: i % 3,
          gate_version: i % 5
        });
      }
      for (let offset = 0; offset < clearedNoise.length; offset += 200) {
        await executor
          .insertInto(DatasetTrainingPauseTableName)
          .values(clearedNoise.slice(offset, offset + 200))
          .execute();
      }
      await sql.raw(`ANALYZE TABLE \`${DatasetTrainingPauseTableName}\``).execute(executor);
      const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
        executor,
        repoToken: DatasetCollectionRepoToken
      });
      const scanCaptured = await captureNonTx(async () => {
        const ids = await Array.fromAsync(orch.iterateTrainingPauseTeamIds());
        expect(ids.length).toBe(100);
      });
      expect(scanCaptured.length).toBe(2);
      const scanPlans = await assertOceanBaseExplainEntries({
        captured: scanCaptured,
        explainQueries,
        rules: [
          {
            sqlPrefix: 'select',
            scans: [
              { table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }
            ],
            label: 'iterateTrainingPauseTeamIds(page1)'
          },
          {
            sqlPrefix: 'select',
            scans: [
              { table: DatasetTrainingPauseTableName, index: DATASET_TRAINING_PAUSE_TEAM_KEY }
            ],
            label: 'iterateTrainingPauseTeamIds(page2)'
          }
        ],
        label: 'iterateTrainingPauseTeamIds'
      });
      for (const entry of scanPlans) {
        expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
      }
      const lockPlans = await assertOceanBaseExplainEntries({
        captured: await captureRolledBackTx((tx) =>
          orch.lockTrainingGate({ teamId: clearedNoise[0]!._id, tx })
        ),
        explainQueries,
        rules: [
          {
            sqlPrefix: 'select',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'lockTrainingGate(select)'
          },
          {
            sqlPrefix: 'update',
            scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
            label: 'lockTrainingGate(update)'
          }
        ],
        label: 'lockTrainingGate'
      });
      for (const entry of lockPlans) {
        expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
      }

      const activeTarget = afterBackslashId;
      for (const { label, captured, rules } of [
        {
          label: 'findTeamTrainingPause',
          captured: await captureNonTx(() => orch.findTeamTrainingPause({ teamId: activeTarget })),
          rules: [
            {
              sqlPrefix: 'select' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'findTeamTrainingPause'
            }
          ]
        },
        {
          label: 'findTeamTrainingPauseState',
          captured: await captureNonTx(() =>
            orch.findTeamTrainingPauseState({ teamId: activeTarget })
          ),
          rules: [
            {
              sqlPrefix: 'select' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'findTeamTrainingPauseState'
            }
          ]
        },
        {
          label: 'touchTeamTrainingPause',
          captured: await captureRolledBackTx((tx) =>
            orch.touchTeamTrainingPause({
              teamId: activeTarget,
              status: 'paused_unpaid',
              pausedAt,
              version: 1,
              tx
            })
          ),
          rules: [
            {
              sqlPrefix: 'update' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'touchTeamTrainingPause'
            }
          ]
        },
        {
          label: 'touchTeamTrainingPauseVersion',
          captured: await captureRolledBackTx((tx) =>
            orch.touchTeamTrainingPauseVersion({
              teamId: activeTarget,
              version: 1,
              tx
            })
          ),
          rules: [
            {
              sqlPrefix: 'update' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'touchTeamTrainingPauseVersion'
            }
          ]
        },
        {
          label: 'clearTrainingPause',
          captured: await captureRolledBackTx((tx) =>
            orch.clearTrainingPause({
              teamId: activeTarget,
              status: 'paused_unpaid',
              pausedAt,
              version: 1,
              tx
            })
          ),
          rules: [
            {
              sqlPrefix: 'update' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'clearTrainingPause'
            }
          ]
        },
        {
          label: 'deleteTrainingPauseByTeam',
          captured: await captureRolledBackTx((tx) =>
            orch.deleteTrainingPauseByTeam({ teamId: activeTarget, tx })
          ),
          rules: [
            {
              sqlPrefix: 'delete' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'deleteTrainingPauseByTeam'
            }
          ]
        },
        {
          label: 'setTeamTrainingPause(readback)',
          captured: (
            await captureRolledBackTx((tx) =>
              orch.setTeamTrainingPause({
                teamId: activeTarget,
                status: 'paused_unpaid',
                pausedAt,
                tx
              })
            )
          ).filter((entry) => entry.sql.trimStart().toLowerCase().startsWith('select')),
          rules: [
            {
              sqlPrefix: 'select' as const,
              scans: [{ table: DatasetTrainingPauseTableName, index: 'PRIMARY' }],
              label: 'setTeamTrainingPause(readback)'
            }
          ]
        }
      ]) {
        const plans = await assertOceanBaseExplainEntries({
          captured,
          explainQueries,
          rules,
          label
        });
        for (const entry of plans) {
          expect(entry.plan).not.toMatch(/TABLE FULL SCAN/i);
        }
      }
    });
  }
);
