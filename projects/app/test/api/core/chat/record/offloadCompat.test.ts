import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  GetChatTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  PUBLIC_OUTLINK_ERROR_TEXT,
  filterNodeResponseTreeData,
  filterOutLinkPluginNodeResponseData
} from '@fastgpt/global/core/chat/utils';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
} from '@fastgpt/service/common/http/apiError';
import { sanitizeOutLinkChatHistoryItem } from '@/global/core/chat/utils';
import { filterWorkflowFinalResponseData } from '@/service/core/workflow/nodeResponse';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  findTypeById: vi.fn(),
  findAiInlineResponseByDataId: vi.fn(),
  findByDataId: vi.fn(),
  findRunsBySubSession: vi.fn(),
  getChatItems: vi.fn(),
  getChatItemResponseData: vi.fn(),
  hydrateSubagentRuns: vi.fn(),
  addPreviewUrlToChatItems: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: (token: { name: string }) => {
    if (token.name === 'AppRepository') return { findTypeById: mocks.findTypeById };
    if (token.name === 'ChatItemRepository') {
      return {
        findAiInlineResponseByDataId: mocks.findAiInlineResponseByDataId,
        findByDataId: mocks.findByDataId
      };
    }
    if (token.name === 'ChatSubagentItemRepository') {
      return { findRunsBySubSession: mocks.findRunsBySubSession };
    }
    return {};
  }
}));
vi.mock('@fastgpt/service/core/chat/auth', () => ({
  authChatTargetCrud: mocks.authChatTargetCrud
}));
vi.mock('@fastgpt/service/core/chat/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/core/chat/controller')>()),
  getChatItems: mocks.getChatItems
}));
vi.mock('@fastgpt/service/core/chat/nodeResponseStorage', () => ({
  getChatItemResponseData: mocks.getChatItemResponseData
}));
vi.mock('@fastgpt/service/core/chat/offload', () => ({
  hydrateSubagentRuns: mocks.hydrateSubagentRuns
}));
vi.mock('@fastgpt/service/core/chat/utils', () => ({
  addPreviewUrlToChatItems: mocks.addPreviewUrlToChatItems
}));

import { handler as getRecordsV2Handler } from '@/pages/api/core/chat/record/getRecords_v2';
import { handler as getPaginationRecordsHandler } from '@/pages/api/core/chat/record/getPaginationRecords';
import { handler as getResDataHandler } from '@/pages/api/core/chat/record/getResData';
import { handler as getSubagentItemsHandler } from '@/pages/api/core/chat/subagent/items';

const appId = '507f1f77bcf86cd799439011';
const teamId = '507f1f77bcf86cd799439012';
const subSessionId = '507f1f77bcf86cd799439013';
const chatId = 'chat-plugin-1';
const dataId = 'ai-data-1';
const citeId = '507f1f77bcf86cd799439099';

const samplePluginResponses = [
  {
    id: 'http-1',
    nodeId: 'http-node',
    moduleName: 'HTTP',
    moduleType: FlowNodeTypeEnum.httpRequest468,
    httpResult: { secret: 'internal-token' },
    headers: { Authorization: 'Bearer sk-1' },
    params: { p: '1' },
    body: { b: '2' },
    codeLog: 'secret log',
    systemPrompt: 'secret sys',
    textOutput: `answer [${citeId}](CITE)`,
    reasoningText: `thought [${citeId}](CITE)`,
    toolRes: { raw: 'secret', citeLinks: [{ name: 'Cite', url: 'https://example.com' }] },
    error: { stack: 'secret stack' },
    errorText: 'connect ECONNREFUSED'
  },
  {
    id: 'ds-1',
    nodeId: 'ds-node',
    moduleName: 'Dataset',
    moduleType: FlowNodeTypeEnum.datasetSearchNode,
    textOutput: 'private dataset chunk text'
  },
  {
    id: 'out-1',
    nodeId: 'out-node',
    moduleName: 'Plugin Output',
    moduleType: FlowNodeTypeEnum.pluginOutput,
    pluginOutput: { answer: 'ok' }
  }
];

