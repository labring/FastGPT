import { describe, expect, it, vi } from 'vitest';
import { persistChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/entity';
import { getChunkImageReferences } from '@fastgpt/service/core/dataset/data/inlineImages/utils';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import {
  getOrCreateChunkImagePrefixId,
  readChunkImagePrefixIdForRebuild
} from '@fastgpt/service/core/dataset/collection/entity';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  countDatasetDataDocs,
  findOneDatasetDataDoc,
  insertDatasetDataDoc
} from '@test/utils/datasetDataFixture';
import { injectRepo } from '@fastgpt/dal/db/container';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import {
  bridgeClientSessionToDbSession,
  mongoSessionRun
} from '@fastgpt/service/common/mongo/sessionRun';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');

const setup = async () => {
  const { root, scope } = await createDatasetCollectionFixture();
  await connectionMongo.connection
    .db!.collection('dataset_collections')
    .updateOne(
      { _id: new Types.ObjectId(scope.collectionId) },
      { $set: { chunkImagePrefixId: scope.collectionId } }
    );
  const key = `dataset/${scope.datasetId}/chunk-images/${scope.collectionId}/file/${'a'.repeat(32)}.png`;
  const record = await injectRepo(S3TtlRepoToken).create({
    bucketName: S3Buckets.private,
    minioKey: key,
    expiredTime: new Date(Date.now() + 3600000)
  });
  return { root, scope, key, record };
};

