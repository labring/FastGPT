import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type {
  AIChatItemValueItemType,
  ChatHistoryItemResType,
  ToolModuleResponseItemType
} from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import {
  workflowSseEvent,
  type WorkflowResponseItemType
} from '@fastgpt/global/core/workflow/runtime/sse';
import { textAdaptGptResponse } from '@fastgpt/global/core/workflow/runtime/utils';
import { MODERATION_BLOCKED_REPLACE_TEXT } from '@fastgpt/global/core/plugin/moderation/constants';
import type {
  ChatSubagentItemRepository,
  ChatSubagentRunRead
} from '@fastgpt/dal/db/repos/chatSubagentItem/repo.type';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { ChatResponseStorageUnavailableError } from '@fastgpt/service/common/http/apiError';
import {
  buildChatResponseOffloadKey,
  getS3ChatResponseOffloadSource
} from '@fastgpt/service/common/s3/sources/chatResponseOffload';
import { isUnrecoverableWorkflowPersistenceError } from '@fastgpt/service/core/chat/nodeResponseStorage';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import type { WorkflowCallFrame } from '@fastgpt/service/core/workflow/dispatch/context';
import { WorkflowMemoryContext } from '@fastgpt/service/core/workflow/dispatch/context/memory';
import { summarizeRuntimeNodeResponses } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { createAgentLoopCoreNodeResponseEventCollector } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/adapter/nodeResponse/eventCollector';
import { createAgentLoopCoreToolRuntime } from '@fastgpt/service/core/workflow/dispatch/ai/agentLoopCore/application/runtime/toolRuntime';
import { STOPPED_TOOL_RESPONSE_TEXT } from '@fastgpt/service/common/system/abort';
import {
  captureTestWorkflowContext,
  createTestRuntimeControl,
  createTestWorkflowDispatch,
  createTestWorkflowFileContext,
  getCapturedTestWorkflowContext,
  runWithTestWorkflowContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';

const mocks = vi.hoisted(() => ({
  runWorkflow: vi.fn(),
  authAppByTmbId: vi.fn(),
  getAppVersionById: vi.fn(),
  chatItemListByDataIds: vi.fn(),
  checkToolResultModeration: vi.fn(async ({ response }: { response?: string }) => response ?? ''),
  repo: {
    insertRun: vi.fn<ChatSubagentItemRepository['insertRun']>(),
    findRunsBySubSession: vi.fn<ChatSubagentItemRepository['findRunsBySubSession']>(),
    deleteBySource: vi.fn<ChatSubagentItemRepository['deleteBySource']>(),
    rebindChatId: vi.fn<ChatSubagentItemRepository['rebindChatId']>()
  }
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  runWorkflow: (args: any) => mocks.runWorkflow(captureTestWorkflowContext(args))
}));
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: mocks.authAppByTmbId
}));
vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: mocks.getAppVersionById,
  getAppPublishedWorkflowMap: vi.fn(async () => new Map())
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getUserChatInfo: vi.fn().mockResolvedValue({ externalProvider: undefined })
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: vi.fn((token: { name?: string }) =>
      token?.name === 'ChatItemRepository'
        ? { listByDataIds: mocks.chatItemListByDataIds }
        : mocks.repo
    )
  };
});
vi.mock('@fastgpt/service/core/plugin/moderation/modelInput', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/plugin/moderation/modelInput')>();
  return {
    ...actual,
    checkToolResultModeration: (params: { response?: string }) =>
      mocks.checkToolResultModeration(params)
  };
});

import {
  createSubAgentStreamScope,
  dispatchSubAgentTool as dispatchSubAgentToolRaw
} from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app';
import {
  extractSubAgentFinalAnswer,
  loadSubAgentPriorHistories,
  resolveSubAgentSessionForRun,
  type SubAgentRootScope
} from '@fastgpt/service/core/workflow/dispatch/ai/agent/sub/app/session';

const dispatchSubAgentTool = createTestWorkflowDispatch(dispatchSubAgentToolRaw);

const TEAM_ID = '507f1f77bcf86cd799439011';
const PARENT_APP_ID = '507f1f77bcf86cd799439012';
const CHILD_APP_ID = '507f1f77bcf86cd799439013';
const OTHER_APP_ID = '507f1f77bcf86cd799439014';
const SUB_SESSION_ID = '507f1f77bcf86cd799439015';
const PLUGIN_APP_ID = '507f1f77bcf86cd799439016';

const defaultScope: SubAgentRootScope = {
  teamId: TEAM_ID,
  sourceType: ChatSourceTypeEnum.app,
  sourceId: PARENT_APP_ID,
  chatId: 'chat_1',
  responseChatItemId: 'round_current'
};

const makeTool = (
  id: string,
  overrides: Partial<ToolModuleResponseItemType> = {}
): ToolModuleResponseItemType => ({
  id,
  functionName: 'search',
  toolName: 'Search',
  toolAvatar: '',
  params: '{}',
  ...overrides
});

