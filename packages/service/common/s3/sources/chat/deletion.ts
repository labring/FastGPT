import { injectRepo } from '@fastgpt/dal/db/container';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { ChatDeletionBuffer } from './pages';
import { collectStorageObjectKeyViolations } from '@fastgpt-sdk/storage';
import {
  S3TtlPrefixKeySchema,
  S3_TTL_BATCH_KEYS_CHUNK_SIZE,
  CreateS3TtlBatchKeysInputSchema
} from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { batchRunSettled } from '@fastgpt/global/common/system/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { S3Buckets } from '../../config/constants';
import { S3Sources } from '../../contracts/type';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { parseChatFileS3Key } from './key';
import { DelChatFileByPrefixSchema, type DelChatFileByPrefixParams } from './type';

export type ChatFileScope = Required<DelChatFileByPrefixParams>;
const pageSchema = CreateS3TtlBatchKeysInputSchema.omit({ expiredTime: true });
export type ChatFilePages = AsyncIterable<{ bucketName: string; keys: readonly string[] }>;
export type ChatFileSnapshot = ChatFileScope & { pages: ChatFilePages };

/** 整源删除和单会话列举共用新旧路径。会话标识必须成对提供，避免退化到用户目录。 */
export function getChatDeletePrefixes(
  params: ChatFileScope | Pick<ChatFileScope, 'sourceType' | 'sourceId'>
) {
  const { sourceType, sourceId, chatId, uId } = DelChatFileByPrefixSchema.parse(params);
  if ((uId === undefined) !== (chatId === undefined)) throw new Error('Incomplete chat file scope');
  const suffix = uId && chatId ? [uId, chatId] : [];
  const paths = [[S3Sources.chat, sourceType, sourceId, ...suffix]];
  if (sourceType === ChatSourceTypeEnum.app) paths.push([S3Sources.chat, sourceId, ...suffix]);

  const prefixes = new Set<string>();
  for (const path of paths) {
    if (path.some((part) => collectStorageObjectKeyViolations(part).includes('invalid_unicode')))
      continue;
    prefixes.add(path.map(encodeS3ObjectKeySegment).join('/') + '/');
    // 原始路径含分隔符或转义序列时可能与另一会话的规范路径重叠。
    if (suffix.every((part) => !/[/\\]|%[a-f\d]{2}/i.test(part))) {
      prefixes.add(path.join('/') + '/');
    }
  }
  return [...prefixes].filter(
    (prefix) =>
      S3TtlPrefixKeySchema.safeParse(prefix).success &&
      !collectStorageObjectKeyViolations(prefix).length
  );
}

async function listFiles(
  buffer: ChatDeletionBuffer,
  targets: { bucketName: string; prefixes: string[]; before?: number }[]
) {
  const pages = buffer.pages(pageSchema);
  for (const { bucketName, prefixes, before } of targets) {
    if (!prefixes.length) continue;
    const bucket = global.s3BucketMap?.[bucketName];
    if (!bucket) throw new Error(`S3 bucket unavailable: ${bucketName}`);
    for (const prefix of prefixes) {
      await bucket.client.listObjects({
        prefix,
        onPage: async (page, times) => {
          const selected =
            before === undefined
              ? page
              : page.filter((key) => (times?.get(key) ?? Infinity) < before);
          for (let i = 0; i < selected.length; i += S3_TTL_BATCH_KEYS_CHUNK_SIZE) {
            const keys = selected.slice(i, i + S3_TTL_BATCH_KEYS_CHUNK_SIZE);
            await pages.append({ bucketName, keys }, keys.length);
          }
        }
      });
    }
  }
  return pages;
}

/** 等全部并发列举结束后才能释放临时文件，真实存储错误仍中止整个批次。 */
export async function snapshotChatFiles(
  items: ChatFileScope[],
  buffer: ChatDeletionBuffer
): Promise<ChatFileSnapshot[]> {
  const buckets = [...new Set([S3Buckets.private, S3Buckets.public])];
  const results = await batchRunSettled({
    arr: items,
    fn: async (item) => {
      const prefixes = getChatDeletePrefixes(item);
      const pages = await listFiles(
        buffer,
        buckets.map((bucketName) => ({ bucketName, prefixes }))
      );
      return { ...item, pages };
    }
  });
  return results.map((result) => {
    if (!result.success) throw result.error;
    return result.data;
  });
}

/** 旧版会话前缀没有清单。整源路径最长为 chat/<类型>/<来源>/，再向下的目录不能整批重放。 */
export const isLegacyChatDeletionPrefix = (prefix: string) =>
  prefix.startsWith('chat/') && prefix.split('/').length >= 5;

/** 仅用于升级前遗留的登记或队列任务。S3 时间可能只有秒精度，同秒和时间未知的对象留给对账。 */
export async function withLegacyChatDeletion<T>(
  { bucketName, prefix, before }: { bucketName: string; prefix: string; before: number },
  consume: (pages: ChatFilePages, buffer: ChatDeletionBuffer) => Promise<T>
) {
  if (collectStorageObjectKeyViolations(prefix).length) return;
  const buffer = new ChatDeletionBuffer();
  try {
    const pages = await listFiles(buffer, [
      { bucketName, prefixes: [prefix], before: Math.floor(before / 1000) * 1000 }
    ]);
    // 旧任务可能在删除提交很久后才入队，若会话已重建，仅凭时间无法区分归属。
    for await (const page of pages) {
      const scope = parseChatFileS3Key(page.keys[0]);
      if (
        !scope ||
        (await injectRepo(ChatRepoToken).existsByScope({
          sourceType: scope.sourceType,
          sourceId: scope.sourceId,
          chatId: scope.chatId
        }))
      )
        return;
      return await consume(pages, buffer);
    }
  } finally {
    await buffer.close();
  }
}

/** 逐页排除仍受临时 TTL 保护的对象，避免清理下一轮待发送的附件。 */
export async function* permanentChatFiles(pages: ChatFilePages, tx?: DbSession) {
  const repo = injectRepo(S3TtlRepoToken);
  for await (const { bucketName, keys } of pages) {
    const pending = new Set(await repo.findPendingKeys({ bucketName, keys, tx }));
    const permanent = keys.filter((key) => !pending.has(key));
    if (permanent.length) yield { bucketName, keys: permanent };
  }
}
