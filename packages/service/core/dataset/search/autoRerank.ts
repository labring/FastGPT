import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import {
  createMultiEmbeddingRerankError,
  type AutoRerankStatus
} from '@fastgpt/global/core/dataset/search/utils';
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

const AUTO_RERANK_AUTH_ERROR_CODES = new Set<unknown>([
  ERROR_ENUM.unAuthModel,
  ModelErrEnum.unAuthModel,
  TeamErrEnum.unAuthTeam
]);

/** 仅识别成员/模型权限类错误为 unauthorized；停用/不存在/数据库/Redis 等非权限异常原样上抛。 */
export const isAutoRerankAuthError = (error: unknown): boolean => {
  if (AUTO_RERANK_AUTH_ERROR_CODES.has(error)) return true;
  if (error instanceof UserError) {
    return AUTO_RERANK_AUTH_ERROR_CODES.has(error.message);
  }
  if (typeof error === 'object' && error !== null) {
    const statusText = 'statusText' in error ? error.statusText : undefined;
    const message = 'message' in error ? error.message : undefined;
    return (
      AUTO_RERANK_AUTH_ERROR_CODES.has(statusText) || AUTO_RERANK_AUTH_ERROR_CODES.has(message)
    );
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
   * 目录状态探测与发布快照只读预检可设为 `false`，仅按 `isRoot` / `authorizedIds` 判定。
   */
  verifyWithAssert?: boolean;
};

export type AutoRerankInspectionResult =
  | { status: 'available'; model: RerankModelDataType }
  | { status: Exclude<AutoRerankStatus, 'available'> };

export type AutoRerankResolveOptions = {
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
};

/**
 * 探测跨 Embedding 知识库检索所需的系统全局默认 Rerank 模型状态（只读，不抛出配置/权限错误）：
 *
 * 1. 先无 `authorizedIds` 读取全局系统默认 Rerank（绝不把 `authorizedIds` 传入 `getDefaultModelData`，
 *    避免无权使用全局默认 A 时静默回退挑选次选模型 B 并对其计费）；未配置时返回 `unconfigured`；
 * 2. 若命中应用发布快照（按 `normalizeEntityId` 规范化比对），直接返回 `available`；
 * 3. 未命中快照时进入成员 ACL 校验路径，仅校验该全局默认模型的使用权：
 *    - 成员无权、匿名访问无快照或成员失效返回 `unauthorized`；
 *    - 数据库/Redis 等基础设施异常原样上抛。
 */
export const inspectAutoRerankModel = async ({
  modelHandle,
  teamBoundaryId,
  isSnapshotAuthorized,
  loadMemberAuth
}: AutoRerankResolveOptions): Promise<AutoRerankInspectionResult> => {
  // 1. 严格读取全局系统默认 Rerank，不传 authorizedIds 杜绝回退到次选模型。
  const defaultRerank = modelHandle.getDefaultModelData('rerank', { optional: true });
  if (!defaultRerank) {
    return { status: 'unconfigured' };
  }
  if (
    teamBoundaryId &&
    isTeamModel(defaultRerank) &&
    normalizeEntityId(String(defaultRerank.teamId)) !== normalizeEntityId(String(teamBoundaryId))
  ) {
    return { status: 'unauthorized' };
  }

  // 2. 发布快照优先放行（兼容匿名外链、定时任务、普通成员与发布者离职场景）。
  const normalizedDefaultId = normalizeEntityId(defaultRerank.modelId.trim());
  if (isSnapshotAuthorized?.(normalizedDefaultId)) {
    return { status: 'available', model: defaultRerank };
  }

  // 3. 成员 ACL 回退：只校验全局默认 A 的使用权，不改选次选模型。
  if (!loadMemberAuth) {
    return { status: 'unauthorized' };
  }

  try {
    const memberAuth = await loadMemberAuth();
    if (!memberAuth) {
      return { status: 'unauthorized' };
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
        return { status: 'unauthorized' };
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

    return { status: 'available', model: defaultRerank };
  } catch (error) {
    if (isAutoRerankAuthError(error)) {
      return { status: 'unauthorized' };
    }
    throw error;
  }
};

/**
 * 严格解析跨 Embedding 知识库检索必须使用的系统全局默认 Rerank 模型：
 * 未配置或无使用权限时直接抛出对应业务错误，不再降级 RRF。
 */
export const resolveAutoRerankModel = async (
  options: AutoRerankResolveOptions
): Promise<RerankModelDataType> => {
  const result = await inspectAutoRerankModel(options);
  if (result.status === 'available') {
    return result.model;
  }
  throw createMultiEmbeddingRerankError(result.status);
};
