import { ChatSourceEnum } from '@fastgpt/global/core/chat/constants';
import type { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { Types } from '@fastgpt/service/common/mongo';
import { MongoChat } from '@fastgpt/service/core/chat/chatSchema';
import { MongoAppChatLog } from '@fastgpt/service/core/app/logs/chatLogsSchema';
import { MongoOutLink } from '@fastgpt/service/support/outLink/schema';
import { getChatSourceByPublishChannel } from '@fastgpt/global/core/chat/utils';
import { ChatPublishSourceSchema } from '@fastgpt/global/core/chat/publishSource/type';
import { ChatSourceSchema } from '@fastgpt/global/core/chat/schema';
import { LegacyPublishSourceRecordSchema, canRestoreOutLinkReference } from './utils';

// 日常读取可归类为未知；迁移核验已落库的新来源时必须检查原值，不能把解析兜底视为已完成写入。
const StoredPublishSourceSchema = ChatPublishSourceSchema.extend({
  type: ChatSourceSchema.unwrap()
});
const validChatSourceTypes = new Set<string>(StoredPublishSourceSchema.shape.type.options);
const internalSources = new Set<ChatSourceEnum>([
  ChatSourceEnum.online,
  ChatSourceEnum.test,
  ChatSourceEnum.cronJob,
  // 未知来源没有可确认的渠道，不计入已知外部渠道缺失 ID 的数量。
  ChatSourceEnum.unknown
]);

const publishSourceBackfillProjection = {
  teamId: 1,
  appId: 1,
  sourceType: 1,
  source: 1,
  shareId: 1,
  sourceName: 1,
  publishSource: 1
} as const;

const DEFAULT_WRITE_CHUNK_SIZE = 500;
const MAX_OUTLINK_CACHE_ENTRIES = 20_000;

export type PublishSourceMigrationStage = 'chats' | 'chatLogs';

export type OutLinkCandidate = {
  _id: unknown;
  type: PublishChannelEnum;
  shareId: string;
  teamId: unknown;
  appId: unknown;
};

export type PublishSourceRawRecord = Record<string, unknown> & {
  _id: Types.ObjectId;
};

/** 创建有界 `shareId -> outlinks` 进程缓存，避免主扫描跨批重复回表查询静态外链。 */
export const createPublishSourceOutLinkCache = () => new Map<string, OutLinkCandidate[]>();

/** 主库与日志库分别扫描，不能用当前 Chat 来源反填历史统计桶。 */
export const getPublishSourceMigrationModel = (stage: PublishSourceMigrationStage) =>
  stage === 'chats' ? MongoChat.collection : MongoAppChatLog.collection;

const loadOutLinksByShareIds = async ({
  shareIds,
  cache
}: {
  shareIds: string[];
  cache?: Map<string, OutLinkCandidate[]>;
}): Promise<Map<string, OutLinkCandidate[]>> => {
  const result = new Map<string, OutLinkCandidate[]>();
  if (!shareIds.length) return result;

  const missingShareIds: string[] = [];
  for (const shareId of shareIds) {
    const cached = cache?.get(shareId);
    if (cached !== undefined) {
      result.set(shareId, cached);
    } else {
      missingShareIds.push(shareId);
    }
  }
  if (!missingShareIds.length) return result;

  const channels = await MongoOutLink.find(
    { shareId: { $in: missingShareIds } },
    '_id type shareId teamId appId'
  ).lean<OutLinkCandidate[]>();

  for (const shareId of missingShareIds) {
    result.set(shareId, []);
  }
  for (const channel of channels) {
    const group = result.get(channel.shareId);
    if (group) {
      group.push(channel);
    } else {
      result.set(channel.shareId, [channel]);
    }
  }
  if (cache) {
    for (const shareId of missingShareIds) {
      if (cache.size >= MAX_OUTLINK_CACHE_ENTRIES) break;
      cache.set(shareId, result.get(shareId) ?? []);
    }
  }
  return result;
};

const runConcurrentChunks = async <T, R>({
  chunks,
  concurrency,
  signal,
  worker
}: {
  chunks: T[][];
  concurrency: number;
  signal?: AbortSignal;
  worker: (chunk: T[]) => Promise<R>;
}): Promise<R[]> => {
  signal?.throwIfAborted();
  if (!chunks.length) return [];

  const results = new Array<R>(chunks.length);
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;
  const shouldStop = () => Boolean(signal?.aborted) || hasError;
  const workerCount = Math.min(Math.max(1, concurrency), chunks.length);

  // 首错或中止后立即停止领取后续分片，并等全部在途写入排空后再返回，防止旧执行者残留后台写入。
  await Promise.allSettled(
    Array.from({ length: workerCount }, async () => {
      while (!shouldStop()) {
        const currentIndex = nextIndex++;
        if (currentIndex >= chunks.length || shouldStop()) return;
        try {
          results[currentIndex] = await worker(chunks[currentIndex]);
        } catch (error) {
          if (!hasError) {
            firstError = error;
            hasError = true;
          }
          return;
        }
      }
    })
  );

  signal?.throwIfAborted();
  if (hasError) {
    throw firstError;
  }
  return results;
};

/** 在固定上界内按 `_id` 索引单次直接扫描完整候选字段，消除先查 `_id` 再 `$in` 回表的二次往返。 */
export const readPublishSourceBackfillBatch = async ({
  stage,
  endId,
  lastId,
  limit,
  signal
}: {
  stage: PublishSourceMigrationStage;
  endId: string;
  lastId: string | null;
  limit: number;
  signal?: AbortSignal;
}): Promise<PublishSourceRawRecord[]> => {
  signal?.throwIfAborted();
  const records = (await getPublishSourceMigrationModel(stage)
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: publishSourceBackfillProjection }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .batchSize(limit)
    .toArray()) as PublishSourceRawRecord[];
  signal?.throwIfAborted();
  return records;
};

