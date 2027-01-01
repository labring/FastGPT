import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import { isChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import type {
  HistoricalChatItemType,
  UserChatItemFileItemType
} from '@fastgpt/global/core/chat/type';
import {
  createChatFilePreviewUrlGetter,
  type ChatFilePreviewUrlTarget
} from '../../common/s3/sources/chat';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';

type ChatFileValueWithPreview = Partial<UserChatItemFileItemType>;
export type ChatFilePreviewUrlGetter = ((
  key: string,
  filename?: string
) => Promise<string | undefined>) & {
  preload?: (items: readonly ChatFilePreviewUrlTarget[]) => Promise<void>;
};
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

const getPreviewUrlCacheKey = (key: string, filename?: string) => `${key}\0${filename ?? ''}`;

/** 收集并按 `(key, filename)` 去重待签发目标，供批量预热使用。 */
const createPreviewTargetCollector = () => {
  const seen = new Set<string>();
  const targets: ChatFilePreviewUrlTarget[] = [];

  const add = (key: string, filename?: string) => {
    if (!key) return;
    const cacheKey = getPreviewUrlCacheKey(key, filename);
    if (seen.has(cacheKey)) return;
    seen.add(cacheKey);
    targets.push({
      key,
      ...(filename !== undefined ? { filename } : {})
    });
  };

  const addFileRecord = (file: Record<string, unknown>) => {
    if (typeof file.key !== 'string' || !file.key) return;
    add(file.key, typeof file.name === 'string' ? file.name : undefined);
  };

  const addFileList = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const file of value) {
      if (isPlainRecord(file)) {
        addFileRecord(file);
      }
    }
  };

  return {
    add,
    addFileRecord,
    addFileList,
    targets
  };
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
  // 1. 第一阶段遍历 histories，收集并去重全部待签发 `(key, filename)`，同时缓存 workflowTool 解析结果避免重复 JSON.parse。
  const collector = createPreviewTargetCollector();
  const parsedWorkflowToolInputs = new Map<string, unknown[]>();

  histories.forEach((item, itemIndex) => {
    if (type === 'chatFlow') {
      if (item.obj === ChatRoleEnum.AI) {
        item.value.forEach((value) => {
          if ('file' in value && isPlainRecord(value.file)) {
            collector.addFileRecord(value.file);
          }

          if (
            'interactive' in value &&
            value.interactive &&
            value.interactive.type === 'userInput' &&
            Array.isArray(value.interactive.params?.inputForm)
          ) {
            value.interactive.params.inputForm.forEach((input) => {
              if (input.type === FlowNodeInputTypeEnum.fileSelect) {
                collector.addFileList(input.value);
              }
            });
          }

          if (
            'inputContext' in value &&
            isPlainRecord(value.inputContext) &&
            Array.isArray(value.inputContext.content)
          ) {
            value.inputContext.content.forEach((part) => {
              if (!isPlainRecord(part) || typeof part.key !== 'string' || !part.key) return;
              collector.add(
                part.key,
                'name' in part && typeof part.name === 'string' ? part.name : undefined
              );
            });
          }
        });
        return;
      }

      item.value.forEach((value) => {
        if ('file' in value && isPlainRecord(value.file)) {
          collector.addFileRecord(value.file);
        }
      });
      return;
    }

    if (item.obj !== ChatRoleEnum.Human || !Array.isArray(item.value)) return;
    item.value.forEach((value, valueIndex) => {
      if (!('text' in value)) return;
      const textRecord = isPlainRecord(value.text) ? value.text : undefined;
      const inputValueString = typeof textRecord?.content === 'string' ? textRecord.content : '';
      const parsedInputValue: unknown = JSON.parse(inputValueString);
      if (!Array.isArray(parsedInputValue)) {
        throw new TypeError('Workflow tool input content must be a JSON array');
      }
      parsedWorkflowToolInputs.set(`${itemIndex}:${valueIndex}`, parsedInputValue);

      parsedInputValue.forEach((input) => {
        if (!isWorkflowToolInputRecord(input)) return;
        const renderTypeList = Array.isArray(input.renderTypeList)
          ? input.renderTypeList
          : undefined;
        if (!renderTypeList?.includes(FlowNodeInputTypeEnum.fileSelect)) return;
        collector.addFileList(input.value);
      });
    });
  });

  // 2. 第二阶段优先通过批量预签发收敛数据库查询；未提供 preload 的自定义单条 getter 保持逐条去重兼容。
  if (collector.targets.length > 0) {
    await getPreviewUrl.preload?.(collector.targets);
  }

  // 同一次历史刷新内按 (key, filename) 复用签发结果，避免 Human.file 与 AI.inputContext 重复签名。
  const previewUrlCache = new Map<string, Promise<string | undefined>>();
  const getCachedPreviewUrl = (key: string, filename?: string) => {
    const cacheKey = getPreviewUrlCacheKey(key, filename);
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
    item: TItem,
    itemIndex: number
  ): Promise<TItem> {
    if (item.obj !== ChatRoleEnum.Human || !Array.isArray(item.value)) {
      return { ...item, value: [...item.value] } as TItem;
    }

    return {
      ...item,
      value: await Promise.all(
        item.value.map(async (value, valueIndex) => {
          if (!('text' in value)) return { ...value };
          const textRecord = isPlainRecord(value.text) ? value.text : undefined;
          const parsedInputValue = parsedWorkflowToolInputs.get(`${itemIndex}:${valueIndex}`)!;

          const nextInputValue = await Promise.all(
            parsedInputValue.map(async (input: unknown) => {
              if (!isWorkflowToolInputRecord(input)) {
                return input;
              }
              const renderTypeList = Array.isArray(input.renderTypeList)
                ? input.renderTypeList
                : undefined;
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
    histories.map(async (item, itemIndex): Promise<T> => {
      if (type === 'chatFlow') {
        return addToChatflow(item);
      }
      return addToWorkflowTool(item, itemIndex);
    })
  );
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

  const cloneVars: RuntimeVariableMap = { ...variables };
  const getPreviewUrl = createChatFilePreviewUrlGetter();
  const collector = createPreviewTargetCollector();
  const fileEntries = variableConfig
    .filter((item) => item.type === VariableInputEnum.file)
    .map((item) => {
      const files = formatFileValueList(variables[item.key]);
      files.forEach((file) => {
        if (file.key) {
          collector.add(file.key, file.name);
        }
      });
      return { key: item.key, files };
    });

  if (collector.targets.length > 0) {
    await getPreviewUrl.preload?.(collector.targets);
  }

  await Promise.all(
    fileEntries.map(async ({ key, files }) => {
      cloneVars[key] = await Promise.all(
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
    })
  );

  return cloneVars;
};
