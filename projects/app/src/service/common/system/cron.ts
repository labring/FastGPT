import { recoverDatasetRebuilds } from '@fastgpt/service/core/dataset/training/rebuild';
import { recoverDatasetTrainingPauses } from '@fastgpt/service/core/dataset/training/runtime';
import { setCron } from '@fastgpt/service/common/system/cron';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { clearTmpUploadFiles } from '@fastgpt/service/common/file/utils';
import { processVectorTasks } from '@fastgpt/service/core/dataset/vectorTask/service';
import { checkInvalidDatasetData } from './cronTask';
import { checkTimerLock } from '@fastgpt/service/common/system/timerLock/utils';
import { timerLockService } from '@fastgpt/service/common/system/timerLock/service';
import { TimerIdEnum } from '@fastgpt/service/common/system/timerLock/constants';
import { addHours } from 'date-fns';
import { getScheduleTriggerApp } from '@/service/core/app/utils';
import { cronJob as sandboxCronJob } from '@fastgpt/service/core/ai/sandbox/application/cron';
import { clearExpiredMinioFiles } from '@fastgpt/service/common/s3/lifecycle/cleanup';
import { checkAndRunModelStatusProbe } from '@fastgpt/service/core/ai/modelStatus/service';
import {
  isMarketplaceEnabledForPresets,
  syncModelPresetsFromMarketplace
} from '@fastgpt/service/core/ai/model/preset/service';
import { appEnv } from '@/env';
import { recoverModelIssueScans } from '@fastgpt/service/core/ai/model/issueScan';
import { startMqRecovery } from '@fastgpt/service/common/system/mqRecovery';
import { recoverTeamDeleteJobs } from '@fastgpt/service/support/user/team/delete';
import { recoverPermissionSwitches } from '@fastgpt/service/support/permission/collection/enable';
import { enqueueDatasetPermissionSync } from '@fastgpt/service/core/dataset/datasetPermissionSync';
import { recoverChatCleanups } from '@fastgpt/service/core/chat/delete';
import { recoverAppDeleteJobs } from '@fastgpt/service/core/app/delete';
import { recoverCollectionDeleteJobs } from '@fastgpt/service/core/dataset/collection/delete';
import { recoverDatasetDeleteJobs } from '@fastgpt/service/core/dataset/delete';
import { resumeMarkedSkillDeleteJobs } from '@fastgpt/service/core/ai/skill/delete';
import { resumePendingSkillCreationJobs } from '@fastgpt/service/core/ai/skill/manage/creation';
import { resumeAllWechatPolling } from '@fastgpt/service/support/outLink/wechat/mq';
import {
  startCoreOceanBaseTtlCron,
  type OceanBaseTtlCronHandle
} from '@fastgpt/service/common/db/oceanbaseTtl';

const logger = getLogger(LogCategories.SYSTEM);
let activeOceanBaseTtlCron: OceanBaseTtlCronHandle | undefined;
// Clear tmp upload files every ten minutes
const setClearTmpUploadFilesCron = () => {
  // Clear tmp upload files every ten minutes
  setCron({
    time: '*/10 * * * *',
    cb: () => {
      clearTmpUploadFiles();
    }
  });
};

const clearInvalidDataCron = () => {
  setCron({
    time: '10 */1 * * *',
    cb: async () => {
      if (
        await checkTimerLock({
          timerId: TimerIdEnum.checkInvalidDatasetData,
          lockMinuted: 59
        })
      ) {
        checkInvalidDatasetData(addHours(new Date(), -6), addHours(new Date(), -2));
      }
    }
  });
};

/** 向量清理直接处理 Mongo 登记，不投递 MQ，保留原有业务周期。 */
const setVectorCleanupCron = () => {
  setCron({
    time: '*/10 * * * *',
    cb: () =>
      processVectorTasks().catch((error) =>
        logger.error('Scheduled vector cleanup failed', { error })
      )
  });
};

