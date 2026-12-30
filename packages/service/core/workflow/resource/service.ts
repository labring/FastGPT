import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { isModelConfigError } from '@fastgpt/global/common/error/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import type { AIModelDataType, RerankModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import type { AppEntityType, AppResourceType } from '@fastgpt/global/core/app/type';
import type { WorkflowResourceContext } from '@fastgpt/global/core/workflow/runtime/type';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { authAppByTmbId } from '../../../support/permission/app/auth';
import { authDatasetByTmbId } from '../../../support/permission/dataset/auth';
import { assertAuthModels, getAuthorizedModelIds } from '../../../support/permission/model/auth';
import { authSkillByTmbId } from '../../../support/permission/skill/auth';
import { canUseMemberAcl } from '../../../support/permission/utils';
import { getTmbInfoByTmbId } from '../../../support/user/team/controller';
import type { ModelHandle } from '../../ai/model/catalog/handle';
import { getTeamModelHandle } from '../../ai/model/catalog/service';
import { getAppVersionById } from '../../app/version/controller';
import { resolveAutoRerankModel } from '../../dataset/search/autoRerank';
import { getWorkflowResourceContext } from '../dispatch/context';
import { hasWorkflowResource, createWorkflowResourceContext } from '../dispatch/context/resource';

/** 静态资源快照实体不可用错误；不能被工具加载器降级为单个工具不可用。 */
export class WorkflowResourceError extends UserError {
  constructor(message: string, displayMessage?: string) {
    super(message, displayMessage);
    this.name = 'WorkflowResourceError';
  }
}

/** 识别资源错误及序列化后的同名对象，保持工具加载器的异常传播约定。 */
export const isWorkflowResourceError = (error: unknown): error is WorkflowResourceError =>
  error instanceof WorkflowResourceError ||
  (typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'WorkflowResourceError');

/** 工作流快照始终限定所属团队；仅系统工具上下文不携带团队限制。 */
const getSnapshotTeamFilter = (context: WorkflowResourceContext) =>
  context.teamId ? { teamId: context.teamId } : {};

/** 动态引用不继承系统工具静态快照的跨团队特权；root 也只能使用目标团队的资源。 */
const getDynamicResourceTeamId = async ({
  context,
  tmbId
}: {
  context?: WorkflowResourceContext;
  tmbId?: string;
}) =>
  context?.teamId ??
  (context?.isRoot && tmbId
    ? (await getTmbInfoByTmbId({ tmbId, allowPendingLeave: true })).teamId
    : undefined);

export type WorkflowResourceUserInfo = {
  teamId: string;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
};

type LoadWorkflowModelBaseParams = {
  /** 应用或工具所属团队 ID，用于读取工作流静态模型目录。 */
  appTeamId: string;
  /** 当前运行人身份，未命中资源快照时按运行人所属团队与成员 ID 鉴权。 */
  userInfo: WorkflowResourceUserInfo;
  modelId?: string;
  modelHandle?: ModelHandle;
};

/**
 * 在节点执行点加载并校验模型资源。
 *
 * 1. 先通过 `ModelHandle.getModelData` 按 `modelId` 解析模型对象，保持缺失、停用、类型不符等 `ModelConfigError` 语义；
 * 2. 以解析出的 `modelData.modelId` 作为统一资源标识：若命中当前 `WorkflowResourceContext` 快照，按 `appTeamId` 目录直接放行；
 * 3. 未命中快照（或无上下文）时，使用运行人 `userInfo`（`userInfo.teamId` + `userInfo.tmbId`）及对应团队目录执行 `use` 权限校验（`assertAuthModels`）；
 * 4. `fallbackToDefault: true` 时（如知识库重排/问题优化辅助模型），仅对 `ModelConfigError` 按运行人可用系统模型回退默认模型，显式模型的权限错误不降级。
 */
export const loadWorkflowModelResource = async <
  T extends 'llm' | 'rerank' = 'llm',
  Fallback extends boolean = false
>({
  appTeamId,
  userInfo,
  modelId,
  type = 'llm' as T,
  fallbackToDefault = false as Fallback,
  modelHandle
}: LoadWorkflowModelBaseParams & {
  type?: T;
  fallbackToDefault?: Fallback;
}): Promise<
  Fallback extends true
    ? Extract<AIModelDataType, { type: T }> | undefined
    : Extract<AIModelDataType, { type: T }>
