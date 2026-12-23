import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 节点备忘默认自动回收时间（7 天，覆盖超 24h 长任务续跑并由 Mongo TTL 索引兜底回收）。 */
export const CHAT_STEP_MEMO_TTL_SECONDS = 7 * 24 * 60 * 60;

const ChatStepMemoSourceTypeSchema = strictEnum(ChatSourceTypeEnum, {
  reason: '备忘归属会话源类型必须与枚举一致'
});

const ChatStepMemoDomainBaseReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  sourceType: ChatStepMemoSourceTypeSchema,
  sourceId: EntityIdSchema,
  chatId: z.string().min(1),
  runId: z.string().min(1),
  epoch: z.number().int().min(1),
  /** 确定性节点执行键：`${scopePath}::${nodeId}::${activationIdx}`（循环/并行迭代下标编码在 scopePath 内）。 */
  memoKey: z.string().min(1),
  /** 节点结构化输出（纯 DB JSON 存储；超大载荷由服务层跳过持久化，不截断、不落 S3）。 */
  outputPayload: z.record(z.string(), z.unknown()),
  /** 关联的持久化节点详情 ID（按 (runId, memoKey) 确定性派生，用于 streamReset 时从 chat_item_responses 回放卡片）。 */
  nodeResponseId: optionalNullToUndefined(z.string().min(1)),
  createdAt: PersistedDateSchema,
  expiresAt: PersistedDateSchema
});

export const ChatStepMemoDomainReadSchema = ChatStepMemoDomainBaseReadSchema.transform((doc) => ({
  _id: doc._id,
  teamId: doc.teamId,
  sourceType: doc.sourceType,
  sourceId: doc.sourceId,
  chatId: doc.chatId,
  runId: doc.runId,
  epoch: doc.epoch,
  memoKey: doc.memoKey,
  outputPayload: doc.outputPayload,
  createdAt: doc.createdAt,
  expiresAt: doc.expiresAt,
  ...omitUndefinedFields({
    nodeResponseId: doc.nodeResponseId
  })
}));
export type ChatStepMemoDomainDTO = z.infer<typeof ChatStepMemoDomainReadSchema>;

/**
 * 将载荷归一化为纯 JSON 对象表示（`Date` 转 ISO 字符串、省略嵌套 `undefined` 键），
 * 保证写入返值与重读形态一致且不含不可序列化字段。
 */
const JsonRecordPayloadSchema = z
  .record(z.string(), z.unknown())
  .transform((value, ctx): Record<string, unknown> => {
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'ChatStepMemo outputPayload must be JSON-serializable'
        });
        return z.NEVER;
      }
      const parsed: unknown = JSON.parse(serialized);
      if (!isPlainRecord(parsed)) {
        ctx.addIssue({
          code: 'custom',
          message: 'ChatStepMemo outputPayload must serialize to a JSON object'
        });
        return z.NEVER;
      }
      return parsed;
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'ChatStepMemo outputPayload must be JSON-serializable'
      });
      return z.NEVER;
    }
  });

export const UpsertChatStepMemoWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  teamId: EntityIdStringSchema,
  sourceType: ChatStepMemoSourceTypeSchema,
  sourceId: EntityIdStringSchema,
  chatId: z.string().min(1),
  runId: z.string().min(1),
  epoch: z.number().int().min(1),
  memoKey: z.string().min(1),
  outputPayload: JsonRecordPayloadSchema,
  nodeResponseId: z.string().min(1).optional(),
  expiresAt: PersistedDateSchema.optional()
});
export type UpsertChatStepMemoWriteInput = z.input<typeof UpsertChatStepMemoWriteSchema>;

/** 权威恢复预加载 `chat_step_memos` 发现损坏文档时抛出的受控异常，防止静默降级为普通 miss 触发重复外部写。 */
export class ChatStepMemoCorruptedError extends Error {
  readonly runId: string;

  constructor({ runId, message }: { runId: string; message: string }) {
    super(message);
    this.name = 'ChatStepMemoCorruptedError';
    this.runId = runId;
  }
}

/** 单调代次备忘写入结果：仅当现有记录不存在或 `epoch <= data.epoch` 时落盘并返回 `saved`；落后代次返回 `stale`。 */
export type UpsertChatStepMemoResult =
  | { status: 'saved'; memo: ChatStepMemoDomainDTO }
  | { status: 'stale' };

/** 节点级结果备忘仓储公开契约（DB 无关）。 */
export type ChatStepMemoRepository = {
  /** 按 runId 一次预加载本轮全部已落盘备忘（用于 epoch + 1 启动短路重放）。 */
  findByRunId: (params: { runId: string } & DbReadOptions) => Promise<ChatStepMemoDomainDTO[]>;

  /** 按 (runId, memoKey) 单调代次（`epoch >= existing.epoch`）幂等写入或原位覆写单条节点备忘；落后代次返回 `{ status: 'stale' }`。 */
  upsertByRunAndKey: (
    params: {
      data: UpsertChatStepMemoWriteInput;
      now?: Date;
    } & DbWriteOptions
  ) => Promise<UpsertChatStepMemoResult>;

  /** 按整源或指定会话列表清理备忘（传入 `limit` 时按页删除，纳入上层单批行预算）。 */
  deleteBySource: (
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatIds?: readonly string[];
      limit?: number;
    } & DbWriteOptions
  ) => Promise<number>;
};
