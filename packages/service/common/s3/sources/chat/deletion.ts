import { injectRepo } from '@fastgpt/dal/db/container';
import { ChatRepoToken } from '@fastgpt/dal/db/repos/chat/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { S3TtlPrefixKeySchema } from '@fastgpt/dal/db/repos/s3Ttl/repo.type';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { S3Buckets } from '../../config/constants';
import { S3Sources } from '../../contracts/type';
import { encodeS3ObjectKeySegment } from '../../keySanitizer';
import { parseChatFileS3Key } from './key';
import { DelChatFileByPrefixSchema, type DelChatFileByPrefixParams } from './type';

export type ChatFileScope = Required<DelChatFileByPrefixParams>;
export type ChatFileSnapshot = ChatFileScope & {
  keys: Record<keyof typeof S3Buckets, string[]>;
};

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
    prefixes.add(path.map(encodeS3ObjectKeySegment).join('/') + '/');
    // 原始路径含分隔符或转义序列时可能与另一会话的规范路径重叠。
    if (suffix.every((part) => !/[/\\]|%[a-f\d]{2}/i.test(part))) {
      prefixes.add(path.join('/') + '/');
    }
  }
  return [...prefixes].filter((prefix) => S3TtlPrefixKeySchema.safeParse(prefix).success);
}

/** 事务外冻结目标。事务重试和队列补投都不能重新列举可复用的会话目录。 */
export async function snapshotChatFiles(items: ChatFileScope[]): Promise<ChatFileSnapshot[]> {
  return batchRun({
    arr: items,
    fn: async (item) => {
      const keys: ChatFileSnapshot['keys'] = { private: [], public: [] };
      const prefixes = getChatDeletePrefixes(item);
      for (const name of ['private', 'public'] as const) {
        if (name === 'public' && S3Buckets.public === S3Buckets.private) continue;
        const bucket = global.s3BucketMap?.[S3Buckets[name]];
        if (!bucket) throw new Error(`S3 bucket unavailable: ${name}`);
        for (const prefix of prefixes) {
          await bucket.client.listObjects({
            prefix,
            onPage: async (page) => {
              keys[name].push(...page);
            }
          });
        }
      }
      return { ...item, keys };
    }
  });
}

/** 旧版会话前缀没有清单。整源路径最长为 chat/<类型>/<来源>/，再向下的目录不能整批重放。 */
export const isLegacyChatDeletionPrefix = (prefix: string) =>
  prefix.startsWith('chat/') && prefix.split('/').length >= 5;

/** 仅用于升级前遗留的登记或队列任务。S3 时间可能只有秒精度，同秒和时间未知的对象留给对账。 */
export async function listLegacyChatDeletionKeys({
  bucketName,
  prefix,
  before
}: {
  bucketName: string;
  prefix: string;
  before: number;
}) {
  const bucket = global.s3BucketMap?.[bucketName];
  if (!bucket) throw new Error(`S3 bucket unavailable: ${bucketName}`);
  const cutoff = Math.floor(before / 1000) * 1000;
  const keys: string[] = [];
  await bucket.client.listObjects({
    prefix,
    onPage: async (page, times) => {
      for (const key of page) {
        const time = times?.get(key);
        if (time && time < cutoff) keys.push(key);
      }
    }
  });
  if (!keys.length) return [];
  // 旧任务可能在删除提交很久后才入队。若会话已重建，仅凭时间无法区分归属。
  const scope = parseChatFileS3Key(keys[0]);
  if (
    !scope ||
    (await injectRepo(ChatRepoToken).existsByScope({
      sourceType: scope.sourceType,
      sourceId: scope.sourceId,
      chatId: scope.chatId
    }))
  )
    return [];
  const pending = new Set(await injectRepo(S3TtlRepoToken).findPendingKeys({ bucketName, keys }));
  return keys.filter((key) => !pending.has(key));
}
