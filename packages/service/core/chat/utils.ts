import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { UserChatItemFileItemType } from '@fastgpt/global/core/chat/type';
import type { PersistedChatItemMini } from './interactiveCard';
import { createChatFilePreviewUrlGetter } from '../../common/s3/sources/chat';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import type { ClientInteractiveCard } from '@fastgpt/global/core/workflow/template/system/interactive/type';

type ChatFileValueWithPreview = Partial<UserChatItemFileItemType>;
type ChatFilePreviewUrlGetter = (key: string, filename?: string) => Promise<string | undefined>;
type RuntimeValue = string | number | boolean | object | null | undefined;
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
export const addPreviewUrlToChatItems = async <T extends PersistedChatItemMini>({
  histories,
  type,
  getPreviewUrl = createChatFilePreviewUrlGetter()
}: {
  histories: T[];
  type: 'chatFlow' | 'workflowTool';
  getPreviewUrl?: ChatFilePreviewUrlGetter;
}): Promise<T[]> => {
  async function addPreviewUrlToFileValue(file: Record<string, unknown>) {
    if (typeof file.key !== 'string' || !file.key) return { ...file };

    const previewUrl = await getPreviewUrl(
      file.key,
      typeof file.name === 'string' ? file.name : undefined
    );
    if (previewUrl) {
      return { ...file, url: previewUrl };
    }

    return;
  }

  async function addPreviewUrlToValue(value: unknown) {
    if (!Array.isArray(value)) return value;

    const files = await Promise.all(
      value.map((file) => (isPlainRecord(file) ? addPreviewUrlToFileValue(file) : file))
    );
    return files.filter((file) => file !== undefined);
  }

  async function addToInteractive(
    interactive: ClientInteractiveCard
  ): Promise<ClientInteractiveCard> {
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

  async function addToChatflow<TItem extends PersistedChatItemMini>(item: TItem): Promise<TItem> {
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

  async function addToWorkflowTool<TItem extends PersistedChatItemMini>(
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

  await Promise.all(
    variableConfig.map(async (item) => {
      if (item.type === VariableInputEnum.file) {
        const files = formatFileValueList(variables[item.key]);
        cloneVars[item.key] = await Promise.all(
          files.map(async (file) => {
            if (!file.key) {
              return file;
            }

            return {
              ...file,
              url: await getPreviewUrl(file.key, file.name)
            };
          })
        ).then((urls) => urls.filter(Boolean));
      }
    })
  );

  return cloneVars;
};
