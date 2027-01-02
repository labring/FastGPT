import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UserError } from '@fastgpt/global/common/error/utils';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { ImageDomainDTO, ImageRepository } from '@fastgpt/dal/db/repos/image/repo.type';
import { ImageService } from '@fastgpt/service/common/file/image/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findById = vi.fn<ImageRepository['findById']>(async () => null);
  const create = vi.fn<ImageRepository['create']>(
    async ({ data }): Promise<ImageDomainDTO> => ({
      _id: data._id ?? createEntityId(),
      teamId: data.teamId,
      binary: Buffer.isBuffer(data.binary)
        ? data.binary
        : Buffer.from(data.binary.buffer, data.binary.byteOffset, data.binary.byteLength),
      createTime: data.createTime ?? new Date(),
      expiredTime: data.expiredTime,
      metadata: data.metadata
    })
  );
  const deleteById = vi.fn<ImageRepository['deleteById']>(async () => 0);
  const deleteByRelatedIds = vi.fn<ImageRepository['deleteByRelatedIds']>(async () => 0);
  const deleteByTeam = vi.fn<ImageRepository['deleteByTeam']>(async () => 0);

  const repo: ImageRepository = {
    findById,
    create,
    deleteById,
    deleteByRelatedIds,
    deleteByTeam
  };

  return { repo, findById, create, deleteById, deleteByRelatedIds, deleteByTeam };
};

describe('ImageService (DI unit tests)', () => {
  it('reads image via replica preference, strips suffix extension, and resolves mime fallback', async () => {
    const mocks = createMockRepo();
    const guessBase64ImageType = vi.fn(() => 'image/jpeg');
    const tx = createTestDbSession();
    const service = new ImageService({ imageRepo: mocks.repo, guessBase64ImageType });
    const id = createEntityId();
    const pngBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

    mocks.findById.mockResolvedValueOnce({
      _id: id,
      teamId: createEntityId(),
      binary: pngBinary,
      metadata: { mime: 'image/png' }
    });

    const hit = await service.readImage({ id: `${id}.png`, tx });
    expect(hit).toEqual({ binary: pngBinary, mime: 'image/png' });
    expect(guessBase64ImageType).not.toHaveBeenCalled();
    expect(mocks.findById).toHaveBeenCalledWith({
      id,
      tx,
      useReadReplica: true
    });

    // metadata.mime 缺失且历史记录缺少 teamId 时仍正常返回二进制并调用 MIME 推导器
    const jpegBinary = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    mocks.findById.mockResolvedValueOnce({
      _id: id,
      teamId: undefined,
      binary: jpegBinary
    });
    const inferred = await service.readImage({ id });
    expect(inferred.binary).toBe(jpegBinary);
    expect(inferred.mime).toBe('image/jpeg');
    expect(guessBase64ImageType).toHaveBeenCalledWith(jpegBinary.toString('base64'));

    mocks.findById.mockResolvedValueOnce(null);
    await expect(service.readImage({ id })).rejects.toThrow(new UserError('Image not found'));
  });

  it('copies tenant-owned image, preserves non-string metadata.relatedId, and delegates id checks to repo', async () => {
    const mocks = createMockRepo();
    const tx = createTestDbSession();
    const service = new ImageService({ imageRepo: mocks.repo });
    const teamId = createEntityId();
    const sourceId = createEntityId();

    // 无论是否传入 tx，均统一委托仓储由 DAL 负责非法 ID 与事务方言/数据源校验
    expect(await service.copyImage({ id: 'bad-id', teamId })).toBeNull();
    expect(mocks.findById).toHaveBeenCalledWith({ id: 'bad-id', teamId, tx: undefined });

    expect(await service.copyImage({ id: 'bad-id', teamId, tx })).toBeNull();
    expect(mocks.findById).toHaveBeenLastCalledWith({ id: 'bad-id', teamId, tx });
    mocks.findById.mockClear();

    mocks.findById.mockResolvedValueOnce(null);
    expect(await service.copyImage({ id: sourceId, teamId, tx })).toBeNull();
    expect(mocks.findById).toHaveBeenCalledWith({ id: sourceId, teamId, tx });
    expect(mocks.create).not.toHaveBeenCalled();

    const binary = Buffer.from([0xff, 0xd8, 0xff]);
    mocks.findById.mockResolvedValueOnce({
      _id: sourceId,
      teamId,
      binary,
      metadata: { mime: 'image/webp', relatedId: 12345 }
    });

    const copied = await service.copyImage({ id: sourceId, teamId, tx });
    expect(copied).not.toBeNull();
    expect(copied?.mime).toBe('image/webp');
    expect(mocks.create).toHaveBeenCalledWith({
      data: {
        teamId,
        binary,
        metadata: { mime: 'image/webp', relatedId: 12345 }
      },
      tx
    });
  });

  it('delegates deleteById, deleteImagesByRelatedIds, and deleteImagesByTeam uniformly to repo', async () => {
    const mocks = createMockRepo();
    const tx = createTestDbSession();
    const service = new ImageService({ imageRepo: mocks.repo });
    const id = createEntityId();
    const teamId = createEntityId();

    mocks.deleteById.mockResolvedValueOnce(1);
    expect(await service.deleteImageById({ id, tx })).toBe(1);
    expect(mocks.deleteById).toHaveBeenCalledWith({ id, tx });

    expect(await service.deleteImagesByRelatedIds({ teamId, relatedIds: [] })).toBe(0);
    expect(mocks.deleteByRelatedIds).toHaveBeenCalledWith({
      teamId,
      relatedIds: [],
      tx: undefined
    });

    expect(await service.deleteImagesByRelatedIds({ teamId, relatedIds: [], tx })).toBe(0);
    expect(mocks.deleteByRelatedIds).toHaveBeenLastCalledWith({ teamId, relatedIds: [], tx });
    mocks.deleteByRelatedIds.mockClear();

    mocks.deleteByRelatedIds.mockResolvedValueOnce(3);
    expect(await service.deleteImagesByRelatedIds({ teamId, relatedIds: ['r1', 'r2'], tx })).toBe(
      3
    );
    expect(mocks.deleteByRelatedIds).toHaveBeenCalledWith({
      teamId,
      relatedIds: ['r1', 'r2'],
      tx
    });

    mocks.deleteByTeam.mockResolvedValueOnce(5);
    expect(await service.deleteImagesByTeam({ teamId, tx })).toBe(5);
    expect(mocks.deleteByTeam).toHaveBeenCalledWith({ teamId, tx });
  });
});
