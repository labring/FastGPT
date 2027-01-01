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
import { getChatPreviewUrlCacheKey } from '../../common/s3/sources/chat/key';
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

const extractFilePreviewTarget = (
  record: Record<string, unknown>
): ChatFilePreviewUrlTarget | undefined => {
  if (typeof record.key !== 'string' || !record.key) return undefined;
  return {
    key: record.key,
    ...(typeof record.name === 'string' ? { filename: record.name } : {})
  };
};

/** 收集并按 `(key, filename)` 去重待签发目标，供批量预热使用。 */
const createPreviewTargetCollector = () => {
  const seen = new Set<string>();
  const targets: ChatFilePreviewUrlTarget[] = [];

  const add = (key: string, filename?: string) => {
    if (!key) return;
    const cacheKey = getChatPreviewUrlCacheKey(key, filename);
    if (seen.has(cacheKey)) return;
    seen.add(cacheKey);
    targets.push({
      key,
      ...(filename !== undefined ? { filename } : {})
    });
  };

  return {
    add,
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
  const collector = createPreviewTargetCollector();
  // 同一次历史刷新内按 (key, filename) 复用签发结果，避免 Human.file 与 AI.inputContext 重复签名。
  const previewUrlCache = new Map<string, Promise<string | undefined>>();

  const getCachedPreviewUrl = (key: string, filename?: string) => {
    const cacheKey = getChatPreviewUrlCacheKey(key, filename);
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

  /**
   * 登记待签发目标并返回延迟读取函数：
   * 第一阶段仅生成回填计划并去重收集目标，第二阶段批量 preload 后由计划直接回填，确保收集与回填规则严格一致。
   */
  const schedulePreviewUrl = (target: ChatFilePreviewUrlTarget) => {
    collector.add(target.key, target.filename);
    return () => getCachedPreviewUrl(target.key, target.filename);
  };

  const planFileValue = (file: Record<string, unknown>) => {
    const target = extractFilePreviewTarget(file);
    if (!target) return async () => ({ ...file });

    const resolveUrl = schedulePreviewUrl(target);
    return async () => {
      const previewUrl = await resolveUrl();
      return previewUrl ? { ...file, url: previewUrl } : undefined;
    };
  };

  /**
   * 规划 AI.inputContext.content[] 中携带 S3 key 的媒体 part URL 刷新，
   * 避免 Agent / ToolCall 回放历史时优先消费 inputContext 却读取到已过期旧短链。
   */
  const planInputContext = (inputContext: Record<string, unknown>) => {
    if (!Array.isArray(inputContext.content)) {
      return async () => ({ ...inputContext });
    }

    const plannedParts = inputContext.content.map((part) => {
      if (!isPlainRecord(part)) return async () => part;
      const target = extractFilePreviewTarget(part);
      if (!target) return async () => part;

      const resolveUrl = schedulePreviewUrl(target);
      return async () => {
        const previewUrl = await resolveUrl();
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
      };
    });

    return async () => {
      const refreshedParts = await Promise.all(plannedParts.map((applyPart) => applyPart()));
      return {
        ...inputContext,
        content: refreshedParts.filter((part) => part !== undefined)
      };
    };
  };

  const planFileList = (value: unknown) => {
    if (!Array.isArray(value)) return async () => value;

    const plannedFiles = value.map((file) =>
      isPlainRecord(file) ? planFileValue(file) : async () => file
    );
    return async () => {
      const files = await Promise.all(plannedFiles.map((applyFile) => applyFile()));
      return files.filter((file) => file !== undefined);
    };
  };

  const planInteractive = <TInteractive extends ClientInteractiveCard>(
    interactive: TInteractive
  ): (() => Promise<TInteractive>) => {
    if (interactive.type !== 'userInput' || !Array.isArray(interactive.params?.inputForm)) {
      return async () => interactive;
    }

    const plannedInputs = interactive.params.inputForm.map((input) => {
      if (input.type !== FlowNodeInputTypeEnum.fileSelect) {
        return async () => ({ ...input });
      }

      const applyValue = planFileList(input.value);
      return async () => ({
        ...input,
        value: await applyValue()
      });
    });

    return async () => ({
      ...interactive,
      params: {
        ...interactive.params,
        inputForm: await Promise.all(plannedInputs.map((applyInput) => applyInput()))
      }
    });
  };

  const planChatFlowItem = <TItem extends HistoricalChatItemType>(
    item: TItem
  ): (() => Promise<TItem>) => {
    if (item.obj === ChatRoleEnum.AI) {
      const plannedValues = item.value.map((value) => {
        const applyFile =
          'file' in value && isPlainRecord(value.file) ? planFileValue(value.file) : undefined;
        const applyInteractive =
          'interactive' in value && value.interactive
            ? planInteractive(value.interactive)
            : undefined;
        const applyInputContext =
          'inputContext' in value && isPlainRecord(value.inputContext)
            ? planInputContext(value.inputContext)
            : undefined;

        return async () => ({
          ...value,
          ...(applyFile ? { file: await applyFile() } : {}),
          ...(applyInteractive ? { interactive: await applyInteractive() } : {}),
          ...(applyInputContext ? { inputContext: await applyInputContext() } : {})
        });
      });

      return async () =>
        ({
          ...item,
          value: await Promise.all(plannedValues.map((applyValue) => applyValue()))
        }) as TItem;
    }

    const plannedValues = item.value.map((value) => {
      const applyFile =
        'file' in value && isPlainRecord(value.file) ? planFileValue(value.file) : undefined;

      return async () => ({
        ...value,
        ...(applyFile ? { file: await applyFile() } : {})
      });
    });

    return async () =>
      ({
        ...item,
        value: await Promise.all(plannedValues.map((applyValue) => applyValue()))
      }) as TItem;
  };

  const planWorkflowToolItem = <TItem extends HistoricalChatItemType>(
    item: TItem
  ): (() => Promise<TItem>) => {
    if (item.obj !== ChatRoleEnum.Human || !Array.isArray(item.value)) {
      return async () => ({ ...item, value: [...item.value] }) as TItem;
    }

    const plannedValues = item.value.map((value) => {
      if (!('text' in value)) return async () => ({ ...value });

      const textRecord = isPlainRecord(value.text) ? value.text : undefined;
      const inputValueString = typeof textRecord?.content === 'string' ? textRecord.content : '';
      const parsedInputValue: unknown = JSON.parse(inputValueString);
      if (!Array.isArray(parsedInputValue)) {
        throw new TypeError('Workflow tool input content must be a JSON array');
      }

      const plannedInputs = parsedInputValue.map((input: unknown) => {
        if (!isWorkflowToolInputRecord(input)) {
          return async () => input;
        }
        const renderTypeList = Array.isArray(input.renderTypeList)
          ? input.renderTypeList
          : undefined;
        if (!renderTypeList?.includes(FlowNodeInputTypeEnum.fileSelect)) {
          return async () => ({ ...input });
        }

        const applyValue = planFileList(input.value);
        return async () => ({
          ...input,
          value: await applyValue()
        });
      });

      return async () => ({
        ...value,
        text: {
          ...textRecord,
          content: JSON.stringify(
            await Promise.all(plannedInputs.map((applyInput) => applyInput()))
          )
        }
      });
    });

    return async () =>
      ({
        ...item,
        value: await Promise.all(plannedValues.map((applyValue) => applyValue()))
      }) as TItem;
  };

  // 1. 单次遍历生成回填计划并去重收集全部待签发 `(key, filename)`。
  const plannedItems = histories.map((item) =>
    type === 'chatFlow' ? planChatFlowItem(item) : planWorkflowToolItem(item)
  );

  // 2. 优先通过批量预签发收敛数据库查询；未提供 preload 的自定义单条 getter 保持逐条去重兼容。
  if (collector.targets.length > 0) {
    await getPreviewUrl.preload?.(collector.targets);
  }

  // 3. 按第一阶段生成的计划并行回填新副本。
  return Promise.all(plannedItems.map((applyItem) => applyItem()));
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
  const plannedEntries = variableConfig
    .filter((item) => item.type === VariableInputEnum.file)
    .map((item) => {
      const files = formatFileValueList(variables[item.key]).map((file) => {
        if (!file.key) {
          return async () => file;
        }
        const key = file.key;
        const filename = file.name;
        collector.add(key, filename);
        return async () => {
          try {
            return {
              ...file,
              url: await getPreviewUrl(key, filename)
            };
          } catch (error) {
            if (isChatFileExpiredError(error)) {
              return file;
            }
            throw error;
          }
        };
      });
      return { key: item.key, files };
    });

  if (collector.targets.length > 0) {
    await getPreviewUrl.preload?.(collector.targets);
  }

  await Promise.all(
    plannedEntries.map(async ({ key, files }) => {
      cloneVars[key] = await Promise.all(files.map((applyFile) => applyFile())).then((urls) =>
        urls.filter(Boolean)
      );
    })
  );

  return cloneVars;
};
