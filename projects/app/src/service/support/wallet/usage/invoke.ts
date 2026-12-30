import type { ChatCompletionCreateParams } from 'openai/resources';
import { ChatCompletionRequestMessageRoleEnum } from '@fastgpt/global/core/ai/constants';
import type {
  ChatCompletionAssistantMessageParam,
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { UsageItemTypeEnum, UsageSourceEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { countGptMessagesTokens } from '@fastgpt/service/common/string/tiktoken';
import {
  normalizeLLMUsage,
  resolveCallTokens
} from '@fastgpt/service/core/ai/llm/request/response/normalize';
import type { DatasetSearchUsage } from '@fastgpt/service/core/dataset/search/type';
import { getDatasetSearchBilling } from '@fastgpt/service/core/dataset/search/usage';
import { isDebugInvokeToolId } from '@fastgpt/service/support/invoke/invoke';
import type { InvokeSessionType } from '@fastgpt/service/support/invoke/type';
import {
  getChatUsageOrigin,
  pushChatItemUsage
} from '@fastgpt/service/support/wallet/usage/controller';
import { submitNewUsage } from '@fastgpt/service/support/wallet/usage/submit';
import { formatModelChars2Points } from '@fastgpt/service/support/wallet/usage/utils';

import { toModelUsageDetails, type ModelCharge } from './utils';

type InvokeTarget = {
  session: InvokeSessionType;
  resolveToolName: () => Promise<string>;
};

/** 只信任服务端签发的会话。评测优先归入样本，已有账单追加，调试工具不建独立单。 */
const pushInvokeUsage = async ({
  session,
  toolName,
  datasetId,
  usages
}: {
  session: InvokeSessionType;
  toolName: string;
  datasetId?: string;
  usages: ModelCharge[];
}) => {
  const { teamId, tmbId, evaluation, parentCharge } = session;
  const usageId = evaluation?.usageId ?? session.usageId?.trim();
  const toolId = session.toolId?.trim();
  if (usageId) {
    return pushChatItemUsage({
      teamId,
      usageId,
      ...(evaluation ? { evaluation } : {}),
      ...(parentCharge ? { parentCharge } : {}),
      nodeUsages: usages.map((item) => ({
        ...item,
        ...(datasetId ? { datasetId } : {}),
        ...(toolId ? { toolId } : {}),
        moduleName: toolName
      }))
    });
  }
  if (isDebugInvokeToolId(toolId)) return;

  await submitNewUsage({
    teamId,
    tmbId,
    appName: toolName,
    ...getChatUsageOrigin({ appId: session.appId, source: UsageSourceEnum.plugin }),
    ...toModelUsageDetails(usages, { datasetId, toolId })
  });
};

/** 无实际检索阶段时不查询工具名称，也不登记空单。 */
export const pushInvokeSearchUsage = async ({
  session,
  resolveToolName,
  usage: { items, datasetId }
}: InvokeTarget & { usage: DatasetSearchUsage }) => {
  if (!items.length) return;
  const toolName = await resolveToolName();
  const { usages } = getDatasetSearchBilling(items);
  await pushInvokeUsage({ session, toolName, datasetId, usages });
};

export type InvokeModelUsage = {
  usage?: Parameters<typeof normalizeLLMUsage>[0];
  streamAccumulated: { answerText: string; reasoningText: string; toolCallArguments: string };
  usedUserOpenAIKey: boolean;
};

/** 流中断或缺报时，按已收发的消息估算缺失的方向，保留真实的零输出。 */
export const pushInvokeModelUsage = async ({
  model,
  session,
  resolveToolName,
  requestBody,
  usage,
  streamAccumulated,
  usedUserOpenAIKey
}: InvokeTarget &
  InvokeModelUsage & {
    model: LLMModelDataType;
    requestBody: Pick<ChatCompletionCreateParams, 'messages' | 'tools'>;
  }) => {
  const { answerText, reasoningText, toolCallArguments } = streamAccumulated;
  const call = normalizeLLMUsage(usage);
  const inputTokens =
    call.inputTokens ||
    (await countGptMessagesTokens({
      source: 'invoke_usage_fallback',
      messages: requestBody.messages as ChatCompletionMessageParam[],
      tools: requestBody.tools as ChatCompletionTool[] | undefined
    }));
  let outputTokens = call.outputTokens ?? 0;
  if (!outputTokens && (answerText || reasoningText || toolCallArguments)) {
    const assistantMessage: ChatCompletionAssistantMessageParam = {
      role: ChatCompletionRequestMessageRoleEnum.Assistant,
      ...(answerText !== '' ? { content: answerText } : {}),
      ...(reasoningText !== '' ? { reasoning_content: reasoningText } : {}),
      ...(toolCallArguments !== ''
        ? {
            tool_calls: [
              {
                id: 'invoke_tool_call',
                type: 'function',
                function: {
                  name: '',
                  arguments: toolCallArguments
                }
              }
            ]
          }
        : {})
    };

    outputTokens = await countGptMessagesTokens({
      source: 'invoke_usage_fallback',
      messages: [assistantMessage]
    });
  }

  // 提取缓存读写 Token 并按最新模型定价计算积分（用户自带 Key 时按平台惯例记为 0 积分）。
  const { totalPoints: calculatedPoints, modelId } = formatModelChars2Points({
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens: call.cacheReadTokens,
    cacheCreationTokens: call.cacheCreationTokens
  });
  const totalPoints = usedUserOpenAIKey ? 0 : calculatedPoints;

  const toolName = await resolveToolName();
  await pushInvokeUsage({
    session,
    toolName,
    usages: [
      {
        itemType: UsageItemTypeEnum.chat,
        moduleName: toolName,
        modelId,
        totalPoints,
        ...resolveCallTokens(call, { inputTokens, outputTokens })
      }
    ]
  });
};
