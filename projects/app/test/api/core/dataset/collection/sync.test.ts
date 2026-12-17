import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import handler from '@/pages/api/core/dataset/collection/sync';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { DatasetAuditEventEnum } from '@fastgpt/global/core/dataset/audit/constants/event';
import {
  ChunkTriggerConfigTypeEnum,
  DatasetCollectionSyncResultEnum,
  DatasetCollectionTypeEnum,
  DatasetTypeEnum
} from '@fastgpt/global/core/dataset/constants';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import * as webFetch from '@fastgpt/service/common/string/cheerio';
import * as datasetS3 from '@fastgpt/service/common/s3/sources/dataset';
import * as collectionUtils from '@fastgpt/service/core/dataset/collection/utils';
import * as datasetPermissionSync from '@fastgpt/service/core/dataset/datasetPermissionSync';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { DatasetCollectionTagV2RepoToken } from '@fastgpt/dal/db/repos/datasetCollectionTagV2/repo';
import type { CreateDatasetWriteInput } from '@fastgpt/dal/db/repos/dataset/repo.type';
import { buildDatasetCollectionNameSortKey } from '@fastgpt/service/core/dataset/collection/sortKey';
import { Types } from '@fastgpt/service/common/mongo';
import * as trainingRuntime from '@fastgpt/service/core/dataset/training/runtime';
import { withDatasetCollectionTagV2RepoOverride } from '@test/utils/datasetCollectionTagV2Fixture';
import { insertResourcePermissionDocs } from '@test/utils/resourcePermissionFixture';
import { countTeamAuditDocs, findTeamAuditDocs } from '@test/utils/teamAuditFixture';
import { getFakeUsers, getRootUser } from '@test/datas/users';
import { getModelTestDefaults } from '@test/modelCache';
import { Call } from '@test/utils/request';

vi.unmock('@fastgpt/service/support/user/audit/util');
vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDatasetCollectionTagV2ContainerMock }, actual] = await Promise.all([
    import('@test/utils/datasetCollectionTagV2Fixture'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDatasetCollectionTagV2ContainerMock(actual);
});

const rawText = 'Original collection content';
const collectionName = 'Original collection';
const rawLink = 'https://example.com/collection';

/** 使用真实集合、ACL 和审计存储，仅在外部网页抓取边界替换返回值。 */
const fixture = async (type = DatasetCollectionTypeEnum.link) => {
  const { owner, members } = await getFakeUsers(1);
  const defaults = getModelTestDefaults();
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'Sync audit dataset',
      teamId: String(owner.teamId),
      tmbId: String(owner.tmbId),
      agentModelId: defaults.llm!.modelId,
      vectorModelId: defaults.embedding!.modelId,
      collectionPermissionEnabled: true
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: collectionName,
        nameSortKey: buildDatasetCollectionNameSortKey(collectionName),
        type,
        teamId: String(owner.teamId),
        tmbId: String(owner.tmbId),
        datasetId: dataset._id,
        rawLink,
        hashRawText: hashStr(rawText),
        chunkTriggerType: ChunkTriggerConfigTypeEnum.forceChunk,
        metadata: { webPageSelector: 'main' }
      }
    ]
  });
  return { owner, member: members[0], dataset, collection };
};

/** 等待非阻塞审计写入完成，并验证每次同步尝试只保存一条操作快照。 */
const expectSyncAudit = async ({
  owner,
  dataset,
  collection
}: Awaited<ReturnType<typeof fixture>>) => {
  await vi.waitFor(async () => {
    const logs = await findTeamAuditDocs({ teamId: owner.teamId });
    expect(logs).toHaveLength(1);
    expect(String(logs[0].tmbId)).toBe(owner.tmbId);
    expect(logs[0]).toMatchObject({
      event: DatasetAuditEventEnum.DATASET_COLLECTION_SYNC,
      resources: [
        expect.objectContaining({
          type: 'collection',
          id: String(collection._id),
          name: collectionName,
          datasetId: new Types.ObjectId(dataset._id)
        })
      ]
    });
  });
};

