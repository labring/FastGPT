import { UsageItemTypeEnum } from '@fastgpt/global/support/wallet/usage/constants';
import { modelCallCharges } from '@fastgpt/global/support/wallet/usage/tools';
import { getTeamModelHandle } from '../../../ai/model/catalog/service';
/* Abandoned */

import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';

import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';

import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';

import { hashStr } from '@fastgpt/global/common/string/tools';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';
import { queryExtension } from '../../../../core/ai/functions/queryExtension';
import { checkOutputTextModeration } from '../../../plugin/moderation/output';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { loadWorkflowModelResource } from '../../resource/service';
import { getHistories, getNodeErrResponse } from '../utils';
import { getWorkflowContext, isWorkflowStopping } from '../context';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.aiModelId]?: string;
  [NodeInputKeyEnum.aiSystemPrompt]?: string;
  [NodeInputKeyEnum.history]?: ChatItemMiniType[] | number;
  [NodeInputKeyEnum.userChatInput]: string;
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.text]: string;
}>;

/** @deprecated 保留用于兼容已保存的问题优化节点。 */
export const dispatchQueryExtension = async (props: Props): Promise<Response> => {
  const {
    histories,
    node,
    usagePush,
    runningUserInfo,
    params: { modelId, systemPrompt, history, userChatInput }
  } = props;
  if (!userChatInput) {
    return Promise.reject('Question is empty');
  }
  const modelHandle = await getTeamModelHandle({ teamId: props.runningAppInfo.teamId });
  const queryExtensionModel = await loadWorkflowModelResource({
    appTeamId: props.runningAppInfo.teamId,
    userInfo: runningUserInfo,
    modelId,
    modelHandle
  });
  const embeddingModel = modelHandle.getDefaultModelData('embedding');
  const chatHistories = getHistories(history, histories);

  const workflowContext = getWorkflowContext();
  const { stopSignal } = workflowContext;
  const isStopping = () => isWorkflowStopping(workflowContext);
  if (isStopping()) {
    return {};
  }
  const result = await queryExtension({
    chatBg: systemPrompt,
    query: userChatInput,
    histories: chatHistories,
    llmModel: queryExtensionModel,
    embeddingModel,
    teamId: runningUserInfo.teamId,
    signal: stopSignal
  });
  if (isStopping()) {
    return {};
  }
  const {
    extensionQueries,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    embeddingTokens,
    embeddingCalled
  } = result;
  extensionQueries.unshift(userChatInput);

  const { totalPoints: llmPoints, modelId: llmModelId } = formatModelChars2Points({
    model: queryExtensionModel,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens
  });

  const { totalPoints: embeddingPoints, modelId: embeddingModelId } = formatModelChars2Points({
    model: embeddingModel,
    inputTokens: embeddingTokens
  });

  const totalPoints = llmPoints + embeddingPoints;
  usagePush([
    ...modelCallCharges(result, llmPoints).map((call) => ({
      itemType: UsageItemTypeEnum.queryExtension,
      moduleName: node.name,
      modelId: llmModelId,
      ...call
    })),
    ...(embeddingCalled || embeddingTokens > 0
      ? [
          {
            itemType: UsageItemTypeEnum.queryExtensionEmbedding,
            moduleName: `${node.name} - Embedding`,
            totalPoints: embeddingPoints,
            modelId: embeddingModelId,
            inputTokens: embeddingTokens
          }
        ]
      : [])
  ]);

  const set = new Set<string>();
  const filterSameQueries = extensionQueries.filter((item) => {
    // 删除所有的标点符号与空格等，只对文本进行比较
    const str = hashStr(item.replace(/[^\p{L}\p{N}]/gu, ''));
    if (set.has(str)) return false;
    set.add(str);
    return true;
  });

  const textOutput = JSON.stringify(filterSameQueries);
  const outputCheck = await checkOutputTextModeration({
    text: textOutput,
    targetField: 'queryExtension',
    signal: stopSignal,
    context: {
      teamId: runningUserInfo.teamId,
      tmbId: runningUserInfo.tmbId,
      appId: props.runningAppInfo.sourceId,
      chatId: props.chatId,
      responseChatItemId: props.responseChatItemId,
      nodeId: node.nodeId,
      nodeName: node.name
    }
  });
  if (outputCheck.aborted || isStopping()) {
    return {};
  }
  if (!outputCheck.isPass) {
    return getNodeErrResponse({
      error: outputCheck.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
    });
  }

  return {
    data: {
      [NodeOutputKeyEnum.text]: textOutput
    },
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      totalPoints,
      model: queryExtensionModel.name,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      embeddingTokens,
      query: userChatInput,
      textOutput
    }
  };
};
