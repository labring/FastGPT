import { expect, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { ChatResponseStorageUnavailableError } from '@fastgpt/service/common/http/apiError';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getS3ChatResponseOffloadSource } from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import * as lazyRead from '@fastgpt/service/core/chat/nodeResponseLazyRead';
import type { NodeResponseLocatorContext } from '@fastgpt/service/core/chat/nodeResponseLocator';
import { WorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';

export type ResponseNodeInput = ChatHistoryItemResType & { runId?: string; runEpoch?: number };
type NodeParams = Parameters<typeof lazyRead.getChatItemResponseNode>[0];
type ReadOpts = Pick<NodeParams, 'parentId' | 'locator'>;
export const BIG_TEXT = 'x'.repeat(70_000);
export const findById = <T extends { id?: string }>(list: readonly T[], id: string) =>
  list.find((item) => item.id === id);
type Extra = Partial<ResponseNodeInput>;
export const makeNode = (id: string, extra?: Extra): ResponseNodeInput => {
  const base = { id, nodeId: id, moduleName: id, moduleType: FlowNodeTypeEnum.chatNode };
  return { ...base, ...extra };
};
export const bigNode = (id: string, e?: Extra) => makeNode(id, { textOutput: BIG_TEXT, ...e });
export const toolNode = (id: string, e?: Extra) =>
  makeNode(id, { moduleType: FlowNodeTypeEnum.tool, ...e });
export const withKids = (id: string, list: ResponseNodeInput[]) =>
  makeNode(id, { childrenResponses: list });
export const responseCollection = (name = 'chat_item_responses') =>
  connectionMongo.connection.db!.collection(name);

export const createLazyReadFixture = () => {
  const [teamId, sourceId] = [createEntityId(), createEntityId()];
  const baseScope = { teamId, sourceType: ChatSourceTypeEnum.app, sourceId };
  const locatorContext: NodeResponseLocatorContext = { teamId, accessScope: 'internal' };
  const [teamOid, appObjectId] = [new Types.ObjectId(teamId), new Types.ObjectId(sourceId)];
  const baseDoc = { teamId: teamOid, sourceType: ChatSourceTypeEnum.app, appId: appObjectId };
  const scopeOf = (chatId: string) => ({ ...baseScope, chatId, chatItemDataId: chatId });
  const s3Store = new Map<string, unknown>();
  const s3Source = getS3ChatResponseOffloadSource();
  let readSpy: ReturnType<typeof vi.spyOn>;
  const col = responseCollection;
  const clearScope = () => {
    const f = { appId: appObjectId };
    return Promise.all([col().deleteMany(f), col('chats').deleteMany(f)]);
  };
  const stubS3 = () => {
    s3Store.clear();
    vi.spyOn(s3Source, 'uploadPayload').mockImplementation(async ({ key, payload }) => {
      s3Store.set(key, structuredClone(payload));
      return { key, rawBytes: 128, compressedBytes: 64 };
    });
    vi.spyOn(s3Source, 'confirmPersisted').mockResolvedValue(1);
    readSpy = vi.spyOn(s3Source, 'readPayload').mockImplementation(async ({ key }) => {
      if (s3Store.has(key)) return structuredClone(s3Store.get(key));
      throw new ChatResponseStorageUnavailableError();
    });
    return readSpy;
  };
  const expectS3 = async <T>(expected: number, run: () => Promise<T>) => {
    readSpy.mockClear();
    const result = await run();
    expect(readSpy).toHaveBeenCalledTimes(expected);
    return result;
  };
  const insertRawRows = (chatId: string, rows: Record<string, unknown>[]) => {
    const meta = { ...baseDoc, chatId, chatItemDataId: chatId };
    return col().insertMany(rows.map((r) => ({ _id: new Types.ObjectId(), ...meta, ...r })));
  };
  const writeChatNodes = async (chatId: string, nodes: ResponseNodeInput[]) => {
    const chatDoc = { ...baseDoc, chatId, userId: teamOid, tmbId: teamOid, title: chatId };
    await col('chats').insertOne(chatDoc);
    const scope = scopeOf(chatId);
    const writer = new WorkflowNodeResponseWriter(scope);
    await writer.record(nodes);
    await writer.close();
    const docs = await col().find({ appId: appObjectId, chatId }).sort({ _id: 1 }).toArray();
    const offloadKeyOf = (id: string) =>
      String(docs.find((d) => d.data?.id === id)?.offloadKey ?? '');
    const skeleton = (opts?: { hydratePluginOutput?: boolean }) =>
      lazyRead.getChatItemResponseSkeleton({ ...scope, locatorContext, ...opts });
    const read = (nodeResponseId: string, opts?: ReadOpts) =>
      lazyRead.getChatItemResponseNode({ ...scope, locatorContext, nodeResponseId, ...opts });
    return { scope, docs, offloadKeyOf, skeleton, read };
  };
  const meta = { baseScope, locatorContext, appObjectId, scopeOf, s3Store, s3Source };
  return { ...meta, clearScope, stubS3, expectS3, insertRawRows, writeChatNodes };
};