/**
 * 基于已读取记录批量构建并分片提交带 CAS 条件的 `bulkWrite`，消除重复读取与串行阻塞。
 *
 * - 已有合法 `publishSource` 原样保留且不写库；
 * - 主扫描可复用有界 `outLinkCache`，失败重试路径不传缓存以确保读到最新外链修复；
 * - 任一分片存在 CAS 未命中时仅重读该分片文档确认新来源，未落盘项记入失败重试队列。
 */
export const backfillPublishSourceRecords = async ({
  stage,
  rawRecords,
  outLinkCache,
  writeChunkSize = DEFAULT_WRITE_CHUNK_SIZE,
  writeConcurrency = stage === 'chatLogs' ? 4 : 2,
  signal
}: {
  stage: PublishSourceMigrationStage;
  rawRecords: PublishSourceRawRecord[];
  outLinkCache?: Map<string, OutLinkCandidate[]>;
  writeChunkSize?: number;
  writeConcurrency?: number;
  signal?: AbortSignal;
}) => {
  signal?.throwIfAborted();
  const collection = getPublishSourceMigrationModel(stage);
  const failures = new Map<string, unknown>();
  if (!rawRecords.length) return failures;

  // 1. 仅校验待回填记录；已有新来源始终是权威值。
  const records = rawRecords.flatMap((raw) => {
    try {
      if (raw.publishSource !== undefined && raw.publishSource !== null) {
        StoredPublishSourceSchema.parse(raw.publishSource);
        return [];
      }
      return [{ raw, record: LegacyPublishSourceRecordSchema.parse(raw) }];
    } catch (error) {
      failures.set(String(raw._id), error);
      return [];
    }
  });
  if (!records.length) return failures;

  // 2. 外链引用按批去重并优先命中运行期缓存，统计桶不使用当前外链反推历史来源。
  const shareIds = [
    ...new Set(
      records.flatMap(({ record }) =>
        stage === 'chats' && canRestoreOutLinkReference(record) ? [record.shareId!] : []
      )
    )
  ];
  const channelsByShareId = await loadOutLinksByShareIds({ shareIds, cache: outLinkCache });

  const operations = records.flatMap(({ raw, record }) => {
    try {
      const restoredId = (() => {
        if (stage !== 'chats' || !canRestoreOutLinkReference(record)) return;
        const related = channelsByShareId.get(record.shareId!) ?? [];
        const candidates = related.filter(
          (channel) =>
            String(channel.teamId) === record.teamId && String(channel.appId) === record.appId
        );
        if (candidates.length > 1) throw new Error('Legacy shareId matches multiple channels');
        const channel = candidates[0];
        if (channel) {
          if (getChatSourceByPublishChannel(channel.type) !== record.source) {
            throw new Error('Legacy channel type does not match the conversation');
          }
          return new Types.ObjectId(String(channel._id));
        }
        if (related.length)
          throw new Error('Legacy channel belongs to another team or application');
      })();
      return [
        {
          updateOne: {
            filter: {
              _id: raw._id,
              teamId: raw.teamId,
              appId: raw.appId,
              // 按原值比较，避免未知旧值中的对象被解释成查询运算符。
              sourceType: { $eq: raw.sourceType ?? null },
              publishSource: null,
              source: { $eq: raw.source ?? null },
              shareId: raw.shareId ?? null,
              sourceName: raw.sourceName ?? null
            },
            update: {
              $set: {
                publishSource: {
                  type: record.source,
                  ...(restoredId ? { id: restoredId } : {})
                }
              }
            }
          }
        }
      ];
    } catch (error) {
      failures.set(String(raw._id), error);
      return [];
    }
  });

  // 3. 分片并发提交写入；全部命中不再回读，部分未命中仅核验未全命中的分片。
  if (!operations.length) return failures;
  signal?.throwIfAborted();
  const resolvedChunkSize = Math.max(1, writeChunkSize);
  const chunks: (typeof operations)[] = [];
  for (let offset = 0; offset < operations.length; offset += resolvedChunkSize) {
    chunks.push(operations.slice(offset, offset + resolvedChunkSize));
  }

  const chunkMissIdLists = await runConcurrentChunks({
    chunks,
    concurrency: writeConcurrency,
    signal,
    worker: async (chunk) => {
      signal?.throwIfAborted();
      const result = await collection.bulkWrite(chunk, { ordered: false });
      return result.matchedCount === chunk.length
        ? []
        : chunk.map(({ updateOne }) => updateOne.filter._id);
    }
  });
  const missedIds = chunkMissIdLists.flat();
  if (!missedIds.length) return failures;

  signal?.throwIfAborted();
  const latest = await collection
    .find({ _id: { $in: missedIds } }, { projection: { publishSource: 1 } })
    .toArray();
  for (const raw of latest) {
    try {
      if (raw.publishSource === undefined || raw.publishSource === null) {
        throw new Error('Conversation source changed while backfilling; retry required');
      }
      StoredPublishSourceSchema.parse(raw.publishSource);
    } catch (error) {
      failures.set(String(raw._id), error);
    }
  }
  return failures;
};

