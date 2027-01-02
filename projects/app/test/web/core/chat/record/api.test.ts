import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET, POST } from '@/web/common/api/request';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatFileTypeEnum, ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  delChatRecordById,
  getChatRecords,
  getChatResDataNode,
  getChatResDataSkeleton,
  getCollectionQuote,
  getCollectionQuotePage,
  getQuoteDataList
} from '@/web/core/chat/record/api';
import {
  DeleteChatRecordBodySchema,
  GetCollectionQuoteBodySchema,
  GetQuoteBodySchema,
  GetRecordsV2BodySchema,
  GetResDataNodeQuerySchema,
  GetResDataSkeletonQuerySchema
} from '@fastgpt/global/openapi/core/chat/record/api';

vi.mock('@/web/common/api/request', () => ({
  DELETE: vi.fn(async () => undefined),
  GET: vi.fn(async () => undefined),
  POST: vi.fn(async () => undefined)
}));

const outLinkAuthData = { shareId: 'share-1', outLinkUid: 'visitor-1' };
const appId = '68ad85a7463006c963799a05';
const chatId = 'chat-1';

beforeEach(() => vi.clearAllMocks());

describe('delChatRecordById', () => {
  it.each([
    { name: 'app', target: { appId } },
    { name: 'skill', target: { skillId: appId } },
    { name: 'outlink', target: { outLinkAuthData } }
  ])('sends a schema-valid JSON body for $name chat', async ({ target }) => {
    const body = { ...target, chatId, contentIds: ['question', 'answer'] };
    await delChatRecordById(body);

    expect(DELETE).toHaveBeenCalledWith({
      url: '/core/chat/record/delete',
      data: body,
      config: { dataAsBody: true }
    });
    const sentBody = vi.mocked(DELETE).mock.calls[0][0].data;
    expect(DeleteChatRecordBodySchema.safeParse(sentBody).success).toBe(true);
  });
});

describe('getChatResDataSkeleton & getChatResDataNode', () => {
  it('serializes outlink auth, normalizes unknown response enums, preserves offloaded, and rejects malformed payloads', async () => {
    const getMock = vi.mocked(GET);
    const baseItem = { id: 'res-1', nodeId: 'node-1', moduleName: 'Search', offloaded: true };
    const humanMsg = { obj: ChatRoleEnum.Human, value: 'hi' };
    const rawMeta = { moduleType: 'futureNodeType', agentPlanStatus: 'future_plan_status' };
    const rawHist = [humanMsg, { obj: 'Tool', value: 'tool output' }];
    getMock.mockResolvedValueOnce([
      { ...baseItem, ...rawMeta, searchMode: 'futureSearchMode', historyPreview: rawHist }
    ]);
    const skelQ = { chatId, dataId: 'answer', outLinkAuthData, hydratePluginOutput: true };
    const skel = await getChatResDataSkeleton(skelQ);
    const skelParams = { ...skelQ, outLinkAuthData: JSON.stringify(outLinkAuthData) };
    expect(GET).toHaveBeenCalledWith({
      url: '/core/chat/record/getResDataSkeleton',
      params: skelParams
    });
    const sentSkel = GetResDataSkeletonQuerySchema.parse(getMock.mock.calls[0][0].params);
    const sentPair = [sentSkel.outLinkAuthData, sentSkel.hydratePluginOutput];
    expect(sentPair).toEqual([outLinkAuthData, true]);
    expect(Object.hasOwn(skel[0]!, 'agentPlanStatus')).toBe(false);
    const expHist = [humanMsg, { obj: UNKNOWN_ENUM_VALUE, value: 'tool output' }];
    expect(skel[0]).toEqual({
      ...baseItem,
      moduleType: FlowNodeTypeEnum.emptyNode,
      searchMode: UNKNOWN_ENUM_VALUE,
      historyPreview: expHist
    });
    getMock.mockResolvedValueOnce(null);
    await expect(getChatResDataSkeleton(skelQ)).rejects.toThrow(TypeError);

    const c1Raw = { id: 'c1', nodeId: 'c1', parentId: 'n1', moduleName: 'C' };
    getMock.mockResolvedValueOnce([{ ...c1Raw, moduleType: 'futureNodeType' }]);
    const nodeQ = { appId, chatId, dataId: 'answer', nodeResponseId: 'c1', parentId: 'n1' };
    const [node] = await getChatResDataNode(nodeQ);
    expect(GET).toHaveBeenLastCalledWith({
      url: '/core/chat/record/getResDataNode',
      params: nodeQ
    });
    const parsedNodeQ = GetResDataNodeQuerySchema.parse(getMock.mock.calls[2][0].params);
    expect(parsedNodeQ.nodeResponseId).toBe('c1');
    expect(node).toMatchObject({
      id: 'c1',
      parentId: 'n1',
      moduleType: FlowNodeTypeEnum.emptyNode
    });
    getMock.mockResolvedValueOnce(null);
    await expect(getChatResDataNode(nodeQ)).rejects.toThrow(TypeError);
  });
});

