import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', '');
});
import { Types } from 'mongoose';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { imageBaseUrl } from '@fastgpt/global/common/file/image/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  readMongoImg,
  removeImageByPath,
  delImgByRelatedId,
  prepareS3AvatarCopy,
  copyLegacyMongoAvatar
} from '@fastgpt/service/common/file/image/controller';

const teamId = createEntityId();

describe('readMongoImg', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('should read an existing image by id', async () => {
    const binary = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const image = await imageRepo.create({
      data: {
        teamId,
        binary,
        metadata: { mime: 'image/jpeg' }
      }
    });

    const result = await readMongoImg({ id: image._id });
    expect(result.mime).toBe('image/jpeg');
    expect(Buffer.isBuffer(result.binary)).toBe(true);
    expect(result.binary.equals(binary)).toBe(true);
  });

  it('should strip file extension from id', async () => {
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const image = await imageRepo.create({
      data: {
        teamId,
        binary,
        metadata: { mime: 'image/png' }
      }
    });

    const result = await readMongoImg({ id: `${image._id}.png` });
    expect(result.mime).toBe('image/png');
  });

  it('should reject when image not found or id is invalid', async () => {
    const fakeId = createEntityId();
    await expect(readMongoImg({ id: fakeId })).rejects.toThrow('Image not found');
    await expect(readMongoImg({ id: 'not-a-valid-entity-id' })).rejects.toThrow('Image not found');
  });

  it('should guess mime type when metadata.mime is missing', async () => {
    const jpegBinary = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const image = await imageRepo.create({
      data: {
        teamId,
        binary: jpegBinary,
        metadata: {}
      }
    });

    const result = await readMongoImg({ id: image._id });
    expect(result.mime).toBe('image/jpeg');
  });
});

describe('removeImageByPath', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('should return undefined for empty path', async () => {
    const result = removeImageByPath('');
    expect(result).toBeUndefined();
  });

  it('should return undefined for undefined path', async () => {
    const result = removeImageByPath(undefined);
    expect(result).toBeUndefined();
  });

  it('should return undefined when name is empty', async () => {
    const result = removeImageByPath('/some/path/');
    expect(result).toBeUndefined();
  });

  it('should return undefined when id part is empty', async () => {
    const result = removeImageByPath('/some/path/.png');
    expect(result).toBeUndefined();
  });

  it('should delete image from MongoDB when id is valid ObjectId', async () => {
    const binary = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const image = await imageRepo.create({
      data: {
        teamId,
        binary,
        metadata: { mime: 'image/jpeg' }
      }
    });

    await removeImageByPath(`/api/system/img/${image._id}.jpeg`);

    const found = await imageRepo.findById({ id: image._id });
    expect(found).toBeNull();
  });
});

describe('delImgByRelatedId', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('should return early when relateIds is empty', async () => {
    const result = await delImgByRelatedId({
      teamId,
      relateIds: []
    });
    expect(result).toBeUndefined();
  });

  it('should delete images by relatedId', async () => {
    const relatedId = 'related-123';
    const [img1, img2, img3] = await Promise.all([
      imageRepo.create({
        data: {
          teamId,
          binary: Buffer.from([0xff]),
          metadata: { mime: 'image/jpeg', relatedId }
        }
      }),
      imageRepo.create({
        data: {
          teamId,
          binary: Buffer.from([0xff]),
          metadata: { mime: 'image/png', relatedId }
        }
      }),
      imageRepo.create({
        data: {
          teamId,
          binary: Buffer.from([0xff]),
          metadata: { mime: 'image/gif', relatedId: 'other' }
        }
      })
    ]);

    await delImgByRelatedId({
      teamId,
      relateIds: [relatedId]
    });

    expect(await imageRepo.findById({ id: img1._id })).toBeNull();
    expect(await imageRepo.findById({ id: img2._id })).toBeNull();
    const remaining = await imageRepo.findById({ id: img3._id });
    expect(remaining?.metadata?.relatedId).toBe('other');
  });
});

