import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { isS3AccessLinkError } from '@fastgpt-sdk/storage/access-link';
import { isValidImageContentType } from '../../common/file/image/utils';
import { getLogger, LogCategories } from '../../common/logger';
import { verifyS3DownloadAccess } from '../../common/s3/accessLink/downloadAlias/service';
import {
  isExpiredLocalSignedDownloadUrl,
  resolveS3DownloadAliasFromUrl
} from '../../common/s3/accessLink/url';
import { S3Buckets } from '../../common/s3/config/constants';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { isAuthorizedChatFileS3Key } from '../../common/s3/sources/chat/key';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);

const LOCAL_SIGNED_URL_CONCURRENCY = 4;

type NormalizeCompletionMessagesProps = {
  messages: ChatCompletionMessageParam[];
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
  uid: string;
  maxFileAmount: number;
  maxBytesPerFile: number;
};

/**
 * 从最后一条用户消息提取文本；没有用户消息时原样返回调用方提供的 fallback。
 */
export const getCompletionStartHookText = ({
  messages,
  fallback
}: {
  messages: ChatCompletionMessageParam[];
  fallback: string;
}) => {
  const latestMessage = messages.at(-1);
  if (latestMessage?.role !== 'user') return fallback;
  if (typeof latestMessage.content === 'string') return latestMessage.content;

  return latestMessage.content
    .filter((item) => item.type === 'text')
    .map((item) => item.text)
    .join('');
};

const imageExtensionMap: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/svg+xml': 'svg',
  'image/vnd.microsoft.icon': 'ico',
  'image/x-icon': 'ico'
};

/**
 * 解析图片 Data URL，并在解码前校验格式和大小，避免超大 base64 产生额外内存峰值。
 */
const parseImageDataUrl = ({
  dataUrl,
  maxBytesPerFile
}: {
  dataUrl: string;
  maxBytesPerFile: number;
}) => {
  const match = dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/i);
  if (!match) {
    throw new UserError('Invalid image base64 data URL');
  }

  const contentType = match[1].toLowerCase();
  if (!isValidImageContentType(contentType)) {
    throw new UserError(`Unsupported image content type: ${contentType}`);
  }

  const base64 = match[2].replace(/[\r\n]/g, '');
  const paddingLength = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const decodedSize = Math.floor((base64.length * 3) / 4) - paddingLength;
  if (decodedSize <= 0 || decodedSize > maxBytesPerFile) {
    throw new UserError(
      `Image size exceeds limit: ${decodedSize} bytes, maximum ${maxBytesPerFile} bytes`
    );
  }

  const body = Buffer.from(base64, 'base64');
  if (body.length !== decodedSize) {
    throw new UserError('Invalid image base64 data');
  }

  const subtype = contentType.split('/')[1];
  const extension = imageExtensionMap[contentType] ?? subtype;

  return {
    body,
    contentType,
    filename: `image.${extension}`
  };
};

/** 纵深剥离外部入站 messages 中的伪造/历史 interactive 字段，避免信任客户端交互载荷。 */
const stripInboundInteractive = (
  message: ChatCompletionMessageParam
): ChatCompletionMessageParam => {
  if (!Object.prototype.hasOwnProperty.call(message, 'interactive')) return message;
  const copy = { ...message };
  Reflect.deleteProperty(copy, 'interactive');
  return copy;
};

/**
 * 规范化 completions 消息中的 base64 图片与同会话本实例签名下载短链，并纵深剥离客户端传入的 interactive 字段。
 *
 * - Data URL 先校验数量与大小，再上传到当前会话的私有 S3 路径并附带稳定 key；
 * - 未携带 key 且未过期的本实例签名下载短链按签名别名去重并通过 batchRun 限并发验签（仅查 alias 元数据，不读取文件内容）：
 *   若归属当前会话私有 S3 前缀，直接绑定 key 以供后续轮次续签；跨会话/外部/失效短链保持原样，过期短链统一由出站层丢弃。
 */
