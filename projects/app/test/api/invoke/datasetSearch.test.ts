import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiRequestProps, ApiResponseType } from '@fastgpt/next/type';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { PluginPermissionEnum } from '@fastgpt/global/sdk/fastgpt-plugin';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { InvokeProcessor } from '@fastgpt/service/support/invoke/invoke';

const mocks = vi.hoisted(() => ({
  searchDatasetForInvoke: vi.fn(),
  getSystemToolDisplayInfo: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@/service/core/dataset/invokeSearch', () => ({
  searchDatasetForInvoke: mocks.searchDatasetForInvoke
}));

vi.mock('@fastgpt/service/core/app/tool/systemTool/systemTool.repo', () => ({
  SystemToolRepo: {
    getInstance: () => ({
      getSystemToolDisplayInfo: mocks.getSystemToolDisplayInfo
    })
  }
}));

import { handler } from '@/pages/api/invoke/dataset/search';

const DATASET_ID = '507f1f77bcf86cd799439011';

const createToken = (overrides?: Partial<ConstructorParameters<typeof InvokeProcessor>[0]>) =>
  new InvokeProcessor({
    appId: 'app-1',
    chatId: 'chat-1',
    uId: 'user-1',
    teamId: 'team-1',
    tmbId: 'member-1',
    usageId: 'usage-1',
    toolId: 'systemTool-kbHelper',
    permissions: [PluginPermissionEnum['dataset:read']],
    authorizedDatasetIds: [DATASET_ID],
    ...overrides
  }).generateToken();

const createReq = ({
  body,
  token,
  acceptLanguage
}: {
  body: unknown;
  token?: string;
  acceptLanguage?: string;
}) =>
  ({
    body,
    headers: {
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...(acceptLanguage ? { 'accept-language': acceptLanguage } : {})
    }
  }) as ApiRequestProps;

const res = {} as ApiResponseType<any>;

describe('POST /api/invoke/dataset/search', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSystemToolDisplayInfo.mockResolvedValue({
      id: 'systemTool-kbHelper',
      name: {
        'zh-CN': '知识库助手',
        en: 'KB Helper'
      }
    });
    mocks.searchDatasetForInvoke.mockResolvedValue({
      list: [],
      meta: {
        durationMs: 15,
        searchMode: 'embedding',
        maxTokens: 5000,
        similarity: 0,
        usingSimilarityFilter: true,
        usingReRank: false
      }
    });
  });

  it('authenticates invoke token, normalizes text-only params, and returns validated search result', async () => {
    const token = createToken();
    const result = await handler(
      createReq({
        token,
        acceptLanguage: 'zh-CN,zh;q=0.9',
        body: {
          scope: { datasetIds: [DATASET_ID] },
          query: { text: '  FastGPT plugin  ' }
        }
      }),
      res
    );

    expect(mocks.searchDatasetForInvoke).toHaveBeenCalledTimes(1);
    const call = mocks.searchDatasetForInvoke.mock.calls[0][0];
    expect(call.params).toEqual({
      scope: { datasetIds: [DATASET_ID] },
      query: { text: 'FastGPT plugin', imageKeys: [] },
      retrieval: { mode: 'embedding', embeddingWeight: 0.5 },
      rerank: { enabled: false },
      queryExtension: { enabled: false },
      result: { topk: 20, similarity: 0 }
    });
    expect(call.session).toMatchObject({
      teamId: 'team-1',
      tmbId: 'member-1',
      usageId: 'usage-1',
      toolId: 'systemTool-kbHelper',
      authorizedDatasetIds: [DATASET_ID]
    });
    await expect(call.resolveToolName()).resolves.toBe('知识库助手');

    expect(result).toEqual({
      list: [],
      meta: {
        durationMs: 15,
        searchMode: 'embedding',
        maxTokens: 5000,
        similarity: 0,
        usingSimilarityFilter: true,
        usingReRank: false
      }
    });
  });

  it('rejects missing or invalid bearer tokens', async () => {
    await expect(
      handler(
        createReq({
          body: { scope: { datasetIds: [DATASET_ID] }, query: { text: 'q' } }
        }),
        res
      )
    ).rejects.toBe(ERROR_ENUM.unAuthorization);

    await expect(
      handler(
        createReq({
          token: 'invalid-token',
          body: { scope: { datasetIds: [DATASET_ID] }, query: { text: 'q' } }
        }),
        res
      )
    ).rejects.toBe(ERROR_ENUM.unAuthorization);

    expect(mocks.searchDatasetForInvoke).not.toHaveBeenCalled();
  });

  it('rejects tokens lacking dataset:read permission', async () => {
    const token = createToken({
      permissions: [PluginPermissionEnum['model:invoke']]
    });

    await expect(
      handler(
        createReq({
          token,
          body: { scope: { datasetIds: [DATASET_ID] }, query: { text: 'q' } }
        }),
        res
      )
    ).rejects.toBe(ERROR_ENUM.unAuthorization);

    expect(mocks.searchDatasetForInvoke).not.toHaveBeenCalled();
  });

  it.each([
    {
      scope: { datasetIds: [DATASET_ID] },
      query: { text: 'q', imageKeys: ['temp/team-1/a.png'] }
    },
    {
      scope: { datasetIds: [] },
      query: { text: 'q' }
    },
    {
      scope: { datasetIds: [DATASET_ID] },
      query: { text: '   ' }
    }
  ])('rejects invalid request body: %j', async (body) => {
    const token = createToken();

    await expect(handler(createReq({ token, body }), res)).rejects.toBeInstanceOf(
      ApiRequestInputParseError
    );
    expect(mocks.searchDatasetForInvoke).not.toHaveBeenCalled();
  });

  it('strips unknown top-level fields for forward-compatible rolling upgrades', async () => {
    const token = createToken();

    await handler(
      createReq({
        token,
        body: {
          scope: { datasetIds: [DATASET_ID] },
          query: { text: 'q' },
          actor: { isRoot: true }
        }
      }),
      res
    );

    expect(mocks.searchDatasetForInvoke).toHaveBeenCalledTimes(1);
    expect(mocks.searchDatasetForInvoke.mock.calls[0][0].params).not.toHaveProperty('actor');
  });
});
