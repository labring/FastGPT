import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { NextApiRequest, NextApiResponse } from '@fastgpt/next/type';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo, resolveRepoInstance } from '@fastgpt/dal/db/container';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatCheckpointRepoToken } from '@fastgpt/dal/db/repos/chatCheckpoint/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { ChatItemResponseRepoToken } from '@fastgpt/dal/db/repos/chatItemResponse/repo';
import { ChatStepMemoRepoToken } from '@fastgpt/dal/db/repos/chatStepMemo/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { workflowAsyncMQService } from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import { FASTGPT_REDIS_PREFIX, getRedisRuntime } from '@fastgpt/dal/redis/runtime';
import {
  ChatGenerationLeaseCache,
  getChatGenerationLeaseKey
} from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import {
  WORKFLOW_RUN_RESULT_MAX_BYTES,
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput
} from '@fastgpt/dal/redis/workflow/runPayload';
import {
  markWorkflowRunNonReplayable,
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunStateStore
} from '@fastgpt/dal/redis/workflow/runState';
import { workflowStreamStore } from '@fastgpt/dal/redis/workflow/stream';
import { ChatErrEnum } from '@fastgpt/global/common/error/code/chat';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  chatSourceResponseOptions,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  SseResponseEventEnum,
  StreamResumeCompletedEvent,
  StreamResumeUnavailableEvent
} from '@fastgpt/global/core/workflow/runtime/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import {
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop
} from '@fastgpt/service/common/system/abort';
import * as chatAuthMod from '@fastgpt/service/core/chat/auth';
import * as generationEpochMod from '@fastgpt/service/core/chat/generationEpoch';
import * as generationLeaseMod from '@fastgpt/service/core/chat/generationLease';
import * as saveChatMod from '@fastgpt/service/core/chat/saveChat';
import {
  getChatGenerationLeaseState,
  renewChatGenerationLeaseByToken,
  tryStartChatGenerationLease
} from '@fastgpt/service/core/chat/generationLease';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { setAgentRuntimeStop, shouldWorkflowStop } from '@fastgpt/service/core/chat/stop';
import { createModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { executeSkillDebugRealtimeRun } from '@fastgpt/service/core/ai/skill/debugChat/worker';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';
import type { dispatchWorkFlow as DispatchWorkFlowFn } from '@fastgpt/service/core/workflow/dispatch';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { createWorkflowRuntimeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { resetWorkflowStreamMuxForTest } from '@fastgpt/service/core/workflow/stream/mux';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import { resolveZombieTimeoutRound } from '@fastgpt/service/core/workflow/transport/httpRunner';
import { scheduleWorkflowEpochRecovery } from '@fastgpt/service/core/workflow/transport/recovery';
import * as outLinkToolsMod from '@fastgpt/service/support/outLink/tools';
import * as openApiToolsMod from '@fastgpt/service/support/openapi/tools';
import { APP_COLLECTION_NAME, deleteAppDocs } from '@test/utils/appFixture';
import { apiI18n } from '@/service/middleware/i18n';
import resumeHandler from '@/pages/api/core/chat/resume';

const mocks = vi.hoisted(() => ({
  getAppVersionById: vi.fn(),
  getAppLatestVersion: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  syncGeneratedChatTitleFromUserContent: vi.fn(),
  recordUsage: vi.fn(),
  createChatUsageRecord: vi.fn()
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppVersionById: mocks.getAppVersionById,
  getAppLatestVersion: mocks.getAppLatestVersion
}));
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));
vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));
vi.mock('@fastgpt/service/core/chat/title', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/chat/title')>();
  return {
    ...actual,
    syncGeneratedChatTitleFromUserContent: mocks.syncGeneratedChatTitleFromUserContent
  };
});
vi.mock('@fastgpt/service/core/app/record/service', () => ({
  appRecordService: { recordUsage: mocks.recordUsage }
}));
vi.mock('@fastgpt/service/support/wallet/usage/controller', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/support/wallet/usage/controller')>()),
  createChatUsageRecord: mocks.createChatUsageRecord
}));

import { processWorkflowRealtimeJob } from '@/service/core/workflow/realtimeWorker';
import { processWorkflowAsyncJob } from '@/service/core/workflow/asyncWorker';
import { buildScheduledTriggerRunId, runScheduledTriggerApp } from '@/service/core/app/utils';

