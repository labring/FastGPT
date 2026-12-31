import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRepoInstance } from '@fastgpt/dal/db/container';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getChatItemResponseNode } from '@fastgpt/service/core/chat/nodeResponseLazyRead';
import { getChatItemResponseData } from '@fastgpt/service/core/chat/nodeResponseStorage';
import * as fix from './nodeResponseLazy.fixture';

const NodeType = FlowNodeTypeEnum;
const SMALL_TEXT = 's'.repeat(4_000);
const getRepo = () => resolveRepoInstance(ChatItemResponseRepoToken);
const bsonBytes = (rows: readonly object[]) =>
  rows.reduce((sum, row) => sum + connectionMongo.mongo.BSON.calculateObjectSize(row), 0);

describe('nodeResponseLazyRead on-demand MongoDB reads & C3/C4/P1-2/P1-3/P1-5 parity', () => {
  const fixture = fix.createLazyReadFixture();
  const { BIG_TEXT, bigNode, findById, makeNode, responseCollection, toolNode, withKids } = fix;
  const write = fixture.writeChatNodes;
  let readSpy: ReturnType<typeof fixture.stubS3>;
  beforeEach(async () => {
    await fixture.clearScope();
    readSpy = fixture.stubS3();
  });
  afterEach(() => vi.restoreAllMocks());

  it('100-node benchmark: cuts MongoDB rows 100->1 (300->3) & BSON bytes >99% with parity', async () => {
    const bigIds = ['big-1', 'big-2', 'big-3'];
    const smalls = Array.from({ length: 97 }, (_, i) =>
      makeNode(`s-${i}`, { textOutput: SMALL_TEXT, totalPoints: 1 })
    );
    const bigs = bigIds.map((id, i) =>
      makeNode(id, { textOutput: `${id}-${BIG_TEXT}`, totalPoints: 10 + i })
    );
    const bench = await write('bench-100', [...smalls, ...bigs]);
    const full = await getChatItemResponseData(bench.scope);
    const skeleton = await fixture.expectS3(0, () => bench.skeleton());
    expect(skeleton.length).toBe(100);
    expect(skeleton.slice(0, 97).every((n) => !n.offloaded && !n.nodeLocator)).toBe(true);
    expect(bigIds.every((id) => Boolean(findById(skeleton, id)?.nodeLocator))).toBe(true);
    const repo = getRepo();
    let [rows, bytes] = [0, 0];
    const origList = repo.listByChatItemDataIds.bind(repo);
    const origTgt = repo.listTargetedByChatItemDataId!.bind(repo);
    const add = (l: readonly object[]) => ([rows, bytes] = [rows + l.length, bytes + bsonBytes(l)]);
    const listSpy = vi.spyOn(repo, 'listByChatItemDataIds').mockImplementation(async (p) => {
      const res = await origList({ ...p, mode: 'full' });
      return (add(res), res);
    });
    const tgtSpy = vi.spyOn(repo, 'listTargetedByChatItemDataId').mockImplementation(async (p) => {
      const res = await origTgt(p);
      return (res.status === 'ok' && add(res.rows), res);
    });
    const measure = async (useLoc: boolean): Promise<[number, number]> => {
      let [totalRows, totalBytes] = [0, 0];
      for (const id of bigIds) {
        [rows, bytes] = [0, 0];
        const locator = useLoc ? findById(skeleton, id)?.nodeLocator : undefined;
        const [hyd] = await fixture.expectS3(1, () => bench.read(id, { locator }));
        const exp = [findById(full, id), false, useLoc ? 1 : 100];
        expect([hyd, 'nodeLocator' in (hyd ?? {}), rows]).toEqual(exp);
        [totalRows, totalBytes] = [totalRows + rows, totalBytes + bytes];
      }
      return [totalRows, totalBytes];
    };
    const [beforeRows, beforeBytes] = await measure(false);
    listSpy.mockClear();
    tgtSpy.mockClear();
    const [afterRows, afterBytes] = await measure(true);
    expect([listSpy.mock.calls.length, tgtSpy.mock.calls.length]).toEqual([0, 3]);
    expect([beforeRows, afterRows, afterBytes < beforeBytes * 0.01]).toEqual([300, 3, true]);
  });

  it('targeted 40-child loopRun & P1-5 empty arrays, C3/C4 host shells, P1-2/P1-3 & 3-level mixed', async () => {
    const listSpy = vi.spyOn(getRepo(), 'listByChatItemDataIds');
    const emptyArr = { childrenResponses: [], toolDetail: [] };
    const loopP = 'loop-root';
    const iters = Array.from({ length: 40 }, (_, i) =>
      toolNode(`iter-${i}`, { parentId: loopP, textOutput: i ? 'ok' : BIG_TEXT, totalPoints: 1 })
    );
    const loop = await write('chat-loop40', [
      bigNode('loop-root', { moduleType: NodeType.loopRun, ...emptyArr }),
      ...iters,
      makeNode('multi-submit', { totalPoints: 2, textOutput: 'part-1' }),
      makeNode('multi-submit', { totalPoints: 3, textOutput: `part-2-${BIG_TEXT}` }),
      bigNode('empty-solo', emptyArr)
    ]);
    const loopFull = await getChatItemResponseData(loop.scope);
    const loopSkel = await loop.skeleton();
    const loc = (id: string) => findById(loopSkel, id)?.nodeLocator;
    const iter0Loc = findById(loopSkel, 'loop-root')?.childrenResponses?.[0]?.nodeLocator;
    const allLocs = [loc('loop-root'), iter0Loc, loc('multi-submit'), loc('empty-solo')];
    expect(allLocs.every(Boolean)).toBe(true);
    listSpy.mockClear();
    const [hydRoot] = await loop.read('loop-root', { locator: loc('loop-root') });
    const [hydIter0] = await loop.read('iter-0', { parentId: 'loop-root', locator: iter0Loc });
    const [hydMulti] = await loop.read('multi-submit', { locator: loc('multi-submit') });
    const [hydSolo] = await loop.read('empty-solo', { locator: loc('empty-solo') });
    expect(listSpy).toHaveBeenCalledTimes(0);
    // P1-5 (M-P1-5-HAS-CHILDREN / M-P1-5-EMPTY-ARR): pruned childrenResponses deleted while *Detail:[] & solo [] preserved.
    const [hydRootNoLoc] = await loop.read('loop-root');
    const [hydSoloNoLoc] = await loop.read('empty-solo');
    expect([hydRoot?.childrenResponses, hydRoot?.toolDetail]).toEqual([undefined, []]);
    expect(hydRoot).toEqual(hydRootNoLoc);
    expect([hydSolo?.childrenResponses, hydSolo?.toolDetail]).toEqual([[], []]);
    expect(hydSolo).toEqual(hydSoloNoLoc);
    const expIter0 = findById(loopFull, 'loop-root')?.childrenResponses?.[0];
    expect([hydSolo, hydIter0]).toEqual([findById(loopFull, 'empty-solo'), expIter0]);
    expect(hydMulti).toEqual(findById(loopFull, 'multi-submit'));
    const leafOf = <T extends { childrenResponses?: T[] }>(n?: T) =>
      n?.childrenResponses?.[0]?.childrenResponses?.[0];
    const [e1, e2] = [
      { runId: 'r1', runEpoch: 1 },
      { runId: 'r1', runEpoch: 2 }
    ];
    // Targeted self-heal fallback when legacy skeleton lacks inline children present in S3.
    const heal = await write('chat-heal', [
      bigNode('heal-p', { childrenResponses: [toolNode('ind-c'), toolNode('pure-c')] }),
      toolNode('ind-c', { parentId: 'heal-p', textOutput: BIG_TEXT })
    ]);
    const healF = { appId: fixture.appObjectId, chatId: 'chat-heal', 'data.id': 'heal-p' };
    await responseCollection().updateOne(healF, { $unset: { 'data.childrenResponses': '' } });
    const healLoc = findById(await heal.skeleton(), 'heal-p')?.nodeLocator;
    listSpy.mockClear();
    const [hydHeal] = await heal.read('heal-p', { locator: healLoc });
    expect([Boolean(healLoc), listSpy.mock.calls.length]).toEqual([true, 1]);
    expect(hydHeal?.childrenResponses?.map((child) => child.id)).toEqual(['pure-c']);
    // C3 (M-C3): cross-epoch *Detail container preserves host shell instead of promoting leaf to root.
    const plugMod = { parentId: 'P', moduleType: NodeType.pluginModule };
    const pdLeaf = makeNode('leaf', { textOutput: 'pd-leaf' });
    const c3P = withKids('P', [makeNode('other', { ...plugMod, ...e2 })]);
    const c3O = bigNode('other', { ...plugMod, ...e1, pluginDetail: [pdLeaf] });
    const c3Pairs: Array<[string, fix.ResponseNodeInput[]]> = [
      ['chat-c3-fwd', [c3P, c3O]],
      ['chat-c3-rev', [c3O, c3P]]
    ];
    for (const [name, rows] of c3Pairs) {
      const c3Res = await (await write(name, rows)).read('leaf', { parentId: 'other' });
      expect(c3Res.map((n) => [n.id, n.parentId, n.offloaded])).toEqual([['other', 'P', true]]);
      expect(c3Res[0]?.pluginDetail?.[0]).toMatchObject({ id: 'leaf', textOutput: 'pd-leaf' });
    }
    // C4 (M-C4-BE): multi-host ambiguous (id, parentId) keeps distinguishing P@A shell instead of bare X@P.
    const c4K = { parentId: 'P', moduleType: NodeType.tool, childrenResponses: [makeNode('K')] };
    const c4X = bigNode('X', c4K);
    const xAtP = [makeNode('X', { parentId: 'P' })];
    const c4PB = bigNode('P', { parentId: 'B', childrenResponses: xAtP });
    const c4Nodes = [makeNode('A'), makeNode('B'), makeNode('P', { parentId: 'A' }), c4X, c4PB];
    const c4 = await write('chat-c4', c4Nodes);
    const c4Res = await c4.read('K', { parentId: 'X' });
    expect(c4Res.map((n) => [n.id, n.parentId, n.offloaded])).toEqual([['P', 'A', true]]);
    expect(leafOf(c4Res[0])?.id).toBe('K');
    // P1 #2 Case B/D + P1-2 (M-P1-2-UNDERPRUNED) + P1-3 Branch A/B (M-P1-3-PATHKEY-BE / M-P1-3-FIRSTHOST).
    const shPd = makeNode('shared-id', { totalPoints: 4, textOutput: 'from-pluginDetail' });
    const caseB = await write('chat-case-b', [
      makeNode('R', { moduleType: NodeType.loopRun }),
      bigNode('host-a', { parentId: 'R', moduleType: NodeType.pluginModule, pluginDetail: [shPd] }),
      toolNode('shared-id', { parentId: 'host-a', totalPoints: 1, textOutput: BIG_TEXT })
    ]);
    const [hydHostA] = await caseB.read('host-a', { parentId: 'R' });
    const [hydShared] = await caseB.read('shared-id', { parentId: 'host-a' });
    expect(hydHostA?.childrenResponses).toBeUndefined();
    expect(hydHostA?.pluginDetail?.[0]?.textOutput).toBe('from-pluginDetail');
    const [p0, c0] = [hydShared?.pluginDetail?.[0], hydShared?.childrenResponses?.[0]];
    expect([p0?.textOutput, p0?.totalPoints]).toEqual(['from-pluginDetail', 4]);
    expect([c0?.moduleType, c0?.totalPoints]).toEqual([NodeType.tool, 1]);
    const nestedG = makeNode('G', { totalPoints: 4, textOutput: 'from-nested-G' });
    const caseD = await write('chat-case-d', [
      bigNode('P', { childrenResponses: [withKids('C', [nestedG])] }),
      bigNode('G', { parentId: 'C', totalPoints: 1 })
    ]);
    expect(leafOf((await caseD.read('P'))[0])).toMatchObject(nestedG);
    const p12Pd = [withKids('n0', [makeNode('n2', { totalPoints: 1 })])];
    const p12 = await write('chat-p12', [
      makeNode('host', { moduleType: NodeType.pluginModule, pluginDetail: p12Pd }),
      bigNode('n2', { parentId: 'n0', totalPoints: 9 }),
      makeNode('n0', { textOutput: 'top-n0' })
    ]);
    const p12Res = await p12.read('n2', { parentId: 'n0' });
    expect(p12Res.map((n) => n.id)).toEqual(['host', 'n2']);
    expect(p12Res[0]?.pluginDetail?.[0]?.childrenResponses?.[0]?.totalPoints).toBe(1);
    expect(p12Res[1]?.totalPoints).toBe(9);
    const n3Ds = [makeNode('n3', { moduleType: NodeType.datasetSearchNode })];
    const p13a = await write('chat-p13a', [
      makeNode('n0', { loopDetail: [makeNode('n3', { moduleType: NodeType.parallelRun })] }),
      makeNode('X'),
      bigNode('n0', { parentId: 'X', loopDetail: n3Ds })
    ]);
    const p13aSkel = await p13a.skeleton();
    const p13aX = p13aSkel[1]?.childrenResponses?.[0];
    const p13aOffs = [p13aSkel[0]?.loopDetail?.[0]?.offloaded, p13aX?.loopDetail?.[0]?.offloaded];
    expect(p13aOffs).toEqual([undefined, true]);
    const p13aRes = await p13a.read('n0', { parentId: 'X' });
    const p13aRow = p13aRes.map((n) => [n.id, n.parentId, n.loopDetail?.[0]?.moduleType]);
    expect(p13aRow).toEqual([['n0', 'X', NodeType.datasetSearchNode]]);
    const p13b = await write('chat-p13b', [
      makeNode('G'),
      makeNode('P'),
      makeNode('P', { parentId: 'G', childrenResponses: [makeNode('D', { totalPoints: 7 })] }),
      bigNode('D', { parentId: 'P', toolDetail: [makeNode('E', { totalPoints: 2 })] })
    ]);
    const p13bRes = await p13b.read('E', { parentId: 'D' });
    const p13bD = p13bRes[0]?.childrenResponses?.[0];
    expect([p13bRes[0]?.id, p13bRes[0]?.offloaded, p13bD?.id]).toEqual(['P', true, 'D']);
    expect(p13bD?.toolDetail?.[0]?.totalPoints).toBe(2);
    // P1 #2 (M-NEW-2a / M-NEW-2b): P->C->D, double P, and R(inline G@n0)+n0 locator suppression.
    const pcd = await write('chat-p2-pcd', [
      bigNode('P', { childrenResponses: [makeNode('D', { parentId: 'C' })] }),
      makeNode('C', { parentId: 'P' })
    ]);
    expect(leafOf((await pcd.skeleton())[0])?.offloaded).toBe(true);
    const dblP = await write('chat-p2-dblp', [
      withKids('P', [makeNode('P')]),
      bigNode('n1', { parentId: 'P' })
    ]);
    expect(leafOf((await dblP.skeleton())[0])?.offloaded).toBe(true);
    const inlineRef = await write('chat-p2-ref', [
      withKids('R', [makeNode('G', { parentId: 'n0', totalPoints: 3 })]),
      bigNode('n0', { parentId: 'R' })
    ]);
    const refN0 = (await inlineRef.skeleton())[0]?.childrenResponses?.[0];
    const [refHyd] = await inlineRef.read('n0', { parentId: 'R' });
    expect([refN0?.offloaded, refN0?.nodeLocator]).toEqual([true, undefined]);
    expect([refN0?.childrenResponses?.[0]?.id, refHyd?.textOutput]).toEqual(['G', BIG_TEXT]);
    // 3-level cross-epoch mixed host: omit locator, match full read without reading unrelated S3.
    const gLeafE1 = [toolNode('g-leaf', { ...e1, totalPoints: 3, error: 'e1' })];
    const inlineMid = toolNode('c-mid', { ...e1, toolDetail: gLeafE1 });
    const gLeafE2 = { ...e2, parentId: 'c-mid', totalPoints: 4, textOutput: `ind-${BIG_TEXT}` };
    const mix = await write('chat-mix3', [
      toolNode('g-leaf', gLeafE2),
      bigNode('p-root', { ...e1, moduleType: NodeType.agent, childrenResponses: [inlineMid] }),
      toolNode('c-mid', { ...e2, parentId: 'p-root', totalPoints: 2, textOutput: BIG_TEXT })
    ]);
    const [mixFull, mixSkel] = [await getChatItemResponseData(mix.scope), await mix.skeleton()];
    fixture.s3Store.delete(mix.offloadKeyOf('c-mid'));
    const mixRes = await fixture.expectS3(2, () => mix.read('g-leaf', { parentId: 'c-mid' }));
    expect(leafOf(findById(mixSkel, 'p-root'))?.nodeLocator).toBeUndefined();
    expect(mixRes.map((n) => n.id)).toEqual(['p-root', 'g-leaf']);
    expect(mixRes[0]?.childrenResponses?.[0]?.offloaded).toBe(true);
    expect(mixRes[1]).toEqual(leafOf(findById(mixFull, 'p-root')));
  });

  it('fails closed 400 on tampered/oversized/cross-scope locators (M-SEC-1/P1#1) & falls back on stale/>32', async () => {
    const sec = await write('chat-sec', [bigNode('big-node', { totalPoints: 2 })]);
    const validLoc = (await sec.skeleton())[0]!.nodeLocator!;
    const repo = getRepo();
    const listSpy = vi.spyOn(repo, 'listByChatItemDataIds');
    const tgtSpy = vi.spyOn(repo, 'listTargetedByChatItemDataId');
    readSpy.mockClear();
    type NodeReq = Parameters<typeof getChatItemResponseNode>[0];
    const locCtx = fixture.locatorContext;
    const validReq: NodeReq = { ...sec.scope, nodeResponseId: 'big-node', locator: validLoc };
    const req = { ...validReq, locatorContext: locCtx };
    const expect400 = (extra: Partial<NodeReq>) =>
      expect(getChatItemResponseNode({ ...req, ...extra })).rejects.toMatchObject({
        statusCode: 400
      });
    type Scope = 'internal' | 'outLinkPublic' | 'outLinkPlugin';
    const ctxOf = (accessScope: Scope, teamId = fixture.baseScope.teamId) => ({
      locatorContext: { teamId, accessScope }
    });
    const tamperedLoc = `${validLoc.slice(0, -1)}${validLoc.endsWith('A') ? 'B' : 'A'}`;
    expect(tamperedLoc).not.toBe(validLoc);
    const badA: Array<Partial<NodeReq>> = [
      { locator: tamperedLoc },
      { locator: 'invalid-token' },
      { locatorContext: undefined },
      ctxOf('internal', createEntityId()),
      ctxOf('outLinkPublic')
    ];
    const badB: Array<Partial<NodeReq>> = [
      ctxOf('outLinkPlugin'),
      { sourceId: createEntityId() },
      { chatId: 'other-chat' },
      { nodeResponseId: 'other-node' },
      { parentId: 'other-parent' }
    ];
    for (const bad of [...badA, ...badB]) await expect400(bad);
    const splitSpy = vi.spyOn(String.prototype, 'split');
    try {
      await expect400({ locator: 'a'.repeat(2049) });
      expect(splitSpy).toHaveBeenCalledTimes(0);
    } finally {
      splitSpy.mockRestore();
    }
    expect([listSpy, tgtSpy, readSpy].map((s) => s.mock.calls.length)).toEqual([0, 0, 0]);
    const lateId = new Types.ObjectId(`${String(sec.docs[0]._id).slice(0, 8)}0000000000000001`);
    const lateRow = { _id: lateId, data: makeNode('big-node', { totalPoints: 5 }) };
    await fixture.insertRawRows('chat-sec', [lateRow]);
    const [afterAppend] = await getChatItemResponseNode(req);
    expect([afterAppend?.totalPoints, listSpy.mock.calls.length]).toEqual([7, 1]);
    const rows33 = Array.from({ length: 33 }, (_, i) =>
      (i === 32 ? bigNode : makeNode)('many-rows', { totalPoints: 1 })
    );
    const many = await write('chat-33', rows33);
    const [[manySkel], [manyHyd]] = [await many.skeleton(), await many.read('many-rows')];
    const got33 = [manySkel?.offloaded, manySkel?.nodeLocator, manyHyd?.totalPoints];
    expect(got33).toEqual([true, undefined, 33]);
  });
});
