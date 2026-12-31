import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import type { ChatItemRepository } from '@fastgpt/dal/db/repos/chatItem/repo.type';
import type { ChatItemResponseRepository } from '@fastgpt/dal/db/repos/chatItemResponse/repo.type';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import * as recordApi from '@fastgpt/global/openapi/core/chat/record/api';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import * as apiError from '@fastgpt/service/common/http/apiError';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import * as s3Offload from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import { WorkflowNodeResponseWriter } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';
import { createNextHttpContext } from '@test/utils/httpFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const chatItem: Partial<ChatItemRepository> = {};
  const app: Partial<AppRepository> = {};
  const response: Partial<ChatItemResponseRepository> = {};
  return { chatItem, app, response, auth: vi.fn(), rows: vi.fn() };
});
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createDalRepoContainerMock: wrap } =
    await import('@fastgpt/service/test/utils/dalRepoMock');
  let mod = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  mod = wrap({ actual: mod, tokenName: 'ChatItemRepository', overrides: mocks.chatItem });
  mod = wrap({ actual: mod, tokenName: 'AppRepository', overrides: mocks.app });
  return wrap({ actual: mod, tokenName: 'ChatItemResponseRepository', overrides: mocks.response });
});
vi.mock('@/service/middleware/entry', () => ({ NextAPI: (fn: unknown) => fn }));
vi.mock('@fastgpt/service/core/chat/auth', () => ({ authChatTargetCrud: mocks.auth }));

import legacyGetResDataAlias from '@/pages/api/core/chat/getResData';
import { handler as getFullHandler } from '@/pages/api/core/chat/record/getResData';
import { handler as getNodeHandler } from '@/pages/api/core/chat/record/getResDataNode';
import { handler as getSkeletonHandler } from '@/pages/api/core/chat/record/getResDataSkeleton';

const NodeType = FlowNodeTypeEnum;
const [teamId, appId, chatId, dataId] = [createEntityId(), createEntityId(), 'chat-lazy', 'ai-1'];
const outLinkAuth = JSON.stringify({ shareId: 'share-1', outLinkUid: 'u-1' });
const baseScope = { teamId, sourceType: ChatSourceTypeEnum.app, sourceId: appId };
type NodeExtra = Partial<ChatHistoryItemResType>;
const makeNode = (id: string, extra?: NodeExtra): ChatHistoryItemResType => {
  const base = { id, nodeId: id, moduleName: id, moduleType: NodeType.chatNode };
  return { ...base, ...extra };
};
const dsNode = (id: string, e?: NodeExtra) =>
  makeNode(id, { moduleType: NodeType.datasetSearchNode, ...e });
const qBase = { datasetId: 'ds-ext', q: 'q', a: '', chunkIndex: 0, score: [] };
const makeQuote = (id: string, extra?: Record<string, unknown>) => {
  const ext = { collectionId: `external:ds-ext:${id}`, sourceName: `${id}.md` };
  const sec = {
    externalTargetFingerprint: `v1:secret-${id}`,
    externalSource: { pluginName: 'Dify' }
  };
  return { id, ...qBase, ...ext, ...sec, ...extra };
};
const citedMeta = { pluginName: 'Dify', sourceUrl: 'https://example.com/1', documentId: 'doc-1' };
const citedExt = {
  ...citedMeta,
  chunkId: 'c-1',
  capabilities: { getDocument: true, getChunks: true }
};
const citedQuote = makeQuote('ext-cited', {
  metadata: { internalKey: 'secret-meta' },
  externalSource: citedExt
});
const uncitedQuote = makeQuote('ext-uncited', { chunkIndex: 1 });
const keyOf = (rowId: string) =>
  s3Offload.buildChatResponseOffloadKey({ ...baseScope, kind: 'response', rowId });
const makeRow = (data: Record<string, unknown>, offId?: string) => {
  const base = { _id: offId ?? createEntityId(), chatItemDataId: dataId, data };
  return offId ? { ...base, offloadKey: keyOf(offId) } : base;
};
type Query = Partial<Record<string, string | string[]>>;
const reqOf = (q: Query): ApiRequestProps =>
  createNextHttpContext({ method: 'GET', query: { chatId, dataId, ...q } }).req;