// Run app timer trigger every hour
const scheduleTriggerAppCron = () => {
  const runWithTimerLock = async (lockMinuted: number) => {
    if (
      await checkTimerLock({
        timerId: TimerIdEnum.scheduleTriggerApp,
        lockMinuted
      })
    ) {
      await getScheduleTriggerApp();
    }
  };

  setCron({
    time: '0 */1 * * *',
    cb: async () => {
      await runWithTimerLock(59).catch((error) => {
        logger.error('Scheduled trigger app scan failed', { error });
      });
    }
  });

  // 启动期补扫复用同一 `TimerIdEnum.scheduleTriggerApp` 锁，确保滚动升级期间与旧版本 59 分钟整点锁严格互斥；
  // 锁时长收口到当前小时剩余分钟数（58 - 当前分钟，预留 1 分钟防时钟漂移），临近整点时交由下一次整点触发。
  const startupLockMinuted = 58 - new Date().getMinutes();
  if (startupLockMinuted > 0) {
    void runWithTimerLock(startupLockMinuted).catch((error) => {
      logger.error('Startup scheduled trigger app scan failed', { error });
    });
  }
};

/** 每分钟先获取 timer lock，进入后由服务层统一校验开关与探测间隔。 */
const modelStatusProbeCron = () => {
  setCron({
    time: '*/1 * * * *',
    cb: async () => {
      const lease = await timerLockService.acquireLease({
        timerId: TimerIdEnum.modelStatusProbe,
        // 正常完成后会主动释放；10 分钟只作为进程异常退出时的兜底 TTL。
        lockMinuted: 10
      });
      if (lease) {
        try {
          await checkAndRunModelStatusProbe();
        } finally {
          await timerLockService
            .releaseLock({
              timerId: lease.timerId,
              ownerToken: lease.ownerToken
            })
            .catch((error) => {
              logger.warn('Failed to release model status probe timer lock', {
                timerId: lease.timerId,
                error
              });
            });
        }
      }
    }
  });
};

/** 每小时检查一次插件市场模型预设增量更新；禁用市场或网络不可达时静默跳过。 */
const syncModelPresetCron = () => {
  setCron({
    time: '15 */1 * * *',
    cb: async () => {
      const marketplaceEnabled = isMarketplaceEnabledForPresets({
        disableMarketplace: appEnv.DISABLE_MARKETPLACE
      });
      if (!marketplaceEnabled) return;

      const lease = await timerLockService.acquireLease({
        timerId: TimerIdEnum.syncModelPreset,
        lockMinuted: 10
      });
      if (!lease) return;

      try {
        await syncModelPresetsFromMarketplace({
          trigger: 'cron',
          marketplaceEnabled
        });
      } finally {
        await timerLockService
          .releaseLock({
            timerId: lease.timerId,
            ownerToken: lease.ownerToken
          })
          .catch((error) => {
            logger.warn('Failed to release model preset sync timer lock', {
              timerId: lease.timerId,
              error
            });
          });
      }
    }
  });
};

export const startCron = () => {
  setClearTmpUploadFilesCron();
  clearInvalidDataCron();
  scheduleTriggerAppCron();
  setVectorCleanupCron();
  activeOceanBaseTtlCron?.stop();
  activeOceanBaseTtlCron = startCoreOceanBaseTtlCron();
  sandboxCronJob();
  modelStatusProbeCron();
  syncModelPresetCron();
  startMqRecovery({
    scope: 'app',
    tasks: {
      modelIssueScan: recoverModelIssueScans,
      wechatPolling: resumeAllWechatPolling,
      teamDelete: recoverTeamDeleteJobs,
      appDelete: recoverAppDeleteJobs,
      chatCleanup: recoverChatCleanups,
      collectionPermissions: (assertValid) =>
        recoverPermissionSwitches(assertValid, enqueueDatasetPermissionSync),
      collectionDelete: recoverCollectionDeleteJobs,
      datasetDelete: recoverDatasetDeleteJobs,
      skillCreate: resumePendingSkillCreationJobs,
      skillDelete: resumeMarkedSkillDeleteJobs,
      datasetRebuild: recoverDatasetRebuilds,
      datasetTraining: reconcileDatasetTrainingDocuments,
      datasetTrainingPause: recoverDatasetTrainingPauses,
      s3FileDelete: clearExpiredMinioFiles
    }
  });
};
