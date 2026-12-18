import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { ChatItemRepoToken } from '@fastgpt/dal/db/repos/chatItem/repo';
import { workflowRealtimeMQService } from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import { workflowRunGateStore } from '@fastgpt/dal/redis/workflow/runGate';
import {
  workflowRunPayloadStore,
  type WorkflowAppChatRunInput
} from '@fastgpt/dal/redis/workflow/runPayload';
import { workflowStreamStore } from '@fastgpt/dal/redis/workflow/stream';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  ChatGenerateStatusEnum,
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { AuthUserTypeEnum } from '@fastgpt/global/support/permission/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import {
  resetWorkflowShutdownStop,
  triggerWorkflowShutdownStop
} from '@fastgpt/service/common/system/abort';
import * as generationLeaseMod from '@fastgpt/service/core/chat/generationLease';
import {
  getChatGenerationLeaseState,
  tryStartChatGenerationLease
} from '@fastgpt/service/core/chat/generationLease';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { WorkflowStreamWriter } from '@fastgpt/service/core/workflow/stream/writer';
import { APP_COLLECTION_NAME, deleteAppDocs } from '@test/utils/appFixture';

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

describe('Workflow BullMQ Phase 2 unified handoff & hard-crash stall recovery (Scenarios 5 & 6)', () => {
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
      connectionMongo.connection.collection('chatitems').deleteMany({})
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

  const prepareRealtimeFixture = async (runId: string, options?: { stream?: boolean }) => {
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
      enqueuedAt: Date.now(),
      shouldPersistChatRound: true,
      shouldFinalizePreparedRound: true,
      chatEpochArmed: true,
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
      apiVersion: 'v2',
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

  it('Scenario 5a: hands off cleanly on shutdown drain timeout before visible stream and completes seamlessly in epoch 2 reusing usageId', async () => {
    const runId = `run-handoff-${createEntityId()}`;
    const { chatId, responseChatItemId } = await prepareRealtimeFixture(runId);

    const enqueueSpy = vi
      .spyOn(workflowRealtimeMQService, 'enqueueRun')
      .mockResolvedValue({ id: 'job-e2' } as Awaited<
        ReturnType<typeof workflowRealtimeMQService.enqueueRun>
      >);

    const observedUsageIds: Array<string | undefined> = [];
    const observedEpochs: number[] = [];

    // Epoch 1: 记录 usageId 后收到优雅停机信号（未吐可见流且无在途外部写）→ 触发主动交接而非落 interrupted
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedEpochs.push(params.stepMemoContext.epoch);
      observedUsageIds.push(params.usageId);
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

    await processWorkflowRealtimeJob({
      id: 'job-e1',
      data: { runId, epoch: 1, kind: 'appChat' }
    });

    // 校验已交接给 epoch 2：入队 epoch=2、租约未释放、DB 未被落 interrupted、wf:input 与 wf:gate 保留
    expect(enqueueSpy).toHaveBeenCalledWith({ runId, epoch: 2, kind: 'appChat' });
    const leaseMidHandoff = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId
    });
    expect(leaseMidHandoff.status).toBe(ChatGenerateStatusEnum.generating);
    const gateMid = await workflowRunGateStore.getGate(runId);
    expect(gateMid?.handoffRequested).toBe(true);
    expect(gateMid?.usageId).toBe('usage-shared-1');
    expect(await workflowRunPayloadStore.getInput(runId)).toBeDefined();

    // 重置本机停机信号模拟健康 Pod B 接力消费 epoch=2
    resetWorkflowShutdownStop();
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observedEpochs.push(params.stepMemoContext.epoch);
      observedUsageIds.push(params.usageId);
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

    // 终态落盘成功、租约释放、Redis 载荷与闸门清理完毕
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

    const leaseAfter = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId
    });
    expect(leaseAfter.status).toBe(ChatGenerateStatusEnum.done);
    expect(await workflowRunGateStore.getGate(runId)).toBeUndefined();
    expect(await workflowRunPayloadStore.getInput(runId)).toBeUndefined();
  });

  it('Scenario 5b: auto-resumes on hard-crash stall redelivery (maxStalledCount=1) even after lease expiry when both gates are clean', async () => {
    const runId = `run-stall-resume-${createEntityId()}`;
    const { input, chatId, responseChatItemId, prepared } = await prepareRealtimeFixture(runId);

    // 模拟 Pod A 硬崩：已初始化 wf:gate（epoch=1，双闸门干净，已记 usageId），并已推进 chats.genEpoch=1，
    // 随后 Pod A 进程死亡导致租约 TTL 过期（此处显式释放模拟过期）。
    await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      leaseExpectedValue: input.lease!.expectedValue,
      usageId: 'usage-stall-1'
    });
    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 1
      }
    });
    await prepared.releaseGenerationLease?.();

    const received: { epoch?: number; usageId?: string } = {};
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      received.epoch = params.stepMemoContext.epoch;
      received.usageId = params.usageId;
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: 'recovered after hard crash' } }],
        newVariables: {},
        durationSeconds: 0.4,
        stopped: false,
        usageId: params.usageId
      };
    });

    // BullMQ 判 stall 后以原 job.data (epoch=1) + attemptsStarted=2 重投给健康 Pod B
    await processWorkflowRealtimeJob({
      id: 'job-stall-1',
      attemptsStarted: 2,
      data: { runId, epoch: 1, kind: 'appChat' }
    });

    expect(received).toEqual({ epoch: 2, usageId: 'usage-stall-1' });
    const aiItem = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['value', 'errorMsg']
    });
    expect(aiItem?.value).toEqual([{ text: { content: 'recovered after hard crash' } }]);
    expect(aiItem?.errorMsg ?? '').toBe('');
  });

  it('Scenario 6a: intercepts hard-crash stall after visible stream emission, preserves approved partial text, commits interrupted CAS, releases lease, and emits terminal unlock frame', async () => {
    const runId = `run-redline-stream-${createEntityId()}`;
    const { input, chatId, responseChatItemId } = await prepareRealtimeFixture(runId);

    // 模拟 Pod A 在 epoch=1 已写出 50 字可见回答流帧（先置位 hasEmittedVisibleStream=1）随后硬崩
    await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      leaseExpectedValue: input.lease!.expectedValue
    });
    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 1
      }
    });
    const podAWriter = new WorkflowStreamWriter({
      runId,
      epoch: 1,
      batchIntervalMs: 0,
      onBeforeFirstVisibleStreamWrite: async () => {
        await workflowRunGateStore.markVisibleStreamEmitted({ runId, epoch: 1 });
      }
    });
    await podAWriter.emitStarted();
    podAWriter.writeSse({
      event: SseResponseEventEnum.answer,
      data: JSON.stringify({
        choices: [{ delta: { content: '已过审前50字内容保留在流中' }, finish_reason: null }]
      })
    });
    await podAWriter.fence();
    podAWriter.dispose(); // 模拟 SIGKILL 未写终止帧

    // Pod B 收到 stall 重投
    await processWorkflowRealtimeJob({
      id: 'job-redline-stream',
      attemptsStarted: 2,
      data: { runId, epoch: 1, kind: 'appChat' }
    });

    // 严禁重跑工作流拼字
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    // 校验 DB 落盘 interrupted 且保留了已过审半截文本与 genFinalized=true 高水位（防止同轮旧代次复活）
    const chatDoc = await connectionMongo.connection.collection('chats').findOne({ chatId });
    expect(chatDoc?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });
    expect(chatDoc?.genRunId).toBe(runId);
    expect(chatDoc?.genEpoch).toBe(2);
    expect(chatDoc?.genFinalized).toBe(true);

    const aiItem = await injectRepo(ChatItemRepoToken).findByDataId({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      dataId: responseChatItemId,
      obj: ChatRoleEnum.AI,
      fields: ['value', 'errorMsg']
    });
    expect(aiItem?.value).toEqual([{ text: { content: '已过审前50字内容保留在流中' } }]);
    expect(aiItem?.errorMsg).toBeTruthy();

    // 校验租约已释放，且 wf:stream:{runId}:2 写入终止 error 帧立刻解锁前端
    const leaseState = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId
    });
    expect(leaseState.status).toBe(ChatGenerateStatusEnum.done);

    const epoch2Frames = await workflowStreamStore.rangeEntries({
      runId,
      epoch: 2,
      start: '-',
      end: '+',
      count: 20
    });
    expect(epoch2Frames.some((f) => f.kind === 'terminal' && f.payload.status === 'error')).toBe(
      true
    );
  });

  it('Scenario 6b: intercepts hard-crash stall during in-flight non-idempotent write / stateful sandbox loop without replaying', async () => {
    const runId = `run-redline-write-${createEntityId()}`;
    const { input, chatId } = await prepareRealtimeFixture(runId);

    // 模拟 Pod A 进入 httpRequest468 / agent 沙箱循环前置位 inFlightWriteCount=1 后硬崩
    await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      leaseExpectedValue: input.lease!.expectedValue
    });
    await workflowRunGateStore.enterNonIdempotentWrite({ runId, epoch: 1 });
    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 1
      }
    });

    await processWorkflowRealtimeJob({
      id: 'job-redline-write',
      attemptsStarted: 2,
      data: { runId, epoch: 1, kind: 'appChat' }
    });

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();

    const chatDoc = await connectionMongo.connection.collection('chats').findOne({ chatId });
    expect(chatDoc?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });

    const leaseState = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId
    });
    expect(leaseState.status).toBe(ChatGenerateStatusEnum.done);

    const epoch2Frames = await workflowStreamStore.rangeEntries({
      runId,
      epoch: 2,
      start: '-',
      end: '+',
      count: 20
    });
    expect(epoch2Frames.some((f) => f.kind === 'terminal' && f.payload.status === 'error')).toBe(
      true
    );
  });

  it('refuses to hijack another run lease when redline takeover arrives after user started a brand new turn', async () => {
    const runId = `run-hijack-guard-${createEntityId()}`;
    const { chatId, prepared } = await prepareRealtimeFixture(runId);
    await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      leaseExpectedValue: prepared.getGenerationLeaseValue!()
    });
    await workflowRunGateStore.enterNonIdempotentWrite({ runId, epoch: 1 });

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
        data: { runId, epoch: 1, kind: 'appChat' }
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

  it('recovers workflowAsync scheduleTrigger on stall reusing (chatId, responseChatItemId, usageId) and blocks in-flight write redline', async () => {
    const slotTime = Date.now();
    const runId = buildScheduledTriggerRunId({ appId, slotTime });
    const chatId = `sched-chat-${createEntityId()}`;
    const responseChatItemId = `sched-resp-${createEntityId()}`;

    const userContent: {
      obj: ChatRoleEnum.Human;
      value: Array<{ text: { content: string } }>;
      dataId?: string;
    } = {
      obj: ChatRoleEnum.Human,
      value: [{ text: { content: 'daily job' } }]
    };
    await preChatRound({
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
    }).then((r) => r.releaseGenerationLease?.());

    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        genRunId: runId,
        genEpoch: 1
      }
    });
    await workflowRunGateStore.initGate({
      runId,
      epoch: 1,
      usageId: 'usage-sched-reused',
      chatId,
      responseChatItemId,
      humanDataId: userContent.dataId!
    });

    const observed: { usageId?: string; chatId?: string; epoch?: number } = {};
    mocks.dispatchWorkFlow.mockImplementationOnce(async (params: any) => {
      observed.usageId = params.usageId;
      observed.chatId = params.chatId;
      observed.epoch = params.stepMemoContext?.epoch;
      return {
        assistantResponses: [{ text: { content: 'sched recovered' } }],
        durationSeconds: 0.5,
        stopped: false
      };
    });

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

    expect(observed).toEqual({
      usageId: 'usage-sched-reused',
      chatId,
      epoch: 2
    });
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();

    // 测试定时任务命中在途外部写红线：绝不重跑，CAS 落盘 interrupted
    const slotTimeRedline = slotTime + 60_000;
    const redlineRunId = buildScheduledTriggerRunId({ appId, slotTime: slotTimeRedline });
    const redlineChatId = `sched-redline-${createEntityId()}`;
    const redlineRespId = `sched-redline-resp-${createEntityId()}`;
    await preChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: redlineChatId,
      teamId,
      tmbId,
      source: ChatSourceEnum.cronJob,
      userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'daily job' } }] },
      responseChatItemId: redlineRespId,
      resolveInteractiveCheckpoint: false,
      runId: redlineRunId
    }).then((r) => r.releaseGenerationLease?.());
    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: redlineChatId,
        genRunId: redlineRunId,
        genEpoch: 1
      }
    });
    await workflowRunGateStore.initGate({
      runId: redlineRunId,
      epoch: 1,
      usageId: 'usage-sched-2',
      chatId: redlineChatId,
      responseChatItemId: redlineRespId
    });
    await workflowRunGateStore.enterNonIdempotentWrite({ runId: redlineRunId, epoch: 1 });

    mocks.dispatchWorkFlow.mockClear();
    await processWorkflowAsyncJob({
      id: `workflow-schedule-${appId}-${slotTimeRedline}`,
      attemptsStarted: 2,
      data: {
        kind: 'scheduleTrigger',
        appId,
        slotTime: slotTimeRedline,
        publishedVersionId: versionId
      }
    });

    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    const redlineChat = await connectionMongo.connection
      .collection('chats')
      .findOne({ chatId: redlineChatId });
    expect(redlineChat?.metadata).toMatchObject({
      terminationStatus: 'interrupted',
      terminationReason: 'stall'
    });
  });

  it('Scenario 8: rejects late stalled epoch=1 after epoch=2 takeover (stale_epoch) and never hands off user-initiated stop during shutdown', async () => {
    // 8a. epoch=2 已成功接管后，迟到的 job(epoch=1, attemptsStarted=2) 必须命中 stale_epoch 静默退出，绝不抢租约或中断 epoch=2
    const staleRunId = `run-late-stall-${createEntityId()}`;
    const { input: staleInput, chatId: staleChatId } = await prepareRealtimeFixture(staleRunId);
    await workflowRunGateStore.initGate({
      runId: staleRunId,
      epoch: 1,
      leaseExpectedValue: staleInput.lease!.expectedValue
    });
    const epoch2Takeover = await workflowRunGateStore.claimTakeoverEpoch({
      runId: staleRunId,
      expectedFromEpoch: 1,
      targetEpoch: 2
    });
    expect(epoch2Takeover.decision).toBe('resume');

    mocks.dispatchWorkFlow.mockClear();
    await processWorkflowRealtimeJob({
      id: 'job-stale-e1',
      attemptsStarted: 2,
      data: { runId: staleRunId, epoch: 1, kind: 'appChat' }
    });
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    const gateAfterStale = await workflowRunGateStore.getGate(staleRunId);
    expect(gateAfterStale?.epoch).toBe(2);
    expect(gateAfterStale?.terminalSealed).not.toBe(true);
    const leaseAfterStale = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: staleChatId
    });
    expect(leaseAfterStale.status).toBe(ChatGenerateStatusEnum.generating);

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

    await processWorkflowRealtimeJob({
      id: 'job-user-stop',
      data: { runId: userStopRunId, epoch: 1, kind: 'appChat' }
    });

    expect(enqueueSpy).not.toHaveBeenCalled();
    const stopLease = await getChatGenerationLeaseState({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: stopChatId
    });
    expect(stopLease.status).toBe(ChatGenerateStatusEnum.done);
    expect(await workflowRunGateStore.getGate(userStopRunId)).toBeUndefined();
  });

  it('Scenario 9: blocks zombie epoch=1 from overwriting epoch=2 result/gate, yields on indeterminate handoff ACK, and aborts superseded scheduled run', async () => {
    // 9a. 旧僵尸 epoch=1 在 epoch=2 接管后才返回：claimTerminalIfEpochMatches 拒绝，不覆写 epoch=2 结果也不删其闸门/输入
    const zombieRunId = `run-zombie-e1-${createEntityId()}`;
    await prepareRealtimeFixture(zombieRunId, { stream: false });
    const epoch1Entered = Promise.withResolvers<void>();
    const epoch1Blocked = Promise.withResolvers<void>();
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      epoch1Entered.resolve();
      await epoch1Blocked.promise;
      return {
        flowUsages: [],
        assistantResponses: [{ text: { content: 'stale-epoch-1-answer' } }],
        newVariables: {},
        durationSeconds: 0.2,
        stopped: false
      };
    });

    const epoch1Promise = processWorkflowRealtimeJob({
      id: 'job-zombie-e1',
      data: { runId: zombieRunId, epoch: 1, kind: 'appChat' }
    });
    await epoch1Entered.promise;
    expect(
      (
        await workflowRunGateStore.claimTakeoverEpoch({
          runId: zombieRunId,
          expectedFromEpoch: 1,
          targetEpoch: 2
        })
      ).decision
    ).toBe('resume');
    await workflowRunPayloadStore.setResult({
      runId: zombieRunId,
      epoch: 2,
      status: 'completed',
      assistantResponses: [{ text: { content: 'fresh-epoch-2-answer' } }]
    });
    epoch1Blocked.resolve();
    await epoch1Promise;

    const gateAfterZombie = await workflowRunGateStore.getGate(zombieRunId);
    expect([gateAfterZombie?.epoch, gateAfterZombie?.terminalSealed]).toEqual([2, undefined]);
    expect(await workflowRunPayloadStore.getInput(zombieRunId)).toBeDefined();
    expect(await workflowRunPayloadStore.getResult(zombieRunId, 2)).toMatchObject({
      epoch: 2,
      assistantResponses: [{ text: { content: 'fresh-epoch-2-answer' } }]
    });
    expect(await workflowRunPayloadStore.getResult(zombieRunId, 1)).toBeUndefined();

    // 9b. 停机交接入队回执丢失：hasJob 确认下一代存在时静默让位；核验亦抛错（结果未知）则保留 handoffRequested/闸门/输入并上抛
    for (const verifyRejects of [false, true]) {
      const ackRunId = `run-ack-${verifyRejects ? 'unknown' : 'confirmed'}-${createEntityId()}`;
      await prepareRealtimeFixture(ackRunId);
      const enqueueErrSpy = vi
        .spyOn(workflowRealtimeMQService, 'enqueueRun')
        .mockRejectedValueOnce(new Error('ETIMEDOUT'));
      const hasJobSpy = verifyRejects
        ? vi
            .spyOn(workflowRealtimeMQService, 'hasJob')
            .mockRejectedValueOnce(new Error('verify timeout'))
        : vi.spyOn(workflowRealtimeMQService, 'hasJob').mockResolvedValueOnce(true);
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
          id: `job-ack-${verifyRejects ? 'unknown' : 'confirmed'}`,
          data: { runId: ackRunId, epoch: 1, kind: 'appChat' }
        });
        if (verifyRejects) {
          await expect(exec).rejects.toThrow('ETIMEDOUT');
        } else {
          await exec;
        }
        const gateAfterAck = await workflowRunGateStore.getGate(ackRunId);
        expect([gateAfterAck?.epoch, gateAfterAck?.handoffRequested]).toEqual([1, true]);
        expect(await workflowRunPayloadStore.getInput(ackRunId)).toBeDefined();
      } finally {
        enqueueErrSpy.mockRestore();
        hasJobSpy.mockRestore();
        resetWorkflowShutdownStop();
      }
    }

    // 9c. 定时任务：真实高代接管静默让位；闸门缺失（预建后/dispatch 后丢键）与 Redis 超时一律按 unknown 上抛，严禁跳过保存静默成功
    const schedSlot = Date.now() + 180_000;
    const runSched = (slotTime: number) =>
      runScheduledTriggerApp({
        appId,
        slotTime,
        publishedVersionId: versionId,
        epoch: 1,
        enableRecovery: true
      });
    const origPatch = workflowRunGateStore.patchMetadata.bind(workflowRunGateStore);
    const schedSupersededRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot });
    const missingPreRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot + 30_000 });
    const missingPostRunId = buildScheduledTriggerRunId({ appId, slotTime: schedSlot + 45_000 });
    const patchInterceptSpy = vi
      .spyOn(workflowRunGateStore, 'patchMetadata')
      .mockImplementationOnce(async (p) => {
        await workflowRunGateStore.claimTakeoverEpoch({
          runId: schedSupersededRunId,
          expectedFromEpoch: 1,
          targetEpoch: 2
        });
        return origPatch(p);
      })
      .mockImplementationOnce(async (p) => {
        await workflowRunGateStore.deleteGateIfEpochMatches({
          runId: missingPreRunId,
          expectedEpoch: 1
        });
        return origPatch(p);
      });
    try {
      mocks.dispatchWorkFlow.mockClear();
      await runSched(schedSlot);
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
      expect((await workflowRunGateStore.getGate(schedSupersededRunId))?.epoch).toBe(2);
      await expect(runSched(schedSlot + 30_000)).rejects.toThrow(
        'Workflow run gate missing during patchMetadata'
      );
      expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
    } finally {
      patchInterceptSpy.mockRestore();
    }
    mocks.dispatchWorkFlow.mockImplementationOnce(async () => {
      await workflowRunGateStore.deleteGateIfEpochMatches({
        runId: missingPostRunId,
        expectedEpoch: 1
      });
      return {
        assistantResponses: [{ text: { content: 'must-not-silently-drop' } }],
        durationSeconds: 0.2,
        stopped: false
      };
    });
    await expect(runSched(schedSlot + 45_000)).rejects.toThrow(
      'Workflow run gate missing during claimTerminal'
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledTimes(1);

    for (const [offset, method, errMsg] of [
      [60_000, 'patchMetadata', 'redis patch timeout'],
      [120_000, 'claimTerminalIfEpochMatches', 'redis claim timeout']
    ] as const) {
      const slot = schedSlot + offset;
      const runId = buildScheduledTriggerRunId({ appId, slotTime: slot });
      const spy = vi.spyOn(workflowRunGateStore, method).mockRejectedValue(new Error(errMsg));
      if (method === 'claimTerminalIfEpochMatches') {
        mocks.dispatchWorkFlow.mockResolvedValueOnce({
          assistantResponses: [{ text: { content: 'must-not-vanish' } }],
          durationSeconds: 0.2,
          stopped: false
        });
      }
      try {
        await expect(runSched(slot)).rejects.toThrow(errMsg);
        expect(await workflowRunGateStore.getGate(runId)).toBeDefined();
      } finally {
        spy.mockRestore();
      }
    }

    // 9d. 封口后、DB 提交前硬崩：stall 重投走 terminal_sealed 红线，不重跑 dispatchWorkFlow，仅按 DB CAS 补记中断
    const sealCrashSlot = schedSlot + 180_000;
    const sealCrashRunId = buildScheduledTriggerRunId({ appId, slotTime: sealCrashSlot });
    const sealCrashChatId = `sched-seal-crash-${createEntityId()}`;
    const sealCrashRespId = `resp-seal-crash-${createEntityId()}`;
    await preChatRound({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId: sealCrashChatId,
      teamId,
      tmbId,
      source: ChatSourceEnum.cronJob,
      userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'daily job' } }] },
      responseChatItemId: sealCrashRespId,
      resolveInteractiveCheckpoint: false,
      runId: sealCrashRunId
    }).then((r) => r.releaseGenerationLease?.());
    await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: sealCrashChatId,
        genRunId: sealCrashRunId,
        genEpoch: 1
      }
    });
    await workflowRunGateStore.initGate({
      runId: sealCrashRunId,
      epoch: 1,
      usageId: 'usage-seal-crash',
      chatId: sealCrashChatId,
      responseChatItemId: sealCrashRespId
    });
    await workflowRunGateStore.claimTerminalIfEpochMatches({
      runId: sealCrashRunId,
      expectedEpoch: 1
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
    expect(
      (await connectionMongo.connection.collection('chats').findOne({ chatId: sealCrashChatId }))
        ?.metadata
    ).toMatchObject({ terminationStatus: 'interrupted', terminationReason: 'stall' });

    // 9e. 首代 initGate 后、接租前暂停，第二代接管提交释租后首代恢复：绝不覆盖成功答复；真排队超时仍清理占位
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
    const e1PreLeasePromise = processWorkflowRealtimeJob({
      id: 'job-prelease-e1',
      data: { runId: preLeasePauseRunId, epoch: 1, kind: 'appChat' }
    });
    await e1Paused.promise;
    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      flowUsages: [],
      assistantResponses: [{ text: { content: 'epoch-2-committed-answer' } }],
      newVariables: {},
      durationSeconds: 0.2,
      stopped: false
    });
    await processWorkflowRealtimeJob({
      id: 'job-prelease-e2',
      attemptsStarted: 2,
      data: { runId: preLeasePauseRunId, epoch: 1, kind: 'appChat' }
    });
    releaseE1Takeover.resolve();
    await e1PreLeasePromise;
    takeoverSpy.mockRestore();
    const committedAi = await connectionMongo.connection
      .collection('chatitems')
      .findOne({ chatId: pausedChatId, dataId: pausedRespId, obj: ChatRoleEnum.AI });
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
    const timedOutAi = await connectionMongo.connection
      .collection('chatitems')
      .findOne({ chatId: timeoutChatId, dataId: timeoutRespId, obj: ChatRoleEnum.AI });
    expect(timedOutAi?.errorMsg).toBe('common:api_error.workflow_queue_timeout');
  });
});
