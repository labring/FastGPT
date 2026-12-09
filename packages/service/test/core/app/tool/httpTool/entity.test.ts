import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { mockMongoAppFind, mockFindWorkflowsByIds, mockFindLatestPublishedWorkflowsByAppIds } =
  vi.hoisted(() => ({
    mockMongoAppFind: vi.fn(),
    mockFindWorkflowsByIds: vi.fn<AppVersionRepository['findWorkflowsByIds']>(),
    mockFindLatestPublishedWorkflowsByAppIds:
      vi.fn<AppVersionRepository['findLatestPublishedWorkflowsByAppIds']>()
  }));

const { appVersionOverrides } = vi.hoisted(
  (): { appVersionOverrides: Partial<AppVersionRepository> } => ({ appVersionOverrides: {} })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppVersionRepository',
    overrides: appVersionOverrides
  });
});

vi.mock('@fastgpt/service/core/app/schema', () => ({
  MongoApp: {
    find: mockMongoAppFind
  }
}));

import { getHttpToolsets } from '@fastgpt/service/core/app/tool/httpTool/entity';

beforeEach(() => {
  vi.clearAllMocks();
  mockFindWorkflowsByIds.mockResolvedValue([]);
  mockFindLatestPublishedWorkflowsByAppIds.mockResolvedValue([]);
  appVersionOverrides.findWorkflowsByIds = mockFindWorkflowsByIds;
  appVersionOverrides.findLatestPublishedWorkflowsByAppIds =
    mockFindLatestPublishedWorkflowsByAppIds;
});

afterEach(() => {
  resetDalRepoOverrides(appVersionOverrides);
});

describe('getHttpToolsets', () => {
  it('returns toolset metadata without attaching workflow nodes', async () => {
    mockMongoAppFind.mockReturnValue({
      lean: vi.fn().mockResolvedValue([{ _id: 'id1', publishedVersionId: 'version-id' }])
    });
    const res = await getHttpToolsets({
      teamId: 'team1',
      ids: ['id1'],
      field: { _id: true }
    });

    expect(mockMongoAppFind).toHaveBeenCalledWith(
      { teamId: 'team1', _id: { $in: ['id1'] } },
      { _id: true, publishedVersionId: true }
    );
    expect(res).toEqual([{ _id: 'id1', publishedVersionId: 'version-id' }]);
    expect(mockFindWorkflowsByIds).not.toHaveBeenCalled();
    expect(mockFindLatestPublishedWorkflowsByAppIds).not.toHaveBeenCalled();
  });
});
