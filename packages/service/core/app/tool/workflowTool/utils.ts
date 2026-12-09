import { anyValueDecrypt, encryptSecretValue } from '../../../../common/secret/utils';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { RuntimeUserPromptType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { runtimePrompt2ChatsValue } from '@fastgpt/global/core/chat/adapt';

// add value to tool input node when run tool
export const updateWorkflowToolInputByVariables = (
  nodes: RuntimeNodeItemType[],
  variables: Record<string, any>
) => {
  return nodes.map((node) =>
    node.flowNodeType === FlowNodeTypeEnum.pluginInput
      ? {
          ...node,
          inputs: node.inputs.map((input) => {
            if (input.renderTypeList.includes(FlowNodeInputTypeEnum.hidden)) {
              return {
                ...input,
                value: input.value ?? input.defaultValue
              };
            }

            const inputValue = variables[input.key];
            const parseValue = (() => {
              try {
                if (input.renderTypeList.includes(FlowNodeInputTypeEnum.password)) {
                  return anyValueDecrypt(inputValue);
                }
                // 仅兼容历史表单传入的 JSON 文本，已解码的工具入参直接保留。
                if (
                  typeof inputValue !== 'string' ||
                  input.valueType === WorkflowIOValueTypeEnum.string ||
                  input.valueType === WorkflowIOValueTypeEnum.number ||
                  input.valueType === WorkflowIOValueTypeEnum.boolean
                ) {
                  return inputValue;
                }
                return JSON.parse(inputValue);
              } catch {
                return inputValue;
              }
            })();

            return {
              ...input,
              value: parseValue ?? input.value
            };
          })
        }
      : node
  );
};

/* Get tool runtime input user query */
export const serverGetWorkflowToolRunUserQuery = ({
  pluginInputs,
  variables,
  files = []
}: {
  pluginInputs: FlowNodeInputItemType[];
  variables: Record<string, any>;
  files?: RuntimeUserPromptType['files'];
}): UserChatItemType & { dataId: string } => {
  const getRunContent = ({
    pluginInputs,
    variables
  }: {
    pluginInputs: FlowNodeInputItemType[];
    variables: Record<string, any>;
  }) => {
    const pluginInputsWithValue = pluginInputs
      .filter((input) => !input.renderTypeList.includes(FlowNodeInputTypeEnum.hidden))
      .map((input) => {
        const { key } = input;
        let value = Object.hasOwn(variables, key) ? variables[key] : input.defaultValue;

        if (input.renderTypeList.includes(FlowNodeInputTypeEnum.password)) {
          value = encryptSecretValue(value);
        } else if (
          input.renderTypeList.includes(FlowNodeInputTypeEnum.fileSelect) &&
          Array.isArray(value)
        ) {
          value = value.map((item) => {
            return {
              id: item.id,
              key: item.key,
              name: item.name,
              type: item.type,
              url: item.key ? undefined : item.url
            };
          });
        }

        return {
          ...input,
          value
        };
      });
    return JSON.stringify(pluginInputsWithValue);
  };

  return {
    dataId: getNanoid(24),
    obj: ChatRoleEnum.Human,
    value: runtimePrompt2ChatsValue({
      text: getRunContent({
        pluginInputs: pluginInputs,
        variables
      }),
      files
    })
  };
};