describe('persistChunkImageReferences', () => {
  it('commits data and TTL removal together without persisting a reference list', async () => {
    const { scope, key } = await setup();
    await mongoSessionRun(async (session) => {
      await insertDatasetDataDoc({ ...scope, q: `![image](${key})` }, { session });
      await persistChunkImageReferences({
        ...scope,
        data: [{ q: `![image](${key})` }],
        imageUploadKeys: [key],
        tx: bridgeClientSessionToDbSession(session)
      });
    });
    expect(
      await injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [key]
      })
    ).toEqual([]);
    expect(await findOneDatasetDataDoc({ collectionId: scope.collectionId })).not.toHaveProperty(
      'relatedImgId'
    );
  });

  it('reads a newly initialized prefix inside rebuild transactions instead of a stale snapshot', async () => {
    const { scope, collection } = await createDatasetCollectionFixture();
    expect(collection.chunkImagePrefixId).toBeUndefined();
    await getOrCreateChunkImagePrefixId(scope);
    const current = await mongoSessionRun((session) =>
      readChunkImagePrefixIdForRebuild({ ...scope, tx: bridgeClientSessionToDbSession(session) })
    );
    expect(current).toBe(scope.collectionId);
  });

  it('rolls back data and TTL removal together', async () => {
    const { scope, key } = await setup();
    await expect(
      mongoSessionRun(async (session) => {
        await insertDatasetDataDoc({ ...scope, q: `![image](${key})` }, { session });
        await persistChunkImageReferences({
          ...scope,
          data: [{ q: `![image](${key})` }],
          imageUploadKeys: [key],
          tx: bridgeClientSessionToDbSession(session)
        });
        throw new Error('rollback');
      })
    ).rejects.toThrow('rollback');
    expect(await countDatasetDataDocs({ collectionId: scope.collectionId })).toBe(0);
    expect(
      await injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [key]
      })
    ).toEqual([key]);
  });

  it('only promotes keys actually referenced by accepted content', async () => {
    const { scope, key, record } = await setup();
    await mongoSessionRun((session) =>
      persistChunkImageReferences({
        ...scope,
        data: [{ q: 'filtered image no longer present' }],
        imageUploadKeys: [key],
        tx: bridgeClientSessionToDbSession(session)
      })
    );
    expect(
      await connectionMongo.connection
        .db!.collection('s3_ttls')
        .find({ bucketName: S3Buckets.private, minioKey: key })
        .toArray()
    ).toEqual([expect.objectContaining({ _id: new Types.ObjectId(record._id) })]);
  });

  it('rejects a new upload whose temporary record is missing', async () => {
    const { scope, key, record } = await setup();
    await injectRepo(S3TtlRepoToken).deleteById({ id: record._id });
    await expect(
      mongoSessionRun((session) =>
        persistChunkImageReferences({
          ...scope,
          data: [{ q: `![image](${key})` }],
          imageUploadKeys: [key],
          tx: bridgeClientSessionToDbSession(session)
        })
      )
    ).rejects.toThrow('no longer available');
  });

  it('rejects pending uploads being reused outside their upload request', async () => {
    const { scope, key } = await setup();
    await expect(
      mongoSessionRun((session) =>
        persistChunkImageReferences({
          ...scope,
          data: [{ q: `[image](${key})` }],
          tx: bridgeClientSessionToDbSession(session)
        })
      )
    ).rejects.toThrow('not been committed');
  });

  it.each(['image', 'link', 'html', 'index', 'imageId'])(
    'rejects foreign collection ownership via %s',
    async (syntax) => {
      const { root, scope, key } = await setup();
      const { scope: other } = await createDatasetCollectionFixture({ user: root });
      const data =
        syntax === 'image'
          ? { q: `![image](${key})` }
          : syntax === 'link'
            ? { a: `[image](<${key.replace(/[./-]/g, '\\$&')}> "title")` }
            : syntax === 'html'
              ? { q: `<img src='${key}'>` }
              : syntax === 'index'
                ? { indexes: [{ text: `[image](${key})` }] }
                : { imageId: key };
      await connectionMongo.connection
        .db!.collection('dataset_collections')
        .updateOne(
          { _id: new Types.ObjectId(other.collectionId) },
          { $set: { datasetId: new Types.ObjectId(scope.datasetId) } }
        );
      await expect(
        mongoSessionRun((session) =>
          persistChunkImageReferences({
            ...other,
            datasetId: scope.datasetId,
            data: [data],
            tx: bridgeClientSessionToDbSession(session)
          })
        )
      ).rejects.toThrow('does not belong');
    }
  );

  it('deduplicates plain links and full image syntax without changing text', async () => {
    const { key } = await setup();
    const fakeKey = key.replace(/a{32}/, 'b'.repeat(32));
    const followingKey = key.replace(/a{32}/, 'c'.repeat(32));
    const escapedKey = key.replace(/[./-]/g, '\\$&');
    const text = [
      `![Figure [1]](${key})`,
      `[two](<${escapedKey}> "title")`,
      `<img alt="[fake](${fakeKey})" src='${key}'>`,
      `<img src="${key}" alt="Photo [draft"> [Source](${followingKey})`
    ].join(' ');
    expect([...getChunkImageReferences([{ q: text }, { imageId: key }])]).toEqual([
      key,
      followingKey
    ]);
  });

  it('still validates ownership for a plain link immediately following an img tag with an unclosed bracket in alt', async () => {
    const { root, scope, key } = await setup();
    const { scope: other } = await createDatasetCollectionFixture({ user: root });
    await connectionMongo.connection.db!.collection('dataset_collections').updateOne(
      { _id: new Types.ObjectId(other.collectionId) },
      {
        $set: {
          datasetId: new Types.ObjectId(scope.datasetId),
          chunkImagePrefixId: other.collectionId
        }
      }
    );
    const otherKey = `dataset/${scope.datasetId}/chunk-images/${other.collectionId}/file/${'d'.repeat(32)}.png`;
    await expect(
      mongoSessionRun((session) =>
        persistChunkImageReferences({
          ...other,
          datasetId: scope.datasetId,
          data: [{ q: `<img src="${otherKey}" alt="Photo [draft"> [Source](${key})` }],
          tx: bridgeClientSessionToDbSession(session)
        })
      )
    ).rejects.toThrow('does not belong');
  });

  it('rejects transactional commit when concurrent partial edit pushes merged q+a past 3 managed images', async () => {
    const { scope, key } = await setup();
    const existingKeys = [1, 2, 3].map((n) => key.replace(/a{32}/, String(n).repeat(32)));
    await expect(
      mongoSessionRun((session) =>
        persistChunkImageReferences({
          ...scope,
          data: [
            {
              q: `![new](${key})`,
              a: existingKeys.map((k, i) => `![e${i}](${k})`).join(' ')
            }
          ],
          imageUploadKeys: [key],
          tx: bridgeClientSessionToDbSession(session)
        })
      )
    ).rejects.toThrow('at most 3 inline images');
    expect(
      await injectRepo(S3TtlRepoToken).findPendingKeys({
        bucketName: S3Buckets.private,
        keys: [key]
      })
    ).toEqual([key]);
  });
});
