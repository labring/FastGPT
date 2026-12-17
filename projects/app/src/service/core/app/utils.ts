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
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import type { ChatGenerationEpochGuard } from '@fastgpt/dal/db/repos/chat/repo.type';
import { workflowAsyncMQService } from '@fastgpt/dal/redis/bullmq/services/workflowAsync';
import { getAppLatestVersion } from '@fastgpt/service/core/app/version/controller';
import {
  failChatRound,
  finalizeChatRound,
  type Props as SaveChatProps
} from '@fastgpt/service/core/chat/saveChat';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { dispatchWorkFlow } from '@fastgpt/service/core/workflow/dispatch';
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
 * 执行单次定时触发应用的工作流（供 `workflowAsync` Worker 与单测直接调用）。
 *
 * 运行前按 `appId` 实时读取活跃应用及定时配置；直接单次调用 `dispatchWorkFlow`（不包外层 `retryFn`），
 * 失败时落盘 `failChatRound` 并原样向上抛错，由队列 `attempts: 1` 终结当前 Job。
 */
export const runScheduledTriggerApp = async ({
  appId,
  slotTime,
  publishedVersionId
}: {
  appId: string;
  slotTime: number;
  publishedVersionId?: string;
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

  const chatId = getNanoid();
  const responseChatItemId = getNanoid(24);
  let chatRoundFinalized = false;

  // 2. 加载最新已发布版本、整理输入文件配额、创建用量记录并预置本轮对话状态。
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

  // 计费记录写入非幂等，不包裹外层 retryFn，避免网络抖动时生成重复账单。
  const usageId = await createChatUsageRecord({
    appName: app.name,
    appId: app._id,
    teamId: app.teamId,
    tmbId: app.tmbId,
    source: UsageSourceEnum.cronJob
  });

  const userContent: UserChatItemType & { dataId?: string } = {
    obj: ChatRoleEnum.Human,
    value: workflowQuery
  };
  const chatSource = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: String(app._id)
  };

  const preparedRound = await preChatRound({
    ...chatSource,
    chatId,
    teamId: String(app.teamId),
    tmbId: String(app.tmbId),
    source: ChatSourceEnum.cronJob,
    userContent,
    responseChatItemId,
    resolveInteractiveCheckpoint: false
  });

  const generationGuard: ChatGenerationEpochGuard | undefined =
    preparedRound.shouldPersistChatRound && preparedRound.runId && preparedRound.epoch
      ? { genRunId: preparedRound.runId, genEpoch: preparedRound.epoch }
      : undefined;
  let epochClaimed = false;
  if (generationGuard && !preparedRound.stopped) {
    epochClaimed = await injectRepo(ChatRepoToken).claimGenerationEpoch({
      data: {
        ...chatSource,
        chatId: preparedRound.chatId,
        genRunId: generationGuard.genRunId,
        genEpoch: generationGuard.genEpoch,
        replaceDifferentRun: generationGuard.genEpoch === 1
      }
    });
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
    if (!preparedRound.shouldFinalizePreparedRound) {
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

  // 3. 单次直接运行工作流并落盘终态；禁止外层 retryFn 重放非幂等工作流。
  try {
    if (preparedRound.stopped) {
      return;
    }
    const {
      assistantResponses,
      durationSeconds,
      system_memories,
      customFeedbacks,
      workflowRuntimeSummary,
      stopped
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
      ...(preparedRound.runId ? { runId: preparedRound.runId } : {})
    });

    // 服务端停机触发的中止：保留部分输出的同时落库显式中断错误与会话元数据，避免与正常完成混淆。
    const interruptedByShutdown = Boolean(stopped && getWorkflowShutdownSignal().aborted);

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
      chatId: preparedRound.chatId,
      usageId,
      slotTime
    };
    // 积分不足、权限或用户配置等预期业务错误降级为 info，避免污染系统 error 监控。
    if (isExpectedBusinessError(error)) {
      logger.info('Schedule trigger workflow run failed', logPayload);
    } else {
      logger.error('Schedule trigger workflow run failed', logPayload);
    }

    if (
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
