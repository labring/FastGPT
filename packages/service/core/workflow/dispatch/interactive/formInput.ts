import { maskSecretValue } from '../utils/maskSecretValue';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import type { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import {
  UserInputFormItemSchema,
  type UserInputFormItemType
} from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  isReferenceOptionFormItem,
  normalizeUserInputFormItem
} from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { decryptSecretValue } from '../../../../common/secret/utils';
import { getLogger, LogCategories } from '../../../../common/logger';
import {
  normalizeChatFileStoreValues,
  type ChatFileValueInput
} from '../../../chat/fileStoreValue';
import { checkOutputTextModeration } from '../../../plugin/moderation/output';
import { getNodeErrResponse } from '../utils';
import { getDispatchModerationContext } from '../utils/runtime';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';
import { getWorkflowReferenceItems } from '@fastgpt/global/common/workflow/reference';
import { getWorkflowContext, isWorkflowStopping } from '../context';
import type { WorkflowFileRegister } from '../context/file';
import { getModuleFileAmountLimit } from '@fastgpt/global/core/workflow/fileLimit';
import { createDynamicOptionResolver } from './dynamicOptions';
import { i18nT } from '@fastgpt/global/common/i18n/utils';

const logger = getLogger(LogCategories.MODULE.WORKFLOW.INTERACTIVE);
const DEFAULT_FORM_FILE_INPUT_MAX_FILES = 5;

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.description]: string;
  [NodeInputKeyEnum.userInputForms]: UserInputFormItemType[];
}>;
type FormInputValueMap = Record<string, unknown>;
type FormInputResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.formInputResult]?: FormInputValueMap;
  [key: string]: unknown;
}>;

const isFileSelectObject = (value: unknown): value is { key?: unknown; url?: unknown } =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** 交互恢复的文件统一经过 Context 登记，不在节点内绕过根 scope 鉴权直接生成签名。 */
const formatFileSelectRuntimeValue = async ({
  value,
  maxFiles,
  registerFile
}: {
  value: unknown;
  maxFiles?: number;
  registerFile: WorkflowFileRegister;
}) => {
  if (!Array.isArray(value)) return value;

  const urls = await Promise.all(
    value.slice(0, Math.max(maxFiles ?? DEFAULT_FORM_FILE_INPUT_MAX_FILES, 0)).map(async (file) => {
      const storeValue = normalizeChatFileStoreValues([
        typeof file === 'string'
          ? { url: file }
          : isFileSelectObject(file)
            ? (file as ChatFileValueInput)
            : {}
      ])[0];
      if (!storeValue) return;

      const ref = await registerFile({ file: storeValue, source: 'interactive' });
      return ref?.modelUrl;
    })
  );

  return urls.filter((url): url is string => typeof url === 'string' && !!url);
};

/**
 * 首次执行时解析表单动态选项并返回交互；空选项只返回错误输出和提示，不产生原始异常日志。
 * 恢复执行时从 query 的 JSON 文本读取用户提交内容，并转换文件和密码字段。
 */
