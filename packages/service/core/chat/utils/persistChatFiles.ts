import type { AIChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import type { VariableItemType } from '@fastgpt/global/core/app/variable/type';
import type { DbSession } from '@fastgpt/dal/db/types';
import { S3TtlClaimedForDeletionError } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { createChatFileExpiredError } from '@fastgpt/global/core/chat/error';
import { VariableInputEnum } from '@fastgpt/global/core/workflow/constants';
import { removeS3TTL } from '../../../common/s3/utils';

/**
 * 将对话附件转正阶段命中的 TTL 回收认领异常收敛为可读业务错误。
 * 仅在预创建、普通收尾与交互提交的对外错误出口调用，保持底层事务异常契约与未知提交结果语义不变。
 */
export const toChatFilePersistError = (error: unknown): unknown => {
  if (
    error instanceof S3TtlClaimedForDeletionError ||
    (typeof error === 'object' &&
      error !== null &&
      'name' in error &&
      error.name === 'S3TtlClaimedForDeletionError')
  ) {
    return createChatFileExpiredError(error);
  }
  return error;
};

/** 是否是文件对象，且包含 key */
const isFileValueWithKey = (file: unknown): file is { key: string } =>
  !!file && typeof file === 'object' && 'key' in file && typeof file.key === 'string' && !!file.key;

/** 从表单值对象或数组中提取所有携带 file key 的文件项。 */
const extractFileKeysFromRecord = (record: unknown): string[] => {
  if (!record || typeof record !== 'object') return [];
  const keys: string[] = [];
  if (Array.isArray(record)) {
    record.forEach((field) => {
      if (isFileValueWithKey(field)) {
        keys.push(field.key);
      } else if (
        field &&
        typeof field === 'object' &&
        'value' in field &&
        Array.isArray(field.value)
      ) {
        field.value.forEach((file: unknown) => {
          if (isFileValueWithKey(file)) {
            keys.push(file.key);
          }
        });
      }
    });
    return keys;
  }
  Object.values(record as Record<string, unknown>).forEach((fieldValue) => {
    if (Array.isArray(fieldValue)) {
      fieldValue.forEach((file) => {
        if (isFileValueWithKey(file)) {
          keys.push(file.key);
        }
      });
    }
  });
  return keys;
};

/** 提取需要随对话持久化转正（移除临时 TTL）的私有 S3 文件 key，供事务路由预声明与落库共用。 */
export const collectPersistChatFileKeys = ({
  contents,
  variables,
  variableList,
  interactiveFileKeys
}: {
  contents: (UserChatItemType | AIChatItemType)[];
  variables?: Record<string, any>;
  variableList?: VariableItemType[];
  /** 已按卡片 `fileSelect` 字段与会话范围鉴权提取的待转正交互文件 key（避免任意字符串/选项 key 误入转正）。 */
  interactiveFileKeys?: readonly string[];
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
              keys.push(...extractFileKeysFromRecord(parsed));
            } catch {}
          }

          return keys;
        });
      }
      return [];
    })
    .flat()
    .filter(Boolean) as string[];

  const authorizedInteractiveKeys = (interactiveFileKeys ?? []).filter(
    (key): key is string => typeof key === 'string' && key.length > 0
  );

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

  return [...new Set([...contentFileKeys, ...authorizedInteractiveKeys, ...variableFileKeys])];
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
  interactiveFileKeys,
  tx
}: {
  contents: (UserChatItemType | AIChatItemType)[];
  variables?: Record<string, any>;
  variableList?: VariableItemType[];
  /** 已按卡片 `fileSelect` 字段与会话范围鉴权提取的待转正交互文件 key（避免任意字符串/选项 key 误入转正）。 */
  interactiveFileKeys?: readonly string[];
  tx?: DbSession;
}) => {
  const allFileKeys = collectPersistChatFileKeys({
    contents,
    variables,
    variableList,
    interactiveFileKeys
  });

  if (allFileKeys.length > 0) {
    await removeS3TTL({ key: allFileKeys, bucketName: 'private', tx });
  }
};
