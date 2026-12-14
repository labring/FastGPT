import { afterEach, describe, it, expect, vi, beforeEach } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { AppVersionRepository } from '@fastgpt/dal/db/repos/appVersion/repo.type';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const {
  mockAppListPartialByTeamAndIds,
  mockFindWorkflowsByIds,
  mockFindLatestPublishedWorkflowsByAppIds
} = vi.hoisted(() => ({
  mockAppListPartialByTeamAndIds: vi.fn<AppRepository['listPartialByTeamAndIds']>(),
  mockFindWorkflowsByIds: vi.fn<AppVersionRepository['findWorkflowsByIds']>(),
  mockFindLatestPublishedWorkflowsByAppIds:
    vi.fn<AppVersionRepository['findLatestPublishedWorkflowsByAppIds']>()
}));

const { appOverrides, appVersionOverrides } = vi.hoisted(
  (): {
    appOverrides: Partial<AppRepository>;
    appVersionOverrides: Partial<AppVersionRepository>;
  } => ({
    appOverrides: {},
    appVersionOverrides: {}
  })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof DalContainerModule>()
  ]);
  const withApp = createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: appOverrides
  });
  return createDalRepoContainerMock({
    actual: withApp,
    tokenName: 'AppVersionRepository',
    overrides: appVersionOverrides
  });
});

import { getHttpToolsets } from '@fastgpt/service/core/app/tool/httpTool/entity';

beforeEach(() => {
  vi.clearAllMocks();
  mockFindWorkflowsByIds.mockResolvedValue([]);
  mockFindLatestPublishedWorkflowsByAppIds.mockResolvedValue([]);
  appOverrides.listPartialByTeamAndIds = mockAppListPartialByTeamAndIds;
  appVersionOverrides.findWorkflowsByIds = mockFindWorkflowsByIds;
  appVersionOverrides.findLatestPublishedWorkflowsByAppIds =
    mockFindLatestPublishedWorkflowsByAppIds;
});

afterEach(() => {
  resetDalRepoOverrides(appOverrides);
  resetDalRepoOverrides(appVersionOverrides);
});

describe('getHttpToolsets', () => {
  it('returns toolset metadata without attaching workflow nodes', async () => {
    mockAppListPartialByTeamAndIds.mockResolvedValue([
      { _id: 'id1', publishedVersionId: 'version-id' }
    ]);
    const res = await getHttpToolsets({
      teamId: 'team1',
      ids: ['id1'],
      field: { _id: true }
    });

    expect(mockAppListPartialByTeamAndIds).toHaveBeenCalledWith({
      teamId: 'team1',
      ids: ['id1'],
      fields: ['_id', 'publishedVersionId']
    });
    expect(res).toEqual([{ _id: 'id1', publishedVersionId: 'version-id' }]);
    expect(mockFindWorkflowsByIds).not.toHaveBeenCalled();
    expect(mockFindLatestPublishedWorkflowsByAppIds).not.toHaveBeenCalled();
  });
});
