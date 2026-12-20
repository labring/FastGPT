import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { removeS3TTL } from '../../../common/s3/utils';

/** 是否是文件对象，且包含 key */
const isFileValueWithKey = (file: unknown): file is { key: string } =>
  !!file && typeof file === 'object' && 'key' in file && typeof file.key === 'string' && !!file.key;

/** 提取需要随对话持久化转正（移除临时 TTL）的私有 S3 文件 key，供事务路由预声明与落库共用。 */
export const collectPersistChatFileKeys = ({
  contents,
  variables,
  variableList
}: {
  contents: (UserChatItemType | AIChatItemType)[];
  variables?: Record<string, any>;
  variableList?: VariableItemType[];
}): string[] => {
  const contentFileKeys = contents
    .map((item) => {
      if (item.value && Array.isArray(item.value)) {
        return item.value.flatMap((valueItem) => {
          const keys: string[] = [];

          // 1. chat file
          if ('file' in valueItem && valueItem.file?.key) {
            keys.push(valueItem.file.key);
          }

          // 2. query 是特殊格式的（工作流工具 + 表单输入）
          if ('text' in valueItem && valueItem.text?.content) {
            try {
              const parsed = JSON.parse(valueItem.text.content);
              // 2.1 plugin input - 数组格式
              if (Array.isArray(parsed)) {
                parsed.forEach((field) => {
                  if (field.value && Array.isArray(field.value)) {
                    field.value.forEach((file: { key: string }) => {
                      if (file.key && typeof file.key === 'string') {
                        keys.push(file.key);
                      }
                    });
                  }
                });
              }
              // 2.2 form input - 对象格式 { "字段名": [{ key, url, ... }] }
              else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                Object.values(parsed).forEach((fieldValue) => {
                  if (Array.isArray(fieldValue)) {
                    fieldValue.forEach((file) => {
                      if (isFileValueWithKey(file)) {
                        keys.push(file.key);
                      }
                    });
                  }
                });
              }
            } catch {}
          }

          return keys;
        });
      }
      return [];
    })
    .flat()
    .filter(Boolean) as string[];

  const variableFileKeys: string[] = [];
  if (variables && variableList) {
    variableList.forEach((varItem) => {
      if (varItem.type === VariableInputEnum.file) {
        const varValue = variables[varItem.key];
        if (Array.isArray(varValue)) {
          variableFileKeys.push(
            ...varValue
              .map((item) => (isFileValueWithKey(item) ? item.key : undefined))
              .filter((key): key is string => typeof key === 'string' && !!key)
          );
        }
      }
    });
  }

  return [...new Set([...contentFileKeys, ...variableFileKeys])];
};

/**
 * 对话内容落库成功后，移除已持久化文件的 S3 TTL 记录。
 *
 * ChatBox 上传文件时会先写入临时 TTL，避免用户只上传不发送时文件长期残留。
 * 当包含这些 file key 的消息、工作流表单值或文件变量已经进入对话记录后，
 * 这里统一删除 TTL，表示这些文件跟随对话生命周期持久化。
 */
export const persistChatFiles = async ({
  contents,
  variables,
  variableList,
  tx
}: {
  contents: (UserChatItemType | AIChatItemType)[];
  variables?: Record<string, any>;
  variableList?: VariableItemType[];
  tx?: DbSession;
}) => {
  const allFileKeys = collectPersistChatFileKeys({
    contents,
    variables,
    variableList
  });

  if (allFileKeys.length > 0) {
    await removeS3TTL({ key: allFileKeys, bucketName: 'private', tx });
  }
};