const makeRun = (
  runSeq: number,
  overrides: Partial<ChatSubagentRunRead> = {}
): ChatSubagentRunRead => ({
  _id: `507f1f77bcf86cd7994390a${runSeq}`,
  teamId: TEAM_ID,
  subSessionId: SUB_SESSION_ID,
  targetAppId: CHILD_APP_ID,
  rootSourceType: ChatSourceTypeEnum.app,
  rootSourceId: PARENT_APP_ID,
  rootChatId: 'chat_1',
  rootChatItemDataId: `round_${runSeq}`,
  runSeq,
  status: 'completed',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  input: [{ text: { content: `q${runSeq}` } }],
  steps: [{ text: { content: `a${runSeq}` } }],
  ...overrides
});

const makeWorkflowResult = (
  assistantResponses: AIChatItemValueItemType[],
  overrides: Record<string, unknown> = {}
) => ({
  assistantResponses,
  flowUsages: [],
  system_memories: {},
  workflowRuntimeSummary: summarizeRuntimeNodeResponses(undefined, []),
  ...overrides
});

const makeInterrupt = (
  type: 'userInput' | 'paymentPause',
  interruptId: string,
  nodeId: string
) => ({
  interruptId,
  scopePath: `root/call_sub_1/child/${nodeId}`,
  rootEntryNodeId: nodeId,
  sourceNodeId: nodeId,
  priority: 1 as const,
  prompt:
    type === 'userInput'
      ? { type: 'userInput' as const, params: { description: 'Provide budget', inputForm: [] } }
      : { type: 'paymentPause' as const, params: { description: 'Insufficient balance' } }
});

type RawDispatchSubAgentProps = Parameters<typeof dispatchSubAgentToolRaw>[0];
type DispatchSubAgentTestProps = Parameters<typeof dispatchSubAgentTool>[0];

const createRawBaseProps = (): RawDispatchSubAgentProps => ({
  callId: 'call_sub_1',
  stream: true,
  app: { id: CHILD_APP_ID, name: 'Researcher Agent', avatar: '' },
  userChatInput: 'Analyze Q4 revenue',
  customAppVariables: {},
  runningAppInfo: {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: PARENT_APP_ID,
    teamId: TEAM_ID,
    tmbId: 'tmb_1',
    name: 'Parent Agent'
  },
  runningUserInfo: {
    teamId: TEAM_ID,
    tmbId: 'tmb_1',
    username: 'tester',
    teamName: 'Team',
    memberName: 'Tester',
    contact: ''
  },
  timezone: 'Asia/Shanghai',
  externalProvider: {},
  uid: 'user_1',
  chatId: 'chat_1',
  responseChatItemId: 'round_current',
  query: []
});

const createBaseProps = (
  overrides: Partial<DispatchSubAgentTestProps> = {}
): DispatchSubAgentTestProps => ({
  ...createRawBaseProps(),
  ...overrides
});

describe('subAgent pure helpers & stream envelope', () => {
  it('extracts deterministic final answer ignoring displayOnly entries', () => {
    const items: AIChatItemValueItemType[] = [
      { text: { content: 'Searching...' }, tools: [makeTool('t1', { response: 'ok' })] },
      { text: { content: 'Final answer' } },
      { displayOnly: true, text: { content: 'Ignored displayOnly' } }
    ];
    expect(extractSubAgentFinalAnswer(items, 'completed')).toBe('Final answer');
    expect(extractSubAgentFinalAnswer([items[0]], 'completed')).toBe('Searching...');
    expect(extractSubAgentFinalAnswer([items[0]], 'stopped')).toBe('Searching...');
  });

  it('enforces 7-event whitelist, strips displayOnly, flattens nested subAgentEvent, and closes gate', () => {
    const forwarded: WorkflowResponseItemType[] = [];
    const scope = createSubAgentStreamScope({
      parentStream: (ev) => forwarded.push(ev),
      toolCallPath: ['call_B']
    });

    const hiChunk = textAdaptGptResponse({ text: 'hi' });
    scope.stream({ id: 'resp_1', event: SseResponseEventEnum.answer, data: hiChunk });
    scope.stream({
      event: SseResponseEventEnum.toolCall,
      data: { tool: makeTool('t1', { params: '' }), displayOnly: true }
    });
    scope.stream({
      event: SseResponseEventEnum.flowNodeStatus,
      data: { status: 'running', name: 'n' }
    });
    scope.stream({ event: SseResponseEventEnum.error, data: { message: 'boom' } });
    scope.stream(
      workflowSseEvent.interactive({
        type: 'paymentPause',
        interruptId: 'int_1',
        status: 'pending',
        params: { description: 'pay' }
      })
    );
    scope.stream({ data: '[DONE]' });
    const nested = workflowSseEvent.subAgentEvent({
      toolCallPath: ['call_B', 'call_C'],
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({ text: 'deep' })
    });
    scope.stream(nested);
    scope.close();
    scope.stream({
      event: SseResponseEventEnum.answer,
      data: textAdaptGptResponse({ text: 'late' })
    });

    expect(forwarded).toHaveLength(3);
    expect(forwarded[0]).toEqual({
      event: SseResponseEventEnum.subAgentEvent,
      data: {
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.answer,
        responseValueId: 'resp_1',
        data: hiChunk
      }
    });
    expect(forwarded[1]).toEqual({
      event: SseResponseEventEnum.subAgentEvent,
      data: {
        toolCallPath: ['call_B'],
        event: SseResponseEventEnum.toolCall,
        data: { tool: makeTool('t1', { params: '' }) }
      }
    });
    expect(forwarded[2]).toBe(nested);
  });
});

