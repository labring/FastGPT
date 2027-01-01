import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isS3ObjectKey } from '../../utils';
import { encodeS3ObjectKey } from '../../keySanitizer';
import { ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';

/** 生成聊天文件预览链接请求级缓存键，按 `(key, filename)` 区分同一对象的不同展示名。 */
export const getChatPreviewUrlCacheKey = (key: string, filename?: string) =>
  `${key}\0${filename ?? ''}`;

export type ParsedChatFileS3Key = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  uid: string;
  chatId: string;
  filename: string;
  legacyAppKey: boolean;
};

const decodeKeySegment = (segment: string | undefined) => {
  if (!segment) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * 解析聊天文件的 S3 key。
 *
 * 新格式为 `chat/${sourceType}/${sourceId}/${uid}/${chatId}/${filename}`。
 * legacy App 格式 `chat/${appId}/${uid}/${chatId}/${filename}` 继续按原始 key
 * 读取，只在解析结果中归一化为 `sourceType=app` 供鉴权使用。
 */
export function parseChatFileS3Key(key: string): ParsedChatFileS3Key | null {
  if (!isS3ObjectKey(key, 'chat')) return null;

  const [, firstSegment, secondSegment, thirdSegment, fourthSegment, ...filenameParts] =
    key.split('/');
  const sourceTypeResult = ChatSourceTypeSchema.safeParse(firstSegment);
  const isSourceAwareKey = sourceTypeResult.success;

  const sourceType = isSourceAwareKey ? sourceTypeResult.data : ChatSourceTypeEnum.app;
  const sourceId = decodeKeySegment(isSourceAwareKey ? secondSegment : firstSegment);
  const uid = decodeKeySegment(isSourceAwareKey ? thirdSegment : secondSegment);
  const chatId = decodeKeySegment(isSourceAwareKey ? fourthSegment : thirdSegment);
  const filename = (isSourceAwareKey ? filenameParts : [fourthSegment, ...filenameParts])
    .filter(Boolean)
    .join('/');

  if (!sourceId || !uid || !chatId || !filename) return null;

  return {
    sourceType,
    sourceId,
    uid,
    chatId,
    filename,
    legacyAppKey: !isSourceAwareKey
  };
}

/**
 * 判断聊天文件 key 是否属于已鉴权的 chat source 与聊天用户。
 */
export function isAuthorizedChatFileS3Key({
  key,
  sourceType,
  sourceId,
  uid,
  chatId
}: {
  key: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  uid: string;
  chatId?: string;
}) {
  const parsedKey = parseChatFileS3Key(key);
  const authorized =
    isChatFileS3KeyForChat({ key, sourceType, sourceId, chatId }) &&
    !!parsedKey &&
    normalizeEntityId(String(parsedKey.uid)) === normalizeEntityId(String(uid));
  if (authorized) return true;

  const normalizedSourceId = normalizeEntityId(String(sourceId));
  const normalizedUid = normalizeEntityId(String(uid));
  const legacySanitizedPrefix = encodeS3ObjectKey(
    ['chat', sourceType, normalizedSourceId, normalizedUid, chatId].join('/')
  );
  if (key.startsWith(`${legacySanitizedPrefix}/`)) return true;

  if (normalizedSourceId !== String(sourceId) || normalizedUid !== String(uid)) {
    const rawLegacySanitizedPrefix = encodeS3ObjectKey(
      ['chat', sourceType, sourceId, uid, chatId].join('/')
    );
    return key.startsWith(`${rawLegacySanitizedPrefix}/`);
  }
  return false;
}

/**
 * 判断聊天文件 key 是否属于指定的 Chat。
 *
 * 该校验不限制 uid，供服务端生成文件在 Chat 保存阶段认领临时 TTL；调用方仍需确保
 * key 来自可信的内部工具元数据。面向用户的文件访问鉴权应继续使用
 * isAuthorizedChatFileS3Key，同时校验 uid。
 */
export function isChatFileS3KeyForChat({
  key,
  sourceType,
  sourceId,
  chatId
}: {
  key: string;
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId?: string;
}) {
  const parsedKey = parseChatFileS3Key(key);

  return (
    !!parsedKey &&
    parsedKey.sourceType === sourceType &&
    normalizeEntityId(String(parsedKey.sourceId)) === normalizeEntityId(String(sourceId)) &&
    (chatId === undefined || String(parsedKey.chatId) === String(chatId))
  );
}
