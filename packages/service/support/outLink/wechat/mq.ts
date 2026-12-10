import { injectRepo } from '@fastgpt/dal/db/container';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import {
  defaultWorkerOptions,
  wechatMQService,
  WECHAT_POLL_JOB_NAME,
  type Job,
  type WechatPollJobData,
  type WechatReplyJobData
} from '@fastgpt/dal/redis/bullmq';
import { getLogger, LogCategories } from '../../../common/logger';
import { ILinkClient, isWechatSessionExpiredResponse } from './ilinkClient';
import { WechatRequestPolicyError } from './request';
import type { WechatConnectionErrorType } from '@fastgpt/global/support/outLink/type';
import { wechatPollingFailureCache } from '@fastgpt/dal/redis/caches';
import { groupMessagesByUser } from './messageParser';
import { batchRun, retryFn, withTimeout } from '@fastgpt/global/common/system/utils';
import { setCron } from '../../../common/system/cron';
import { TimerIdEnum } from '../../../common/system/timerLock/constants';
import { checkTimerLock } from '../../../common/system/timerLock/utils';
import { wechatOutlinkProvider } from './provider';
import { getWechatBindingKey, isActiveWechatConnection } from './utils';

const logger = getLogger(LogCategories.MODULE.OUTLINK.WECHAT);

const MAX_CONSECUTIVE_FAILURES = 5;
const FAILURE_BACKOFF_MS = 10_000;
// 空响应（无消息）时的续链延迟：getUpdates 秒回空包时避免 completed→立即续链 退化成热循环
const EMPTY_POLL_DELAY_MS = 10_000;
const POLL_LOCK_MS = 120_000;
const REPLY_LOCK_MS = 30 * 60_000;
const WECHAT_WORKER_CONCURRENCY = 1000;
// Poll processor 硬超时：防止 worker 活着但 processor hang 导致确定 jobId 永远阻塞
// 应覆盖响应头（35 秒）和响应体（15 秒）时限，并为 Mongo/Redis 操作留余量
const POLL_HARD_TIMEOUT_MS = 120_000;

/* ============ 幂等键 ============ */

// 确定 jobId → BullMQ 自动保证同 shareId 同一时刻只存在一个 poll job（singleton）
// 续链在 worker 'completed' / 'failed' 事件里发起，此时 job 已从 Redis 删除，add 不会冲突
const pollJobId = (shareId: string) => `wechat-poll:${shareId}`;
const replyJobId = ({
  shareId,
  lastMsgId,
  bindingKey
}: {
  shareId: string;
  lastMsgId: string;
  bindingKey?: string;
}) =>
  bindingKey
    ? `wechat-reply:${shareId}:${bindingKey}:${lastMsgId}`
    : `wechat-reply:${shareId}:${lastMsgId}`;
type PollResult = 'messages' | 'idle' | 'stopped';

/* ============ Poll Worker 处理器 ============ */
// 设计约定：
// 任务结束后由 worker 事件按结果续链。硬超时避免固定 jobId 被卡住，绑定和游标比较保护迟到的写入。
function processWechatPollJob(job: Job<WechatPollJobData>): Promise<PollResult> {
  const controller = new AbortController();
  return withTimeout({
    promise: pollImpl(job, controller.signal),
    timeoutMs: POLL_HARD_TIMEOUT_MS,
    timeoutMessage: `Poll job hard timeout after ${POLL_HARD_TIMEOUT_MS}ms`
  }).finally(() => controller.abort());
}

