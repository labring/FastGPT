import retrainHandler from '@/pages/api/core/dataset/collection/create/reTrainingCollection';
import { DatasetCollectionTypeEnum, DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import {
  OwnerRoleVal,
  PerResourceTypeEnum,
  ReadRoleVal,
  WriteRoleVal
} from '@fastgpt/global/support/permission/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { UsageRepoToken } from '@fastgpt/dal/db/repos/usage/repo';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import {
  findResourcePermissionDocs,
  insertResourcePermissionDocs
} from '@test/utils/resourcePermissionFixture';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import type { parseHeaderCertRet } from '@test/mocks/request';
import { Call } from '@test/utils/request';
import { describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/support/user/audit/util');
vi.unmock('@fastgpt/service/common/mongo/sessionRun');

vi.mock('@fastgpt/service/common/s3/sources/dataset', () => ({
  getS3DatasetSource: () => ({
    createGetDatasetFileURL: vi.fn(),
    createUploadDatasetFileURL: vi.fn()
  })
}));

/**
 * 建立启用 collection 权限的 dataset + 一个带自定义协作者的 collection。
 * collection 的 owner 与触发重训的协作者分离，用于验证重训不会丢掉协作者配置。
 */
const setupCollection = async ({
  teamId,
  owner,
  collaborator,
  inheritPermission
}: {
  teamId: string;
  owner: parseHeaderCertRet;
  collaborator: parseHeaderCertRet;
  inheritPermission: boolean;
}) => {
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'retrain-permission',
      type: DatasetTypeEnum.dataset,
      teamId: String(teamId),
      tmbId: String(owner.tmbId),
      agentModel: 'gpt-5',
      vectorModel: 'text-embedding-ada-002',
      collectionPermissionEnabled: true
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'file',
        fileId: 'dataset/' + dataset._id + '/file.txt',
        chunkSize: 500,
        nameSortKey: buildDatasetCollectionNameSortKey('file'),
        type: DatasetCollectionTypeEnum.file,
        teamId: String(teamId),
        tmbId: String(owner.tmbId),
        datasetId: dataset._id,
        inheritPermission
      }
    ]
  });

  await insertResourcePermissionDocs([
    // 协作者先通过 dataset read 门槛
    {
      resourceType: PerResourceTypeEnum.dataset,
      teamId,
      resourceId: dataset._id,
      tmbId: collaborator.tmbId,
      permission: ReadRoleVal
    },
    {
      resourceType: PerResourceTypeEnum.collection,
      teamId,
      resourceId: collection._id,
      tmbId: owner.tmbId,
      permission: OwnerRoleVal
    },
    {
      resourceType: PerResourceTypeEnum.collection,
      teamId,
      resourceId: collection._id,
      tmbId: collaborator.tmbId,
      permission: WriteRoleVal
    }
  ]);

  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(collection._id) },
      { $set: { chunkImagePrefixId: String(collection._id) } }
    );
  return collection;
};

/** 集合 ACL 快照的可比较形式（协作者 + 权限位）。 */
const collectionPermissions = async ({
  teamId,
  collectionId
}: {
  teamId: string;
  collectionId: string;
}) => {
  const rows = await findResourcePermissionDocs({
    resourceType: PerResourceTypeEnum.collection,
    teamId,
    resourceId: collectionId
  });

  return rows.map((row) => `${String(row.tmbId)}:${row.permission}`).sort();
};

describe('reTrainingCollection in place', () => {
  it('registers root retraining and billing in the resource team and audits the actual actor', async () => {
    const {
      members: [owner, collaborator]
    } = await getFakeUsers(2);
    const root = await getRootUser();
    const teamId = owner.teamId;
    expect(root.teamId).not.toBe(teamId);
    const collection = await setupCollection({
      teamId,
      owner,
      collaborator,
      inheritPermission: false
    });
    const collectionId = String(collection._id);
    const response = await Call(retrainHandler, { auth: root, body: { collectionId } });
    expect(response.code).toBe(200);
    expect(response.data.collectionId).toBe(collectionId);
    const doc = await injectRepo(DatasetCollectionRepoToken).findById({ id: collectionId, teamId });
    expect(doc?.training?.parse?.status).toBe('active');
    const usagePage = await injectRepo(UsageRepoToken).findTeamPage({
      teamId,
      scope: { kind: 'self', tmbId: owner.tmbId },
      dateStart: new Date(0),
      dateEnd: new Date('2999-12-31T23:59:59.999Z'),
      offset: 0,
      limit: 20
    });
    const bill = usagePage.list.find((item) => item._id === doc!.training!.usageId);
    expect(bill).toBeTruthy();
    expect(bill?.teamId).toBe(teamId);
    expect(bill?.tmbId).toBe(owner.tmbId);
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({ event: AuditEventEnum.RETRAIN_COLLECTION });
      expect(logs).toHaveLength(1);
      expect(String(logs[0].teamId)).toBe(teamId);
      expect(String(logs[0].tmbId)).toBe(root.tmbId);
    });
  });

  it('keeps an independent collection collaborators after retrain', async () => {
    const users = await getFakeUsers(2);
    const [owner, collaborator] = users.members;
    const teamId = users.owner.teamId;
    const collection = await setupCollection({
      teamId,
      owner,
      collaborator,
      inheritPermission: false
    });

    const before = await collectionPermissions({ teamId, collectionId: String(collection._id) });
    expect(before).toHaveLength(2);

    const response = await Call(retrainHandler, {
      auth: collaborator,
      body: {
        collectionId: String(collection._id),
        trainingType: 'qa',
        qaPrompt: 'question',
        parentId: new Types.ObjectId().toString()
      }
    });

    expect(response.code).toBe(200);
    const returnedId = response.data.collectionId;
    expect(returnedId).toBe(String(collection._id));
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: returnedId }))
        ?.chunkImagePrefixId
    ).toBe(String(collection._id));

    const newCollection = await injectRepo(DatasetCollectionRepoToken).findById({
      id: returnedId
    });
    expect(newCollection).toMatchObject({
      inheritPermission: false,
      tmbId: String(owner.tmbId),
      fileId: collection.fileId,
      chunkSize: 500,
      training: {
        parse: {
          status: 'active',
          clearBeforePromote: true,
          retrainSettings: { trainingType: 'qa', qaPrompt: 'question' }
        }
      }
    });
    expect(newCollection?.parentId).toBeNull();
    await expect(collectionPermissions({ teamId, collectionId: returnedId })).resolves.toEqual(
      before
    );
  });

  it('keeps own collaborators of an inheriting collection after retrain', async () => {
    const users = await getFakeUsers(2);
    const [owner, collaborator] = users.members;
    const teamId = users.owner.teamId;
    const collection = await setupCollection({
      teamId,
      owner,
      collaborator,
      inheritPermission: true
    });

    const before = await collectionPermissions({ teamId, collectionId: String(collection._id) });

    const response = await Call(retrainHandler, {
      auth: collaborator,
      body: {
        collectionId: String(collection._id),
        trainingType: 'qa',
        qaPrompt: 'question',
        parentId: new Types.ObjectId().toString()
      }
    });

    expect(response.code).toBe(200);
    const returnedId = response.data.collectionId;
    expect(returnedId).toBe(String(collection._id));
    expect(
      (await injectRepo(DatasetCollectionRepoToken).findById({ id: returnedId }))
        ?.chunkImagePrefixId
    ).toBe(String(collection._id));

    await expect(collectionPermissions({ teamId, collectionId: returnedId })).resolves.toEqual(
      before
    );
  });
});
