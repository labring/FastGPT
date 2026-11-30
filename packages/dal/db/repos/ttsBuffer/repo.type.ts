import z from 'zod';
import { EntityIdSchema, EntityIdStringSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import type { DbSession } from '../../types';

/** TTS 音频缓存默认 TTL（24 小时，单位：秒）。 */
export const TTS_BUFFER_TTL_SECONDS = 24 * 60 * 60;
/** TTS 音频缓存默认 TTL（24 小时，单位：毫秒）。 */
export const TTS_BUFFER_TTL_MS = TTS_BUFFER_TTL_SECONDS * 1000;

/**
 * 数据库无关的二进制音频载荷校验与归一化 Schema。
 * 接受 `Buffer` 或 `Uint8Array`，输出按精确 `byteOffset`/`byteLength` 视图构造的标准 Node.js `Buffer`，
 * 避免底层驱动子类原型泄露或共享 ArrayBuffer Slab 越界读取。
 */
export const TTSBufferBinarySchema = z
  .custom<Uint8Array>((val) => Buffer.isBuffer(val) || val instanceof Uint8Array, {
    message: 'Expected Buffer or Uint8Array binary payload'
  })
  .transform((val): Buffer => {
    if (Buffer.isBuffer(val) && Object.getPrototypeOf(val) === Buffer.prototype) {
      return val;
    }
    return Buffer.from(val.buffer, val.byteOffset, val.byteLength);
  });

/**
 * TTSBuffer 读路径归一化基准 Schema（兼容历史缺失或 `null` 的 `createTime`，统一归一为 `undefined`）。
 */
export const TTSBufferDomainReadSchema = z.object({
  _id: EntityIdSchema,
  bufferId: z.string().min(1),
  text: z.string().min(1),
  buffer: TTSBufferBinarySchema,
  createTime: optionalNullToUndefined(z.coerce.date())
});
export type TTSBufferDomainDTO = z.infer<typeof TTSBufferDomainReadSchema>;

/** 音频缓存命中窄读契约（仅投影播放与过期核对所需字段）。 */
export const TTSBufferAudioReadSchema = TTSBufferDomainReadSchema.pick({
  _id: true,
  buffer: true,
  createTime: true
});
export type TTSBufferAudioDTO = z.infer<typeof TTSBufferAudioReadSchema>;

/** 元信息列表窄读契约（显式排除二进制大字段 `buffer`）。 */
export const TTSBufferMetaReadSchema = TTSBufferDomainReadSchema.omit({
  buffer: true
});
export type TTSBufferMetaDTO = z.infer<typeof TTSBufferMetaReadSchema>;

export const CreateTTSBufferWriteSchema = z.object({
  _id: EntityIdStringSchema.optional(),
  bufferId: z.string().min(1),
  text: z.string().min(1),
  buffer: TTSBufferBinarySchema,
  createTime: z.date().optional()
});
export type CreateTTSBufferWriteInput = z.input<typeof CreateTTSBufferWriteSchema>;

export type TTSBufferRepository = {
  findById: (params: { id: string; tx?: DbSession }) => Promise<TTSBufferDomainDTO | null>;
  findAudioByKey: (params: {
    bufferId: string;
    text: string;
    /** 若提供，仅返回 `createTime > minCreateTime` 的未过期记录（跨引擎内联 TTL 过滤）。 */
    minCreateTime?: Date;
    tx?: DbSession;
  }) => Promise<TTSBufferAudioDTO | null>;
  listMetaByBufferId: (params: {
    bufferId: string;
    minCreateTime?: Date;
    /** 基于 `_id` 降序的游标分页起点（返回 `_id < cursorId` 的记录）。 */
    cursorId?: string;
    limit?: number;
    tx?: DbSession;
  }) => Promise<TTSBufferMetaDTO[]>;
  create: (params: {
    data: CreateTTSBufferWriteInput;
    tx?: DbSession;
  }) => Promise<TTSBufferDomainDTO>;
  deleteExpiredBefore: (params: {
    /** 删除 `createTime <= before` 的过期缓存记录。 */
    before: Date;
    limit?: number;
    tx?: DbSession;
  }) => Promise<number>;
};
