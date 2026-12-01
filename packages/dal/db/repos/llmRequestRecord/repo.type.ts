import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { PersistedDateSchema } from '../../parse';
import type { DbSession } from '../../types';

/**
 * 历史存量记录在旧写入路径下可能缺失空对象 `{}` 字段；
 * 读边界将 `null`/`undefined` 归一为 `{}`，同时仍拒绝字符串/数组等非法类型。
 */
const LLMRequestPayloadReadSchema = z
  .record(z.string(), z.any())
  .nullish()
  .transform((val) => val ?? {});

/**
 * LLM 请求追踪记录读契约（宽出兼容历史存量记录）：
 * - 兼容 `#8530` 之前仅写 `createdAt` 而缺少 `expiredTime` 的存量文档；
 * - 兼容 `#8530` 之后仅写 `expiredTime` 且省略 `createdAt` 的新文档；
 * - 持久化日期字段统一复用 `PersistedDateSchema`（拒绝非 `Date` 与 `Invalid Date`）。
 */
export const LLMRequestRecordReadSchema = z.object({
  _id: EntityIdSchema,
  teamId: EntityIdSchema,
  requestId: z.string(),
  body: LLMRequestPayloadReadSchema,
  response: LLMRequestPayloadReadSchema,
  createdAt: optionalNullToUndefined(PersistedDateSchema),
  expiredTime: optionalNullToUndefined(PersistedDateSchema)
});
export type LLMRequestRecordDTO = z.infer<typeof LLMRequestRecordReadSchema>;

/**
 * LLM 请求追踪记录严格写契约：
 * - 强制要求合法 24-hex `teamId` 与非空 `requestId`；
 * - 仅写入 `expiredTime`，严禁包含已弃用的 `createdAt`（防止旧 `createdAt_1` TTL 索引提前误删新记录）。
 */
export const CreateLLMRequestRecordWriteSchema = z.object({
  teamId: EntityIdStringSchema,
  requestId: z.string().min(1),
  body: z.record(z.string(), z.any()),
  response: z.record(z.string(), z.any()),
  expiredTime: PersistedDateSchema
});
export type CreateLLMRequestRecordWriteInput = z.input<typeof CreateLLMRequestRecordWriteSchema>;

export type LLMRequestRecordRepository = {
  create: (params: { data: CreateLLMRequestRecordWriteInput; tx?: DbSession }) => Promise<void>;
  findByTeamAndRequestId: (params: {
    teamId: string;
    requestId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<LLMRequestRecordDTO | null>;
  findByTeamAndRequestIds: (params: {
    teamId: string;
    requestIds: readonly string[];
    tx?: DbSession;
    useReadReplica?: boolean;
  }) => Promise<LLMRequestRecordDTO[]>;
};
