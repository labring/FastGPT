import { chats2GPTMessages } from '@fastgpt/global/core/chat/adapt';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import {
  type NodeInputKeyEnum,
  NodeOutputKeyEnum,
  toolValueTypeList,
  valueTypeJsonSchemaMap
} from '@fastgpt/global/core/workflow/constants';

import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { ContextExtractAgentItemType } from '@fastgpt/global/core/workflow/template/system/contextExtract/type';

import { sliceJsonStr } from '@fastgpt/global/common/string/tools';
import { type LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getHistories, getNodeErrResponse } from '../utils';

import { getExtractJsonPrompt } from '@fastgpt/global/core/ai/prompt/agent';
import type { JsonSchemaPropertiesItemType } from '@fastgpt/global/core/app/jsonschema';
import json5 from 'json5';
import { getLogger, LogCategories } from '../../../../common/logger';
import { formatModelChars2Points } from '../../../../support/wallet/usage/utils';
import { createLLMResponse } from '../../../ai/llm/request';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { loadWorkflowModelResource } from '../../resource/service';
import { getWorkflowNodeMemoryKey, readWorkflowNodeMemory } from '../context/memory';
import { getWorkflowContext } from '../context';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.AI);

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.history]?: ChatItemMiniType[] | number;
  [NodeInputKeyEnum.contextExtractInput]: string;
  [NodeInputKeyEnum.extractKeys]: ContextExtractAgentItemType[];
  [NodeInputKeyEnum.description]: string;
  [NodeInputKeyEnum.aiModelId]?: string;
  [NodeInputKeyEnum.aiModel]?: string;
}>;
type Response = DispatchNodeResultType<{
  [NodeOutputKeyEnum.success]: boolean;
  [NodeOutputKeyEnum.contextExtractFields]: string;
  [key: string]: any;
}>;

type ActionProps = Props & {
  extractModel: LLMModelDataType;
  lastMemory?: Record<string, any>;
};

export async function dispatchContentExtract(props: Props): Promise<Response> {
  const {
    runningAppInfo,
    runningUserInfo,
    node: { nodeId, name },
    histories,
    params: { content, history = 6, modelId, model, description, extractKeys }
  } = props;

  if (!content) {
    return getNodeErrResponse({ error: 'Input is empty' });
  }
  const extractModel = await loadWorkflowModelResource({
    appTeamId: runningAppInfo.teamId,
    userInfo: runningUserInfo,
    modelId,
    model
  });
  const chatHistories = getHistories(history, histories);
  const memoryKey = getWorkflowNodeMemoryKey({
    memoryContext: getWorkflowContext().memoryContext,
    runningAppInfo,
    nodeId
  });
  const lastMemory = readWorkflowNodeMemory<Record<string, any>>({
    memoryContext: getWorkflowContext().memoryContext,
    runningAppInfo,
    nodeId,
    history,
    histories
  });

  try {
    const {
      arg,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      usedUserOpenAIKey
    } = await completions({
      ...props,
      histories: chatHistories,
      extractModel,
      lastMemory
    });
    const { checkIsStopping, stopSignal } = getWorkflowContext();
    const { totalPoints } = formatModelChars2Points({
      model: extractModel,
      inputTokens: inputTokens,
      outputTokens: outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    });
    if (checkIsStopping() || stopSignal?.aborted) {
      if (inputTokens > 0 || outputTokens > 0) {
        props.usagePush([
          {
            moduleName: name,
            totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
            modelId: extractModel.modelId,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens
          }
        ]);
      }
      return {};
    }
    // remove invalid key
    for (const key in arg) {
      const item = extractKeys.find((item) => item.key === key);
      if (!item) {
        delete arg[key];
      }
      if (arg[key] === '') {
        delete arg[key];
      }
    }

    // auto fill required fields
    extractKeys.forEach((item) => {
      if (item.required && arg[item.key] === undefined) {
        arg[item.key] = item.defaultValue || '';
      }
    });

    // auth fields
    let success = !extractKeys.find((item) => !(item.key in arg));
    // auth empty value
    if (success) {
      for (const key in arg) {
        const item = extractKeys.find((item) => item.key === key);
        if (!item) {
          success = false;
          break;
        }
      }
    }

    props.usagePush([
      {
        moduleName: name,
        totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
        modelId: extractModel.modelId,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens
      }
    ]);

    return {
      data: {
        [NodeOutputKeyEnum.success]: success,
        [NodeOutputKeyEnum.contextExtractFields]: JSON.stringify(arg),
        ...arg
      },
      [DispatchNodeResponseKeyEnum.memories]: {
        [memoryKey]: arg
      },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        totalPoints: usedUserOpenAIKey ? 0 : totalPoints,
        model: extractModel.name,
        query: content,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        extractDescription: description,
        extractResult: arg,
        contextTotalLen: chatHistories.length + 2
      }
    };
  } catch (error) {
    return getNodeErrResponse({ error });
  }
}