> => {
  type Result = Fallback extends true
    ? Extract<AIModelDataType, { type: T }> | undefined
    : Extract<AIModelDataType, { type: T }>;
  const normalizedAppTeamId = normalizeEntityId(String(appTeamId));
  const normalizedUserTeamId = userInfo.teamId ? normalizeEntityId(String(userInfo.teamId)) : '';
  const normalizedUserTmbId = userInfo.tmbId ? normalizeEntityId(String(userInfo.tmbId)) : '';
  const appHandle = modelHandle ?? (await getTeamModelHandle({ teamId: normalizedAppTeamId }));
  const context = getWorkflowResourceContext();
  const allowMemberAcl = canUseMemberAcl({
    tmbId: normalizedUserTmbId,
    hasVerifiedMember: userInfo.hasVerifiedMember,
    isAnonymousVisitor: userInfo.isAnonymousVisitor,
    isRoot: context?.isRoot ?? false
  });
  const actor = {
    teamId: normalizedUserTeamId,
    tmbId: normalizedUserTmbId,
    isRoot: context?.isRoot ?? false
  };
  const getAuthHandle = async () =>
    !normalizedUserTeamId || normalizedUserTeamId === normalizedAppTeamId
      ? appHandle
      : getTeamModelHandle({ teamId: normalizedUserTeamId });

  try {
    const rawId = typeof modelId === 'string' ? modelId.trim() : '';
    const candidateId = rawId;
    const isPreAuthorized = Boolean(
      candidateId && hasWorkflowResource({ context, type: 'model', id: candidateId })
    );
    const authHandle = isPreAuthorized ? appHandle : await getAuthHandle();
    // 跨团队未命中快照时，若模型在运行人团队目录中存在则优先从运行人目录解析；
    // 否则在应用目录解析以保留已删除/停用等 ModelConfigError 语义，再由 assertAuthModels 阻断无权限访问。
    const resolveHandle =
      authHandle !== appHandle &&
      candidateId &&
      authHandle.findModelData?.({ modelId: candidateId })
        ? authHandle
        : appHandle;
    const modelData = resolveHandle.getModelData({ modelId }, { type });
    const resolvedId = rawId || modelData.modelId;
    // ACL 快照与 root 身份都不能授权其他团队的模型；系统工具内部静态资源保留例外。
    const resourceTeamId = context?.teamId ?? (isPreAuthorized ? undefined : normalizedUserTeamId);
    if (
      resourceTeamId &&
      isTeamModel(modelData) &&
      normalizeEntityId(String(modelData.teamId)) !== normalizeEntityId(String(resourceTeamId))
    ) {
      throw new UserError(ModelErrEnum.unAuthModel);
    }

    if (!isPreAuthorized && !hasWorkflowResource({ context, type: 'model', id: resolvedId })) {
      if (!allowMemberAcl) {
        throw new UserError(ModelErrEnum.unAuthModel);
      }
      await assertAuthModels({
        actor,
        modelIds: [resolvedId],
        action: 'use',
        handle: authHandle
      });
    }
    return modelData as Result;
  } catch (error) {
    if (!fallbackToDefault || !isModelConfigError(error)) {
      throw error;
    }
    if (!allowMemberAcl) {
      const snapshotDefaultModel = appHandle.getDefaultModelData(type, {
        optional: true
      });
      if (
        snapshotDefaultModel &&
        hasWorkflowResource({ context, type: 'model', id: snapshotDefaultModel.modelId }) &&
        (!context?.teamId ||
          !isTeamModel(snapshotDefaultModel) ||
          normalizeEntityId(String(snapshotDefaultModel.teamId)) ===
            normalizeEntityId(String(context.teamId)))
      ) {
        return snapshotDefaultModel as Result;
      }
      return undefined as Result;
    }
    const authHandle = await getAuthHandle();
    const authorizedIds = await getAuthorizedModelIds({ actor, handle: authHandle });
    const defaultModel = authHandle.getDefaultModelData(type, {
      authorizedIds,
      optional: true
    });
    if (
      context?.teamId &&
      defaultModel &&
      isTeamModel(defaultModel) &&
      normalizeEntityId(String(defaultModel.teamId)) !== normalizeEntityId(String(context.teamId))
    ) {
      throw new UserError(ModelErrEnum.unAuthModel);
    }
    return defaultModel as Result;
  }
};

/**
 * 跨 Embedding 模型知识库联合检索时，严格解析系统全局默认 Rerank（不再降级 RRF）：
 * 1. 先查应用目录默认 Rerank，命中当前 WorkflowResourceContext 快照且团队归属合法时直接放行（不依赖 userInfo.tmbId）；
 * 2. 未命中快照时：若为匿名外链访客（isAnonymousVisitor === true）或无运行人成员身份且非 root，禁止回退成员 ACL（直接抛权限错误）；
 * 3. 否则回退校验运行人对全局系统默认 Rerank 的使用权；未配置默认模型或无权使用时直接抛出对应业务错误。
 */
