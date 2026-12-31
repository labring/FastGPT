import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import * as chatType from '@fastgpt/global/core/chat/type';
import { PUBLIC_OUTLINK_ERROR_TEXT } from '@fastgpt/global/core/chat/utils';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { GetQuoteBodySchema } from '@fastgpt/global/openapi/core/chat/record/api';
import { ChatResponseStorageUnavailableError } from '@fastgpt/service/common/http/apiError';
import { Types } from '@fastgpt/service/common/mongo';
import { buildChatResponseOffloadKey } from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import * as lazyRead from '@fastgpt/service/core/chat/nodeResponseLazyRead';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import * as offload from '@fastgpt/service/core/chat/offload';
import { filterPublicNodeResponseData } from '@fastgpt/service/core/chat/responseProjection';
import * as fix from './nodeResponseLazy.fixture';

type ResNode = chatType.ChatHistoryItemResType;
type LocCtx = NonNullable<Parameters<typeof lazyRead.getChatItemResponseNode>[0]['locatorContext']>;
const NodeType = FlowNodeTypeEnum;
const idsOf = (list?: ResNode[]) => list?.map((node) => node.id);

describe('per-node response lazy load (B1-B3 & P1-1/P1-2, real Mongo)', () => {
  const fixture = fix.createLazyReadFixture();
  const { BIG_TEXT, bigNode, findById, makeNode, toolNode, withKids } = fix;
  const { expectS3, writeChatNodes: write } = fixture;
  const getNode = lazyRead.getChatItemResponseNode;
  beforeEach(async () => {
    await fixture.clearScope();
    fixture.stubS3();
  });
  afterEach(() => vi.restoreAllMocks());
  const readNode = (chatId: string, nodeResponseId: string) =>
    getNode({ ...fixture.scopeOf(chatId), nodeResponseId });

  it('B1: backfills root/child skeleton fields, derives bounded errorText & keeps shrink safe', async () => {
    const cMeta = { moduleLogo: 'c-logo', moduleNameArgs: { i: 2 }, runningTime: 0.45 };
    const cFlags = { toolId: 'wf_cli', errorCaptured: true, totalPoints: 1.5 };
    const rMeta = { moduleLogo: 'r-logo', moduleNameArgs: { n: 'A' }, runningTime: 1.25 };
    const cErr = { message: 'e'.repeat(400), stack: BIG_TEXT };
    const child = toolNode('c1', { parentId: 'r1', ...cMeta, ...cFlags, error: cErr });
    const rOpt = { ...rMeta, totalPoints: 2.5, error: {}, childrenResponses: [child] };
    const root = bigNode('r1', rOpt);
    const s3Opt = { ...fixture.baseScope, source: fixture.s3Source };
    const items = [{ _id: createEntityId(), data: root }];
    const [offloaded] = await offload.offloadNodeResponseItems({ ...s3Opt, items });
    const childSkel = offloaded.data?.childrenResponses?.[0];
    const errLen = String(childSkel?.errorText ?? '').length;
    const rootExp = { ...rMeta, totalPoints: 2.5, errorText: PUBLIC_OUTLINK_ERROR_TEXT };
    expect(offloaded.data).toMatchObject(rootExp);
    expect(childSkel).toMatchObject({ ...cMeta, ...cFlags });
    expect('error' in (offloaded.data ?? {}) || 'error' in (childSkel ?? {})).toBe(false);
    expect(errLen > 0 && errLen <= 256).toBe(true);
    const [hydrated] = await offload.hydrateNodeResponseRows({ ...s3Opt, rows: [offloaded] });
    const shrunk = offload.shrinkOffloadedSkeleton(root);
    expect([hydrated.data, shrunk.moduleName, shrunk.totalPoints]).toEqual([root, '', 2.5]);
    const dropped = ['moduleLogo', 'moduleNameArgs', 'runningTime', 'errorText'];
    expect(dropped.some((k) => k in shrunk)).toBe(false);
  });

  it('B2, P1-1 & P1 #3/#5: 0-S3 skeleton, hydratePluginOutput locator safety & corrupt fail-closed', async () => {
    const skeletonOf = (chatId: string, hydratePluginOutput = false) =>
      lazyRead.getChatItemResponseSkeleton({ ...fixture.scopeOf(chatId), hydratePluginOutput });
    const poOf = (id: string, extra?: Partial<ResNode>) =>
      makeNode(id, { moduleType: NodeType.pluginOutput, ...extra });
    const { offloadKeyOf } = await write('chat-b2', [
      bigNode('big-p', { moduleType: NodeType.loop, runningTime: 2 }),
      makeNode('small-c', { parentId: 'big-p', textOutput: 'tiny', runningTime: 0.1 }),
      poOf('small-po', { pluginOutput: { ok: 1 } }),
      poOf('big-po', { pluginOutput: { ans: BIG_TEXT } })
    ]);
    fixture.s3Store.delete(offloadKeyOf('big-p'));
    const skeleton = await expectS3(0, () => skeletonOf('chat-b2'));
    const b2Child = { id: 'small-c', textOutput: 'tiny' };
    const b2Exp = { id: 'big-p', offloaded: true, runningTime: 2, childrenResponses: [b2Child] };
    expect(skeleton[0]).toMatchObject(b2Exp);
    expect('offloadKey' in (skeleton[0] ?? {})).toBe(false);
    expect(skeleton[0]?.childrenResponses?.[0]?.offloaded).toBeUndefined();
    expect([skeleton[1]?.pluginOutput, skeleton[2]?.offloaded]).toEqual([{ ok: 1 }, true]);
    const withOut = await expectS3(1, () => skeletonOf('chat-b2', true));
    expect([withOut[0]?.offloaded, withOut[2]?.offloaded]).toEqual([true, undefined]);
    expect(withOut[2]?.pluginOutput).toEqual({ ans: BIG_TEXT });
    const rowId = createEntityId();
    const key = buildChatResponseOffloadKey({ ...fixture.baseScope, kind: 'response', rowId });
    await fixture.insertRawRows('corrupt-blank', [{ data: makeNode('bad-1'), offloadKey: '' }]);
    const [b0] = await expectS3(0, () => skeletonOf('corrupt-blank'));
    expect(b0).toMatchObject({ id: 'bad-1', offloaded: true });
    const exp503 = (p: Promise<unknown>) =>
      expect(p).rejects.toBeInstanceOf(ChatResponseStorageUnavailableError);
    await exp503(readNode('corrupt-blank', 'bad-1'));
    const badCases: Array<[string, Record<string, unknown>[]]> = [
      ['corrupt-undef', [{ offloadKey: '' }]],
      ['corrupt-null', [{ data: null, offloadKey: key }]],
      ['corrupt-empty', [{ data: {}, offloadKey: key }]],
      ['corrupt-mix', [{ data: makeNode('ok-1') }, { data: {}, offloadKey: key }]]
    ];
    for (const [chatId, rows] of badCases) {
      await fixture.insertRawRows(chatId, rows);
      await exp503(skeletonOf(chatId));
      await exp503(readNode(chatId, 'ok-1'));
    }
    // P1 #3: hydratePluginOutput=true builds locators from post-hydration workingRows, not stale selectedRows.
    const poKids = [makeNode('sib-1', { textOutput: 'from-po-s3' })];
    const po = await write('chat-po-loc', [
      poOf('po-1', { pluginOutput: { ans: BIG_TEXT }, childrenResponses: poKids }),
      bigNode('sib-1')
    ]);
    const poF = { appId: fixture.appObjectId, chatId: 'chat-po-loc', 'data.id': 'po-1' };
    await fix.responseCollection().updateOne(poF, { $unset: { 'data.childrenResponses': '' } });
    const poSkel = await expectS3(1, () => po.skeleton({ hydratePluginOutput: true }));
    const sib1 = findById(poSkel, 'sib-1');
    expect([sib1?.offloaded, sib1?.nodeLocator]).toEqual([true, undefined]);
  });

  it('P1-2: normalizes legacy inline nodes, ObjectId quotes & metadata while strict schemas reject bad types', async () => {
    const [qId, dsId, cId] = [new Types.ObjectId(), new Types.ObjectId(), new Types.ObjectId()];
    const leg = (nodeId: string, e?: Record<string, unknown>) => ({
      nodeId,
      moduleName: nodeId,
      moduleType: NodeType.chatNode,
      ...e
    });
    const qBase = { id: qId, datasetId: dsId, collectionId: cId, sourceName: 'doc.md', q: 'hi' };
    const rawQ = { ...qBase, metadata: { custom: 1 }, score: [{ type: 'embedding', value: 0.9 }] };
    const legPlg = leg('plg-1', { moduleType: NodeType.pluginModule });
    const old1A = { pluginOutput: null, runningTime: '1.5', totalPoints: '2.5' };
    const old1B = { quoteList: [null, rawQ], childrenResponses: [null, leg('kid-1')] };
    const old1 = leg('old-1', { ...old1A, ...old1B, pluginDetail: [null, legPlg] });
    const old23 = [leg('old-2', { id: '', quoteList: [null] }), leg('old-3', { quoteList: 'bad' })];
    const fallbackResponseData = [null, 'invalid', old1, ...old23];
    const scope = { ...fixture.scopeOf('chat-legacy'), fallbackResponseData };
    const full = await getChatItemResponseData(scope);
    expect(await lazyRead.getChatItemResponseSkeleton(scope)).toEqual(full);
    expect(idsOf(full)).toEqual(['old-1', 'old-2', 'old-3']);
    const q0 = full[0]?.quoteList?.[0];
    const qIds = { id: qId.toHexString(), datasetId: dsId.toHexString() };
    const qExp = { ...qIds, collectionId: cId.toHexString(), metadata: { custom: 1 } };
    expect(q0).toMatchObject({ ...qExp, score: [{ value: 0.9, index: 0 }] });
    const appId = fixture.baseScope.sourceId;
    const qS = { appId, chatId: 'chat-legacy', chatItemDataId: 'chat-legacy' };
    const qBody = { ...qS, datasetDataIdList: [q0?.id], collectionIdList: [q0?.collectionId] };
    expect(GetQuoteBodySchema.safeParse(qBody).success).toBe(true);
    const legIds = [idsOf(full[0]?.childrenResponses), idsOf(full[0]?.pluginDetail)];
    expect(legIds).toEqual([['kid-1'], ['plg-1']]);
    expect(full[0]?.pluginOutput ?? full[0]?.runningTime ?? full[0]?.totalPoints).toBeUndefined();
    expect([full[1]?.quoteList, full[2]?.quoteList]).toEqual([[], undefined]);
    const old2Res = await getNode({ ...scope, nodeResponseId: 'old-2' });
    const kidRes = await getNode({ ...scope, nodeResponseId: 'kid-1', parentId: 'old-1' });
    expect([old2Res, kidRes]).toEqual([[full[1]], [full[0]?.childrenResponses?.[0]]]);
    const badFull = { ...makeNode('ok'), runningTime: '1.5' };
    const badOut = [{ ...makeNode('ok'), pluginOutput: null }];
    expect(chatType.HydratedNodeResponseReadSchema.safeParse(badFull).success).toBe(false);
    expect(chatType.OutLinkPluginResDataReadResponseSchema.safeParse(badOut).success).toBe(false);
  });

  it('B3 & P1-1: merges mixed offload, isolates parentId (M-P1-1-PARENTID) & provenance Cases 1-3', async () => {
    const inlineFields: Partial<ResNode> = {};
    const midText = BIG_TEXT.slice(0, 15_000);
    for (const f of childrenResponseFields)
      inlineFields[f] = [makeNode(`kid-${f}`, { textOutput: midText })];
    const loopEp = (runEpoch: number, kid: string) => {
      const ep = { moduleType: NodeType.loop, runId: 'r1', runEpoch, loopDetail: [bigNode(kid)] };
      return makeNode('loop-ep', runEpoch === 2 ? { ...ep, runningTime: 3 } : ep);
    };
    const b3 = await write('chat-b3', [
      bigNode('mix', { runningTime: 1.5, totalPoints: 3 }),
      makeNode('mix', { runningTime: 0.5, totalPoints: 1, query: 'resumed' }),
      bigNode('ep-node', { runId: 'r1', runEpoch: 1 }),
      makeNode('ep-node', { textOutput: 'e2-ok', runId: 'r1', runEpoch: 2 }),
      loopEp(1, 'i1'),
      loopEp(2, 'i2'),
      makeNode('anc-root', { moduleType: NodeType.pluginModule, ...inlineFields }),
      makeNode('branch-a'),
      makeNode('shared', { parentId: 'branch-a', textOutput: `from-a-${BIG_TEXT}` }),
      makeNode('branch-b'),
      makeNode('shared', { parentId: 'branch-b', textOutput: `from-b-${BIG_TEXT}` })
    ]);
    const epDoc = b3.docs.find((d) => d.data?.id === 'ep-node' && d.data?.runEpoch === 1);
    fixture.s3Store.delete(String(epDoc?.offloadKey));
    const skeleton = await expectS3(0, () => b3.skeleton());
    const [epSkel, mixSkel] = [findById(skeleton, 'ep-node'), findById(skeleton, 'mix')];
    expect([epSkel?.offloaded, mixSkel?.offloaded]).toEqual([undefined, true]);
    const ancRoot = findById(skeleton, 'anc-root');
    expect(childrenResponseFields.every((f) => ancRoot?.[f]?.[0]?.offloaded)).toBe(true);
    for (const branch of ['branch-a', 'branch-b']) {
      const sh = findById(skeleton, branch)?.childrenResponses?.[0];
      expect([sh?.offloaded, sh?.nodeLocator]).toEqual([true, undefined]);
    }
    const full = await getChatItemResponseData(b3.scope);
    const [kid0, mixNode, loopNode, epochNode] = [
      findById(full, 'anc-root'),
      (await expectS3(1, () => b3.read('mix')))[0],
      (await b3.read('loop-ep'))[0],
      (await expectS3(0, () => b3.read('ep-node')))[0]
    ];
    const readAnc = () => b3.read('kid-loopRunDetail', { parentId: 'anc-root' });
    const [ancNode] = await expectS3(1, readAnc);
    const resA = await expectS3(1, () => b3.read('shared', { parentId: 'branch-a' }));
    const resB = await expectS3(1, () => b3.read('shared', { parentId: 'branch-b' }));
    expect(await expectS3(0, () => b3.read('shared'))).toEqual([]);
    const expMix = [findById(full, 'mix'), findById(full, 'loop-ep'), kid0];
    expect([mixNode, loopNode, ancNode]).toEqual(expMix);
    expect([idsOf(loopNode?.loopDetail), epochNode?.textOutput]).toEqual([['i1', 'i2'], 'e2-ok']);
    const brChild = (b: string) => [findById(full, b)?.childrenResponses?.[0]];
    expect([resA, resB]).toEqual([brChild('branch-a'), brChild('branch-b')]);
    // P1 #1 (M-NEW-1): provenance isolates Case 1/2/3 & roundtrips llmRequestIds with 0 tag leaks.
    const xLoop = (parentId: string) => {
      const loopDetail = [makeNode('L', { llmRequestIds: [] })];
      return bigNode('X', { parentId, loopDetail, llmRequestIds: ['req-1'] });
    };
    const runProv = async (chatId: string, nodes: fix.ResponseNodeInput[]) => {
      const w = await write(chatId, nodes);
      const res = await expectS3(1, () => w.read('L', { parentId: 'X' }));
      return { skel: await w.skeleton(), res };
    };
    const c1 = await runProv('chat-prov-1', [
      withKids('A', [makeNode('X', { parentId: 'B' })]),
      makeNode('B', { llmRequestIds: [] }),
      xLoop('B')
    ]);
    const [aX, bX] = [c1.skel[0]?.childrenResponses?.[0], c1.skel[1]?.childrenResponses?.[0]];
    expect([aX?.offloaded, bX?.offloaded]).toEqual([undefined, true]);
    const c1Map = c1.res.map((n) => [n.id, n.llmRequestIds, n.loopDetail?.[0]?.llmRequestIds]);
    expect(c1Map).toEqual([['X', ['req-1'], []]]);
    const hasLlm = [Object.hasOwn(c1.skel[0]!, 'llmRequestIds'), c1.skel[1]?.llmRequestIds];
    expect(hasLlm).toEqual([false, []]);
    expect(JSON.stringify([c1.skel, c1.res])).not.toContain('\u0000nr:');
    const c2 = await runProv('chat-prov-2', [
      withKids('A', [makeNode('X', { parentId: 'orphan' })]),
      xLoop('orphan')
    ]);
    const c2Offs = [c2.skel[0]?.childrenResponses?.[0]?.offloaded, c2.skel[1]?.offloaded];
    expect([c2Offs, c2.res.map((n) => n.id)]).toEqual([[undefined, true], ['X']]);
    const c3 = await runProv('chat-prov-3', [
      bigNode('A', { childrenResponses: [makeNode('X', { runningTime: 1 })] }),
      xLoop('A')
    ]);
    const c3X = c3.res[0];
    expect([c3X?.id, c3X?.offloaded, idsOf(c3X?.loopDetail)]).toEqual(['X', true, ['L']]);
  });

  it('outLinkPublic D1/D2: expands multi-chunk host & cross-epoch containers without F1/S2 S3 reads', async () => {
    const pubCtx: LocCtx = { teamId: fixture.baseScope.teamId, accessScope: 'outLinkPublic' };
    const pubProj = (nodes: ResNode[]) =>
      filterPublicNodeResponseData({ nodeRespones: nodes, responseDetail: true, isOutLink: true });
    const [id, datasetId, collectionId] = [createEntityId(), createEntityId(), createEntityId()];
    const qD = { id, datasetId, collectionId, sourceName: 'd', q: 'c', chunkIndex: 0, score: [] };
    const ds = (nid: string, e?: Partial<ResNode>) =>
      makeNode(nid, { moduleType: NodeType.datasetSearchNode, ...e });
    const [pm, app] = [{ moduleType: NodeType.pluginModule }, { moduleType: NodeType.appModule }];
    const out = (v: string) => ({ pluginOutput: { v } });
    type PubQ = { nodeResponseId: string; parentId?: string };
    type PubScope = { scope: ReturnType<typeof fixture.scopeOf> };
    const pubQ = (s: PubScope, q: PubQ) => getNode({ ...s.scope, ...q, locatorContext: pubCtx });
    const pubEq = async (s: PubScope, o: PubQ & { s3: number }) => {
      const r = await expectS3(o.s3, () => pubQ(s, o));
      expect(pubProj(r)).toEqual(pubProj(await getChatItemResponseData(s.scope)));
      return r;
    };
    const d1Kid = [ds('D1', { parentId: 'P', runningTime: 0.42 })];
    const d1 = await write('chat-pub-d1', [
      makeNode('P', { ...pm, ...out('OLD_V1_STALE'), childrenResponses: d1Kid }),
      bigNode('P', { ...pm, ...out('NEW_V2_AUTHORITATIVE'), runningTime: 0.88 })
    ]);
    const d1Res = await pubEq(d1, { nodeResponseId: 'D1', parentId: 'P', s3: 1 });
    const d1Got = [d1Res[0]?.pluginOutput, d1Res[0]?.offloaded];
    expect(d1Got).toEqual([{ v: 'NEW_V2_AUTHORITATIVE' }, undefined]);
    const priv0 = makeNode('priv-0', { moduleType: NodeType.code, textOutput: 'SECRET_S2' });
    const d2Child = ds('D', { parentId: 'P', runningTime: 0.77, quoteList: [qD] });
    const d2p = (runEpoch: number, e: Partial<ResNode>) =>
      bigNode('P', { ...pm, runId: 'r1', runEpoch, ...e });
    const d2 = await write('chat-pub-d2', [
      d2p(1, { childrenResponses: [priv0] }),
      d2p(2, { pluginDetail: [d2Child] }),
      d2p(3, { pluginOutput: { ans: 'E2_OK' } }),
      bigNode('F1', { parentId: 'P', moduleType: NodeType.datasetSearchNode })
    ]);
    const s2Key = d2.docs.find((d) => d.data?.runEpoch === 1)?.offloadKey;
    const f1Key = d2.docs.find((d) => d.data?.id === 'F1')?.offloadKey;
    expect([Boolean(s2Key), Boolean(f1Key)]).toEqual([true, true]);
    [s2Key, f1Key].forEach((k) => fixture.s3Store.delete(String(k)));
    for (const q of [{ nodeResponseId: 'P' }, { nodeResponseId: 'D', parentId: 'P' }]) {
      const res = await expectS3(2, () => pubQ(d2, q));
      const d = res[0]?.pluginDetail?.[0];
      const got = [res[0]?.pluginOutput, res[0]?.offloaded, d?.offloaded];
      expect(got).toEqual([{ ans: 'E2_OK' }, undefined, undefined]);
      const quoteList = [expect.objectContaining({ id })];
      expect(d).toMatchObject({ id: 'D', runningTime: 0.77, quoteList });
      expect(JSON.stringify(res)).not.toContain('SECRET_S2');
    }
    const appE = (runEpoch: number, kids?: fix.ResponseNodeInput[]) =>
      makeNode('A', { ...app, runId: 'ra', runEpoch, ...(kids && { childrenResponses: kids }) });
    const pmA = { ...pm, parentId: 'A' };
    const ep = (runEpoch: number) => ({ ...pmA, runId: 'rp', runEpoch });
    const [d0Pd, qA] = [[ds('D0', { parentId: 'P' })], { nodeResponseId: 'A' }];
    const qD0 = { nodeResponseId: 'D0', parentId: 'P' };
    // Case 1 (2-row mixed) & P1-1 (leaf offloaded update row, kills M-ONKEPT-P1-1 / M-ONKEPT-SRC).
    const c1B = bigNode('P', { ...pmA, ...out('NEW_V2_AUTHORITATIVE') });
    const runC1 = async (cid: string, kids?: fix.ResponseNodeInput[]) => {
      const p = makeNode('P', { ...pmA, ...out('S'), ...(kids && { childrenResponses: kids }) });
      const w = await write(cid, [makeNode('A', { ...app, childrenResponses: [p] }), c1B]);
      const r = await pubEq(w, { ...qA, s3: 1 });
      expect(r[0]?.childrenResponses?.[0]?.pluginOutput).toEqual({ v: 'NEW_V2_AUTHORITATIVE' });
    };
    await runC1('chat-pub-c1', d0Pd);
    await runC1('chat-pub-p11');
    // Case 2 (3-row cross-epoch *Detail) & P1-2a (3-row childrenResponses query A, kills M-ONKEPT-P1-2 & M-ONKEPT-LOOP).
    const aE1 = appE(1, [makeNode('P', { ...ep(1), pluginDetail: d0Pd })]);
    const aE2 = appE(2, [makeNode('P', { ...ep(2), ...out('STALE') })]);
    const pE2 = bigNode('P', { ...ep(2), ...out('P_E2_AUTH') });
    const c2 = await write('chat-pub-c2', [aE1, aE2, pE2]);
    for (const q of [qA, qD0]) {
      const r = await pubEq(c2, { ...q, s3: 1 });
      expect(r[0]?.childrenResponses?.[0]?.pluginOutput).toEqual({ v: 'P_E2_AUTH' });
    }
    const p12R0 = appE(1, [makeNode('P', { ...ep(1), childrenResponses: d0Pd })]);
    const p12a = await write('chat-pub-p12a', [p12R0, appE(2), pE2]);
    const p12R = await pubEq(p12a, { ...qA, s3: 1 });
    const p = p12R[0]?.childrenResponses?.[0];
    const p12Got = [idsOf(p12R), p?.pluginOutput, p?.offloaded, idsOf(p?.childrenResponses)];
    expect(p12Got).toEqual([['A'], { v: 'P_E2_AUTH' }, undefined, ['D0']]);
    // Case 3 (0-S3 all-small cross-epoch *Detail): (D0, P) preserves both [D0, D1].
    const c3P = makeNode('P', { ...ep(2), pluginDetail: [ds('D1', { parentId: 'P' })] });
    const c3Res = await pubEq(await write('chat-pub-c3', [aE1, c3P]), { ...qD0, s3: 0 });
    expect(idsOf(c3Res[0]?.childrenResponses?.[0]?.pluginDetail)).toEqual(['D0', 'D1']);
    // Case 4 (C4 multi-host blockedKeys): (K, X) hydrates P@A without reading P@B S3.
    const [xK, xAtP] = [[ds('K', { parentId: 'X' })], [toolNode('X', { parentId: 'P' })]];
    const c4A = bigNode('P', { ...pmA, ...out('P_AT_A_AUTH') });
    const c4X = toolNode('X', { parentId: 'P', childrenResponses: xK });
    const c4B = bigNode('P', { ...pm, parentId: 'B', childrenResponses: xAtP });
    const c4 = await write('chat-pub-c4', [makeNode('A', app), makeNode('B', app), c4A, c4X, c4B]);
    fixture.s3Store.delete(String(c4.docs.find((d) => d.data?.parentId === 'B')?.offloadKey));
    const c4Res = await expectS3(1, () => pubQ(c4, { nodeResponseId: 'K', parentId: 'X' }));
    const c4Got = [c4Res[0]?.pluginOutput, c4Res[0]?.offloaded];
    expect(c4Got).toEqual([{ v: 'P_AT_A_AUTH' }, undefined]);
    expect(c4Res[0]?.childrenResponses?.[0]?.childrenResponses?.[0]?.id).toBe('K');
  });
});
