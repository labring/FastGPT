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
import { recoverModelIssueScans } from '@fastgpt/service/core/ai/model/issueScan';
import { startMqRecovery } from '@fastgpt/service/common/system/mqRecovery';
import { recoverTeamDeleteJobs } from '@fastgpt/service/support/user/team/delete';
import { recoverAppDeleteJobs } from '@fastgpt/service/core/app/delete';
import { recoverDatasetDeleteJobs } from '@fastgpt/service/core/dataset/delete';
import { resumeMarkedSkillDeleteJobs } from '@fastgpt/service/core/ai/skill/delete';
import { resumePendingSkillCreationJobs } from '@fastgpt/service/core/ai/skill/manage/creation';
import { resumeAllWechatPolling } from '@fastgpt/service/support/outLink/wechat/mq';

const logger = getLogger(LogCategories.SYSTEM);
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
  const runWithTimerLock = async ({
    timerId,
    lockMinuted
  }: {
    timerId: string;
    lockMinuted: number;
  }) => {
    if (await checkTimerLock({ timerId, lockMinuted })) {
      await getScheduleTriggerApp();
    }
  };

  setCron({
    time: '0 */1 * * *',
    cb: async () => {
      await runWithTimerLock({
        timerId: TimerIdEnum.scheduleTriggerApp,
        lockMinuted: 59
      }).catch((error) => {
        logger.error('Scheduled trigger app scan failed', { error });
      });
    }
  });

  // 启动期补扫使用独立 5 分钟短锁，既避免多副本同时发布引发重复扫描，也不占用 59 分钟整点锁而错过下次整点触发。
  void runWithTimerLock({
    timerId: `${TimerIdEnum.scheduleTriggerApp}:startup`,
    lockMinuted: 5
  }).catch((error) => {
    logger.error('Startup scheduled trigger app scan failed', { error });
  });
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

export const startCron = () => {
  setClearTmpUploadFilesCron();
  clearInvalidDataCron();
  scheduleTriggerAppCron();
  setVectorCleanupCron();
  sandboxCronJob();
  modelStatusProbeCron();
  startMqRecovery({
    scope: 'app',
    tasks: {
      modelIssueScan: recoverModelIssueScans,
      wechatPolling: resumeAllWechatPolling,
      teamDelete: recoverTeamDeleteJobs,
      appDelete: recoverAppDeleteJobs,
      datasetDelete: recoverDatasetDeleteJobs,
      skillCreate: resumePendingSkillCreationJobs,
      skillDelete: resumeMarkedSkillDeleteJobs,
      datasetTraining: reconcileDatasetTrainingDocuments,
      s3FileDelete: clearExpiredMinioFiles
    }
  });
};
