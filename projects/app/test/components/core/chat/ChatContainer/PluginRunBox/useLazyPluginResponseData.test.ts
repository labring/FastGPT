import { JSDOM } from 'jsdom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ChatRoleEnum,
  ChatSourceTypeEnum,
  ChatStatusEnum
} from '@fastgpt/global/core/chat/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatHistoryItemResSkeletonType } from '@fastgpt/global/core/chat/type';
import { ChatRecordContext } from '@/web/core/chat/context/chatRecordContext';
import { WorkflowRuntimeContext } from '@/components/core/chat/ChatContainer/context/workflowRuntimeContext';
import { PluginRunContext } from '@/components/core/chat/ChatContainer/PluginRunBox/context';
import {
  useLazyPluginResponseData,
  type LazyPluginResponseDataState
} from '@/components/core/chat/ChatContainer/PluginRunBox/hooks/useLazyPluginResponseData';
import type { ChatSiteItemType } from '@/components/core/chat/ChatContainer/ChatBox/type';

const mocks = vi.hoisted(() => ({ getChatResDataSkeleton: vi.fn(), getChatResDataNode: vi.fn() }));
vi.mock('@/web/core/chat/record/api', () => mocks);

type SkeletonNode = ChatHistoryItemResSkeletonType;
const NodeType = FlowNodeTypeEnum;
const sourceId = '507f1f77bcf86cd799439011';
const makeNode = (id: string, extra?: Partial<SkeletonNode>): SkeletonNode => {
  const base = { id, nodeId: id, moduleName: id, moduleType: NodeType.pluginOutput };
  return { ...base, ...extra };
};
const makeOutputNode = (extra?: Partial<SkeletonNode>) => makeNode('out-1', extra);
const aiBase = {
  obj: ChatRoleEnum.AI,
  value: [{ text: { content: 'ok' } }],
  status: ChatStatusEnum.finish
};
const makeAiRecord = (dataId: string, responseData?: SkeletonNode[]): ChatSiteItemType => ({
  dataId,
  ...aiBase,
  ...(responseData !== undefined ? { responseData } : {})
});
const createEl = React.createElement;
const emptyList = async () => [];
const noop = () => {};

