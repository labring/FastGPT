import { getErrText } from '@fastgpt/global/common/error/utils';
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
import { getLogger } from '@fastgpt/service/common/logger';
import { MongoApp } from '@fastgpt/service/core/app/schema';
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
import { createWorkflowResourceContext } from '@fastgpt/service/core/workflow/dispatch/context/resource';

const logger = getLogger();

export const getScheduleTriggerApp = async () => {
  const startAt = new Date();
  logger.info('Schedule trigger scan started', { startAt });

  // 1. Find all the app
  const apps = await retryFn(() => {
    return MongoApp.find(
      {
        scheduledTriggerConfig: { $exists: true },
        scheduledTriggerNextTime: { $lte: new Date() }
      },
      {
        _id: 1,
        scheduledTriggerConfig: 1,
        scheduledTriggerNextTime: 1,
        name: 1,
        teamId: 1,
        tmbId: 1,
        publishedVersionId: 1
      }
    ).lean();
  });
  logger.info('Schedule trigger scan completed', { dueCount: apps.length, startAt });

  /** 绑定扫描时的发布版本、调度配置和到期时间，避免并发重新发布后被旧回写/清理覆盖。 */
  const buildScheduleMatchFilter = (app: (typeof apps)[number]) => ({
    _id: app._id,
    publishedVersionId: app.publishedVersionId ?? null,
    scheduledTriggerNextTime: app.scheduledTriggerNextTime,
    'scheduledTriggerConfig.cronString': app.scheduledTriggerConfig?.cronString ?? null,
    'scheduledTriggerConfig.timezone': app.scheduledTriggerConfig?.timezone ?? null
  });

  // 2. Run apps
  await batchRun({
    arr: apps,
    fn: async (app) => {
      if (!app.scheduledTriggerConfig) return;
      const scheduleMatchFilter = buildScheduleMatchFilter(app);

      // 历史或外部写入的非法 Cron/时区直接摘除下次触发时间，避免调度器死循环空转。
      if (!parseCronNextTime(app.scheduledTriggerConfig)) {
        logger.error('Invalid scheduled trigger config, disabling next run', {
          appId: app._id,
          appName: app.name,
          teamId: app.teamId,
          invalidField: !cronParser2Fields(app.scheduledTriggerConfig.cronString)
            ? 'cronString'
            : 'timezone'
        });
        await MongoApp.updateOne(scheduleMatchFilter, {
          $unset: { scheduledTriggerNextTime: '' }
        }).catch((err) => {
          logger.error('Schedule trigger disable invalid next time failed', {
            error: err,
            appId: app._id,
            appName: app.name
          });
        });
        return;
      }

      const chatId = getNanoid();
      const responseChatItemId = getNanoid(24);
      let chatRoundFinalized = false;

      // Get app latest version
      const workflowVersion = await retryFn(() => getAppLatestVersion(app._id, app));
      const { versionId, nodes, edges, chatConfig, resources } = workflowVersion;
      const userQuery: UserChatItemValueItemType[] = [
        {
          text: {
            content: app.scheduledTriggerConfig.defaultPrompt || ''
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

      const usageId = await retryFn(() =>
        createChatUsageRecord({
          appName: app.name,
          appId: app._id,
          teamId: app.teamId,
          tmbId: app.tmbId,
          source: UsageSourceEnum.cronJob
        })
      );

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
        responseChatItemId
      });

      const saveChatRound = async ({
        error,
        durationSeconds = 0,
        assistantResponses = [],
        system_memories,
        customFeedbacks,
        workflowRuntimeSummary
      }: {
        error?: any;
        durationSeconds?: number;
        assistantResponses?: AIChatItemValueItemType[];
        system_memories?: Record<string, any>;
        customFeedbacks?: string[];
        workflowRuntimeSummary?: WorkflowRuntimeSummaryType;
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
          workflowRuntimeSummary
        };

        await finalizeChatRound(saveParams);
        chatRoundFinalized = true;
      };

      try {
        if (preparedRound.stopped) {
          return;
        }
        const {
          assistantResponses,
          durationSeconds,
          system_memories,
          customFeedbacks,
          workflowRuntimeSummary
        } = await retryFn(async () => {
          return dispatchWorkFlow({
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
            }
          });
        });

        // Save chat
        await saveChatRound({
          error: workflowRuntimeSummary?.errorText,
          durationSeconds,
          assistantResponses,
          system_memories,
          customFeedbacks,
          workflowRuntimeSummary
        });
      } catch (error) {
        logger.error('Schedule trigger workflow run failed', {
          error,
          appId: app._id,
          appName: app.name,
          teamId: app.teamId,
          tmbId: app.tmbId,
          chatId,
          usageId
        });

        if (!chatRoundFinalized && preparedRound?.shouldPersistChatRound) {
          if (preparedRound.shouldFinalizePreparedRound) {
            await failChatRound({
              ...chatSource,
              chatId: preparedRound.chatId,
              responseChatItemId: preparedRound.responseChatItemId,
              error
            }).catch();
          }
        }
      } finally {
        try {
          // update next time
          const nextTime = parseCronNextTime(app.scheduledTriggerConfig);
          await (
            nextTime
              ? retryFn(() =>
                  MongoApp.updateOne(scheduleMatchFilter, {
                    $set: { scheduledTriggerNextTime: nextTime }
                  })
                )
              : MongoApp.updateOne(scheduleMatchFilter, {
                  $unset: { scheduledTriggerNextTime: '' }
                })
          ).catch((err) => {
            logger.error('Schedule trigger update next time failed', {
              error: err,
              appId: app._id,
              appName: app.name,
              nextTime
            });
          });
        } finally {
          await preparedRound?.releaseGenerationLease?.();
        }
      }
    },
    batchSize: 50
  });
};
