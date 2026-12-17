import { getErrText, isExpectedBusinessError } from '@fastgpt/global/common/error/utils';
import { cronParser2Fields, parseCronNextTime } from '@fastgpt/global/common/string/time';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { batchRun, retryFn } from '@fastgpt/global/common/system/utils';
import {
  ChatRoleEnum,
  ChatSourceEnum,
  ChatSourceTypeEnum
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
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import { workflowAsyncMQService } from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import {
  MAX_WORKFLOW_RECOVERY_EPOCHS,
  workflowRunGateStore
} from '@fastgpt/dal/redis/workflow/runGate';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import { CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS } from '@fastgpt/service/core/chat/generationLease';
import {
  claimChatGenerationEpoch,
  failChatRound,
  finalizeChatRound,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
import { WorkflowStepMemoContext } from '@fastgpt/service/core/workflow/memo/context';
import { WORKFLOW_INTERRUPTED_I18N_MESSAGE } from '@fastgpt/service/core/workflow/transport/errors';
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

/** 构造定时触发工作流的确定性 runId，供多代次 CAS、备忘预加载与硬崩 stall 接管共享。 */
export const buildScheduledTriggerRunId = ({
  appId,
  slotTime
}: {
  appId: string;
  slotTime: number;
}): string => `sched-${appId}-${slotTime}`;

/**
 * 执行单次定时触发应用的工作流（供 `workflowAsync` Worker 与单测直接调用）。
 *
 * 运行前按 `appId` 实时读取活跃应用及定时配置；直接单次调用 `dispatchWorkFlow`（不包外层 `retryFn`），
 * 失败时落盘 `failChatRound` 并原样向上抛错，由队列 `attempts: 1` 终结当前 Job。
 * 当由 `workflowAsync` Worker 开启 `enableRecovery` 时，启用阶段二双闸门、节点备忘、心跳续期、
 * 停机超预算交接（`epoch + 1`）与硬崩 stall（`maxStalledCount: 1`）统一接管。
 */
export const runScheduledTriggerApp = async ({
  appId,
  slotTime,
  publishedVersionId,
  epoch = 1,
  attemptsStarted = 1,
  enableRecovery = false
}: {
  appId: string;
  slotTime: number;
  publishedVersionId?: string;
  epoch?: number;
  attemptsStarted?: number;
  enableRecovery?: boolean;
}): Promise<void> => {
  const appRepo = injectRepo(AppRepoToken);

  // 1. 实时读取应用最新活跃状态；若入队后应用已删除、定时触发已关闭或已重新发布新版本，记录日志后安全跳过。
  const app = await appRepo.findActiveById({ id: appId });
  if (!app || !app.scheduledTriggerConfig?.cronString?.trim()) {
    logger.info('Schedule trigger app deleted or disabled, skipping run', {
      appId,
      slotTime,
      reason: !app ? 'app_not_found' : 'schedule_disabled'
    });
    return;
  }

  // 在加载版本、创建计费记录与预置会话前校验版本指针，避免排队期间重发布导致旧槽位提前按新配置执行并计费。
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

  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(app._id)
  };
  const runId = buildScheduledTriggerRunId({ appId: String(app._id), slotTime });
  let effectiveEpoch = epoch;
  let isRecovery = false;
  let reusedChatId: string | undefined;
  let reusedResponseChatItemId: string | undefined;
  let reusedHumanDataId: string | undefined;
  let reusedUsageId: string | undefined;
  let ownsRunGate = false;
  let handedOffToNextEpoch = false;

  if (enableRecovery) {
    const normalizedAttempts = Math.max(1, attemptsStarted);
    const isTakeover = epoch > 1 || normalizedAttempts > 1;

    if (!isTakeover) {
      // 严守 fail-closed：主 Redis 异常不静默放行；并发重复投递命中已初始化闸门直接按 stale_epoch 退出。
      const initialized = await workflowRunGateStore.initGate({ runId, epoch: 1 });
      if (!initialized) {
        logger.info('Schedule trigger epoch=1 skipped due to duplicate concurrent delivery', {
          appId: app._id,
          slotTime,
          runId
        });
        return;
      }
      ownsRunGate = true;
    } else {
      const expectedFromEpoch =
        normalizedAttempts > 1 ? epoch + (normalizedAttempts - 2) : epoch - 1;
      const targetEpoch = expectedFromEpoch + 1;
      const claim = await workflowRunGateStore.claimTakeoverEpoch({
        runId,
        expectedFromEpoch,
        targetEpoch,
        maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS
      });
      if (claim.decision === 'stale_epoch') {
        logger.info('Schedule trigger takeover skipped due to stale epoch', {
          appId: app._id,
          slotTime,
          runId,
          expectedFromEpoch,
          targetEpoch,
          activeEpoch: claim.epoch
        });
        return;
      }
      if (claim.decision !== 'resume') {
        // 定时任务硬崩/交接命中在途外部写红线或滚动缺失闸门：CAS 落盘 interrupted 绝不盲目重放。
        const targetChatId = claim.gate?.chatId;
        const targetResponseId = claim.gate?.responseChatItemId;
        const terminationReason =
          claim.gate?.handoffReason === WORKFLOW_SHUTDOWN_STOP_REASON
            ? WORKFLOW_SHUTDOWN_STOP_REASON
            : 'stall';
        if (targetChatId) {
          const guard: ChatGenerationEpochGuard = { genRunId: runId, genEpoch: claim.epoch };
          const claimed = await claimChatGenerationEpoch({
            ...chatSource,
            chatId: targetChatId,
            genRunId: guard.genRunId,
            genEpoch: guard.genEpoch
          });
          if (claimed) {
            await failChatRound({
              ...chatSource,
              chatId: targetChatId,
              responseChatItemId: targetResponseId,
              error: new Error(
                terminationReason === WORKFLOW_SHUTDOWN_STOP_REASON
                  ? WORKFLOW_SHUTDOWN_INTERRUPTED_ERROR
                  : WORKFLOW_INTERRUPTED_I18N_MESSAGE
              ),
              generationGuard: guard,
              metadataPatch: {
                terminationStatus: 'interrupted',
                terminationReason
              }
            });
          }
        }
        await workflowRunGateStore
          .deleteGateIfEpochMatches({ runId, expectedEpoch: claim.epoch })
          .catch(() => undefined);
        return;
      }

      ownsRunGate = true;
      isRecovery = true;
      effectiveEpoch = claim.epoch;
      reusedChatId = claim.gate?.chatId;
      reusedResponseChatItemId = claim.gate?.responseChatItemId;
      reusedHumanDataId = claim.gate?.humanDataId;
      reusedUsageId = claim.gate?.usageId;
    }
  }

  let gateHeartbeatTimer: ReturnType<typeof setInterval> | undefined;
  if (ownsRunGate) {
    gateHeartbeatTimer = setInterval(() => {
      if (handedOffToNextEpoch) return;
      void workflowRunGateStore.touchGate(runId).catch(() => undefined);
    }, CHAT_GENERATION_LEASE_RENEW_INTERVAL_MS);
    gateHeartbeatTimer.unref?.();
  }

  const chatId = reusedChatId ?? getNanoid();
  const responseChatItemId = reusedResponseChatItemId ?? getNanoid(24);
  let chatRoundFinalized = false;
  let preparedRound: Awaited<ReturnType<typeof preChatRound>> | undefined;
  let usageId: string | undefined = reusedUsageId;
  let epochClaimed = false;
  let generationGuard: ChatGenerationEpochGuard | undefined;
  let terminalAuthorityClaimed = !ownsRunGate;
  const claimScheduledTerminalAuthority = async (): Promise<boolean> => {
    if (terminalAuthorityClaimed) return true;
    if (!ownsRunGate) {
      terminalAuthorityClaimed = true;
      return true;
    }
    const claimed = await workflowRunGateStore
      .claimTerminalIfEpochMatches({
        runId,
        expectedEpoch: effectiveEpoch
      })
      .catch(() => false);
    if (claimed) {
      terminalAuthorityClaimed = true;
      return true;
    }
    return false;
  };

  try {
    // 2. 加载最新已发布版本、整理输入文件配额、创建/复用用量记录并预置本轮对话状态。
    const workflowVersion = await retryFn(() =>
      getAppLatestVersion(app._id, {
        _id: app._id,
        publishedVersionId: app.publishedVersionId
      })
    );
    const { versionId, nodes, edges, chatConfig, resources } = workflowVersion;
    const userQuery: UserChatItemValueItemType[] = [
      {
        text: {
          content:
            typeof app.scheduledTriggerConfig.defaultPrompt === 'string'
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
      ...(reusedHumanDataId ? { dataId: reusedHumanDataId } : {})
    };

    if (isRecovery && reusedChatId && reusedResponseChatItemId && reusedHumanDataId) {
      preparedRound = {
        chatId: reusedChatId,
        responseChatItemId: reusedResponseChatItemId,
        shouldPersistChatRound: true,
        shouldFinalizePreparedRound: true,
        runId,
        epoch: effectiveEpoch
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
        ...(ownsRunGate ? { runId } : {})
      });
    }

    if (ownsRunGate) {
      const patched = await workflowRunGateStore
        .patchMetadata({
          runId,
          epoch: effectiveEpoch,
          usageId,
          chatId: preparedRound.chatId,
          responseChatItemId: preparedRound.responseChatItemId,
          ...(userContent.dataId ? { humanDataId: userContent.dataId } : {})
        })
        .catch(() => false);
      if (!patched) {
        logger.info('Schedule trigger aborted because gate metadata patch rejected (superseded)', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch
        });
        return;
      }
    }

    const effectiveRunId = ownsRunGate ? runId : preparedRound.runId;
    generationGuard =
      preparedRound.shouldPersistChatRound && effectiveRunId
        ? {
            genRunId: effectiveRunId,
            genEpoch: ownsRunGate ? effectiveEpoch : (preparedRound.epoch ?? 1)
          }
        : undefined;
    if (generationGuard && !preparedRound.stopped) {
      epochClaimed = await claimChatGenerationEpoch({
        ...chatSource,
        chatId: preparedRound.chatId,
        genRunId: generationGuard.genRunId,
        genEpoch: generationGuard.genEpoch,
        allowUnarmedEpoch1: generationGuard.genEpoch === 1 && !preparedRound.chatEpochArmed
      });
      if (!epochClaimed) {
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
      if (!(await claimScheduledTerminalAuthority())) {
        logger.info('Schedule trigger commit suppressed by run gate terminal claim conflict', {
          appId: app._id,
          slotTime,
          runId,
          epoch: effectiveEpoch
        });
        return;
      }

      const saveParams: SaveChatProps = {
        ...chatSource,
        chatId: preparedRound.chatId,
        versionId,
        teamId: String(app.teamId),
        tmbId: String(app.tmbId),
        nodes,
        appChatConfig: chatConfig,
        variables: {},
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
        ...(epochClaimed && generationGuard ? { generationGuard } : {})
      };

      await finalizeChatRound(saveParams);
      chatRoundFinalized = true;
    };

    const stepMemoContext = ownsRunGate
      ? new WorkflowStepMemoContext({
          runId,
          epoch: effectiveEpoch,
          teamId: String(app.teamId),
          ...chatSource,
          chatId: preparedRound.chatId,
          responseChatItemId: preparedRound.responseChatItemId,
          canPersistMemos: preparedRound.shouldPersistChatRound,
          trackRedisGate: true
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
      variables: {},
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
      ...(stepMemoContext ? { stepMemoContext } : {}),
      runAnchorTime: slotTime
    });

    // 服务端停机触发的中止：若启用阶段二恢复且非用户主动停止、无在途非幂等写且未达代次上限，优先交接给 epoch + 1 接力续跑。
    const interruptedByShutdown = Boolean(
      stopped && !stoppedByUser && getWorkflowShutdownSignal().aborted
    );
    if (interruptedByShutdown && ownsRunGate && effectiveEpoch < MAX_WORKFLOW_RECOVERY_EPOCHS) {
      const handoffDecision = await workflowRunGateStore
        .requestHandoffIfSafe({
          runId,
          expectedEpoch: effectiveEpoch,
          maxEpochs: MAX_WORKFLOW_RECOVERY_EPOCHS,
          reason: WORKFLOW_SHUTDOWN_STOP_REASON
        })
        .catch(() => ({ allowed: false as const, reason: 'missing' as const }));
      if (handoffDecision.allowed) {
        try {
          await workflowAsyncMQService.enqueueScheduleTrigger({
            appId: String(app._id),
            slotTime,
            publishedVersionId: app.publishedVersionId,
            epoch: effectiveEpoch + 1
          });
          handedOffToNextEpoch = true;
          return;
        } catch (enqueueError) {
          logger.error('Schedule trigger shutdown handoff enqueue failed', {
            error: enqueueError,
            appId: app._id,
            slotTime,
            runId,
            epoch: effectiveEpoch
          });
          // 入队回执丢失时可能已被 Redis 受理或被继任者接管：仅明确确认未入队且闸门未变才回退当前代次落盘。
          let confirmedNotEnqueued = false;
          try {
            const [gateAfterError, nextJobExists] = await Promise.all([
              workflowRunGateStore.getGate(runId),
              workflowAsyncMQService.hasScheduleJob({
                appId: String(app._id),
                slotTime,
                epoch: effectiveEpoch + 1
              })
            ]);
            confirmedNotEnqueued = Boolean(
              gateAfterError &&
              gateAfterError.epoch === effectiveEpoch &&
              !gateAfterError.terminalSealed &&
              !nextJobExists
            );
          } catch {
            confirmedNotEnqueued = false;
          }
          if (!confirmedNotEnqueued) {
            handedOffToNextEpoch = true;
            return;
          }
          await workflowRunGateStore
            .patchMetadata({
              runId,
              epoch: effectiveEpoch,
              handoffRequested: false,
              handoffReason: ''
            })
            .catch(() => undefined);
        }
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
      chatId: preparedRound?.chatId,
      usageId,
      slotTime
    };
    // 积分不足、权限或用户配置等预期业务错误降级为 info，避免污染系统 error 监控。
    if (isExpectedBusinessError(error)) {
      logger.info('Schedule trigger workflow run failed', logPayload);
    } else {
      logger.error('Schedule trigger workflow run failed', logPayload);
    }

    const canSettleFailure = await claimScheduledTerminalAuthority();
    if (
      canSettleFailure &&
      !chatRoundFinalized &&
      preparedRound?.shouldPersistChatRound &&
      preparedRound.shouldFinalizePreparedRound
    ) {
      try {
        await failChatRound({
          ...chatSource,
          chatId: preparedRound.chatId,
          responseChatItemId: preparedRound.responseChatItemId,
          error,
          ...(epochClaimed && generationGuard ? { generationGuard } : {})
        });
      } catch (failError) {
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
    if (gateHeartbeatTimer !== undefined) {
      clearInterval(gateHeartbeatTimer);
      gateHeartbeatTimer = undefined;
    }
    if (ownsRunGate && !handedOffToNextEpoch && terminalAuthorityClaimed) {
      await workflowRunGateStore
        .deleteGateIfEpochMatches({ runId, expectedEpoch: effectiveEpoch })
        .catch(() => undefined);
    }
    // 时间槽推进已在入队前由扫描侧 CAS 完成，此处只释放本轮生成租约且不覆盖主结果/主异常。
    if (preparedRound?.releaseGenerationLease) {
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
