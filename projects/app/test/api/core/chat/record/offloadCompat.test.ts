import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  GetChatTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import {
  filterNodeResponseTreeData,
  filterOutLinkPluginNodeResponseData
} from '@fastgpt/service/core/chat/responseProjection';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  ApiHttpError,
  CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE
} from '@fastgpt/service/common/http/apiError';
import { sanitizeOutLinkChatHistoryItem } from '@/service/core/chat/publicHistory';
import { filterWorkflowFinalResponseData } from '@/service/core/workflow/nodeResponse';

const mocks = vi.hoisted(() => ({
  authChatTargetCrud: vi.fn(),
  findTypeById: vi.fn(),
  findAiInlineResponseByDataId: vi.fn(),
  findRunsBySubSession: vi.fn(),
  getChatItems: vi.fn(),
  getChatItemResponseData: vi.fn(),
  hydrateSubagentRuns: vi.fn(),
  addPreviewUrlToChatItems: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({ NextAPI: (handler: unknown) => handler }));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: (token: { name: string }) =>
    ({
      AppRepository: { findTypeById: mocks.findTypeById },
      ChatItemRepository: { findAiInlineResponseByDataId: mocks.findAiInlineResponseByDataId },
      ChatSubagentItemRepository: { findRunsBySubSession: mocks.findRunsBySubSession }
    })[token.name] ?? {}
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

const [appId, teamId, subSessionId, citeId] = [11, 12, 13, 99].map(
  (n) => `507f1f77bcf86cd7994390${n}`
);
const [chatId, dataId] = ['chat-plugin-1', 'ai-data-1'];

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
    runningTime: 1.2,
    totalPoints: 0.5,
    pluginOutput: { answer: 'ok' }
  }
];

