import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResSkeletonType } from '@fastgpt/global/core/chat/type';
import { getChildrenTotalPoints } from '@fastgpt/global/core/chat/utils/mergeNode';
import { collectBlockedRootPromoteKeys } from '@fastgpt/global/core/chat/utils/nodeResponseTree';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';

type SkeletonNode = ChatHistoryItemResSkeletonType;
const buildEl = React.createElement;
const mocks = vi.hoisted(() => {
  const [data, error]: [SkeletonNode[], unknown] = [[], undefined];
  const req = { loading: false, data, error, run: vi.fn() };
  const pass = (p: { children?: React.ReactNode }) => p.children ?? null;
  const useI18n = () => ({ t: (k: string) => k });
  return { empty: () => null, pass, useI18n, getChatResDataNode: vi.fn(), isPc: true, req };
});
vi.mock('@chakra-ui/react', async () => {
  const { createElement: el, forwardRef, useState } = await import('react');
  type Click = (e: React.MouseEvent<HTMLButtonElement>) => void;
  type BtnT = 'button' | 'submit' | 'reset';
  type P = { children?: React.ReactNode; icon?: React.ReactNode; onClick?: Click; type?: BtnT };
  type ExtraP = { _focusVisible?: { boxShadow?: string }; minH?: number | string; pl?: string };
  const Box = forwardRef<HTMLDivElement, P>((p, ref) => el('div', { ref }, p.children));
  const btn = (p: P & ExtraP & Record<string, unknown>) => {
    const a = { 'aria-label': p['aria-label'], 'aria-expanded': p['aria-expanded'] };
    const ring = p._focusVisible?.boxShadow;
    const d = { 'data-focus-ring': ring, 'data-min-h': p.minH, 'data-pl': p.pl };
    return el('button', { type: p.type, onClick: p.onClick, ...a, ...d }, p.icon ?? p.children);
  };
  const Spinner = () => el('div', { 'data-testid': 'spinner' }, 'loading');
  const useDisclosure = (o?: { defaultIsOpen?: boolean }) => {
    const [isOpen, set] = useState(Boolean(o?.defaultIsOpen));
    const fns = { onOpen: () => set(true), onClose: () => set(false) };
    return { isOpen, ...fns, onToggle: () => set((v) => !v) };
  };
  const ui = { Box, Flex: Box, Spinner, Button: btn, IconButton: btn, CloseButton: btn };
  return { ...ui, usePrefersReducedMotion: () => false, useDisclosure };
});
vi.mock('ahooks', () => ({ useSize: () => ({ height: 400 }) }));
vi.mock('next/dynamic', () => ({ default: () => mocks.empty }));
vi.mock('@fastgpt/web/hooks/useSystem', () => ({ useSystem: () => ({ isPc: mocks.isPc }) }));
vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({ useSafeTranslation: mocks.useI18n }));
vi.mock('@fastgpt/web/hooks/useRequest', () => ({ useRequest: () => mocks.req }));
vi.mock('@fastgpt/web/components/v2/common/MyModal', () => ({ default: mocks.pass }));
vi.mock('@fastgpt/web/components/common/Avatar', () => ({ default: mocks.empty }));
vi.mock('@fastgpt/web/components/common/Icon', () => ({ default: mocks.empty }));
vi.mock('@fastgpt/web/components/common/MyTooltip', () => ({ default: mocks.pass }));
vi.mock('@fastgpt/web/components/common/MyTooltip/QuestionTip', () => ({ default: mocks.empty }));
vi.mock('@fastgpt/web/components/common/EmptyTip', () => ({
  default: (p: { text: string }) => buildEl('div', { 'data-testid': 'empty-tip' }, p.text)
}));
vi.mock('@/components/common/FullscreenButton', () => ({ default: mocks.empty }));
vi.mock('@/components/core/chat/components/WholeResponseModal/ResponseRows', () => {
  const CommonInfoRows = ({ activeModule: n }: { activeModule: SkeletonNode }) => {
    const info = `${n.moduleName}|${n.textOutput ?? ''}|${getChildrenTotalPoints(n)}`;
    return buildEl('div', { 'data-testid': 'common-info' }, info);
  };
  const e = mocks.empty;
  return { CommonInfoRows, AiChatRows: e, DatasetSearchRows: e, WorkflowResultRows: e };
});
vi.mock('@/web/core/chat/record/api', () => ({ getChatResDataNode: mocks.getChatResDataNode }));

