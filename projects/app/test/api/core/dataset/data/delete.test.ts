import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';

const mocks = vi.hoisted(() => ({
  authDatasetData: vi.fn(),
  deleteDatasetData: vi.fn(),
  addAuditLog: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (fn: any) => fn
}));

vi.mock('@fastgpt/service/support/permission/dataset/auth', () => ({
  authDatasetData: mocks.authDatasetData
}));

vi.mock('@/service/core/dataset/data/data', () => ({
  deleteDatasetData: mocks.deleteDatasetData
}));

vi.mock('@fastgpt/service/support/user/audit/util', () => ({
  addAuditLog: mocks.addAuditLog,
  getI18nDatasetType: vi.fn(() => 'dataset')
}));

import handler from '@/pages/api/core/dataset/data/delete';

describe('DELETE /api/core/dataset/data/delete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([DatasetCollectionTypeEnum.audio, DatasetCollectionTypeEnum.video])(
    'rejects deleting chunks from %s collections',
    async (collectionType) => {
      mocks.authDatasetData.mockResolvedValue({
        datasetData: { id: '507f1f77bcf86cd799439011' },
        tmbId: 'tmb-1',
        teamId: 'team-1',
        collection: {
          _id: '507f1f77bcf86cd799439012',
          type: collectionType,
          name: 'demo.mp4',
          dataset: { name: 'kb', type: 'dataset' }
        }
      });

      const { req, res } = createNextHttpContext({
        method: 'DELETE',
        query: { id: '507f1f77bcf86cd799439011' }
      });
      await expect(handler(req, res)).rejects.toBe(CommonErrEnum.invalidParams);

      expect(mocks.deleteDatasetData).not.toHaveBeenCalled();
      expect(mocks.addAuditLog).not.toHaveBeenCalled();
    }
  );

  it('deletes chunks from non-media collections as before', async () => {
    mocks.authDatasetData.mockResolvedValue({
      datasetData: { id: '507f1f77bcf86cd799439011' },
      tmbId: 'tmb-1',
      teamId: 'team-1',
      collection: {
        _id: '507f1f77bcf86cd799439012',
        type: DatasetCollectionTypeEnum.file,
        name: 'doc.pdf',
        dataset: { name: 'kb', type: 'dataset' }
      }
    });
    mocks.deleteDatasetData.mockResolvedValue(undefined);

    const { req, res } = createNextHttpContext({
      method: 'DELETE',
      query: { id: '507f1f77bcf86cd799439011' }
    });
    await handler(req, res);

    expect(mocks.deleteDatasetData).toHaveBeenCalledTimes(1);
    expect(mocks.addAuditLog).toHaveBeenCalledTimes(1);
  });
});
