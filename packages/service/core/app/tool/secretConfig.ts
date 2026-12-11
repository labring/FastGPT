import type { FlowNodeInputItemType, InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import {
  FlowNodeInputTypeEnum,
  type FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  createUnconfiguredSystemToolInputConfig,
  isUnconfiguredSystemToolInputConfig
} from '@fastgpt/global/core/app/tool/systemTool/secret';
import {
  encryptSecretValue,
  resolveSecretValue,
  storeSecretValue
} from '../../../common/secret/utils';
import {
  isSecretValueConfigured,
  parseSecretValue,
  type SecretValueReferenceResolver
} from '@fastgpt/global/common/secret/utils';
import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';
import {
  getWorkflowSecretInputKind,
  inputTypeValueTypeMap
} from '@fastgpt/global/common/workflow/input';
import { StoreSecretValueTypeSchema } from '@fastgpt/global/common/secret/type';

/**
 * 保护工具专用配置中的鉴权头，包括工具集与历史子工具的配置。
 * 密文和引用保持不变；无法识别的历史鉴权数据不向外返回，普通业务字段不参与处理。
 */
export const formatToolConfigHeaderSecrets = (toolConfig: unknown) => {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isRecord(toolConfig)) return;

  const formatHeaders = (value: unknown) => {
    if (!isRecord(value) || value.headerSecret === undefined || value.headerSecret === null) return;
    const parsed = StoreSecretValueTypeSchema.safeParse(value.headerSecret);
    if (parsed.success) {
      value.headerSecret = storeSecretValue(parsed.data);
    } else {
      delete value.headerSecret;
    }
  };

  (['mcpTool', 'httpTool', 'mcpToolSet', 'httpToolSet'] as const).forEach((key) => {
    const tool = toolConfig[key];
    formatHeaders(tool);
    if (isRecord(tool) && Array.isArray(tool.toolList)) {
      tool.toolList.forEach(formatHeaders);
    }
  });
};

/** 解析系统工具手工输入；未配置的静态项省略，显式 0/false 和引用结果保留。 */
export const resolveToolInputValues = ({
  value,
  inputList,
  resolveReference
}: {
  value?: Record<string, unknown>;
  inputList?: InputConfigType[];
  resolveReference?: SecretValueReferenceResolver;
}) => {
  if (!value) return value;

  return Object.fromEntries(
    Object.entries(value).flatMap(([key, rawValue]) => {
      if (rawValue === undefined || rawValue === null) return [];
      const input = inputList?.find((item) => item.key === key);
      const secretValue = input
        ? normalizeToolInputValue({ value: rawValue, inputType: input.inputType })
        : parseSecretValue(rawValue);
      // 在解析引用前判断来源是否已配置，避免空静态项覆盖默认值，也保留有效引用的空结果。
      if (secretValue && 'value' in secretValue && secretValue.value === '') return [];
      if (secretValue && !('value' in secretValue) && !isSecretValueConfigured(secretValue))
        return [];
      const resolvedValue = resolveSecretValue({
        value:
          secretValue && 'value' in secretValue && typeof secretValue.value !== 'string'
            ? secretValue.value
            : (secretValue ?? rawValue),
        resolveReference
      });
      if (!input) return [[key, resolvedValue]];

      const valueType = inputTypeValueTypeMap[input.inputType];
      if (resolvedValue !== null && typeof resolvedValue === 'object') {
        throw new Error(`System tool input ${key} must resolve to a scalar`);
      }

      const valueForFormatting =
        input.inputType === 'switch' && (resolvedValue === 'true' || resolvedValue === 'false')
          ? resolvedValue === 'true'
          : resolvedValue;

      return [[key, valueTypeFormat({ value: valueForFormatting, valueType })]];
    })
  );
};

/**
 * 格式化工具输入中的敏感值。
 * 保存和详情读取都经过这里，确保 Agent 嵌套工具与普通工具使用一致的密钥规则。
 * 系统容器必须匹配节点类型和系统 key，普通业务中的同名参数保持原样。
 */
export const formatToolInputSecrets = ({
  inputs,
  flowNodeType
}: {
  inputs: Pick<FlowNodeInputItemType, 'key' | 'value' | 'renderTypeList' | 'inputList'>[];
  flowNodeType: FlowNodeTypeEnum;
}) => {
  inputs.forEach((input) => {
    const secretInputKind = getWorkflowSecretInputKind({ flowNodeType, inputKey: input.key });
    if (
      secretInputKind === 'systemConfig' &&
      typeof input.value === 'object' &&
      input.value !== null
    ) {
      if (isUnconfiguredSystemToolInputConfig(input.value)) {
        input.value = createUnconfiguredSystemToolInputConfig();
      } else if (input.value.type === SystemToolSecretInputTypeEnum.team) {
        delete input.value.value;
        if (typeof input.value.secretId === 'string') {
          input.value.secretId = input.value.secretId.trim();
        }
      } else if (input.value.type !== SystemToolSecretInputTypeEnum.manual) {
        delete input.value.value;
        delete input.value.secretId;
      } else {
        delete input.value.secretId;
        if (
          input.value.value &&
          typeof input.value.value === 'object' &&
          !Array.isArray(input.value.value)
        ) {
          input.inputList?.forEach((inputItem) => {
            if (inputItem.inputType !== 'secret') return;
            const value = input.value.value?.[inputItem.key];
            input.value.value[inputItem.key] = encryptSecretValue(value);
          });
        }
      }
    }

    if (secretInputKind === 'headers' && typeof input.value === 'object' && input.value !== null) {
      input.value = storeSecretValue(input.value);
    }

    if (input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
      input.value = encryptSecretValue(input.value);
    }
  });
};
