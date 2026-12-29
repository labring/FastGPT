import { handler } from '@/pages/api/core/ai/model/summary';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import {
  type getModelTestMap,
  getModelTestDefaults,
  setModelTestMap,
  setModelTestSnapshot
} from '@test/modelCache';
import { createNextHttpContext } from '@test/utils/httpFixture';

import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@fastgpt/service/core/ai/model/catalog/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/ai/model/catalog/service')>()),
  getTeamModelHandle: async () =>
    (await import('@fastgpt/service/core/ai/model/catalog/cache')).getCachedSystemModelHandle()!
}));
const mocks = vi.hoisted(() => ({
  authUserPer: vi.fn(),
  authOutLink: vi.fn(),
  permission: vi.fn(),
  authApp: vi.fn(),
  getAppDraftResourceBaseline: vi.fn()
}));
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authUserPer: mocks.authUserPer
}));
vi.mock('@fastgpt/service/support/permission/publish/authChat', () => ({
  authOutLink: mocks.authOutLink
}));
vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.permission
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({ authApp: mocks.authApp }));
vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  getAppDraftResourceBaseline: mocks.getAppDraftResourceBaseline
}));

describe('POST /api/core/ai/model/summary', () => {
  const displayFields = {
    type: ModelTypeEnum.llm,
    vision: false,
    audio: false,
    video: false,
    name: 'Model',
    avatar: 'logo.svg'
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authUserPer.mockResolvedValue({
      teamId: 'team',
      tmbId: 'member',
      isRoot: false,
      tmb: { permission: { hasManagePer: false } }
    });
    mocks.permission.mockResolvedValue(new Set(['active', 'disabled']));
    const base = {
      ...getModelTestDefaults().llm!,
      ...displayFields,
      isActive: true,
      requestAuth: 'secret',
      requestUrl: 'private',
      config: { ...getModelTestDefaults().llm!.config, defaultConfig: { private: true } }
    };
    setModelTestMap(
      new Map([
        ['id:active', { ...base, modelId: 'active' }],
        ['id:disabled', { ...base, modelId: 'disabled', isActive: false }],
        ['id:forbidden', { ...base, modelId: 'forbidden' }],
        ['id:forbidden-new', { ...base, modelId: 'forbidden-new' }],
        ['id:forbidden-disabled', { ...base, modelId: 'forbidden-disabled', isActive: false }]
      ]) as ReturnType<typeof getModelTestMap>
    );
  });
  it('returns all four states in requested order with only display fields', async () => {
    const result = await handler({
      body: { modelIds: ['active', 'disabled', 'deleted', 'forbidden', 'forbidden-disabled'] }
    } as any);
    expect(result.models).toEqual([
      { ...displayFields, modelId: 'active', status: 'active' },
      { ...displayFields, modelId: 'disabled', status: 'disabled' },
      { modelId: 'deleted', status: 'deleted' },
      { ...displayFields, modelId: 'forbidden', status: 'forbidden' },
      { ...displayFields, modelId: 'forbidden-disabled', status: 'forbidden' }
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret|private|requestAuth|config/);
    expect(mocks.permission).toHaveBeenCalledWith({
      actor: {
        teamId: 'team',
        tmbId: 'member',
        isRoot: false,
        teamPermission: { hasManagePer: false }
      },
      includeInactive: true,
      handle: expect.anything()
    });
  });
  it('authenticates before looking up even deleted model IDs', async () => {
    mocks.authUserPer.mockRejectedValue(new Error('unauthorized'));
    await expect(handler({ body: { modelIds: ['deleted'] } } as any)).rejects.toThrow(
      'unauthorized'
    );
    expect(mocks.permission).not.toHaveBeenCalled();
  });
  it('returns the date for a permitted model while keeping forbidden and missing dates private', async () => {
    const { llm } = getModelTestDefaults();
    if (!llm) throw new Error('Expected a default LLM');
    const plannedDeprecationAt = new Date('2027-03-31T00:00:00+08:00');
    setModelTestSnapshot({
      models: ['active', 'forbidden'].map((modelId) => ({
        ...llm,
        modelId,
        model: modelId,
        isActive: true,
        isUpcomingDeprecation: true,
        plannedDeprecationAt
      }))
    });
    const { models } = await handler(
      createNextHttpContext({ body: { modelIds: ['active', 'forbidden', 'missing'] } }).req
    );
    expect(models[0]).toMatchObject({
      plannedDeprecationAt,
      status: 'active',
      isUpcomingDeprecation: true
    });
    expect(models[1].plannedDeprecationAt).toBeUndefined();
    expect(models[2].plannedDeprecationAt).toBeUndefined();
  });
  it('derives outlink identity from its server-side configuration', async () => {
    const outLinkAuthData = { shareId: 'share', outLinkUid: 'visitor' };
    mocks.authOutLink.mockResolvedValue({
      outLinkConfig: { teamId: 'link-team', tmbId: 'link-member' }
    });
    const req = {
      body: { appId: '68ad85a7463006c963799a05', modelIds: ['forbidden'], outLinkAuthData }
    } as any;
    const result = await handler(req);
    expect(result.models[0].status).toBe('forbidden');
    expect(mocks.authApp).not.toHaveBeenCalled();
    expect(mocks.getAppDraftResourceBaseline).not.toHaveBeenCalled();
    expect(mocks.authUserPer).not.toHaveBeenCalled();
    expect(mocks.authOutLink).toHaveBeenCalledWith({ ...outLinkAuthData, req });
    expect(mocks.permission).toHaveBeenCalledWith({
      actor: { source: 'outLink', teamId: 'link-team', tmbId: 'link-member' },
      includeInactive: true,
      handle: expect.anything()
    });
  });
  it.each([[], [''], Array(101).fill('active')])(
    'rejects invalid batches before auth',
    async (modelIds) => {
      await expect(handler({ body: { modelIds } } as any)).rejects.toThrow();
      expect(mocks.authUserPer).not.toHaveBeenCalled();
    }
  );
  it('treats models in app draft baseline as permitted when appId is provided', async () => {
    const appId = '68ad85a7463006c963799a05';
    mocks.authApp.mockResolvedValue({ app: { _id: appId } });
    mocks.getAppDraftResourceBaseline.mockResolvedValue([
      { type: 'model', id: 'forbidden' },
      { type: 'model', id: 'forbidden-disabled' }
    ]);
    const result = await handler({
      body: {
        appId,
        modelIds: ['active', 'forbidden', 'forbidden-disabled', 'forbidden-new']
      }
    } as any);
    expect(mocks.authApp).toHaveBeenCalledWith({
      req: expect.anything(),
      authToken: true,
      appId,
      per: expect.anything()
    });
    expect(mocks.getAppDraftResourceBaseline).toHaveBeenCalledWith(
      expect.objectContaining({ appId })
    );
    expect(result.models).toEqual([
      { ...displayFields, modelId: 'active', status: 'active' },
      { ...displayFields, modelId: 'forbidden', status: 'active' },
      { ...displayFields, modelId: 'forbidden-disabled', status: 'disabled' },
      { ...displayFields, modelId: 'forbidden-new', status: 'forbidden' }
    ]);
  });
  it('falls back to user permissions if authApp fails', async () => {
    const appId = '68ad85a7463006c963799a05';
    mocks.authApp.mockRejectedValue(new Error('unAuthApp'));
    const result = await handler({
      body: {
        appId,
        modelIds: ['active', 'forbidden']
      }
    } as any);
    expect(result.models).toEqual([
      { ...displayFields, modelId: 'active', status: 'active' },
      { ...displayFields, modelId: 'forbidden', status: 'forbidden' }
    ]);
  });
  it('propagates storage failures while reading the app baseline', async () => {
    const appId = '68ad85a7463006c963799a05';
    const failure = new Error('baseline storage unavailable');
    mocks.authApp.mockResolvedValue({ app: { _id: appId } });
    mocks.getAppDraftResourceBaseline.mockRejectedValue(failure);
    await expect(handler({ body: { appId, modelIds: ['active'] } } as any)).rejects.toBe(failure);
  });

  it('returns consistent status for mixed-case 24-hex IDs across member grant, draft baseline, and denial', async () => {
    const hexModelId = '68ad85a7463006c963799a11';
    const appId = '68ad85a7463006c963799a05';
    setModelTestMap(
      new Map([
        [
          `id:${hexModelId}`,
          {
            ...getModelTestDefaults().llm!,
            ...displayFields,
            modelId: hexModelId,
            isActive: true
          }
        ]
      ]) as ReturnType<typeof getModelTestMap>
    );

    // 1. 成员直接授权（入口 Schema 归一 24-hex 后统一按规范小写 ID 查询与返回）
    mocks.permission.mockResolvedValue(new Set([hexModelId]));
    const memberGranted = await handler(
      createNextHttpContext({
        body: { modelIds: [hexModelId, hexModelId.toUpperCase()] }
      }).req
    );
    expect(memberGranted.models).toEqual([
      { ...displayFields, modelId: hexModelId, status: 'active' },
      { ...displayFields, modelId: hexModelId, status: 'active' }
    ]);

    // 2. 仅应用草稿基线授权（成员未直接授权）
    mocks.permission.mockResolvedValue(new Set());
    mocks.authApp.mockResolvedValue({ app: { _id: appId } });
    mocks.getAppDraftResourceBaseline.mockResolvedValue([
      { type: 'model', id: hexModelId.toUpperCase() }
    ]);
    const baselineGranted = await handler(
      createNextHttpContext({
        body: { appId, modelIds: [hexModelId, hexModelId.toUpperCase()] }
      }).req
    );
    expect(baselineGranted.models).toEqual([
      { ...displayFields, modelId: hexModelId, status: 'active' },
      { ...displayFields, modelId: hexModelId, status: 'active' }
    ]);

    // 3. 既无成员直接授权也无草稿基线时，混合大小写均返回 forbidden
    mocks.getAppDraftResourceBaseline.mockResolvedValue([]);
    const denied = await handler(
      createNextHttpContext({
        body: { appId, modelIds: [hexModelId, hexModelId.toUpperCase()] }
      }).req
    );
    expect(denied.models).toEqual([
      { ...displayFields, modelId: hexModelId, status: 'forbidden' },
      { ...displayFields, modelId: hexModelId, status: 'forbidden' }
    ]);
  });
});
