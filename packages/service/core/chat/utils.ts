import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { isChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import type {
  HistoricalChatItemType,
  UserChatItemFileItemType
} from '@fastgpt/global/core/chat/type';
import { createChatFilePreviewUrlGetter } from '../../common/s3/sources/chat';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import {
  hasConfiguredPasswordValue,
  maskSecretValue,
  normalizeDeclaredPasswordValue
} from '@fastgpt/global/common/secret/utils';
import { resolveClientSecretValue } from '../../common/secret/utils';

type ChatFileValueWithPreview = Partial<UserChatItemFileItemType>;
type ChatFilePreviewUrlGetter = (key: string, filename?: string) => Promise<string | undefined>;
type RuntimeValue = unknown;
type RuntimeVariableMap = Record<string, RuntimeValue>;
type WorkflowToolInputRecord = Record<string, unknown> & {
  renderTypeList?: unknown[];
  value?: unknown;
};

const isWorkflowToolInputRecord = (item: unknown): item is WorkflowToolInputRecord =>
  isPlainRecord(item);

const formatFileValueList = (value: RuntimeValue): ChatFileValueWithPreview[] => {
  if (!Array.isArray(value)) return [];

  return value.filter(
    (file): file is ChatFileValueWithPreview => !!file && typeof file === 'object'
  );
};

/** 刷新历史消息中的服务端文件 URL，返回新 histories，不修改传入对象。 */
export const addPreviewUrlToChatItems = async <T extends HistoricalChatItemType>({
  histories,
  type,
  getPreviewUrl = createChatFilePreviewUrlGetter()
}: {
  histories: T[];
  type: 'chatFlow' | 'workflowTool';
  getPreviewUrl?: ChatFilePreviewUrlGetter;
}): Promise<T[]> => {
  // 同一次历史刷新内按 (key, filename) 复用签发结果，避免 Human.file 与 AI.inputContext 重复签名。
  const previewUrlCache = new Map<string, Promise<string | undefined>>();
  const getCachedPreviewUrl = (key: string, filename?: string) => {
    const cacheKey = `${key}\0${filename ?? ''}`;
    const cached = previewUrlCache.get(cacheKey);
    if (cached) return cached;

    // 历史记录刷新仅忽略已过期/缺失的文件对象，避免阻断整段会话加载；系统异常继续向上抛出。
    const pending = Promise.resolve(getPreviewUrl(key, filename)).catch((error) => {
      if (isChatFileExpiredError(error)) {
        return undefined;
      }
      throw error;
    });
    previewUrlCache.set(cacheKey, pending);
    return pending;
  };

  async function addPreviewUrlToFileValue(file: Record<string, unknown>) {
    if (typeof file.key !== 'string' || !file.key) return { ...file };

    const previewUrl = await getCachedPreviewUrl(
      file.key,
      typeof file.name === 'string' ? file.name : undefined
    );
    if (previewUrl) {
      return { ...file, url: previewUrl };
    }

    return;
  }

  /**
   * 刷新 AI.inputContext.content[] 中携带 S3 key 的媒体 part URL，
   * 避免 Agent / ToolCall 回放历史时优先消费 inputContext 却读取到已过期旧短链。
   */
  async function addToInputContext(inputContext: Record<string, unknown>) {
    if (!Array.isArray(inputContext.content)) {
      return { ...inputContext };
    }

    const refreshedParts = await Promise.all(
      inputContext.content.map(async (part) => {
        if (!isPlainRecord(part) || typeof part.key !== 'string' || !part.key) {
          return part;
        }

        const previewUrl = await getCachedPreviewUrl(
          part.key,
          typeof part.name === 'string' ? part.name : undefined
        );
        if (!previewUrl) {
          return undefined;
        }

        if (part.type === 'image_url' && isPlainRecord(part.image_url)) {
          return {
            ...part,
            image_url: {
              ...part.image_url,
              url: previewUrl
            }
          };
        }
        if (part.type === 'file_url') {
          return {
            ...part,
            url: previewUrl
          };
        }
        if (part.type === 'video_url' && isPlainRecord(part.video_url)) {
          return {
            ...part,
            video_url: {
              ...part.video_url,
              url: previewUrl
            }
          };
        }
        if (part.type === 'input_audio' && isPlainRecord(part.input_audio)) {
          return {
            ...part,
            input_audio: {
              ...part.input_audio,
              data: previewUrl
            }
          };
        }

        return { ...part };
      })
    );

    return {
      ...inputContext,
      content: refreshedParts.filter((part) => part !== undefined)
    };
  }

  async function addPreviewUrlToValue(value: unknown) {
    if (!Array.isArray(value)) return value;

    const files = await Promise.all(
      value.map((file) => (isPlainRecord(file) ? addPreviewUrlToFileValue(file) : file))
    );
    return files.filter((file) => file !== undefined);
  }

  async function addToInteractive<T extends ClientInteractiveCard>(interactive: T): Promise<T> {
    if (interactive.type !== 'userInput' || !Array.isArray(interactive.params?.inputForm)) {
      return interactive;
    }

    return {
      ...interactive,
      params: {
        ...interactive.params,
        inputForm: await Promise.all(
          interactive.params.inputForm.map(async (input) => ({
            ...input,
            value:
              input.type === FlowNodeInputTypeEnum.fileSelect
                ? await addPreviewUrlToValue(input.value)
                : input.type === FlowNodeInputTypeEnum.password
                  ? maskSecretValue(normalizeDeclaredPasswordValue(input.value))
                  : input.value
          }))
        )
      }
    };
  }

  async function addToChatflow<TItem extends HistoricalChatItemType>(item: TItem): Promise<TItem> {
    if (item.obj === ChatRoleEnum.AI) {
      return {
        ...item,
        value: await Promise.all(
          item.value.map(async (value) => ({
            ...value,
            ...('file' in value && isPlainRecord(value.file)
              ? { file: await addPreviewUrlToFileValue(value.file) }
              : {}),
            ...('interactive' in value && value.interactive
              ? { interactive: await addToInteractive(value.interactive) }
              : {}),
            ...('inputContext' in value && isPlainRecord(value.inputContext)
              ? { inputContext: await addToInputContext(value.inputContext) }
              : {})
          }))
        )
      } as TItem;
    }

    return {
      ...item,
      value: await Promise.all(
        item.value.map(async (value) => ({
          ...value,
          ...('file' in value && isPlainRecord(value.file)
            ? { file: await addPreviewUrlToFileValue(value.file) }
            : {})
        }))
      )
    } as TItem;
  }

  async function addToWorkflowTool<TItem extends HistoricalChatItemType>(
    item: TItem
  ): Promise<TItem> {
    if (item.obj !== ChatRoleEnum.Human || !Array.isArray(item.value)) {
      return { ...item, value: [...item.value] } as TItem;
    }

    return {
      ...item,
      value: await Promise.all(
        item.value.map(async (value) => {
          if (!('text' in value)) return { ...value };
          const textRecord = isPlainRecord(value.text) ? value.text : undefined;
          const inputValueString =
            typeof textRecord?.content === 'string' ? textRecord.content : '';
          const parsedInputValue: unknown = JSON.parse(inputValueString);
          if (!Array.isArray(parsedInputValue)) {
            throw new TypeError('Workflow tool input content must be a JSON array');
          }

          const nextInputValue = await Promise.all(
            parsedInputValue.map(async (input: unknown) => {
              if (!isWorkflowToolInputRecord(input)) {
                return input;
              }
              const renderTypeList = Array.isArray(input.renderTypeList)
                ? input.renderTypeList
                : undefined;
              if (renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
                return {
                  ...input,
                  value: maskSecretValue(normalizeDeclaredPasswordValue(input.value))
                };
              }
              if (!renderTypeList?.includes(FlowNodeInputTypeEnum.fileSelect)) {
                return { ...input };
              }
              return {
                ...input,
                value: await addPreviewUrlToValue(input.value)
              };
            })
          );

          return {
            ...value,
            text: {
              ...textRecord,
              content: JSON.stringify(nextInputValue)
            }
          };
        })
      )
    } as TItem;
  }

  return Promise.all(
    histories.map(async (item): Promise<T> => {
      if (type === 'chatFlow') {
        return addToChatflow(item);
      }
      return addToWorkflowTool(item);
    })
  );
};

/** 将返回给客户端的变量字典中的密码变量脱敏为占位标记，禁止输出真实密文或明文。 */
export const maskChatPasswordVariables = ({
  variables,
  variableConfig,
  pluginInputs
}: {
  variables?: RuntimeVariableMap;
  variableConfig?: VariableItemType[];
  pluginInputs?: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'>[];
}): RuntimeVariableMap | undefined => {
  if (!variables || (!variableConfig?.length && !pluginInputs?.length)) return variables;

  const passwordKeys = new Set<string>();
  variableConfig?.forEach((item) => {
    if (item.type === VariableInputEnum.password) passwordKeys.add(item.key);
  });
  pluginInputs?.forEach((input) => {
    if (input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) {
      passwordKeys.add(input.key);
    }
  });
  if (passwordKeys.size === 0) return variables;

  const cloneVars: RuntimeVariableMap = { ...variables };
  passwordKeys.forEach((key) => {
    if (!Object.hasOwn(cloneVars, key)) return;
    const rawValue = cloneVars[key];
    cloneVars[key] = maskSecretValue(normalizeDeclaredPasswordValue(rawValue));
  });
  return cloneVars;
};

// Presign variables file urls
export const presignVariablesFileUrls = async ({
  variables,
  variableConfig
}: {
  variables?: RuntimeVariableMap;
  variableConfig?: VariableItemType[];
}) => {
  if (!variables || !variableConfig) return variables;

  const maskedVars = maskChatPasswordVariables({
    variables,
    variableConfig
  });
  // 无密码变量时 maskChatPasswordVariables 会原样返回入参，这里确保顶层浅拷贝以防回写修改调用方对象。
  const cloneVars: RuntimeVariableMap =
    maskedVars && maskedVars !== variables ? maskedVars : { ...variables };
  const getPreviewUrl = createChatFilePreviewUrlGetter();

  await Promise.all(
    variableConfig.map(async (item) => {
      if (item.type === VariableInputEnum.file) {
        const files = formatFileValueList(variables[item.key]);
        cloneVars[item.key] = await Promise.all(
          files.map(async (file) => {
            if (!file.key) {
              return file;
            }

            try {
              return {
                ...file,
                url: await getPreviewUrl(file.key, file.name)
              };
            } catch (error) {
              if (isChatFileExpiredError(error)) {
                return file;
              }
              throw error;
            }
          })
        ).then((urls) => urls.filter(Boolean));
      }
    })
  );

  return cloneVars;
};

/**
 * 合并会话历史变量与本次请求变量：
 * - 拒绝客户端在密码变量（含非内部变量的 `label` 别名）或密码插件入参中直接提交真实密文；
 * - 收到密码占位标记时优先回填该会话库中保存的真实密文，首轮无会话记录时回退至已配置密码默认值，防止覆盖为空。
 */
export const mergeChatRequestVariables = ({
  storedVariables,
  incomingVariables,
  variableConfig,
  pluginInputs,
  fallbackToDefault = true,
  onUnresolvedMask = 'clear'
}: {
  storedVariables?: Record<string, any>;
  incomingVariables?: Record<string, any>;
  variableConfig?: VariableItemType[];
  pluginInputs?: Pick<FlowNodeInputItemType, 'key' | 'renderTypeList' | 'defaultValue'>[];
  fallbackToDefault?: boolean;
  onUnresolvedMask?: 'clear' | 'throw';
}): Record<string, any> => {
  const passwordKeyToStoredKey = new Map<string, string>();
  const defaultPasswordValueByKey = new Map<string, unknown>();
  for (const item of variableConfig ?? []) {
    if (item.type !== VariableInputEnum.password) continue;
    passwordKeyToStoredKey.set(item.key, item.key);
    if (hasConfiguredPasswordValue(item.defaultValue)) {
      defaultPasswordValueByKey.set(item.key, item.defaultValue);
    }
  }
  for (const input of pluginInputs ?? []) {
    if (!input.renderTypeList?.includes(FlowNodeInputTypeEnum.password)) continue;
    passwordKeyToStoredKey.set(input.key, input.key);
    if (hasConfiguredPasswordValue(input.defaultValue)) {
      defaultPasswordValueByKey.set(input.key, input.defaultValue);
    }
  }
  // 与 WorkflowVariableState.getVariableInputValue 对齐：非内部密码变量的 label 别名同样会被解密消费，
  // 必须与 canonical key 一起拦截原始密文并按 canonical storedVariables[item.key] 回填占位符。
  for (const item of variableConfig ?? []) {
    if (item.type !== VariableInputEnum.password) continue;
    if (item.label && !passwordKeyToStoredKey.has(item.label)) {
      passwordKeyToStoredKey.set(item.label, item.key);
    }
  }

  const sanitizedIncoming: Record<string, any> = { ...(incomingVariables ?? {}) };
  passwordKeyToStoredKey.forEach((storedKey, incomingKey) => {
    if (!Object.hasOwn(sanitizedIncoming, incomingKey)) return;
    const rawPreviousValue =
      storedVariables && Object.hasOwn(storedVariables, storedKey)
        ? storedVariables[storedKey]
        : fallbackToDefault
          ? defaultPasswordValueByKey.get(storedKey)
          : undefined;
    const { resolved } = resolveClientSecretValue({
      value: sanitizedIncoming[incomingKey],
      previousValue: normalizeDeclaredPasswordValue(rawPreviousValue),
      onUnresolvedMask
    });
    sanitizedIncoming[incomingKey] = resolved;
  });

  if (!storedVariables) return sanitizedIncoming;

  return {
    ...storedVariables,
    ...sanitizedIncoming
  };
};
