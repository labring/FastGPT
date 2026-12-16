import type { NodeHttpRequest, NodeHttpResponse } from '../../../types/http';
import { AuxiliaryGenerationEventEnum } from '@fastgpt/global/core/ai/auxiliaryGeneration/constants';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getSseErrorResponse } from '../../../common/response';
import { createSseStreamContext } from '../../../common/response/sse';
import { createDirectWorkflowStreamBridge } from '../../workflow/stream/directBridge';
import { createChatCompletionDeltaResponse } from '@fastgpt/global/core/ai/llm/utils';

export type AuxiliaryGenerationStreamWriter = (params: {
  event?: `${AuxiliaryGenerationEventEnum}` | string;
  data: string | object;
}) => void;

type CreateAuxiliaryGenerationStreamParams = {
  req: NodeHttpRequest;
  res: NodeHttpResponse;
  teamId: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  generationToken?: string;
  runId?: string;
  epoch?: number;
  enableStreamResume?: boolean;
};

export type AuxiliaryGenerationStreamContext = {
  write: AuxiliaryGenerationStreamWriter;
  writeError: (error: unknown) => void;
  writeDone: () => void;
  flushResume: () => Promise<void>;
  cleanup: () => void;
};

/**
 * 初始化辅助生成 SSE 响应并复用共享 `createDirectWorkflowStreamBridge` 接入统一流式续传通道：
 *
 * - 校验 `x-fastgpt-stream-resume` 请求头、生成租约 `(runId, epoch, token)` 与流式 Redis 内存水位；
 * - 降级时仅写入绑定轮次 `token` 的 `unavailable` 标记防跨轮污染，健康建流时写入 `wf:stream:{runId}:{epoch}`；
 * - 错误统一经 `serializeWorkflowTransportError` 保真脱敏，供 `/api/core/chat/resume` 经 `WorkflowStreamMux` 续传。
 */
export const createAuxiliaryGenerationStream = async ({
  req,
  res,
  teamId,
  sourceType,
  sourceId,
  chatId,
  generationToken,
  runId,
  epoch,
  enableStreamResume = true
}: CreateAuxiliaryGenerationStreamParams): Promise<AuxiliaryGenerationStreamContext> => {
  const directBridge = await createDirectWorkflowStreamBridge({
    req,
    teamId,
    sourceType,
    sourceId,
    chatId,
    generationToken,
    runId,
    epoch,
    enableStreamResume,
    markUnavailableWhenDisabled: true,
    defaultDoneEvent: AuxiliaryGenerationEventEnum.answer
  });

  const sseContext = createSseStreamContext({
    res,
    heartbeat: {
      write: (writer) => {
        writer({
          event: AuxiliaryGenerationEventEnum.answer,
          data: JSON.stringify(createChatCompletionDeltaResponse({ text: '' }))
        });
      }
    }
  });

  const write: AuxiliaryGenerationStreamWriter = ({ event, data }) => {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    sseContext.write({ event, data: payload });
    directBridge?.writeSse({ event, data: payload });
  };

  let flushPromise: Promise<void> | undefined;

  return {
    write,
    writeError(error) {
      const { data } = getSseErrorResponse(error, res);
      sseContext.write({
        event: AuxiliaryGenerationEventEnum.error,
        data
      });
      directBridge?.writeError(error);
    },
    writeDone() {
      const stopPayload = JSON.stringify(
        createChatCompletionDeltaResponse({
          text: null,
          finishReason: 'stop'
        })
      );
      sseContext.write({
        event: AuxiliaryGenerationEventEnum.answer,
        data: stopPayload
      });
      sseContext.write({
        event: AuxiliaryGenerationEventEnum.answer,
        data: '[DONE]'
      });
      directBridge?.writeControlSse({
        event: AuxiliaryGenerationEventEnum.answer,
        data: stopPayload
      });
      directBridge?.markCompleted(AuxiliaryGenerationEventEnum.answer);
    },
    async flushResume() {
      flushPromise ??= (async () => {
        if (directBridge) {
          await directBridge.flush();
        }
        await sseContext.flushResume();
      })();
      await flushPromise;
    },
    cleanup() {
      directBridge?.dispose();
      sseContext.cleanup();
    }
  };
};
