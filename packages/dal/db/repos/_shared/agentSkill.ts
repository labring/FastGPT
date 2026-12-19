import z from 'zod';
import { RuntimeSkillMetadataSchema } from '@fastgpt/global/core/ai/skill/type';

/** 子 Skill 运行时元数据严格写契约：对齐 MongoDB `required: true`，拒绝空 `name` / `path`（历史读路径保持宽容）。 */
export const RuntimeSkillMetadataWriteSchema = RuntimeSkillMetadataSchema.extend({
  name: z.string().min(1),
  path: z.string().min(1)
});

/** `agentSkill.markDeletedByTeam` 默认单批软删数量。 */
export const DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE = 500;
/** `agentSkill.markDeletedByTeam` 双引擎统一单批上限（对齐 MongoDB `MAX_MONGO_INSERT_CHUNK_SIZE`）。 */
export const MAX_AGENT_SKILL_DELETE_BATCH_SIZE = 1000;

/** 校验 `markDeletedByTeam` 的 `batchSize`：双引擎统一限制为 1..1000 整数，越界抛 `RangeError`。 */
export const assertValidAgentSkillDeleteBatchSize = (batchSize: number): void => {
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > MAX_AGENT_SKILL_DELETE_BATCH_SIZE
  ) {
    throw new RangeError(
      `batchSize must be an integer between 1 and ${MAX_AGENT_SKILL_DELETE_BATCH_SIZE}, got ${batchSize}`
    );
  }
};

/** 归一 `listActive` 分页偏移量：非有限或非正数归 0，正小数向下截断。 */
export const normalizeAgentSkillPageOffset = (offset: number | undefined): number =>
  offset !== undefined && Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : 0;

/**
 * 归一 `listActive` 分页上限：先做整数截断再判断是否限量。
 * 与 MongoDB 语义一致（`0` / `0.5` 截断为 `0` 均表示不限量，返回 `undefined`）。
 */
export const normalizeAgentSkillPageLimit = (limit: number | undefined): number | undefined => {
  if (limit === undefined || !Number.isFinite(limit)) {
    return undefined;
  }
  const truncated = Math.trunc(limit);
  return truncated > 0 ? truncated : undefined;
};