export const normalizeCompletionMessages = async ({
  messages,
  sourceType,
  sourceId,
  chatId,
  uid,
  maxFileAmount,
  maxBytesPerFile
}: NormalizeCompletionMessagesProps): Promise<ChatCompletionMessageParam[]> => {
  const chatS3 = getS3ChatSource();
  const uploadCache = new Map<string, Promise<{ key: string; url: string }>>();
  const parsedImageCache = new Map<string, ReturnType<typeof parseImageDataUrl>>();

  type ImageUrlPart = Extract<ChatCompletionContentPart, { type: 'image_url' }>;
  type FileUrlPart = Extract<ChatCompletionContentPart, { type: 'file_url' }>;

  const base64ImageParts: ImageUrlPart[] = [];
  const localSignedAliases = new Set<string>();

  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;

    for (const part of message.content) {
      if (part.type === 'image_url') {
        const url = part.image_url.url;
        if (/^data:image\//i.test(url)) {
          base64ImageParts.push(part);
          continue;
        }
        if (!part.key && !isExpiredLocalSignedDownloadUrl(url)) {
          const signedAlias = resolveS3DownloadAliasFromUrl(url);
          if (signedAlias) localSignedAliases.add(signedAlias);
        }
      } else if (
        part.type === 'file_url' &&
        !part.key &&
        !isExpiredLocalSignedDownloadUrl(part.url)
      ) {
        const signedAlias = resolveS3DownloadAliasFromUrl(part.url);
        if (signedAlias) localSignedAliases.add(signedAlias);
      }
    }
  }

  const fileLimit = Math.max(0, Math.floor(maxFileAmount));
  if (base64ImageParts.length > fileLimit) {
    throw new UserError(
      `Image amount exceeds limit: ${base64ImageParts.length}, maximum ${fileLimit}`
    );
  }

  base64ImageParts.forEach((part) => {
    const dataUrl = part.image_url.url;
    if (parsedImageCache.has(dataUrl)) return;
    parsedImageCache.set(dataUrl, parseImageDataUrl({ dataUrl, maxBytesPerFile }));
  });

  // 按签名别名去重并限制并发验签，仅对归属当前会话私有前缀的对象补齐持久 key（零文件内容读取）。
  const sameChatKeyByAlias = new Map<string, string>();
  await batchRun({
    arr: Array.from(localSignedAliases),
    batchSize: LOCAL_SIGNED_URL_CONCURRENCY,
    fn: async (signedAlias) => {
      try {
        const access = await verifyS3DownloadAccess(signedAlias);
        if (
          access.bucketName === S3Buckets.private &&
          isAuthorizedChatFileS3Key({
            key: access.objectKey,
            sourceType,
            sourceId,
            uid,
            chatId
          })
        ) {
          sameChatKeyByAlias.set(signedAlias, access.objectKey);
        }
      } catch (error) {
        if (isS3AccessLinkError(error) || error === CommonErrEnum.fileNotFound) {
          logger.warn(
            'Skip key binding for unverifiable local signed URL during completion normalization',
            { error }
          );
          return;
        }
        throw error;
      }
    }
  });

  const bindSameChatKey = <T extends ImageUrlPart | FileUrlPart>(part: T, url: string): T => {
    if (part.key) return part;
    const signedAlias = resolveS3DownloadAliasFromUrl(url);
    const key = signedAlias ? sameChatKeyByAlias.get(signedAlias) : undefined;
    return key ? { ...part, key } : part;
  };

  const normalizeImagePart = async (part: ImageUrlPart): Promise<ImageUrlPart> => {
    const imgUrl = part.image_url.url;
    if (!/^data:image\//i.test(imgUrl)) {
      return bindSameChatKey(part, imgUrl);
    }

    const uploadResult = (() => {
      const cached = uploadCache.get(imgUrl);
      if (cached) return cached;

      const upload = (async () => {
        const parsedImage = parsedImageCache.get(imgUrl);
        if (!parsedImage) throw new Error('Base64 image was not validated before upload');
        const { body, contentType, filename } = parsedImage;
        const { key, accessUrl } = await chatS3.uploadChatFile({
          sourceType,
          sourceId,
          chatId,
          uId: uid,
          filename,
          body,
          contentType
        });

        return { key, url: accessUrl.url };
      })();

      uploadCache.set(imgUrl, upload);
      return upload;
    })();

    const { key, url } = await uploadResult;
    return {
      ...part,
      key,
      image_url: {
        ...part.image_url,
        url
      }
    };
  };

  return Promise.all(
    messages.map(async (rawMessage) => {
      const message = stripInboundInteractive(rawMessage);
      if (message.role !== 'user' || !Array.isArray(message.content)) return message;

      const content = await Promise.all(
        message.content.map((part) => {
          if (part.type === 'image_url') return normalizeImagePart(part);
          if (part.type === 'file_url') return Promise.resolve(bindSameChatKey(part, part.url));
          return Promise.resolve(part);
        })
      );

      return {
        ...message,
        content
      };
    })
  );
};
