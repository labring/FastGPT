import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DalContainerModule from '@fastgpt/dal/db/container';
import type {
  AppVersionDTO,
  AppVersionRepository
} from '@fastgpt/dal/db/repos/appVersion/repo.type';
import type { GetAppVersionDetailResponseType } from '@fastgpt/global/openapi/core/app/version/api';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  getLocale: vi.fn(),
  getTeamModelHandle: vi.fn(),
  rewriteAppWorkflowToDetail: vi.fn(),
  findByIdAndAppId: vi.fn<AppVersionRepository['findByIdAndAppId']>()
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

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: mocks.getLocale
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: mocks.getTeamModelHandle
}));

vi.mock('@fastgpt/service/core/app/utils', () => ({
  rewriteAppWorkflowToDetail: mocks.rewriteAppWorkflowToDetail
}));

import handler from '@/pages/api/core/app/version/detail';

const appId = '68ad85a7463006c963799a05';
const versionId = '68ad85a7463006c963799a06';
const referenceSnapshots = [
  {
    reference: ['deleted-node', 'output'] as [string, string],
    sourceLabel: 'Deleted node'
  }
];

describe('GET /api/core/app/version/detail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appVersionOverrides.findByIdAndAppId = mocks.findByIdAndAppId;
    mocks.authApp.mockResolvedValue({
      app: { tmbId: '68ad85a7463006c963799a07' },
      teamId: '68ad85a7463006c963799a08',
      isRoot: false
    });
    mocks.getLocale.mockReturnValue('zh-CN');
    mocks.getTeamModelHandle.mockResolvedValue({ getAllModels: () => [] });
    mocks.rewriteAppWorkflowToDetail.mockResolvedValue(undefined);
  });

  afterEach(() => {
    resetDalRepoOverrides(appVersionOverrides);
  });

  const setVersion = (version: Partial<AppVersionDTO>) => {
    mocks.findByIdAndAppId.mockResolvedValue({
      _id: versionId,
      tmbId: '68ad85a7463006c963799a07',
      appId,
      time: new Date('2026-01-01T00:00:00.000Z'),
      nodes: [],
      edges: [],
      chatConfig: {},
      versionName: 'v1',
      ...version
    });
  };

  it('preserves reference snapshots from a version', async () => {
    setVersion({ referenceSnapshots });
    const { req, res } = createNextHttpContext({ method: 'GET', query: { versionId, appId } });

    const result = (await handler(req, res)) as GetAppVersionDetailResponseType;

    expect(result.referenceSnapshots).toEqual(referenceSnapshots);
  });

  it('defaults missing reference snapshots for legacy versions', async () => {
    setVersion({});
    const { req, res } = createNextHttpContext({ method: 'GET', query: { versionId, appId } });

    const result = (await handler(req, res)) as GetAppVersionDetailResponseType;

    expect(result.referenceSnapshots).toEqual([]);
  });

  it('extracts canonical model resources when a legacy version has no snapshot', async () => {
    setVersion({
      chatConfig: {
        questionGuide: {
          open: true,
          modelId: 'guide-model-id'
        }
      }
    });
    const { req, res } = createNextHttpContext({ method: 'GET', query: { versionId, appId } });

    const result = (await handler(req, res)) as GetAppVersionDetailResponseType;

    expect(result.resources).toEqual([{ type: 'model', id: 'guide-model-id' }]);
  });
});
