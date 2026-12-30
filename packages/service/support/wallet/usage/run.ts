import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { createChatUsageRecord, getChatUsageOrigin } from './controller';

type RunOwner = { teamId: string; tmbId: string; usageId?: string };

/** 工作流使用已鉴权的运行对象，续跑时沿用原账单的归属校验。 */
export const openWorkflowUsage = ({
  teamId,
  tmbId,
  usageId,
  runningAppInfo: { name, sourceType, sourceId },
  source,
  debug,
  isWorkflowTool
}: RunOwner & {
  runningAppInfo: { name: string; sourceType: ChatSourceTypeEnum; sourceId: string };
  source: UsageSourceEnum;
  debug: boolean;
  isWorkflowTool?: boolean;
}) =>
  createChatUsageRecord({
    teamId,
    tmbId,
    usageId,
    appName: name,
    ...getChatUsageOrigin({
      relatedObjectName: name,
      source,
      debug,
      isWorkflowTool,
      appId: sourceType === ChatSourceTypeEnum.app ? sourceId : undefined,
      skillId: sourceType === ChatSourceTypeEnum.skillEdit ? sourceId : undefined
    })
  });

const appActions = {
  scheduled: {
    usageCategory: 'appRun',
    usageScene: 'appUsage',
    sourceChannel: 'cronJob',
    source: UsageSourceEnum.cronJob
  },
  debugNode: {
    usageCategory: 'debug',
    usageScene: 'node',
    sourceChannel: 'web',
    source: UsageSourceEnum.fastgpt
  },
  workflowBuilder: {
    usageCategory: 'buildAssist',
    usageScene: 'workflowBuilder',
    sourceChannel: 'internal',
    source: UsageSourceEnum.fastgpt
  }
} as const;

export const openAppUsage = ({
  action,
  appId,
  appName,
  teamId,
  tmbId,
  usageId
}: RunOwner & {
  appId: string;
  appName: string;
  action: keyof typeof appActions;
}) =>
  createChatUsageRecord({
    ...appActions[action],
    appId,
    appName,
    teamId,
    tmbId,
    usageId,
    relatedObjectType: 'app',
    relatedObjectId: appId,
    relatedObjectName: appName
  });