describe('getChatRecords', () => {
  const controller = new AbortController();
  it('keeps outlink auth as an object in the records body and normalizes unknown human file types', async () => {
    vi.mocked(POST).mockResolvedValueOnce({
      total: 2,
      hasMorePrev: false,
      hasMoreNext: false,
      prevCursor: null,
      nextCursor: null,
      list: [
        {
          dataId: 'q1',
          obj: ChatRoleEnum.Human,
          value: [
            { text: { content: 'hi' } },
            { file: { type: 'future_file', url: 'https://example.com/a.bin' } }
          ]
        },
        {
          dataId: 'a1',
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'hello' } }]
        }
      ]
    });
    const body = { chatId, outLinkAuthData };
    const result = await getChatRecords(body, controller);

    expect(POST).toHaveBeenCalledWith({
      url: '/core/chat/record/getRecords_v2',
      data: body,
      config: { cancelToken: controller }
    });
    expect(GetRecordsV2BodySchema.safeParse(vi.mocked(POST).mock.calls[0][0].data).success).toBe(
      true
    );
    const firstItem = result.list[0];
    expect(firstItem?.obj).toBe(ChatRoleEnum.Human);
    if (firstItem?.obj === ChatRoleEnum.Human) {
      expect(firstItem.value[1]?.file?.type).toBe(ChatFileTypeEnum.unknown);
    }

    vi.mocked(POST).mockResolvedValueOnce(null);
    await expect(getChatRecords(body)).rejects.toThrow(TypeError);
  });
});

describe('getQuoteDataList', () => {
  it('keeps outlink auth as an object in the quote body', async () => {
    const body = {
      chatId,
      outLinkAuthData,
      chatItemDataId: 'answer',
      datasetDataIdList: [appId],
      collectionIdList: [appId]
    };
    await getQuoteDataList(body);

    expect(POST).toHaveBeenCalledWith({ url: '/core/chat/record/getQuote', data: body });
    expect(GetQuoteBodySchema.safeParse(vi.mocked(POST).mock.calls[0][0].data).success).toBe(true);
  });
});

describe('getCollectionQuote', () => {
  const controller = new AbortController();
  it('maps zero anchor and both quote cursors without changing the HTTP contract', async () => {
    const params = { chatId, outLinkAuthData, chatItemDataId: 'answer', collectionId: appId };
    vi.mocked(POST).mockResolvedValueOnce({
      list: [
        { id: 'a', anchor: 0, index: 2 },
        { id: 'b', anchor: 3, index: 4 }
      ],
      hasMorePrev: true,
      hasMoreNext: true
    });
    const result = await getCollectionQuotePage(
      { params, position: { direction: 'initial', cursor: { id: 'a', anchor: 0 }, pageSize: 20 } },
      controller
    );
    expect(POST).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ initialId: 'a', anchor: 0 }),
        config: { cancelToken: controller }
      })
    );
    expect(result.prevCursor).toEqual({ id: 'a', anchor: 0 });
    expect(result.nextCursor).toEqual({ id: 'b', anchor: 3 });
  });
  it('keeps outlink auth as an object in the collection quote body', async () => {
    const body = {
      chatId,
      outLinkAuthData,
      chatItemDataId: 'answer',
      collectionId: appId,
      pageSize: 20
    };
    await getCollectionQuote(body, controller);

    expect(POST).toHaveBeenCalledWith({
      url: '/core/chat/record/getCollectionQuote',
      data: body,
      config: { cancelToken: controller }
    });
    expect(
      GetCollectionQuoteBodySchema.safeParse(vi.mocked(POST).mock.calls[0][0].data).success
    ).toBe(true);
  });
});
