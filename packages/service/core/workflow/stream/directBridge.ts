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

/** 为尚未迁入 BullMQ 的直连流入口（如 `pro` ChatHome 与 `auxiliaryGeneration`）提供统一续流桥接。 */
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
  if (enableStreamResume === false && !markUnavailableWhenDisabled) return undefined;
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
      if (
        leaseState.status === ChatGenerateStatusEnum.generating &&
        (!generationToken || leaseState.token === generationToken)
      ) {
        leaseTokenFromRedis = leaseState.token;
        leaseRunIdFromRedis = leaseState.runId;
        leaseEpochFromRedis = leaseState.epoch;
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

  if (
    enableStreamResume === false ||
    !isStreamResumeMirrorRequested(req.headers?.[STREAM_RESUME_REQUEST_HEADER])
  ) {
    await markUnavailable(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
    return undefined;
  }
  if (!resolvedRunId) {
    if (resolvedToken || leaseReadFailed) {
      await markUnavailable(StreamResumeUnavailableReasonEnum.mirrorUnavailable);
    }
    return undefined;
  }
  if ((await checkWorkflowStreamRedisMemoryPressure()).blocked) {
    await markUnavailable(StreamResumeUnavailableReasonEnum.memoryPressure);
    return undefined;
  }

  await clearStreamResumeUnavailableState({ teamId, sourceType, sourceId, chatId }).catch(
    () => undefined
  );

  const writer = new WorkflowStreamWriter({ runId: resolvedRunId, epoch: resolvedEpoch });
  await writer.emitStarted();

  let terminalPayload: WorkflowStreamTerminalPayload = {
    status: 'completed',
    ...(defaultDoneEvent ? { doneEvent: defaultDoneEvent } : {})
  };
  let flushPromise: Promise<void> | undefined;

  return {
    writeSse: (item) => writer.writeSse(item),
    writeControlSse: (item) => writer.writeControlSse(item),
    writeError: (error) => {
      terminalPayload = { status: 'error', error: serializeWorkflowTransportError(error) };
    },
    markCompleted: (doneEvent) => {
      const done = doneEvent ?? defaultDoneEvent;
      terminalPayload = { status: 'completed', ...(done ? { doneEvent: done } : {}) };
    },
    flush: async () => {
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
    dispose: () => writer.dispose()
  };
};
