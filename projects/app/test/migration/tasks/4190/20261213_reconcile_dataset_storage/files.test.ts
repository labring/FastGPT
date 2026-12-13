import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { SystemMigrationResultDataSchema } from '@fastgpt/global/migration/schema';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { createOpaqueS3FileKey } from '@fastgpt/service/common/s3/opaqueKey';
import { createChunkImageKey } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import { inspectFiles } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/files';

const oid = () => new Types.ObjectId();
const db = (name: string) => connectionMongo.connection.collection(name);
const teamId = oid();
const datasetId = oid();
const collectionId = oid();
const prefixId = String(oid());
const scope = { teamId, datasetId, collectionId };
const prefix = `dataset/${datasetId}`;
const image = () =>
  createChunkImageKey({
    datasetId: String(datasetId),
    chunkImagePrefixId: prefixId,
    filename: 'image.png'
  });
const storage = createVitestStorageMock({ vi, bucketName: S3Buckets.private });
const publicStorage = createVitestStorageMock({ vi, bucketName: S3Buckets.public });
const put = (keys: string[], bucket = storage) => {
  for (const key of keys) bucket.__putObject(key, { body: Buffer.from('test') });
};
const inspect = () =>
  inspectFiles({
    assertActive: vi.fn(),
    signal: new AbortController().signal,
    reportProgress: vi.fn()
  });

beforeEach(async () => {
  vi.stubGlobal('s3BucketMap', {
    [S3Buckets.private]: { client: storage },
    [S3Buckets.public]: { client: publicStorage }
  });
  await db('datasets').insertOne({ _id: datasetId, teamId });
});
afterEach(() => {
  storage.__reset();
  publicStorage.__reset();
  vi.unstubAllGlobals();
});

describe('read-only file reconciliation', () => {
  it('protects shared files, legacy names, derived objects and standalone images within their dataset', async () => {
    const source = createOpaqueS3FileKey({
      prefix: ['dataset', String(datasetId)],
      filename: 'private.pdf'
    });
    const legacy = `${prefix}/hello world.pdf`;
    const main = `${prefix}/main.png`;
    const stale = `${prefix}/stale.pdf`;
    await db('dataset_collections').insertMany([
      { teamId, datasetId, fileId: source.objectKey },
      { teamId, datasetId, fileId: source.objectKey },
      { teamId, datasetId, fileId: legacy.replace(' ', '%20') },
      { teamId, datasetId: oid(), fileId: stale }
    ]);
    await db('dataset_datas').insertOne({ ...scope, imageId: main });
    put([
      source.objectKey,
      source.parsedPrefix + '/1.png',
      legacy,
      `${prefix}/hello world-parsed/2.png`,
      main,
      stale,
      `${prefix}/deleted-parsed/1.png`,
      `${prefix}/unknown/future/key`
    ]);
    expect(await inspect()).toMatchObject({
      files: 7,
      candidates: 2,
      missingSource: 1,
      missingImage: 1,
      examples: String(datasetId)
    });
    expect(storage.__objects.size).toBe(8);
  });

  it('checks actual chunk references even if the prefix is still owned, including edits, drafts and QA training', async () => {
    const [q, a, old, custom, draft, qa, unused] = Array.from({ length: 7 }, image);
    await db('dataset_collections').insertOne({
      _id: collectionId,
      teamId,
      datasetId,
      chunkImagePrefixId: prefixId
    });
    await db('dataset_datas').insertOne({
      ...scope,
      q: `![photo [1]](${q.replaceAll('/', '\\/')})`,
      a: `<img src="${a}" />`,
      history: [null, { q: `![old](${old})` }],
      indexes: [null, { type: 'imageEmbedding', text: custom }],
      draftIndexes: [{ text: `![draft](${draft})` }]
    });
    await db('dataset_datas').insertOne({
      ...scope,
      a: `![edited](${a})`,
      history: 'legacy',
      indexes: { text: 1 },
      draftIndexes: null
    });
    await db('dataset_qa_trainings').insertOne({ ...scope, q: `![queued](${qa})` });
    put([q, a, old, custom, draft, qa]);
    expect(await inspect()).toMatchObject({ files: 6, candidates: 0 });
    put([
      unused,
      createChunkImageKey({
        datasetId: String(datasetId),
        chunkImagePrefixId: String(oid()),
        filename: 'deleted.png'
      })
    ]);
    expect(await inspect()).toMatchObject({ files: 8, candidates: 2, missingImage: 2 });
  });

  it('checks chat existence across both buckets, ignoring message and UID while respecting source and legacy app scopes', async () => {
    const app = oid();
    const otherApp = oid();
    await db('chats').insertMany([
      { teamId, appId: app, chatId: 'kept' },
      { teamId, appId: app, sourceType: 'app', chatId: 'a/b', deleteTime: new Date() },
      { teamId, appId: otherApp, sourceType: 'workflowBuilder', chatId: 'kept' }
    ]);
    put([
      `chat/${app}/user1/kept/old.txt`,
      `chat/app/${app}/user2/kept/file/1`,
      `chat/app/${app}/user3/a%2Fb/file/2`,
      `chat/workflowBuilder/${otherApp}/user4/kept/file/3`,
      `chat/workflowBuilder/${app}/user1/kept/file/4`,
      `chat/app/${otherApp}/user1/kept/file/5`,
      'chat/unsupported/not-a-source/user/other/ignore'
    ]);
    put(
      [
        `chat/app/${app}/user1/kept/parsed/old/png`,
        `chat/${app}/user1/gone/secret.pdf`,
        `chat/app/${app}/user2/gone/file/other`
      ],
      publicStorage
    );
    const result = await inspect();
    expect(result).toMatchObject({ files: 9, candidates: 4, missingChat: 4 });
    expect(result.chatExamples.split(', ')).toEqual(
      expect.arrayContaining([
        `app/${otherApp}/kept`,
        `workflowBuilder/${app}/kept`,
        `app/${app}/gone`
      ])
    );
    expect(result.chatExamples.split(', ')).toHaveLength(3);
    expect(JSON.stringify(result)).not.toMatch(/user1|secret.pdf/);
    expect(publicStorage.__objects.size).toBe(3);
  });

  it('excludes uploads and exact deletion scopes without crossing buckets or matching similar prefixes', async () => {
    const app = String(oid());
    const queued = `chat/app/${app}/user/chat1/`;
    const uploading = `${prefix}/upload.pdf`;
    const removed = image();
    const sameKey = queued + 'file/a';
    const pending = { bucketName: S3Buckets.private, expiredTime: new Date() };
    await db('s3_ttls').insertMany([
      { ...pending, minioKey: uploading },
      { ...pending, keys: [removed] },
      { ...pending, prefixKey: queued }
    ]);
    put([uploading, removed, sameKey, `chat/app/${app}/user/chat10/other.pdf`]);
    put([sameKey], publicStorage);
    expect(await inspect()).toMatchObject({
      files: 5,
      candidates: 2,
      missingChat: 2,
      missingImage: 0,
      missingSource: 0
    });
    expect(await db('s3_ttls').countDocuments({})).toBe(3);
  });

  it('keeps per-page counts and bounded anonymous examples across more than 1000 objects', async () => {
    const app = oid();
    const names = Array.from(
      { length: 1001 },
      (_, i) => `chat/app/${app}/user/${encodeURIComponent('private id ' + i)}/file/f`
    );
    put(names);
    const result = await inspect();
    expect(result.missingChat).toBe(1001);
    expect(result.chatExamples.split(', ')).toHaveLength(5);
    expect(JSON.stringify(SystemMigrationResultDataSchema.parse(result))).not.toContain('private');
  });
});
