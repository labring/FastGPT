import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { omitUndefinedFields, PersistedDateSchema } from '../../parse';
import type { DbReadOptions, DbWriteOptions } from '../../types';

/** 节点备忘默认自动回收时间（24 小时，由 Mongo TTL 索引兜底清理）。 */
export const CHAT_STEP_MEMO_TTL_SECONDS = 24 * 60 * 60;

/** 节点备忘内联存储体积上限（64 KiB）；超过该阈值由服务层溢出至 S3ToolOutputSpillSource 并仅存 spillRef。 */
export const CHAT_STEP_MEMO_INLINE_MAX_BYTES = 64 * 1024;

export const ChatStepMemoSourceTypeSchema = strictEnum(ChatSourceTypeEnum, {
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
  /** 节点规范化入参 SHA-256 哈希，续跑时校验防条件分支漂移误命中旧结果。 */
  inputDigest: z.string().min(1),
  /** 节点结构化输出（单条 <= 64KB 内联存储；超过阈值写入 S3ToolOutputSpillSource 后仅存 spillRef）。 */
  outputPayload: optionalNullToUndefined(z.record(z.string(), z.unknown())),
  spillRef: optionalNullToUndefined(z.string().min(1)),
  /** 关联的持久化节点详情 ID（按 (runId, memoKey) 确定性派生，防跨代次重跑产生重复节点详情树）。 */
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
  inputDigest: doc.inputDigest,
  createdAt: doc.createdAt,
  expiresAt: doc.expiresAt,
  ...omitUndefinedFields({
    outputPayload: doc.outputPayload,
    spillRef: doc.spillRef,
    nodeResponseId: doc.nodeResponseId
  })
}));
export type ChatStepMemoDomainDTO = z.infer<typeof ChatStepMemoDomainReadSchema>;

export const UpsertChatStepMemoWriteSchema = z
  .object({
    _id: EntityIdStringSchema.optional(),
    teamId: EntityIdStringSchema,
    sourceType: ChatStepMemoSourceTypeSchema,
    sourceId: EntityIdStringSchema,
    chatId: z.string().min(1),
    runId: z.string().min(1),
    epoch: z.number().int().min(1),
    memoKey: z.string().min(1),
    inputDigest: z.string().min(1),
    outputPayload: z.record(z.string(), z.unknown()).optional(),
    spillRef: z.string().min(1).optional(),
    nodeResponseId: z.string().min(1).optional(),
    expiresAt: PersistedDateSchema.optional()
  })
  .refine(
    (data) => Boolean(data.outputPayload !== undefined) !== Boolean(data.spillRef !== undefined),
    'ChatStepMemo requires exactly one of outputPayload or spillRef'
  );
export type UpsertChatStepMemoWriteInput = z.input<typeof UpsertChatStepMemoWriteSchema>;

export type ChatStepMemoScope = {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  chatId: string;
};

/** 权威恢复预加载 `chat_step_memos` 发现损坏文档时抛出的受控异常，防止静默降级为普通 miss 触发重复外部写。 */
export class ChatStepMemoCorruptedError extends Error {
  readonly runId: string;

  constructor({ runId, message }: { runId: string; message: string }) {
    super(message);
    this.name = 'ChatStepMemoCorruptedError';
    this.runId = runId;
  }
}

/** 节点级结果备忘仓储公开契约（DB 无关）。 */
export type ChatStepMemoRepository = {
  /** 按 runId 一次预加载本轮全部已落盘备忘（用于 epoch + 1 启动短路重放）。 */
  findByRunId: (params: { runId: string } & DbReadOptions) => Promise<ChatStepMemoDomainDTO[]>;

  /** 按 (runId, memoKey) 幂等写入或原位覆写单条节点备忘。 */
  upsertByRunAndKey: (
    params: {
      data: UpsertChatStepMemoWriteInput;
      now?: Date;
    } & DbWriteOptions
  ) => Promise<ChatStepMemoDomainDTO>;

  /** 按单会话清理全部备忘。 */
  deleteByChat: (params: ChatStepMemoScope & DbWriteOptions) => Promise<number>;

  /** 按会话批次分片清理备忘。 */
  deleteByChats: (
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
      chatIds: readonly string[];
    } & DbWriteOptions
  ) => Promise<number>;

  /** 按整源（App / Skill 等）物理清理全部备忘。 */
  deleteBySource: (
    params: {
      sourceType: ChatSourceTypeEnum;
      sourceId: string;
    } & DbWriteOptions
  ) => Promise<number>;
};