/**
 * 按稳定 ID 批量重读，整批只提交一次带 CAS 条件的 bulkWrite。
 * 仅绑定同团队/应用唯一且类型一致的旧外链；已删除引用允许缺 ID，结构冲突必须报错。
 * 返回可定位的逐条数据错误；数据库异常直接抛出，阻止推进断点。
 * CAS 未全部命中时批量重读，保留正常对话写入的新来源，尚未回填的记录留待重试。
 * 仅追加 publishSource，不修改或删除旧字段，支持批次重放。
 * 无法识别的旧来源统一归为 unknown，不按名称或当前外链猜测真实渠道。
 */
export const backfillPublishSourceBatch = async ({
  stage,
  ids,
  writeChunkSize,
  writeConcurrency,
  signal
}: {
  stage: PublishSourceMigrationStage;
  ids: string[];
  writeChunkSize?: number;
  writeConcurrency?: number;
  signal?: AbortSignal;
}) => {
  signal?.throwIfAborted();
  const failures = new Map<string, unknown>();
  if (!ids.length) return failures;

  const collection = getPublishSourceMigrationModel(stage);
  const rawRecords = (await collection
    .find(
      { _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      { projection: publishSourceBackfillProjection }
    )
    .toArray()) as PublishSourceRawRecord[];
  signal?.throwIfAborted();

  // 重试路径不使用运行期 outLinkCache，确保管理员修复通道后立即生效。
  return backfillPublishSourceRecords({
    stage,
    rawRecords,
    writeChunkSize,
    writeConcurrency,
    signal
  });
};

/**
 * 在固定上界内按 _id 索引读取有限记录，只投影来源字段，同一遍扫描校验类型并统计缺失渠道 ID。
 * 异常条件不能放进查询过滤器，否则 limit 只能限制命中数，仍可能扫描整个历史范围。
 * 仅返回有界的异常 ID 与本批累计值；空批次 scanned 为 0，由编排层决定断点提交与失败处理。
 */
export const readPublishSourceValidationBatch = async ({
  stage,
  endId,
  lastId,
  limit,
  signal
}: {
  stage: PublishSourceMigrationStage;
  endId: string;
  lastId: string | null;
  limit: number;
  signal?: AbortSignal;
}) => {
  signal?.throwIfAborted();
  const records = await getPublishSourceMigrationModel(stage)
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1, 'publishSource.type': 1, 'publishSource.id': 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .batchSize(limit)
    .toArray();
  signal?.throwIfAborted();

  let missingChannelIds = 0;
  const invalidIds: string[] = [];
  for (const record of records) {
    const sourceType = record.publishSource?.type;
    if (typeof sourceType !== 'string' || !validChatSourceTypes.has(sourceType)) {
      invalidIds.push(String(record._id));
    } else if (
      !internalSources.has(sourceType as ChatSourceEnum) &&
      (record.publishSource?.id === null || record.publishSource?.id === undefined)
    ) {
      missingChannelIds++;
    }
  }
  return {
    lastId: records.length ? String(records.at(-1)!._id) : null,
    scanned: records.length,
    missingChannelIds,
    invalidIds
  };
};
