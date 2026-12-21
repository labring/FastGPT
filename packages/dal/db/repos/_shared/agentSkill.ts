import z from 'zod';
import { RuntimeSkillMetadataSchema } from '@fastgpt/global/core/ai/skill/type';

/** 子 Skill 运行时元数据严格写契约：对齐 MongoDB `required: true`，拒绝空 `name` / `path`（历史读路径保持宽容）。 */
export const RuntimeSkillMetadataWriteSchema = RuntimeSkillMetadataSchema.extend({
  name: z.string().min(1),
  path: z.string().min(1)
});

/** `agentSkill.markDeletedByTeam` 默认单批软删数量。 */
export const DEFAULT_AGENT_SKILL_DELETE_BATCH_SIZE = 500;
/** 按父 ID 扫描直接子节点的单页上限（双引擎统一 ≤ 500，防止宽目录单次拉回无界子行）。 */
export const DEFAULT_AGENT_SKILL_CHILD_SCAN_BATCH_SIZE = 500;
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

/** 校验 `findSubtree` 的 `maxDepth`：`null` 表示仅依赖防环的无限深度（限后台清理），非空须为非负整数。 */
export const assertValidAgentSkillSubtreeMaxDepth = (maxDepth: number | null): void => {
  if (maxDepth !== null && (!Number.isInteger(maxDepth) || maxDepth < 0)) {
    throw new RangeError(`maxDepth must be a non-negative integer or null, got ${maxDepth}`);
  }
};

/**
 * 按统一顺序还原节点及其全部后代：
 * 先追加当前父节点的全部直接子节点（由双端按 `_id` 升序查询传入），再按序深度展开各子节点。
 */
export const collectOrderedSubtreeNodes = <T extends { _id: string }>({
  root,
  childrenByParent
}: {
  root: T;
  childrenByParent: ReadonlyMap<string, readonly T[]>;
}): T[] => {
  const ordered: T[] = [root];
  const stack: string[] = [root._id];
  while (stack.length > 0) {
    const parentId = stack.pop()!;
    const children = childrenByParent.get(parentId);
    if (!children || children.length === 0) {
      continue;
    }
    for (const child of children) {
      ordered.push(child);
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index]._id);
    }
  }
  return ordered;
};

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