describe('prepareS3AvatarCopy', () => {
  it('should return undefined for empty imageUrl', async () => {
    const result = await prepareS3AvatarCopy({
      teamId,
      imageUrl: ''
    });
    expect(result).toBeUndefined();
  });

  it('should delegate managed S3 avatar URLs to S3AvatarSource while passing through non-S3 URLs untouched', async () => {
    const s3AvatarUrl = `${imageBaseUrl}avatar/${teamId}/demo.png`;
    const copiedS3Url = await prepareS3AvatarCopy({
      teamId,
      imageUrl: s3AvatarUrl,
      temporary: false
    });
    expect(copiedS3Url).toBe('http://localhost:9000/mock-bucket/mock-avatar');

    const builtInAvatarUrl = '/imgs/avatar/user.svg';
    expect(
      await prepareS3AvatarCopy({
        teamId,
        imageUrl: builtInAvatarUrl
      })
    ).toBe(builtInAvatarUrl);

    const externalUrl = 'https://example.com/some-image.png';
    expect(
      await prepareS3AvatarCopy({
        teamId,
        imageUrl: externalUrl
      })
    ).toBe(externalUrl);

    const legacyMongoUrl = `${imageBaseUrl}${createEntityId()}.jpeg`;
    expect(
      await prepareS3AvatarCopy({
        teamId,
        imageUrl: legacyMongoUrl
      })
    ).toBe(legacyMongoUrl);
  });
});

describe('copyLegacyMongoAvatar', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('should return undefined for empty imageUrl', async () => {
    const result = await copyLegacyMongoAvatar({
      teamId,
      imageUrl: ''
    });
    expect(result).toBeUndefined();
  });

  it('should copy a MongoDB image and return new URL', async () => {
    const binary = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const image = await imageRepo.create({
      data: {
        teamId,
        binary,
        metadata: { mime: 'image/jpeg' }
      }
    });

    const imageUrl = `${imageBaseUrl}${image._id}.jpeg`;
    const result = await copyLegacyMongoAvatar({
      teamId,
      imageUrl
    });

    expect(result).toContain(imageBaseUrl);
    expect(result).not.toBe(imageUrl);

    const copiedId = result!.split('/').pop()!.split('.')[0]!;
    const copied = await imageRepo.findById({ id: copiedId, teamId });
    expect(copied).not.toBeNull();
    expect(copied?.binary.equals(binary)).toBe(true);
  });

  it('should not copy an image owned by another team', async () => {
    const otherTeamId = createEntityId();
    const image = await imageRepo.create({
      data: {
        teamId: otherTeamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg' }
      }
    });

    const imageUrl = `${imageBaseUrl}${image._id}.jpeg`;
    const result = await copyLegacyMongoAvatar({
      teamId,
      imageUrl
    });
    expect(result).toBe(imageUrl);
    await imageRepo.deleteByTeam({ teamId: otherTeamId });
  });

  it('should return original URL when MongoDB image not found', async () => {
    const fakeId = createEntityId();
    const imageUrl = `${imageBaseUrl}${fakeId}.jpeg`;

    const result = await copyLegacyMongoAvatar({
      teamId,
      imageUrl
    });

    expect(result).toBe(imageUrl);
  });

  it('should pass through non-ObjectId, managed S3, and built-in static URLs untouched', async () => {
    for (const url of [
      'https://example.com/some-image.png',
      `${imageBaseUrl}avatar/${teamId}/demo.png`,
      '/imgs/avatar/user.svg'
    ]) {
      expect(await copyLegacyMongoAvatar({ teamId, imageUrl: url })).toBe(url);
    }
  });
});