describe('sync collection audit', () => {
  beforeEach(() => {
    vi.spyOn(webFetch, 'urlsFetch').mockResolvedValue([
      { url: rawLink, title: collectionName, content: rawText, selector: 'main' }
    ]);
  });

  afterEach(() => vi.restoreAllMocks());

  it('records one attempt when the content is unchanged', async () => {
    const context = await fixture();
    const response = await Call(handler, {
      auth: context.owner,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.code).toBe(200);
    expect(response.data).toBe(DatasetCollectionSyncResultEnum.sameRaw);
    expect(webFetch.urlsFetch).toHaveBeenCalledWith({ urlList: [rawLink], selector: 'main' });
    await expectSyncAudit(context);
  });

  it('system root syncs across team boundaries and audits the resource team with the actual actor', async () => {
    const context = await fixture();
    const root = await getRootUser();
    expect(root.teamId).not.toBe(String(context.collection.teamId));

    const response = await Call(handler, {
      auth: root,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.code).toBe(200);
    expect(response.data).toBe(DatasetCollectionSyncResultEnum.sameRaw);
    await vi.waitFor(async () => {
      const logs = await findTeamAuditDocs({
        event: DatasetAuditEventEnum.DATASET_COLLECTION_SYNC
      });
      expect(logs).toHaveLength(1);
      expect(String(logs[0].teamId)).toBe(String(context.collection.teamId));
      expect(String(logs[0].tmbId)).toBe(root.tmbId);
      expect(logs[0]).toMatchObject({
        resources: [
          expect.objectContaining({
            type: 'collection',
            id: String(context.collection._id),
            name: collectionName,
            datasetId: new Types.ObjectId(context.dataset._id)
          })
        ]
      });
    });
    expect(await countTeamAuditDocs({ teamId: root.teamId })).toBe(0);
  });

  it.each([
    { content: 'Updated body', hasChunks: true },
    { content: ' \n ', hasChunks: false }
  ])(
    'preserves the audit snapshot, forwards rebuild tx for tags, and enqueues only when changed content yields chunks ($hasChunks)',
    async ({ content, hasChunks }) => {
      const context = await fixture();
      const createdTag = await injectRepo(DatasetCollectionTagV2RepoToken).create({
        teamId: String(context.owner.teamId),
        datasetId: String(context.dataset._id),
        tag: 'sync-tag'
      });
      await injectRepo(DatasetCollectionRepoToken).setTagsById({
        id: String(context.collection._id),
        teamId: String(context.owner.teamId),
        tags: [String(createdTag._id)]
      });

      vi.mocked(webFetch.urlsFetch).mockResolvedValue([
        { url: rawLink, title: 'Updated collection', content, selector: 'main' }
      ]);
      const enqueue = vi
        .spyOn(trainingRuntime, 'enqueueDatasetTrainingBatch')
        .mockResolvedValue(undefined);

      const tagReadCalls: Array<{
        datasetId: string;
        ids: readonly string[];
        tx?: unknown;
        useReadReplica?: boolean;
      }> = [];
      const response = await withDatasetCollectionTagV2RepoOverride({
        method: 'findNamesByDatasetAndIds',
        override: (params, original) => {
          tagReadCalls.push(params);
          return original(params);
        },
        run: () =>
          Call(handler, {
            auth: context.owner,
            body: { collectionId: String(context.collection._id) }
          })
      });

      expect(response.code).toBe(200);
      expect(response.data).toBe(DatasetCollectionSyncResultEnum.success);
      expect(tagReadCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of tagReadCalls) {
        expect(call).toEqual({
          datasetId: String(context.dataset._id),
          ids: [String(createdTag._id)],
          tx: expect.objectContaining({ dialect: 'mongo' }),
          useReadReplica: false
        });
      }
      expect(
        await injectRepo(DatasetCollectionRepoToken).findById({ id: context.collection._id })
      ).toBeNull();
      const replacements = await injectRepo(DatasetCollectionRepoToken).listByDataset({
        teamId: String(context.owner.teamId),
        datasetId: context.dataset._id
      });
      expect(replacements).toHaveLength(1);
      const replacement = replacements[0];
      expect(replacement).toMatchObject({
        name: 'Updated collection',
        hashRawText: hashStr(content),
        tags: [expect.objectContaining({ value: ['sync-tag'] })]
      });
      expect(Boolean(replacement.training)).toBe(hasChunks);
      expect(enqueue.mock.calls).toEqual(
        hasChunks
          ? [[{ teamId: context.owner.teamId, collectionIds: [String(replacement._id)] }]]
          : []
      );
      await expectSyncAudit(context);
    }
  );

  it('records an attempt when a failed fetch returns empty content and preserves the error', async () => {
    const context = await fixture();
    // urlsFetch 在超时或 HTTP 404 时返回空正文，真实读取服务随后抛出业务错误。
    vi.mocked(webFetch.urlsFetch).mockResolvedValue([
      { url: rawLink, title: '', content: '', selector: '' }
    ]);
    const response = await Call(handler, {
      auth: context.owner,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.code).not.toBe(200);
    expect(response.error).toBe('Can not fetch content from link');
    expect(
      await injectRepo(DatasetCollectionRepoToken).findById({ id: context.collection._id })
    ).toMatchObject({
      name: collectionName,
      hashRawText: hashStr(rawText)
    });
    await expectSyncAudit(context);
  });

  it('records an attempt when the fetch rejects and propagates the original exception', async () => {
    const context = await fixture();
    const error = new Error('Fetch transport failed');
    vi.mocked(webFetch.urlsFetch).mockRejectedValue(error);
    const response = await Call(handler, {
      auth: context.owner,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.code).not.toBe(200);
    expect(response.error).toBe(error);
    await expectSyncAudit(context);
  });

  it('does not fetch or audit when the member only has read permission', async () => {
    const context = await fixture();
    await insertResourcePermissionDocs([
      {
        teamId: context.owner.teamId,
        tmbId: context.member.tmbId,
        resourceType: PerResourceTypeEnum.dataset,
        resourceId: context.dataset._id,
        permission: ReadRoleVal
      },
      {
        teamId: context.owner.teamId,
        tmbId: context.member.tmbId,
        resourceType: PerResourceTypeEnum.collection,
        resourceId: context.collection._id,
        permission: ReadRoleVal
      }
    ]);
    const response = await Call(handler, {
      auth: context.member,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.error).toBe(DatasetErrEnum.unAuthDatasetCollection);
    expect(webFetch.urlsFetch).not.toHaveBeenCalled();
    expect(await countTeamAuditDocs({ teamId: context.owner.teamId })).toBe(0);
  });

  it('does not audit unsupported collection types', async () => {
    const context = await fixture(DatasetCollectionTypeEnum.virtual);
    const response = await Call(handler, {
      auth: context.owner,
      body: { collectionId: String(context.collection._id) }
    });

    expect(response.error).toBe(DatasetErrEnum.notSupportSync);
    expect(webFetch.urlsFetch).not.toHaveBeenCalled();
    expect(await countTeamAuditDocs({ teamId: context.owner.teamId })).toBe(0);
  });

  it('rejects invalid input before fetching or auditing', async () => {
    const context = await fixture();
    const response = await Call(handler, {
      auth: context.owner,
      body: { collectionId: 'invalid-id' }
    });

    expect(response.code).not.toBe(200);
    expect(webFetch.urlsFetch).not.toHaveBeenCalled();
    expect(await countTeamAuditDocs({ teamId: context.owner.teamId })).toBe(0);
  });
});

/** 建一个带指定 apiDatasetServer 的知识库 + 直属于它的 collection。 */
const createDatasetAndCollection = async ({
  apiFileId,
  apiDatasetServer
}: {
  apiFileId?: string;
  apiDatasetServer?: CreateDatasetWriteInput['apiDatasetServer'];
}) => {
  const users = await getFakeUsers(1);
  const dataset = await injectRepo(DatasetRepoToken).create({
    data: {
      name: 'sync-dataset',
      type: DatasetTypeEnum.dataset,
      teamId: String(users.owner.teamId),
      tmbId: String(users.owner.tmbId),
      vectorModelId: 'test-model',
      apiDatasetServer
    }
  });
  const [collection] = await injectRepo(DatasetCollectionRepoToken).createMany({
    items: [
      {
        name: 'sync-collection',
        nameSortKey: buildDatasetCollectionNameSortKey('sync-collection'),
        type: apiFileId ? DatasetCollectionTypeEnum.apiFile : DatasetCollectionTypeEnum.link,
        teamId: String(users.owner.teamId),
        tmbId: String(users.owner.tmbId),
        datasetId: dataset._id,
        apiFileId
      }
    ]
  });

  return { users, dataset, collection };
};

describe('collection sync permission enqueue', () => {
  let mockEnqueue: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.spyOn(collectionUtils, 'syncCollection').mockResolvedValue(
      DatasetCollectionSyncResultEnum.success
    );
    mockEnqueue = vi
      .spyOn(datasetPermissionSync, 'enqueueDatasetPermissionSync')
      .mockResolvedValue(undefined);
  });

  afterEach(() => vi.restoreAllMocks());

  it('enqueues a targeted permission sync for an api file when permission sync is on', async () => {
    const { users, dataset, collection } = await createDatasetAndCollection({
      apiFileId: 'file-1',
      apiDatasetServer: { permissionSync: true, apiServer: { baseUrl: 'https://example.com' } }
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).toBe(200);
    // 根 = 该文件当前的 collection 行；入队失败不影响内容同步结果
    expect(mockEnqueue).toHaveBeenCalledWith({
      datasetId: String(dataset._id),
      collectionIds: [String(collection._id)]
    });
  });

  it('does not enqueue when permission sync is off', async () => {
    const { users, collection } = await createDatasetAndCollection({
      apiFileId: 'file-1',
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).toBe(200);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it('does not enqueue for a link collection without an external source', async () => {
    const { users, collection } = await createDatasetAndCollection({
      apiDatasetServer: { permissionSync: true, apiServer: { baseUrl: 'https://example.com' } }
    });

    const res = await Call(handler, {
      auth: users.owner,
      body: { collectionId: String(collection._id) }
    });

    expect(res.code).toBe(200);
    expect(mockEnqueue).not.toHaveBeenCalled();
  });
});