async function pollImpl(job: Job<WechatPollJobData>, signal: AbortSignal): Promise<PollResult> {
  const { shareId } = job.data;
  logger.debug('Wechat poll job started', { shareId, jobId: job.id });

  const outLinkRepo = injectRepo(OutLinkRepoToken);
  const outLink = await outLinkRepo.findActiveWechatByShareId({ shareId });
  signal.throwIfAborted();
  const app = outLink?.app;
  if (!isActiveWechatConnection(app)) {
    logger.debug('No active Wechat binding, stop polling', { shareId });
    return 'stopped';
  }

  // Redis 与回复队列使用登录快照哈希隔离不同绑定，仓储 CAS 条件校验同一登录快照。
  const bindingKey = getWechatBindingKey(app);
  const binding = {
    token: app.token,
    ...(app.baseUrl !== undefined ? { baseUrl: app.baseUrl } : {}),
    ...(app.loginTime !== undefined ? { loginTime: app.loginTime } : {})
  };

  const clearFailureCacheSafely = async () => {
    await wechatPollingFailureCache.clear(shareId, bindingKey).catch((clearError) => {
      logger.warn('Failed to clear Wechat polling failure cache', {
        shareId,
        error: String(clearError)
      });
    });
  };

  const stopPollingWithError = async (lastError: WechatConnectionErrorType) => {
    signal.throwIfAborted();
    const updated = await outLinkRepo.markWechatPollingError({
      shareId,
      binding,
      lastError
    });
    // 以已提交的 Mongo CAS 结果为准，清理失败仅记录 warn 并依赖 300 秒 TTL 兜底，不覆盖停用告警或状态。
    await clearFailureCacheSafely();
    return updated;
  };

  const recordPollingFailure = async (context: Record<string, unknown>) => {
    const failures = await wechatPollingFailureCache.increment(shareId, bindingKey);
    if (failures < MAX_CONSECUTIVE_FAILURES) {
      // 瞬时错误先降级为 warn 并退避重试，避免偶发抖动直接触发线上告警。
      logger.warn('Wechat getUpdates polling failed, will retry', {
        shareId,
        failures,
        ...context
      });
      return;
    }
    if (await stopPollingWithError('request_failed')) {
      logger.error('Too many failures, stop polling', { shareId, failures, ...context });
    }
  };

  const resp = await (async () => {
    try {
      const client = new ILinkClient(app.baseUrl, app.token);
      return await client.getUpdates(app.syncBuf || '');
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof WechatRequestPolicyError) {
        logger.warn('Wechat getUpdates blocked by policy, stop polling', {
          shareId,
          reason: error.reason,
          error: String(error)
        });
        await stopPollingWithError(error.reason);
      } else {
        await recordPollingFailure({ error: String(error) });
      }
      throw error;
    }
  })();
  signal.throwIfAborted();
  if (resp === undefined) {
    logger.debug('Wechat getUpdates reached the local long-poll timeout', { shareId });
    return 'idle';
  }

  logger.debug('Wechat getUpdates returned', {
    shareId,
    msgCount: resp.msgs?.length ?? 0,
    hasNextBuf: Boolean(resp.get_updates_buf),
    ret: resp.ret,
    errcode: resp.errcode
  });

  if (isWechatSessionExpiredResponse(resp)) {
    // 微信侧登录会话已失效，重试无法自愈；立即停用并记录 warn，避免刷屏告警。
    logger.warn('Wechat session expired, stop polling', {
      shareId,
      ret: resp.ret,
      errcode: resp.errcode
    });
    await stopPollingWithError('session_expired');
    return 'stopped';
  }

  const isError =
    (resp.ret !== undefined && resp.ret !== 0) ||
    (resp.errcode !== undefined && resp.errcode !== 0);

  if (isError) {
    await recordPollingFailure({
      ret: resp.ret,
      errcode: resp.errcode
    });

    // 抛错走 'failed' 事件 → 续链带退避
    throw new Error(`getUpdates API error: ret=${resp.ret} errcode=${resp.errcode}`);
  }

  await clearFailureCacheSafely();
  signal.throwIfAborted();

  const messages = resp.msgs ?? [];

  // 1) 先分发回复任务。长轮询期间已变更的连接不再分发旧消息。
  if (messages.length > 0) {
    const current = await outLinkRepo.existsWechatCursorBinding({
      shareId,
      binding,
      expectedSyncBuf: app.syncBuf
    });
    signal.throwIfAborted();
    if (!current) return 'stopped';

    const groups = groupMessagesByUser(messages);
    logger.debug('Dispatch reply jobs', {
      shareId,
      totalMsgs: messages.length,
      userGroups: groups.length
    });

    await Promise.all(
      groups.map((group) =>
        wechatMQService.addReplyJob(
          {
            shareId,
            bindingKey,
            ...group
          },
          {
            // 未重新绑定的历史渠道沿用旧 jobId，确保升级瞬间与旧队列任务去重；新绑定按 bindingKey 隔离。
            jobId: replyJobId({
              shareId,
              lastMsgId: group.lastMsgId,
              bindingKey: app.bindingId ? bindingKey : undefined
            }),
            backoff: { type: 'fixed', delay: 2000 }
          }
        )
      )
    );
  }

  // 2) 全部入队成功后再推进 syncBuf
  signal.throwIfAborted();
  if (resp.get_updates_buf) {
    const advanced = await outLinkRepo.advanceWechatSyncBuf({
      shareId,
      binding,
      expectedSyncBuf: app.syncBuf,
      nextSyncBuf: resp.get_updates_buf
    });
    if (!advanced) return 'stopped';
    logger.debug('Wechat poll cursor saved', { shareId, jobId: job.id });
  }

  // 3) 不在这里续链，交给 worker 'completed' 事件处理器
  return messages.length > 0 ? 'messages' : 'idle';
}

/* ============ Reply Worker ============ */
async function processWechatReplyJob(job: Job<WechatReplyJobData>): Promise<void> {
  try {
    await wechatOutlinkProvider(job.data);
  } catch (error) {
    const payload = {
      shareId: job.data.shareId,
      userId: job.data.userId,
      lastMsgId: job.data.lastMsgId,
      error: String(error)
    };
    if (error instanceof WechatRequestPolicyError) {
      // 历史渠道地址策略拒绝不触发系统 error 告警，仍抛出以保留 BullMQ 失败记录。
      logger.warn('Wechat reply job rejected by policy', payload);
    } else {
      logger.error('Reply job failed', payload);
    }
    throw error;
  }
}

