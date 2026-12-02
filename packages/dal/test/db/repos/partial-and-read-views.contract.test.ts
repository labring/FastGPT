import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  DatasetCollectionTypeEnum,
  TrainingModeEnum
} from '@fastgpt/global/core/dataset/constants';
import { DatasetDataIndexStageEnum } from '@fastgpt/global/core/dataset/data/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoTestHarness, type MongoTestHarness } from '@fastgpt/dal/db/testing';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { DatasetApiSyncRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionApiSyncRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetTrainingErrorRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingError/repo';
import { MemberGroupLookupRepoToken } from '@fastgpt/dal/db/repos/memberGroup/repo';
import { OrgLookupRepoToken } from '@fastgpt/dal/db/repos/org/repo';
import { TeamMemberLookupRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { UserLookupRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { DAL_MONGO_COLLECTION_NAMES } from '../../../db/repos/_catalog/mongoCollectionNames';
import {
  DatasetCollectionName,
  datasetApiSyncMongoCollection
} from '../../../db/repos/dataset/mongo/schema';
import {
  DatasetColCollectionName,
  datasetCollectionApiSyncMongoCollection
} from '../../../db/repos/datasetCollection/mongo/schema';
import { datasetQaTrainingMongoCollection } from '../../../db/repos/datasetQaTraining/mongo/schema';
import { datasetTrainingErrorMongoCollection } from '../../../db/repos/datasetTrainingError/mongo/schema';
import {
  MemberGroupCollectionName,
  memberGroupLookupMongoCollection
} from '../../../db/repos/memberGroup/mongo/schema';
import { OrgCollectionName, orgLookupMongoCollection } from '../../../db/repos/org/mongo/schema';
import {
  TeamMemberCollectionName,
  teamMemberLookupMongoCollection
} from '../../../db/repos/teamMember/mongo/schema';
import { UserCollectionName, userLookupMongoCollection } from '../../../db/repos/user/mongo/schema';

describe('Frozen transitional partial repos & CQRS DatasetTrainingErrorRepository live Mongo contract', () => {
  let harness!: MongoTestHarness;

  beforeAll(async () => {
    harness = await createMongoTestHarness({
      collections: [
        datasetApiSyncMongoCollection,
        datasetCollectionApiSyncMongoCollection,
        datasetQaTrainingMongoCollection,
        datasetTrainingErrorMongoCollection,
        userLookupMongoCollection,
        teamMemberLookupMongoCollection,
        memberGroupLookupMongoCollection,
        orgLookupMongoCollection
      ]
    });
  }, 60_000);

  afterAll(async () => {
    await harness.close();
  });

  beforeEach(async () => {
    await harness.clearAll();
    const db = harness.client.connection.db;
    if (db !== undefined) {
      await db.collection(DAL_MONGO_COLLECTION_NAMES.datasetDatas).deleteMany({});
    }
  });

  it('covers all 6 frozen transitional partial repos, invalid ObjectId guards, and first-line txOpts fail-closed', async () => {
    const datasetRepo = injectRepo(DatasetApiSyncRepoToken);
    const colRepo = injectRepo(DatasetCollectionApiSyncRepoToken);
    const userRepo = injectRepo(UserLookupRepoToken);
    const tmbRepo = injectRepo(TeamMemberLookupRepoToken);
    const groupRepo = injectRepo(MemberGroupLookupRepoToken);
    const orgRepo = injectRepo(OrgLookupRepoToken);

    const teamId = createEntityId();
    const tmbId = createEntityId();
    const userId = createEntityId();
    const datasetId = createEntityId();
    const parentColId = createEntityId();
    const childColId = createEntityId();
    const groupId = createEntityId();
    const orgId = createEntityId();

    await harness.insertRawRow({
      collection: DatasetCollectionName,
      doc: {
        _id: new Types.ObjectId(datasetId),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        collectionPermissionEnabled: true,
        collectionPermissionVersion: 1
      }
    });
    await harness.insertRawRow({
      collection: DatasetColCollectionName,
      doc: {
        _id: new Types.ObjectId(parentColId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: null,
        type: DatasetCollectionTypeEnum.folder
      }
    });
    await harness.insertRawRow({
      collection: DatasetColCollectionName,
      doc: {
        _id: new Types.ObjectId(childColId),
        teamId: new Types.ObjectId(teamId),
        datasetId: new Types.ObjectId(datasetId),
        parentId: new Types.ObjectId(parentColId),
        type: DatasetCollectionTypeEnum.file,
        inheritPermission: true
      }
    });
    await harness.insertRawRow({
      collection: UserCollectionName,
      doc: { _id: new Types.ObjectId(userId), username: 'alice@example.com' }
    });
    await harness.insertRawRow({
      collection: TeamMemberCollectionName,
      doc: {
        _id: new Types.ObjectId(tmbId),
        teamId: new Types.ObjectId(teamId),
        userId: new Types.ObjectId(userId),
        status: 'active'
      }
    });
    await harness.insertRawRow({
      collection: MemberGroupCollectionName,
      doc: { _id: new Types.ObjectId(groupId), teamId: new Types.ObjectId(teamId) }
    });
    await harness.insertRawRow({
      collection: OrgCollectionName,
      doc: { _id: new Types.ObjectId(orgId), teamId: new Types.ObjectId(teamId) }
    });

    // DatasetApiSyncRepository
    const syncCtx = await datasetRepo.findPermissionSyncContext({ datasetId, teamId });
    expect(syncCtx).toEqual({
      tmbId,
      collectionPermissionEnabled: true,
      apiDatasetServer: undefined
    });
    expect(await datasetRepo.findPermissionSyncContext({ datasetId: 'bad', teamId })).toBeNull();
    const bumped = await datasetRepo.bumpCollectionPermissionVersion({ datasetId, teamId });
    expect(bumped).toEqual({ apiDatasetServer: undefined });
    const legacyMeta = await datasetRepo.findLegacySystemRootMetaById({ datasetId });
    expect(legacyMeta).toEqual({ _id: datasetId, teamId, collectionPermissionEnabled: true });

    // DatasetCollectionApiSyncRepository
    expect(await colRepo.findDatasetIdById({ teamId, collectionId: childColId })).toBe(datasetId);
    const children = await colRepo.findDirectChildren({
      teamId,
      datasetId,
      parentIds: [parentColId, 'invalid-id']
    });
    expect(children).toEqual([{ _id: childColId, parentId: parentColId, inheritPermission: true }]);

    // User / TeamMember / MemberGroup / Org lookup repos
    const userMap = await userRepo.findUserIdMapByUsernames({
      usernames: ['alice@example.com', 'missing@example.com']
    });
    expect(userMap).toEqual(new Map([[userId, 'alice@example.com']]));

    const tmbByUser = await tmbRepo.findActiveTeamMemberIdsByUserIds({
      teamId,
      userIds: [userId, 'invalid-id']
    });
    expect(tmbByUser).toEqual(new Map([[userId, tmbId]]));
    expect(
      await tmbRepo.findActiveTeamMemberIds({ teamId, tmbIds: [tmbId, 'invalid-id'] })
    ).toEqual(new Set([tmbId]));

    expect(
      await groupRepo.findTeamMemberGroupIds({ teamId, groupIds: [groupId, 'invalid-id'] })
    ).toEqual(new Set([groupId]));
    expect(await orgRepo.findTeamOrgIds({ teamId, orgIds: [orgId, 'invalid-id'] })).toEqual(
      new Set([orgId])
    );

    // 跨方言 tx 必须在首行即 fail-closed（即使输入为空数组或非法 ID）
    const fakeObTx = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'main',
      nativeTx: {}
    }).session;
    await expect(
      datasetRepo.findPermissionSyncContext({ datasetId: 'invalid', teamId, tx: fakeObTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      colRepo.markIndependent({ teamId, datasetId, collectionIds: [], tx: fakeObTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      userRepo.findUserIdMapByUsernames({ usernames: [], tx: fakeObTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      tmbRepo.findActiveTeamMemberIds({ teamId: 'invalid', tmbIds: [], tx: fakeObTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(
      groupRepo.findTeamMemberGroupIds({ teamId, groupIds: [], tx: fakeObTx })
    ).rejects.toThrow(DbConfigurationError);
    await expect(orgRepo.findTeamOrgIds({ teamId, orgIds: [], tx: fakeObTx })).rejects.toThrow(
      DbConfigurationError
    );
  });

  it('queries DatasetTrainingErrorRepository across parse, QA, and chunk errors including structured pausedStatus', async () => {
    const repo = injectRepo(DatasetTrainingErrorRepoToken);
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const datasetId = createEntityId();
    const colPaused = createEntityId();
    const colPausedCapacity = createEntityId();
    const colQaErr = createEntityId();
    const colChunkErr = createEntityId();
    const now = new Date('2026-12-01T10:00:00.000Z');

    // 1. 欠费暂停集合（training.status === 'paused_unpaid' 且 parse 处于 active）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colPaused),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Paused Doc.pdf',
        type: DatasetCollectionTypeEnum.file,
        training: { status: 'paused_unpaid', parse: { status: 'active' } }
      }
    });

    // 1b. 容量不足暂停集合（training.status === 'paused_capacity' 且 parse 处于 active）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colPausedCapacity),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Capacity Paused Doc.pdf',
        type: DatasetCollectionTypeEnum.file,
        training: { status: 'paused_capacity', parse: { status: 'active' } }
      }
    });

    // 2. QA 失败项
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colQaErr),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'QA Error Doc.md',
        type: DatasetCollectionTypeEnum.file
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetQaTrainings,
      doc: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colQaErr),
        q: 'qa broken text',
        chunkIndex: 1,
        status: 'error',
        errorMsg: 'qa model timeout',
        retryCount: 0,
        createTime: now,
        updateTime: now
      }
    });

    // 3. 分块最终失败项（dataset_datas 中 indexError: true）
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetCollections,
      doc: {
        _id: new Types.ObjectId(colChunkErr),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        name: 'Chunk Error Doc.txt',
        type: DatasetCollectionTypeEnum.file
      }
    });
    await harness.insertRawRow({
      collection: DAL_MONGO_COLLECTION_NAMES.datasetDatas,
      doc: {
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        datasetId: new Types.ObjectId(datasetId),
        collectionId: new Types.ObjectId(colChunkErr),
        indexStatus: DatasetDataIndexStageEnum.index,
        indexError: true,
        indexErrorMsg: 'vector dim mismatch',
        q: 'chunk failed text',
        chunkIndex: 2,
        indexes: []
      }
    });

    expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: true })).toBe(true);
    expect(await repo.hasErrors({ teamId, datasetId, collectionIds: [] })).toBe(false);

    const itemPage = await repo.getItemPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10
    });
    expect(itemPage.total).toBe(4);

    const pausedItem = itemPage.items.find((item) => item.collectionId === colPaused);
    expect(pausedItem?.pausedStatus).toBe('paused_unpaid');
    expect(pausedItem?.errorMsg).toBeUndefined();

    const capacityPausedItem = itemPage.items.find(
      (item) => item.collectionId === colPausedCapacity
    );
    expect(capacityPausedItem?.pausedStatus).toBe('paused_capacity');
    expect(capacityPausedItem?.errorMsg).toBeUndefined();

    const qaItem = itemPage.items.find((item) => item.collectionId === colQaErr);
    expect(qaItem).toMatchObject({
      mode: TrainingModeEnum.qa,
      errorMsg: 'qa model timeout'
    });
    expect(qaItem?.pausedStatus).toBeUndefined();

    const chunkItem = itemPage.items.find((item) => item.collectionId === colChunkErr);
    expect(chunkItem).toMatchObject({
      mode: TrainingModeEnum.index,
      errorMsg: 'vector dim mismatch'
    });
    expect(chunkItem?.pausedStatus).toBeUndefined();

    const colPage = await repo.getCollectionPage({
      scope: { teamId, datasetId },
      offset: 0,
      limit: 10,
      itemLimit: 5
    });
    expect(colPage.total).toBe(4);
    expect(colPage.list.map((entry) => entry.collection._id).sort()).toEqual(
      [colPaused, colPausedCapacity, colQaErr, colChunkErr].sort()
    );

    // 显式直连主库读取路径同样工作
    expect(await repo.hasErrors({ teamId, datasetId }, { useReadReplica: false })).toBe(true);
  });
});
