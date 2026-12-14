import { Readable } from 'node:stream';
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam
} from '@fastgpt/global/core/ai/llm/type';
import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { UserError } from '@fastgpt/global/common/error/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { isS3AccessLinkError } from '@fastgpt-sdk/storage/access-link';
import { detectImageTypeFromBuffer, isValidImageContentType } from '../../common/file/image/utils';
import { createSizeLimitedStream } from '../../common/file/stream';
import { getLogger, LogCategories } from '../../common/logger';
import { verifyS3DownloadAccess } from '../../common/s3/accessLink/downloadAlias/service';
import type { VerifiedS3DownloadAccess } from '../../common/s3/accessLink/type';
import {
  isExpiredLocalSignedDownloadUrl,
  resolveS3DownloadAliasFromUrl
} from '../../common/s3/accessLink/url';
import { S3Buckets } from '../../common/s3/config/constants';
import { openS3DownloadStream } from '../../common/s3/download';
import { getS3ChatSource } from '../../common/s3/sources/chat';
import { isAuthorizedChatFileS3Key } from '../../common/s3/sources/chat/key';

const logger = getLogger(LogCategories.MODULE.CHAT.HISTORY);

const LOCAL_SIGNED_URL_CONCURRENCY = 4;
// IMAGE_SIGNATURES 中最长的魔数/头校验为 WEBP（12 字节），取 16 字节即可完成全部图片类型嗅探。
const IMAGE_HEADER_SNIFF_BYTES = 16;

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

const toBufferChunk = (value: unknown): Buffer => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value);
  throw new TypeError('Unexpected non-binary stream chunk');
};

/**
 * 仅从 S3 源流读取有限文件头（最多 16 字节）用于图片魔数嗅探，避免将整张大图缓存在内存。
 */
const sniffImageStreamHeader = async ({
  stream,
  maxBytesPerFile
}: {
  stream: Readable;
  maxBytesPerFile: number;
}) => {
  const iterator = stream[Symbol.asyncIterator]();
  const initialChunks: Buffer[] = [];
  let initialBytes = 0;
  let ended = false;

  try {
    while (initialBytes < IMAGE_HEADER_SNIFF_BYTES) {
      const next = await iterator.next();
      if (next.done) {
        ended = true;
        break;
      }
      const chunk = toBufferChunk(next.value);
      if (chunk.length === 0) continue;
      initialBytes += chunk.length;
      if (initialBytes > maxBytesPerFile) {
        throw new UserError(
          `Image size exceeds limit: ${initialBytes} bytes, maximum ${maxBytesPerFile} bytes`
        );
      }
      initialChunks.push(chunk);
    }
  } catch (error) {
    stream.destroy();
    throw error;
  }

  return {
    iterator,
    initialChunks,
    initialBytes,
    ended,
    headerBuffer: Buffer.concat(initialChunks, initialBytes).subarray(0, IMAGE_HEADER_SNIFF_BYTES)
  };
};