export const loadWorkflowAutoRerankModelResource = async ({
  appTeamId,
  userInfo,
  modelHandle
}: {
  appTeamId: string;
  userInfo: WorkflowResourceUserInfo;
  modelHandle?: ModelHandle;
}): Promise<RerankModelDataType> => {
  const appHandle = modelHandle ?? (await getTeamModelHandle({ teamId: appTeamId }));
  const context = getWorkflowResourceContext();
  const allowMemberFallback = canUseMemberAcl({
    tmbId: userInfo.tmbId,
    hasVerifiedMember: userInfo.hasVerifiedMember,
    isAnonymousVisitor: userInfo.isAnonymousVisitor,
    isRoot: context?.isRoot ?? false
  });

  return resolveAutoRerankModel({
    modelHandle: appHandle,
    teamBoundaryId: context?.teamId,
    isSnapshotAuthorized: (normalizedModelId) =>
      hasWorkflowResource({
        context,
        type: 'model',
        id: normalizedModelId
      }),
    loadMemberAuth: allowMemberFallback
      ? async () => ({
          actor: {
            teamId: userInfo.teamId || appTeamId,
            tmbId: userInfo.tmbId,
            isRoot: context?.isRoot ?? false
          },
          handle:
            !userInfo.teamId || userInfo.teamId === appTeamId
              ? appHandle
              : await getTeamModelHandle({ teamId: userInfo.teamId })
        })
      : undefined
  });
};

/**
 * 批量读取工作流使用的全部知识库，按输入去重顺序返回全部已鉴权实体。
 * 全部知识库都核对团队归属，快照只跳过 ACL；未命中快照时按运行人 tmbId 鉴权。
 */
export const loadWorkflowDatasetResources = async ({
  datasetIds,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor
}: {
  datasetIds: string[];
  tmbId?: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
}) => {
  const context = getWorkflowResourceContext();
  const allDatasetIds = Array.from(
    new Set(datasetIds.map((id) => normalizeEntityId(String(id).trim())))
  ).filter(Boolean);
  if (allDatasetIds.length === 0) {
    return [];
  }
  const uncheckedDatasetIds = allDatasetIds.filter(
    (id) => !hasWorkflowResource({ context, type: 'dataset', id })
  );
  if (
    uncheckedDatasetIds.length > 0 &&
    !canUseMemberAcl({
      tmbId,
      hasVerifiedMember,
      isAnonymousVisitor,
      isRoot: context?.isRoot ?? false
    })
  ) {
    throw DatasetErrEnum.unAuthDataset;
  }
  const resourceTeamId = uncheckedDatasetIds.length
    ? await getDynamicResourceTeamId({ context, tmbId })
    : undefined;
  const authorizedDatasets = await Promise.all(
    uncheckedDatasetIds.map(async (id) => {
      if (!tmbId) throw DatasetErrEnum.unExist;
      const dataset = (
        await authDatasetByTmbId({
          tmbId,
          datasetId: id,
          per: ReadPermissionVal,
          ...(context?.isRoot ? { isRoot: true } : {})
        })
      ).dataset;
      if (
        resourceTeamId &&
        normalizeEntityId(String(dataset.teamId)) !== normalizeEntityId(String(resourceTeamId))
      ) {
        throw DatasetErrEnum.unAuthDataset;
      }
      return dataset;
    })
  );
  // 检索会消费整个列表，不能只核对首个快照实体而放过其余跨团队知识库。
  const snapshotIds = allDatasetIds.filter((id) => !uncheckedDatasetIds.includes(id));
  const datasets =
    snapshotIds.length === 0
      ? []
      : await injectRepo(DatasetRepoToken).listActiveByIds({
          ids: snapshotIds.map(String),
          ...(context?.teamId ? { teamId: String(context.teamId) } : {})
        });
  const datasetMap = new Map<
    string,
    (typeof datasets)[number] | (typeof authorizedDatasets)[number]
  >(datasets.map((dataset) => [normalizeEntityId(String(dataset._id)), dataset]));
  if (snapshotIds.some((id) => !datasetMap.has(id))) throw DatasetErrEnum.unExist;

  uncheckedDatasetIds.forEach((id, index) => {
    datasetMap.set(id, authorizedDatasets[index]);
  });

  return allDatasetIds.map((id) => datasetMap.get(id)!);
};

/**
 * 加载 App 或工具集。
 * 命中当前 Version 快照时实时查询数据库；未命中快照或没有 resourceContext 时按运行人读权限查询。
 */
