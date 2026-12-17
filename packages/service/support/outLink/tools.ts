import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import type { DbSession } from '@fastgpt/dal/db/types';
import { axios } from '../../common/api/axios';
import { getSafeHttpErrorLog } from '../../common/api/httpError';
import { FastGPTProUrl } from '../../common/system/constants';
import {
  type ChatHistoryItemResType,
  type UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { getLogger, LogCategories } from '../../common/logger';
import { Readable } from 'node:stream';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { getS3ChatSource } from '../../common/s3/sources/chat';

const logger = getLogger(LogCategories.MODULE.OUTLINK.TOOLS);

/**
 * Combine and clean multiple queries into one.
 */
export const composeOutLinkQuery = (
  ...queries: UserChatItemValueItemType[][]
): UserChatItemValueItemType[] => {
  const items = queries.flat();
  const content = items
    .flatMap((item) => (item.text?.content ? [item.text.content] : []))
    .join('\n');

  return [
    ...(content ? [{ text: { content } }] : []),
    ...items.flatMap((item) => (item.file ? [{ file: item.file }] : []))
  ];
};

/**
 * Cite the text content of a query and preserve anything else.
 */
export const citeOutLinkQuery = (query: UserChatItemValueItemType[]): UserChatItemValueItemType[] =>
  composeOutLinkQuery(query).map((item) =>
    item.text?.content
      ? {
          text: { content: `<Cite>${item.text.content}</Cite>` }
        }
      : item
  );

/**
 * Indicates an outlink file download stream exceeds the size limit.
 * Stream.Readable.destroy needs this Error.
 */
export class OutLinkFileSizeExceededError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`OutLink file exceeds maximum allowed size (${maxBytes} bytes)`);
    this.name = 'OutLinkFileSizeExceededError';
    this.maxBytes = maxBytes;
  }
}

/**
 * 将外部渠道下载流包装为带字节和可选时长限制的 Readable。
 * 下游停止消费时会同步销毁源流。
 */
export const createOutLinkFileLimitStream = ({
  source,
  maxBytes,
  timeoutMs
}: {
  source: Readable;
  maxBytes: number;
  timeoutMs?: number;
}) => {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error('maxBytes must be a finite positive number');
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('timeoutMs must be a finite positive number');
  }

  return Readable.from(
    (async function* () {
      let totalBytes = 0;
      const timeout =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              source.destroy(new Error('OutLink file download timeout'));
            }, timeoutMs);

      try {
        for await (const chunk of source) {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buffer.length;

          if (totalBytes > maxBytes) {
            const error = new OutLinkFileSizeExceededError(maxBytes);
            source.destroy(error);
            throw error;
          }

          yield chunk;
        }
      } finally {
        if (timeout) clearTimeout(timeout);
        if (!source.destroyed) {
          source.destroy();
        }
      }
    })(),
    { objectMode: false }
  );
};

/** Uploads a bounded outlink file to the app chat source. */
export const uploadOutLinkFile = async ({
  source,
  contentLength,
  maxBytes,
  timeoutMs,
  appId,
  chatId,
  userId,
  filename,
  contentType
}: {
  source: Readable | Buffer;
  contentLength?: number;
  maxBytes: number;
  timeoutMs?: number;
  appId: string;
  chatId: string;
  userId: string;
  filename: string;
  contentType?: string;
}) => {
  const destroySource = () => {
    if (source instanceof Readable && !source.destroyed) source.destroy();
  };
  if (
    (Number.isFinite(contentLength) && (contentLength as number) > maxBytes) ||
    (Buffer.isBuffer(source) && source.length > maxBytes)
  ) {
    destroySource();
    throw new OutLinkFileSizeExceededError(maxBytes);
  }

  if (Buffer.isBuffer(source)) {
    return getS3ChatSource().uploadChatFile({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      body: source,
      chatId,
      uId: userId,
      filename,
      contentType
    });
  }

  const limitedStream = createOutLinkFileLimitStream({ source, maxBytes, timeoutMs });
  let sizeError: OutLinkFileSizeExceededError | undefined;
  limitedStream.once('error', (error) => {
    if (error instanceof OutLinkFileSizeExceededError) sizeError = error;
  });

  try {
    return await getS3ChatSource().uploadChatFile({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      body: limitedStream,
      chatId,
      uId: userId,
      filename,
      contentType
    });
  } catch (error) {
    throw sizeError ?? error;
  } finally {
    destroySource();
  }
};

export const addOutLinkUsage = async ({
  shareId,
  totalPoints,
  tx
}: {
  shareId: string;
  totalPoints: number;
  tx?: DbSession;
}) => {
  try {
    await injectRepo(OutLinkRepoToken).incrementUsagePointsByShareId({
      shareId,
      delta: totalPoints,
      tx
    });
  } catch (err) {
    logger.error('Failed to update outlink usage', { error: err });
    if (tx !== undefined || isDbTransactionOutcomeUnknownError(err)) {
      throw err;
    }
  }
};

export const pushResult2Remote = async ({
  shareId,
  chatId,
  outLinkUid,
  appName,
  flowResponses
}: {
  shareId: string;
  chatId: string;
  outLinkUid?: string; // raw id, not parse
  appName: string;
  flowResponses?: ChatHistoryItemResType[];
}) => {
  if (!shareId || !outLinkUid || !FastGPTProUrl) return;
  try {
    const hookUrl = await injectRepo(OutLinkRepoToken).findHookUrlByShareId({
      shareId
    });
    if (!hookUrl) return;

    await axios({
      method: 'post',
      baseURL: hookUrl,
      url: '/shareAuth/finish',
      data: {
        token: outLinkUid,
        appName,
        responseData: flowResponses,
        chatId
      }
    });
  } catch (error) {
    // 原始 AxiosError 会携带回调 token、工作流响应和上游头/正文，日志仅记录脱敏后的 HTTP 诊断摘要
    logger.error('Failed to push outlink result to remote hook', {
      shareId,
      error: getSafeHttpErrorLog(error)
    });
  }
};