describe('resolveSubAgentSessionForRun (Option A causal chain)', () => {
  const resolveSession = (resumeAgentId?: string) =>
    resolveSubAgentSessionForRun({
      scope: defaultScope,
      targetAppId: CHILD_APP_ID,
      resumeAgentId,
      repo: mocks.repo
    });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chatItemListByDataIds.mockResolvedValue([]);
  });

  it('starts a new session with zero DB calls and rejects invalid, missing, or mismatched resumeAgentId', async () => {
    const fresh = await resolveSession();
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(fresh.subSessionId).toMatch(/^[a-f0-9]{24}$/);
      expect(fresh.runSeq).toBe(1);
      expect(fresh.parentRunSeq).toBeUndefined();
      expect(fresh.histories).toEqual([]);
    }
    expect(mocks.repo.findRunsBySubSession).not.toHaveBeenCalled();

    expect((await resolveSession('not-object-id')).ok).toBe(false);

    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([]);
    expect((await resolveSession(SUB_SESSION_ID)).ok).toBe(false);

    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([
      makeRun(1, { targetAppId: OTHER_APP_ID })
    ]);
    const mismatch = await resolveSession(SUB_SESSION_ID);
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.errorMessage).toContain('targetAppId mismatch');
  });

  const mockLiveRounds = (...ids: string[]) =>
    mocks.chatItemListByDataIds.mockResolvedValueOnce(ids.map((dataId) => ({ dataId })));

  it('enforces Option A causal chain: truncates deleted ancestors, preserves rollback-branched double resumes, and treats in-flight round as live', async () => {
    // 1. Tail deletion (round_2 deleted): keeps run 1, returns runSeq=3 & parentRunSeq=1
    const run1 = makeRun(1, {
      steps: [{ text: { content: 'a1' } }, { contextCheckpoint: 'compressed summary s1' }]
    });
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([run1, makeRun(2, { parentRunSeq: 1 })]);
    mockLiveRounds('round_1');
    expect(await resolveSession(SUB_SESSION_ID)).toEqual({
      ok: true,
      subSessionId: SUB_SESSION_ID,
      runSeq: 3,
      parentRunSeq: 1,
      histories: [
        { obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
        {
          obj: ChatRoleEnum.AI,
          value: [{ text: { content: 'a1' } }, { contextCheckpoint: 'compressed summary s1' }]
        }
      ]
    });

    // 2. Second resume after rollback + subsequent linear run with omitted parentRunSeq:
    // run 3 branched from parentRunSeq=1, run 4 linearly omitted parentRunSeq -> resolves [run1, run3, run4]
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([
      run1,
      makeRun(2),
      makeRun(3, { parentRunSeq: 1 }),
      makeRun(4)
    ]);
    mockLiveRounds('round_1', 'round_3', 'round_4');
    const doubleResume = await resolveSession(SUB_SESSION_ID);
    expect(doubleResume.ok).toBe(true);
    if (doubleResume.ok) {
      expect([doubleResume.runSeq, doubleResume.parentRunSeq]).toEqual([5, 4]);
      expect(doubleResume.histories.map((item) => item.value[0]?.text?.content)).toEqual([
        'q1',
        'a1',
        'q3',
        'a3',
        'q4',
        'a4'
      ]);
    }

    // 2b. loadSubAgentPriorHistories resolves the exact same chain with linear-omitted parentRunSeq
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([
      run1,
      makeRun(2),
      makeRun(3, { parentRunSeq: 1 }),
      makeRun(4)
    ]);
    mockLiveRounds('round_1', 'round_3', 'round_4');
    const priorHistories = await loadSubAgentPriorHistories({
      scope: defaultScope,
      targetAppId: CHILD_APP_ID,
      subSessionId: SUB_SESSION_ID,
      beforeRunSeq: 5,
      repo: mocks.repo
    });
    expect(priorHistories.map((item) => item.value[0]?.text?.content)).toEqual([
      'q1',
      'a1',
      'q3',
      'a3',
      'q4',
      'a4'
    ]);

    const key = buildChatResponseOffloadKey({
      ...defaultScope,
      kind: 'subagent',
      rowId: run1._id
    });
    const offRun = makeRun(1, { offloadKey: key });
    const readSpy = vi
      .spyOn(getS3ChatResponseOffloadSource(), 'readPayload')
      .mockRejectedValue(new Error('s3 down'));
    try {
      const priorOpts = {
        scope: defaultScope,
        targetAppId: CHILD_APP_ID,
        subSessionId: SUB_SESSION_ID,
        beforeRunSeq: 2,
        repo: mocks.repo
      };
      for (const load of [
        () => resolveSession(SUB_SESSION_ID),
        () => loadSubAgentPriorHistories(priorOpts)
      ]) {
        mocks.repo.findRunsBySubSession.mockResolvedValueOnce([offRun]);
        mockLiveRounds('round_1');
        const err = await load().catch((e: unknown) => e);
        expect([
          err instanceof ChatResponseStorageUnavailableError,
          isUnrecoverableWorkflowPersistenceError(err)
        ]).toEqual([true, true]);
      }
    } finally {
      readSpy.mockRestore();
    }

    // 3. Linear descendant of deleted round_2 (omitted parentRunSeq -> runSeq - 1 = 2) stays invalidated;
    // corrupted gap [run1, run3(omitted)] also does not bridge across missing run 2
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([run1, makeRun(2), makeRun(3)]);
    mockLiveRounds('round_1', 'round_3');
    const middleDeleted = await resolveSession(SUB_SESSION_ID);
    expect(middleDeleted.ok).toBe(true);
    if (middleDeleted.ok) {
      expect([
        middleDeleted.runSeq,
        middleDeleted.parentRunSeq,
        middleDeleted.histories.length
      ]).toEqual([4, 1, 2]);
    }

    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([run1, makeRun(3)]);
    mockLiveRounds('round_1', 'round_3');
    const gapTruncated = await resolveSession(SUB_SESSION_ID);
    expect(gapTruncated.ok).toBe(true);
    if (gapTruncated.ok) {
      expect([
        gapTruncated.runSeq,
        gapTruncated.parentRunSeq,
        gapTruncated.histories.length
      ]).toEqual([4, 1, 2]);
    }

    // 4. Head deletion (round_1 deleted): rejected
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([makeRun(1), makeRun(2)]);
    mockLiveRounds('round_2');
    const headRes = await resolveSession(SUB_SESSION_ID);
    expect(headRes.ok).toBe(false);
    if (!headRes.ok) expect(headRes.errorMessage).toContain('parent turn was deleted');

    // 5. In-flight current parent round treated as live without querying MongoChatItem
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([
      makeRun(1, { rootChatItemDataId: 'round_current' })
    ]);
    const inFlightRes = await resolveSession(SUB_SESSION_ID);
    expect(inFlightRes.ok).toBe(true);
    if (inFlightRes.ok) expect(inFlightRes.runSeq).toBe(2);
  });
});