export const dispatchFormInput = async (props: Props): Promise<FormInputResponse> => {
  const {
    histories,
    node,
    params: { description, userInputForms },
    query,
    lastInteractive
  } = props;
  const { isEntry } = node;

  // Interactive node is not the entry node, return interactive result
  if (!isEntry || lastInteractive?.type !== 'userInput') {
    const resolveOptions = createDynamicOptionResolver(props);

    const resolvedInputForms: UserInputFormItemType[] = [];
    for (const rawItem of userInputForms) {
      const item: UserInputFormItemType = normalizeUserInputFormItem(rawItem);
      if (!isReferenceOptionFormItem(item)) {
        // 运行期写入交互记录前校验单项契约，防止缺失或非法 valueType 等脏数据落库。
        resolvedInputForms.push(UserInputFormItemSchema.parse(item));
        continue;
      }

      const list = resolveOptions(item.listReference).map((value) => ({
        label: value,
        value
      }));

      // 与用户选择节点一致，避免返回没有可选值、用户无法完成的交互表单。
      if (list.length === 0) {
        const errorText = i18nT('workflow:form_input_no_available_options');
        return {
          error: { [NodeOutputKeyEnum.errorText]: errorText },
          [DispatchNodeResponseKeyEnum.nodeResponse]: { errorText }
        };
      }

      resolvedInputForms.push(
        UserInputFormItemSchema.parse({
          ...item,
          defaultValue: undefined,
          listReference: getWorkflowReferenceItems(item.listReference),
          list
        })
      );
    }
    // 锚点 3：输出检查 - 动态表单说明与选项/默认值审查
    const workflowContext = getWorkflowContext();
    const { stopSignal } = workflowContext;
    const moderationContext = getDispatchModerationContext(props);

    if (description) {
      const checkDesc = await checkOutputTextModeration({
        text: description,
        targetField: 'formInput.description',
        context: moderationContext,
        signal: stopSignal
      });
      if (checkDesc.aborted || isWorkflowStopping(workflowContext)) {
        return {};
      }
      if (!checkDesc.isPass) {
        return getNodeErrResponse({
          error: checkDesc.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
        });
      }
    }

    if (Array.isArray(resolvedInputForms)) {
      for (const formItem of resolvedInputForms) {
        const candidateValues: Array<{ field: string; value: unknown }> = [
          { field: `formInput.${formItem.key}.label`, value: formItem.label },
          { field: `formInput.${formItem.key}.description`, value: formItem.description },
          { field: `formInput.${formItem.key}.value`, value: formItem.value },
          { field: `formInput.${formItem.key}.defaultValue`, value: formItem.defaultValue }
        ];
        if (Array.isArray(formItem.list)) {
          for (const option of formItem.list) {
            candidateValues.push({
              field: `formInput.${formItem.key}.option`,
              value: option?.label
            });
            candidateValues.push({
              field: `formInput.${formItem.key}.option`,
              value: option?.value
            });
          }
        }

        for (const candidate of candidateValues) {
          if (typeof candidate.value === 'string' && candidate.value.trim()) {
            const checkItem = await checkOutputTextModeration({
              text: candidate.value,
              targetField: candidate.field,
              context: moderationContext,
              signal: stopSignal
            });
            if (checkItem.aborted || isWorkflowStopping(workflowContext)) {
              return {};
            }
            if (!checkItem.isPass) {
              return getNodeErrResponse({
                error: checkItem.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
              });
            }
          }
        }
      }
    }

    return {
      [DispatchNodeResponseKeyEnum.interactive]: {
        type: 'userInput',
        params: {
          description: description ?? '',
          inputForm: resolvedInputForms
        }
      }
    };
  }

  node.isEntry = false;

  const { text } = chatValue2RuntimePrompt(query);
  const rawUserInputVal: FormInputValueMap = (() => {
    try {
      return JSON.parse(text);
    } catch (error) {
      logger.warn('Failed to parse form input JSON', { error });
      return {};
    }
  })();

  const { fileContext } = getWorkflowContext();
  const userMaxFileAmount = fileContext.limits.maxFileAmount;
  const inputConfigMap = new Map(userInputForms.map((form) => [form.key, form]));
  const userInputEntries = await Promise.all(
    Object.entries(rawUserInputVal).map(async ([key, value]) => {
      const inputConfig = inputConfigMap.get(key);

      if (inputConfig?.type === FlowNodeInputTypeEnum.password) {
        return [key, decryptSecretValue(value)] as const;
      }
      if (inputConfig?.type === FlowNodeInputTypeEnum.fileSelect) {
        return [
          key,
          await formatFileSelectRuntimeValue({
            value,
            maxFiles: getModuleFileAmountLimit({
              userMaxFileAmount,
              moduleMaxFileAmount: inputConfig.maxFiles,
              defaultModuleMaxFileAmount: DEFAULT_FORM_FILE_INPUT_MAX_FILES
            }),
            registerFile: fileContext.register.bind(fileContext)
          })
        ] as const;
      }
      return [key, value] as const;
    })
  );
  const userInputVal = Object.fromEntries(userInputEntries) as FormInputValueMap;

  return {
    data: {
      ...userInputVal,
      [NodeOutputKeyEnum.formInputResult]: userInputVal
    },
    [DispatchNodeResponseKeyEnum.rewriteHistories]: histories.slice(0, -2), // Removes the current session record as the history of subsequent nodes
    [DispatchNodeResponseKeyEnum.toolResponse]: userInputVal,
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      formInputResult: Object.fromEntries(
        userInputEntries.map(([key, value]) => [
          key,
          inputConfigMap.get(key)?.type === FlowNodeInputTypeEnum.password
            ? maskSecretValue(value)
            : value
        ])
      )
    }
  };
};
