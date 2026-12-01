import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.hoisted(() => {
  vi.stubEnv('NEXT_PUBLIC_BASE_URL', '');
});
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
  copyAvatarImage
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

describe('copyAvatarImage', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('should return undefined for empty imageUrl', async () => {
    const result = await copyAvatarImage({
      teamId,
      imageUrl: '',
      temporary: false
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
    const result = await copyAvatarImage({
      teamId,
      imageUrl,
      temporary: false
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
    const result = await copyAvatarImage({
      teamId,
      imageUrl,
      temporary: false
    });
    expect(result).toBe(imageUrl);
    await imageRepo.deleteByTeam({ teamId: otherTeamId });
  });

  it('should return original URL when MongoDB image not found', async () => {
    const fakeId = createEntityId();
    const imageUrl = `${imageBaseUrl}${fakeId}.jpeg`;

    const result = await copyAvatarImage({
      teamId,
      imageUrl,
      temporary: false
    });

    expect(result).toBe(imageUrl);
  });

  it('should return original URL for non-ObjectId URLs', async () => {
    const imageUrl = 'https://example.com/some-image.png';

    const result = await copyAvatarImage({
      teamId,
      imageUrl,
      temporary: false
    });

    expect(result).toBe(imageUrl);
  });
});

describe('image controller session bridging & transactions', () => {
  const imageRepo = injectRepo(ImageRepoToken);

  beforeEach(async () => {
    await imageRepo.deleteByTeam({ teamId });
  });

  it('commits and rolls back copyAvatarImage, removeImageByPath, and delImgByRelatedId inside real ClientSession transactions and prefers explicit tx', async () => {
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
    const activeSession = await connectionMongo.startSession();
    let committedCopiedUrl: string | undefined;

    try {
      // 1. 回滚分支：真实副本集事务异常时，拷贝与删除均完整回滚
      await expect(
        activeSession.withTransaction(async () => {
          expect(activeSession.inTransaction()).toBe(true);
          const copiedUrl = await copyAvatarImage({
            teamId,
            imageUrl: sourceUrl,
            temporary: false,
            session: activeSession
          });
          expect(copiedUrl).not.toBe(sourceUrl);
          await removeImageByPath(sourceUrl, activeSession);
          await delImgByRelatedId({ teamId, relateIds: ['rel-tx-del'], session: activeSession });
          throw new Error('abort image tx');
        })
      ).rejects.toThrow('abort image tx');

      expect((await imageRepo.findById({ id: source._id }))?._id).toBe(source._id);
      expect((await imageRepo.findById({ id: toDelete._id }))?._id).toBe(toDelete._id);

      // 2. 提交分支：拷贝持久化，原图与关联图成功删除
      await activeSession.withTransaction(async () => {
        committedCopiedUrl = await copyAvatarImage({
          teamId,
          imageUrl: sourceUrl,
          temporary: false,
          session: activeSession
        });
        await removeImageByPath(sourceUrl, activeSession);
        await delImgByRelatedId({ teamId, relateIds: ['rel-tx-del'], session: activeSession });
      });
    } finally {
      await activeSession.endSession();
    }

    const copiedId = committedCopiedUrl!.split('/').pop()!.split('.')[0]!;
    expect((await imageRepo.findById({ id: copiedId }))?.teamId).toBe(teamId);
    expect(await imageRepo.findById({ id: source._id })).toBeNull();
    expect(await imageRepo.findById({ id: toDelete._id })).toBeNull();

    // 3. 显式 tx 优先于普通 session：即使同时传入未开启事务的 fallbackSession，仍随 explicitTx 回滚
    const fallbackSession = await connectionMongo.startSession();
    try {
      await expect(
        runInTransaction(async (explicitTx) => {
          await copyAvatarImage({
            teamId,
            imageUrl: `${imageBaseUrl}${copiedId}.png`,
            temporary: false,
            tx: explicitTx,
            session: fallbackSession
          });
          await delImgByRelatedId({
            teamId,
            relateIds: ['rel-tx-keep'],
            tx: explicitTx,
            session: fallbackSession
          });
          throw new Error('abort explicit tx');
        })
      ).rejects.toThrow('abort explicit tx');

      expect((await imageRepo.findById({ id: copiedId }))?.metadata?.relatedId).toBe('rel-tx-keep');
    } finally {
      await fallbackSession.endSession();
    }
  });

  it('passes through ordinary non-transactional ClientSession without starting a transaction', async () => {
    const session = await connectionMongo.startSession();
    try {
      expect(session.inTransaction()).toBe(false);

      const source = await imageRepo.create({
        data: {
          teamId,
          binary: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
          metadata: { mime: 'image/jpeg', relatedId: 'ordinary-session-rel' }
        }
      });
      const copiedUrl = await copyAvatarImage({
        teamId,
        imageUrl: `${imageBaseUrl}${source._id}.jpeg`,
        temporary: false,
        session
      });
      expect(copiedUrl).toContain(imageBaseUrl);

      const copiedId = copiedUrl!.split('/').pop()!.split('.')[0]!;
      expect(await imageRepo.findById({ id: copiedId })).not.toBeNull();

      await removeImageByPath(copiedUrl, session);
      expect(await imageRepo.findById({ id: copiedId })).toBeNull();

      await delImgByRelatedId({ teamId, relateIds: ['ordinary-session-rel'], session });
      expect(await imageRepo.findById({ id: source._id })).toBeNull();
    } finally {
      await session.endSession();
    }
  });
});
