/**
 * 沙盒业务层：注册 sandbox 统一运行态定时备份/闲置暂停、冷归档、stale operation 恢复、孤儿对账与存量温盘补备任务。
 * 只负责 cron 调度和锁控制，具体生命周期与清理流程交给对应业务服务。
 */
import { getLogger, LogCategories } from '../../../../common/logger';
import { setCron } from '../../../../common/system/cron';
import { TimerIdEnum } from '../../../../common/system/timerLock/constants';
import { checkTimerLock } from '../../../../common/system/timerLock/utils';
import { isAgentSandboxOpenSandboxConfigured } from '../config';
import { archiveInactiveSandboxes } from './archive';
import { backfillLegacyStoppedSandboxes } from './backupBackfill';
import { stopInactiveSandboxes } from './backupStop';
import { retryStaleArchivingSandboxes, retryStaleSandboxActivations } from './lifecycle/service';
import {
  reconcileOrphanSandboxResources,
  retryStaleDeletingSandboxes,
  retryStaleStoppingSandboxes
} from './resource';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);

/** 注册 sandbox 运行态维护（闲置暂停+定时直备）、冷归档、异常状态回收、孤儿资源对账与存量温盘补备任务。 */
export const cronJob = async () => {
  const register = (cfg: {
    time: string;
    timerId: TimerIdEnum;
    lockMinuted: number;
    errorMsg: string;
    run: () => Promise<unknown>;
  }) => {
    setCron({
      time: cfg.time,
      cb: async () => {
        if (!isAgentSandboxOpenSandboxConfigured()) return;
        const locked = await checkTimerLock({ timerId: cfg.timerId, lockMinuted: cfg.lockMinuted });
        if (!locked) return;
        await cfg.run().catch((error) => logger.error(cfg.errorMsg, { error }));
      }
    });
  };

  register({
    time: '*/10 * * * *',
    timerId: TimerIdEnum.stopInactiveSandboxes,
    lockMinuted: 9,
    errorMsg: 'Sandbox running maintenance cron failed',
    run: () => stopInactiveSandboxes()
  });
  register({
    time: '0 */1 * * *',
    timerId: TimerIdEnum.archiveInactiveSandboxes,
    // 预留 5 分钟缓冲，覆盖 MongoDB TTL 清理间隔与副本时钟偏差，避免整点误跳过下一轮。
    lockMinuted: 55,
    errorMsg: 'Sandbox archive cron failed',
    run: () => archiveInactiveSandboxes()
  });
  register({
    time: '*/10 * * * *',
    timerId: TimerIdEnum.recoverStaleSandboxOperations,
    lockMinuted: 9,
    errorMsg: 'Sandbox stale lifecycle recovery cron failed',
    run: () =>
      Promise.all([
        retryStaleArchivingSandboxes(),
        retryStaleStoppingSandboxes(),
        retryStaleDeletingSandboxes(),
        retryStaleSandboxActivations()
      ])
  });
  register({
    time: '*/30 * * * *',
    timerId: TimerIdEnum.reconcileOrphanSandboxResources,
    lockMinuted: 25,
    errorMsg: 'Sandbox orphan reconciliation cron failed',
    run: () => reconcileOrphanSandboxResources()
  });
  register({
    time: '*/10 * * * *',
    timerId: TimerIdEnum.periodicBackupSandboxes,
    lockMinuted: 9,
    errorMsg: 'Sandbox legacy stopped backfill cron failed',
    run: () => backfillLegacyStoppedSandboxes()
  });
};
