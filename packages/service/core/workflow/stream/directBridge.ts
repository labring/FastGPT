import type { WorkflowStreamTerminalPayload } from '@fastgpt/dal/redis/workflow/stream';
import {
  ChatGenerateStatusEnum,
  STREAM_RESUME_REQUEST_HEADER,
  type ChatSourceTypeEnum
} from '@fastgpt/global/core/chat/constants';
import { StreamResumeUnavailableReasonEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { ensureStreamRedisRuntimeConfigured } from '../../../common/db/dalRuntime';
import { getLogger, LogCategories } from '../../../common/logger';
import type { NodeHttpRequest } from '../../../types/http';
import { getChatGenerationLeaseState } from '../../chat/generationLease';
import {
  clearStreamResumeUnavailableState,
  isStreamResumeMirrorRequested,
  setStreamResumeUnavailableState
} from '../../chat/resume';
import { serializeWorkflowTransportError } from '../transport/workerRunner';
import { checkWorkflowStreamRedisMemoryPressure } from './memoryGuard';
import { WorkflowStreamWriter } from './writer';

const logger = getLogger(LogCategories.MODULE.CHAT.RESUME);

export type DirectWorkflowStreamBridgeParams = {
  req: NodeHttpRequest;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  generationToken?: string;
  runId?: string;
  epoch?: number;
  enableStreamResume?: boolean;
  /**
   * 为 true 时（非 MQ 直连入口，如辅助生成），显式禁用续流也会为当前持租轮次写入绑定 `token` 的
   * `mirrorUnavailable` 标记，使 `/resume` 立刻回落至等释租回读而非干等 65s；
   * 为 false 时（MQ 入口传 `enableStreamResume: false`），表示流由 Worker 接管，此处直接跳过不碰标记。
   */
  markUnavailableWhenDisabled?: boolean;
  defaultDoneEvent?: string;
};

export type DirectWorkflowStreamBridge = {
  writeSse: (item: { event?: string; data: string }) => void;
  writeControlSse: (item: { event?: string; data: string }) => void;
  writeError: (error: unknown) => void;
  markCompleted: (doneEvent?: string) => void;
  flush: () => Promise<void>;
  dispose: () => void;
};

/**
 * 为尚未迁入 BullMQ Worker 的直连流入口（如 `pro` ChatHome 与 `auxiliaryGeneration`）提供统一的
 * `WorkflowStreamWriter` 续传桥接：
 *
 * 1. 按 `x-fastgpt-stream-resume` 请求头、生成租约 `(runId, epoch, token)` 与流式 Redis 内存水位决定是否建流；
 * 2. 任一条件不满足且当前轮次持有活跃租约时，写入绑定 `token` 的 `stream:resume:unavailable` 标记（绝不写无 `token` 的污染键）；
 * 3. 健康建流前清理历史残留 `unavailable` 键，写错统一经 `serializeWorkflowTransportError` 保真脱敏，收尾经 `flush()` 幂等写终止帧。
 */
export const createDirectWorkflowStreamBridge = async ({
  req,
  teamId,
  sourceType,
  sourceId,
  chatId,
  generationToken,
  runId: inputRunId,
  epoch: inputEpoch,
  enableStreamResume = true,
  markUnavailableWhenDisabled = false,
  defaultDoneEvent
}: DirectWorkflowStreamBridgeParams): Promise<DirectWorkflowStreamBridge | undefined> => {
  // 已迁入 MQ 的入口显式传 enableStreamResume: false，由 Worker 独占写流，HTTP 侧严禁触碰任何续流状态。
  if (enableStreamResume === false && !markUnavailableWhenDisabled) {
    return undefined;
  }
  ensureStreamRedisRuntimeConfigured();

  let leaseTokenFromRedis: string | undefined;
  let leaseRunIdFromRedis: string | undefined;
  let leaseEpochFromRedis: number | undefined;
  let leaseReadFailed = false;

  if (!inputRunId || !generationToken) {
    try {
      const leaseState = await getChatGenerationLeaseState({
        sourceType,
        sourceId,
        chatId,
        fallbackOnError: false
      });
      if (leaseState.status === ChatGenerateStatusEnum.generating) {
        if (!generationToken || leaseState.token === generationToken) {
          leaseTokenFromRedis = leaseState.token;
          leaseRunIdFromRedis = leaseState.runId;
          leaseEpochFromRedis = leaseState.epoch;
        }
      }
    } catch (error) {
      leaseReadFailed = true;
      logger.warn('Failed to inspect generation lease for direct workflow stream bridge', {
        sourceType,
        sourceId,
        chatId,
        error
      });
    }
  }

  const resolvedToken = generationToken ?? leaseTokenFromRedis;
  const resolvedRunId = inputRunId ?? leaseRunIdFromRedis;
  const resolvedEpoch = inputEpoch ?? leaseEpochFromRedis ?? 1;

  const markUnavailable = async (reason: StreamResumeUnavailableReasonEnum) => {
    // 无有效轮次 token 时绝不写入无 token 绑定的 300s 标记，避免污染同会话后续正常轮次。
    if (!resolvedToken) return;
    await setStreamResumeUnavailableState(
      { teamId, sourceType, sourceId, chatId },
      { reason, token: resolvedToken }
    ).catch((error) => {
      logger.warn('Failed to mark direct stream resume unavailable', {
        sourceType,
        sourceId,
        chatId,
        reason,
        error
      });
    });
  };

  if (enableStreamResume === false) {
    await markUnavailable(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
    return undefined;
  }

  if (!isStreamResumeMirrorRequested(req.headers?.[STREAM_RESUME_REQUEST_HEADER])) {
    await markUnavailable(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
    return undefined;
  }

  if (!resolvedRunId) {
    if (resolvedToken || leaseReadFailed) {
      await markUnavailable(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
    }
    return undefined;
  }

  const memoryStatus = await checkWorkflowStreamRedisMemoryPressure();
  if (memoryStatus.blocked) {
    await markUnavailable(StreamResumeUnavailableReasonEnum.memoryPressure);
    return undefined;
  }

  // 健康开流前清理历史残留的 unavailable 标记，避免旧降级状态残留。
  await clearStreamResumeUnavailableState({ teamId, sourceType, sourceId, chatId }).catch(
    () => undefined
  );

  const writer = new WorkflowStreamWriter({
    runId: resolvedRunId,
    epoch: resolvedEpoch
  });
  await writer.emitStarted();

  let terminalPayload: WorkflowStreamTerminalPayload = {
    status: 'completed',
    ...(defaultDoneEvent ? { doneEvent: defaultDoneEvent } : {})
  };
  let flushPromise: Promise<void> | undefined;

  return {
    writeSse(item) {
      writer.writeSse(item);
    },
    writeControlSse(item) {
      writer.writeControlSse(item);
    },
    writeError(error) {
      terminalPayload = {
        status: 'error',
        error: serializeWorkflowTransportError(error)
      };
    },
    markCompleted(doneEvent) {
      terminalPayload = {
        status: 'completed',
        ...((doneEvent ?? defaultDoneEvent) ? { doneEvent: doneEvent ?? defaultDoneEvent } : {})
      };
    },
    async flush() {
      flushPromise ??= writer.finish(terminalPayload).catch((error) => {
        logger.error('Failed to finish direct WorkflowStreamWriter bridge', {
          sourceType,
          sourceId,
          chatId,
          runId: resolvedRunId,
          error
        });
      });
      await flushPromise;
    },
    dispose() {
      writer.dispose();
    }
  };
};