describe('chat record & subagent offload API compatibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.addPreviewUrlToChatItems.mockImplementation(async ({ histories }) => histories);
    mocks.findTypeById.mockResolvedValue(AppTypeEnum.workflowTool);
    mocks.authChatTargetCrud.mockResolvedValue({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: GetChatTypeEnum.normal,
      showCite: false,
      canWrite: true
    });
  });

  it('supports responseDetailMode=preview and keeps omitted legacy full compat (<=500) with 503 on offload failure', async () => {
    mocks.getChatItems.mockResolvedValue({
      histories: [
        {
          dataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'done' } }],
          responseData: samplePluginResponses
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    });

    const previewRes = await getRecordsV2Handler(
      createNextHttpContext({
        body: { appId, chatId, pageSize: 20, responseDetailMode: 'preview' }
      }).req
    );
    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ nodeResponseMode: 'preview' })
    );
    expect(previewRes.list[0].responseData).toBeUndefined();

    mocks.getChatItems.mockClear();
    const legacyRes = await getRecordsV2Handler(
      createNextHttpContext({ body: { appId, chatId, pageSize: 500 } }).req
    );
    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, nodeResponseMode: 'full' })
    );
    expect(legacyRes.list[0].responseData).toHaveLength(3);

    mocks.getChatItems.mockRejectedValueOnce(
      new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE)
    );
    await expect(
      getRecordsV2Handler(createNextHttpContext({ body: { appId, chatId, pageSize: 500 } }).req)
    ).rejects.toMatchObject({
      statusCode: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });
  });

  it('sanitizes outLink plugin responses, showCite=false dataset text/CITE, tree errors, and history item whitelists', async () => {
    mocks.authChatTargetCrud.mockResolvedValue({
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: AuthUserTypeEnum.outLink,
      showCite: false,
      showRunningStatus: false,
      canWrite: false
    });
    mocks.getChatItems.mockResolvedValue({
      histories: [
        {
          dataId,
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: `done [${citeId}](CITE)` } }],
          responseData: samplePluginResponses,
          customFeedbacks: ['internal-fb'],
          isFeedbackRead: true,
          deleteTime: new Date(),
          errorMsg: 'mongodb://internal-leak'
        }
      ],
      total: 1,
      hasMorePrev: false,
      hasMoreNext: false
    });
    mocks.findAiInlineResponseByDataId.mockResolvedValue({ obj: ChatRoleEnum.AI });
    mocks.getChatItemResponseData.mockResolvedValue(samplePluginResponses);

    const v2 = await getRecordsV2Handler(
      createNextHttpContext({ body: { appId, chatId, pageSize: 20 } }).req
    );
    const paged = await getPaginationRecordsHandler(
      createNextHttpContext({ body: { appId, chatId, offset: 0, pageSize: 20 } }).req
    );
    const resData = await getResDataHandler(
      createNextHttpContext({
        method: 'GET',
        query: { appId, chatId, dataId, shareId: 'share-1', outLinkUid: 'uid-1' }
      }).req
    );
    const finalFiltered = filterWorkflowFinalResponseData({
      responseData: samplePluginResponses,
      responseAllData: true,
      responseDetail: false,
      isOutLink: true,
      isPlugin: true
    });

    for (const responses of [
      v2.list[0].responseData ?? [],
      paged.list[0].responseData ?? [],
      resData,
      finalFiltered
    ]) {
      expect(responses[0]).not.toHaveProperty('httpResult');
      expect(responses[0]).not.toHaveProperty('headers');
      expect(responses[0]).not.toHaveProperty('codeLog');
      expect(responses[0]).not.toHaveProperty('toolRes');
      expect(responses[0].textOutput).not.toContain('(CITE)');
      expect(responses[0].reasoningText).not.toContain('(CITE)');
      expect(responses[0].errorText).toBe(PUBLIC_OUTLINK_ERROR_TEXT);
      expect(responses[1]).not.toHaveProperty('textOutput');
      expect(responses[2].pluginOutput).toEqual({ answer: 'ok' });
    }

    const withCite = filterOutLinkPluginNodeResponseData({
      nodeResponses: samplePluginResponses,
      responseDetail: true
    });
    expect(withCite[0]?.toolRes).toEqual({
      citeLinks: [{ name: 'Cite', url: 'https://example.com' }]
    });
    expect(withCite[1]?.textOutput).toBe('private dataset chunk text');

    const treeOutLink = filterNodeResponseTreeData({
      nodeResponses: [
        samplePluginResponses[2],
        { ...samplePluginResponses[1], errorText: 'secret db err' }
      ],
      responseDetail: false,
      isOutLink: true
    });
    expect(treeOutLink[1]?.errorText).toBe(PUBLIC_OUTLINK_ERROR_TEXT);

    const sanitizedHistory = sanitizeOutLinkChatHistoryItem(
      {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [
          { text: { content: `hi [${citeId}](CITE)` } },
          {
            tools: [
              {
                id: 't1',
                toolName: 'T',
                toolAvatar: '',
                functionName: 'f',
                params: '',
                response: ''
              }
            ]
          }
        ],
        customFeedbacks: ['secret'],
        isFeedbackRead: true,
        deleteTime: new Date(),
        errorMsg: 'raw error'
      },
      { showCite: false, isPlugin: false, showRunningStatus: false }
    );
    expect(sanitizedHistory).not.toHaveProperty('customFeedbacks');
    expect(sanitizedHistory).not.toHaveProperty('isFeedbackRead');
    expect(sanitizedHistory).not.toHaveProperty('deleteTime');
    expect(sanitizedHistory.errorMsg).toBe(PUBLIC_OUTLINK_ERROR_TEXT);
    expect(sanitizedHistory.value).toEqual([{ text: { content: 'hi ' } }]);
  });

  it('hydrates offloaded subagent items and surfaces HTTP 503 without internal path on S3 failure', async () => {
    const run = {
      _id: '507f1f77bcf86cd799439014',
      teamId,
      subSessionId,
      targetAppId: appId,
      rootSourceType: ChatSourceTypeEnum.app,
      rootSourceId: appId,
      rootChatId: chatId,
      rootChatItemDataId: dataId,
      runSeq: 1,
      input: [],
      steps: [],
      offloadKey: `chat-response-offload/app/${appId}/subagent/507f1f77bcf86cd799439014_payload.json.gz`
    };
    mocks.findRunsBySubSession.mockResolvedValue([run]);
    mocks.hydrateSubagentRuns.mockResolvedValueOnce([
      { ...run, steps: [{ text: { content: 'subagent hydrated step' } }] }
    ]);

    const steps = await getSubagentItemsHandler(
      createNextHttpContext({
        method: 'GET',
        query: { appId, chatId, subSessionId, runSeq: '1' }
      }).req
    );
    expect(steps).toEqual([{ text: { content: 'subagent hydrated step' } }]);

    mocks.hydrateSubagentRuns.mockRejectedValueOnce(
      new ApiHttpError(503, CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE)
    );
    await expect(
      getSubagentItemsHandler(
        createNextHttpContext({
          method: 'GET',
          query: { appId, chatId, subSessionId, runSeq: '1' }
        }).req
      )
    ).rejects.toMatchObject({
      statusCode: 503,
      message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
    });
  });
});