/* ============ 续链调度 ============ */
// 在 worker 'completed' / 'failed' 事件里调用，此时 job hash 已从 Redis 删除
// startWechatPolling / resumeAllWechatPolling 也调用本函数：
//   - 如果链正在运行（job 处于 active），add 会因 jobId 冲突被 BullMQ 静默忽略（幂等）
//   - 如果链已死（无 job），add 正常入队
async function scheduleNextPoll(shareId: string, delayMs?: number): Promise<void> {
  const job = await wechatMQService.addPollJob(
    { shareId },
    {
      jobId: pollJobId(shareId),
      delay: delayMs
    }
  );
  logger.debug('Wechat poll job scheduled', {
    shareId,
    jobId: job.id,
    delayMs
  });
}

/** 渠道停止或失败后重新读取当前绑定，避免停用后续链，也能接上期间完成的重绑。 */
async function continuePolling(shareId: string, result: PollResult | 'failed') {
  try {
    const recheckBinding = result === 'failed' || result === 'stopped';
    const delayMs =
      result === 'failed'
        ? FAILURE_BACKOFF_MS
        : result === 'idle'
          ? EMPTY_POLL_DELAY_MS
          : undefined;
    await retryFn(async () => {
      if (
        recheckBinding &&
        !(await injectRepo(OutLinkRepoToken).existsActiveWechatByShareId({ shareId }))
      )
        return;
      await scheduleNextPoll(shareId, delayMs);
    });
  } catch (error) {
    logger.error('Schedule next Wechat poll failed', { shareId, result, error: String(error) });
  }
}

/* ============ 对外接口 ============ */

/**
 * 初始化微信轮询 / 回复 Worker
 */
export const initWechatPollWorker = async () => {
  const pollWorker = wechatMQService.getPollWorker(processWechatPollJob, {
    // poll job 主要阻塞在 getUpdates 长轮询 I/O（~30s），不吃 CPU
    concurrency: WECHAT_WORKER_CONCURRENCY,
    lockDuration: POLL_LOCK_MS, // 120s 防止 job 被误判为 stalled
    stalledInterval: 30_000 // 30s 检查下是否活跃
  });

  // 成功完成：续链。事件内 add 因 job 已被移除，不会冲突。
  // 有消息立即续链清空积压；无消息（空响应）延迟 EMPTY_POLL_DELAY_MS，避免服务端秒回空包时退化成热循环。
  pollWorker.on('completed', async (job, result) => {
    if (job.name !== WECHAT_POLL_JOB_NAME) return;
    await continuePolling(job.data.shareId, result);
  });

  // 失败：续链（带退避）。渠道仍 online 时尝试恢复
  pollWorker.on('failed', async (job) => {
    if (!job || job.name !== WECHAT_POLL_JOB_NAME) return;
    const { shareId } = job.data;
    logger.warn('Wechat poll job failed', {
      shareId,
      jobId: job.id,
      failedReason: job.failedReason
    });
    await continuePolling(shareId, 'failed');
  });

  wechatMQService.getReplyWorker(processWechatReplyJob, {
    concurrency: WECHAT_WORKER_CONCURRENCY,
    lockDuration: REPLY_LOCK_MS,
    stalledInterval: 60_000,
    removeOnComplete: { count: 0 },
    ...defaultWorkerOptions
  });

  logger.info('Wechat poll/reply workers initialized');
};

/**
 * 扫描所有在线微信渠道并幂等补齐轮询任务，供定时巡检兜底恢复意外中断的轮询链。
 */
export async function resumeAllWechatPolling(): Promise<void> {
  const onlineShareIds = await injectRepo(OutLinkRepoToken).listOnlineWechatShareIds();
  if (onlineShareIds.length === 0) return;

  logger.debug('Reconciling wechat polling', { count: onlineShareIds.length });

  await batchRun({
    arr: onlineShareIds,
    fn: async (shareId) => {
      await scheduleNextPoll(shareId);
    },
    batchSize: 100
  });
}

/**
 * 每 10 分钟巡检在线微信渠道，通过分布式锁避免多实例重复扫描。
 */
export const wechatPollingReconcileCron = () => {
  setCron({
    time: '*/10 * * * *',
    cb: async () => {
      const locked = await checkTimerLock({
        timerId: TimerIdEnum.wechatPollingReconcile,
        // MongoDB TTL 清理间隔约 60 秒，8 分钟锁既阻止同轮多副本竞争，又确保下轮巡检前释放。
        lockMinuted: 8
      });
      if (!locked) return;

      await resumeAllWechatPolling().catch((error) => {
        logger.error('Wechat polling reconcile cron failed', { error: String(error) });
      });
    }
  });
};

/**
 * 幂等启动轮询。已在队列中的任务会读取执行时的最新绑定。
 */
export const startWechatPolling = async (shareId: string): Promise<void> => {
  await scheduleNextPoll(shareId);
  logger.info('Wechat polling started', { shareId });
};

/**
 * 渠道已删除后清理待运行的轮询。在途任务由绑定条件和后续状态读取收尾。
 */
export const removeWechatPollJob = async (shareId: string): Promise<void> => {
  await wechatMQService.removePollJob(pollJobId(shareId)).catch((error) => {
    logger.warn('Remove poll job failed (job may be active)', { shareId, error: String(error) });
  });
};