describe('useLazyPluginResponseData (F6)', () => {
  let dom: JSDOM, root: Root, latest: LazyPluginResponseDataState;
  const { getChatResDataSkeleton: getSkeleton, getChatResDataNode: getNode } = mocks;
  beforeEach(() => {
    vi.clearAllMocks();
    dom = new JSDOM('<!doctype html><html><body></body></html>');
    const doc = dom.window.document;
    const g = { window: dom.window, document: doc, IS_REACT_ACT_ENVIRONMENT: true };
    Object.assign(globalThis, g);
    root = createRoot(doc.body.appendChild(doc.createElement('div')));
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    dom.window.close();
  });
  const Probe = ({ requirePluginOutput }: { requirePluginOutput?: boolean }) => {
    latest = useLazyPluginResponseData({ requirePluginOutput });
    return null;
  };
  const createRecordsState = (initial: ChatSiteItemType[]) => {
    let records = initial;
    const setChatRecords: React.Dispatch<React.SetStateAction<ChatSiteItemType[]>> = (action) => {
      records = typeof action === 'function' ? action(records) : action;
    };
    const [Wf, Rec, Plg] = [
      WorkflowRuntimeContext.Provider,
      ChatRecordContext.Provider,
      PluginRunContext.Provider
    ];
    const srcTarget = { sourceType: ChatSourceTypeEnum.app, sourceId };
    type WfVal = React.ComponentProps<typeof Wf>['value'];
    const wfA = { sourceTarget: srcTarget, sourceKey: `app:${sourceId}`, fileUploading: false };
    const wfBase: Omit<WfVal, 'chatId'> = {
      ...wfA,
      setFileUploadingCount: noop,
      fileUploadMode: 'runtime'
    };
    const rA = { isLoadingRecords: false, isInitialLoadingRecords: false };
    const rB = { isChatRecordsLoaded: true, refreshChatRecords: emptyList };
    const rC = { truncateChatRecords: emptyList, setChatRecords, scrollProps: {} };
    const rBase = { ...rA, ...rB, ...rC, itemRefs: { current: new Map() } };
    const pluginVal = { isChatting: false, onSubmit: async () => {}, instruction: '' };
    type Opts = { requirePluginOutput?: boolean; loadedChatId?: string };
    const render = (chatId: string, opts?: Opts) => {
      const loadedChatId = opts && 'loadedChatId' in opts ? opts.loadedChatId : chatId;
      const wfVal: WfVal = { ...wfBase, chatId };
      const rDyn = { chatRecords: records, loadedChatId, totalRecordsCount: records.length };
      const probe = createEl(Probe, { requirePluginOutput: opts?.requirePluginOutput ?? true });
      const inner = createEl(Plg, { value: pluginVal, children: probe });
      const mid = createEl(Rec, { value: { ...rBase, ...rDyn }, children: inner });
      return act(async () => root.render(createEl(Wf, { value: wfVal, children: mid })));
    };
    const go = (chatId: string, next: ChatSiteItemType[]) => ((records = next), render(chatId));
    return { get: () => records, set: (n: ChatSiteItemType[]) => (records = n), render, go };
  };

  it('guards cross-chat mismatch, retries 503, hydrates Output with hydratePluginOutput, and aborts on switch', async () => {
    const state = createRecordsState([makeAiRecord('ai-1')]);
    await state.render('chat-new', { loadedChatId: 'chat-old' });
    expect(getSkeleton).not.toHaveBeenCalled();
    getSkeleton.mockRejectedValueOnce(new Error('503 unavailable'));
    await state.render('chat-new');
    const expected = { chatId: 'chat-new', dataId: 'ai-1', hydratePluginOutput: true };
    expect(getSkeleton).toHaveBeenCalledWith(expect.objectContaining(expected), expect.any(Object));
    expect([latest.hasError, state.get()[0].responseData]).toEqual([true, undefined]);
    const bigHttp = makeNode('big-http', { moduleType: NodeType.httpRequest468, offloaded: true });
    const hydratedOut = [bigHttp, makeOutputNode({ pluginOutput: { v: 1 } })];
    getSkeleton.mockResolvedValueOnce(hydratedOut);
    await act(async () => latest.retry());
    expect([latest.hasError, state.get()[0].responseData]).toEqual([false, hydratedOut]);
    for (const requirePluginOutput of [true, false, true])
      await state.render('chat-new', { requirePluginOutput });
    expect([getSkeleton.mock.calls.length, getNode.mock.calls.length]).toEqual([2, 0]);
    let capturedSignal: AbortSignal | undefined;
    getSkeleton.mockImplementationOnce((_: unknown, cfg?: { cancelToken?: AbortController }) => {
      capturedSignal = cfg?.cancelToken?.signal;
      return new Promise(() => {});
    });
    state.set([makeAiRecord('ai-a')]);
    await state.render('chat-a', { requirePluginOutput: false });
    expect(capturedSignal?.aborted).toBe(false);
    await state.render('chat-b', { loadedChatId: undefined, requirePluginOutput: false });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('Detail -> Output hydrates offloaded pluginOutput via getChatResDataNode, retries 503 & preserves pending switch-back', async () => {
    const state = createRecordsState([makeAiRecord('ai-detail')]);
    const big1 = makeNode('big-1', { moduleType: NodeType.code, offloaded: true });
    const outLoc = makeOutputNode({ offloaded: true, nodeLocator: 'loc-out.sig' });
    getSkeleton.mockResolvedValueOnce([big1, outLoc]);
    await state.render('chat-d', { requirePluginOutput: false });
    const withoutHydrate = expect.not.objectContaining({ hydratePluginOutput: true });
    expect(getSkeleton).toHaveBeenCalledWith(withoutHydrate, expect.any(Object));
    expect(state.get()[0].responseData?.[1]?.offloaded).toBe(true);
    getNode.mockRejectedValueOnce(new Error('503'));
    await state.render('chat-d');
    const np = { chatId: 'chat-d', dataId: 'ai-detail', nodeResponseId: 'out-1' };
    const npExp = expect.objectContaining({ ...np, locator: 'loc-out.sig' });
    expect(getNode).toHaveBeenCalledWith(npExp, expect.any(Object));
    expect([latest.hasError, state.get()[0].responseData?.[1]?.offloaded]).toEqual([true, true]);
    getNode.mockResolvedValueOnce([makeOutputNode({ pluginOutput: { answer: 42 } })]);
    await act(async () => latest.retry());
    const rd = state.get()[0].responseData;
    const got = [latest.hasError, rd?.[0]?.offloaded, rd?.[1]?.pluginOutput];
    expect(got).toEqual([false, true, { answer: 42 }]);
    expect(rd?.[1]?.offloaded ?? rd?.[1]?.nodeLocator).toBeUndefined();
    // P1-4: switch away after error then switch back to pending fetch stays isLoading=true without stale error.
    const outSkeleton = [makeOutputNode({ offloaded: true })];
    getNode.mockRejectedValueOnce(new Error('503'));
    await state.go('chat-1', [makeAiRecord('ai-1', outSkeleton)]);
    expect(latest).toMatchObject({ isLoading: false, hasError: true });
    await state.go('chat-2', [makeAiRecord('ai-2', [])]);
    let resolvePending!: (val: SkeletonNode[]) => void;
    getNode.mockImplementationOnce(() => new Promise((resolve) => (resolvePending = resolve)));
    await state.go('chat-1', [makeAiRecord('ai-1', outSkeleton)]);
    expect(latest).toMatchObject({ isLoading: true, hasError: false });
    await act(async () => resolvePending([makeOutputNode({ pluginOutput: { ok: 1 } })]));
    await state.render('chat-1');
    expect(latest).toMatchObject({ isLoading: false, hasError: false });
  });
});