describe('image controller session bridging & transactions', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('reads and copies legacy images with non-string metadata.relatedId losslessly', async () => {
    const legacyId = new Types.ObjectId();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const collection = connectionMongo.connection.db!.collection('images');

    await collection.insertOne({
      _id: legacyId,
      teamId: new Types.ObjectId(teamId),
      binary: pngBytes,
      createTime: new Date(),
      metadata: {
        mime: 'image/png',
        relatedId: 12345
      }
    });

    const loaded = await readMongoImg({ id: `${legacyId.toHexString()}.png` });
    expect(loaded.mime).toBe('image/png');
    expect(loaded.binary.equals(pngBytes)).toBe(true);

    const legacyUrl = `${imageBaseUrl}${legacyId.toHexString()}.png`;
    const copiedUrl = await copyLegacyMongoAvatar({
      teamId,
      imageUrl: legacyUrl
    });
    expect(copiedUrl).toContain(imageBaseUrl);
    expect(copiedUrl).not.toBe(legacyUrl);

    const copiedId = copiedUrl!.split('/').pop()!.split('.')[0]!;
    const rawCopied = await collection.findOne({ _id: new Types.ObjectId(copiedId) });
    expect(rawCopied?.metadata).toEqual({
      mime: 'image/png',
      relatedId: 12345
    });
  });

  it('reads legacy images without teamId (missing or null) via readMongoImg while keeping copyLegacyMongoAvatar tenant-isolated', async () => {
    const missingTeamId = new Types.ObjectId();
    const nullTeamId = new Types.ObjectId();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const collection = connectionMongo.connection.db!.collection('images');

    try {
      await collection.insertMany([
        {
          _id: missingTeamId,
          userId: new Types.ObjectId(),
          binary: pngBytes,
          createTime: new Date(),
          metadata: { mime: 'image/png' }
        },
        {
          _id: nullTeamId,
          teamId: null,
          binary: jpegBytes,
          createTime: new Date()
        }
      ]);

      const loadedMissing = await readMongoImg({ id: `${missingTeamId.toHexString()}.png` });
      expect(loadedMissing.mime).toBe('image/png');
      expect(loadedMissing.binary.equals(pngBytes)).toBe(true);

      const loadedNull = await readMongoImg({ id: nullTeamId.toHexString() });
      expect(loadedNull.mime).toBe('image/jpeg');
      expect(loadedNull.binary.equals(jpegBytes)).toBe(true);

      // 无 teamId 的历史记录在带 teamId 的复制链路中必须保持租户隔离，不被命中或复制
      const legacyUrl = `${imageBaseUrl}${missingTeamId.toHexString()}.png`;
      expect(await copyLegacyMongoAvatar({ teamId, imageUrl: legacyUrl })).toBe(legacyUrl);
      expect(await collection.countDocuments({ teamId: new Types.ObjectId(teamId) })).toBe(0);
    } finally {
      await collection.deleteMany({ _id: { $in: [missingTeamId, nullTeamId] } });
    }
  });

  it('commits and rolls back copyLegacyMongoAvatar, removeImageByPath, and delImgByRelatedId inside runInTransaction', async () => {
    const source = await imageRepo.create({
      data: {
        teamId,
        binary: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        metadata: { mime: 'image/png', relatedId: 'rel-tx-keep' }
      }
    });
    const toDelete = await imageRepo.create({
      data: {
        teamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg', relatedId: 'rel-tx-del' }
      }
    });

    const sourceUrl = `${imageBaseUrl}${source._id}.png`;
    let committedCopiedUrl: string | undefined;

    // 1. 回滚分支：真实副本集事务异常时，拷贝与删除均完整回滚
    await expect(
      runInTransaction(async (tx) => {
        const copiedUrl = await copyLegacyMongoAvatar({
          teamId,
          imageUrl: sourceUrl,
          tx
        });
        expect(copiedUrl).not.toBe(sourceUrl);
        await removeImageByPath(sourceUrl, tx);
        await delImgByRelatedId({ teamId, relateIds: ['rel-tx-del'], tx });
        throw new Error('abort image tx');
      })
    ).rejects.toThrow('abort image tx');

    expect((await imageRepo.findById({ id: source._id }))?._id).toBe(source._id);
    expect((await imageRepo.findById({ id: toDelete._id }))?._id).toBe(toDelete._id);

    // 2. 提交分支：拷贝持久化，原图与关联图成功删除
    await runInTransaction(async (tx) => {
      committedCopiedUrl = await copyLegacyMongoAvatar({
        teamId,
        imageUrl: sourceUrl,
        tx
      });
      await removeImageByPath(sourceUrl, tx);
      await delImgByRelatedId({ teamId, relateIds: ['rel-tx-del'], tx });
    });

    const copiedId = committedCopiedUrl!.split('/').pop()!.split('.')[0]!;
    expect((await imageRepo.findById({ id: copiedId }))?.teamId).toBe(teamId);
    expect(await imageRepo.findById({ id: source._id })).toBeNull();
    expect(await imageRepo.findById({ id: toDelete._id })).toBeNull();
  });

  it('executes copyLegacyMongoAvatar, removeImageByPath, and delImgByRelatedId directly without an explicit transaction', async () => {
    const source = await imageRepo.create({
      data: {
        teamId,
        binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        metadata: { mime: 'image/jpeg', relatedId: 'ordinary-session-rel' }
      }
    });
    const copiedUrl = await copyLegacyMongoAvatar({
      teamId,
      imageUrl: `${imageBaseUrl}${source._id}.jpeg`
    });
    expect(copiedUrl).toContain(imageBaseUrl);

    const copiedId = copiedUrl!.split('/').pop()!.split('.')[0]!;
    expect(await imageRepo.findById({ id: copiedId })).not.toBeNull();

    await removeImageByPath(copiedUrl);
    expect(await imageRepo.findById({ id: copiedId })).toBeNull();

    await delImgByRelatedId({ teamId, relateIds: ['ordinary-session-rel'] });
    expect(await imageRepo.findById({ id: source._id })).toBeNull();
  });
});