describe('Workflow BullMQ Phase 2 unified per-epoch recovery, 3-resume cap, and Option A V1/V2 visible-stream handling', () => {
  let teamId: string;
  let tmbId: string;
  let appId: string;
  let versionId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    resetWorkflowShutdownStop();
    teamId = createEntityId();
    tmbId = createEntityId();
    appId = createEntityId();
    versionId = createEntityId();

    await Promise.all([
      deleteAppDocs({}),
      connectionMongo.connection.collection('chats').deleteMany({}),
      connectionMongo.connection.collection('chatitems').deleteMany({}),
      connectionMongo.connection.collection('chatcheckpoints').deleteMany({})
    ]);

    await connectionMongo.connection.collection(APP_COLLECTION_NAME).insertOne({
      _id: new Types.ObjectId(appId),
      teamId: new Types.ObjectId(teamId),
      tmbId: new Types.ObjectId(tmbId),
      name: 'Phase2 App',
      type: AppTypeEnum.workflow,
      version: 'v2',
      publishedVersionId: new Types.ObjectId(versionId),
      scheduledTriggerConfig: {
        cronString: '0 * * * *',
        timezone: 'Asia/Shanghai',
        defaultPrompt: 'daily job'
      }
    });

    const versionPayload = {
      versionId,
      nodes: [],
      edges: [],
      chatConfig: {},
      resources: []
    };
    mocks.getAppVersionById.mockResolvedValue(versionPayload);
    mocks.getAppLatestVersion.mockResolvedValue(versionPayload);
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      tmbId,
      teamId,
      username: 'phase2',
      memberName: 'Phase2 User'
    });
    mocks.syncGeneratedChatTitleFromUserContent.mockResolvedValue('Title');
    mocks.recordUsage.mockResolvedValue(undefined);
    mocks.createChatUsageRecord.mockResolvedValue('usage-sched-1');
  });

  afterEach(() => {
    resetWorkflowShutdownStop();
    vi.restoreAllMocks();
  });

  const prepareRealtimeFixture = async (
    runId: string,
    options?: { stream?: boolean; supportsStreamReset?: boolean; apiVersion?: 'v1' | 'v2' }
  ) => {
    const chatId = `chat-${createEntityId()}`;
    const responseChatItemId = `resp-${createEntityId()}`;
    const userContent = {
      obj: ChatRoleEnum.Human as const,
      value: [{ text: { content: 'run phase2' } }]
    };

    const prepared = await preChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      teamId,
      tmbId,
      source: ChatSourceEnum.online,
      userContent,
      responseChatItemId,
      resolveInteractiveCheckpoint: false,
      runId
    });
    prepared.handoffGenerationLease?.();

    const input: WorkflowAppChatRunInput = {
      kind: 'appChat',
      runId,
      epoch: 1,
      teamId,
      tmbId,
      uid: tmbId,
      chatId,
      responseChatItemId,
      stream: options?.stream ?? true,
      supportsStreamReset: options?.supportsStreamReset ?? true,
      enqueuedAt: Date.now(),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      chatEpochArmed: prepared.chatEpochArmed ?? true,
      shouldGenerateTitle: false,
      requestContext: { lang: 'zh-CN' },
      lease: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        expectedValue: prepared.getGenerationLeaseValue!(),
        recovery: { responseChatItemId }
      },
      entryModerationChecked: { queryChecked: true, variablesChecked: true },
      authorizedFiles: [],
      maxFileAmount: 5,
      maxBytesPerFile: 1024 * 1024,
      userContent,
      query: userContent.value,
      historyLimit: 6,
      apiVersion: options?.apiVersion ?? 'v2',
      appId,
      appVersionId: versionId,
      detail: true,
      showCite: true,
      showRunningStatus: false,
      responseAllData: false,
      workflowRetainDatasetCite: false,
      jsonRetainDatasetCite: false,
      authType: AuthUserTypeEnum.token,
      source: ChatSourceEnum.online,
      sourceName: 'web',
      variables: {}
    };
    await workflowRunPayloadStore.setInput(input);
    return { input, chatId, responseChatItemId, prepared };
  };

  const hasStreamResetFrame = async (runId: string, epoch: number): Promise<boolean> => {
    const frames = await workflowStreamStore.rangeEntries({
      runId,
      epoch,
      start: '-',
      end: '+',
      count: 20
    });
    return frames
      .filter((f): f is Extract<(typeof frames)[number], { kind: 'sse' }> => f.kind === 'sse')
      .flatMap((f) => f.payload.items)
      .some((item) => item.event === SseResponseEventEnum.streamReset);
  };

  const appScope = (chatId: string) => ({
    sourceType: ChatSourceTypeEnum.app,
    sourceId: appId,
    chatId
  });
  const leaseKeyOf = (chatId: string) =>
    `${FASTGPT_REDIS_PREFIX}${getChatGenerationLeaseKey(appScope(chatId))}`;
  const leaseStatus = async (chatId: string) =>
    (await getChatGenerationLeaseState(appScope(chatId))).status;
  const runJob = (id: string, runId: string, epoch = 1, attemptsStarted?: number) =>
    processWorkflowRealtimeJob({
      id,
      ...(attemptsStarted ? { attemptsStarted } : {}),
      data: { runId, epoch, kind: 'appChat' }
    });
  const planToE2 = async (runId: string, trigger: 'shutdown' | 'stall' = 'stall') => {
    await workflowRunStateStore.initRun({ runId, epoch: 1 });
    await workflowRunStateStore.planRecovery({ runId, fromEpoch: 1, trigger });
  };
  const preRound = (chatId: string, responseChatItemId: string, content: string, runId?: string) =>
    preChatRound({
      ...appScope(chatId),
      teamId,
      tmbId,
      source: ChatSourceEnum.online,
      userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content } }] },
      responseChatItemId,
      resolveInteractiveCheckpoint: false,
      ...(runId ? { runId } : {})
    });
  const finalizeRound = (chatId: string, dataId: string, userText: string, aiText: string) =>
    saveChatMod.finalizeChatRound({
      ...appScope(chatId),
      teamId,
      tmbId,
      nodes: [],
      source: ChatSourceEnum.online,
      userContent: { obj: ChatRoleEnum.Human, dataId, value: [{ text: { content: userText } }] },
      aiContent: { obj: ChatRoleEnum.AI, dataId, value: [{ text: { content: aiText } }] },
      durationSeconds: 0.2
    });
  const nodeData = (
    id: string,
    moduleType: FlowNodeTypeEnum,
    extra: Record<string, unknown> = {}
  ) => ({ id, nodeId: id, moduleName: id, moduleType, ...extra });

  const readAiRound = async (chatId: string, dataId: string) => {
    const [ai, chat] = await Promise.all([
      connectionMongo.connection
        .collection('chatitems')
        .findOne({ chatId, dataId, obj: ChatRoleEnum.AI }),
      connectionMongo.connection.collection('chats').findOne({ chatId })
    ]);
    return { ai, chat };
  };

  const okWorkflowResult = (content: string) => ({
    assistantResponses: [{ text: { content } }],
    durationSeconds: 0.1,
    flowResponses: [],
    flowUsages: [],
    system_memories: undefined,
    customFeedbacks: [],
    workflowRuntimeSummary: createWorkflowRuntimeSummary(),
    stopped: false,
    stoppedByUser: false
  });

  const prepareScheduledRoundFixture = async ({
    slotTime,
    chatId = `sched-chat-${createEntityId()}`,
    responseChatItemId = `sched-resp-${createEntityId()}`,
    epoch = 1,
    usageId = `usage-sched-${createEntityId()}`,
    claimEpoch = false,
    sealTerminal = false,
    keepLease = false,
    prompt = 'daily job'
  }: {
    slotTime: number;
    chatId?: string;
    responseChatItemId?: string;
    epoch?: number;
    usageId?: string;
    claimEpoch?: boolean;
    sealTerminal?: boolean;
    keepLease?: boolean;
    prompt?: string;
  }) => {
    const runId = buildScheduledTriggerRunId({ appId, slotTime });
    const userContent: {
      obj: ChatRoleEnum.Human;
      value: Array<{ text: { content: string } }>;
      dataId?: string;
    } = {
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: prompt } }]
    };
    const prepared = await preChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      teamId,
      tmbId,
      source: ChatSourceEnum.cronJob,
      userContent,
      responseChatItemId,
      resolveInteractiveCheckpoint: false,
      runId
    });
    const leaseExpectedValue = keepLease ? prepared.getGenerationLeaseValue?.() : undefined;
    if (keepLease) {
      prepared.handoffGenerationLease?.();
    } else {
      await prepared.releaseGenerationLease?.();
    }
    if (claimEpoch) {
      await injectRepo(ChatRepoToken).claimGenerationEpoch?.({
        data: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId,
          genRunId: runId,
          genEpoch: epoch
        }
      });
    }
    await workflowRunStateStore.initRun({
      runId,
      epoch,
      usageId,
      chatId,
      responseChatItemId,
      ...(userContent.dataId ? { humanDataId: userContent.dataId } : {}),
      ...(leaseExpectedValue ? { leaseExpectedValue } : {})
    });
    if (sealTerminal) {
      await workflowRunStateStore.claimTerminalIfEpochMatches({ runId, expectedEpoch: epoch });
    }
    return { runId, chatId, responseChatItemId, userContent, prepared };
  };

  it('Scenario 5a: hands off cleanly on shutdown drain timeout, emits streamReset on epoch 2, and completes seamlessly reusing usageId', async () => {
    const runId = `run-handoff-${createEntityId()}`;
    const { chatId, responseChatItemId } = await prepareRealtimeFixture(runId, {
      supportsStreamReset: true
    });

    const enqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'job-e2' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);

    const observedUsageIds: Array<string | undefined> = [];
    const observedEpochs: number[] = [];
    const observedReplayFlags: boolean[] = [];

    // Epoch 1: 记录 usageId 后收到优雅停机信号 → 进入 scheduled(2) 并入队独立 job(runId, 2)
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedEpochs.push(params.stepMemoContext.epoch);
      observedUsageIds.push(params.usageId);
      observedReplayFlags.push(params.stepMemoContext.shouldReplayVisibleOutput);
      await params.onUsageIdCreated?.('usage-shared-1');
      triggerWorkflowShutdownStop();
      return {
        flowUsages: [],
        assistantResponses: [],
        newVariables: {},
        durationSeconds: 0.2,
        stopped: true,
        usageId: 'usage-shared-1'
      };
    });

    await runJob('job-e1', runId);

    expect(enqueueSpy).toHaveBeenCalledWith({ runId, epoch: 2, kind: 'appChat' });
    expect(await leaseStatus(chatId)).toBe(ChatGenerateStatusEnum.generating);
    const stateMid = await workflowRunStateStore.getState(runId);
    expect(stateMid).toMatchObject({
      phase: 'scheduled',
      epoch: 1,
      scheduledEpoch: 2,
      usageId: 'usage-shared-1',
      reason: 'shutdown'
    });
    expect(await workflowRunPayloadStore.getInput(runId)).toBeDefined();

    // 健康 Pod B 消费独立 job(runId, epoch=2)：先激活 scheduled(2)->running(2)，向新流推 streamReset，再执行并落盘
    resetWorkflowShutdownStop();
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedEpochs.push(params.stepMemoContext.epoch);
      observedUsageIds.push(params.usageId);
      observedReplayFlags.push(params.stepMemoContext.shouldReplayVisibleOutput);
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: 'epoch 2 seamless final answer' } }],
        newVariables: {},
        durationSeconds: 0.3,
        stopped: false,
        usageId: params.usageId
      };
    });

    await processWorkflowRealtimeJob({
      id: 'job-e2',
      data: { runId, epoch: 2, kind: 'appChat' }
    });

    expect(observedEpochs).toEqual([1, 2]);
    expect(observedUsageIds).toEqual([undefined, 'usage-shared-1']);
    expect(observedReplayFlags).toEqual([false, true]);

    // 校验 epoch 2 流首帧为 started 后紧跟 streamReset({ epoch: 2, reason: 'shutdown' })
    const epoch2Frames = await workflowStreamStore.rangeEntries({
      runId,
      epoch: 2,
      start: '-',
      end: '+',
      count: 20
    });
    expect(epoch2Frames[0]?.kind).toBe('started');
    const resetItem = epoch2Frames
      .filter((f): f is Extract<(typeof epoch2Frames)[number], { kind: 'sse' }> => f.kind === 'sse')
      .flatMap((f) => f.payload.items)
      .find((item) => item.event === SseResponseEventEnum.streamReset);
    expect(resetItem).toBeDefined();
    expect(JSON.parse(resetItem!.data)).toEqual({ epoch: 2, reason: 'shutdown' });

    const aiItem = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['value', 'errorMsg']
    });
    expect(aiItem?.value).toEqual([{ text: { content: 'epoch 2 seamless final answer' } }]);
    expect(aiItem?.errorMsg ?? '').toBe('');

    expect(await leaseStatus(chatId)).toBe(ChatGenerateStatusEnum.done);
    expect(await workflowRunStateStore.getState(runId)).toBeUndefined();
    expect(await workflowRunPayloadStore.getInput(runId)).toBeUndefined();
  });

  it('Scenario 5b: auto-resumes up to 3 times across hard-crash stalls (epochs 1->2->3->4) for streamReset-capable Web clients even after lease expiry & visible output, then caps on 4th stall', async () => {
    const runId = `run-stall-3resumes-${createEntityId()}`;
    const { input, chatId, responseChatItemId, prepared } = await prepareRealtimeFixture(runId, {
      supportsStreamReset: true
    });

    const enqueuedEpochs: number[] = [];
    const enqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockImplementation(async (params) => {
        enqueuedEpochs.push(params.epoch);
        return { id: `job-e${params.epoch}` } as Awaited<
          ReturnType<typeof workflowRealtimeMQService.enqueueRun>
        >;
      });

    // 模拟 Pod A 在 epoch=1 流式节点中途硬崩（inFlightVisibleStream=true）且租约过期
    await workflowRunStateStore.initRun({
      runId,
      epoch: 1,
      leaseExpectedValue: input.lease!.expectedValue,
      usageId: 'usage-3resumes'
    });
    await workflowRunStateStore.setInFlightVisibleStream({ runId, epoch: 1, inFlight: true });
    await injectRepo(ChatRepoToken).claimGenerationEpoch?.({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 1
      }
    });
    await prepared.releaseGenerationLease?.();

    // 第 1 次 stall（epoch=1）→ 投递独立 job(epoch=2)；不直接在 stall handler 内执行工作流
    await processWorkflowRealtimeJob({
      id: 'job-e1',
      attemptsStarted: 2,
      data: { runId, epoch: 1, kind: 'appChat' }
    });
    expect(enqueuedEpochs).toEqual([2]);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 模拟 epoch 2、epoch 3 分别激活运行后再硬崩，再触发第 2 次、第 3 次自动续跑直至 epoch=4
    for (const targetEpoch of [2, 3]) {
      const act = await workflowRunStateStore.activateScheduledEpoch({
        runId,
        targetEpoch
      });
      expect(act.decision).toBe('activated');
      await injectRepo(ChatRepoToken).claimGenerationEpoch?.({
        data: {
          sourceType: ChatSourceTypeEnum.app,
          sourceId: appId,
          chatId,
          genRunId: runId,
          genEpoch: targetEpoch
        }
      });
      // 第 targetEpoch 次硬崩 stall → 投递 targetEpoch + 1
      await processWorkflowRealtimeJob({
        id: `job-e${targetEpoch}`,
        attemptsStarted: 2,
        data: { runId, epoch: targetEpoch, kind: 'appChat' }
      });
    }
    expect(enqueuedEpochs).toEqual([2, 3, 4]);
    expect(MAX_WORKFLOW_RECOVERY_EPOCHS).toBe(4);

    // 激活 epoch=4（第 3 次自动续跑）并写出已过审半截文本后再次硬崩
    const act4 = await workflowRunStateStore.activateScheduledEpoch({
      runId,
      targetEpoch: 4
    });
    expect(act4.decision).toBe('activated');
    await injectRepo(ChatRepoToken).claimGenerationEpoch?.({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 4
      }
    });
    const pod4Writer = new WorkflowStreamWriter({ runId, epoch: 4, batchIntervalMs: 0 });
    await pod4Writer.emitStarted();
    pod4Writer.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({
        choices: [{ delta: { content: '第4代已过审半截输出' }, finish_reason: null }]
      })
    });
    await pod4Writer.fence();
    pod4Writer.dispose();

    // 第 4 次硬崩（epoch=4 stall）：超过默认 3 次续跑上限，不再入队 epoch=5，保留半截输出并落盘 interrupted
    await processWorkflowRealtimeJob({
      id: 'job-e4',
      attemptsStarted: 2,
      data: { runId, epoch: 4, kind: 'appChat' }
    });

    expect(enqueuedEpochs).toEqual([2, 3, 4]);
    expect(enqueueSpy).toHaveBeenCalledTimes(3);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    const chatDoc = await connectionMongo.connection.collection('chats').findOne({ chatId });
    expect(chatDoc?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });
    expect(chatDoc?.genEpoch).toBe(5);
    expect(chatDoc?.genFinalized).toBe(true);

    const aiItem = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['value', 'errorMsg']
    });
    expect(aiItem?.value).toEqual([{ text: { content: '第4代已过审半截输出' } }]);
    expect(aiItem?.errorMsg).toBeTruthy();

    const epoch5Frames = await workflowStreamStore.rangeEntries({
      runId,
      epoch: 5,
      start: '-',
      end: '+',
      count: 20
    });
    expect(epoch5Frames.some((f) => f.kind === 'terminal' && f.payload.status === 'error')).toBe(
      true
    );
  });

  it('Scenario 6a: Option A unified V1/V2 recovery distinguishes Scenario 1 (mid-stream dirty crash -> emits streamReset + persists clean DB answer) vs Scenario 2 (post-memo clean crash -> zero streamReset seamless downstream stream)', async () => {
    // ---- 场景 1：非 streamReset（/v1 API）客户端流式节点中途崩溃（inFlightVisibleStream=1）----
    // 同时覆盖：25ms 缓冲尾帧刷盘顺序、流写失败保留脏位，以及连续两次崩溃（e1 脏 -> e2 未发 reset 前崩 -> e3 仍发 streamReset）
    const dirtyRunId = `run-v1-scenario1-dirty-${createEntityId()}`;
    const {
      input: dirtyInput,
      chatId: dirtyChatId,
      responseChatItemId: dirtyRespId
    } = await prepareRealtimeFixture(dirtyRunId, {
      apiVersion: 'v1',
      supportsStreamReset: false,
      stream: true
    });

    await workflowRunStateStore.initRun({
      runId: dirtyRunId,
      epoch: 1,
      leaseExpectedValue: dirtyInput.lease!.expectedValue
    });
    await injectRepo(ChatRepoToken).claimGenerationEpoch?.({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: dirtyChatId,
        genRunId: dirtyRunId,
        genEpoch: 1
      }
    });
    // 1a. 验证 25ms 微批尾帧窗口与写入失败保护：
    //     送出 'Hello ' 后再缓冲 'WORLD'（不手动 fence），模拟底层写失败 -> flushVisibleFrames 返回 false，
    //     endInFlightVisibleStream 绝不清回 Redis inFlightVisibleStream，确保后续代次必须下发 streamReset。
    const failOnSecondAppend = vi
      .spyOn(workflowStreamStore, 'appendFrameAndNotify')
      .mockImplementationOnce(async () => '1-0')
      .mockImplementationOnce(async () => '2-0')
      .mockRejectedValueOnce(new Error('stream redis write failed'));
    const podAWriter = new WorkflowStreamWriter({
      runId: dirtyRunId,
      epoch: 1,
      batchIntervalMs: 25
    });
    const dirtyMemoCtx = new WorkflowStepMemoContext({
      runId: dirtyRunId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: dirtyChatId,
      onVisibleStreamStateChange: async (inFlight) => {
        await workflowRunStateStore.setInFlightVisibleStream({
          runId: dirtyRunId,
          epoch: 1,
          inFlight
        });
      },
      flushVisibleStream: () => podAWriter.flushVisibleFrames()
    });
    podAWriter.setBeforeVisibleStreamWriteHook(() =>
      dirtyMemoCtx.ensureInFlightVisibleStreamPersisted()
    );
    await podAWriter.emitStarted();
    await dirtyMemoCtx.beginInFlightVisibleStream();
    podAWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'Hello ' }, finish_reason: null }] }),
      immediate: true
    });
    podAWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'WORLD' }, finish_reason: null }] })
    });
    // 此时 'WORLD' 位于 25ms 缓冲中且写入将失败 -> endInFlightVisibleStream 必须保留脏位不清除
    await dirtyMemoCtx.endInFlightVisibleStream();
    expect((await workflowRunStateStore.getState(dirtyRunId))?.inFlightVisibleStream).toBe(true);
    failOnSecondAppend.mockRestore();
    podAWriter.dispose();

    const dirtyEnqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'job-dirty-next' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);

    // 1b. epoch=1 stall -> 调度 epoch=2；随后模拟 epoch=2 激活后在发出 streamReset 前再次硬崩 -> stall 调度 epoch=3
    await processWorkflowRealtimeJob({
      id: 'job-v1-dirty-e1',
      attemptsStarted: 2,
      data: { runId: dirtyRunId, epoch: 1, kind: 'appChat' }
    });
    expect(dirtyEnqueueSpy).toHaveBeenCalledWith({
      runId: dirtyRunId,
      epoch: 2,
      kind: 'appChat'
    });
    const actE2 = await workflowRunStateStore.activateScheduledEpoch({
      runId: dirtyRunId,
      targetEpoch: 2
    });
    expect(actE2.decision).toBe('activated');
    expect(actE2.state?.recoveredWithDirtyVisibleStream).toBe(true);
    // epoch=2 尚未写出任何流帧即崩溃 -> stall 调度 epoch=3
    await processWorkflowRealtimeJob({
      id: 'job-v1-dirty-e2-crashed',
      attemptsStarted: 2,
      data: { runId: dirtyRunId, epoch: 2, kind: 'appChat' }
    });
    expect(dirtyEnqueueSpy).toHaveBeenCalledWith({
      runId: dirtyRunId,
      epoch: 3,
      kind: 'appChat'
    });
    dirtyEnqueueSpy.mockRestore();

    // 1c. epoch=3 激活运行：粘性继承 recoveredWithDirtyVisibleStream=true，仍必须向流首发出 streamReset
    let observedDirtyReplayFlag: boolean | undefined;
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedDirtyReplayFlag = params.stepMemoContext?.shouldReplayVisibleOutput;
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: '场景1连续崩后epoch3完整干净答复' } }],
        newVariables: {},
        durationSeconds: 0.2,
        stopped: false
      };
    });
    await processWorkflowRealtimeJob({
      id: 'job-v1-dirty-e3',
      data: { runId: dirtyRunId, epoch: 3, kind: 'appChat' }
    });

    expect(observedDirtyReplayFlag).toBe(false);
    expect(await hasStreamResetFrame(dirtyRunId, 3)).toBe(true);

    const { ai: dirtyAiItem } = await readAiRound(dirtyChatId, dirtyRespId);
    expect(dirtyAiItem?.value).toEqual([{ text: { content: '场景1连续崩后epoch3完整干净答复' } }]);
    expect(dirtyAiItem?.errorMsg ?? '').toBe('');
    expect(await leaseStatus(dirtyChatId)).toBe(ChatGenerateStatusEnum.done);

    // ---- 场景 2：非 streamReset（/v1 API）25ms 缓冲尾帧经 endInFlightVisibleStream 确认落盘后再清位，下游崩溃无重置无缝续流 ----
    const cleanRunId = `run-v1-scenario2-clean-${createEntityId()}`;
    const {
      input: cleanInput,
      chatId: cleanChatId,
      responseChatItemId: cleanRespId
    } = await prepareRealtimeFixture(cleanRunId, {
      apiVersion: 'v1',
      supportsStreamReset: false,
      stream: true
    });
    await workflowRunStateStore.initRun({
      runId: cleanRunId,
      epoch: 1,
      leaseExpectedValue: cleanInput.lease!.expectedValue
    });
    // 走真实 25ms Writer + WorkflowStepMemoContext：先缓冲 'WORLD'，endInFlightVisibleStream 必须先刷出 'WORLD' 到 Stream 再清位
    const cleanEvents: string[] = [];
    const cleanWriter = new WorkflowStreamWriter({
      runId: cleanRunId,
      epoch: 1,
      batchIntervalMs: 25
    });
    const cleanMemoCtx = new WorkflowStepMemoContext({
      runId: cleanRunId,
      epoch: 1,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: cleanChatId,
      onVisibleStreamStateChange: async (inFlight) => {
        cleanEvents.push(inFlight ? 'mark_true' : 'mark_false');
        await workflowRunStateStore.setInFlightVisibleStream({
          runId: cleanRunId,
          epoch: 1,
          inFlight
        });
      },
      flushVisibleStream: async () => {
        const ok = await cleanWriter.flushVisibleFrames();
        cleanEvents.push(`flush:${ok}`);
        return ok;
      }
    });
    cleanWriter.setBeforeVisibleStreamWriteHook(() =>
      cleanMemoCtx.ensureInFlightVisibleStreamPersisted()
    );
    await cleanWriter.emitStarted();
    await cleanMemoCtx.beginInFlightVisibleStream();
    cleanWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'Hello ' }, finish_reason: null }] }),
      immediate: true
    });
    cleanWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({ choices: [{ delta: { content: 'WORLD' }, finish_reason: null }] })
    });
    await cleanMemoCtx.endInFlightVisibleStream();
    expect(cleanEvents).toEqual(['mark_true', 'flush:true', 'mark_false']);
    const cleanE1Frames = await workflowStreamStore.rangeEntries({
      runId: cleanRunId,
      epoch: 1,
      start: '-',
      end: '+',
      count: 20
    });
    const cleanE1Text = cleanE1Frames
      .filter(
        (f): f is Extract<(typeof cleanE1Frames)[number], { kind: 'sse' }> => f.kind === 'sse'
      )
      .flatMap((f) => f.payload.items)
      .map((item) => JSON.parse(item.data).choices?.[0]?.delta?.content ?? '')
      .join('');
    expect(cleanE1Text).toBe('Hello WORLD');
    cleanWriter.dispose();
    const cleanEnqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'job-clean-e2' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);
    await processWorkflowRealtimeJob({
      id: 'job-v1-clean-e1',
      attemptsStarted: 2,
      data: { runId: cleanRunId, epoch: 1, kind: 'appChat' }
    });
    expect(cleanEnqueueSpy).toHaveBeenCalledWith({
      runId: cleanRunId,
      epoch: 2,
      kind: 'appChat'
    });
    cleanEnqueueSpy.mockRestore();

    let observedCleanReplayFlag: boolean | undefined;
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedCleanReplayFlag = params.stepMemoContext?.shouldReplayVisibleOutput;
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: '场景2无缝续流下游答复' } }],
        newVariables: {},
        durationSeconds: 0.2,
        stopped: false
      };
    });
    await processWorkflowRealtimeJob({
      id: 'job-v1-clean-e2',
      data: { runId: cleanRunId, epoch: 2, kind: 'appChat' }
    });

    expect(observedCleanReplayFlag).toBe(false);
    expect(await hasStreamResetFrame(cleanRunId, 2)).toBe(false);
    const { ai: cleanAiItem } = await readAiRound(cleanChatId, cleanRespId);
    expect(cleanAiItem?.value).toEqual([{ text: { content: '场景2无缝续流下游答复' } }]);
    expect(cleanAiItem?.errorMsg ?? '').toBe('');

    // ---- 场景 3：V1 带 streamReset 与 V2 不带 streamReset 均按协议头严格分流，且排队期间主动停止时绝不下发 streamReset ----
    const v1ResetRunId = `run-v1-with-reset-${createEntityId()}`;
    const { input: v1ResetInput, chatId: v1ResetChatId } = await prepareRealtimeFixture(
      v1ResetRunId,
      {
        apiVersion: 'v1',
        supportsStreamReset: true,
        stream: true
      }
    );
    await workflowRunStateStore.initRun({
      runId: v1ResetRunId,
      epoch: 1,
      leaseExpectedValue: v1ResetInput.lease!.expectedValue
    });
    await workflowRunStateStore.planRecovery({
      runId: v1ResetRunId,
      fromEpoch: 1,
      trigger: 'shutdown'
    });
    await setAgentRuntimeStop({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: v1ResetChatId,
      runId: v1ResetRunId
    });
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => ({
      flowUsages: [],
      assistantResponses: [],
      newVariables: {},
      durationSeconds: 0.1,
      stopped: true
    }));
    await processWorkflowRealtimeJob({
      id: 'job-v1-stopped-e2',
      data: { runId: v1ResetRunId, epoch: 2, kind: 'appChat' }
    });
    expect(await hasStreamResetFrame(v1ResetRunId, 2)).toBe(false);

    // 补齐 V2 不带 streamReset 协商头的对照：干净接管时同样不发 streamReset、不开启回放
    const v2NoResetRunId = `run-v2-no-reset-${createEntityId()}`;
    const { input: v2NoResetInput } = await prepareRealtimeFixture(v2NoResetRunId, {
      apiVersion: 'v2',
      supportsStreamReset: false,
      stream: true
    });
    await workflowRunStateStore.initRun({
      runId: v2NoResetRunId,
      epoch: 1,
      leaseExpectedValue: v2NoResetInput.lease!.expectedValue
    });
    await workflowRunStateStore.planRecovery({
      runId: v2NoResetRunId,
      fromEpoch: 1,
      trigger: 'stall'
    });
    let v2NoResetReplayFlag: boolean | undefined;
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      v2NoResetReplayFlag = params.stepMemoContext?.shouldReplayVisibleOutput;
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: 'v2-no-reset-clean' } }],
        newVariables: {},
        durationSeconds: 0.1,
        stopped: false
      };
    });
    await processWorkflowRealtimeJob({
      id: 'job-v2-no-reset-e2',
      data: { runId: v2NoResetRunId, epoch: 2, kind: 'appChat' }
    });
    expect(v2NoResetReplayFlag).toBe(false);
    expect(await hasStreamResetFrame(v2NoResetRunId, 2)).toBe(false);
  });

  it('Scenario 6b: refuses to hijack another run lease when max-epoch terminal takeover arrives after user started a brand new turn', async () => {
    const runId = `run-hijack-guard-${createEntityId()}`;
    const { chatId, prepared } = await prepareRealtimeFixture(runId, {
      supportsStreamReset: false
    });
    await workflowRunStateStore.initRun({
      runId,
      epoch: MAX_WORKFLOW_RECOVERY_EPOCHS,
      leaseExpectedValue: prepared.getGenerationLeaseValue!()
    });

    // 原租约过期，用户已启动全新的 runId='run-new-turn'
    await prepared.releaseGenerationLease?.();
    const newTurnLease = await tryStartChatGenerationLease({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      responseChatItemId: 'resp-new',
      runId: 'run-new-turn',
      epoch: 1
    });

    try {
      await processWorkflowRealtimeJob({
        id: 'job-stale-redline',
        attemptsStarted: 2,
        data: { runId, epoch: MAX_WORKFLOW_RECOVERY_EPOCHS, kind: 'appChat' }
      });

      const currentLease = await getChatGenerationLeaseState({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId
      });
      expect(currentLease.status).toBe(ChatGenerateStatusEnum.generating);
      expect(currentLease.runId).toBe('run-new-turn');
    } finally {
      await newTurnLease?.release();
    }
  });

  it('Scenario 7: recovers workflowAsync scheduleTrigger via per-epoch job reusing (chatId, responseChatItemId, usageId) and caps on 4th stall', async () => {
    const slotTime = Date.now();
    const { chatId } = await prepareScheduledRoundFixture({
      slotTime,
      epoch: 1,
      usageId: 'usage-sched-reused',
      claimEpoch: true,
      keepLease: true
    });
    expect(await leaseStatus(chatId)).toBe(ChatGenerateStatusEnum.generating);

    const schedEnqueueSpy = vi
      .spyOn(workflowAsyncMQService, 'enqueueScheduleTrigger')
      .mockResolvedValue({ id: 'sched-e2' } as Awaited<
        ReturnType<typeof workflowAsyncMQService.enqueueScheduleTrigger>
      >);

    // 1. epoch=1 stall → 投递独立 epoch=2 定时任务 Job
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTime}`,
      attemptsStarted: 2,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime,
        publishedVersionId: versionId
      }
    });
    expect(schedEnqueueSpy).toHaveBeenCalledWith({
      appId,
      slotTime,
      publishedVersionId: versionId,
      epoch: 2
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 2. 消费独立 job(epoch=2)：复用 (chatId, responseChatItemId, usageId) 零重复建账单，接管并最终释放生成租约
    const observed: { usageId?: string; chatId?: string; epoch?: number; leaseEpoch?: number } = {};
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      const liveLease = await getChatGenerationLeaseState(appScope(params.chatId));
      observed.usageId = params.usageId;
      observed.chatId = params.chatId;
      observed.epoch = params.stepMemoContext?.epoch;
      observed.leaseEpoch = liveLease.epoch;
      return {
        assistantResponses: [{ text: { content: 'sched recovered' } }],
        durationSeconds: 0.5,
        stopped: false
      };
    });

    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTime}-e2`,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime,
        publishedVersionId: versionId,
        epoch: 2
      }
    });

    expect(observed).toEqual({
      usageId: 'usage-sched-reused',
      chatId,
      epoch: 2,
      leaseEpoch: 2
    });
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
    expect(await leaseStatus(chatId)).toBe(ChatGenerateStatusEnum.done);

    // 3. 第 4 代（epoch=4）再次硬崩：命中 3 次自动续跑上限，CAS 落盘 interrupted、释放生成租约且不重跑
    const slotTimeCap = slotTime + 60_000;
    const { chatId: capChatId, responseChatItemId: capRespId } = await prepareScheduledRoundFixture(
      {
        slotTime: slotTimeCap,
        epoch: 4,
        usageId: 'usage-sched-cap',
        claimEpoch: true,
        keepLease: true
      }
    );
    expect(await leaseStatus(capChatId)).toBe(ChatGenerateStatusEnum.generating);

    mocks.dispatchWorkFlow.mockClear();
    schedEnqueueSpy.mockClear();
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTimeCap}-e4`,
      attemptsStarted: 2,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: slotTimeCap,
        publishedVersionId: versionId,
        epoch: 4
      }
    });

    expect(schedEnqueueSpy).not.toHaveBeenCalled();
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect(await leaseStatus(capChatId)).toBe(ChatGenerateStatusEnum.done);
    const { chat: capChat } = await readAiRound(capChatId, capRespId);
    expect(capChat?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });

    // 4. 真实 epoch=1 停机交接：将 leaseExpectedValue 写入 wf:run 并在交接后保留租约，epoch=2 接管完成立即释放
    const slotTimeHandoff = slotTime + 120_000;
    const handoffRunId = buildScheduledTriggerRunId({ appId, slotTime: slotTimeHandoff });
    let handoffChatId = '';
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      handoffChatId = params.chatId;
      triggerWorkflowShutdownStop();
      return { assistantResponses: [], durationSeconds: 0.1, stopped: true, stoppedByUser: false };
    });
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTimeHandoff}`,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: slotTimeHandoff,
        publishedVersionId: versionId
      }
    });
    resetWorkflowShutdownStop();
    const handoffState = await workflowRunStateStore.getState(handoffRunId);
    expect(handoffState?.leaseExpectedValue).toBeTruthy();
    expect(await leaseStatus(handoffChatId)).toBe(ChatGenerateStatusEnum.generating);
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('sched handoff ok'));
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTimeHandoff}-e2`,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: slotTimeHandoff,
        publishedVersionId: versionId,
        epoch: 2
      }
    });
    expect(await leaseStatus(handoffChatId)).toBe(ChatGenerateStatusEnum.done);

    // 5. 若聊天租约已被其他 runId 占用，epoch=2 续跑（含接租抛错场景）均拒绝劫持、释放他轮租约或改写库记录
    const slotTimeForeign = slotTime + 180_000;
    const { chatId: foreignChatId, responseChatItemId: foreignRespId } =
      await prepareScheduledRoundFixture({
        slotTime: slotTimeForeign,
        epoch: 1,
        usageId: 'usage-sched-foreign',
        claimEpoch: true
      });
    const foreignLease = await tryStartChatGenerationLease({
      ...appScope(foreignChatId),
      runId: 'other-run-active',
      epoch: 1
    });
    expect(foreignLease).toBeDefined();
    try {
      await workflowRunStateStore.planRecovery({
        runId: buildScheduledTriggerRunId({ appId, slotTime: slotTimeForeign }),
        fromEpoch: 1,
        trigger: 'stall'
      });
      mocks.dispatchWorkFlow.mockClear();
      await processWorkflowAsyncJob({
        id: `workflow-schedule-${appId}-${slotTimeForeign}-e2`,
        data: {
          kind: 'scheduleTrigger',
          appId,
          slotTime: slotTimeForeign,
          publishedVersionId: versionId,
          epoch: 2
        }
      });
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect((await getChatGenerationLeaseState(appScope(foreignChatId))).runId).toBe(
        'other-run-active'
      );
      const { chat: foreignChat } = await readAiRound(foreignChatId, foreignRespId);
      expect(foreignChat?.genFinalized).toBe(false);

      // 他轮占租期间即使接租抛 ETIMEDOUT，也须通过归属回查静默让位，不改库、不删 wf:run、不释他轮租约
      const foreignRunId = buildScheduledTriggerRunId({ appId, slotTime: slotTimeForeign });
      const foreignTimeoutSpy = vi
        .spyOn(ChatGenerationLeaseCache.prototype, 'getTokens')
        .mockRejectedValueOnce(new Error('ETIMEDOUT'));
      await workflowRunStateStore.planRecovery({
        runId: foreignRunId,
        fromEpoch: 2,
        trigger: 'stall'
      });
      try {
        await processWorkflowAsyncJob({
          id: `workflow-schedule-${appId}-${slotTimeForeign}-e3`,
          data: {
            kind: 'scheduleTrigger',
            appId,
            slotTime: slotTimeForeign,
            publishedVersionId: versionId,
            epoch: 3
          }
        });
        expect(foreignTimeoutSpy).toHaveBeenCalledTimes(2);
      } finally {
        foreignTimeoutSpy.mockRestore();
      }
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect((await getChatGenerationLeaseState(appScope(foreignChatId))).runId).toBe(
        'other-run-active'
      );
      expect(await workflowRunStateStore.getState(foreignRunId)).toMatchObject({
        phase: 'running',
        epoch: 3
      });
      expect((await readAiRound(foreignChatId, foreignRespId)).chat?.genFinalized).toBe(false);
    } finally {
      await foreignLease?.release();
    }

    // 6. 接租单次 ETIMEDOUT（发送前超时 / CAS 成功后丢回执）：核实同轮归属后按 run/epoch 落失败终态、释租并清理 wf:run；
    //    若 Redis 持续不可达（归属未知）则保留 running(2) 恢复状态与租约供后续接管。
    const origUpdateToken = ChatGenerationLeaseCache.prototype.updateToken;
    for (const [idx, mode] of (['pre_send', 'post_cas_ack_lost'] as const).entries()) {
      const slotTimeTimeout = slotTime + 240_000 + idx * 60_000;
      const timeoutRunId = buildScheduledTriggerRunId({ appId, slotTime: slotTimeTimeout });
      const { chatId: tChatId, responseChatItemId: tRespId } = await prepareScheduledRoundFixture({
        slotTime: slotTimeTimeout,
        epoch: 1,
        usageId: `usage-sched-timeout-${mode}`,
        claimEpoch: true,
        keepLease: true
      });
      await workflowRunStateStore.planRecovery({
        runId: timeoutRunId,
        fromEpoch: 1,
        trigger: 'stall'
      });
      const updateSpy = vi
        .spyOn(ChatGenerationLeaseCache.prototype, 'updateToken')
        .mockImplementationOnce(async function (this: ChatGenerationLeaseCache, args) {
          if (mode === 'post_cas_ack_lost') {
            const ok = await origUpdateToken.call(this, args);
            expect(ok).toBe(true);
          }
          throw new Error('ETIMEDOUT');
        });
      mocks.dispatchWorkFlow.mockClear();
      try {
        await expect(
          processWorkflowAsyncJob({
            id: `workflow-schedule-${appId}-${slotTimeTimeout}-e2`,
            data: {
              kind: 'scheduleTrigger',
              appId,
              slotTime: slotTimeTimeout,
              publishedVersionId: versionId,
              epoch: 2
            }
          })
        ).rejects.toThrow('ETIMEDOUT');
      } finally {
        updateSpy.mockRestore();
      }
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      const { ai: tAi, chat: tChat } = await readAiRound(tChatId, tRespId);
      expect(tChat?.genEpoch).toBe(2);
      expect(tChat?.genFinalized).toBe(true);
      expect(tChat?.metadata).toMatchObject({
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      });
      expect(tAi?.errorMsg).toBe('ETIMEDOUT');
      expect(await leaseStatus(tChatId)).toBe(ChatGenerateStatusEnum.done);
      expect(await workflowRunStateStore.getState(timeoutRunId)).toBeUndefined();
    }

    const slotTimeUnknown = slotTime + 360_000;
    const unknownRunId = buildScheduledTriggerRunId({ appId, slotTime: slotTimeUnknown });
    const { chatId: uChatId, responseChatItemId: uRespId } = await prepareScheduledRoundFixture({
      slotTime: slotTimeUnknown,
      epoch: 1,
      usageId: 'usage-sched-timeout-unknown',
      claimEpoch: true,
      keepLease: true
    });
    await workflowRunStateStore.planRecovery({
      runId: unknownRunId,
      fromEpoch: 1,
      trigger: 'stall'
    });
    const uUpdateSpy = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'updateToken')
      .mockRejectedValueOnce(new Error('ETIMEDOUT'));
    const uGetSpy = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'getTokens')
      .mockRejectedValueOnce(new Error('ETIMEDOUT'));
    mocks.dispatchWorkFlow.mockClear();
    try {
      await expect(
        processWorkflowAsyncJob({
          id: `workflow-schedule-${appId}-${slotTimeUnknown}-e2`,
          data: {
            kind: 'scheduleTrigger',
            appId,
            slotTime: slotTimeUnknown,
            publishedVersionId: versionId,
            epoch: 2
          }
        })
      ).rejects.toThrow('ETIMEDOUT');
    } finally {
      uUpdateSpy.mockRestore();
      uGetSpy.mockRestore();
    }
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    const { chat: uChat } = await readAiRound(uChatId, uRespId);
    expect(uChat?.genEpoch).toBe(1);
    expect(uChat?.genFinalized).toBe(false);
    expect(await leaseStatus(uChatId)).toBe(ChatGenerateStatusEnum.generating);
    expect(await workflowRunStateStore.getState(unknownRunId)).toMatchObject({
      phase: 'running',
      epoch: 2,
      chatId: uChatId
    });
    expect(
      await workflowRunStateStore.planRecovery({
        runId: unknownRunId,
        fromEpoch: 2,
        trigger: 'stall'
      })
    ).toMatchObject({ decision: 'schedule', epoch: 3 });

    // 7. 实时队列接租 post_cas_ack_lost ETIMEDOUT 同样校验归属并精确 CAS 释放 E2 租约，避免 60s 租约泄漏
    const rtTimeoutRunId = `run-rt-lease-timeout-${createEntityId()}`;
    const { chatId: rtTChatId, responseChatItemId: rtTRespId } =
      await prepareRealtimeFixture(rtTimeoutRunId);
    await planToE2(rtTimeoutRunId, 'stall');
    const rtUpdateSpy = vi
      .spyOn(ChatGenerationLeaseCache.prototype, 'updateToken')
      .mockImplementationOnce(async function (this: ChatGenerationLeaseCache, args) {
        expect(await origUpdateToken.call(this, args)).toBe(true);
        throw new Error('ETIMEDOUT');
      });
    try {
      await runJob(`job-${rtTimeoutRunId}-e2`, rtTimeoutRunId, 2);
    } finally {
      rtUpdateSpy.mockRestore();
    }
    expect(await leaseStatus(rtTChatId)).toBe(ChatGenerateStatusEnum.done);
    expect((await readAiRound(rtTChatId, rtTRespId)).ai?.errorMsg).toBe('ETIMEDOUT');
    expect(await workflowRunStateStore.getState(rtTimeoutRunId)).toBeUndefined();
  });

  it('Scenario 8: rejects late stalled epoch=1 after epoch=2 scheduled/active (stale_epoch) and never hands off user-initiated stop during shutdown', async () => {
    // 8a. epoch=2 已激活接管后，迟到的 job(epoch=1, attemptsStarted=2) 必须命中 stale_epoch 静默退出
    const staleRunId = `run-late-stall-${createEntityId()}`;
    const { input: staleInput, chatId: staleChatId } = await prepareRealtimeFixture(staleRunId);
    await workflowRunStateStore.initRun({
      runId: staleRunId,
      epoch: 1,
      leaseExpectedValue: staleInput.lease!.expectedValue
    });
    expect(
      (
        await workflowRunStateStore.planRecovery({
          runId: staleRunId,
          fromEpoch: 1,
          trigger: 'shutdown'
        })
      ).decision
    ).toBe('schedule');
    expect(
      (
        await workflowRunStateStore.activateScheduledEpoch({
          runId: staleRunId,
          targetEpoch: 2
        })
      ).decision
    ).toBe('activated');

    mocks.dispatchWorkFlow.mockClear();
    await runJob('job-stale-e1', staleRunId, 1, 2);
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    const stateAfterStale = await workflowRunStateStore.getState(staleRunId);
    expect(stateAfterStale).toMatchObject({ epoch: 2, phase: 'running' });
    expect(await leaseStatus(staleChatId)).toBe(ChatGenerateStatusEnum.generating);

    // 8b. 优雅停机期间用户主动点击 Stop（stoppedByUser=true）→ 绝不交接 epoch=2，直接收敛落盘并释放租约
    const userStopRunId = `run-user-stop-shutdown-${createEntityId()}`;
    const { chatId: stopChatId } = await prepareRealtimeFixture(userStopRunId);
    const enqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'should-not-enqueue' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);

    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      triggerWorkflowShutdownStop();
      return {
        flowUsages: [],
        assistantResponses: [],
        newVariables: {},
        durationSeconds: 0.1,
        stopped: true,
        stoppedByUser: true
      };
    });

    await runJob('job-user-stop', userStopRunId);

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(await leaseStatus(stopChatId)).toBe(ChatGenerateStatusEnum.done);
    expect(await workflowRunStateStore.getState(userStopRunId)).toBeUndefined();
  });

  it('Scenario 9a: blocks zombie epoch=1 from overwriting epoch=2 result/state and protects committed epoch=2 on pre-lease pause', async () => {
    // 1. 旧僵尸 epoch=1 在 epoch=2 接管后才返回：claimTerminalIfEpochMatches 拒绝，不覆写 epoch=2 结果也不删其状态/输入
    const zombieRunId = `run-zombie-e1-${createEntityId()}`;
    await prepareRealtimeFixture(zombieRunId, { stream: false });
    const epoch1Entered = Promise.withResolvers<void>();
    const epoch1Blocked = Promise.withResolvers<void>();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      epoch1Entered.resolve();
      await epoch1Blocked.promise;
      return okWorkflowResult('stale-epoch-1-answer');
    });

    const epoch1Promise = processWorkflowRealtimeJob({
      id: 'job-zombie-e1',
      data: { runId: zombieRunId, epoch: 1, kind: 'appChat' }
    });
    await epoch1Entered.promise;
    expect(
      (
        await workflowRunStateStore.planRecovery({
          runId: zombieRunId,
          fromEpoch: 1,
          trigger: 'stall'
        })
      ).decision
    ).toBe('schedule');
    expect(
      (await workflowRunStateStore.activateScheduledEpoch({ runId: zombieRunId, targetEpoch: 2 }))
        .decision
    ).toBe('activated');
    await workflowRunPayloadStore.setResult({
      runId: zombieRunId,
      epoch: 2,
      status: 'completed',
      assistantResponses: [{ text: { content: 'fresh-epoch-2-answer' } }]
    });
    epoch1Blocked.resolve();
    await epoch1Promise;

    expect(await workflowRunStateStore.getState(zombieRunId)).toMatchObject({
      epoch: 2,
      phase: 'running'
    });
    expect(await workflowRunPayloadStore.getInput(zombieRunId)).toBeDefined();
    expect(await workflowRunPayloadStore.getResult(zombieRunId, 2)).toMatchObject({
      epoch: 2,
      assistantResponses: [{ text: { content: 'fresh-epoch-2-answer' } }]
    });
    expect(await workflowRunPayloadStore.getResult(zombieRunId, 1)).toBeUndefined();

    // 2. 首代 initRun 后、接租前暂停，第二代接管提交释租后首代恢复：绝不覆盖成功答复；真排队超时仍清理占位
    const preLeasePauseRunId = `run-prelease-pause-${createEntityId()}`;
    const { chatId: pausedChatId, responseChatItemId: pausedRespId } =
      await prepareRealtimeFixture(preLeasePauseRunId);
    const e1Paused = Promise.withResolvers<void>();
    const releaseE1Takeover = Promise.withResolvers<void>();
    const origTakeover = generationLeaseMod.takeoverChatGenerationLease;
    const takeoverSpy = vi
      .spyOn(generationLeaseMod, 'takeoverChatGenerationLease')
      .mockImplementationOnce(async (p) => {
        e1Paused.resolve();
        await releaseE1Takeover.promise;
        return origTakeover(p);
      });
    const enqueuePreLeaseSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'job-prelease-e2' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);
    const e1PreLeasePromise = processWorkflowRealtimeJob({
      id: 'job-prelease-e1',
      data: { runId: preLeasePauseRunId, epoch: 1, kind: 'appChat' }
    });
    await e1Paused.promise;
    await processWorkflowRealtimeJob({
      id: 'job-prelease-e1',
      attemptsStarted: 2,
      data: { runId: preLeasePauseRunId, epoch: 1, kind: 'appChat' }
    });
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('epoch-2-committed-answer'));
    await processWorkflowRealtimeJob({
      id: 'job-prelease-e2',
      data: { runId: preLeasePauseRunId, epoch: 2, kind: 'appChat' }
    });
    releaseE1Takeover.resolve();
    await e1PreLeasePromise;
    takeoverSpy.mockRestore();
    enqueuePreLeaseSpy.mockRestore();

    const { ai: committedAi } = await readAiRound(pausedChatId, pausedRespId);
    expect([committedAi?.value, committedAi?.errorMsg ?? '']).toEqual([
      [{ text: { content: 'epoch-2-committed-answer' } }],
      ''
    ]);

    const realTimeoutRunId = `run-real-qtimeout-${createEntityId()}`;
    const { chatId: timeoutChatId, responseChatItemId: timeoutRespId } =
      await prepareRealtimeFixture(realTimeoutRunId);
    const expiredTakeoverSpy = vi
      .spyOn(generationLeaseMod, 'takeoverChatGenerationLease')
      .mockResolvedValueOnce({
        acquired: false,
        release: vi.fn(),
        handoff: vi.fn(),
        leaseValue: ''
      });
    const leaseStateSpy = vi
      .spyOn(generationLeaseMod, 'getChatGenerationLeaseState')
      .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done });
    try {
      await processWorkflowRealtimeJob({
        id: 'job-real-qtimeout',
        data: { runId: realTimeoutRunId, epoch: 1, kind: 'appChat' }
      });
    } finally {
      expiredTakeoverSpy.mockRestore();
      leaseStateSpy.mockRestore();
    }
    const { ai: timedOutAi } = await readAiRound(timeoutChatId, timeoutRespId);
    expect(timedOutAi?.errorMsg).toBe('common:api_error.workflow_queue_timeout');
  });

  it('Scenario 9b: handles shutdown handoff ACK loss, scheduled crash re-enqueue, pre-activation redelivery, and rollback/seal fault isolation', async () => {
    // 1. 停机交接入队回执丢失：confirmed 静默让位；unknown 保留 scheduled/输入并上抛；not_enqueued 原子回滚并本地落盘 interrupted
    for (const mode of ['confirmed', 'unknown', 'not_enqueued'] as const) {
      const ackRunId = `run-ack-${mode}-${createEntityId()}`;
      const { chatId: ackChatId, responseChatItemId: ackRespId } =
        await prepareRealtimeFixture(ackRunId);
      const enqueueErrSpy = vi
        .spyOn(workflowRealtimeMQService, 'enqueueRun')
        .mockRejectedValueOnce(new Error('ETIMEDOUT'));
      const hasJobSpy =
        mode === 'unknown'
          ? vi
              .spyOn(workflowRealtimeMQService, 'hasJob')
              .mockRejectedValueOnce(new Error('verify timeout'))
          : vi
              .spyOn(workflowRealtimeMQService, 'hasJob')
              .mockResolvedValueOnce(mode === 'confirmed');
      try {
        mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
          triggerWorkflowShutdownStop();
          return {
            flowUsages: [],
            assistantResponses: [],
            newVariables: {},
            durationSeconds: 0.1,
            stopped: true,
            stoppedByUser: false
          };
        });
        const exec = processWorkflowRealtimeJob({
          id: `job-ack-${mode}`,
          data: { runId: ackRunId, epoch: 1, kind: 'appChat' }
        });
        if (mode === 'unknown') {
          await expect(exec).rejects.toThrow('ETIMEDOUT');
        } else {
          await exec;
        }
        if (mode === 'not_enqueued') {
          const { chat: ackChat } = await readAiRound(ackChatId, ackRespId);
          expect(ackChat?.metadata).toMatchObject({ terminationStatus: 'interrupted' });
          expect(await workflowRunStateStore.getState(ackRunId)).toBeUndefined();
        } else {
          expect(await workflowRunStateStore.getState(ackRunId)).toMatchObject({
            phase: 'scheduled',
            epoch: 1,
            scheduledEpoch: 2
          });
          expect(await workflowRunPayloadStore.getInput(ackRunId)).toBeDefined();
        }
      } finally {
        enqueueErrSpy.mockRestore();
        hasJobSpy.mockRestore();
        resetWorkflowShutdownStop();
      }
    }

    // 2. scheduled(2) 落盘后、入队前硬崩：stall 命中 already_scheduled 且 !hasJob(2) 时补投 epoch=2；若 hasJob(2) 已存在则零重复入队让位
    for (const nextJobAlreadyQueued of [false, true] as const) {
      const crashRunId = `run-sched-crash-${String(nextJobAlreadyQueued)}-${createEntityId()}`;
      const { input: crashInput } = await prepareRealtimeFixture(crashRunId);
      await workflowRunStateStore.initRun({
        runId: crashRunId,
        epoch: 1,
        leaseExpectedValue: crashInput.lease!.expectedValue
      });
      expect(
        (
          await workflowRunStateStore.planRecovery({
            runId: crashRunId,
            fromEpoch: 1,
            trigger: 'shutdown'
          })
        ).decision
      ).toBe('schedule');

      const hasJobSpy = vi
        .spyOn(workflowRealtimeMQService, 'hasJob')
        .mockResolvedValueOnce(nextJobAlreadyQueued);
      const reEnqueueSpy = vi
        .spyOn(workflowRealtimeMQService, 'enqueueRun')
        .mockResolvedValue({ id: 'job-re-e2' } as Awaited<
          ReturnType<typeof workflowRealtimeMQService.enqueueRun>
        >);
      try {
        await processWorkflowRealtimeJob({
          id: `job-sched-crash-${String(nextJobAlreadyQueued)}`,
          attemptsStarted: 2,
          data: { runId: crashRunId, epoch: 1, kind: 'appChat' }
        });
        expect(hasJobSpy).toHaveBeenCalledWith({ runId: crashRunId, epoch: 2 });
        if (nextJobAlreadyQueued) {
          expect(reEnqueueSpy).not.toHaveBeenCalled();
        } else {
          expect(reEnqueueSpy).toHaveBeenCalledWith({
            runId: crashRunId,
            epoch: 2,
            kind: 'appChat'
          });
        }
        expect(await workflowRunStateStore.getState(crashRunId)).toMatchObject({
          phase: 'scheduled',
          epoch: 1,
          scheduledEpoch: 2
        });
      } finally {
        hasJobSpy.mockRestore();
        reEnqueueSpy.mockRestore();
      }
    }

    // 3. 继任任务 epoch=2 激活前宕机（Redis 仍为 scheduled(1→2)）：实时与定时重投 attemptsStarted=2 均原子认领执行 epoch=2
    const preActRealtimeRunId = `run-preact-rt-${createEntityId()}`;
    const {
      input: preActInput,
      chatId: preActChatId,
      responseChatItemId: preActRespId
    } = await prepareRealtimeFixture(preActRealtimeRunId);
    await workflowRunStateStore.initRun({
      runId: preActRealtimeRunId,
      epoch: 1,
      leaseExpectedValue: preActInput.lease!.expectedValue
    });
    await workflowRunStateStore.planRecovery({
      runId: preActRealtimeRunId,
      fromEpoch: 1,
      trigger: 'stall'
    });
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('pre-activation-redelivered-e2'));
    await processWorkflowRealtimeJob({
      id: 'job-preact-rt-e2',
      attemptsStarted: 2,
      data: { runId: preActRealtimeRunId, epoch: 2, kind: 'appChat' }
    });
    expect((await readAiRound(preActChatId, preActRespId)).ai?.value).toEqual([
      { text: { content: 'pre-activation-redelivered-e2' } }
    ]);
    expect(await workflowRunStateStore.getState(preActRealtimeRunId)).toBeUndefined();

    const preActSlot = Date.now() + 900_000;
    const {
      runId: preActSchedRunId,
      chatId: preActSchedChatId,
      responseChatItemId: preActSchedRespId
    } = await prepareScheduledRoundFixture({
      slotTime: preActSlot,
      usageId: 'usage-preact-sched'
    });
    await workflowRunStateStore.planRecovery({
      runId: preActSchedRunId,
      fromEpoch: 1,
      trigger: 'stall'
    });
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('sched-preact-e2'));
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${preActSlot}-e2`,
      attemptsStarted: 2,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: preActSlot,
        publishedVersionId: versionId,
        epoch: 2
      }
    });
    expect((await readAiRound(preActSchedChatId, preActSchedRespId)).ai?.value).toEqual([
      { text: { content: 'sched-preact-e2' } }
    ]);

    // 4. 实时 Worker 停机交接全链路异常归属裁决
    for (const mode of [
      'plan_lost_reply',
      'rollback_timeout_before',
      'rollback_timeout_after',
      'rollback_superseded_by_e2'
    ] as const) {
      const rtRunId = `run-handoff-${mode}-${createEntityId()}`;
      const { chatId: rtChatId, responseChatItemId: rtRespId } =
        await prepareRealtimeFixture(rtRunId);
      const origPlan = workflowRunStateStore.planRecovery.bind(workflowRunStateStore);
      const origRollback =
        workflowRunStateStore.rollbackScheduledRecovery.bind(workflowRunStateStore);
      const enqueueSpy = vi
        .spyOn(workflowRealtimeMQService, 'enqueueRun')
        .mockRejectedValue(new Error('enqueue failed'));
      const hasJobSpy = vi.spyOn(workflowRealtimeMQService, 'hasJob').mockResolvedValue(false);
      const planSpy =
        mode === 'plan_lost_reply'
          ? vi.spyOn(workflowRunStateStore, 'planRecovery').mockImplementationOnce(async (p) => {
              await origPlan(p);
              throw new Error('ETIMEDOUT');
            })
          : undefined;
      const rbSpy =
        mode === 'plan_lost_reply'
          ? undefined
          : vi
              .spyOn(workflowRunStateStore, 'rollbackScheduledRecovery')
              .mockImplementationOnce(async (p) => {
                if (mode === 'rollback_superseded_by_e2') {
                  await workflowRunStateStore.activateScheduledEpoch({
                    runId: rtRunId,
                    targetEpoch: 2
                  });
                  return origRollback(p);
                }
                if (mode === 'rollback_timeout_after') await origRollback(p);
                throw new Error('redis rollback timeout');
              });
      mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
        triggerWorkflowShutdownStop();
        return {
          ...okWorkflowResult('half'),
          stopped: true,
          stoppedByUser: false
        };
      });
      try {
        const jobRun = processWorkflowRealtimeJob({
          id: `job-handoff-${mode}`,
          data: { runId: rtRunId, epoch: 1, kind: 'appChat' }
        });
        if (mode === 'plan_lost_reply' || mode === 'rollback_timeout_before') {
          await expect(jobRun).rejects.toThrow(
            mode === 'plan_lost_reply' ? 'ETIMEDOUT' : 'redis rollback timeout'
          );
          expect(enqueueSpy).toHaveBeenCalledTimes(mode === 'plan_lost_reply' ? 0 : 1);
          expect(await workflowRunStateStore.getState(rtRunId)).toMatchObject({
            phase: 'scheduled',
            epoch: 1,
            scheduledEpoch: 2
          });
          expect(await workflowRunPayloadStore.getInput(rtRunId)).toBeDefined();
          expect(await leaseStatus(rtChatId)).toBe(ChatGenerateStatusEnum.generating);
          expect((await readAiRound(rtChatId, rtRespId)).chat?.genFinalized).not.toBe(true);
        } else if (mode === 'rollback_timeout_after') {
          await jobRun;
          expect((await readAiRound(rtChatId, rtRespId)).chat?.metadata).toMatchObject({
            terminationStatus: 'interrupted'
          });
          expect(await leaseStatus(rtChatId)).toBe(ChatGenerateStatusEnum.done);
          expect(await workflowRunStateStore.getState(rtRunId)).toBeUndefined();
        } else {
          await jobRun;
          expect(await workflowRunStateStore.getState(rtRunId)).toMatchObject({
            phase: 'running',
            epoch: 2
          });
          expect(await workflowRunPayloadStore.getInput(rtRunId)).toBeDefined();
          expect(await leaseStatus(rtChatId)).toBe(ChatGenerateStatusEnum.generating);
        }
      } finally {
        planSpy?.mockRestore();
        rbSpy?.mockRestore();
        enqueueSpy.mockRestore();
        hasJobSpy.mockRestore();
        resetWorkflowShutdownStop();
      }
    }

    // 5. E2 同代 stall 登记 scheduled(2→3) 叠加停机 vs 迟到 E1 看到 scheduled(2→3) 让位
    for (const workerEpoch of [2, 1] as const) {
      const ovRunId = `run-e2-overlap-w${workerEpoch}-${createEntityId()}`;
      const {
        input: ovInput,
        chatId: ovChatId,
        responseChatItemId: ovRespId
      } = await prepareRealtimeFixture(ovRunId);
      if (workerEpoch === 2) {
        await workflowRunStateStore.initRun({
          runId: ovRunId,
          epoch: 1,
          leaseExpectedValue: ovInput.lease!.expectedValue
        });
        await workflowRunStateStore.planRecovery({
          runId: ovRunId,
          fromEpoch: 1,
          trigger: 'stall'
        });
      }
      const ovEnqueueSpy = vi.spyOn(workflowRealtimeMQService, 'enqueueRun');
      mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
        if (workerEpoch === 1) {
          await workflowRunStateStore.planRecovery({
            runId: ovRunId,
            fromEpoch: 1,
            trigger: 'stall'
          });
          await workflowRunStateStore.activateScheduledEpoch({ runId: ovRunId, targetEpoch: 2 });
        }
        await workflowRunStateStore.planRecovery({
          runId: ovRunId,
          fromEpoch: 2,
          trigger: 'stall'
        });
        triggerWorkflowShutdownStop();
        return {
          ...okWorkflowResult('half'),
          stopped: true,
          stoppedByUser: false
        };
      });
      try {
        const jobRun = processWorkflowRealtimeJob({
          id: `job-e2-overlap-w${workerEpoch}`,
          data: { runId: ovRunId, epoch: workerEpoch, kind: 'appChat' }
        });
        if (workerEpoch === 2) {
          await expect(jobRun).rejects.toThrow(/unconfirmed scheduled state/);
        } else {
          await jobRun;
        }
        expect(ovEnqueueSpy).not.toHaveBeenCalled();
        expect(await workflowRunStateStore.getState(ovRunId)).toMatchObject({
          phase: 'scheduled',
          epoch: 2,
          scheduledEpoch: 3
        });
        expect(await workflowRunPayloadStore.getInput(ovRunId)).toBeDefined();
        expect(await leaseStatus(ovChatId)).toBe(ChatGenerateStatusEnum.generating);
        expect((await readAiRound(ovChatId, ovRespId)).chat?.genFinalized).not.toBe(true);
      } finally {
        ovEnqueueSpy.mockRestore();
        resetWorkflowShutdownStop();
      }
    }

    // 6. stall 入队失败直接走 scheduled 条件封口（零回滚）
    const failEnqueueHooks = {
      enqueueNextEpoch: async () => {
        throw new Error('enqueue failed');
      },
      hasNextJob: async () => false
    };
    for (const mode of ['ok', 'timeout_before', 'timeout_after'] as const) {
      const sealRunId = `run-stall-seal-${mode}-${createEntityId()}`;
      await workflowRunStateStore.initRun({ runId: sealRunId, epoch: 1 });
      const origPlan = workflowRunStateStore.planRecovery.bind(workflowRunStateStore);
      const rollbackSpy = vi.spyOn(workflowRunStateStore, 'rollbackScheduledRecovery');
      let planCalls = 0;
      const planSpy = vi
        .spyOn(workflowRunStateStore, 'planRecovery')
        .mockImplementation(async (p) => {
          planCalls += 1;
          if (planCalls === 2 && mode !== 'ok') {
            if (mode === 'timeout_after') await origPlan(p);
            throw new Error('redis seal timeout');
          }
          return origPlan(p);
        });
      try {
        const call = scheduleWorkflowEpochRecovery({
          runId: sealRunId,
          fromEpoch: 1,
          trigger: 'stall',
          ...failEnqueueHooks
        });
        if (mode === 'timeout_before') {
          await expect(call).rejects.toThrow('redis seal timeout');
          expect((await workflowRunStateStore.getState(sealRunId))?.phase).toBe('scheduled');
        } else {
          expect(await call).toMatchObject({
            outcome: 'settle_interrupted',
            effectiveEpoch: 2,
            reason: 'enqueue_failed'
          });
          expect((await workflowRunStateStore.getState(sealRunId))?.phase).toBe('terminal_sealed');
        }
        expect(rollbackSpy).not.toHaveBeenCalled();
      } finally {
        planSpy.mockRestore();
        rollbackSpy.mockRestore();
      }
    }
  });

  it('Scenario 9c: enforces scheduled trigger authority on supersession, missing state, Redis timeout, and post-seal crash convergence', async () => {
    const schedSlot = Date.now() + 180_000;
    const runSched = (slotTime: number) =>
      runScheduledTriggerApp({
        appId,
        slotTime,
        publishedVersionId: versionId,
        epoch: 1,
        enableRecovery: true
      });
    const origPatch = workflowRunStateStore.patchMetadata.bind(workflowRunStateStore);
    const schedSupersededRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot });
    const missingPreRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot + 30_000 });
    const missingPostRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot + 45_000 });
    const patchInterceptSpy = vi
      .spyOn(workflowRunStateStore, 'patchMetadata')
      .mockImplementationOnce(async (p) => {
        await workflowRunStateStore.planRecovery({
          runId: schedSupersededRunId,
          fromEpoch: 1,
          trigger: 'stall'
        });
        await workflowRunStateStore.activateScheduledEpoch({
          runId: schedSupersededRunId,
          targetEpoch: 2
        });
        return origPatch(p);
      })
      .mockImplementationOnce(async (p) => {
        await workflowRunStateStore.deleteStateIfEpochMatches({
          runId: missingPreRunId,
          expectedEpoch: 1
        });
        return origPatch(p);
      });
    try {
      mocks.dispatchWorkFlow.mockClear();
      await runSched(schedSlot);
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect((await workflowRunStateStore.getState(schedSupersededRunId))?.epoch).toBe(2);
      await expect(runSched(schedSlot + 30_000)).rejects.toThrow(
        'Workflow run state missing during patchMetadata'
      );
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    } finally {
      patchInterceptSpy.mockRestore();
    }

    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      await workflowRunStateStore.deleteStateIfEpochMatches({
        runId: missingPostRunId,
        expectedEpoch: 1
      });
      return okWorkflowResult('must-not-silently-drop');
    });
    await expect(runSched(schedSlot + 45_000)).rejects.toThrow(
      'Workflow run state missing during claimTerminal'
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);

    for (const [offset, method, errMsg] of [
      [60_000, 'patchMetadata', 'redis patch timeout'],
      [120_000, 'claimTerminalIfEpochMatches', 'redis claim timeout']
    ] as const) {
      const slot = schedSlot + offset;
      const runId = buildScheduledTriggerRunId({ appId, slotTime: slot });
      const spy = vi.spyOn(workflowRunStateStore, method).mockRejectedValue(new Error(errMsg));
      if (method === 'claimTerminalIfEpochMatches') {
        mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('must-not-vanish'));
      }
      try {
        await expect(runSched(slot)).rejects.toThrow(errMsg);
        expect(await workflowRunStateStore.getState(runId)).toBeDefined();
      } finally {
        spy.mockRestore();
      }
    }

    // 封口后、DB 提交前硬崩：stall 重投走 terminal_sealed 收敛，不重跑 dispatchWorkFlow，仅按 DB CAS 补记中断
    const sealCrashSlot = schedSlot + 180_000;
    const { chatId: sealCrashChatId, responseChatItemId: sealCrashRespId } =
      await prepareScheduledRoundFixture({
        slotTime: sealCrashSlot,
        epoch: 1,
        usageId: 'usage-seal-crash',
        claimEpoch: true,
        sealTerminal: true
      });
    mocks.dispatchWorkFlow.mockClear();
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${sealCrashSlot}`,
      attemptsStarted: 2,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: sealCrashSlot,
        publishedVersionId: versionId
      }
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    expect((await readAiRound(sealCrashChatId, sealCrashRespId)).chat?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });
  });

  it('Scenario 9d: propagates DAL I3 DbTransactionOutcomeUnknownError (6225) without secondary writes or resource cleanup', async () => {
    const cause6225 = Object.assign(new Error('Transaction result is unknown'), { errno: 6225 });
    const unknown6225 = new DbTransactionOutcomeUnknownError(cause6225);

    for (const kind of [
      'claim_stream',
      'claim_nonstream',
      'commit',
      'fail_exec',
      'fail_lease_miss'
    ] as const) {
      const rid = `run-w6225-${kind}-${createEntityId()}`;
      await prepareRealtimeFixture(rid, {
        stream: kind !== 'claim_nonstream'
      });
      const failSpy = vi.spyOn(saveChatMod, 'failChatRound');
      const spies: Array<{ mockRestore: () => void }> = [failSpy];
      if (kind === 'claim_stream' || kind === 'claim_nonstream') {
        spies.push(
          vi.spyOn(saveChatMod, 'claimChatGenerationEpoch').mockRejectedValueOnce(unknown6225)
        );
      } else if (kind === 'commit') {
        mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('ans'));
        spies.push(vi.spyOn(saveChatMod, 'finalizeChatRound').mockRejectedValueOnce(unknown6225));
      } else if (kind === 'fail_exec') {
        mocks.dispatchWorkFlow.mockRejectedValueOnce(new Error('node boom'));
        failSpy.mockRejectedValueOnce(unknown6225);
      } else {
        spies.push(
          vi.spyOn(generationLeaseMod, 'takeoverChatGenerationLease').mockResolvedValueOnce({
            acquired: false,
            release: vi.fn(),
            handoff: vi.fn(),
            leaseValue: ''
          }),
          vi
            .spyOn(generationLeaseMod, 'getChatGenerationLeaseState')
            .mockResolvedValueOnce({ status: ChatGenerateStatusEnum.done })
        );
        failSpy.mockRejectedValueOnce(unknown6225);
      }
      try {
        const caught = await processWorkflowRealtimeJob({
          id: `job-${rid}`,
          data: { runId: rid, epoch: 1, kind: 'appChat' }
        }).catch((e: unknown) => e);
        expect(caught).toBe(unknown6225);
        expect((caught as DbTransactionOutcomeUnknownError).cause).toBe(cause6225);
        expect(failSpy).toHaveBeenCalledTimes(
          kind === 'fail_exec' || kind === 'fail_lease_miss' ? 1 : 0
        );
        const frames = await workflowStreamStore.rangeEntries({
          runId: rid,
          epoch: 1,
          start: '-',
          end: '+',
          count: 20
        });
        expect(frames.some((f) => f.kind === 'terminal')).toBe(false);
        expect(await workflowRunPayloadStore.getResult(rid, 1)).toBeUndefined();
        expect(await workflowRunPayloadStore.getInput(rid)).toBeDefined();
        expect(await workflowRunStateStore.getState(rid)).toBeDefined();
      } finally {
        for (const s of spies) s.mockRestore();
      }
    }
  });

  it('Scenario 9e: degrades cleanly on unadapted ChatRepository dialect (supportsChatGenerationEpoch=false) with atomic in-tx settlement', async () => {
    const supportSpy = vi
      .spyOn(generationEpochMod, 'supportsChatGenerationEpoch')
      .mockReturnValue(false);
    const claimSpy = vi.spyOn(saveChatMod, 'claimChatGenerationEpoch');
    const failSpyCompat = vi.spyOn(saveChatMod, 'failChatRound');
    const enqueueCompatSpy = vi.spyOn(workflowRealtimeMQService, 'enqueueRun');

    const resetSealedRun = async (rid: string, meta?: { chatId: string; respId: string }) => {
      await workflowRunStateStore.deleteStateIfEpochMatches({ runId: rid, expectedEpoch: 2 });
      await workflowRunStateStore.initRun({
        runId: rid,
        epoch: 1,
        ...(meta ? { chatId: meta.chatId, responseChatItemId: meta.respId } : {})
      });
      await workflowRunStateStore.claimTerminalIfEpochMatches({ runId: rid, expectedEpoch: 1 });
    };

    try {
      // 1. 实时首轮成功 + 封口后已提交重投（含 terminal_sealed 与 wf:run 缺失两种窗口）：事务内 onlyIfPending 原子拦截、零覆写、零第2代错误终帧
      const compatRunId = `run-compat-${createEntityId()}`;
      const {
        input: compatInput,
        chatId: compatChatId,
        responseChatItemId: compatRespId,
        prepared: compatPrepared
      } = await prepareRealtimeFixture(compatRunId, { stream: false });
      expect(compatPrepared.chatEpochArmed).toBe(false);
      mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('compat-ok'));
      await processWorkflowRealtimeJob({
        id: `job-compat-${compatRunId}`,
        data: { runId: compatRunId, epoch: 1, kind: 'appChat' }
      });
      expect(claimSpy).not.toHaveBeenCalled();
      expect((await workflowRunPayloadStore.getResult(compatRunId, 1))?.status).toBe('completed');
      expect(await injectRepo(ChatStepMemoRepoToken).findByRunId({ runId: compatRunId })).toEqual(
        []
      );

      for (const keepSealedState of [true, false]) {
        await workflowRunPayloadStore.setInput(compatInput);
        if (keepSealedState) {
          await resetSealedRun(compatRunId);
        }
        mocks.dispatchWorkFlow.mockClear();
        failSpyCompat.mockClear();
        enqueueCompatSpy.mockClear();
        await processWorkflowRealtimeJob({
          id: `job-compat-postcommit-${compatRunId}`,
          attemptsStarted: 2,
          data: { runId: compatRunId, epoch: 1, kind: 'appChat' }
        });
        expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
        expect(enqueueCompatSpy).not.toHaveBeenCalled();
        expect(failSpyCompat).toHaveBeenCalledWith(
          expect.objectContaining({ onlyIfPending: true })
        );
        expect(await workflowRunPayloadStore.getResult(compatRunId, 2)).toBeUndefined();
        expect(
          await workflowStreamStore.rangeEntries({
            runId: compatRunId,
            epoch: 2,
            start: '-',
            end: '+',
            count: 20
          })
        ).toEqual([]);
        const { ai, chat } = await readAiRound(compatChatId, compatRespId);
        expect([ai?.value, ai?.errorMsg ?? '', chat?.metadata?.terminationStatus]).toEqual([
          [{ text: { content: 'compat-ok' } }],
          '',
          undefined
        ]);
      }

      // 2. 实时封口后未提交空占位重投：先验事务内读库异常（unknown）回滚且保现场，再验空占位正常补记中断并推第2代终态
      const stallRunId = `run-compat-stall-${createEntityId()}`;
      const { chatId: stallChatId, responseChatItemId: stallRespId } = await prepareRealtimeFixture(
        stallRunId,
        { stream: false }
      );
      await resetSealedRun(stallRunId);
      const chatItemRepo = resolveRepoInstance(ChatItemRepoToken);
      const findErrSpy = vi
        .spyOn(chatItemRepo, 'findByDataId')
        .mockRejectedValueOnce(new Error('transient read error'));
      failSpyCompat.mockClear();
      await processWorkflowRealtimeJob({
        id: `job-compat-unknown-${stallRunId}`,
        attemptsStarted: 2,
        data: { runId: stallRunId, epoch: 1, kind: 'appChat' }
      });
      findErrSpy.mockRestore();
      expect(await workflowRunPayloadStore.getResult(stallRunId, 2)).toBeUndefined();
      expect(await workflowRunPayloadStore.getInput(stallRunId)).toBeDefined();
      expect(await workflowRunStateStore.getState(stallRunId)).toBeDefined();
      expect(await leaseStatus(stallChatId)).toBe(ChatGenerateStatusEnum.generating);
      const rtAfterReadErr = await readAiRound(stallChatId, stallRespId);
      expect([
        rtAfterReadErr.ai?.errorMsg ?? '',
        rtAfterReadErr.chat?.metadata?.terminationStatus
      ]).toEqual(['', undefined]);

      await getRedisRuntime().getCommandConnection().del(leaseKeyOf(stallChatId));
      await resetSealedRun(stallRunId);
      failSpyCompat.mockClear();
      enqueueCompatSpy.mockClear();
      await processWorkflowRealtimeJob({
        id: `job-compat-stall-${stallRunId}`,
        attemptsStarted: 2,
        data: { runId: stallRunId, epoch: 1, kind: 'appChat' }
      });
      expect(enqueueCompatSpy).not.toHaveBeenCalled();
      expect(claimSpy).not.toHaveBeenCalled();
      expect(failSpyCompat).toHaveBeenCalledTimes(1);
      expect((await workflowRunPayloadStore.getResult(stallRunId, 2))?.status).toBe('error');
      expect(await leaseStatus(stallChatId)).toBe(ChatGenerateStatusEnum.done);
      const rtPending = await readAiRound(stallChatId, stallRespId);
      expect(rtPending.ai?.errorMsg).toBe('common:api_error.workflow_interrupted');
      expect(rtPending.chat?.metadata).toMatchObject({
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      });

      mocks.dispatchWorkFlow.mockClear();
      await processWorkflowRealtimeJob({
        id: `job-compat-e2-${stallRunId}`,
        data: { runId: stallRunId, epoch: 2, kind: 'appChat' }
      });
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

      // 3. 定时触发首轮成功 + 封口后已提交重投（零覆写）与封口后未提交重投（补记中断）+ 拒绝 epoch=2
      const compatSchedSlot = Date.now() + 360_000;
      const compatSchedRunId = buildScheduledTriggerRunId({ appId, slotTime: compatSchedSlot });
      mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('sched-compat-ok'));
      await runScheduledTriggerApp({
        appId,
        slotTime: compatSchedSlot,
        publishedVersionId: versionId,
        epoch: 1,
        enableRecovery: true
      });
      expect(claimSpy).not.toHaveBeenCalled();
      const committedSchedAi = await connectionMongo.connection.collection('chatitems').findOne({
        obj: ChatRoleEnum.AI,
        'value.0.text.content': 'sched-compat-ok'
      });
      expect(committedSchedAi).toBeTruthy();

      await resetSealedRun(compatSchedRunId, {
        chatId: committedSchedAi!.chatId,
        respId: committedSchedAi!.dataId
      });
      mocks.dispatchWorkFlow.mockClear();
      failSpyCompat.mockClear();
      await runScheduledTriggerApp({
        appId,
        slotTime: compatSchedSlot,
        publishedVersionId: versionId,
        epoch: 1,
        attemptsStarted: 2,
        enableRecovery: true
      });
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect(failSpyCompat).toHaveBeenCalledWith(expect.objectContaining({ onlyIfPending: true }));
      const schedCommitted = await readAiRound(committedSchedAi!.chatId, committedSchedAi!.dataId);
      expect([
        schedCommitted.ai?.value,
        schedCommitted.ai?.errorMsg ?? '',
        schedCommitted.chat?.metadata?.terminationStatus
      ]).toEqual([[{ text: { content: 'sched-compat-ok' } }], '', undefined]);

      const pendingSchedSlot = Date.now() + 420_000;
      const { chatId: pendingSchedChatId, responseChatItemId: pendingSchedRespId } =
        await prepareScheduledRoundFixture({
          slotTime: pendingSchedSlot,
          epoch: 1,
          sealTerminal: true,
          prompt: 'sched-pending'
        });
      mocks.dispatchWorkFlow.mockClear();
      failSpyCompat.mockClear();
      await runScheduledTriggerApp({
        appId,
        slotTime: pendingSchedSlot,
        publishedVersionId: versionId,
        epoch: 1,
        attemptsStarted: 2,
        enableRecovery: true
      });
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect(failSpyCompat).toHaveBeenCalledTimes(1);
      const schedPending = await readAiRound(pendingSchedChatId, pendingSchedRespId);
      expect(schedPending.ai?.errorMsg).toBe('common:api_error.workflow_interrupted');
      expect(schedPending.chat?.metadata).toMatchObject({
        terminationStatus: 'interrupted',
        terminationReason: 'stall'
      });

      mocks.dispatchWorkFlow.mockClear();
      await runScheduledTriggerApp({
        appId,
        slotTime: compatSchedSlot,
        publishedVersionId: versionId,
        epoch: 2,
        enableRecovery: true
      });
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    } finally {
      enqueueCompatSpy.mockRestore();
      failSpyCompat.mockRestore();
      claimSpy.mockRestore();
      supportSpy.mockRestore();
    }
  });

  it('Scenario 10a: DAL I2 real barrier-interleaved realtime stall TOCTOU under supportsChatGenerationEpoch=false', async () => {
    const chatRepo = resolveRepoInstance(ChatRepoToken);
    const chatItemRepo = resolveRepoInstance(ChatItemRepoToken);
    const supportSpy = vi
      .spyOn(generationEpochMod, 'supportsChatGenerationEpoch')
      .mockReturnValue(false);
    const origFinalizeItem = chatItemRepo.finalizePreparedItem.bind(chatItemRepo);
    const origMarkFailed = chatRepo.markRoundFailed.bind(chatRepo);

    const rtRunId = `run-toctou-rt-${createEntityId()}`;
    const { chatId: rtChatId, responseChatItemId: rtRespId } = await prepareRealtimeFixture(
      rtRunId,
      { stream: false }
    );
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('rt-toctou-answer'));

    const e1InFinalize = Promise.withResolvers<void>();
    const stallEnteredMarkFailed = Promise.withResolvers<void>();
    let finalizeCalls = 0;
    let markFailedCalls = 0;

    const finalizeSpy = vi
      .spyOn(chatItemRepo, 'finalizePreparedItem')
      .mockImplementation(async (params) => {
        finalizeCalls += 1;
        if (finalizeCalls === 1) {
          e1InFinalize.resolve();
          await stallEnteredMarkFailed.promise;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return origFinalizeItem(params);
      });
    const markFailedSpy = vi
      .spyOn(chatRepo, 'markRoundFailed')
      .mockImplementation(async (params) => {
        markFailedCalls += 1;
        if (markFailedCalls === 1) {
          stallEnteredMarkFailed.resolve();
        }
        return origMarkFailed(params);
      });

    try {
      const e1Promise = processWorkflowRealtimeJob({
        id: `job-toctou-rt-e1-${rtRunId}`,
        data: { runId: rtRunId, epoch: 1, kind: 'appChat' }
      });
      await e1InFinalize.promise;
      const stallPromise = processWorkflowRealtimeJob({
        id: `job-toctou-rt-stall-${rtRunId}`,
        attemptsStarted: 2,
        data: { runId: rtRunId, epoch: 1, kind: 'appChat' }
      });
      await Promise.all([e1Promise, stallPromise]);
    } finally {
      finalizeSpy.mockRestore();
      markFailedSpy.mockRestore();
      supportSpy.mockRestore();
    }

    const { ai, chat } = await readAiRound(rtChatId, rtRespId);
    expect(ai?.value).toEqual([{ text: { content: 'rt-toctou-answer' } }]);
    expect(ai?.errorMsg).toBeUndefined();
    expect(chat?.metadata?.terminationStatus).toBeUndefined();
    expect((await workflowRunPayloadStore.getResult(rtRunId, 1))?.status).toBe('completed');
    expect(await workflowRunPayloadStore.getResult(rtRunId, 2)).toBeUndefined();
    expect(
      await workflowStreamStore.rangeEntries({
        runId: rtRunId,
        epoch: 2,
        start: '-',
        end: '+',
        count: 20
      })
    ).toEqual([]);
  });

  it('Scenario 10b: DAL I2 real barrier-interleaved scheduled stall TOCTOU under supportsChatGenerationEpoch=false', async () => {
    const chatRepo = resolveRepoInstance(ChatRepoToken);
    const chatItemRepo = resolveRepoInstance(ChatItemRepoToken);
    const supportSpy = vi
      .spyOn(generationEpochMod, 'supportsChatGenerationEpoch')
      .mockReturnValue(false);
    const origFinalizeItem = chatItemRepo.finalizePreparedItem.bind(chatItemRepo);
    const origMarkFailed = chatRepo.markRoundFailed.bind(chatRepo);

    const slotTime = Date.now() + 720_000;
    mocks.dispatchWorkFlow.mockResolvedValueOnce(okWorkflowResult('sched-toctou-answer'));

    const e1InFinalize = Promise.withResolvers<void>();
    const stallEnteredMarkFailed = Promise.withResolvers<void>();
    let finalizeCalls = 0;
    let markFailedCalls = 0;

    const finalizeSpy = vi
      .spyOn(chatItemRepo, 'finalizePreparedItem')
      .mockImplementation(async (params) => {
        finalizeCalls += 1;
        if (finalizeCalls === 1) {
          e1InFinalize.resolve();
          await stallEnteredMarkFailed.promise;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }
        return origFinalizeItem(params);
      });
    const markFailedSpy = vi
      .spyOn(chatRepo, 'markRoundFailed')
      .mockImplementation(async (params) => {
        markFailedCalls += 1;
        if (markFailedCalls === 1) {
          stallEnteredMarkFailed.resolve();
        }
        return origMarkFailed(params);
      });

    try {
      const e1Promise = runScheduledTriggerApp({
        appId,
        slotTime,
        publishedVersionId: versionId,
        epoch: 1,
        enableRecovery: true
      });
      await e1InFinalize.promise;
      const stallPromise = runScheduledTriggerApp({
        appId,
        slotTime,
        publishedVersionId: versionId,
        epoch: 1,
        attemptsStarted: 2,
        enableRecovery: true
      });
      await Promise.all([e1Promise, stallPromise]);
    } finally {
      finalizeSpy.mockRestore();
      markFailedSpy.mockRestore();
      supportSpy.mockRestore();
    }

    const schedAi = await connectionMongo.connection.collection('chatitems').findOne({
      obj: ChatRoleEnum.AI,
      'value.0.text.content': 'sched-toctou-answer'
    });
    expect(schedAi).toBeTruthy();
    expect(schedAi?.errorMsg ?? '').toBe('');
    const schedChat = await connectionMongo.connection
      .collection('chats')
      .findOne({ chatId: schedAi!.chatId });
    expect(schedChat?.metadata?.terminationStatus).toBeUndefined();
  });

  it('Scenario 10c: DAL I2 real barrier-interleaved zombie timeout TOCTOU (unanchored & OB-simulated)', async () => {
    const chatRepo = resolveRepoInstance(ChatRepoToken);

    for (const mode of ['unanchored', 'oceanbase_simulated'] as const) {
      const chatId = `chat-zombie-toctou-${mode}-${createEntityId()}`;
      const respId = `resp-zombie-toctou-${mode}-${createEntityId()}`;
      const runId =
        mode === 'oceanbase_simulated' ? `run-zombie-ob-${createEntityId()}` : undefined;
      const prepared = await preRound(chatId, respId, `zombie-${mode}`, runId);
      await prepared.releaseGenerationLease?.();
      if (runId) {
        await workflowRunStateStore.initRun({ runId, epoch: 1 });
      }

      const zombiePausedBeforeFail = Promise.withResolvers<void>();
      const allowZombieFail = Promise.withResolvers<void>();
      const origMarkFailed = chatRepo.markRoundFailed.bind(chatRepo);
      const markFailedSpy = vi
        .spyOn(chatRepo, 'markRoundFailed')
        .mockImplementationOnce(async (params) => {
          zombiePausedBeforeFail.resolve();
          await allowZombieFail.promise;
          if (mode === 'oceanbase_simulated') {
            // Simulate OceanBaseChatRepository.markRoundFailed ignoring fenceRunId & generationGuard
            const { fenceRunId: _f, generationGuard: _g, ...obParams } = params;
            return origMarkFailed(obParams);
          }
          return origMarkFailed(params);
        });

      try {
        const zombiePromise = resolveZombieTimeoutRound({
          ...appScope(chatId),
          responseChatItemId: respId,
          shouldPersistChatRound: true,
          shouldFinalizePreparedRound: true,
          ...(runId ? { runId } : {})
        });

        await zombiePausedBeforeFail.promise;
        await finalizeRound(chatId, respId, `zombie-${mode}`, `zombie-committed-${mode}`);
        allowZombieFail.resolve();

        const recovery = await zombiePromise;
        expect(recovery).toMatchObject({
          status: 'committed',
          aiItem: expect.objectContaining({
            dataId: respId,
            value: [{ text: { content: `zombie-committed-${mode}` } }]
          })
        });
      } finally {
        markFailedSpy.mockRestore();
      }

      const { ai, chat } = await readAiRound(chatId, respId);
      expect(ai?.value).toEqual([{ text: { content: `zombie-committed-${mode}` } }]);
      expect(ai?.errorMsg).toBeUndefined();
      expect(chat?.metadata?.terminationStatus).toBeUndefined();
    }
  });

  it('Scenario 11a: handoff lease renew refreshes TTL on both shutdown handoff and stall recovery while rejecting mismatched token', async () => {
    const redis = getRedisRuntime().getCommandConnection();
    const expireShort = async (key: string, sec: number) => {
      await redis.pexpire(key, sec * 1000);
      expect(await redis.ttl(key)).toBeLessThanOrEqual(sec);
    };
    const enqueueSpy = vi.spyOn(workflowRealtimeMQService, 'enqueueRun').mockResolvedValue({
      id: 'job-renew-e2'
    } as Awaited<ReturnType<typeof workflowRealtimeMQService.enqueueRun>>);
    try {
      const shutRunId = `run-renew-shut-${createEntityId()}`;
      const shutKey = leaseKeyOf((await prepareRealtimeFixture(shutRunId)).chatId);
      mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
        await expireShort(shutKey, 5);
        triggerWorkflowShutdownStop();
        return { ...okWorkflowResult(''), assistantResponses: [], stopped: true };
      });
      await runJob('job-renew-shut-e1', shutRunId);
      resetWorkflowShutdownStop();
      expect(await redis.ttl(shutKey)).toBeGreaterThan(30);

      const stallRunId = `run-renew-stall-${createEntityId()}`;
      const { input, chatId } = await prepareRealtimeFixture(stallRunId);
      const stallKey = leaseKeyOf(chatId);
      await workflowRunStateStore.initRun({
        runId: stallRunId,
        epoch: 1,
        leaseExpectedValue: input.lease!.expectedValue
      });
      await expireShort(stallKey, 4);
      await runJob('job-renew-stall-e1', stallRunId, 1, 2);
      expect(await redis.ttl(stallKey)).toBeGreaterThan(30);

      await expireShort(stallKey, 3);
      expect(
        await renewChatGenerationLeaseByToken({ ...appScope(chatId), expectedValue: 'wrong' })
      ).toBe(false);
      expect(await redis.ttl(stallKey)).toBeLessThanOrEqual(3);
    } finally {
      enqueueSpy.mockRestore();
    }
  });

  it('Scenario 11b: /resume refuses empty resumeCompleted when lease is absent/expired while DB genFinalized=false and wf:run is scheduled/running', async () => {
    await resetWorkflowStreamMuxForTest();
    const runId = `run-resume-antifalse-${createEntityId()}`;
    const { chatId, responseChatItemId, prepared } = await prepareRealtimeFixture(runId);
    await planToE2(runId, 'shutdown');
    await prepared.releaseGenerationLease?.();
    expect(await leaseStatus(chatId)).toBe(ChatGenerateStatusEnum.done);

    const authSpy = vi.spyOn(chatAuthMod, 'authChatTargetCrud').mockResolvedValue({
      ...appScope(chatId),
      teamId,
      tmbId,
      uid: tmbId,
      isRoot: false,
      canWrite: true,
      authType: AuthUserTypeEnum.token,
      ...chatSourceResponseOptions[ChatSourceTypeEnum.app]
    } as Awaited<ReturnType<typeof chatAuthMod.authChatTargetCrud>>);

    const invokeResume = async (accept?: string) => {
      const socket = new Socket();
      const chunks: string[] = [];
      let jsonPayload: unknown;
      const req: NextApiRequest = Object.assign(new IncomingMessage(socket), {
        method: 'GET',
        query: { appId, chatId },
        headers: accept ? { accept } : {},
        cookies: {},
        body: undefined,
        env: {}
      });
      const rawRes = new ServerResponse(req);
      vi.spyOn(rawRes, 'write').mockImplementation((c) => {
        chunks.push(String(c));
        return true;
      });
      const reply = (data: unknown) => {
        jsonPayload = data;
        rawRes.end();
      };
      const self = (): NextApiResponse => res;
      const res: NextApiResponse = Object.assign(rawRes, {
        send: reply,
        json: reply,
        status: (code: number) => {
          rawRes.statusCode = code;
          return res;
        },
        redirect: self,
        setDraftMode: self,
        setPreviewData: self,
        clearPreviewData: self,
        revalidate: async () => undefined
      });
      try {
        await apiI18n({ req, res }, () => resumeHandler(req, res));
        return { statusCode: rawRes.statusCode, jsonPayload, body: chunks.join('') };
      } finally {
        rawRes.destroy();
        socket.destroy();
      }
    };

    const chatRepo = resolveRepoInstance(ChatRepoToken);
    const markAsReadSpy = vi.spyOn(chatRepo, 'markAsRead');
    const origFindGen = chatRepo.findGenerationStateBySourceChatId!.bind(chatRepo);
    const [liveChecked, pollDbErrSeen] = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>()
    ];
    let calls = 0;
    const findGenSpy = vi
      .spyOn(chatRepo, 'findGenerationStateBySourceChatId')
      .mockImplementation(async (p) => {
        if (++calls === 2) throw new Error('mongo initial non-sse err');
        if (calls === 3) {
          const state = await origFindGen(p);
          liveChecked.resolve();
          return state;
        }
        if (calls === 4) throw new Error('mongo initial sse err');
        if (calls === 5) {
          pollDbErrSeen.resolve();
          throw new Error('mongo poll err');
        }
        return origFindGen(p);
      });

    try {
      for (let i = 0; i < 2; i++) {
        const nonSse = await invokeResume();
        expect([nonSse.statusCode, markAsReadSpy.mock.calls.length]).toEqual([406, 0]);
        expect(nonSse.jsonPayload).toMatchObject({ code: 406, statusText: 'error' });
      }

      await new WorkflowStreamWriter({ runId, epoch: 1, batchIntervalMs: 0 }).emitStarted();
      const ssePromise = invokeResume('text/event-stream');
      await liveChecked.promise;
      const sseUncertainPromise = invokeResume('text/event-stream');
      await pollDbErrSeen.promise;
      expect(markAsReadSpy).not.toHaveBeenCalled();

      await workflowRunStateStore.activateScheduledEpoch({ runId, targetEpoch: 2 });
      const e2 = new WorkflowStreamWriter({ runId, epoch: 2, batchIntervalMs: 0 });
      await e2.emitStarted();
      e2.writeSse({
        event: SseResponseEventEnum.answer,
        data: JSON.stringify({ choices: [{ delta: { content: 'real-e2-answer' } }] }),
        immediate: true
      });
      await e2.flush();
      await finalizeRound(chatId, responseChatItemId, 'run phase2', 'real-e2-answer');
      await workflowRunStateStore.deleteStateIfEpochMatches({ runId, expectedEpoch: 2 });
      await e2.finish({ status: 'completed', doneEvent: SseResponseEventEnum.answer });

      const [{ body }, { body: uBody }] = await Promise.all([ssePromise, sseUncertainPromise]);
      const flags = (s: string) => [
        s.includes(`event: ${StreamResumeCompletedEvent}`),
        s.includes(`event: ${StreamResumeUnavailableEvent}`),
        s.includes('real-e2-answer'),
        s.includes('data: [DONE]')
      ];
      expect([flags(body), flags(uBody), markAsReadSpy.mock.calls.length]).toEqual([
        [false, false, true, true],
        [true, true, true, true],
        1
      ]);
    } finally {
      findGenSpy.mockRestore();
      markAsReadSpy.mockRestore();
      authSpy.mockRestore();
      await resetWorkflowStreamMuxForTest();
    }
  });

  it('Scenario 11c: entry Request A losing lease during prepare MUST NOT overwrite Request B active genRunId', async () => {
    const chatRepo = resolveRepoInstance(ChatRepoToken);
    const seedFinalized = async (cid: string) => {
      const s = await preRound(
        cid,
        `resp-0-${createEntityId()}`,
        't0',
        `run-0-${createEntityId()}`
      );
      await finalizeRound(cid, s.responseChatItemId, 't0', 'd0');
      await s.releaseGenerationLease?.();
    };
    const assertARejected = async (cid: string, respA: string, runB: string) => {
      const aCount = await connectionMongo.connection
        .collection('chatitems')
        .countDocuments({ chatId: cid, dataId: respA });
      expect([aCount, await chatRepo.findGenerationStateBySourceChatId?.(appScope(cid))]).toEqual([
        0,
        { genRunId: runB, genEpoch: 0, genFinalized: false }
      ]);
    };
    const assertBCommits = async (cid: string, runB: string, respB: string, ans: string) => {
      const claimed = await chatRepo.claimGenerationEpoch?.({
        data: { ...appScope(cid), genRunId: runB, genEpoch: 1 }
      });
      await finalizeRound(cid, respB, 'turn B', ans);
      const { ai, chat } = await readAiRound(cid, respB);
      expect([claimed, ai?.value, chat?.genRunId, chat?.genFinalized]).toEqual([
        true,
        [{ text: { content: ans } }],
        runB,
        true
      ]);
    };

    const origCas = chatRepo.compareAndSetPublishSource.bind(chatRepo);
    const origFind = chatRepo.findPublishSourceGuardBySourceChatId.bind(chatRepo);
    // Interleaving 0 (pause before CAS) & Interleaving 1 (pause before findPublishSourceGuardBySourceChatId)
    for (const pauseAt of ['before_cas', 'before_find'] as const) {
      const cid = `chat-preanchor-${pauseAt}-${createEntityId()}`;
      const [runA, runB, respA, respB] = ['rA', 'rB', 'iA', 'iB'].map(
        (p) => `${p}-${createEntityId()}`
      );
      await seedFinalized(cid);
      const [paused, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      let pausedOnce = false;
      const pauseGate = async () => {
        paused.resolve();
        await release.promise;
      };
      const spy =
        pauseAt === 'before_cas'
          ? vi.spyOn(chatRepo, 'compareAndSetPublishSource').mockImplementation(async (p) => {
              if (p.data.genRunId === runA) await pauseGate();
              return origCas(p);
            })
          : vi
              .spyOn(chatRepo, 'findPublishSourceGuardBySourceChatId')
              .mockImplementation(async (p) => {
                if (p.chatId === cid && !pausedOnce && (pausedOnce = true)) await pauseGate();
                return origFind(p);
              });
      let preparedB: Awaited<ReturnType<typeof preChatRound>> | undefined;
      try {
        const reqA = preRound(cid, respA, 'turn A', runA);
        await paused.promise;
        await getRedisRuntime().getCommandConnection().del(leaseKeyOf(cid));
        preparedB = await preRound(cid, respB, 'turn B', runB);
        release.resolve();
        await expect(reqA).rejects.toBe(ChatErrEnum.chatIsGenerating);
        await assertARejected(cid, respA, runB);
        await assertBCommits(cid, runB, respB, `answer-${pauseAt}`);
      } finally {
        spy.mockRestore();
        await preparedB?.releaseGenerationLease?.();
      }
    }

    // Interleaving 2: B 持租锚定后，A 遇 Redis 超时进入降级未确认态（Redis 持续报错或恢复显示 B）均拒覆且 B 正常提交
    const cidDeg = `chat-preanchor-degraded-${createEntityId()}`;
    const [runB2, respB2] = [`run-B2-${createEntityId()}`, `resp-B2-${createEntityId()}`];
    const preparedB2 = await preRound(cidDeg, respB2, 'turn B', runB2);
    try {
      for (const staysErrored of [true, false]) {
        const respA2 = `resp-A2-${createEntityId()}`;
        const acqSpy = vi
          .spyOn(ChatGenerationLeaseCache.prototype, 'tryAcquire')
          .mockRejectedValueOnce(new Error('timeout'));
        const tokSpy = staysErrored
          ? vi
              .spyOn(ChatGenerationLeaseCache.prototype, 'getTokens')
              .mockRejectedValueOnce(new Error('err'))
          : undefined;
        try {
          await expect(
            preRound(cidDeg, respA2, 'turn A', `run-A2-${createEntityId()}`)
          ).rejects.toBe(ChatErrEnum.chatIsGenerating);
          await assertARejected(cidDeg, respA2, runB2);
        } finally {
          acqSpy.mockRestore();
          tokSpy?.mockRestore();
        }
      }
      await assertBCommits(cidDeg, runB2, respB2, 'answer-degraded');
    } finally {
      await preparedB2.releaseGenerationLease?.();
    }
  });

  it('Scenario 11d: preserves runId-scoped stop signal on crash between dispatchWorkFlow return and DB commit, and cleans up after authoritative commit', async () => {
    const runId = `run-stop-defer-${createEntityId()}`;
    const { chatId, responseChatItemId } = await prepareRealtimeFixture(runId);
    const stopScope = { ...appScope(chatId), runId };

    // 0. Real dispatchWorkFlow preserves Redis stop key when deferStopSignalCleanup=true
    const { dispatchWorkFlow: realDispatch } = await vi.importActual<
      typeof import('@fastgpt/service/core/workflow/dispatch')
    >('@fastgpt/service/core/workflow/dispatch');
    await setAgentRuntimeStop(stopScope);
    const stopRes = await realDispatch({
      mode: 'chat',
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        name: 'A',
        teamId,
        tmbId
      },
      runningUserInfo: {
        username: 'u',
        teamName: 't',
        memberName: 'm',
        contact: '',
        teamId,
        tmbId
      },
      uid: tmbId,
      chatId,
      responseChatItemId,
      query: [],
      histories: [],
      variables: {},
      runtimeNodes: [],
      runtimeEdges: [],
      stream: false,
      maxFileAmount: 5,
      maxBytesPerFile: 1024 * 1024,
      nodeResponseWriteConfig: { persistToDb: false, retainInMemory: false },
      resourceContext: createWorkflowResourceContext({ resources: [], teamId }),
      usageId: 'usage-stop-defer-test',
      runId,
      deferStopSignalCleanup: true
    });
    expect([stopRes.stopped, stopRes.stoppedByUser, await shouldWorkflowStop(stopScope)]).toEqual([
      true,
      true,
      true
    ]);

    // 1. User Stop + 6225 crash before DB commit keeps stop signal intact for stall recovery
    const unknown6225 = new DbTransactionOutcomeUnknownError(new Error('6225 crash before commit'));
    let deferFlag: boolean | undefined;
    mocks.dispatchWorkFlow.mockImplementationOnce(
      async (p: Parameters<typeof DispatchWorkFlowFn>[0]) => {
        deferFlag = p.deferStopSignalCleanup;
        await setAgentRuntimeStop(stopScope);
        return {
          ...okWorkflowResult(''),
          assistantResponses: [],
          stopped: true,
          stoppedByUser: true
        };
      }
    );
    const crashSpy = vi.spyOn(saveChatMod, 'finalizeChatRound').mockRejectedValueOnce(unknown6225);
    try {
      await expect(runJob('job-stop-crash-e1', runId)).rejects.toBe(unknown6225);
    } finally {
      crashSpy.mockRestore();
    }
    expect([deferFlag, await shouldWorkflowStop(stopScope)]).toEqual([true, true]);

    // 2. Stall recovery sees preserved stop signal, settles reason='stop' without E2 enqueue, and cleans up stop key
    const enqueueSpy = vi.spyOn(workflowRealtimeMQService, 'enqueueRun');
    await runJob('job-stop-stall-e1', runId, 1, 2);
    expect([enqueueSpy.mock.calls.length, await shouldWorkflowStop(stopScope)]).toEqual([0, false]);
    expect((await readAiRound(chatId, responseChatItemId)).chat?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stop'
    });
    enqueueSpy.mockRestore();

    // 3. stepMemoContext.verifyEpochActive blocks stale memo writes once wf:run leaves running(epoch)
    const verifyRunId = `run-verify-active-${createEntityId()}`;
    await prepareRealtimeFixture(verifyRunId);
    mocks.dispatchWorkFlow.mockImplementationOnce(
      async (p: Parameters<typeof DispatchWorkFlowFn>[0]) => {
        const ok1 = await p.stepMemoContext!.saveMemo({
          memoKey: 'memo-active',
          payload: { data: { ok: 1 } }
        });
        await workflowRunStateStore.planRecovery({
          runId: verifyRunId,
          fromEpoch: 1,
          trigger: 'stall'
        });
        const ok2 = await p.stepMemoContext!.saveMemo({
          memoKey: 'memo-stale-blocked',
          payload: { data: { ok: 2 } }
        });
        expect([ok1, ok2]).toEqual([true, false]);
        return okWorkflowResult('done');
      }
    );
    await runJob('job-verify-active-e1', verifyRunId);
    expect(
      (await injectRepo(ChatStepMemoRepoToken).findByRunId({ runId: verifyRunId })).map(
        (m) => m.memoKey
      )
    ).toEqual(['memo-active']);
  });

  it('Scenario 11e: non-stream detail=true recovery backfills E1 memoized node details without old-epoch failed error pollution, and enforces 8 MiB wf:result guard', async () => {
    const runId = `run-nonstream-backfill-${createEntityId()}`;
    const nonStream = { stream: false, supportsStreamReset: false, apiVersion: 'v2' as const };
    const { chatId, responseChatItemId } = await prepareRealtimeFixture(runId, nonStream);
    const responseRepo = resolveRepoInstance(ChatItemResponseRepoToken);
    const wrap = (
      data: Parameters<typeof responseRepo.createMany>[0]['items'][number]['data']
    ) => ({
      teamId,
      ...appScope(chatId),
      chatItemDataId: responseChatItemId,
      data
    });

    await responseRepo.createMany({
      items: [
        wrap(nodeData('n1', FlowNodeTypeEnum.chatNode, { runId, runEpoch: 1, textOutput: 'e1' })),
        wrap(
          nodeData('n2', FlowNodeTypeEnum.httpRequest468, {
            runId,
            runEpoch: 1,
            errorText: 'E1 err'
          })
        )
      ]
    });
    await planToE2(runId);

    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      const e2N2 = nodeData('n2', FlowNodeTypeEnum.httpRequest468, {
        runId,
        runEpoch: 2,
        textOutput: 'e2-ok'
      });
      await responseRepo.createMany({ items: [wrap(e2N2)] });
      return { ...okWorkflowResult('non-stream recovered answer'), flatNodeResponses: [e2N2] };
    });

    await runJob('job-nonstream-e2', runId, 2);
    const res = await workflowRunPayloadStore.getResult(runId, 2);
    expect([res?.status, res?.finalError, res?.flowResponses?.length]).toEqual([
      'completed',
      undefined,
      2
    ]);
    expect(res?.flowResponses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'n1' }),
        expect.objectContaining({ id: 'n2' })
      ])
    );
    for (const item of (res?.flowResponses ?? []) as Array<Record<string, unknown>>) {
      expect(['runId' in item, 'runEpoch' in item, item.errorText]).toEqual([
        false,
        false,
        undefined
      ]);
    }

    // >8 MiB flowResponses size guard omits flowResponses cleanly instead of throwing setResult
    const bigRunId = `run-nonstream-oversize-${createEntityId()}`;
    const { responseChatItemId: bigRespId } = await prepareRealtimeFixture(bigRunId, nonStream);
    await planToE2(bigRunId);
    const hugeSpy = vi.spyOn(responseRepo, 'listByChatItemDataIds').mockResolvedValueOnce([
      {
        _id: createEntityId(),
        chatItemDataId: bigRespId,
        data: nodeData('huge', FlowNodeTypeEnum.code, {
          textOutput: 'z'.repeat(WORKFLOW_RUN_RESULT_MAX_BYTES + 1024)
        })
      }
    ]);
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      ...okWorkflowResult('oversize ok'),
      flatNodeResponses: []
    });
    try {
      await runJob('job-nonstream-big-e2', bigRunId, 2);
    } finally {
      hugeSpy.mockRestore();
    }
    const bigRes = await workflowRunPayloadStore.getResult(bigRunId, 2);
    expect([bigRes?.status, bigRes?.flowResponses]).toEqual(['completed', undefined]);
  });

  it('Scenario 11f: preChatRound preserves Redis lease (handoff) on 6225 DbTransactionOutcomeUnknownError and skillDebug strips runId/runEpoch from SSE', async () => {
    const chatId = `chat-prepare-6225-${createEntityId()}`;
    const cause6225 = Object.assign(new Error('Transaction result is unknown'), { errno: 6225 });
    const unknown6225 = new DbTransactionOutcomeUnknownError(cause6225);
    const createManySpy = vi
      .spyOn(resolveRepoInstance(ChatItemRepoToken), 'createMany')
      .mockRejectedValueOnce(unknown6225);
    try {
      const caught = await preRound(chatId, `resp-6225-${createEntityId()}`, '6225').catch(
        (e: unknown) => e
      );
      expect([
        caught,
        (caught as DbTransactionOutcomeUnknownError).cause,
        await leaseStatus(chatId)
      ]).toEqual([unknown6225, cause6225, ChatGenerateStatusEnum.generating]);
    } finally {
      createManySpy.mockRestore();
      await getRedisRuntime().getCommandConnection().del(leaseKeyOf(chatId));
    }

    const skillRunId = `run-skill-strip-${createEntityId()}`;
    const { input: appBase, prepared: skillPrep } = await prepareRealtimeFixture(skillRunId);
    await skillPrep.releaseGenerationLease?.();
    const nodeSseItems: Array<Record<string, unknown>> = [];
    const skillWriter = new WorkflowStreamWriter({
      runId: skillRunId,
      epoch: 2,
      onLocalFrame: ({ kind, payload }) => {
        if (kind !== 'sse' || !payload || typeof payload !== 'object' || !('items' in payload))
          return;
        for (const it of Array.isArray(payload.items) ? payload.items : []) {
          if (it?.event === SseResponseEventEnum.flowNodeResponse && typeof it.data === 'string') {
            nodeSseItems.push(JSON.parse(it.data));
          }
        }
      }
    });
    const modelAuthMod = await import('@fastgpt/service/support/permission/model/auth');
    const authModelSpy = vi.spyOn(modelAuthMod, 'assertAuthModels').mockResolvedValueOnce({
      handle: createModelHandle({
        models: [],
        configuredDefaultModelIds: {},
        revision: 1,
        version: '1'
      }),
      models: []
    });
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      ...okWorkflowResult('skill ok'),
      flatNodeResponses: [
        nodeData('skill-node-1', FlowNodeTypeEnum.agent, {
          runId: skillRunId,
          runEpoch: 2,
          totalPoints: 5,
          childrenResponses: [
            nodeData('skill-child-1', FlowNodeTypeEnum.tool, {
              parentId: 'skill-node-1',
              runId: skillRunId,
              runEpoch: 2
            })
          ]
        })
      ]
    });
    try {
      await executeSkillDebugRealtimeRun({
        input: {
          ...appBase,
          lease: undefined,
          kind: 'skillDebug',
          epoch: 2,
          chatId: 'NO_RECORD_HISTORIES',
          shouldPersistChatRound: false,
          shouldFinalizePreparedRound: false,
          skillId: createEntityId(),
          skillName: 'DemoSkill',
          modelId: 'gpt-4o-mini',
          systemPrompt: '',
          isRoot: true
        },
        writer: skillWriter,
        setResult: vi.fn(async () => {}),
        isLocalExecution: true
      });
    } finally {
      authModelSpy.mockRestore();
    }

    expect(nodeSseItems).toHaveLength(1);
    expect(nodeSseItems[0]).toMatchObject({ id: 'skill-node-1', totalPoints: 5 });
    const child = (nodeSseItems[0].childrenResponses as Array<Record<string, unknown>>)[0];
    expect([
      'runId' in nodeSseItems[0],
      'runEpoch' in nodeSseItems[0],
      'runId' in child,
      'runEpoch' in child
    ]).toEqual([false, false, false, false]);
  });

  it('Scenario 11g: resolveZombieTimeoutRound DB generationGuard (0/1 settle, 2 rejects)', async () => {
    const chatRepo = injectRepo(ChatRepoToken);
    const cfg = { shouldPersistChatRound: true, shouldFinalizePreparedRound: true, epoch: 1 };
    for (const ep of [0, 1, 2] as const) {
      const [id, ok] = [createEntityId(), ep < 2];
      const [cid, r, runId] = [`c-${id}`, `r-${id}`, `u-${id}`];
      const s = appScope(cid);
      await (await preRound(cid, r, 'z', runId)).releaseGenerationLease?.();
      const data = { ...s, genRunId: runId, genEpoch: ep };
      if (ep > 0) await chatRepo.claimGenerationEpoch?.({ data });
      await workflowRunStateStore.initRun({ runId, epoch: 1 });
      const res = await resolveZombieTimeoutRound({ ...s, ...cfg, responseChatItemId: r, runId });
      const { ai, chat } = await readAiRound(cid, r);
      const got = [res.status, Boolean(ai?.errorMsg), chat?.genEpoch, chat?.genFinalized];
      expect(got).toEqual([ok ? 'failed' : 'unknown', ok, ep, ok]);
    }
  });

  it('Scenario 11h (#5065979944/#5066290244): appChat/appTest shutdown preserves cold checkpoint [A,B], fresh partial text (no dead card), and channel usage while user stop deletes checkpoint', async () => {
    const ckptRepo = injectRepo(ChatCheckpointRepoToken);
    const chatItems = connectionMongo.connection.collection('chatitems');
    const enqueueSpy = vi.spyOn(workflowRealtimeMQService, 'enqueueRun');
    const outLinkUsageSpy = vi.spyOn(outLinkToolsMod, 'addOutLinkUsage').mockResolvedValue();
    const pushRemoteSpy = vi.spyOn(outLinkToolsMod, 'pushResult2Remote').mockResolvedValue();
    const apiKeyUsageSpy = vi.spyOn(openApiToolsMod, 'updateApiKeyUsageById').mockResolvedValue();
    const { input: tpl, prepared: tplPrep } = await prepareRealtimeFixture(`t-${createEntityId()}`);
    await tplPrep.releaseGenerationLease?.();
    const mk = (id: string) => ({
      interruptId: id,
      scopePath: `root/${id}`,
      priority: 1 as const,
      rootEntryNodeId: id,
      sourceNodeId: id,
      prompt: { type: 'userSelect' as const, params: { description: id, userSelectOptions: [] } }
    });
    const [entryA, entryB] = [mk('int-a'), mk('int-b')];
    const cards = [entryA, entryB].map((e) => ({
      interactive: { ...e.prompt, interruptId: e.interruptId, status: 'pending' }
    }));
    const submitInt = (
      kind: 'appChat' | 'appTest',
      q: { cid: string; aiId: string; id: string; runId: string }
    ) =>
      preChatRound({
        ...appScope(q.cid),
        teamId,
        tmbId,
        source: kind === 'appTest' ? ChatSourceEnum.test : ChatSourceEnum.online,
        userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'Yes' } }] },
        responseChatItemId: q.aiId,
        resolveInteractiveCheckpoint: true,
        interruptId: q.id,
        interruptAnswers: [{ interruptId: q.id, payload: 'Yes' }],
        runId: q.runId
      });
    const tExtra = {
      kind: 'appTest' as const,
      appName: 'P2',
      isRoot: true,
      nodes: [],
      edges: [],
      chatConfig: {},
      resources: [],
      appSandboxEnabled: false
    };
    const cardBOf = (v: unknown): string | undefined =>
      Array.isArray(v)
        ? v.find((i) => i?.interactive?.interruptId === 'int-b')?.interactive?.status
        : undefined;

    for (const kind of ['appChat', 'appTest'] as const) {
      for (const mode of ['shutdown', 'user_stop', 'stall', 'fresh', 'query_shutdown'] as const) {
        enqueueSpy.mockClear();
        outLinkUsageSpy.mockClear();
        pushRemoteSpy.mockClear();
        apiKeyUsageSpy.mockClear();
        const tag = `${kind}-${mode}-${createEntityId()}`;
        const [cid, aiId, runId] = [`c-${tag}`, `ai-${tag}`, `r-${tag}`];
        const [fresh, stall, queryMode] = [
          mode === 'fresh',
          mode === 'stall',
          mode === 'query_shutdown'
        ];
        const oldAiId = `old-${aiId}`;
        const scope = { teamId, appVersionId: versionId, ...appScope(cid), aiChatItemDataId: aiId };
        const fileKey = `chat/${ChatSourceTypeEnum.app}/${appId}/${tmbId}/${cid}/doc.pdf`;
        const formFile = {
          type: FlowNodeInputTypeEnum.fileSelect,
          key: 'f',
          label: 'f',
          value: [{ type: 'file', name: 'doc.pdf', key: fileKey, url: '' }]
        };
        const submittedFileCard = {
          interactive: {
            type: 'userInput' as const,
            interruptId: 'int-file-sub',
            status: 'submitted' as const,
            params: { description: 'u', submitted: true, inputForm: [formFile] }
          }
        };
        const hiddenTool = {
          id: 'tc-hidden',
          toolName: 'internal',
          toolAvatar: '',
          functionName: 'internal',
          params: '{}',
          response: 'ok',
          hideInUI: true
        };
        const askWithHiddenTool = {
          modelResponseId: 'm-ask',
          toolCallIds: ['tc-hidden', 'tc-ask'],
          tools: [hiddenTool],
          interactive: {
            type: 'agentAsk' as const,
            interruptId: 'int-ask-pending',
            status: 'pending' as const,
            params: { toolCallId: 'tc-ask', questions: [] }
          }
        };
        let prep: Awaited<ReturnType<typeof preChatRound>>;
        if (fresh) {
          prep = await preRound(cid, aiId, 'hello', runId);
          await injectRepo(S3TtlRepoToken).create({
            bucketName: S3Buckets.private,
            minioKey: fileKey,
            expiredTime: new Date(Date.now() + 60 * 60 * 1000)
          });
        } else if (queryMode) {
          const opts = [
            { summary: 'A', value: 'A' },
            { summary: 'B', value: 'B' }
          ];
          const args = JSON.stringify({
            reason: 'Confirm',
            blockerType: 'user_choice',
            questions: [{ question: 'Pick?', options: opts }]
          });
          const askEntry = {
            interruptId: 'int-ask-q',
            scopePath: 'root/ask',
            priority: 1 as const,
            rootEntryNodeId: 'ask',
            sourceNodeId: 'ask',
            prompt: { type: 'agentAsk' as const, params: { toolCallId: 'tc-q', arguments: args } }
          };
          await (await preRound(cid, oldAiId, 'q0', `s-${tag}`)).releaseGenerationLease?.();
          const askCard = {
            interactive: { ...askEntry.prompt, interruptId: 'int-ask-q', status: 'pending' }
          };
          const f = { chatId: cid, dataId: oldAiId, obj: ChatRoleEnum.AI };
          await chatItems.updateOne(f, { $set: { value: [askCard] } });
          const d = {
            ...scope,
            aiChatItemDataId: oldAiId,
            scopes: {},
            pendingInterrupts: [askEntry]
          };
          await ckptRepo.upsertByChat({ data: d });
          prep = await preChatRound({
            ...appScope(cid),
            teamId,
            tmbId,
            source: kind === 'appTest' ? ChatSourceEnum.test : ChatSourceEnum.online,
            userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'my answer' } }] },
            responseChatItemId: aiId,
            resolveInteractiveCheckpoint: true,
            interruptId: 'int-ask-q',
            runId
          });
          expect([Boolean(prep.activeCheckpoint), prep.shouldFinalizePreparedRound]).toEqual([
            true,
            true
          ]);
        } else {
          await (await preRound(cid, aiId, 'i', `s-${tag}`)).releaseGenerationLease?.();
          const filter = { chatId: cid, dataId: aiId, obj: ChatRoleEnum.AI };
          await chatItems.updateOne(filter, { $set: { value: cards } });
          await ckptRepo.upsertByChat({
            data: { ...scope, scopes: {}, pendingInterrupts: [entryA, entryB] }
          });
          prep = await submitInt(kind, { cid, aiId, id: 'int-a', runId });
        }
        if (!stall) {
          mocks.dispatchWorkFlow.mockImplementationOnce(async (p) => {
            if (fresh || queryMode) await p.hotInterruptController?.registerActiveInterrupt(entryA);
            if (mode !== 'user_stop') triggerWorkflowShutdownStop();
            const assistantResponses = fresh
              ? [
                  { text: { content: 'approved partial' } },
                  { text: { content: '' } },
                  { modelResponseId: 'm-empty' },
                  cards[0],
                  submittedFileCard,
                  askWithHiddenTool
                ]
              : queryMode
                ? [{ text: { content: 'approved query partial' } }, cards[0]]
                : [{ text: { content: 'ignore cold' } }];
            return {
              ...okWorkflowResult(''),
              assistantResponses,
              flowUsages: [{ totalPoints: 7 }],
              stopped: true,
              stoppedByUser: mode === 'user_stop'
            };
          });
        }
        prep.handoffGenerationLease?.();
        const lv = prep.getGenerationLeaseValue!();
        const tracksUsage = kind === 'appChat' && (fresh || mode === 'shutdown' || queryMode);
        const channel = tracksUsage ? { shareId: `sh-${tag}`, apiKeyId: `ak-${tag}` } : {};
        const base = {
          ...tpl,
          ...channel,
          runId,
          chatId: cid,
          responseChatItemId: aiId,
          shouldFinalizePreparedRound: prep.shouldFinalizePreparedRound,
          chatEpochArmed: prep.chatEpochArmed ?? true,
          lease: { ...appScope(cid), expectedValue: lv, recovery: { responseChatItemId: aiId } },
          activeCheckpoint: prep.activeCheckpoint,
          answeringInterrupt: prep.answeringInterrupt,
          answeringInterrupts: prep.answeringInterrupts
        };
        await workflowRunPayloadStore.setInput(kind === 'appTest' ? { ...base, ...tExtra } : base);
        if (stall) {
          await workflowRunStateStore.initRun({ runId, epoch: 1, leaseExpectedValue: lv });
          const init = {
            ...scope,
            runId,
            initialActiveEntries: [entryB],
            initialConsumedIds: ['int-a']
          };
          await ckptRepo.initActiveRun?.(init);
          await markWorkflowRunNonReplayable(runId, 1);
        }
        const job = {
          id: `j-${runId}`,
          attemptsStarted: stall ? 2 : 1,
          data: { runId, epoch: 1, kind }
        };
        await processWorkflowRealtimeJob(job);
        resetWorkflowShutdownStop();

        const ckpt = await ckptRepo.findByChat({ ...appScope(cid), teamId });
        const { ai, chat } = await readAiRound(cid, aiId);
        expect([enqueueSpy.mock.calls.length, chat?.genFinalized]).toEqual([0, true]);
        if (fresh) {
          const [ls, pendingTtl] = await Promise.all([
            leaseStatus(cid),
            injectRepo(S3TtlRepoToken).findPendingKeys({
              bucketName: S3Buckets.private,
              keys: [fileKey]
            })
          ]);
          expect([Boolean(ai?.errorMsg), ai?.value, ckpt, ls, pendingTtl]).toEqual([
            true,
            [
              { text: { content: 'approved partial' } },
              submittedFileCard,
              {
                modelResponseId: 'm-ask',
                toolCallIds: ['tc-hidden'],
                tools: [hiddenTool],
                hideInUI: true
              }
            ],
            null,
            ChatGenerateStatusEnum.done,
            []
          ]);
        } else if (queryMode) {
          const { ai: oldAi } = await readAiRound(cid, oldAiId);
          const oldStatus = Array.isArray(oldAi?.value)
            ? oldAi.value[0]?.interactive?.status
            : undefined;
          expect([
            oldStatus,
            ckpt,
            Boolean(ai?.errorMsg),
            ai?.value,
            chat?.metadata?.terminationReason
          ]).toEqual([
            'submitted',
            null,
            true,
            [{ text: { content: 'approved query partial' } }],
            'shutdown'
          ]);
        } else if (mode === 'user_stop') {
          expect([ckpt, cardBOf(ai?.value)]).toEqual([null, 'expired']);
          const retry = { cid, aiId, id: 'int-b', runId: `rb-${tag}` };
          await expect(submitInt(kind, retry)).rejects.toThrow(ChatErrEnum.chatInterruptExpired);
        } else {
          const ids = ckpt?.pendingInterrupts.map((e) => e.interruptId);
          expect([ckpt?.activeRun, ids, cardBOf(ai?.value)]).toEqual([
            undefined,
            ['int-a', 'int-b'],
            'pending'
          ]);
          if (mode === 'shutdown') {
            const rq = { runId, epoch: 1, start: '-', end: '+', count: 20 };
            const term = (await workflowStreamStore.rangeEntries(rq)).find(
              (f) => f.kind === 'terminal'
            );
            expect(term?.kind === 'terminal' ? term.payload.status : undefined).toBe('error');
          }
          const retryB = await submitInt(kind, { cid, aiId, id: 'int-b', runId: `rb-${tag}` });
          expect(retryB.answeringInterrupt?.interruptId).toBe('int-b');
          await retryB.releaseGenerationLease?.();
        }
        if (tracksUsage) {
          expect(outLinkUsageSpy).toHaveBeenCalledTimes(1);
          expect(outLinkUsageSpy).toHaveBeenCalledWith({ shareId: `sh-${tag}`, totalPoints: 7 });
          expect(apiKeyUsageSpy).toHaveBeenCalledTimes(1);
          expect(apiKeyUsageSpy).toHaveBeenCalledWith({ apiKeyId: `ak-${tag}`, totalPoints: 7 });
          expect(pushRemoteSpy).not.toHaveBeenCalled();
        }
      }
    }
  });
});