import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import WholeResponseModal from '@/components/core/chat/components/WholeResponseModal';
import { ResponseBox } from '@/components/core/chat/components/WholeResponseModal/ResponseBox';
import { WholeResponseContent } from '@/components/core/chat/components/WholeResponseModal/WholeResponseContent';
import * as responseData from '@/components/core/chat/components/WholeResponseModal/responseData';

type Extra = Partial<SkeletonNode>;
const NodeType = FlowNodeTypeEnum;
const Provider = WorkflowRuntimeContext.Provider;
const [off, mType] = [{ offloaded: true }, { moduleType: NodeType.chatNode }];
const makeNode = (id: string, extra?: Extra): SkeletonNode => {
  const base = { id, nodeId: id, moduleName: `Name-${id}`, ...mType };
  return { ...base, ...extra };
};
const offNode = (id: string, extra?: Extra) => makeNode(id, { ...off, ...extra });
const childOf = (parentId: string) => (id: string, e?: Extra) => makeNode(id, { parentId, ...e });
const offChildOf = (parentId: string) => (id: string, e?: Extra) => offNode(id, { parentId, ...e });
const withKids = (id: string, list: SkeletonNode[]) => makeNode(id, { childrenResponses: list });
const { mergeHydratedSingleNode: mergeSingle, mergeHydratedNodeResponses: mergeRes } = responseData;
const mergeOne = (ex: SkeletonNode, h: SkeletonNode) => mergeSingle({ existing: ex, hydrated: h });
const mergeTree = (tree: SkeletonNode[], h: SkeletonNode[]) => mergeRes({ tree, hydratedNodes: h });
const firstChild = (node?: SkeletonNode) => node?.childrenResponses?.[0];
const childIds = (node?: SkeletonNode) => node?.childrenResponses?.map((c) => c.id);
const deepLeaf = (node?: SkeletonNode): SkeletonNode | undefined =>
  node?.childrenResponses?.[0] ? deepLeaf(node.childrenResponses[0]) : node;
type CtxVal = React.ComponentProps<typeof Provider>['value'];
const srcT = { sourceType: ChatSourceTypeEnum.app, sourceId: '507f1f77bcf86cd799439011' };
const ctxA = { sourceTarget: srcT, sourceKey: `app:${srcT.sourceId}`, fileUploading: false };
const ctxB = { ...ctxA, setFileUploadingCount: () => {} };

