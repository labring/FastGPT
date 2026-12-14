import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError, getErrText } from '@fastgpt/global/common/error/utils';
import { isS3AccessLinkError } from '@fastgpt-sdk/storage/access-link';
import { detectImageTypeFromBuffer, isValidImageContentType } from '../../common/file/image/utils';
import { getLogger, LogCategories } from '../../common/logger';
import { verifyS3DownloadAccess, type VerifiedS3DownloadAccess } from '../../common/s3/accessLink';
import {
  isExpiredLocalSignedDownloadUrl,
  resolveS3DownloadAliasFromUrl
} from '../../common/s3/accessLink/url';
import { S3Buckets } from '../../common/s3/config/constants';
import { openS3DownloadStream } from '../../common/s3/download';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { isAuthorizedChatFileS3Key } from '../../common/s3/sources/chat/key';
import { readStreamToBuffer } from '../../common/s3/utils';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);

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
 * 规范化 completions 消息中的 base64 图片与本实例签名下载短链，并纵深剥离客户端传入的 interactive 字段。
 *
 * - Data URL 始终先上传到当前会话的私有 S3 路径，再用临时预览 URL 覆写运行态消息并附带稳定 key；
 * - 未携带 key 的本实例签名下载短链若已属于当前会话私有路径则直接绑定 key，否则按同样的数量/大小/类型限制
 *   转存到当前会话路径，避免短链过期后历史记录因 `key: null` 无法续签而在多轮对话中永久死锁。
 * 上传前统一校验数量和大小，避免部分文件已上传后才发现请求超限；相同输入 URL 只上传一次。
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
  const uploadCache = new Map<string, Promise<{ key: string; url: string } | undefined>>();
  const parsedImageCache = new Map<string, ReturnType<typeof parseImageDataUrl>>();

  type ImageUrlPart = Extract<ChatCompletionContentPart, { type: 'image_url' }>;
  type FileUrlPart = Extract<ChatCompletionContentPart, { type: 'file_url' }>;

  const base64ImageParts: ImageUrlPart[] = [];
  const localSignedImageParts: { part: ImageUrlPart; signedAlias: string }[] = [];
  const localSignedFileParts: { part: FileUrlPart; signedAlias: string }[] = [];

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
          if (signedAlias) {
            localSignedImageParts.push({ part, signedAlias });
          }
        }
      } else if (
        part.type === 'file_url' &&
        !part.key &&
        !isExpiredLocalSignedDownloadUrl(part.url)
      ) {
        const signedAlias = resolveS3DownloadAliasFromUrl(part.url);
        if (signedAlias) {
          localSignedFileParts.push({ part, signedAlias });
        }
      }
    }
  }

  // 先对唯一本实例下载短链验签（区分同会话直接绑定 key 与跨路径需转存上传），失效短链仅告警跳过，
  // 交由出站层丢弃，避免历史消息中的过期短链阻断整轮请求。
  const verifiedLocalAccessByUrl = new Map<string, VerifiedS3DownloadAccess>();
  const uniqueLocalSignedUrls = new Map<string, string>();
  for (const { part, signedAlias } of localSignedImageParts) {
    uniqueLocalSignedUrls.set(part.image_url.url, signedAlias);
  }
  for (const { part, signedAlias } of localSignedFileParts) {
    uniqueLocalSignedUrls.set(part.url, signedAlias);
  }

  await Promise.all(
    Array.from(uniqueLocalSignedUrls.entries()).map(async ([url, signedAlias]) => {
      try {
        const access = await verifyS3DownloadAccess(signedAlias);
        verifiedLocalAccessByUrl.set(url, access);
      } catch (error) {
        if (isS3AccessLinkError(error) || error === CommonErrEnum.fileNotFound) {
          logger.warn(
            'Skip unverifiable local signed URL during completion message normalization',
            {
              error: getErrText(error)
            }
          );
          return;
        }
        throw error;
      }
    })
  );

  const isSameChatPrivateAccess = (access: VerifiedS3DownloadAccess) =>
    access.bucketName === S3Buckets.private &&
    isAuthorizedChatFileS3Key({
      key: access.objectKey,
      sourceType,
      sourceId,
      uid,
      chatId
    });

  const crossPrefixLocalImageParts = localSignedImageParts.filter(({ part }) => {
    const access = verifiedLocalAccessByUrl.get(part.image_url.url);
    return access !== undefined && !isSameChatPrivateAccess(access);
  });

  const fileLimit = Math.max(0, Math.floor(maxFileAmount));
  const totalUploadCount = base64ImageParts.length + crossPrefixLocalImageParts.length;
  if (totalUploadCount > fileLimit) {
    throw new UserError(`Image amount exceeds limit: ${totalUploadCount}, maximum ${fileLimit}`);
  }

  base64ImageParts.forEach((part) => {
    const dataUrl = part.image_url.url;
    if (parsedImageCache.has(dataUrl)) return;
    parsedImageCache.set(dataUrl, parseImageDataUrl({ dataUrl, maxBytesPerFile }));
  });

  const copyLocalSignedImageToChat = async (
    access: VerifiedS3DownloadAccess
  ): Promise<{ key: string; url: string } | undefined> => {
    let download;
    try {
      download = await openS3DownloadStream({ payload: access });
    } catch (error) {
      if (error === CommonErrEnum.fileNotFound) {
        logger.warn('Skip missing local S3 image during completion message normalization', {
          objectKey: access.objectKey
        });
        return undefined;
      }
      throw error;
    }

    if (download.contentLength !== undefined && download.contentLength > maxBytesPerFile) {
      download.stream.destroy();
      throw new UserError(
        `Image size exceeds limit: ${download.contentLength} bytes, maximum ${maxBytesPerFile} bytes`
      );
    }

    const body = await readStreamToBuffer({
      stream: download.stream,
      onReadBytes: (readBytes) => {
        if (readBytes > maxBytesPerFile) {
          throw new UserError(
            `Image size exceeds limit: ${readBytes} bytes, maximum ${maxBytesPerFile} bytes`
          );
        }
      }
    });

    if (body.length <= 0) {
      throw new UserError('Image size exceeds limit: 0 bytes');
    }

    const rawMime = download.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    const contentType =
      detectImageTypeFromBuffer(body) ?? (isValidImageContentType(rawMime) ? rawMime : undefined);
    if (!contentType) {
      throw new UserError(`Unsupported image content type: ${rawMime || 'unknown'}`);
    }

    const subtype = contentType.split('/')[1];
    const extension = imageExtensionMap[contentType] ?? subtype;
    const filename =
      download.filename && download.filename !== 'file' ? download.filename : `image.${extension}`;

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
  };

  const normalizeImagePart = async (part: ImageUrlPart): Promise<ImageUrlPart> => {
    const imgUrl = part.image_url.url;
    if (/^data:image\//i.test(imgUrl)) {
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

      const uploaded = await uploadResult;
      if (!uploaded) return part;
      return {
        ...part,
        key: uploaded.key,
        image_url: {
          ...part.image_url,
          url: uploaded.url
        }
      };
    }

    if (part.key) return part;

    const access = verifiedLocalAccessByUrl.get(imgUrl);
    if (!access) return part;

    if (isSameChatPrivateAccess(access)) {
      return {
        ...part,
        key: access.objectKey
      };
    }

    const copiedResult = (() => {
      const cached = uploadCache.get(imgUrl);
      if (cached) return cached;

      const copyPromise = copyLocalSignedImageToChat(access);
      uploadCache.set(imgUrl, copyPromise);
      return copyPromise;
    })();

    const copied = await copiedResult;
    if (!copied) return part;

    return {
      ...part,
      key: copied.key,
      image_url: {
        ...part.image_url,
        url: copied.url
      }
    };
  };

  const normalizeFilePart = (part: FileUrlPart): FileUrlPart => {
    if (part.key) return part;
    const access = verifiedLocalAccessByUrl.get(part.url);
    if (!access || !isSameChatPrivateAccess(access)) return part;
    return {
      ...part,
      key: access.objectKey
    };
  };

  return Promise.all(
    messages.map(async (rawMessage) => {
      const message = stripInboundInteractive(rawMessage);
      if (message.role !== 'user' || !Array.isArray(message.content)) return message;

      const content = await Promise.all(
        message.content.map((part) => {
          if (part.type === 'image_url') return normalizeImagePart(part);
          if (part.type === 'file_url') return Promise.resolve(normalizeFilePart(part));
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
