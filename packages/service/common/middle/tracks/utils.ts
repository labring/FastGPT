import { isProVersion } from '../../system/constants';
import type {
  PushTrackTeamType,
  PushTrackUserType,
  WorkflowBuilderTrackData
} from '@fastgpt/global/common/middle/tracks/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import { TrackRepoToken } from '@fastgpt/dal/db/repos/track/repo';
import { TrackEnum } from '@fastgpt/global/common/middle/tracks/constants';
import type { OAuthEnum } from '@fastgpt/global/support/user/constant';
import type { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { getAppLatestVersion } from '../../../core/app/version/controller';
import { type ShortUrlParams } from '@fastgpt/global/support/marketing/type';
import { differenceInDays } from 'date-fns';
import { getLogger, LogCategories } from '../../logger';
import { DailyActiveDedupeCache } from '@fastgpt/dal/redis/caches';
import type {
  TeamEnterpriseAuthStatusEnum,
  TeamEnterpriseAuthStatusReadType,
  TeamEnterpriseAuthTaskStatusReadType
} from '@fastgpt/global/support/user/team/enterpriseAuth/constant';
import type { StandardSubLevelEnum } from '@fastgpt/global/support/wallet/sub/constants';

const logger = getLogger(LogCategories.EVENT.TRACK);
const dailyActiveDedupeCache = new DailyActiveDedupeCache({ logger });
const trackRepo = injectRepo(TrackRepoToken);

type AccountCancellationTrackData = PushTrackUserType & {
  userId: string;
  operatorUserId: string;
  operatorType: 'self' | 'system' | 'admin';
  requestSource: 'self' | 'admin';
  requestedAt: Date;
  scheduledCancelAt: Date;
  finalizedAt?: Date;
  verificationMethod?: string;
  verificationProvider?: string;
  affectedTeamIds?: string[];
  requestId?: string;
  cronExecutionId?: string;
};

/** 提取埋点身份；账号事件只保留 uid，团队事件保留团队及成员，业务字段放入 data。 */
const createTrack = ({ event, data }: { event: TrackEnum; data: Record<string, any> }) => {
  if (!isProVersion()) return;
  logger.debug('Enqueue track event', {
    event,
    ...data
  });

  const { uid, teamId, tmbId, ...props } = data;

  return trackRepo.create({
    data: {
      event,
      ...(uid !== undefined ? { uid } : { teamId, tmbId }),
      data: props
    }
  });
};

type CountTrackEntry =
  | {
      event: typeof TrackEnum.workflowBuilderClick;
      key: string;
      data: { createTime: Date };
    }
  | {
      event: typeof TrackEnum.datasetSearch;
      key: string;
      data: { teamId: string; datasetId: string };
    }
  | {
      event: typeof TrackEnum.teamChatQPM;
      key: string;
      data: { teamId: string };
    };

// Run times
const pushCountTrack = ({ event, key, data }: CountTrackEntry) => {
  if (!isProVersion()) return;
  logger.debug('Enqueue track counter event', {
    event,
    key
  });

  if (!global.countTrackQueue) {
    global.countTrackQueue = new Map();
  }

  const value = global.countTrackQueue.get(key);
  if (value) {
    global.countTrackQueue.set(key, {
      ...value,
      count: value.count + 1
    });
  } else {
    global.countTrackQueue.set(key, {
      event,
      data,
      count: 1
    });
  }
};

export const pushTrack = {
  /** 入口每次点击累加一次，按发生时的 UTC 小时分桶，不保存团队或成员信息。 */
  workflowBuilderClick: () => {
    const hour = new Date();
    hour.setUTCMinutes(0, 0, 0);
    pushCountTrack({
      event: TrackEnum.workflowBuilderClick,
      key: `${TrackEnum.workflowBuilderClick}_${hour.getTime()}`,
      data: { createTime: hour }
    });
  },
  /** 固定字段逐条落库；拒绝额外参数进入埋点，采集失败不影响业务执行。 */
  workflowBuilder: async ({ teamId, tmbId, appId, chatId, event }: WorkflowBuilderTrackData) => {
    if (!isProVersion()) return;
    try {
      await createTrack({ event, data: { teamId, tmbId, appId, chatId } });
    } catch {
      logger.warn('Failed to record Workflow Builder track', {
        teamId,
        tmbId,
        appId,
        chatId,
        event
      });
    }
  },
  login: (data: PushTrackUserType & { type: `${OAuthEnum}` | 'password' | 'code' }) => {
    return createTrack({
      event: TrackEnum.login,
      data
    })?.then(() => {
      pushTrack.dailyUserActive({
        uid: data.uid
      });
    });
  },
  dailyUserActive: async (data: PushTrackUserType) => {
    try {
      const today = new Date().toISOString().split('T')[0];
      const shouldRecord = await dailyActiveDedupeCache.shouldRecord({
        uid: data.uid,
        date: today
      });
      if (!shouldRecord) return;

      return createTrack({
        event: TrackEnum.dailyUserActive,
        data
      });
    } catch (error) {
      logger.error('Failed to record daily active user', { error });
    }
  },
  createApp: (
    data: PushTrackTeamType &
      ShortUrlParams & {
        type: AppTypeEnum;
        appId: string;
      }
  ) => {
    return createTrack({
      event: TrackEnum.createApp,
      data
    });
  },
  createDataset: (data: PushTrackTeamType & { type: DatasetTypeEnum }) => {
    return createTrack({
      event: TrackEnum.createDataset,
      data
    });
  },
  countAppNodes: async (data: PushTrackTeamType & { appId: string }) => {
    try {
      const { nodes } = await getAppLatestVersion(data.appId);
      const nodeTypeList = nodes.map((node) => ({
        type: node.flowNodeType,
        pluginId: node.pluginId
      }));
      return createTrack({
        event: TrackEnum.appNodes,
        data: {
          ...data,
          nodeTypeList
        }
      });
    } catch {}
  },
  runSystemTool: (
    data: PushTrackTeamType & { toolId: string; result: 1 | 0; usagePoint?: number; msg?: string }
  ) => {
    return createTrack({
      event: TrackEnum.runSystemTool,
      data
    });
  },
  datasetSearch: (data: { teamId: string; datasetIds: string[] }) => {
    const teamId = data.teamId.trim();
    if (!teamId) return;
    data.datasetIds.forEach((rawDatasetId) => {
      const datasetId = rawDatasetId.trim();
      if (!datasetId) return;
      pushCountTrack({
        event: TrackEnum.datasetSearch,
        key: `${TrackEnum.datasetSearch}_${datasetId}`,
        data: {
          teamId,
          datasetId
        }
      });
    });
  },
  teamChatQPM: (data: { teamId: string }) => {
    const teamId = data.teamId.trim();
    if (!teamId) return;
    pushCountTrack({
      event: TrackEnum.teamChatQPM,
      key: `${TrackEnum.teamChatQPM}_${teamId}`,
      data: {
        teamId
      }
    });
  },
  enterpriseAuthStart: (
    data: PushTrackTeamType & {
      result: 'success' | 'failed';
      status?: TeamEnterpriseAuthStatusReadType;
      taskStatus?: TeamEnterpriseAuthTaskStatusReadType;
      errorCode?: string;
      hasCurrentTask?: boolean;
    }
  ) => {
    return createTrack({
      event: TrackEnum.enterpriseAuthStart,
      data
    });
  },
  enterpriseAuthBenefitGrant: (
    data: PushTrackTeamType & {
      status?: `${TeamEnterpriseAuthStatusEnum}`;
      taskId?: string;
      billId?: string;
      standSubLevel: `${StandardSubLevelEnum}`;
      durationDay: number;
      totalPoints: number;
      grantedPlanCount: number;
    }
  ) => {
    return createTrack({
      event: TrackEnum.enterpriseAuthBenefitGrant,
      data
    });
  },
  accountCancellationSubmitSuccess: (
    data: AccountCancellationTrackData & {
      operatorType: 'self';
      requestSource: 'self';
      verificationMethod: string;
      affectedTeamIds: string[];
    }
  ) => {
    return createTrack({
      event: TrackEnum.accountCancellationSubmitSuccess,
      data
    });
  },
  accountCancellationCancelSuccess: (
    data: AccountCancellationTrackData & {
      operatorType: 'self';
      requestSource: 'self';
    }
  ) => {
    return createTrack({
      event: TrackEnum.accountCancellationCancelSuccess,
      data
    });
  },
  accountCancellationFinalizeSuccess: (
    data: AccountCancellationTrackData & {
      finalizedAt: Date;
    }
  ) => {
    return createTrack({
      event: TrackEnum.accountCancellationFinalizeSuccess,
      data
    });
  },

  // Admin cron job tracks
  subscriptionDeleted: (data: {
    teamId: string;
    subscriptionType: string;
    totalPoints: number;
    usedPoints: number;
    startTime?: Date | null;
    expiredTime: Date;
  }) => {
    return createTrack({
      event: TrackEnum.subscriptionDeleted,
      data: {
        teamId: data.teamId,
        subscriptionType: data.subscriptionType,
        totalPoints: data.totalPoints,
        usedPoints: data.usedPoints,
        activeDays: data.startTime ? differenceInDays(data.expiredTime, data.startTime) : Number.NaN
      }
    });
  },
  freeAccountCleanup: (data: { teamId: string; expiredTime: Date }) => {
    return createTrack({
      event: TrackEnum.freeAccountCleanup,
      data: {
        teamId: data.teamId,
        expiredTime: data.expiredTime
      }
    });
  },
  auditLogCleanup: (data: { teamId: string; retentionDays: number }) => {
    return createTrack({
      event: TrackEnum.auditLogCleanup,
      data: {
        teamId: data.teamId,
        retentionDays: data.retentionDays
      }
    });
  },
  chatHistoryCleanup: (data: { teamId: string; retentionDays: number }) => {
    return createTrack({
      event: TrackEnum.chatHistoryCleanup,
      data: {
        teamId: data.teamId,
        retentionDays: data.retentionDays
      }
    });
  },
  /** @deprecated Legacy Sandbox archive event. Use userSandboxMigration instead. */
  sandboxArchive: (data: {
    provider: string;
    sandboxId: string;
    reason: string;
    source?: string;
  }) => {
    return createTrack({
      event: TrackEnum.sandboxArchive,
      data
    });
  },
  userSandboxMigration: (
    data: {
      runId: string;
      dryRun: boolean;
    } & (
      | { phase: 'started' }
      | {
          phase: 'failure';
          sandboxId: string;
          step:
            | 'prepare_app_target'
            | 'archive_legacy'
            | 'archive_workspace'
            | 'mark_archive_deleting'
            | 'migrate_skill'
            | 'migrate_app'
            | 'delete_sandbox'
            | 'delete_volume'
            | 'verify_archive'
            | 'complete_legacy_record'
            | 'complete_legacy_archive'
            | 'delete_archive'
            | 'delete_legacy_record'
            | 'stop_failed_legacy';
          error: string;
        }
      | {
          phase: 'completed';
          successCount: number;
          failureCount: number;
          durationMs: number;
        }
    )
  ) => {
    return createTrack({
      event: TrackEnum.userSandboxMigration,
      data
    });
  }
};