const outLinkReq = (q?: Query) => reqOf({ outLinkAuthData: outLinkAuth, ...q });
const internalReq = (q?: Query) => reqOf({ appId, ...q });
const mockAuth = (e: Record<string, unknown>) =>
  mocks.auth.mockResolvedValue({ ...baseScope, ...e });
const locatorOf = (n?: object) =>
  n && 'nodeLocator' in n && typeof n.nodeLocator === 'string' ? n.nodeLocator : '';
const expectSchemas = (skeleton: unknown, node: unknown) => {
  expect(recordApi.GetResDataSkeletonResponseSchema.safeParse(skeleton).success).toBe(true);
  expect(recordApi.GetResDataNodeResponseSchema.safeParse(node).success).toBe(true);
};
const expect400 = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ statusCode: 400 });
const secretRe = /externalTargetFingerprint|ext-uncited|secret-meta|https:\/\/example\.com/;
const pubExt = { pluginName: 'Dify', capabilities: { getChunks: true } };
const publicCited = { id: 'ext-cited', externalSource: pubExt };
const outFlags = { showCite: true, showFullText: false, canDownloadSource: false };
const restrictedOut = { authType: AuthUserTypeEnum.outLink, ...outFlags };

describe('getResDataSkeleton & getResDataNode API routes (4 scopes & #9031)', () => {
  const s3Store = new Map<string, unknown>();
  let readSpy: ReturnType<typeof vi.spyOn>;
  const getOutNode = (q: Query) => getNodeHandler(outLinkReq(q));
  const getIntNode = (q: Query) => getNodeHandler(internalReq(q));
  beforeEach(() => {
    vi.resetAllMocks();
    s3Store.clear();
    const obj = ChatRoleEnum.AI;
    const mockVal = (v: unknown) => vi.fn().mockResolvedValue(v);
    Object.assign(mocks.chatItem, {
      findAiInlineResponseByDataId: mockVal({ _id: createEntityId(), obj, dataId }),
      findByDataId: mockVal({ obj, value: [{ text: { content: 'See [ext-cited](CITE)' } }] })
    });
    mocks.app.findTypeById = mockVal(AppTypeEnum.simple);
    mocks.response.listByChatItemDataIds = mocks.rows;
    readSpy = vi
      .spyOn(s3Offload.getS3ChatResponseOffloadSource(), 'readPayload')
      .mockImplementation(async ({ key }) => {
        if (s3Store.has(key)) return structuredClone(s3Store.get(key));
        throw new apiError.ChatResponseStorageUnavailableError();
      });
  });
  afterEach(() => {
    readSpy.mockRestore();
    [mocks.chatItem, mocks.app, mocks.response].forEach((r) => resetDalRepoOverrides<object>(r));
  });

  it('outLink workflowTool: keeps offloaded/locator, strips debug fields & enforces #9031', async () => {
    const rowId = createEntityId();
    const httpType = NodeType.httpRequest468;
    const child = makeNode('c1', { parentId: 'p1', moduleType: httpType, errorText: 'secret' });
    const quotes = [citedQuote, uncitedQuote];
    const root = dsNode('p1', { runningTime: 1.1, quoteList: quotes, childrenResponses: [child] });
    const fullChild = { ...child, httpResult: { token: 'leak' }, pluginOutput: { child: 'ok' } };
    const s3Sec = { httpResult: { secret: 'hide' }, codeLog: 'secret-log' };
    const s3Rest = { pluginOutput: { result: 'safe-out' }, retrievalResults: [uncitedQuote] };
    s3Store.set(keyOf(rowId), { ...root, ...s3Sec, ...s3Rest, childrenResponses: [fullChild] });
    mockAuth({ ...restrictedOut, app: { type: AppTypeEnum.workflowTool } });
    mocks.rows.mockResolvedValue([makeRow(root, rowId)]);
    const outChild = { id: 'c1', errorText: PUBLIC_OUTLINK_ERROR_TEXT };
    const skeleton = await getSkeletonHandler(outLinkReq());
    expect([readSpy.mock.calls.length, Boolean(locatorOf(skeleton[0]))]).toEqual([0, true]);
    const baseExp = { id: 'p1', quoteList: [publicCited] };
    const skelKids = [{ ...outChild, offloaded: true }];
    expect(skeleton[0]).toMatchObject({ ...baseExp, offloaded: true, runningTime: 1.1 });
    expect(skeleton[0]?.childrenResponses).toMatchObject(skelKids);
    expect(JSON.stringify(skeleton)).not.toMatch(/offloadKey|chat-response-offload\//);
    const nodeRes = await getOutNode({ nodeResponseId: 'c1', parentId: 'p1' });
    expect(readSpy).toHaveBeenCalledTimes(1);
    expectSchemas(skeleton, nodeRes);
    const nodeKids = [{ ...outChild, pluginOutput: { child: 'ok' } }];
    expect(nodeRes[0]).toMatchObject({ ...baseExp, pluginOutput: { result: 'safe-out' } });
    expect(nodeRes[0]?.childrenResponses).toMatchObject(nodeKids);
    expect(JSON.stringify([skeleton, nodeRes])).not.toMatch(secretRe);
    expect(JSON.stringify(nodeRes)).not.toMatch(/httpResult|codeLog|nodeLocator/);
  });

  it('outLink non-plugin: blocks hidden nodes before S3 read, rejects 400, sanitizes 503 & enforces #9031', async () => {
    const dsRowId = createEntityId();
    const dsMeta = { runningTime: 0.3, errorText: 'raw', quoteList: [citedQuote, uncitedQuote] };
    const ds = dsNode('ds-pub', dsMeta);
    s3Store.set(keyOf(dsRowId), { ...ds, retrievalResults: [uncitedQuote] });
    mockAuth({ ...restrictedOut, app: { type: AppTypeEnum.workflow } });
    const poNullNode = makeNode('po-null', { moduleType: NodeType.pluginOutput });
    const poNullRow = makeRow({ ...poNullNode, pluginOutput: null });
    const offRow = (id: string, extra?: Record<string, unknown>) =>
      makeRow({ ...makeNode(id), ...extra }, createEntityId());
    mocks.rows.mockResolvedValue([
      makeRow(makeNode('loop-1', { moduleType: NodeType.loop })),
      offRow('ds-in-loop', { parentId: 'loop-1', moduleType: NodeType.datasetSearchNode }),
      offRow('code-1', { moduleType: NodeType.code }),
      offRow('agent-1', { moduleType: NodeType.agent }),
      poNullRow,
      makeRow(ds, dsRowId)
    ]);
    const pubSkel = await getSkeletonHandler(outLinkReq());
    const pubNode = await getOutNode({ nodeResponseId: 'ds-pub' });
    const [poNull] = await getOutNode({ nodeResponseId: 'po-null' });
    expectSchemas(pubSkel, pubNode);
    expectSchemas(pubSkel, [poNull]);
    const poGot = [poNull?.moduleType, Object.hasOwn(poNull ?? {}, 'pluginOutput')];
    expect(poGot).toEqual([NodeType.pluginOutput, false]);
    mocks.rows.mockResolvedValueOnce([poNullRow]);
    expect((await getFullHandler(outLinkReq()))[0]?.moduleType).toBe(NodeType.pluginOutput);
    const isAnonDs = (n: (typeof pubSkel)[number]) =>
      n.moduleType === NodeType.datasetSearchNode && !('id' in n) && !locatorOf(n);
    expect(pubSkel.some(isAnonDs)).toBe(true);
    const dsExp = { moduleType: NodeType.datasetSearchNode, runningTime: 0.3 };
    expect(pubNode[0]).toMatchObject({ ...dsExp, errorText: PUBLIC_OUTLINK_ERROR_TEXT });
    expect(pubNode[0]?.quoteList).toMatchObject([publicCited]);
    expect('id' in (pubNode[0] ?? {})).toBe(false);
    expect(JSON.stringify([pubSkel, pubNode])).not.toMatch(secretRe);
    await expect400(getOutNode({ nodeResponseId: 'ds-pub', locator: 'forged.tok' }));
    readSpy.mockClear();
    expect(await getOutNode({ nodeResponseId: 'code-1' })).toEqual([]);
    expect(await getOutNode({ nodeResponseId: 'ds-in-loop', parentId: 'loop-1' })).toEqual([]);
    expect(readSpy).toHaveBeenCalledTimes(0);
    const err503 = { statusCode: 503, message: apiError.CHAT_RESPONSE_OFFLOAD_UNAVAILABLE_MESSAGE };
    await expect(getOutNode({ nodeResponseId: 'agent-1' })).rejects.toMatchObject(err503);
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  it('internal canWrite/!canWrite: rejects tampered locator, strips moderation & #9031 fingerprint (M-9031-1)', async () => {
    const rowId = createEntityId();
    const ds = dsNode('ds-ext', { quoteList: [citedQuote] });
    const modRec = { stage: 'output', verdict: 'block', actionTaken: 'block' };
    s3Store.set(keyOf(rowId), { ...ds, textOutput: 'ok', moderationRecords: [modRec] });
    mocks.rows.mockResolvedValue([makeRow(ds, rowId)]);
    mockAuth({ showCite: true, showFullText: true, canWrite: false });
    const roSkeleton = await getSkeletonHandler(internalReq());
    const roLocator = locatorOf(roSkeleton[0]);
    const badLoc = `${roLocator.slice(0, -1)}${roLocator.endsWith('A') ? 'B' : 'A'}`;
    expect(badLoc).not.toBe(roLocator);
    await expect400(getIntNode({ nodeResponseId: 'ds-ext', locator: badLoc }));
    const roQ = { nodeResponseId: 'ds-ext', locator: roLocator, rowIds: ['forged'] };
    const roNode = await getIntNode(roQ);
    expectSchemas(roSkeleton, roNode);
    expect('moderationRecords' in (roNode[0] ?? {})).toBe(false);
    expect(JSON.stringify([roSkeleton, roNode])).not.toContain('externalTargetFingerprint');
    const expQ = { id: 'ext-cited', externalSource: { pluginName: 'Dify', documentId: 'doc-1' } };
    expect(roNode[0]?.quoteList?.[0]).toMatchObject(expQ);
    mockAuth({ showCite: true, showFullText: true, canWrite: true });
    const rwNode = (await getIntNode({ nodeResponseId: 'ds-ext' }))[0];
    expect(rwNode).toMatchObject({ moderationRecords: [{ stage: 'output' }] });
    expect(legacyGetResDataAlias).toBe(getFullHandler);
  });

  it('outLinkPublic real Mongo: prunes private subtrees pre/post-hydration & legacy (5 cases)', async () => {
    resetDalRepoOverrides<object>(mocks.response);
    const s3Src = s3Offload.getS3ChatResponseOffloadSource();
    const upSpy = vi.spyOn(s3Src, 'uploadPayload').mockImplementation(async ({ key, payload }) => {
      s3Store.set(key, structuredClone(payload));
      return { key, rawBytes: 128, compressedBytes: 64 };
    });
    const cfSpy = vi.spyOn(s3Src, 'confirmPersisted').mockResolvedValue(1);
    const [BIG, dQ] = ['x'.repeat(70_000), { nodeResponseId: 'D', parentId: 'P' }];
    const leakRe = /LEAKED_VALUE|secret-private\.md|9\.99|secret-priv-err/;
    const privQ = makeQuote('ext-cited', { sourceName: 'secret-private.md' });
    const pubD = dsNode('D', { parentId: 'P', runningTime: 0.42, quoteList: [citedQuote] });
    const privMeta = { parentId: 'P', runningTime: 9.99, errorText: 'secret-priv-err' };
    const privD = dsNode('D', { ...privMeta, quoteList: [privQ] });
    const plugOf = (parentId: string, e: NodeExtra) =>
      makeNode('P', { parentId, moduleType: NodeType.pluginModule, ...e });
    const privBase = { pluginOutput: { k: 'LEAKED_VALUE' }, runningTime: 9.99 };
    const privP = (big: boolean) =>
      plugOf('L', { ...privBase, ...(big ? { textOutput: BIG } : {}), childrenResponses: [privD] });
    const pubA = makeNode('A', { moduleType: NodeType.appModule });
    const loopL = makeNode('L', { moduleType: NodeType.loop });
    const pubP = (kids?: ChatHistoryItemResType[]) =>
      plugOf('A', { pluginOutput: { k: 'PUB_OK' }, ...(kids ? { childrenResponses: kids } : {}) });
    const [teamOid, appOid] = [new Types.ObjectId(teamId), new Types.ObjectId(appId)];
    const db = connectionMongo.connection.db!;
    const chatBase = { teamId: teamOid, sourceType: ChatSourceTypeEnum.app, appId: appOid };
    const writeReal = async (cid: string, nodes: ChatHistoryItemResType[]) => {
      await db
        .collection('chats')
        .insertOne({ ...chatBase, chatId: cid, userId: teamOid, tmbId: teamOid, title: cid });
      const w = new WorkflowNodeResponseWriter({ ...baseScope, chatId: cid, chatItemDataId: cid });
      await w.record(nodes);
      await w.close();
      return (q?: Query) => outLinkReq({ chatId: cid, dataId: cid, ...q });
    };
    const noLeak = (v: unknown) => expect(JSON.stringify(v)).not.toMatch(leakRe);
    const outWf = { ...restrictedOut, app: { type: AppTypeEnum.workflow } };
    const readFresh = (req: ReturnType<typeof outLinkReq>) => (
      readSpy.mockClear(),
      getNodeHandler(req)
    );
    try {
      // 1. DB 5-row forward (showCite true/false) + missing private S3 must not 503 public node
      const reqFwd = await writeReal('ol-fwd', [pubA, pubP(), pubD, loopL, privP(true)]);
      mockAuth(outWf);
      noLeak(await getFullHandler(reqFwd()));
      s3Store.clear();
      const fwdCite = await readFresh(reqFwd(dQ));
      expect([readSpy.mock.calls.length, fwdCite[0]?.runningTime]).toEqual([0, 0.42]);
      expect(fwdCite[0]?.quoteList).toMatchObject([publicCited]);
      noLeak(fwdCite);
      mockAuth({ ...outWf, showCite: false });
      const fwdNoCite = await readFresh(reqFwd(dQ));
      expect([readSpy.mock.calls.length, fwdNoCite[0]?.quoteList]).toEqual([0, undefined]);
      noLeak(fwdNoCite);
      // 2. DB 5-row reverse (private L before public A)
      mockAuth(outWf);
      const revNodes = [loopL, privP(true), pubA, pubP([pubD]), makeNode('e')];
      const reqRev = await writeReal('ol-rev', revNodes);
      s3Store.clear();
      const revRes = await readFresh(reqRev(dQ));
      expect([readSpy.mock.calls.length, revRes[0]?.pluginOutput]).toEqual([0, { k: 'PUB_OK' }]);
      noLeak(revRes);
      // 3. All-private chain L->P(code)->D(offloaded) & 4. DB 0-S3 small private row
      const privCode = makeNode('P', { parentId: 'L', moduleType: NodeType.code });
      const privBigD = dsNode('D', { parentId: 'P', textOutput: BIG });
      const reqPriv = await writeReal('ol-priv', [loopL, privCode, privBigD]);
      expect([await readFresh(reqPriv(dQ)), readSpy.mock.calls.length]).toEqual([[], 0]);
      const reqSmall = await writeReal('ol-small', [pubA, pubP(), pubD, loopL, privP(false)]);
      const smallRes = await readFresh(reqSmall(dQ));
      expect([readSpy.mock.calls.length, smallRes[0]?.runningTime]).toEqual([0, 0.42]);
      noLeak(smallRes);
      // 5. Legacy inline 0 DB rows (private loop BEFORE public, missing id -> nodeId)
      const stripId = ({ id: _id, ...rest }: ChatHistoryItemResType) => rest;
      const legacyNodes = [
        { ...loopL, childrenResponses: [{ ...privP(false), childrenResponses: [stripId(privD)] }] },
        { ...pubA, childrenResponses: [{ ...pubP(), childrenResponses: [stripId(pubD)] }] }
      ];
      const legDoc = { _id: createEntityId(), obj: ChatRoleEnum.AI, dataId: 'ol-leg' };
      const legResVal = { ...legDoc, responseData: legacyNodes };
      mocks.chatItem.findAiInlineResponseByDataId = vi.fn().mockResolvedValue(legResVal);
      const legRes = await getOutNode({ chatId: 'ol-leg', dataId: 'ol-leg', ...dQ });
      expect(legRes[0]).toMatchObject({ runningTime: 0.42, quoteList: [publicCited] });
      noLeak(legRes);
    } finally {
      [upSpy, cfSpy].forEach((s) => s.mockRestore());
      const f = { appId: appOid };
      await Promise.all([
        db.collection('chat_item_responses').deleteMany(f),
        db.collection('chats').deleteMany(f)
      ]);
    }
  });
});