/** 无损回放已嗅探头块与源流剩余分片，退出时确保底层源流被释放。 */
async function* replaySniffedStream({
  sourceStream,
  iterator,
  initialChunks,
  ended
}: {
  sourceStream: Readable;
  iterator: AsyncIterator<unknown>;
  initialChunks: Buffer[];
  ended: boolean;
}): AsyncGenerator<Buffer> {
  try {
    for (const chunk of initialChunks) {
      yield chunk;
    }
    if (ended) return;
    while (true) {
      const next = await iterator.next();
      if (next.done) return;
      const chunk = toBufferChunk(next.value);
      if (chunk.length > 0) {
        yield chunk;
      }
    }
  } finally {
    if (!sourceStream.destroyed && !sourceStream.readableEnded) {
      sourceStream.destroy();
    }
  }
}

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
 * - Data URL 先校验数量与大小，再上传到当前会话的私有 S3 路径并附带稳定 key；
 * - 未携带 key 的本实例签名下载短链按签名别名去重并通过 batchRun 限并发验签：
 *   - 已确认失效（已过期、被吊销或对象不存在）的本地短链在入站直接移除该媒体 part；若移除导致本轮
 *     用户消息为空，则保留 `'null'` 文本占位，避免 GPTMessages2Chats 删掉用户轮次；
 *   - 已归属当前会话私有路径的直接绑定 key；
 *   - 跨会话/跨资源图片以有限文件头嗅探类型后经 createSizeLimitedStream 流式校验字节上限并转存至当前会话私有 S3 路径。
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
  const base64UploadCache = new Map<string, Promise<{ key: string; url: string }>>();
  const parsedImageCache = new Map<string, ReturnType<typeof parseImageDataUrl>>();

  type ImageUrlPart = Extract<ChatCompletionContentPart, { type: 'image_url' }>;
  type FileUrlPart = Extract<ChatCompletionContentPart, { type: 'file_url' }>;

  const base64ImageParts: ImageUrlPart[] = [];
  const localSignedImageParts: { part: ImageUrlPart; signedAlias: string }[] = [];
  const localSignedFileParts: { part: FileUrlPart; signedAlias: string }[] = [];
  const invalidLocalAliases = new Set<string>();

  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;

    for (const part of message.content) {
      if (part.type === 'image_url') {
        const url = part.image_url.url;
        if (/^data:image\//i.test(url)) {
          base64ImageParts.push(part);
          continue;
        }
        if (!part.key) {
          const signedAlias = resolveS3DownloadAliasFromUrl(url);
          if (!signedAlias) continue;
          if (isExpiredLocalSignedDownloadUrl(url)) {
            invalidLocalAliases.add(signedAlias);
          } else {
            localSignedImageParts.push({ part, signedAlias });
          }
        }
      } else if (part.type === 'file_url' && !part.key) {
        const signedAlias = resolveS3DownloadAliasFromUrl(part.url);
        if (!signedAlias) continue;
        if (isExpiredLocalSignedDownloadUrl(part.url)) {
          invalidLocalAliases.add(signedAlias);
        } else {
          localSignedFileParts.push({ part, signedAlias });
        }
      }
    }
  }

  // 按签名别名去重并复用 batchRun 限制并发验签；已确认失效的本地短链记入 invalidLocalAliases 供入站移除，
  // 基础设施异常触发 batchRun 停止派发并向上抛出。
  const verifiedAccessByAlias = new Map<string, VerifiedS3DownloadAccess>();
  const uniqueLocalAliases = Array.from(
    new Set([
      ...localSignedImageParts.map(({ signedAlias }) => signedAlias),
      ...localSignedFileParts.map(({ signedAlias }) => signedAlias)
    ])
  );

  await batchRun({
    arr: uniqueLocalAliases,
    batchSize: LOCAL_SIGNED_URL_CONCURRENCY,
    fn: async (signedAlias) => {
      try {
        const access = await verifyS3DownloadAccess(signedAlias);
        verifiedAccessByAlias.set(signedAlias, access);
      } catch (error) {
        if (isS3AccessLinkError(error) || error === CommonErrEnum.fileNotFound) {
          logger.warn(
            'Drop unverifiable local signed URL during completion message normalization',
            { error }
          );
          invalidLocalAliases.add(signedAlias);
          return;
        }
        throw error;
      }
    }
  });

  const isSameChatPrivateAccess = (access: VerifiedS3DownloadAccess) =>
    access.bucketName === S3Buckets.private &&
    isAuthorizedChatFileS3Key({
      key: access.objectKey,
      sourceType,
      sourceId,
      uid,
      chatId
    });

  const crossPrefixLocalImageParts = localSignedImageParts.filter(({ signedAlias }) => {
    const access = verifiedAccessByAlias.get(signedAlias);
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
    signedAlias: string,
    access: VerifiedS3DownloadAccess
  ): Promise<{ key: string; url: string } | undefined> => {
    let download;
    try {
      download = await openS3DownloadStream({ payload: access });
    } catch (error) {
      if (error === CommonErrEnum.fileNotFound) {
        logger.warn('Drop missing local S3 image during completion message normalization', {
          error,
          objectKey: access.objectKey
        });
        invalidLocalAliases.add(signedAlias);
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

    const { iterator, initialChunks, initialBytes, ended, headerBuffer } =
      await sniffImageStreamHeader({
        stream: download.stream,
        maxBytesPerFile
      });

    if (initialBytes <= 0) {
      download.stream.destroy();
      throw new UserError('Image size exceeds limit: 0 bytes');
    }

    const rawMime = download.contentType.split(';')[0]?.trim().toLowerCase() ?? '';
    const contentType =
      detectImageTypeFromBuffer(headerBuffer) ??
      (isValidImageContentType(rawMime) ? rawMime : undefined);
    if (!contentType) {
      download.stream.destroy();
      throw new UserError(`Unsupported image content type: ${rawMime || 'unknown'}`);
    }

    const subtype = contentType.split('/')[1];
    const extension = imageExtensionMap[contentType] ?? subtype;
    const filename =
      download.filename && download.filename !== 'file' ? download.filename : `image.${extension}`;

    const replaySource = Readable.from(
      replaySniffedStream({
        sourceStream: download.stream,
        iterator,
        initialChunks,
        ended
      })
    );
    replaySource.once('close', () => {
      if (!download.stream.destroyed && !download.stream.readableEnded) {
        download.stream.destroy();
      }
    });

    const boundedStream = createSizeLimitedStream({
      stream: replaySource,
      maxBytes: maxBytesPerFile,
      createExceededError: (bytesRead) =>
        new UserError(
          `Image size exceeds limit: ${bytesRead} bytes, maximum ${maxBytesPerFile} bytes`
        )
    });

    try {
      const { key, accessUrl } = await chatS3.uploadChatFile({
        sourceType,
        sourceId,
        chatId,
        uId: uid,
        filename,
        body: boundedStream,
        contentType
      });
      return { key, url: accessUrl.url };
    } finally {
      if (!boundedStream.destroyed && !boundedStream.readableEnded) {
        boundedStream.destroy();
      }
      if (!download.stream.destroyed && !download.stream.readableEnded) {
        download.stream.destroy();
      }
    }
  };

  // 按签名别名去重并复用 batchRun 限并发执行跨会话图片流式转存；任一任务失败后自动停止派发剩余任务。
  const copiedImageByAlias = new Map<string, { key: string; url: string }>();
  const uniqueCrossPrefixAliases = Array.from(
    new Set(crossPrefixLocalImageParts.map(({ signedAlias }) => signedAlias))
  );

  await batchRun({
    arr: uniqueCrossPrefixAliases,
    batchSize: LOCAL_SIGNED_URL_CONCURRENCY,
    fn: async (signedAlias) => {
      const access = verifiedAccessByAlias.get(signedAlias);
      if (!access) return;
      const copied = await copyLocalSignedImageToChat(signedAlias, access);
      if (copied) {
        copiedImageByAlias.set(signedAlias, copied);
      }
    }
  });

  const normalizeImagePart = async (part: ImageUrlPart): Promise<ImageUrlPart | undefined> => {
    const imgUrl = part.image_url.url;
    if (/^data:image\//i.test(imgUrl)) {
      const uploadResult = (() => {
        const cached = base64UploadCache.get(imgUrl);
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

        base64UploadCache.set(imgUrl, upload);
        return upload;
      })();

      const uploaded = await uploadResult;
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

    const signedAlias = resolveS3DownloadAliasFromUrl(imgUrl);
    if (!signedAlias) return part;

    if (invalidLocalAliases.has(signedAlias)) {
      return undefined;
    }

    const access = verifiedAccessByAlias.get(signedAlias);
    if (!access) return part;

    if (isSameChatPrivateAccess(access)) {
      return {
        ...part,
        key: access.objectKey
      };
    }

    const copied = copiedImageByAlias.get(signedAlias);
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

  const normalizeFilePart = (part: FileUrlPart): FileUrlPart | undefined => {
    if (part.key) return part;
    const signedAlias = resolveS3DownloadAliasFromUrl(part.url);
    if (!signedAlias) return part;

    if (invalidLocalAliases.has(signedAlias)) {
      return undefined;
    }

    const access = verifiedAccessByAlias.get(signedAlias);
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

      let droppedInvalidLocalMedia = false;
      const normalizedParts = await Promise.all(
        message.content.map(async (part) => {
          if (part.type === 'image_url') {
            const next = await normalizeImagePart(part);
            if (next === undefined) droppedInvalidLocalMedia = true;
            return next;
          }
          if (part.type === 'file_url') {
            const next = normalizeFilePart(part);
            if (next === undefined) droppedInvalidLocalMedia = true;
            return next;
          }
          return part;
        })
      );
      const content = normalizedParts.filter(
        (part): part is ChatCompletionContentPart => part !== undefined
      );

      // 仅当移除失效本地媒体导致本轮用户消息变空时保留文本占位，
      // 防止 GPTMessages2Chats 过滤掉整条 Human 轮次并让 completions.ts pop 错位。
      return {
        ...message,
        content:
          droppedInvalidLocalMedia && content.length === 0
            ? [{ type: 'text' as const, text: 'null' }]
            : content
      };
    })
  );
};
