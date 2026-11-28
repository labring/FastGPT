import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { type NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { ClassifyQuestionAgentItemType } from '@fastgpt/global/core/workflow/template/system/classifyQuestion/type';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getCQSystemPrompt } from '@fastgpt/global/core/ai/prompt/agent';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { getLogger, LogCategories } from '../../../../common/logger';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { createLLMResponse } from '../../../ai/llm/request';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { loadWorkflowModelResource } from '../../resource/service';
import { getHistories } from '../utils';
import { getWorkflowNodeMemoryKey, readWorkflowNodeMemory } from '../context/memory';
import { getWorkflowContext, isWorkflowStopping } from '../context';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.AI);

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.aiModelId]?: string;
  [NodeInputKeyEnum.aiModel]?: string;
  [NodeInputKeyEnum.aiSystemPrompt]?: string;
  [NodeInputKeyEnum.history]?: ChatItemMiniType[] | number;
  [NodeInputKeyEnum.userChatInput]: string;
  [NodeInputKeyEnum.agents]: ClassifyQuestionAgentItemType[];
}>;
type CQResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.cqResult]: string;
}>;
type ActionProps = Props & {
  cqModel: LLMModelDataType;
  lastMemory?: ClassifyQuestionAgentItemType;
};

/* request openai chat */
export const dispatchClassifyQuestion = async (props: Props): Promise<CQResponse> => {
  const {
    runningAppInfo,
    runningUserInfo,
    node: { nodeId, name },
    histories,
    params: { modelId, model, history = 6, agents, userChatInput }
  } = props as Props;

  if (!userChatInput) {
    return Promise.reject('Input is empty');
  }
  const cqModel = await loadWorkflowModelResource({
    appTeamId: runningAppInfo.teamId,
    userInfo: runningUserInfo,
    modelId,
    model
  });

  const workflowContext = getWorkflowContext();
  const { memoryContext } = workflowContext;
  const chatHistories = getHistories(history, histories);
  const memoryKey = getWorkflowNodeMemoryKey({
    memoryContext,
    runningAppInfo,
    nodeId
  });
  const lastMemory = readWorkflowNodeMemory<ClassifyQuestionAgentItemType>({
    memoryContext,
    runningAppInfo,
    nodeId,
    history,
    histories
  });

  const {
    arg,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    usedUserOpenAIKey
  } = await completions({
    ...props,
    lastMemory,
    histories: chatHistories,
    cqModel
  });
  const { totalPoints } = formatModelChars2Points({
    model: cqModel,
    inputTokens: inputTokens,
    outputTokens: outputTokens,
    cacheReadTokens,
    cacheCreationTokens
  });
  if (isWorkflowStopping(workflowContext)) {
    if (inputTokens > 0 || outputTokens > 0) {
      props.usagePush([
        {
          moduleName: name,
          totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
          modelId: cqModel.modelId,
          inputTokens: inputTokens,
          outputTokens: outputTokens,
          cacheReadTokens,
          cacheCreationTokens
        }
      ]);
    }
    return {};
  }
  const result = agents.find((item) => item.key === arg?.type) || agents[agents.length - 1];

  props.usagePush([
    {
      moduleName: name,
      totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
      modelId: cqModel.modelId,
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    }
  ]);

  return {
    data: {
      [NodeOutputKeyEnum.cqResult]: result.value
    },
    [DispatchNodeResponseKeyEnum.toolResponse]: result.value,
    [DispatchNodeResponseKeyEnum.skipHandleId]: agents
      .filter((item) => item.key !== result.key)
      .map((item) => getHandleId(nodeId, 'source', item.key)),
    [DispatchNodeResponseKeyEnum.memories]: {
      [memoryKey]: result
    },
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
      model: cqModel.name,
      query: userChatInput,
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      cqList: agents,
      cqResult: result.value,
      contextTotalLen: chatHistories.length + 2
    }
  };
};

const completions = async ({
  cqModel,
  externalProvider,
  runningUserInfo,
  histories,
  lastMemory,
  params: { agents, systemPrompt = '', userChatInput }
}: ActionProps) => {
  const { checkIsStopping, stopSignal } = getWorkflowContext();
  const messages: ChatItemMiniType[] = [
    {
      obj: ChatRoleEnum.System,
      value: [
        {
          text: {
            content: getCQSystemPrompt({
              systemPrompt,
              memory: lastMemory ? JSON.stringify(lastMemory) : '',
              typeList: JSON.stringify(
                agents.map((item) => ({ id: item.key, description: item.value }))
              )
            })
          }
        }
      ]
    },
    ...histories,
    {
      obj: ChatRoleEnum.Human,
      value: [
        {
          text: {
            content: userChatInput
          }
        }
      ]
    }
  ];

  const {
    answerText: answer,
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, usedUserOpenAIKey }
  } = await createLLMResponse({
    body: {
      model: cqModel,
      messages: chats2GPTMessages({ messages, reserveId: false, reserveReason: false }),
      stream: true
    },
    userKey: externalProvider.openaiAccount,
    teamId: runningUserInfo.teamId,
    isAborted: checkIsStopping,
    signal: stopSignal
  });

  // console.log(JSON.stringify(chats2GPTMessages({ messages, reserveId: false }), null, 2));

  const id =
    agents.find((item) => answer.includes(item.key))?.key ||
    agents.find((item) => answer.includes(item.value))?.key ||
    '';

  if (!id) {
    logger.warn('Classify question returned unknown type', { answer });
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    usedUserOpenAIKey,
    arg: { type: id }
  };
};
