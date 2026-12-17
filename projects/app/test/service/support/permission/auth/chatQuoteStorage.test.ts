import { expect, it } from 'vitest';
import { Types } from 'mongoose';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { MongoChatItem } from '@fastgpt/service/core/chat/chatItemSchema';
import { MongoChatItemResponse } from '@fastgpt/service/core/chat/chatItemResponseSchema';
import {
  getChatItemResponseRows,
  getQuoteAuthProjection
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import { getCitedQuoteKeysInChatItem } from '@/service/support/permission/auth/chat';

it('projects only citation fields and prefers persisted rows to historical inline quotes', async () => {
  const teamId = new Types.ObjectId().toHexString();
  const appId = new Types.ObjectId().toHexString();
  const collectionId = new Types.ObjectId();
  const id = new Types.ObjectId();
  const sourceType = ChatSourceTypeEnum.app;
  const chatId = 'quote-storage';
  const chatItemDataId = 'answer';
  const query = { sourceType, sourceId: appId, chatId, chatItemDataId };
  const base = { teamId, sourceType, appId, chatId };
  const node = {
    id: 'search',
    moduleType: FlowNodeTypeEnum.datasetSearchNode,
    quoteList: [{ id, collectionId, q: 'body' }],
    historyPreview: ['history'],
    retrievalResults: [{ id, collectionId }]
  };
  const item = await MongoChatItem.create({
    ...base,
    tmbId: new Types.ObjectId(),
    dataId: chatItemDataId,
    obj: ChatRoleEnum.AI,
    value: [{ text: { content: '[' + id.toHexString().toUpperCase() + '](CITE)' } }],
    responseData: [node]
  });
  const inline = await MongoChatItem.findById(
    item._id,
    getQuoteAuthProjection('responseData')
  ).lean<{ responseData?: unknown } | null>();
  const projected = { id: node.id, moduleType: node.moduleType, quoteList: [{ id, collectionId }] };
  expect(inline?.responseData).toEqual([projected]);
  expect((await getCitedQuoteKeysInChatItem(query)).allowedKeys).toEqual(
    new Set([String(collectionId) + ':' + String(id)])
  );
  const otherId = new Types.ObjectId();
  await MongoChatItemResponse.create({
    ...base,
    chatItemDataId,
    data: { ...node, quoteList: [{ id: otherId, collectionId, q: 'body' }] }
  });
  const rows = await getChatItemResponseRows({ ...query, mode: 'quoteAuth' });
  expect(rows.map((row) => row.data)).toEqual([
    { ...projected, quoteList: [{ id: otherId, collectionId }] }
  ]);
  expect((await getCitedQuoteKeysInChatItem(query)).allowedKeys.size).toBe(0);
});