describe('dispatchSubAgentTool orchestration', () => {
  const mockRunText = (content: string, overrides?: Record<string, unknown>) =>
    mocks.runWorkflow.mockResolvedValueOnce(makeWorkflowResult([{ text: { content } }], overrides));

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkToolResultModeration.mockImplementation(async ({ response }) => response ?? '');
    mocks.authAppByTmbId.mockResolvedValue({
      app: {
        _id: CHILD_APP_ID,
        name: 'Researcher Agent',
        type: AppTypeEnum.chatAgent,
        teamId: TEAM_ID,
        tmbId: 'tmb_child'
      }
    });
    mocks.getAppVersionById.mockResolvedValue({
      resources: [],
      nodes: [],
      edges: [],
      chatConfig: { variables: [] }
    });
    mocks.repo.insertRun.mockResolvedValue(undefined);
    mocks.repo.findRunsBySubSession.mockResolvedValue([]);
    mocks.chatItemListByDataIds.mockResolvedValue([]);
  });

  it('uses the loaded child ID for both the callback and the parent charge', async () => {
    mockRunText('done', { flowUsages: [{ moduleName: 'Chat', totalPoints: 2 }] });
    const props = createBaseProps();
    const result = await dispatchSubAgentTool({
      ...props,
      app: { ...props.app, id: CHILD_APP_ID.toUpperCase() }
    });

    const context = getCapturedTestWorkflowContext(mocks.runWorkflow.mock.calls[0][0]);
    expect(context.parentCharge).toMatchObject({ appId: CHILD_APP_ID });
    expect(result.usages).toMatchObject([
      { appId: CHILD_APP_ID, summaryId: context.parentCharge?.summaryId, totalPoints: 2 }
    ]);
  });

  it.each<{ name: string; callStack: WorkflowCallFrame[] }>([
    { name: 'direct cycle (A -> A)', callStack: [{ kind: 'tool', appId: CHILD_APP_ID }] },
    {
      name: 'indirect App -> Plugin -> App cycle',
      callStack: [
        { kind: 'root', appId: CHILD_APP_ID },
        { kind: 'workflow', appId: PLUGIN_APP_ID }
      ]
    }
  ])('rejects cycle guard violation: $name', async ({ callStack }) => {
    const res = await dispatchSubAgentTool(
      createBaseProps({ customAppVariables: { code: '09' }, runtimeControl: { callStack } })
    );
    expect(res.nodeResponse?.toolInput).toEqual({ userChatInput: 'Analyze Q4 revenue' });
    expect(res.errorMessage).toContain('recursive call cycle');
    expect(mocks.runWorkflow).not.toHaveBeenCalled();
  });

  it('defers 1-run-1-doc write to settleAfterModeration, isolates memory, respects stream flag, and skips DB when non-persistent', async () => {
    const parentMemory = WorkflowMemoryContext.fromRecord({});
    const parentStreamEvents: WorkflowResponseItemType[] = [];
    const chunk = textAdaptGptResponse({ text: 'chunk' });

    mocks.runWorkflow.mockImplementationOnce(async (args) => {
      const ctx = getCapturedTestWorkflowContext(args);
      ctx.workflowStreamResponse?.({ event: SseResponseEventEnum.answer, data: chunk });
      ctx.memoryContext.merge({ childSecret: 'isolated' });
      return makeWorkflowResult(
        [
          {
            text: { content: 'Searching...' },
            tools: [makeTool('sub_t1', { response: 'raw' })]
          },
          { text: { content: 'Pure final conclusion' } }
        ],
        { system_memories: { childSecret: 'isolated' } }
      );
    });

    const result = await dispatchSubAgentTool(
      createBaseProps({
        memoryContext: parentMemory,
        workflowStreamResponse: (ev) => parentStreamEvents.push(ev),
        runtimeControl: { persistSubagent: true }
      })
    );

    expect(result.response).toBe('Pure final conclusion');
    expect(result.subAgentRef).toEqual({
      subSessionId: expect.stringMatching(/^[a-f0-9]{24}$/),
      runSeq: 1,
      status: 'completed'
    });
    expect(result.formatModelResponse?.('Pure final conclusion')).toBe(
      `<subagent_result agent_id="${result.subAgentRef?.subSessionId}" status="completed" run_seq="1">\nPure final conclusion\n</subagent_result>`
    );
    expect(parentMemory.getDelta()).toEqual({});
    expect(parentStreamEvents).toEqual([
      {
        event: SseResponseEventEnum.subAgentEvent,
        data: { toolCallPath: ['call_sub_1'], event: SseResponseEventEnum.answer, data: chunk }
      }
    ]);
    // Write is deferred until parent moderation passes
    expect(mocks.repo.insertRun).not.toHaveBeenCalled();
    await result.settleAfterModeration?.(true);
    expect(mocks.repo.insertRun).toHaveBeenCalledTimes(1);
    const savedInitialRun = mocks.repo.insertRun.mock.calls[0][0].run;
    expect(savedInitialRun).toMatchObject({
      subSessionId: result.subAgentRef?.subSessionId,
      runSeq: 1,
      status: 'completed',
      input: [{ text: { content: 'Analyze Q4 revenue' } }]
    });
    expect(savedInitialRun).not.toHaveProperty('parentRunSeq');

    // stream=false suppresses subAgentEvent even when workflowStreamResponse is present; persistSubagent=false skips commit
    parentStreamEvents.length = 0;
    mocks.repo.insertRun.mockClear();
    mocks.runWorkflow.mockImplementationOnce(async (args) => {
      const ctx = getCapturedTestWorkflowContext(args);
      expect(args.stream).toBe(false);
      expect(ctx.workflowStreamResponse).toBeUndefined();
      return makeWorkflowResult([{ text: { content: 'Silent answer' } }]);
    });
    const silentRes = await dispatchSubAgentTool(
      createBaseProps({
        stream: false,
        workflowStreamResponse: (ev) => parentStreamEvents.push(ev),
        runtimeControl: { persistSubagent: false }
      })
    );
    expect(silentRes.response).toBe('Silent answer');
    expect(parentStreamEvents).toEqual([]);
    expect(silentRes.subAgentRef).toBeUndefined();
    expect(silentRes.settleAfterModeration).toBeUndefined();
  });

  it('skips DB write when child OR parent toolRuntime moderation blocks (including stopped runs), and commits only after moderation passes', async () => {
    // 1. Child-level moderation block omits subAgentRef and settleAfterModeration
    mockRunText('unsafe child text', {
      workflowRuntimeSummary: {
        ...summarizeRuntimeNodeResponses(undefined, []),
        hasModerationBlock: true
      }
    });
    const childBlocked = await dispatchSubAgentTool(
      createBaseProps({ runtimeControl: { persistSubagent: true } })
    );
    expect(childBlocked.response).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(childBlocked.subAgentRef).toBeUndefined();
    expect(childBlocked.formatModelResponse).toBeUndefined();
    expect(childBlocked.settleAfterModeration).toBeUndefined();
    expect(mocks.repo.insertRun).not.toHaveBeenCalled();

    // 2. Cross-layer: child passes (even with inner hasToolResultModerated=true), parent checkToolResultModeration rejects -> zero DB writes
    const fileContext = await createTestWorkflowFileContext();
    let isStopping = false;
    const runThroughToolRuntime = async (propsOverrides: Partial<RawDispatchSubAgentProps> = {}) =>
      runWithTestWorkflowContext(
        {
          fileContext,
          runtimeControl: createTestRuntimeControl({ persistSubagent: true }),
          checkIsStopping: () => isStopping,
          mcpClientMemory: {}
        },
        async () => {
          const nodeResponses: ChatHistoryItemResType[] = [];
          const collector = createAgentLoopCoreNodeResponseEventCollector({
            node: { nodeId: 'parent_agent', flowNodeType: FlowNodeTypeEnum.agent },
            nodeResponses,
            getToolInfo: () => ({ name: 'Child Agent', avatar: '' })
          });
          const call = {
            id: 'call_sub_1',
            type: 'function' as const,
            function: { name: CHILD_APP_ID, arguments: '{}' }
          };
          const toolRuntime = createAgentLoopCoreToolRuntime({
            toolProvider: {
              buildRuntimeTools: () => [],
              getToolInfo: () => undefined,
              executeTool: async () => {
                const res = await dispatchSubAgentToolRaw({
                  ...createRawBaseProps(),
                  ...propsOverrides
                });
                return {
                  ...res,
                  nodeResponse: res.nodeResponse && {
                    ...res.nodeResponse,
                    id: 'call_sub_1',
                    nodeId: 'call_sub_1',
                    runningTime: 0
                  }
                };
              }
            },
            onToolResult: ({ callId, result }) =>
              collector.cacheToolResult({
                callId,
                usages: result.usages ?? [],
                nodeResponse: result.nodeResponse
              })
          });
          const res = await toolRuntime.executeTool({ call, messages: [] });
          collector.emitEvent({
            type: 'tool_run_end',
            call,
            response: res.response,
            metadata: res.metadata,
            seconds: 0
          });
          return { ...res, parentToolDetail: nodeResponses[0] };
        }
      );

    mockRunText('assembled sensitive output', {
      workflowRuntimeSummary: {
        ...summarizeRuntimeNodeResponses(undefined, []),
        hasToolResultModerated: true
      }
    });
    mocks.checkToolResultModeration.mockResolvedValueOnce(MODERATION_BLOCKED_REPLACE_TEXT);
    const parentBlocked = await runThroughToolRuntime();
    expect(parentBlocked.response).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(parentBlocked.subAgentRef).toBeUndefined();
    expect(parentBlocked.formatModelResponse).toBeUndefined();
    expect(mocks.repo.insertRun).not.toHaveBeenCalled();

    // 3. Cross-layer: parent moderation passes -> single DB write with subAgentRef
    mockRunText('safe output');
    mocks.checkToolResultModeration.mockResolvedValueOnce('safe output');
    const parentPassed = await runThroughToolRuntime();
    expect(parentPassed.response).toBe('safe output');
    expect(parentPassed.subAgentRef).toMatchObject({ runSeq: 1, status: 'completed' });
    expect(mocks.repo.insertRun).toHaveBeenCalledTimes(1);

    // 4. Stopped sub-agent & plain workflow sub-tool: moderate full steps BEFORE insertRun; block/inconclusive/no-callback replaces toolRes
    mocks.repo.insertRun.mockClear();
    isStopping = true;
    const stopOrder: string[] = [];
    mocks.repo.insertRun.mockImplementationOnce(async () => {
      stopOrder.push('insertRun');
    });
    mocks.checkToolResultModeration.mockImplementationOnce(async ({ response }) => {
      stopOrder.push('moderate');
      expect(response).toBe('step1 thought\n\nstep1 text\n\npartial stopped text');
      return response ?? '';
    });
    mocks.runWorkflow.mockResolvedValueOnce(
      makeWorkflowResult([
        { reasoning: { content: 'step1 thought' }, text: { content: 'step1 text' } },
        { text: { content: 'partial stopped text' } }
      ])
    );
    const stoppedPassed = await runThroughToolRuntime();
    expect(stopOrder).toEqual(['moderate', 'insertRun']);
    expect(stoppedPassed.response).toBe(STOPPED_TOOL_RESPONSE_TEXT);
    expect(stoppedPassed.subAgentRef).toMatchObject({ runSeq: 1, status: 'stopped' });
    expect(stoppedPassed.parentToolDetail?.toolRes).toBe('partial stopped text');

    mocks.repo.insertRun.mockClear();
    mockRunText('stopped sensitive text');
    mocks.checkToolResultModeration.mockResolvedValueOnce(MODERATION_BLOCKED_REPLACE_TEXT);
    const stoppedBlocked = await runThroughToolRuntime();
    expect(stoppedBlocked.response).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(stoppedBlocked.subAgentRef).toBeUndefined();
    expect(stoppedBlocked.parentToolDetail?.toolRes).toBe(MODERATION_BLOCKED_REPLACE_TEXT);
    expect(mocks.repo.insertRun).not.toHaveBeenCalled();

    mockRunText('stopped inconclusive text');
    mocks.checkToolResultModeration.mockResolvedValueOnce('');
    const stoppedInconclusive = await runThroughToolRuntime();
    expect(stoppedInconclusive.response).toBe(STOPPED_TOOL_RESPONSE_TEXT);
    expect(stoppedInconclusive.subAgentRef).toBeUndefined();
    expect(stoppedInconclusive.parentToolDetail?.toolRes).toBe(STOPPED_TOOL_RESPONSE_TEXT);
    expect(mocks.repo.insertRun).not.toHaveBeenCalled();

    // Plain workflow sub-tool (no settleAfterModeration): early stop exit also sanitizes parentToolDetail.toolRes
    mocks.checkToolResultModeration.mockClear();
    mocks.authAppByTmbId.mockResolvedValueOnce({
      app: {
        _id: CHILD_APP_ID,
        name: 'Plain Workflow Tool',
        type: AppTypeEnum.workflow,
        teamId: TEAM_ID,
        tmbId: 'tmb_child'
      }
    });
    mockRunText('unmoderated workflow tool output');
    const stoppedPlainWorkflow = await runThroughToolRuntime();
    expect(mocks.checkToolResultModeration).not.toHaveBeenCalled();
    expect(stoppedPlainWorkflow.response).toBe(STOPPED_TOOL_RESPONSE_TEXT);
    expect(stoppedPlainWorkflow.parentToolDetail?.toolRes).toBe(STOPPED_TOOL_RESPONSE_TEXT);
  });

  it('writes zero DB docs while suspended on formInput/paymentPause, merges form resume, and restores runSeq > 1 histories', async () => {
    const forkResumeScope = (
      cp: ReturnType<typeof createWorkflowCheckpointContext>,
      interrupt: ReturnType<typeof makeInterrupt>
    ) =>
      createWorkflowCheckpointContext({
        checkpoint: { scopes: cp.snapshotScopes(), pendingInterrupts: [interrupt] },
        answeringInterrupt: interrupt
      }).forkScope('call_sub_1');

    // 1. formInput suspend -> resume merges pre/post steps into single doc
    const formInterrupt = makeInterrupt('userInput', 'int_form_1', 'form_node');
    const formCp = createWorkflowCheckpointContext();
    mocks.runWorkflow.mockResolvedValueOnce(
      makeWorkflowResult(
        [
          { text: { content: 'Step 1 done' } },
          {
            text: { content: 'Need approval' },
            tools: [
              makeTool('call_inner_wf', { functionName: 'approval_wf', toolName: 'Approval' })
            ]
          }
        ],
        { workflowSuspendResult: { scopes: {}, pendingInterrupts: [formInterrupt] } }
      )
    );
    const pausedForm = await dispatchSubAgentTool(
      createBaseProps({
        checkpointContext: formCp.forkScope('call_sub_1'),
        runtimeControl: { persistSubagent: true }
      })
    );
    expect(pausedForm.interactive).toEqual([formInterrupt]);
    expect(pausedForm.subAgentRef).toBeUndefined();
    expect(pausedForm.settleAfterModeration).toBeUndefined();

    mocks.runWorkflow.mockResolvedValueOnce(
      makeWorkflowResult([
        { toolResponses: [{ id: 'call_inner_wf', response: 'Approved: $50k' }], hideInUI: true },
        { text: { content: 'Final report with $50k budget' } }
      ])
    );
    const resumedForm = await dispatchSubAgentTool(
      createBaseProps({
        query: [{ text: { content: '{"budget":"50k"}' } }],
        checkpointContext: forkResumeScope(formCp, formInterrupt),
        runtimeControl: { persistSubagent: true }
      })
    );
    await resumedForm.settleAfterModeration?.(true);
    expect(resumedForm.response).toBe('Final report with $50k budget');
    expect(mocks.repo.insertRun).toHaveBeenCalledTimes(1);
    const savedSteps = mocks.repo.insertRun.mock.calls[0][0].run.steps;
    expect(savedSteps).toHaveLength(3);
    expect(savedSteps[1].tools?.[0].response).toBe('Approved: $50k');

    // 2. paymentPause on runSeq=3 (branched from run 1 after run 2 deleted) restores [run1] & persists parentRunSeq=1
    mocks.repo.insertRun.mockClear();
    mocks.runWorkflow.mockClear();
    const payInterrupt = makeInterrupt('paymentPause', 'int_pay_1', 'agent_node');
    mocks.repo.findRunsBySubSession.mockResolvedValue([
      makeRun(1),
      makeRun(2, { parentRunSeq: 1 })
    ]);
    mocks.chatItemListByDataIds.mockResolvedValue([{ dataId: 'round_1' }]);

    const payCp = createWorkflowCheckpointContext();
    mocks.runWorkflow.mockResolvedValueOnce(
      makeWorkflowResult([], {
        workflowSuspendResult: { scopes: {}, pendingInterrupts: [payInterrupt] }
      })
    );
    await dispatchSubAgentTool(
      createBaseProps({
        userChatInput: 'Follow-up Q3',
        resumeAgentId: SUB_SESSION_ID,
        checkpointContext: payCp.forkScope('call_sub_1'),
        runtimeControl: { persistSubagent: true }
      })
    );

    mockRunText('Resumed Q3 answer');
    const resumedPay = await dispatchSubAgentTool(
      createBaseProps({
        userChatInput: 'Follow-up Q3',
        query: [{ text: { content: 'continue' } }],
        checkpointContext: forkResumeScope(payCp, payInterrupt),
        runtimeControl: { persistSubagent: true }
      })
    );
    await resumedPay.settleAfterModeration?.(true);
    expect(mocks.runWorkflow.mock.calls[1][0].query).toEqual([
      { text: { content: 'Follow-up Q3' } }
    ]);
    expect(mocks.runWorkflow.mock.calls[1][0].histories).toEqual([
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'q1' } }] },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'a1' } }] }
    ]);
    expect(mocks.repo.insertRun.mock.calls[0][0].run).toMatchObject({
      subSessionId: SUB_SESSION_ID,
      runSeq: 3,
      parentRunSeq: 1,
      status: 'completed'
    });

    // Linear continuation omits parentRunSeq; failed run records status='failed'
    mocks.repo.insertRun.mockClear();
    mocks.repo.findRunsBySubSession.mockResolvedValueOnce([makeRun(1)]);
    mocks.chatItemListByDataIds.mockResolvedValueOnce([{ dataId: 'round_1' }]);
    mockRunText('Linear follow-up answer');
    const linearRes = await dispatchSubAgentTool(
      createBaseProps({ resumeAgentId: SUB_SESSION_ID, runtimeControl: { persistSubagent: true } })
    );
    await linearRes.settleAfterModeration?.(true);
    expect(mocks.repo.insertRun.mock.calls[0][0].run).toMatchObject({
      subSessionId: SUB_SESSION_ID,
      runSeq: 2,
      status: 'completed'
    });
    expect(mocks.repo.insertRun.mock.calls[0][0].run).not.toHaveProperty('parentRunSeq');

    mocks.repo.insertRun.mockClear();
    mockRunText('Partial before failure', {
      workflowRuntimeSummary: {
        ...summarizeRuntimeNodeResponses(undefined, []),
        errorCount: 1,
        errorText: 'Tool crashed'
      }
    });
    const failedRes = await dispatchSubAgentTool(
      createBaseProps({ runtimeControl: { persistSubagent: true } })
    );
    await failedRes.settleAfterModeration?.(true);
    expect(mocks.repo.insertRun.mock.calls[0][0].run).toMatchObject({
      runSeq: 1,
      status: 'failed'
    });
  });

  it('holds intra-request resumeAgentId occupation across child run AND parent moderation settlement, releasing on commit/discard', async () => {
    const sharedBudget = { remainingSteps: 100 };
    const resumeCall = () =>
      dispatchSubAgentTool(
        createBaseProps({
          resumeAgentId: SUB_SESSION_ID,
          customAppVariables: { code: '09' },
          runtimeControl: { persistSubagent: true, budget: sharedBudget }
        })
      );
    mocks.repo.findRunsBySubSession.mockResolvedValue([makeRun(1)]);
    mocks.chatItemListByDataIds.mockResolvedValue([{ dataId: 'round_1' }]);

    mockRunText('Call 1 done');
    // Call 1 returns from dispatchSubAgentTool, but parent moderation has NOT settled yet
    const call1Res = await resumeCall();
    // Sibling Call 2 arrives during parent moderation window -> blocked by active occupation without running child workflow
    const call2DuringModeration = await resumeCall();
    expect(call2DuringModeration.errorMessage).toContain('[Sub-agent busy]');
    expect(call2DuringModeration.nodeResponse?.toolInput).toEqual({
      userChatInput: 'Analyze Q4 revenue',
      resumeAgentId: SUB_SESSION_ID
    });
    expect(mocks.runWorkflow).toHaveBeenCalledTimes(1);

    await call1Res.settleAfterModeration?.(true);
    expect(call1Res.subAgentRef?.runSeq).toBe(2);

    // Cross-request unique conflict at terminal commit maps cleanly to [Sub-agent busy] and releases occupation
    mockRunText('race');
    mocks.repo.insertRun.mockRejectedValueOnce(new DbUniqueConflictError({ message: 'duplicate' }));
    const conflictRes = await resumeCall();
    expect((await conflictRes.settleAfterModeration?.(true))?.errorMessage).toContain(
      '[Sub-agent busy]'
    );

    // Discard path (settle(false) on moderation block/stop) also releases occupation cleanly
    mockRunText('blocked');
    const discardedRes = await resumeCall();
    await discardedRes.settleAfterModeration?.(false);
    mockRunText('after discard');
    const afterDiscard = await resumeCall();
    expect(afterDiscard.errorMessage).toBeUndefined();
    await afterDiscard.settleAfterModeration?.(false);
  });
});