describe('per-node lazy hydration UI, a11y, responseData helpers & guards (F1-F5, P1-2/3, M-FE-1)', () => {
  let dom: JSDOM, root: Root, container: HTMLDivElement;
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isPc = true;
    mocks.req = { loading: false, data: [], error: undefined, run: vi.fn() };
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    vi.stubGlobal('React', React);
    const w = dom.window;
    Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true });
    container = w.document.body.appendChild(w.document.createElement('div'));
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    dom.window.close();
  });
  const renderInCtx = (el: React.ReactNode, opts?: { chatId?: string; shareId?: string }) => {
    const outLinkAuthData = opts?.shareId ? { shareId: opts.shareId, outLinkUid: 'u1' } : undefined;
    const chat = { chatId: opts?.chatId ?? 'chat-1', outLinkAuthData };
    const value: CtxVal = { ...ctxB, fileUploadMode: 'runtime', ...chat };
    return act(async () => root.render(buildEl(Provider, { value, children: el })));
  };
  const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`);
  const infoText = () => byTestId('common-info')?.textContent ?? null;
  const bodyText = () => container.textContent ?? '';
  const tabBtn = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
  const clickTab = (label: string) => act(async () => tabBtn(label)?.click());
  const showContent = (activeModule: SkeletonNode, opts?: { chatId?: string; shareId?: string }) =>
    renderInCtx(buildEl(WholeResponseContent, { activeModule, dataId: 'd1' }), opts);

  it('F1-F3, P1-3 & R2: auto-hydrate, locator, switch-back, C->D->C, mobile & modal', async () => {
    const [p1Child, p1Off] = [childOf('p1'), offChildOf('p1')];
    const p1Kids = [
      p1Off('c1', { totalPoints: 2, runningTime: 0 }),
      p1Off('d1-node', { totalPoints: 2.5 })
    ];
    const p1Meta = { moduleType: NodeType.loop, nodeLocator: 'loc-p1.sig', totalPoints: 1 };
    const p1Root = offNode('p1', { ...p1Meta, childrenResponses: p1Kids });
    const tree = [p1Root, makeNode('small-2', { runningTime: 0, textOutput: 'inline-ok' })];
    const getNode = mocks.getChatResDataNode;
    const mockChild = (id: string, e: Extra) =>
      getNode.mockResolvedValueOnce([withKids('p1', [p1Child(id, e)])]);
    getNode.mockRejectedValueOnce(new Error('503'));
    await renderInCtx(buildEl(ResponseBox, { response: tree, dataId: 'd1' }));
    const p1Req = { nodeResponseId: 'p1', locator: 'loc-p1.sig' };
    expect(getNode).toHaveBeenCalledWith(expect.objectContaining(p1Req), expect.any(Object));
    expect([infoText(), /load_failed/.test(bodyText())]).toEqual([null, true]);
    // A11y (M-A11Y / M-FOCUS-* / M-DEADZONE): real buttons, visible theme ring, button owns indent/minH.
    const ring = 'inset 0 0 0 2px var(--chakra-colors-primary-500)';
    const p1Btn = tabBtn('Name-p1');
    const expBtn = container.querySelector<HTMLButtonElement>('button[aria-expanded]');
    const g = (b: Element | null | undefined, k: string) => b?.getAttribute(k);
    const info = (b?: Element | null) => [b?.tagName, g(b, 'type'), g(b, 'data-focus-ring')];
    const okBtn = ['BUTTON', 'button', ring];
    expect([info(p1Btn), info(expBtn)]).toEqual([okBtn, okBtn]);
    expect(expBtn?.parentElement?.closest('button')).toBeNull();
    expect([g(p1Btn, 'data-min-h'), g(p1Btn, 'data-pl')]).toEqual(['0', '8px']);
    const expAttr = () => [g(expBtn, 'aria-expanded'), g(expBtn, 'aria-label')];
    expect(expAttr()).toEqual(['false', 'chat:response.click_to_expand']);
    await act(async () => expBtn?.click());
    const c1Pl = g(tabBtn('Name-c1'), 'data-pl');
    expect([...expAttr(), c1Pl]).toEqual(['true', 'common:Fold', '36px']);
    expect(bodyText()).toMatch(/--.*0s|0s.*--/);
    await clickTab('Name-small-2');
    expect(infoText()).toContain('inline-ok');
    let resolveP1!: (v: SkeletonNode[]) => void;
    getNode.mockImplementationOnce(() => new Promise((r) => (resolveP1 = r)));
    await clickTab('Name-p1');
    expect(byTestId('spinner')).not.toBeNull();
    const p1Ok = { moduleType: NodeType.loop, runningTime: 2.34, textOutput: 'hyd-p1' };
    await act(async () => resolveP1([makeNode('p1', p1Ok)]));
    expect([bodyText().includes('2.34s'), infoText()]).toEqual([true, 'Name-p1|hyd-p1|4.5']);
    mockChild('c1', { runningTime: 1.3, textOutput: 'big-c1' });
    await clickTab('Name-c1');
    mockChild('d1-node', { runningTime: 2.4, textOutput: 'big-d1' });
    await clickTab('Name-d1-node');
    await clickTab('Name-c1');
    expect([getNode.mock.calls.length, infoText()]).toEqual([4, 'Name-c1|big-c1|0']);
    expect(bodyText()).toMatch(/1\.3s.*2\.4s|2\.4s.*1\.3s/);
    getNode.mockClear();
    mocks.isPc = false;
    await renderInCtx(buildEl(ResponseBox, { key: 'm', response: tree, dataId: 'd1' }));
    await clickTab('Name-small-2');
    const backBtn = container.querySelector<HTMLButtonElement>('button[aria-label="common:back"]');
    expect([info(backBtn), infoText()]).toEqual([okBtn, 'Name-small-2|inline-ok|0']);
    await act(async () => backBtn?.click());
    expect([infoText(), Boolean(tabBtn('Name-small-2'))]).toEqual([null, true]);
    await showContent(makeNode('mem-1'), { chatId: '' });
    expect(getNode).not.toHaveBeenCalled();
    const run = vi.fn();
    mocks.req = { loading: false, data: [], error: new Error('503'), run };
    await renderInCtx(buildEl(WholeResponseModal, { dataId: 'd-err', onClose: vi.fn() }));
    const errRes = [bodyText().includes('common:load_failed'), byTestId('empty-tip')];
    expect(errRes).toEqual([true, null]);
    await act(async () => container.querySelector('button')?.click());
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('F4+F5, helpers, Case C/D, P1-2/P1-3 path isolation (M-P1-3-PATHKEY-FE) & M-FE-1 cycle guard', async () => {
    let resolveA!: (v: SkeletonNode[]) => void;
    let signalA: AbortSignal | undefined;
    const getNode = mocks.getChatResDataNode;
    const [hChild, hOff] = [childOf('host'), offChildOf('host')];
    const hostFull = withKids('host', [
      hChild('C', { textOutput: 'fresh-C' }),
      hChild('C-sib', { textOutput: 'sib-cached' })
    ]);
    getNode
      .mockImplementationOnce((_: unknown, cfg?: { cancelToken?: AbortController }) => {
        signalA = cfg?.cancelToken?.signal;
        return new Promise((r) => (resolveA = r));
      })
      .mockResolvedValueOnce([hostFull]);
    const nodeC = hOff('C');
    await showContent(offNode('A'), { shareId: 's1' });
    await showContent(nodeC, { shareId: 's1' });
    expect(signalA?.aborted).toBe(true);
    await act(async () => resolveA([makeNode('A', { textOutput: 'stale-A' })]));
    expect(infoText()).toContain('fresh-C');
    await showContent(hOff('C-sib'), { shareId: 's1' });
    expect([getNode.mock.calls.length, infoText()]).toEqual([2, 'Name-C-sib|sib-cached|0']);
    getNode.mockResolvedValueOnce([hChild('C', { textOutput: 'reset-C' })]);
    await showContent(nodeC, { chatId: 'chat-2', shareId: 's2' });
    expect([getNode.mock.calls.length, infoText()]).toEqual([3, 'Name-C|reset-C|0']);
    const emptyPair = [makeNode('', { nodeId: 'n1' }), makeNode('', { nodeId: 'n2' })];
    const emptyKeys = emptyPair.map(responseData.getResponseNodeSelectionKey);
    expect(emptyKeys).toEqual(['n1\u0000', 'n2\u0000']);
    expect(responseData.getSideTabItems(emptyPair).map((tab) => tab.key)).toEqual(emptyKeys);
    expect(responseData.flattenResponse(emptyPair).map((n) => n.id)).toEqual(['n1', 'n2']);
    const same = makeNode('same');
    const dupTabs = responseData.getSideTabItems([withKids('pA', [same]), withKids('pB', [same])]);
    expect(dupTabs[0].children[0].key).not.toBe(dupTabs[1].children[0].key);
    const p1Kid = childOf('p1')('c1', { totalPoints: 3.5 });
    const p1Ex = offNode('p1', { nodeLocator: 'signed.tok', errorText: 'x'.repeat(256) });
    const p1Full = makeNode('p1', { error: { message: 'full' } });
    const merged = mergeOne({ ...p1Ex, childrenResponses: [p1Kid] }, p1Full);
    expect(Object.hasOwn(merged, 'errorText') || Object.hasOwn(merged, 'nodeLocator')).toBe(false);
    expect([merged.error, getChildrenTotalPoints(merged)]).toEqual([{ message: 'full' }, 3.5]);
    const nodeG = (extra?: Extra) => makeNode('G', { parentId: 'C', ...extra });
    const nestPCG = (g: SkeletonNode, f: Extra = {}) => {
      const c = makeNode('C', { parentId: 'P', ...f, childrenResponses: [g] });
      return makeNode('P', { ...f, childrenResponses: [c] });
    };
    const nested = [nestPCG(nodeG(off), off)];
    expect(responseData.indexHydratedNodeSubtree(nested).has('C\u0000P')).toBe(false);
    const gFull = nodeG({ totalPoints: 3, textOutput: 'g-full' });
    const [promotedP] = mergeTree(nested, [makeNode('P', { textOutput: 'p-ok' }), gFull]);
    const promRes = [firstChild(promotedP)?.offloaded, deepLeaf(promotedP)?.textOutput];
    expect(promRes).toEqual([true, 'g-full']);
    // M-FE-1 & shared cycle guard: cyclic identical identity keys & self-ref objects terminate safely.
    const selfRef: SkeletonNode = makeNode('cyc');
    selfRef.childrenResponses = [selfRef];
    expect(collectBlockedRootPromoteKeys([selfRef]).has('cyc\u0000')).toBe(true);
    const [n0Child, selfN0] = [childOf('n0'), offNode('n0', { parentId: 'n0' })];
    const midKids = [selfN0, offNode('leaf')];
    const midN0 = n0Child('n0', { textOutput: 'mid-n0', childrenResponses: midKids });
    const outerN0 = makeNode('n0', { textOutput: 'out', childrenResponses: [midN0] });
    const sibN0 = makeNode('n0', { parentId: 'sib', childrenResponses: [selfN0] });
    const hyds = [outerN0, midN0, n0Child('leaf', { textOutput: 'hyd-1' })];
    const [mergedN0, mergedSib] = mergeTree([offNode('n0'), sibN0], hyds);
    const leafTxt = (n?: SkeletonNode) => firstChild(n)?.childrenResponses?.[1]?.textOutput;
    expect([mergedN0.offloaded, firstChild(mergedSib)?.textOutput]).toEqual([undefined, 'mid-n0']);
    expect([leafTxt(mergedN0), leafTxt(mergedSib)]).toEqual(['hyd-1', 'hyd-1']);
    // P1 #2 Case C/D + P1-2/P1-3 ancestor-path isolation (kills M-P1-3-PATHKEY-FE).
    const shared = (totalPoints: number, e?: Extra) =>
      makeNode('shared-id', { parentId: 'host-a', totalPoints, ...e });
    const hostPlg = (e: Extra) => makeNode('host-a', { moduleType: NodeType.pluginModule, ...e });
    const [toolOff, p4Off] = [shared(1, { moduleType: NodeType.tool, ...off }), shared(4, off)];
    const caseCTree = [hostPlg({ ...off, childrenResponses: [toolOff], pluginDetail: [p4Off] })];
    const hostC = hostPlg({ pluginDetail: [shared(4, { textOutput: 'from-pluginDetail' })] });
    const toolC = shared(1, { moduleType: NodeType.tool, textOutput: 'from-tool' });
    const cMid2 = mergeTree(caseCTree, [toolC]);
    expect(cMid2[0]?.pluginDetail?.[0]).toMatchObject({ totalPoints: 4, ...off });
    const cRuns = [mergeTree(mergeTree(caseCTree, [hostC]), [toolC]), mergeTree(cMid2, [hostC])];
    for (const [host] of cRuns) {
      const [p0, c0] = [host?.pluginDetail?.[0], host?.childrenResponses?.[0]];
      expect([p0?.textOutput, p0?.totalPoints]).toEqual(['from-pluginDetail', 4]);
      expect([c0?.textOutput, c0?.totalPoints]).toEqual(['from-tool', 1]);
    }
    const g4 = nodeG({ totalPoints: 4, ...off });
    const caseDTree = [nestPCG(g4, off), nodeG({ totalPoints: 1, ...off })];
    const [d1P, d1Orphan] = mergeTree(caseDTree, [nodeG({ totalPoints: 1, textOutput: 'orphan' })]);
    const g4Full = nestPCG(nodeG({ totalPoints: 4, textOutput: 'nested' }));
    const [d2P, d2Orphan] = mergeTree(caseDTree, [g4Full]);
    expect(deepLeaf(d1P)).toMatchObject({ ...off, totalPoints: 4 });
    expect([d1Orphan?.textOutput, deepLeaf(d2P)?.textOutput]).toEqual(['orphan', 'nested']);
    expect(d2Orphan).toMatchObject({ ...off, totalPoints: 1 });
    const loopOf = (moduleType: FlowNodeTypeEnum, extra?: Extra) => ({
      loopDetail: [makeNode('n3', { moduleType, ...extra })]
    });
    const [dsType, prType] = [NodeType.datasetSearchNode, NodeType.parallelRun];
    const r0 = makeNode('n0', loopOf(prType, off));
    const r1 = offNode('n0', { parentId: 'X', ...loopOf(dsType, off) });
    const r1Hyd = makeNode('n0', { parentId: 'X', ...loopOf(dsType, { textOutput: 'ds' }) });
    const [p13R0, p13R1] = mergeTree([r0, r1], [r1Hyd]);
    const [loop0, loop1] = [p13R0?.loopDetail?.[0], p13R1?.loopDetail?.[0]];
    expect([loop0?.offloaded, loop0?.moduleType]).toEqual([true, prType]);
    expect([loop1?.moduleType, loop1?.textOutput]).toEqual([dsType, 'ds']);
    // Non-slim Case 1 FE, self-id wrapper + pluginDetail guard, C2 order & C3/C4 isolation (M-C4-FE).
    const xAtB = offNode('X', { parentId: 'B' });
    const c1Tree = [withKids('A', [xAtB]), withKids('B', [xAtB])];
    const [c1A, c1B] = mergeTree(c1Tree, [childOf('B')('X', { textOutput: 'from-B' })]);
    expect([firstChild(c1A)?.offloaded, firstChild(c1B)?.textOutput]).toEqual([true, 'from-B']);
    const [aOff, aHyd] = [offChildOf('X')('A'), childOf('X')('A', { textOutput: 'a-ok' })];
    const innerX = makeNode('X', { parentId: 'orphan', childrenResponses: [aOff] });
    const detX = makeNode('X', { pluginDetail: [withKids('X', [aOff])] });
    const [p3, p3Det] = mergeTree([withKids('X', [innerX]), detX], [aHyd]);
    expect([deepLeaf(p3)?.textOutput, deepLeaf(p3)?.offloaded]).toEqual(['a-ok', undefined]);
    expect(p3Det?.pluginDetail?.[0]?.childrenResponses?.[0]?.offloaded).toBe(true);
    const cacheMerge = (skel: SkeletonNode[], batches: SkeletonNode[][]) => {
      const cache = new Map<string, SkeletonNode>();
      for (const batch of batches)
        responseData.indexHydratedNodeSubtree(batch).forEach((n, k) => {
          cache.set(k, cache.has(k) ? mergeOne(cache.get(k)!, n) : n);
        });
      return mergeRes({ tree: skel, hydratedNodes: cache });
    };
    const [pCh, pOff] = [childOf('P'), offChildOf('P')];
    const [oCh, oOff] = [childOf('other'), offChildOf('other')];
    const pOf = (kids: SkeletonNode[]) => [withKids('P', kids)];
    const [c1, c2, c3] = [pCh('C1'), pCh('C2'), pCh('C3')];
    const pOffOf = (ks: string[]) => [offNode('P', { childrenResponses: ks.map((k) => pOff(k)) })];
    const c2Rev = cacheMerge(pOffOf(['C1', 'C2']), [pOf([c2]), pOf([c1])]);
    const c2Seq = cacheMerge(pOffOf(['C1', 'C2', 'C3']), [pOf([c1]), pOf([c1, c2]), pOf([c1, c3])]);
    expect(childIds(c2Rev[0])).toEqual(['C1', 'C2']);
    expect(childIds(c2Seq[0])).toEqual(['C1', 'C2', 'C3']);
    const leafTool = oOff('leaf', { moduleType: NodeType.tool, totalPoints: 99 });
    const c3Host = pCh('other', { pluginDetail: [oOff('leaf')], childrenResponses: [leafTool] });
    const c3Shell = pOff('other', { pluginDetail: [oCh('leaf', { textOutput: 'pd' })] });
    const c3Other = firstChild(mergeTree(pOf([c3Host]), [c3Shell])[0]);
    const [c3Pd, c3Sib] = [c3Other?.pluginDetail?.[0], firstChild(c3Other)];
    expect([c3Pd?.textOutput, c3Pd?.offloaded]).toEqual(['pd', undefined]);
    const sibGot = [c3Sib?.moduleType, c3Sib?.totalPoints, c3Sib?.offloaded];
    expect(sibGot).toEqual([NodeType.tool, 99, true]);
    const [kCh, kOff] = [childOf('X')('K'), offChildOf('X')('K')];
    const xTool = pCh('X', { moduleType: NodeType.tool, childrenResponses: [kCh] });
    const xOffK = pOff('X', { moduleType: NodeType.tool, childrenResponses: [kOff] });
    const aP = withKids('A', [childOf('A')('P', { childrenResponses: [xOffK] })]);
    const bSkel = withKids('B', [offChildOf('B')('P', { childrenResponses: [pOff('X')] })]);
    const c4Skel = [aP, bSkel];
    const g2 = (n?: SkeletonNode) => firstChild(firstChild(n));
    const c4G = g2(mergeTree(c4Skel, [xTool])[1]);
    expect([c4G?.moduleType, c4G?.offloaded]).toEqual([NodeType.chatNode, true]);
    const aOffP = offChildOf('A')('P', { childrenResponses: [xTool] });
    const bP = childOf('B')('P', { childrenResponses: [pCh('X')] });
    const c4Full = cacheMerge(c4Skel, [[aOffP], [bP]]);
    const c4Got = [childIds(g2(c4Full[0])), g2(c4Full[1])?.childrenResponses];
    expect(c4Got).toEqual([['K'], undefined]);
  });
});
