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
import { wechatPollingReconcileCron } from '@fastgpt/service/support/outLink/wechat/mq';

const logger = getLogger(LogCategories.SYSTEM);
const datasetQueueLogger = getLogger(LogCategories.MODULE.DATASET.QUEUES);

const setTrainingReconcileCron = () => {
  setCron({
    time: '*/30 * * * *',
    cb: async () => {
      await reconcileDatasetTrainingDocuments().catch((error) => {
        datasetQueueLogger.error('Dataset training reconciliation failed', { error });
      });
    }
  });
};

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

/** 共用调度时间。S3 继续按实例抢锁，向量按存储和单条任务租约领取。 */
const setStorageCleanupCron = () => {
  setTimeout(clearExpiredMinioFiles, 3000);

  const cleanS3 = async () => {
    if (await checkTimerLock({ timerId: TimerIdEnum.clearExpiredMinioFiles, lockMinuted: 9 })) {
      await clearExpiredMinioFiles();
    }
  };

  setCron({
    time: '*/10 * * * *',
    cb: async () => {
      await Promise.all([
        cleanS3().catch((error) => logger.error('Scheduled S3 cleanup failed', { error })),
        processVectorTasks().catch((error) =>
          logger.error('Scheduled vector cleanup failed', { error })
        )
      ]);
    }
  });
};

// Run app timer trigger every hour
const scheduleTriggerAppCron = () => {
  setCron({
    time: '0 */1 * * *',
    cb: async () => {
      if (
        await checkTimerLock({
          timerId: TimerIdEnum.scheduleTriggerApp,
          lockMinuted: 59
        })
      ) {
        getScheduleTriggerApp();
      }
    }
  });
  getScheduleTriggerApp();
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
  setTrainingReconcileCron();
  setClearTmpUploadFilesCron();
  clearInvalidDataCron();
  scheduleTriggerAppCron();
  setStorageCleanupCron();
  sandboxCronJob();
  modelStatusProbeCron();
  wechatPollingReconcileCron();
};
