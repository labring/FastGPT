import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import { isAutoRerankAuthFallbackError } from '@fastgpt/global/core/dataset/search/utils';
import {
  assertAuthModels,
  getAuthorizedModelIds,
  type ModelActor
} from '../../../support/permission/model/auth';
import type { ModelHandle } from '../../ai/model/catalog/handle';

const hasNormalizedModelId = (
  authorizedIds: ReadonlySet<string>,
  modelId: string,
  normalizedModelId: string
): boolean => {
  if (authorizedIds.has(modelId) || authorizedIds.has(normalizedModelId)) {
    return true;
  }
  for (const id of authorizedIds) {
    if (normalizeEntityId(id.trim()) === normalizedModelId) {
      return true;
    }
  }
  return false;
};

export type AutoRerankMemberAuth = {
  /** 运行人身份；缺失时仅能依赖调用方传入的 authorizedIds 或 isRoot 校验。 */
  actor?: ModelActor;
  /** 可选覆盖用于 ACL 校验的目录快照（如跨团队运行人所属团队的目录）。 */
  handle?: ModelHandle;
  /** 调用方已解析的授权模型 ID 集合；提供时直接比对，避免重复查库。 */
  authorizedIds?: ReadonlySet<string>;
  /** 仅在无 actor 且调用方已有 root 标记时短路权限校验（如发布快照提取）。 */
  isRoot?: boolean;
  /**
   * 成员路径是否通过 `assertAuthModels` 执行单模型最终断言（默认 `true`）；
   * 发布快照只读预检可设为 `false`，仅按 `isRoot` / `authorizedIds` 判定。
   */
  verifyWithAssert?: boolean;
};

/**
 * 统一解析跨 Embedding 知识库检索的可选系统默认 Rerank 模型：
 *
 * 1. 先无 `authorizedIds` 读取全局系统默认 Rerank（绝不把 `authorizedIds` 传入
 *    `getDefaultModelData`，避免无权使用全局默认 A 时回退挑选次选模型 B 并对其计费）；
 * 2. 若命中应用发布快照（按 `normalizeEntityId` 规范化比对），直接返回全局默认 Rerank；
 * 3. 未命中快照时进入成员 ACL 校验路径，仅校验该全局默认模型的使用权：
 *    - `isRoot` 或 `authorizedIds` 命中时再按需调用 `assertAuthModels` 做单模型断言；
 *    - 成员无权或成员失效（`isAutoRerankAuthFallbackError`）优雅降级返回 `undefined`（走 RRF，零重排账单）；
 *    - 数据库/Redis 等基础设施异常原样上抛。
 */
export const resolveAutoRerankModel = async ({
  modelHandle,
  teamBoundaryId,
  isSnapshotAuthorized,
  loadMemberAuth
}: {
  modelHandle: ModelHandle;
  /** 团队隔离边界（存在时拒绝非本团队的团队模型，对系统默认作防御性校验）。 */
  teamBoundaryId?: string;
  /** 快照命中判定，入参为经 `normalizeEntityId` 规范化的全局默认 Rerank modelId。 */
  isSnapshotAuthorized?: (normalizedModelId: string) => boolean;
  /** 未命中快照时的成员 ACL 解析器；省略或返回 undefined 表示不允许成员回退。 */
  loadMemberAuth?: () =>
    | AutoRerankMemberAuth
    | undefined
    | Promise<AutoRerankMemberAuth | undefined>;
}): Promise<RerankModelDataType | undefined> => {
  // 1. 严格读取全局系统默认 Rerank，不传 authorizedIds 杜绝回退到次选模型。
  const defaultRerank = modelHandle.getDefaultModelData('rerank', { optional: true });
  if (!defaultRerank) {
    return undefined;
  }
  if (
    teamBoundaryId &&
    isTeamModel(defaultRerank) &&
    String(defaultRerank.teamId) !== teamBoundaryId
  ) {
    return undefined;
  }

  // 2. 发布快照优先放行（兼容匿名外链、定时任务、普通成员与发布者离职场景）。
  const normalizedDefaultId = normalizeEntityId(defaultRerank.modelId.trim());
  if (isSnapshotAuthorized?.(normalizedDefaultId)) {
    return defaultRerank;
  }

  // 3. 成员 ACL 回退：只校验全局默认 A 的使用权，不改选次选模型。
  if (!loadMemberAuth) {
    return undefined;
  }

  try {
    const memberAuth = await loadMemberAuth();
    if (!memberAuth) {
      return undefined;
    }

    const authHandle = memberAuth.handle ?? modelHandle;
    const isRoot =
      memberAuth.isRoot ??
      (memberAuth.actor?.source !== 'outLink' && Boolean(memberAuth.actor?.isRoot));

    if (!isRoot) {
      const effectiveAuthorizedIds =
        memberAuth.authorizedIds ??
        (memberAuth.actor
          ? await getAuthorizedModelIds({ actor: memberAuth.actor, handle: authHandle })
          : undefined);
      if (
        !effectiveAuthorizedIds ||
        !hasNormalizedModelId(effectiveAuthorizedIds, defaultRerank.modelId, normalizedDefaultId)
      ) {
        return undefined;
      }
    }

    if (memberAuth.verifyWithAssert !== false && memberAuth.actor) {
      await assertAuthModels({
        actor: memberAuth.actor,
        handle: authHandle,
        modelIds: [defaultRerank.modelId],
        action: 'use'
      });
    }

    return defaultRerank;
  } catch (error) {
    if (isAutoRerankAuthFallbackError(error)) {
      return undefined;
    }
    throw error;
  }
};