const getJsonSchema = ({ params: { extractKeys } }: ActionProps) => {
  const properties: Record<string, JsonSchemaPropertiesItemType> = {};
  extractKeys.forEach((item) => {
    const jsonSchema = item.valueType
      ? valueTypeJsonSchemaMap[item.valueType] || toolValueTypeList[0].jsonSchema
      : toolValueTypeList[0].jsonSchema;

    properties[item.key] = {
      ...jsonSchema,
      description: item.desc,
      ...(item.enum ? { enum: item.enum.split('\n').filter(Boolean) } : {})
    };
  });

  return properties;
};

const completions = async (props: ActionProps) => {
  const {
    extractModel,
    externalProvider,
    histories,
    lastMemory,
    params: { content, description }
  } = props;

  const messages: ChatItemMiniType[] = [
    {
      obj: ChatRoleEnum.System,
      value: [
        {
          text: {
            content: getExtractJsonPrompt({
              systemPrompt: description,
              memory: lastMemory ? JSON.stringify(lastMemory) : undefined,
              schema: JSON.stringify(getJsonSchema(props))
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
            content
          }
        }
      ]
    }
  ];

  const { checkIsStopping, stopSignal } = getWorkflowContext();
  const {
    requestId,
    finish_reason: finishReason,
    answerText: answer,
    usage: { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, usedUserOpenAIKey }
  } = await createLLMResponse({
    body: {
      model: extractModel,
      messages: chats2GPTMessages({ messages, reserveId: false, reserveReason: false }),
      stream: true
    },
    userKey: externalProvider.openaiAccount,
    teamId: props.runningUserInfo.teamId,
    isAborted: checkIsStopping,
    signal: stopSignal
  });

  // parse response
  const jsonStr = sliceJsonStr(answer);

  logger.debug('Content extract LLM response received', {
    requestId,
    model: extractModel.model,
    finishReason,
    answerLength: answer.length,
    jsonLength: jsonStr.length,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens
  });

  if (!jsonStr) {
    logger.warn('Content extract result has no JSON content', {
      requestId,
      model: extractModel.model,
      finishReason,
      answerLength: answer.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens
    });

    return {
      rawResponse: answer,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      usedUserOpenAIKey,
      arg: {}
    };
  }

  try {
    const arg = json5.parse(jsonStr);
    if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
      logger.warn('Content extract result is not an object', {
        requestId,
        model: extractModel.model,
        finishReason,
        answerLength: answer.length,
        jsonLength: jsonStr.length,
        resultType: Array.isArray(arg) ? 'array' : typeof arg
      });

      return {
        rawResponse: answer,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        usedUserOpenAIKey,
        arg: {}
      };
    }

    return {
      rawResponse: answer,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      usedUserOpenAIKey,
      arg: arg as Record<string, any>
    };
  } catch (error) {
    logger.warn('Failed to parse extract result', {
      requestId,
      model: extractModel.model,
      finishReason,
      answerLength: answer.length,
      jsonLength: jsonStr.length,
      error
    });
    return {
      rawResponse: answer,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      usedUserOpenAIKey,
      arg: {}
    };
  }
};