const postReq = (body: Record<string, unknown>) => createNextHttpContext({ body }).req;
const fail503 = { statusCode: 503, message: CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE };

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
      postReq({ appId, chatId, pageSize: 20, responseDetailMode: 'preview' })
    );
    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ nodeResponseMode: 'preview' })
    );
    expect(previewRes.list[0].responseData).toBeUndefined();

    mocks.getChatItems.mockClear();
    const legacyRes = await getRecordsV2Handler(postReq({ appId, chatId, pageSize: 500 }));
    expect(mocks.getChatItems).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 500, nodeResponseMode: 'full' })
    );
    expect(legacyRes.list[0].responseData).toHaveLength(3);

    mocks.getChatItems.mockRejectedValueOnce(new ApiHttpError(503, fail503.message));
    await expect(
      getRecordsV2Handler(postReq({ appId, chatId, pageSize: 500 }))
    ).rejects.toMatchObject(fail503);
  });

  it('sanitizes outLink plugin responses, showCite=false dataset text/CITE, tree errors, and history item whitelists', async () => {
    const outLinkAuth = {
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      authType: AuthUserTypeEnum.outLink,
      showCite: false,
      showRunningStatus: false,
      canWrite: false
    };
    mocks.authChatTargetCrud.mockResolvedValue(outLinkAuth);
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

    const v2 = await getRecordsV2Handler(postReq({ appId, chatId, pageSize: 20 }));
    const paged = await getPaginationRecordsHandler(
      postReq({ appId, chatId, offset: 0, pageSize: 20 })
    );
    const outLinkResReq = () =>
      createNextHttpContext({
        method: 'GET',
        query: { appId, chatId, dataId, shareId: 'share-1', outLinkUid: 'uid-1' }
      }).req;
    const resData = await getResDataHandler(outLinkResReq());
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
      for (const k of ['httpResult', 'headers', 'codeLog', 'toolRes'])
        expect(responses[0]).not.toHaveProperty(k);
      expect(responses[0].textOutput).not.toContain('(CITE)');
      expect(responses[0].reasoningText).not.toContain('(CITE)');
      expect(responses[0].errorText).toBe(PUBLIC_OUTLINK_ERROR_TEXT);
      expect(responses[1]).not.toHaveProperty('textOutput');
      expect([
        responses[2].pluginOutput,
        responses[2].runningTime,
        responses[2].totalPoints
      ]).toEqual([{ answer: 'ok' }, 1.2, 0.5]);
    }

    // Read-lenient compat: legacy sparse/null & showCite=true empty quote IDs return normalized values
    mocks.authChatTargetCrud.mockResolvedValueOnce({ ...outLinkAuth, showCite: true });
    mocks.getChatItemResponseData.mockResolvedValueOnce([
      {
        id: 'leg-1',
        moduleType: 'legacyUnknownNode',
        runningTime: null,
        totalPoints: null,
        textOutput: null
      },
      {
        ...samplePluginResponses[1],
        quoteList: [{ id: '', datasetId: '', collectionId: '', sourceName: 'a.md', q: 'q' }]
      },
      samplePluginResponses[2]
    ]);
    const leg = await getResDataHandler(outLinkResReq());
    expect([
      leg.length,
      leg[0].nodeId,
      leg[0].moduleType,
      'runningTime' in leg[0],
      'totalPoints' in leg[0],
      leg[1].quoteList?.[0]?.id,
      leg[2].pluginOutput
    ]).toEqual([3, '', FlowNodeTypeEnum.emptyNode, false, false, '', { answer: 'ok' }]);

    // Reject invalid pluginOutput or invalid runningTime/totalPoints (root & nested children/pluginDetail)
    const out = samplePluginResponses[2];
    for (const bad of [
      { ...out, pluginOutput: ['bad'] },
      { ...out, pluginOutput: null },
      { ...out, runningTime: { ms: 1 } },
      { ...out, totalPoints: [1] }
    ]) {
      for (const rows of [
        [...samplePluginResponses.slice(0, 2), bad],
        [{ ...samplePluginResponses[0], childrenResponses: [bad] }],
        [{ ...samplePluginResponses[0], pluginDetail: [bad] }]
      ]) {
        mocks.getChatItemResponseData.mockResolvedValueOnce(rows);
        await expect(getResDataHandler(outLinkResReq())).rejects.toThrow(PUBLIC_OUTLINK_ERROR_TEXT);
      }
    }

    const withCite = filterOutLinkPluginNodeResponseData({
      nodeResponses: samplePluginResponses,
      responseDetail: true
    });
    expect([withCite[0]?.toolRes, withCite[1]?.textOutput]).toEqual([
      { citeLinks: [{ name: 'Cite', url: 'https://example.com' }] },
      'private dataset chunk text'
    ]);

    const treeOutLink = filterNodeResponseTreeData({
      nodeResponses: [
        samplePluginResponses[2],
        { ...samplePluginResponses[1], errorText: 'secret db err' }
      ],
      responseDetail: false,
      isOutLink: true
    });
    expect(treeOutLink[1]?.errorText).toBe(PUBLIC_OUTLINK_ERROR_TEXT);

    const toolItem = {
      id: 't1',
      toolName: 'T',
      toolAvatar: '',
      functionName: 'f',
      params: '',
      response: ''
    };
    const sanitizedHistory = sanitizeOutLinkChatHistoryItem(
      {
        dataId,
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: `hi [${citeId}](CITE)` } }, { tools: [toolItem] }],
        customFeedbacks: ['secret'],
        isFeedbackRead: true,
        deleteTime: new Date(),
        errorMsg: 'raw error'
      },
      { showCite: false, isPlugin: false, showRunningStatus: false }
    );
    for (const k of ['customFeedbacks', 'isFeedbackRead', 'deleteTime'])
      expect(sanitizedHistory).not.toHaveProperty(k);
    expect([sanitizedHistory.errorMsg, sanitizedHistory.value]).toEqual([
      PUBLIC_OUTLINK_ERROR_TEXT,
      [{ text: { content: 'hi ' } }]
    ]);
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
      offloadKey: `chat-response-offload/app/${appId}/subagent/507f1f77bcf86cd799439014.json.gz`
    };
    const subReq = () =>
      createNextHttpContext({ method: 'GET', query: { appId, chatId, subSessionId, runSeq: '1' } })
        .req;
    mocks.findRunsBySubSession.mockResolvedValue([run]);
    mocks.hydrateSubagentRuns.mockResolvedValueOnce([
      { ...run, steps: [{ text: { content: 'subagent hydrated step' } }] }
    ]);
    expect(await getSubagentItemsHandler(subReq())).toEqual([
      { text: { content: 'subagent hydrated step' } }
    ]);
    mocks.hydrateSubagentRuns.mockRejectedValueOnce(new ApiHttpError(503, fail503.message));
    await expect(getSubagentItemsHandler(subReq())).rejects.toMatchObject(fail503);
  });

  it('prunes uncited external quotes, retrievalResults, fingerprint, and dataset textOutput on outLink workflowTool with showFullText=false', async () => {
    const citedExt = {
      id: 'ext-cited',
      datasetId: 'ds-ext',
      collectionId: 'external:ds-ext:doc-1',
      sourceName: 'Cited.pdf',
      q: 'should never appear',
      chunkIndex: 0,
      score: [],
      externalTargetFingerprint: 'v1:fp-secret',
      metadata: { internalOnly: 'leak' },
      externalSource: {
        documentId: 'doc-1',
        sourceUrl: 'https://internal.example.com/secret',
        chunkId: 'rc-1',
        capabilities: { getChunks: true, getDocument: true }
      }
    };
    const uncitedExt = { ...citedExt, id: 'ext-uncited', sourceName: 'Uncited.pdf' };
    const pluginWithExternalQuotes = [
      {
        ...samplePluginResponses[1],
        quoteList: [citedExt, uncitedExt],
        retrievalResults: [{ ...citedExt, id: 'ext-cand' }]
      },
      samplePluginResponses[2]
    ];

    const filtered = filterOutLinkPluginNodeResponseData({
      nodeResponses: pluginWithExternalQuotes,
      responseDetail: true,
      showFullText: false,
      aiResponseValue: [{ text: { content: 'Answer from [ext-cited](CITE)' } }]
    });

    expect(filtered[0]).not.toHaveProperty('textOutput');
    expect(filtered[0]).not.toHaveProperty('retrievalResults');
    expect(filtered[0]?.quoteList).toEqual([
      {
        id: 'ext-cited',
        datasetId: 'ds-ext',
        collectionId: 'external:ds-ext:doc-1',
        sourceName: 'Cited.pdf',
        chunkIndex: 0,
        score: [],
        externalSource: { capabilities: { getChunks: true } }
      }
    ]);
    expect(filtered[1]?.pluginOutput).toEqual({ answer: 'ok' });

    const finalFiltered = filterWorkflowFinalResponseData({
      responseData: pluginWithExternalQuotes,
      responseAllData: false,
      responseDetail: true,
      isOutLink: true,
      isPlugin: true,
      showFullText: false,
      aiResponseValue: [{ text: { content: 'Answer from [ext-cited](CITE)' } }]
    });
    expect(finalFiltered[0]?.quoteList).toEqual(filtered[0]?.quoteList);
    expect(finalFiltered[0]).not.toHaveProperty('retrievalResults');
  });
});
