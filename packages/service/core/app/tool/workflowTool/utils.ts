import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { decryptSecretValue, encryptSecretValue } from '../../../../common/secret/utils';
import { hasConfiguredPasswordValue } from '@fastgpt/global/common/secret/utils';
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

/** 系统工具在关联、查看详情和执行时共用同一条发布提示。 */
export const createUnpublishedWorkflowToolError = () =>
  new UserConfigError(i18nT('app:custom_plugin_associated_plugin_unpublished'));

/** 将工具参数写入入口节点，只有历史表单值需要兼容 JSON 文本和加密值。 */
export const updateWorkflowToolInputByVariables = ({
  nodes,
  variables,
  inputFormat
}: {
  nodes: RuntimeNodeItemType[];
  variables: Record<string, unknown>;
  inputFormat: 'json' | 'legacyForm';
}) => {
  return nodes.map((node) =>
    node.flowNodeType === FlowNodeTypeEnum.pluginInput
      ? {
          ...node,
          inputs: node.inputs.map((input) => {
            const isPasswordInput = input.renderTypeList.includes(FlowNodeInputTypeEnum.password);
            const configuredValue = isPasswordInput
              ? hasConfiguredPasswordValue(input.value)
                ? input.value
                : input.defaultValue
              : (input.value ?? input.defaultValue);
            if (input.renderTypeList.includes(FlowNodeInputTypeEnum.hidden)) {
              return {
                ...input,
                value: configuredValue
              };
            }

            const inputValue = Object.hasOwn(variables, input.key)
              ? variables[input.key]
              : undefined;
            const hasConfiguredPasswordInput =
              isPasswordInput && hasConfiguredPasswordValue(inputValue);

            if (inputFormat === 'json') {
              if (isPasswordInput) {
                const effectiveValue = hasConfiguredPasswordInput ? inputValue : configuredValue;
                return {
                  ...input,
                  value: decryptSecretValue(effectiveValue)
                };
              }
              return {
                ...input,
                value: inputValue === undefined ? configuredValue : inputValue
              };
            }

            const parseValue = (() => {
              try {
                if (isPasswordInput) {
                  return decryptSecretValue(
                    hasConfiguredPasswordInput ? inputValue : configuredValue
                  );
                }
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
              value: isPasswordInput ? parseValue : (parseValue ?? configuredValue)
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
