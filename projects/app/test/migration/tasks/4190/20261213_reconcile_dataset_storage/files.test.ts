import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVitestStorageMock } from '@fastgpt-sdk/storage';
import { SystemMigrationResultDataSchema } from '@fastgpt/global/migration/schema';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { encodeS3ObjectKey } from '@fastgpt/service/common/s3/keySanitizer';
import { createOpaqueS3FileKey } from '@fastgpt/service/common/s3/opaqueKey';
import { createChunkImageKey } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import { reconcileFiles } from '@/migration/tasks/4190/20261213_reconcile_dataset_storage/files';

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
const old = new Date(Date.now() - 48 * 3600_000);
const put = (keys: string[], bucket = storage, lastModified = old) => {
  for (const key of keys) bucket.__putObject(key, { body: Buffer.from('test'), lastModified });
};
const inspect = (assertActive: () => Promise<void> = vi.fn()) =>
  reconcileFiles(
    {
      assertActive,
      signal: new AbortController().signal,
      reportProgress: vi.fn()
    },
    Date.now()
  );

beforeEach(async () => {
  vi.stubGlobal('s3BucketMap', {
    [S3Buckets.private]: { client: storage },
    [S3Buckets.public]: { client: publicStorage }
  });
  await db('datasets').insertOne({ _id: datasetId, teamId });
});
afterEach(() => {
  vi.clearAllMocks();
  storage.__reset();
  publicStorage.__reset();
  vi.unstubAllGlobals();
});

