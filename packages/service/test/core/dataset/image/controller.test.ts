import { Types } from 'mongoose';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UserError } from '@fastgpt/global/common/error/utils';

const mocks = vi.hoisted(() => ({
  isOceanBasePrimaryDialect: vi.fn<() => boolean>(),
  findOneLean: vi.fn<() => Promise<unknown>>(),
  findOne: vi.fn<(filter: unknown) => { lean: () => Promise<unknown> }>(),
  openDownloadStream: vi.fn<(id: unknown) => { pipe: () => void }>(),
  gridFSBucketCalls: 0
}));

vi.mock('@fastgpt/service/common/db/dialect', () => ({
  isOceanBasePrimaryDialect: mocks.isOceanBasePrimaryDialect
}));

vi.mock('@fastgpt/service/core/dataset/image/schema', () => ({
  bucketName: 'dataset_image',
  MongoDatasetImageSchema: {
    findOne: mocks.findOne
  }
}));

vi.mock('@fastgpt/service/common/mongo', async () => {
  const { Types: MongooseTypes } = await vi.importActual<typeof import('mongoose')>('mongoose');
  class MockGridFSBucket {
    constructor() {
      mocks.gridFSBucketCalls += 1;
    }
    openDownloadStream(id: unknown) {
      return mocks.openDownloadStream(id);
    }
  }
  return {
    Types: MongooseTypes,
    connectionMongo: {
      connection: { db: {} },
      mongo: { GridFSBucket: MockGridFSBucket }
    }
  };
});

import { getDatasetImageReadData } from '@fastgpt/service/core/dataset/image/controller';

describe('getDatasetImageReadData', () => {
  beforeEach(() => {
    mocks.isOceanBasePrimaryDialect.mockReset().mockReturnValue(false);
    mocks.findOneLean.mockReset();
    mocks.findOne.mockReset().mockImplementation(() => ({
      lean: mocks.findOneLean
    }));
    mocks.openDownloadStream.mockReset();
    mocks.gridFSBucketCalls = 0;
  });

  it('reads GridFS metadata and download stream in Mongo dialect', async () => {
    const imageId = new Types.ObjectId().toHexString();
    const fileInfo = {
      _id: new Types.ObjectId(imageId),
      length: 512,
      chunkSize: 261120,
      uploadDate: new Date('2026-01-01T00:00:00Z'),
      filename: 'legacy.png',
      contentType: 'image/png',
      metadata: { teamId: 'team-1', datasetId: 'dataset-1' }
    };
    const streamStub = { pipe: vi.fn<() => void>() };
    mocks.findOneLean.mockResolvedValue(fileInfo);
    mocks.openDownloadStream.mockReturnValue(streamStub);

    const result = await getDatasetImageReadData(imageId);

    expect(mocks.findOne).toHaveBeenCalledWith({
      _id: expect.any(Types.ObjectId)
    });
    expect(mocks.gridFSBucketCalls).toBe(1);
    expect(mocks.openDownloadStream).toHaveBeenCalledWith(expect.any(Types.ObjectId));
    expect(result).toEqual({ stream: streamStub, fileInfo });
  });

  it('rejects with UserError when GridFS image metadata is missing in Mongo dialect', async () => {
    const imageId = new Types.ObjectId().toHexString();
    mocks.findOneLean.mockResolvedValue(null);

    await expect(getDatasetImageReadData(imageId)).rejects.toBeInstanceOf(UserError);
    await expect(getDatasetImageReadData(imageId)).rejects.toThrow('Image not found');
    expect(mocks.gridFSBucketCalls).toBe(0);
  });

  it('degrades read-only with UserError without querying Mongo in OceanBase dialect', async () => {
    mocks.isOceanBasePrimaryDialect.mockReturnValue(true);

    await expect(getDatasetImageReadData('non-object-id-or-legacy')).rejects.toBeInstanceOf(
      UserError
    );
    await expect(getDatasetImageReadData('non-object-id-or-legacy')).rejects.toThrow(
      'Image not found'
    );
    expect(mocks.findOne).not.toHaveBeenCalled();
    expect(mocks.gridFSBucketCalls).toBe(0);
  });
});