export const loadWorkflowAppResource = async ({
  appId,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor,
  type,
  toolName
}: {
  appId: string;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  type: Extract<AppResourceType, 'agent' | 'tool'>;
  toolName?: string;
}) => {
  const context = getWorkflowResourceContext();
  if (!hasWorkflowResource({ context, type, id: appId, toolName })) {
    if (
      !canUseMemberAcl({
        tmbId,
        hasVerifiedMember,
        isAnonymousVisitor,
        isRoot: context?.isRoot ?? false
      })
    ) {
      throw AppErrEnum.unAuthApp;
    }
    const app = (
      await authAppByTmbId({
        appId,
        tmbId,
        per: ReadPermissionVal,
        ...(context?.isRoot ? { isRoot: true } : {})
      })
    ).app;
    const teamId = await getDynamicResourceTeamId({ context, tmbId });
    if (teamId && normalizeEntityId(String(app.teamId)) !== normalizeEntityId(String(teamId))) {
      throw AppErrEnum.unAuthApp;
    }
    return app;
  }

  const snapshotTeam = context ? getSnapshotTeamFilter(context) : {};
  const app: AppEntityType | null = await injectRepo(AppRepoToken).findActiveById({
    id: appId,
    ...(snapshotTeam.teamId ? { teamId: snapshotTeam.teamId } : {})
  });
  if (!app) throw new WorkflowResourceError(`App resource is unavailable: ${type}:${appId}`);
  return app;
};

/**
 * 加载工作流使用的 Skill 列表：
 * 命中当前版本快照的 Skill 直接从数据库加载（缺失或团队不匹配抛 `SkillErrEnum.unExist`）；
 * 未命中快照的 Skill 回退到运行人 `tmbId` 读权限校验（无权限或不存在时返回 `null` 由上层跳过）。
 */
export const loadWorkflowSkillResources = async ({
  skillIds,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor
}: {
  skillIds: string[];
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
}) => {
  const context = getWorkflowResourceContext();
  const allowMemberAcl = canUseMemberAcl({
    tmbId,
    hasVerifiedMember,
    isAnonymousVisitor,
    isRoot: context?.isRoot ?? false
  });
  const seenSkillIds = new Set<string>();
  const uniqueIds: string[] = [];
  for (const skillId of skillIds) {
    const normalizedId = normalizeEntityId(skillId);
    if (seenSkillIds.has(normalizedId)) continue;
    seenSkillIds.add(normalizedId);
    uniqueIds.push(normalizedId);
  }
  const resolved = await Promise.all(
    uniqueIds.map(async (skillId) => {
      const fromSnapshot = hasWorkflowResource({ context, type: 'skill', id: skillId });
      if (!isValidEntityId(skillId)) {
        if (fromSnapshot) throw SkillErrEnum.unExist;
        return null;
      }

      if (fromSnapshot) {
        const skill = await injectRepo(AgentSkillRepoToken).findActiveById({
          id: skillId,
          ...(context?.teamId ? { teamId: context.teamId, allowSystem: true } : {})
        });
        if (!skill) throw SkillErrEnum.unExist;
        return skill;
      }

      if (!allowMemberAcl) {
        return null;
      }

      try {
        const skill = (
          await authSkillByTmbId({
            tmbId,
            skillId,
            per: ReadPermissionVal,
            isRoot: context?.isRoot ?? false
          })
        ).skill;
        const teamId = await getDynamicResourceTeamId({ context, tmbId });
        if (
          teamId &&
          skill.source !== AgentSkillSourceEnum.system &&
          normalizeEntityId(String(skill.teamId)) !== normalizeEntityId(teamId)
        ) {
          throw SkillErrEnum.unAuthSkill;
        }
        return skill;
      } catch (error) {
        if (error !== SkillErrEnum.unAuthSkill && error !== SkillErrEnum.unExist) throw error;
        return null;
      }
    })
  );

  return resolved.filter((skill): skill is NonNullable<typeof skill> => !!skill);
};

/**
 * 加载子应用/插件工作流及其独立资源快照上下文。
 * 封装“校验应用 -> 加载版本 -> 初始化子快照上下文”流程。
 */
export const loadChildWorkflowWithResource = async ({
  appId,
  versionId,
  tmbId,
  hasVerifiedMember,
  isAnonymousVisitor,
  type,
  toolName,
  appTeamId,
  teamId
}: {
  appId: string;
  versionId?: string;
  tmbId: string;
  hasVerifiedMember?: boolean;
  isAnonymousVisitor?: boolean;
  type: Extract<AppResourceType, 'agent' | 'tool'>;
  toolName?: string;
  appTeamId?: string;
  teamId?: string;
}) => {
  const appData = await loadWorkflowAppResource({
    appId,
    tmbId,
    hasVerifiedMember,
    isAnonymousVisitor,
    type,
    toolName
  });
  const childVersion = await getAppVersionById({
    appId,
    versionId,
    app: appData
  });
  const resourceContext = createWorkflowResourceContext({
    resources: childVersion.resources,
    teamId: appTeamId ?? teamId ?? String(appData.teamId)
  });

  return {
    appData,
    childVersion,
    resourceContext
  };
};