describe('file reconciliation', () => {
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
      deletedFiles: 2,
      keptFiles: 0,
      examples: String(datasetId)
    });
    expect(storage.__objects.size).toBe(6);
    expect(storage.__objects.has(stale)).toBe(false);
    expect(storage.__objects.has(source.parsedPrefix + '/1.png')).toBe(true);
    expect(storage.__objects.has(`${prefix}/unknown/future/key`)).toBe(true);
    expect(storage.deleteObjectsByPrefix).not.toHaveBeenCalled();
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
    expect(await inspect()).toMatchObject({
      files: 8,
      candidates: 2,
      missingImage: 2,
      deletedFiles: 2
    });
  });

  it('checks chat existence across both buckets, ignoring message and UID while respecting source and legacy app scopes', async () => {
    const app = oid();
    const otherApp = oid();
    await db('chats').insertMany([
      { teamId, appId: app, chatId: 'kept' },
      { teamId, appId: String(app), chatId: 'legacy/file' },
      { teamId, appId: app, sourceType: 'app', chatId: 'a/b', deleteTime: new Date() },
      { teamId, appId: otherApp, sourceType: 'workflowBuilder', chatId: 'kept' }
    ]);
    put([
      `chat/${app}/user1/kept/old.txt`,
      `chat/${app}/user1/legacy/file/old.txt`,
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
    expect(result).toMatchObject({ files: 10, candidates: 4, missingChat: 4, deletedFiles: 4 });
    expect(result.chatExamples.split(', ')).toEqual(
      expect.arrayContaining([
        `app/${otherApp}/kept`,
        `workflowBuilder/${app}/kept`,
        `app/${app}/gone`
      ])
    );
    expect(result.chatExamples.split(', ')).toHaveLength(3);
    expect(JSON.stringify(result)).not.toMatch(/user1|secret.pdf/);
    expect(storage.__objects.has(`chat/${app}/user1/legacy/file/old.txt`)).toBe(true);
    expect(publicStorage.__objects.size).toBe(1);
    expect(publicStorage.__objects.has(`chat/app/${app}/user1/kept/parsed/old/png`)).toBe(true);
    expect(storage.__objects.has(`chat/app/${app}/user3/a%2Fb/file/2`)).toBe(true);
    expect(await inspect()).toMatchObject({ candidates: 0, deletedFiles: 0 });
  });

  it('preserves chat IDs encoded after joining legacy path segments without protecting other sources', async () => {
    const appId = oid();
    const chatId = 'sales team/file';
    const key = encodeS3ObjectKey(`chat/app/${appId}/user/${chatId}/report.pdf`);
    const legacy = encodeS3ObjectKey(`chat/${appId}/user/${chatId}/report.pdf`);
    const orphan = key.replace('/app/', '/workflowBuilder/');
    await db('chats').insertMany([
      { teamId, appId, chatId },
      { teamId, appId, chatId: 'anchor' }
    ]);
    put([key, legacy, orphan, `chat/app/${appId}/user/anchor/live.pdf`]);

    expect(await inspect()).toMatchObject({ files: 4, missingChat: 1, deletedFiles: 1 });
    expect(storage.__objects.has(key)).toBe(true);
    expect(storage.__objects.has(legacy)).toBe(true);
    expect(storage.__objects.has(orphan)).toBe(false);
  });

  it('checks every possible legacy UID boundary within the same source before deleting attachments', async () => {
    const appId = oid();
    const active = `chat/app/${appId}/org/member/file/report.pdf`;
    const encoded = encodeS3ObjectKey(`chat/${appId}/org/member/sales team/notes/report.pdf`);
    const orphan = active.replace('/member/file/', '/member/unused-parsed/');
    await db('chats').insertMany(
      ['file', 'sales team/notes', 'anchor'].map((chatId) => ({ teamId, appId, chatId }))
    );
    put([active, encoded, orphan, `chat/app/${appId}/u/anchor/ok.pdf`]);
    expect(await inspect()).toMatchObject({ missingChat: 1, deletedFiles: 1 });
    expect(storage.__objects.has(active)).toBe(true);
    expect(storage.__objects.has(encoded)).toBe(true);
    expect(storage.__objects.has(orphan)).toBe(false);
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
    const active = `chat/app/${app}/user/live/ok.pdf`;
    await db('chats').insertOne({ teamId, appId: new Types.ObjectId(app), chatId: 'live' });
    put([uploading, removed, sameKey, `chat/app/${app}/user/chat10/other.pdf`, active]);
    put([sameKey, active], publicStorage);
    expect(await inspect()).toMatchObject({
      files: 7,
      deletedFiles: 2,
      candidates: 2,
      missingChat: 2,
      missingImage: 0,
      missingSource: 0
    });
    expect(storage.__objects.has(sameKey)).toBe(true);
    expect(publicStorage.__objects.has(sameKey)).toBe(false);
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
    expect(result).toMatchObject({ missingChat: 1001, keptFiles: 1001, deletedFiles: 0 });
    expect(storage.deleteObjectsByMultiKeys).not.toHaveBeenCalled();
    expect(result.chatExamples.split(', ')).toHaveLength(5);
    expect(JSON.stringify(SystemMigrationResultDataSchema.parse(result))).not.toContain('private');
  });

  it('only deletes old managed keys and leaves a shared parsed directory and unrelated scopes intact', async () => {
    const gone = `dataset/${oid()}`;
    const current = `${prefix}/shared.pdf`;
    const stale = `${prefix}/shared.doc`;
    const parsed = `${prefix}/shared-parsed/page.png`;
    const another = `${gone}/orphan.pdf`;
    const unknown = `${gone}/other-system/key`;
    const noDate = `${prefix}/undated.txt`;
    const recent = `${prefix}/fresh.pdf`;
    const chat = `chat/app/${oid()}/u/absent/old.txt`;
    await db('dataset_collections').insertOne({ ...scope, fileId: current });
    const legacyId = String(oid());
    const legacyFile = `dataset/${legacyId}/kept.pdf`;
    await connectionMongo.connection
      .collection<{ _id: string; teamId: Types.ObjectId }>('datasets')
      .insertOne({ _id: legacyId, teamId });
    put([current, stale, parsed, another, unknown, chat, legacyFile]);
    put([recent], storage, new Date());
    storage.__putObject(noDate, { body: Buffer.from('legacy') });
    await db('s3_download_aliases').insertOne({
      bucketName: S3Buckets.private,
      objectKey: stale,
      aliasId: 'stale-alias',
      aliasKey: 'stale-alias',
      purgeAt: new Date(Date.now() + 3600_000)
    });
    const result = await inspect();
    expect(result).toMatchObject({ files: 8, candidates: 6, deletedFiles: 2, keptFiles: 4 });
    expect([...storage.__objects.keys()].sort()).toEqual(
      [current, parsed, unknown, recent, noDate, chat, legacyFile].sort()
    );
    expect(await db('s3_download_aliases').findOne({ objectKey: stale })).toBeNull();
    expect(storage.deleteObjectsByPrefix).not.toHaveBeenCalled();
  });

  it('checks dataset references twice per page for 500 eligible files', async () => {
    const live = prefix + '/live.pdf';
    const stale = Array.from({ length: 500 }, (_, i) => prefix + '/file/orphan' + i + '.pdf');
    await db('dataset_collections').insertOne({ ...scope, fileId: live });
    put([live, ...stale]);
    const find = vi.spyOn(db('dataset_datas'), 'find');
    try {
      expect(await inspect()).toMatchObject({ files: 501, candidates: 500, deletedFiles: 500 });
      expect(find).toHaveBeenCalledTimes(2);
      expect([...storage.__objects.keys()]).toEqual([live]);
    } finally {
      find.mockRestore();
    }
  });

  it('rechecks references and TTLs on the primary after scanning and before deletion', async () => {
    const [live, claimed, uploading] = [image(), image(), image()];
    put([live, claimed, uploading]);
    await db('dataset_datas').insertOne({ ...scope, imageId: live });
    let checks = 0;
    const result = await inspect(async () => {
      // 第三次租约检查进入首批补删，此时第一页的引用快照已过期。
      if (++checks !== 3) return;
      await db('dataset_datas').insertOne({ ...scope, imageId: claimed });
      await db('s3_ttls').insertOne({
        bucketName: S3Buckets.private,
        minioKey: uploading,
        expiredTime: new Date()
      });
    });
    expect(result).toMatchObject({ candidates: 2, keptFiles: 2, deletedFiles: 0 });
    expect(storage.deleteObjectsByMultiKeys).not.toHaveBeenCalled();
  });

  it('stops on a partial failure and only retries surviving objects', async () => {
    const appId = oid();
    const dir = `chat/app/${appId}/u/`;
    const live = dir + 'live/a.txt';
    const one = dir + 'lost/a.txt';
    const two = dir + 'lost/b.txt';
    await db('chats').insertOne({ teamId, appId, chatId: 'live' });
    put([live, one, two]);
    vi.mocked(storage.deleteObjectsByMultiKeys).mockImplementationOnce(async () => {
      storage.__objects.delete(one);
      return { bucket: S3Buckets.private, keys: [two] };
    });
    await expect(inspect()).rejects.toThrow('Incomplete object deletion');
    expect(await inspect()).toMatchObject({ files: 2, deletedFiles: 1, missingChat: 1 });
    expect(storage.deleteObjectsByMultiKeys).toHaveBeenLastCalledWith({ keys: [two] });
    expect([...storage.__objects.keys()]).toEqual([live]);
  });
});
