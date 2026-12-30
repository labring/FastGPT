import { getErrText, isExpectedBusinessError } from '@fastgpt/global/common/error/utils';
import { cronParser2Fields, parseCronNextTime } from '@fastgpt/global/common/string/time';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { batchRun, retryFn } from '@fastgpt/global/common/system/utils';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum,
  isSkipSaveChatId
} from '@fastgpt/global/core/chat/constants';
import type {
  UserChatItemType,
  AIChatItemValueItemType,
  UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import type { WorkflowRuntimeSummaryType } from '@fastgpt/service/core/workflow/dispatch/type';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import { ScheduledTaskRepoToken } from '@fastgpt/dal/db/repos/scheduledTask/repo';
import type {
  ScheduledTaskRecordDTO,
  ScheduledTaskRepository
} from '@fastgpt/dal/db/repos/scheduledTask/repo.type';
import { nextRunAt } from '@fastgpt/global/core/app/scheduledTask/schedule';
import { workflowAsyncMQService } from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunStateStore,
  type WorkflowRunState
} from '@fastgpt/dal/redis/workflow/runState';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { supportsChatGenerationEpoch } from '@fastgpt/service/core/chat/generationEpoch';
import {
  acquireChatGenerationLeaseForSettlement,
  acquireOrTakeoverChatGenerationLeaseForRecovery,
  CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS,
  inspectChatGenerationLeaseForRecoveryFailure,
  renewChatGenerationLeaseByToken,
  type WorkerChatGenerationLeaseHandle
} from '@fastgpt/service/core/chat/generationLease';
import {
  claimChatGenerationEpoch,
  failChatRound,
  finalizeChatRound,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { delAgentRuntimeStopSign } from '@fastgpt/service/core/chat/stop';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { createWorkflowEpochAuthority } from '@fastgpt/service/core/workflow/transport/epochAuthority';
import { WORKFLOW_INTERRUPTED_I18N_MESSAGE } from '@fastgpt/service/core/workflow/transport/errors';
import { resolveWorkflowEpochJobEntry } from '@fastgpt/service/core/workflow/transport/recovery';
import { settleInterruptedChatRound } from '@fastgpt/service/core/workflow/transport/workerRunner';
import { prepareWorkflowFileQuery } from '@fastgpt/service/core/workflow/utils/fileLimits';
import { getRunningUserInfoByTmbId } from '@fastgpt/service/support/user/team/utils';
import { createChatUsageRecord } from '@fastgpt/service/support/wallet/usage/controller';
import {
  getWorkflowShutdownSignal,
  WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR,
  WORKFLOW_SHUTDOWN_STOP_REASON
} from '@fastgpt/service/common/system/abort';
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';

const logger = getLogger(LogCategories.MODULE.APP);

/**
 * 扫描到期定时触发应用，先通过原子 CAS 抢占时间槽推进 `scheduledTriggerNextTime`，
 * 仅 CAS 胜出者向 `workflowAsync` 队列投递轻量执行任务（宁漏不重，不中断兄弟应用）。
 */
export const getScheduleTriggerApp = async () => {
  const startAt = new Date();
  logger.info('Schedule trigger scan started', { startAt });

  const appRepo = injectRepo(AppRepoToken);

  // 1. 扫描所有已到期的定时触发应用。
  const apps = await retryFn(() =>
    appRepo.listDueScheduledTriggers({
      now: new Date()
    })
  );
  logger.info('Schedule trigger scan completed', { dueCount: apps.length, startAt });

  /** 绑定扫描时的发布版本与到期时间，避免并发重新发布后被旧回写或清理覆盖，同时不受非字符串配置值查询转换影响。 */
  const buildScheduleCasParams = (app: (typeof apps)[number]) => ({
    appId: app._id,
    expectedPublishedVersionId: app.publishedVersionId,
    expectedNextTime: app.scheduledTriggerNextTime
  });

  // 2. 逐应用隔离失败：清理非法配置或原子 CAS 抢占时间槽后投递 workflowAsync 队列。
  await batchRun({
    arr: apps,
    fn: async (app) => {
      if (!app.scheduledTriggerConfig) return;
      const scheduleCasParams = buildScheduleCasParams(app);

      // 历史或外部写入的非法 Cron/时区直接摘除下次触发时间，避免调度器死循环空转。
      const nextTime = parseCronNextTime(app.scheduledTriggerConfig);
      if (!nextTime) {
        logger.error('Invalid scheduled trigger config, disabling next run', {
          appId: app._id,
          appName: app.name,
          teamId: app.teamId,
          invalidField: !cronParser2Fields(app.scheduledTriggerConfig.cronString)
            ? 'cronString'
            : 'timezone'
        });
        await appRepo
          .updateScheduledTriggerNextTime({
            ...scheduleCasParams,
            nextTime: null
          })
          .catch((error) => {
            logger.error('Schedule trigger disable invalid next time failed', {
              error,
              appId: app._id,
              appName: app.name
            });
          });
        return;
      }

      if (!app.scheduledTriggerNextTime) return;
      const slotTime = app.scheduledTriggerNextTime.getTime();

      // 先原子 CAS 推进下一次触发时间，确保多副本并发扫描同一时间槽时至多一个实例胜出并负责入队。
      let claimed = false;
      try {
        claimed = await appRepo.updateScheduledTriggerNextTime({
          ...scheduleCasParams,
          nextTime
        });
      } catch (error) {
        logger.error('Schedule trigger advance next time failed', {
          error,
          appId: app._id,
          appName: app.name,
          slotTime,
          nextTime
        });
        return;
      }

      if (!claimed) {
        logger.info('Schedule trigger slot already claimed or updated, skipping enqueue', {
          appId: app._id,
          appName: app.name,
          slotTime
        });
        return;
      }

      // CAS 胜出后向 workflowAsync 投递任务；若 Redis 入队失败则宁漏不重（不回滚 nextTime，也不阻断兄弟应用）。
      try {
        await workflowAsyncMQService.enqueueScheduleTrigger({
          appId: String(app._id),
          slotTime,
          publishedVersionId: app.publishedVersionId
        });
      } catch (error) {
        logger.error('Schedule trigger enqueue failed, skipping current slot', {
          error,
          appId: app._id,
          appName: app.name,
          teamId: app.teamId,
          slotTime,
          nextTime
        });
      }
    },
    batchSize: 50
  });
};

/**
 * 构造定时触发工作流的确定性 runId，供多代次 CAS、备忘预加载与硬崩 stall 接管共享。
 * 多定时任务路径按 `(应用, 任务, 触发时刻)` 隔离：同一应用同一槽位的不同任务不得共用运行状态，
 * 否则一个任务的接管 / 结算会互相干扰。
 */
export const buildScheduledTriggerRunId = ({
  appId,
  taskId,
  slotTime
}: {
  appId: string;
  taskId?: string;
  slotTime: number;
}): string => (taskId ? `sched-${appId}-${taskId}-${slotTime}` : `sched-${appId}-${slotTime}`);

/**
 * 扫描到期定时任务（多任务）：按 `enabled && nextRunAt <= now` 捞取任务，
 * 先 CAS 推进下一次执行时间（到期后无下一次则停用），胜出者向 workflowAsync 队列投递任务。
 */
export const getDueScheduledTasks = async () => {
  const startAt = new Date();
  const taskRepo: ScheduledTaskRepository = injectRepo(ScheduledTaskRepoToken);
  const tasks = await retryFn(() => taskRepo.listDueForDispatch({ now: new Date(), limit: 100 }));
  logger.info('Scheduled task scan completed', { dueCount: tasks.length, startAt });

  await batchRun({
    arr: tasks,
    fn: async (task) => {
      const expectedNextTime = task.nextRunAt;
      if (!expectedNextTime) return;
      const slotTime = expectedNextTime.getTime();
      const now = new Date();
      // 以刚领取的时间槽为基准整周期推进：扫描延迟时跳过已错过的槽位，执行时刻不再漂移。
      const next = nextRunAt(task.rule, { from: now, previousRunAt: expectedNextTime });
      const disable = next === null;

      if (!next) {
        logger.info('Scheduled task has no next run, disabling', {
          appId: task.appId,
          taskId: task._id,
          ruleType: task.rule.type,
          slotTime
        });
      }

      let claimed = false;
      try {
        claimed = await taskRepo.claimDue({
          id: task._id,
          expectedNextTime,
          nextRunAt: next,
          disable
        });
      } catch (error) {
        logger.error('Scheduled task advance next time failed', {
          error,
          appId: task.appId,
          taskId: task._id,
          slotTime,
          nextRunAt: next
        });
        return;
      }
      if (!claimed) return;

      try {
        await workflowAsyncMQService.enqueueScheduledTask({
          appId: task.appId,
          taskId: task._id,
          slotTime
        });
      } catch (error) {
        logger.error('Scheduled task enqueue failed, skipping current slot', {
          error,
          appId: task.appId,
          taskId: task._id,
          slotTime,
          nextRunAt: next
        });
      }
    },
    batchSize: 50
  });
};

/**
 * 执行单次定时触发应用的工作流（供 `workflowAsync` Worker 与单测直接调用）。
 *
 * 运行前按 `appId` 实时读取活跃应用及定时配置；直接单次调用 `dispatchWorkFlow`（不包外层 `retryFn`），
 * 失败时落盘 `failChatRound` 并原样向上抛错，由队列 `attempts: 1` 终结当前 Job。
 * 当由 `workflowAsync` Worker 开启 `enableRecovery` 时，启用阶段二三态状态机、节点备忘、心跳续期、
 * 停机超预算交接（`epoch + 1`）与硬崩 stall（`maxStalledCount: 1`）统一接管（最多自动续跑 3 次）。
 */
export const runScheduledTriggerApp = async ({
  appId,
  slotTime,
  publishedVersionId,
  taskId,
  epoch = 1,
  attemptsStarted = 1,
  enableRecovery = false
}: {
  appId: string;
  slotTime: number;
  publishedVersionId?: string;
  taskId?: string;
  epoch?: number;
  attemptsStarted?: number;
  enableRecovery?: boolean;
}): Promise<void> => {
  const appRepo = injectRepo(AppRepoToken);

  // 1. 实时读取应用最新活跃状态；若入队后应用已删除、定时触发已关闭或已重新发布新版本，记录日志后安全跳过。
  const app = await appRepo.findActiveById({ id: appId });
  if (!app) {
    logger.info('Schedule trigger app deleted, skipping run', { appId, taskId, slotTime });
    return;
  }
  let scheduledTask: ScheduledTaskRecordDTO | null = null;
  if (taskId) {
    const taskRepo: ScheduledTaskRepository = injectRepo(ScheduledTaskRepoToken);
    const task = await taskRepo.getById({ appId, id: taskId });
    const currentPublishedVersionId = app.publishedVersionId
      ? String(app.publishedVersionId)
      : undefined;
    // 任务在到期 claim 时若无下一次执行会被置为 disabled（防重复领取），该任务不会被 scan 再次领取；
    // 用户主动 disable 的任务不会被 scan 领取，不会产生 job。
    // 仅发布语义生效的任务（isPublished 且归属当前已发布版本）允许执行；其余（版本已更替/未发布）跳过。
    const taskVersionId = task?.versionId || currentPublishedVersionId;
    const skipReason = !task
      ? 'task_not_found'
      : !task.isPublished
        ? 'task_not_published'
        : !task.enabled
          ? 'task_disabled'
          : taskVersionId !== currentPublishedVersionId
            ? 'task_version_not_published'
            : undefined;
    if (skipReason) {
      logger.info('Scheduled task deleted or disabled, skipping run', {
        appId,
        taskId,
        slotTime,
        reason: skipReason
      });
      return;
    }
    scheduledTask = task;
  } else if (!app.scheduledTriggerConfig?.cronString?.trim()) {
    logger.info('Schedule trigger app deleted or disabled, skipping run', {
      appId,
      slotTime,
      reason: 'schedule_disabled'
    });
    return;
  }

  // 旧单定时器路径：校验发布版本指针；多任务路径绑定创建时刻的已发布版本（见设计方案）。
  if (!taskId) {
    const currentPublishedVersionId = app.publishedVersionId ?? undefined;
    const expectedPublishedVersionId = publishedVersionId ?? undefined;
    if (currentPublishedVersionId !== expectedPublishedVersionId) {
      logger.info('Schedule trigger app republished after enqueue, skipping stale slot', {
        appId,
        slotTime,
        expectedPublishedVersionId,
        currentPublishedVersionId
      });
      return;
    }
  }

  const variables: Record<string, any> = scheduledTask
    ? Object.fromEntries(scheduledTask.globalVariables.map((item) => [item.key, item.value]))
    : {};

  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(app._id)
  };
  const chatEpochSupported = supportsChatGenerationEpoch();
  const maxRecoveryEpochs = chatEpochSupported ? MAX_WORKFLOW_RECOVERY_EPOCHS : 1;
  const runId = buildScheduledTriggerRunId({ appId: String(app._id), taskId, slotTime });
  let effectiveEpoch = epoch;
  let recoveryState: WorkflowRunState | undefined;
  let ownsRunState = false;

  const settleInterruptedScheduledRun = async ({
    targetEpoch,
    state
  }: {
    targetEpoch: number;
    state?: WorkflowRunState;
  }) => {
    const targetChatId = state?.chatId;
    const targetResponseId = state?.responseChatItemId;
    const terminationReason =
      state?.reason === WORKFLOW_SHUTDOWN_STOP_REASON ? WORKFLOW_SHUTDOWN_STOP_REASON : 'stall';
    let recoveryLease: WorkerChatGenerationLeaseHandle | undefined;
    let settlementStatus: 'settled' | 'already_committed' | 'superseded' | 'unknown' = 'unknown';
    let outcomeUnknown = false;
    try {
      if (targetChatId) {
        recoveryLease = await acquireChatGenerationLeaseForSettlement({
          ...chatSource,
          chatId: targetChatId,
          expectedValue: state?.leaseExpectedValue ?? '',
          recovery: targetResponseId ? { responseChatItemId: targetResponseId } : {},
          runId,
          epoch: targetEpoch
        });
        if (!recoveryLease.acquired) {
          logger.warn(
            'Interrupted schedule trigger skipped because chat lease belongs to another run',
            { appId: app._id, slotTime, runId, targetEpoch, chatId: targetChatId }
          );
          return;
        }
        settlementStatus = await settleInterruptedChatRound({
          ...chatSource,
          chatId: targetChatId,
          responseChatItemId: targetResponseId,
          shouldFinalizePreparedRound: true,
          useEpochCas: chatEpochSupported,
          generationGuard: chatEpochSupported
            ? { genRunId: runId, genEpoch: targetEpoch }
            : undefined,
          error: new Error(
            terminationReason === WORKFLOW_SHUTDOWN_STOP_REASON
              ? WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR
              : WORKFLOW_INTERRUPTED_I18N_MESSAGE
          ),
          terminationReason
        });
      } else {
        settlementStatus = 'settled';
      }
      if (settlementStatus !== 'unknown') {
        await workflowRunStateStore
          .deleteStateIfEpochMatches({ runId, expectedEpoch: targetEpoch })
          .catch(() => undefined);
        if (targetChatId && !isSkipSaveChatId(targetChatId)) {
          await delAgentRuntimeStopSign({ ...chatSource, chatId: targetChatId, runId }).catch(
            () => undefined
          );
        }
      }
    } catch (error) {
      if (isDbTransactionOutcomeUnknownError(error) || settlementStatus === 'unknown') {
        outcomeUnknown = true;
      }
      throw error;
    } finally {
      if (outcomeUnknown || settlementStatus === 'unknown') {
        recoveryLease?.handoff();
      } else {
        await recoveryLease?.release().catch(() => undefined);
      }
    }
  };

  if (enableRecovery) {
    const entry = await resolveWorkflowEpochJobEntry({
      runId,
      epoch,
      attemptsStarted,
      maxEpochs: maxRecoveryEpochs,
      initRun: () =>
        workflowRunStateStore.initRun({
          runId,
          epoch: 1
        }),
      touchSharedPayload: async () => {
        const state = await workflowRunStateStore.getState(runId).catch(() => undefined);
        if (state?.chatId && state.leaseExpectedValue) {
          await renewChatGenerationLeaseByToken({
            ...chatSource,
            chatId: state.chatId,
            expectedValue: state.leaseExpectedValue
          }).catch(() => undefined);
        }
      },
      // 交接时保留任务身份：多定时任务按 (应用, 任务, 槽位, 代次) 投递，旧单定时器沿用原口径。
      enqueueNextEpoch: (nextEpoch) =>
        taskId
          ? workflowAsyncMQService.enqueueScheduledTask({
              appId: String(app._id),
              taskId,
              slotTime,
              epoch: nextEpoch
            })
          : workflowAsyncMQService.enqueueScheduleTrigger({
              appId: String(app._id),
              slotTime,
              publishedVersionId: app.publishedVersionId,
              epoch: nextEpoch
            }),
      hasNextJob: (nextEpoch) =>
        taskId
          ? workflowAsyncMQService.hasScheduledTaskJob({
              appId: String(app._id),
              taskId,
              slotTime,
              epoch: nextEpoch
            })
          : workflowAsyncMQService.hasScheduleJob({
              appId: String(app._id),
              slotTime,
              epoch: nextEpoch
            })
    });

    if (entry.action === 'skip') {
      logger.info('Schedule trigger job skipped after epoch ownership check', {
        appId: app._id,
        slotTime,
        runId,
        epoch,
        attemptsStarted
      });
      return;
    }
    if (entry.action === 'settle_interrupted') {
      await settleInterruptedScheduledRun({
        targetEpoch: entry.effectiveEpoch,
        state: entry.state
      });
      return;
    }

    ownsRunState = true;
    effectiveEpoch = entry.epoch;
    if (entry.isRecovery) {
      recoveryState = entry.state;
    }
  }

  const recoveryChatId = recoveryState?.chatId;
  const recoveryResponseId = recoveryState?.responseChatItemId;
  const chatId = recoveryChatId ?? getNanoid();
  const responseChatItemId = recoveryResponseId ?? getNanoid(24);
  let chatRoundFinalized = false;
  let preparedRound: Awaited<ReturnType<typeof preChatRound>> | undefined;
  let usageId: string | undefined = recoveryState?.usageId;
  let epochClaimed = false;
  let generationGuard: ChatGenerationEpochGuard | undefined;
  const authority = createWorkflowEpochAuthority({
    runId,
    epoch: effectiveEpoch,
    ownsRunState,
    getChatScope: () => {
      const targetChatId = preparedRound?.shouldPersistChatRound
        ? preparedRound.chatId
        : recoveryChatId;
      return targetChatId ? { ...chatSource, chatId: targetChatId } : undefined;
    }
  });

  let stateHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (ownsRunState) {
    stateHeartbeatTimer = setInterval(() => {
      if (authority.shouldPreserveSharedResources()) return;
      void workflowRunStateStore.touchState(runId).catch(() => undefined);
    }, CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    stateHeartbeatTimer.unref?.();
  }

  try {
    // 2. 加载最新已发布版本、整理输入文件配额、创建/复用用量记录并预置本轮对话状态。
    const workflowVersion = await retryFn(() =>
      getAppLatestVersion(app._id, {
        _id: app._id,
        publishedVersionId: scheduledTask?.versionId ?? app.publishedVersionId
      })
    );
    const { versionId, nodes, edges, chatConfig, resources } = workflowVersion;
    const userQuery: UserChatItemValueItemType[] = [
      {
        text: {
          content: scheduledTask
            ? scheduledTask.presetText
            : typeof app.scheduledTriggerConfig?.defaultPrompt === 'string'
              ? app.scheduledTriggerConfig.defaultPrompt
              : ''
        }
      }
    ];
    const {
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile
    } = await prepareWorkflowFileQuery({
      teamId: String(app.teamId),
      chatConfig,
      query: userQuery
    });

    // 计费记录写入非幂等，不包裹外层 retryFn，避免网络抖动时生成重复账单；跨代续跑复用同一 usageId。
    if (!usageId) {
      usageId = await createChatUsageRecord({
        appName: app.name,
        appId: app._id,
        teamId: app.teamId,
        tmbId: app.tmbId,
        source: UsageSourceEnum.cronJob
      });
    }

    const userContent: UserChatItemType & { dataId?: string } = {
      obj: ChatRoleEnum.Human,
      value: workflowQuery,
      ...(recoveryState?.humanDataId ? { dataId: recoveryState.humanDataId } : {})
    };

    if (recoveryChatId && recoveryResponseId && recoveryState?.humanDataId) {
      const recoveryLease = await acquireOrTakeoverChatGenerationLeaseForRecovery({
        ...chatSource,
        chatId: recoveryChatId,
        expectedValue: recoveryState.leaseExpectedValue ?? '',
        recovery: { responseChatItemId: recoveryResponseId },
        runId,
        epoch: effectiveEpoch
      });
      if (!recoveryLease.acquired) {
        authority.markSuperseded();
        logger.info('Schedule trigger recovery aborted because chat lease belongs to another run', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch,
          chatId: recoveryChatId
        });
        return;
      }
      preparedRound = {
        chatId: recoveryChatId,
        responseChatItemId: recoveryResponseId,
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: true,
        runId,
        epoch: effectiveEpoch,
        releaseGenerationLease: recoveryLease.release,
        handoffGenerationLease: recoveryLease.handoff,
        getGenerationLeaseValue: () => recoveryLease.leaseValue ?? ''
      };
    } else {
      preparedRound = await preChatRound({
        ...chatSource,
        chatId,
        teamId: String(app.teamId),
        tmbId: String(app.tmbId),
        source: ChatSourceEnum.cronJob,
        userContent,
        responseChatItemId,
        resolveInteractiveCheckpoint: false,
        ...(ownsRunState ? { runId } : {})
      });
    }

    const activeLeaseValue = preparedRound.getGenerationLeaseValue?.() ?? '';
    if (ownsRunState) {
      const patchOutcome = await authority.patchMetadata({
        usageId,
        chatId: preparedRound.chatId,
        responseChatItemId: preparedRound.responseChatItemId,
        ...(userContent.dataId ? { humanDataId: userContent.dataId } : {}),
        ...(activeLeaseValue ? { leaseExpectedValue: activeLeaseValue } : {})
      });
      if (patchOutcome === 'superseded') {
        logger.info('Schedule trigger aborted because run state patch rejected (superseded)', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch
        });
        return;
      }
    }

    const effectiveRunId = ownsRunState ? runId : preparedRound.runId;
    const canProtectRound = chatEpochSupported && preparedRound.chatEpochArmed !== false;
    generationGuard =
      preparedRound.shouldPersistChatRound && effectiveRunId && canProtectRound
        ? {
            genRunId: effectiveRunId,
            genEpoch: ownsRunState ? effectiveEpoch : (preparedRound.epoch ?? 1)
          }
        : undefined;
    if (generationGuard && !preparedRound.stopped) {
      epochClaimed = await claimChatGenerationEpoch({
        ...chatSource,
        chatId: preparedRound.chatId,
        genRunId: generationGuard.genRunId,
        genEpoch: generationGuard.genEpoch
      });
      if (!epochClaimed) {
        authority.markSuperseded();
        logger.info('Schedule trigger aborted due to generation epoch CAS conflict', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch
        });
        return;
      }
    }

    const saveChatRound = async ({
      error,
      durationSeconds = 0,
      assistantResponses = [],
      system_memories,
      customFeedbacks,
      workflowRuntimeSummary,
      stopped,
      metadata
    }: {
      error?: any;
      durationSeconds?: number;
      assistantResponses?: AIChatItemValueItemType[];
      system_memories?: Record<string, any>;
      customFeedbacks?: string[];
      workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
      stopped?: boolean;
      metadata?: Record<string, unknown>;
    }) => {
      if (!preparedRound?.shouldFinalizePreparedRound) {
        return;
      }
      if ((await authority.claimTerminal()) === 'superseded') {
        logger.info('Schedule trigger commit suppressed by run state terminal claim conflict', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch
        });
        return;
      }

      const shouldGuardPending = ownsRunState && !generationGuard;
      let conflicted = false;
      const onGenerationConflict = () => {
        conflicted = true;
        authority.markSuperseded();
      };
      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: preparedRound.chatId,
        versionId,
        teamId: String(app.teamId),
        tmbId: String(app.tmbId),
        nodes,
        appChatConfig: chatConfig,
        variables,
        source: ChatSourceEnum.cronJob,
        userContent,
        aiContent: {
          obj: ChatRoleEnum.AI,
          dataId: preparedRound.responseChatItemId,
          value: assistantResponses,
          memories: system_memories,
          customFeedbacks
        },
        durationSeconds,
        errorMsg: getErrText(error),
        workflowRuntimeSummary,
        ...(metadata ? { metadata } : {}),
        ...(stopped ? { stopped: true } : {}),
        ...(epochClaimed && generationGuard
          ? { generationGuard, onGenerationConflict }
          : shouldGuardPending
            ? { onlyIfPending: true, onGenerationConflict }
            : {})
      };

      await finalizeChatRound(saveParams);
      if (!conflicted) {
        chatRoundFinalized = true;
      }
    };

    const stepMemoContext =
      ownsRunState && canProtectRound
        ? new WorkflowStepMemoContext({
            runId,
            epoch: effectiveEpoch,
            teamId: String(app.teamId),
            ...chatSource,
            chatId: preparedRound.chatId,
            responseChatItemId: preparedRound.responseChatItemId,
            canPersistMemos: preparedRound.shouldPersistChatRound,
            verifyEpochActive: async () => {
              if (authority.shouldPreserveSharedResources()) {
                return false;
              }
              const currentState = await workflowRunStateStore
                .getState(runId)
                .catch(() => undefined);
              return currentState?.phase === 'running' && currentState.epoch === effectiveEpoch;
            }
          })
        : undefined;
    if (stepMemoContext && effectiveEpoch > 1) {
      await stepMemoContext.preload();
    }

    // 3. 单次直接运行工作流并落盘终态；禁止外层 retryFn 重放非幂等工作流。
    if (preparedRound.stopped) {
      return;
    }
    const {
      assistantResponses,
      durationSeconds,
      system_memories,
      customFeedbacks,
      workflowRuntimeSummary,
      stopped,
      stoppedByUser
    } = await dispatchWorkFlow({
      chatId: preparedRound.chatId,
      responseChatItemId: preparedRound.responseChatItemId,
      mode: 'chat',
      usageId,
      runningAppInfo: {
        sourceType: ChatSourceTypeEnum.app,
        sourceId: String(app._id),
        name: app.name,
        teamId: String(app.teamId),
        tmbId: String(app.tmbId)
      },
      runningUserInfo: await getRunningUserInfoByTmbId(app.tmbId),
      uid: String(app.tmbId),
      runtimeNodes: storeNodes2RuntimeNodes(nodes, getWorkflowEntryNodeIds(nodes)),
      runtimeEdges: storeEdges2RuntimeEdges(edges),
      resourceContext: createWorkflowResourceContext({
        resources,
        teamId: app.teamId
      }),
      variables,
      query: workflowQuery,
      maxFileAmount,
      maxBytesPerFile,
      chatConfig,
      histories: [],
      stream: false,
      nodeResponseWriteConfig: {
        persistToDb: true,
        retainInMemory: false
      },
      ...(effectiveRunId ? { runId: effectiveRunId } : {}),
      ...(ownsRunState ? { deferStopSignalCleanup: true } : {}),
      ...(stepMemoContext ? { stepMemoContext } : {})
    });

    // 服务端停机触发的中止：若启用阶段二恢复且非用户主动停止且未达代次上限，经统一编排器交接给 epoch + 1 接力续跑。
    const interruptedByShutdown = Boolean(
      stopped && !stoppedByUser && getWorkflowShutdownSignal().aborted
    );
    if (
      interruptedByShutdown &&
      ownsRunState &&
      canProtectRound &&
      effectiveEpoch < maxRecoveryEpochs
    ) {
      const handoffOutcome = await authority.handoffShutdown({
        maxEpochs: maxRecoveryEpochs,
        ...(activeLeaseValue ? { leaseExpectedValue: activeLeaseValue } : {}),
        touchSharedPayload: activeLeaseValue
          ? async () => {
              await renewChatGenerationLeaseByToken({
                ...chatSource,
                chatId: preparedRound!.chatId,
                expectedValue: activeLeaseValue
              }).catch(() => undefined);
            }
          : undefined,
        // 停机交接同样保留任务身份：多定时任务接力投递给同一个任务的下一代次。
        enqueueNextEpoch: (nextEpoch) =>
          taskId
            ? workflowAsyncMQService.enqueueScheduledTask({
                appId: String(app._id),
                taskId,
                slotTime,
                epoch: nextEpoch
              })
            : workflowAsyncMQService.enqueueScheduleTrigger({
                appId: String(app._id),
                slotTime,
                publishedVersionId: app.publishedVersionId,
                epoch: nextEpoch
              }),
        hasNextJob: (nextEpoch) =>
          taskId
            ? workflowAsyncMQService.hasScheduledTaskJob({
                appId: String(app._id),
                taskId,
                slotTime,
                epoch: nextEpoch
              })
            : workflowAsyncMQService.hasScheduleJob({
                appId: String(app._id),
                slotTime,
                epoch: nextEpoch
              })
      });
      if (handoffOutcome.status !== 'rejected') {
        return;
      }
    }

    await saveChatRound({
      error:
        workflowRuntimeSummary?.errorText ||
        (interruptedByShutdown ? WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR : undefined),
      durationSeconds,
      assistantResponses,
      system_memories,
      customFeedbacks,
      workflowRuntimeSummary,
      stopped,
      ...(interruptedByShutdown
        ? {
            metadata: {
              terminationStatus: 'interrupted',
              terminationReason: WORKFLOW_SHUTDOWN_STOP_REASON
            }
          }
        : {})
    });
  } catch (error) {
    const logPayload = {
      error,
      appId: app._id,
      appName: app.name,
      teamId: app.teamId,
      tmbId: app.tmbId,
      chatId: preparedRound?.chatId ?? recoveryChatId,
      usageId,
      slotTime
    };
    // 积分不足、权限或用户配置等预期业务错误降级为 info，避免污染系统 error 监控。
    if (isExpectedBusinessError(error)) {
      logger.info('Schedule trigger workflow run failed', logPayload);
    } else {
      logger.error('Schedule trigger workflow run failed', logPayload);
    }

    if (isDbTransactionOutcomeUnknownError(error) || authority.isUnknown()) {
      authority.markUnknown();
      throw error;
    }

    let isUnclaimedRecoveryFailure = false;
    if (!preparedRound && recoveryChatId && recoveryResponseId) {
      const leaseOwnership = await inspectChatGenerationLeaseForRecoveryFailure({
        ...chatSource,
        chatId: recoveryChatId,
        expectedValue: recoveryState?.leaseExpectedValue,
        runId,
        epoch: effectiveEpoch
      });
      if (leaseOwnership.ownership === 'unknown') {
        authority.markUnknown();
        throw error;
      }
      if (leaseOwnership.ownership === 'superseded') {
        authority.markSuperseded();
        return;
      }
      isUnclaimedRecoveryFailure = true;
      preparedRound = {
        chatId: recoveryChatId,
        responseChatItemId: recoveryResponseId,
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: true,
        runId,
        epoch: effectiveEpoch,
        releaseGenerationLease: leaseOwnership.release,
        handoffGenerationLease: () => {}
      };
    }

    let canSettleFailure = false;
    if (!authority.shouldPreserveSharedResources()) {
      try {
        const terminalOutcome = await authority.claimTerminal('error');
        if (isUnclaimedRecoveryFailure && terminalOutcome !== 'claimed') return;
        canSettleFailure = terminalOutcome === 'claimed';
      } catch {
        canSettleFailure = false;
      }
    }
    if (
      canSettleFailure &&
      !chatRoundFinalized &&
      preparedRound?.shouldPersistChatRound &&
      preparedRound.shouldFinalizePreparedRound
    ) {
      try {
        const failStatus = isUnclaimedRecoveryFailure
          ? await settleInterruptedChatRound({
              ...chatSource,
              chatId: preparedRound.chatId,
              responseChatItemId: preparedRound.responseChatItemId,
              shouldFinalizePreparedRound: true,
              useEpochCas: chatEpochSupported,
              generationGuard: chatEpochSupported
                ? { genRunId: runId, genEpoch: effectiveEpoch }
                : undefined,
              error: error instanceof Error ? error : new Error(getErrText(error)),
              terminationReason:
                recoveryState?.reason === WORKFLOW_SHUTDOWN_STOP_REASON
                  ? WORKFLOW_SHUTDOWN_STOP_REASON
                  : 'stall'
            })
          : (
              await failChatRound({
                ...chatSource,
                chatId: preparedRound.chatId,
                responseChatItemId: preparedRound.responseChatItemId,
                error,
                ...(epochClaimed && generationGuard
                  ? { generationGuard }
                  : generationGuard
                    ? { fenceRunId: generationGuard.genRunId }
                    : ownsRunState
                      ? { onlyIfPending: true }
                      : {})
              })
            )?.status;
        if (failStatus === 'already_committed' || failStatus === 'superseded') {
          authority.markSuperseded();
          if (isUnclaimedRecoveryFailure) return;
        } else if (ownsRunState && failStatus === 'unknown') {
          authority.markUnknown();
        }
      } catch (failError) {
        if (isDbTransactionOutcomeUnknownError(failError)) {
          authority.markUnknown();
          throw failError;
        }
        if (ownsRunState) {
          authority.markUnknown();
        }
        logger.error('Schedule trigger failChatRound failed', {
          error: failError,
          appId: app._id,
          appName: app.name,
          chatId: preparedRound.chatId,
          responseChatItemId: preparedRound.responseChatItemId,
          slotTime
        });
      }
    }

    throw error;
  } finally {
    if (stateHeartbeatTimer !== undefined) {
      clearInterval(stateHeartbeatTimer);
      stateHeartbeatTimer = undefined;
    }
    if (ownsRunState && authority.shouldCleanupOwnedResources()) {
      await workflowRunStateStore
        .deleteStateIfEpochMatches({ runId, expectedEpoch: effectiveEpoch })
        .catch(() => undefined);
      if (preparedRound?.chatId && !isSkipSaveChatId(preparedRound.chatId)) {
        await delAgentRuntimeStopSign({
          ...chatSource,
          chatId: preparedRound.chatId,
          runId
        }).catch(() => undefined);
      }
    }
    // 代次被接管、交接成功或权威状态未知时保留生成租约保护（仅停本地续租），其余终态释放本轮租约且不覆盖主结果/主异常。
    if (authority.shouldPreserveSharedResources()) {
      preparedRound?.handoffGenerationLease?.();
    } else if (preparedRound?.releaseGenerationLease) {
      try {
        await preparedRound.releaseGenerationLease();
      } catch (releaseError) {
        logger.error('Schedule trigger release generation lease failed', {
          error: releaseError,
          appId: app._id,
          appName: app.name,
          chatId: preparedRound.chatId,
          slotTime
        });
      }
    }
  }
};
