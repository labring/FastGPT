import { setCron } from '@fastgpt/service/common/system/cron';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { reconcileDatasetTrainingDocuments } from '@/service/core/dataset/training/documentReconcile';
import { clearTmpUploadFiles } from '@fastgpt/service/common/file/utils';
import { checkInvalidDatasetData, checkInvalidVector } from './cronTask';
import { checkTimerLock } from '@fastgpt/service/common/system/timerLock/utils';
import { timerLockService } from '@fastgpt/service/common/system/timerLock/service';
import { TimerIdEnum } from '@fastgpt/service/common/system/timerLock/constants';
import { addHours } from 'date-fns';
import { getScheduleTriggerApp } from '@/service/core/app/utils';
import { cronJob as sandboxCronJob } from '@fastgpt/service/core/ai/sandbox/application/cron';
import { clearExpiredS3FilesCron } from '@fastgpt/service/common/s3/lifecycle/cleanup';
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

  setCron({
    time: '30 */1 * * *',
    cb: async () => {
      if (
        await checkTimerLock({
          timerId: TimerIdEnum.checkInvalidVector,
          lockMinuted: 59
        })
      ) {
        checkInvalidVector(addHours(new Date(), -6), addHours(new Date(), -2));
      }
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
  clearExpiredS3FilesCron();
  sandboxCronJob();
  modelStatusProbeCron();
  wechatPollingReconcileCron();
};
