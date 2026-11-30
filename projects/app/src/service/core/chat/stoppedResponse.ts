import type { NextApiRequest, NextApiResponse } from 'next';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SseResponseEventEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  createWorkflowStreamResponseContext,
  type WorkflowStreamResponseContext
} from '@fastgpt/service/core/workflow/dispatch/context/streamResponse';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';

/**
 * 入口审核阶段已被主动停止时，向 v1/v2 completions 写入统一的停止态响应（不创建流恢复镜像）。
 * 流式返回已创建的上下文以复用外层 finally 的 res.end() 收尾；非流式直接输出 JSON 并返回 undefined。
 */
export const writeStoppedChatCompletionResponse = async ({
  req,
  res,
  stream,
  detail,
  teamId,
  sourceId,
  chatId,
  showNodeStatus,
  variablesConfig,
  inputVariables,
  maxFileAmount
}: {
  req: NextApiRequest;
  res: NextApiResponse;
  stream: boolean;
  detail: boolean;
  teamId: string;
  sourceId: string;
  chatId: string;
  showNodeStatus?: boolean;
  variablesConfig?: AppChatConfigType['variables'];
  inputVariables?: Record<string, unknown>;
  maxFileAmount: number;
}): Promise<WorkflowStreamResponseContext | undefined> => {
  if (stream) {
    const streamResponseContext = await createWorkflowStreamResponseContext({
      req,
      res,
      stream: true,
      detail,
      teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId,
      chatId,
      responseId: chatId,
      showNodeStatus,
      enableStreamResume: false
    });
    streamResponseContext.responseWrite(workflowSseEvent.answerStop());
    streamResponseContext.responseWrite(
      workflowSseEvent.done(detail ? SseResponseEventEnum.answer : undefined)
    );
    return streamResponseContext;
  }

  const stoppedVariables = WorkflowVariableState.toInitialStoreRecord({
    variablesConfig,
    inputVariables,
    maxFileAmount
  });
  res.json({
    ...(detail ? { responseData: [], newVariables: stoppedVariables } : {}),
    id: chatId,
    model: '',
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 1 },
    choices: [
      {
        message: {
          role: 'assistant',
          content: ''
        },
        finish_reason: 'stop',
        index: 0
      }
    ]
  });
  return undefined;
};
