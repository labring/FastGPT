import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import { AppReplaceableModelTypeSchema } from '@fastgpt/global/core/ai/model/issue';
import type {
  ReplaceModelReferencesBody,
  ReplacePersonalModelReferencesBody
} from '@fastgpt/global/openapi/core/ai/model/references';
import { TeamPermission } from '@fastgpt/global/support/permission/user/controller';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  assertMemberRateLimit,
  type MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import type { ModelHandle } from '@fastgpt/service/core/ai/model/catalog/handle';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { findDeletedModelSummaries } from '@fastgpt/service/core/ai/model/deleted';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { getTmbInfoByTmbId } from '@fastgpt/service/support/user/team/controller';
import {
  createReferenceModelLookup,
  getStaticModelReference,
  resolveEffectiveModelStatus
} from '@fastgpt/service/core/ai/model/issue';
import { readTeamModelReplacementSources } from './sources';

const hasOwnerAccess = (
  member: { role?: string | null; status?: string; permission?: { isOwner?: boolean } },
  isRoot: boolean
) =>
  member.status === TeamMemberStatusEnum.active &&
  (isRoot || member.permission?.isOwner || member.role === TeamMemberRoleEnum.owner);

/** 当前会话必须锚定在活跃团队成员上，root 可以用代管团队的成员身份操作。 */
export const authTeamModelReferences = async (
  req: ApiRequestProps,
  options?: { rateLimitPolicy?: MemberRateLimitPolicy }
) => {
  const { tmb, teamId, tmbId, isRoot } = await authUserPer({ req, authToken: true });
  if (String(tmb.teamId) !== teamId || !hasOwnerAccess(tmb, isRoot)) throw TeamErrEnum.unAuthTeam;
  if (options?.rateLimitPolicy) {
    await assertMemberRateLimit({ policy: options.rateLimitPolicy, memberId: String(tmbId) });
  }
  return { teamId, tmbId, isRoot };
};

/** 个人级查询与替换允许任意活跃团队成员，所有资源操作限制在当前团队。 */
export const authPersonalModelReferences = async (
  req: ApiRequestProps,
  options?: { rateLimitPolicy?: MemberRateLimitPolicy }
) => {
  const { tmb, teamId, tmbId, isRoot, permission } = await authUserPer({
    req,
    authToken: true
  });
  if (String(tmb.teamId) !== teamId || tmb.status !== TeamMemberStatusEnum.active) {
    throw TeamErrEnum.unAuthTeam;
  }
  if (options?.rateLimitPolicy) {
    await assertMemberRateLimit({ policy: options.rateLimitPolicy, memberId: String(tmbId) });
  }
  return { teamId, tmbId, isRoot, teamPermission: permission };
};

type Actor = Awaited<ReturnType<typeof authTeamModelReferences>>;

const getAuthorizedReplacementTargets = async ({
  actor,
  handle,
  teamPermission
}: {
  actor: Actor;
  handle: ModelHandle;
  teamPermission: TeamPermission;
}) => {
  // 绕过成员目录缓存，权限查询结束后再检查目录版本；删除停用模型时可能只有 revision 变化。
  const authorizedIds = await getAuthorizedModelIds({
    actor: { ...actor, teamPermission },
    handle,
    includeInactive: true
  });
  const currentHandle = await getTeamModelHandle({ teamId: actor.teamId });
  if (currentHandle.revision !== handle.revision || currentHandle.version !== handle.version) {
    throw new Error('Model catalog changed during replacement');
  }
  return (
    targetId: string,
    {
      type,
      excludeUpcomingDeprecation
    }: { type?: ModelTypeEnum; excludeUpcomingDeprecation: boolean }
  ) => {
    const target = currentHandle.getModelData(
      { modelId: normalizeEntityId(targetId) },
      { type, authorizedIds }
    );
    if (
      target.type === ModelTypeEnum.tts &&
      !target.config.voices.some(({ value }) => value.trim())
    ) {
      throw new UserConfigError('Replacement TTS must have an available voice');
    }
    if (excludeUpcomingDeprecation && target.isUpcomingDeprecation) {
      throw new UserConfigError(i18nT('config_model:replace_target_upcoming'));
    }
    return target;
  };
};

/** 解析一次替换映射，并在写入前以同一目录版本重新核验身份与目标模型权限。 */
export const prepareTeamModelReplacement = async (
  actor: Actor,
  body: ReplaceModelReferencesBody
) => {
  const { teamId, tmbId, isRoot } = actor;
  const handle = await getTeamModelHandle({ teamId });
  const lookup = createReferenceModelLookup(handle.getAllModels());
  const modelIds = body.replacements.map(({ sourceModelId }) => sourceModelId);
  const sources = await readTeamModelReplacementSources({ teamId, handle, modelIds });
  const sourceById = new Map(sources.map((source) => [source.modelId, source]));
  const targetRequests = body.replacements.map(({ sourceModelId, targetModelId }) => {
    const source = sourceById.get(sourceModelId);
    if (!source) {
      if (lookup.byId.has(sourceModelId)) {
        throw new UserConfigError('Model type does not support reference replacement');
      }
      throw new UserError(ModelErrEnum.unExist);
    }
    if (body.mode === 'disabled' && source.isActive) {
      throw new UserConfigError(i18nT('config_model:replace_conditions_changed'));
    }
    if (body.mode === 'upcoming' && (!source.isActive || !source.isUpcomingDeprecation)) {
      throw new UserConfigError(i18nT('config_model:replace_conditions_changed'));
    }
    return { sourceModelId, targetModelId, type: source.type };
  });

  const assertCanContinue = async () => {
    const member = await getTmbInfoByTmbId({ tmbId });
    if (String(member.teamId) !== teamId || !hasOwnerAccess(member, isRoot)) {
      throw TeamErrEnum.unAuthTeam;
    }

    const getTarget = await getAuthorizedReplacementTargets({
      actor,
      handle,
      teamPermission: member.permission
    });
    return targetRequests.map(({ targetModelId, type }) =>
      getTarget(targetModelId, { type, excludeUpcomingDeprecation: body.mode === 'upcoming' })
    );
  };

  const targets = await assertCanContinue();
  const targetTypes = new Set(targets.map(({ type }) => type));
  const targetsBySource = new Map(
    targetRequests.map(({ sourceModelId }, index) => [sourceModelId, targets[index]])
  );
  const resolveTarget = (reference: ModelReferenceType, type: ModelTypeEnum) => {
    const source = getStaticModelReference(reference);
    const target = source && targetsBySource.get(source.modelId);
    return target?.type === type ? target : undefined;
  };

  return {
    handle,
    lookup,
    assertCanContinue,
    resolveTarget,
    modelIds,
    findSourceName: (reference: ModelReferenceType) => {
      const source = getStaticModelReference(reference);
      return source && sourceById.get(source.modelId)?.name;
    },
    matchesAppModelId: (id: string) => {
      const target = targetsBySource.get(id);
      return target !== undefined && target.type !== ModelTypeEnum.embedding;
    },
    affectsApps: targets.some(({ type }) => type !== ModelTypeEnum.embedding),
    affectsDatasets: targetTypes.has(ModelTypeEnum.llm) || targetTypes.has(ModelTypeEnum.embedding),
    needsVisionPreflight: targets.some(
      (target) => target.type === ModelTypeEnum.llm && !target.config.vision
    ),
    needsAudioPreflight: targets.some(
      (target) => target.type === ModelTypeEnum.llm && !target.config.audio
    ),
    needsVideoPreflight: targets.some(
      (target) => target.type === ModelTypeEnum.llm && !target.config.video
    )
  };
};

/** 集中验证精确替换的目标及 App 源类型，目录变化后禁止使用旧计划继续写入。 */
export const preparePersonalModelReplacement = async (
  actor: Actor,
  body: ReplacePersonalModelReferencesBody
) => {
  const { teamId, tmbId, isRoot } = actor;
  const handle = await getTeamModelHandle({ teamId });
  const lookup = createReferenceModelLookup(handle.getAllModels());
  const targetRequirements = new Map<string, boolean>();
  for (const { from, to } of body.items.flatMap(({ replacements }) => replacements)) {
    targetRequirements.set(
      to,
      targetRequirements.get(to) ||
        resolveEffectiveModelStatus(lookup.byId.get(from)) === 'upcoming_deprecation'
    );
  }
  const validateTargets = async () => {
    const member = await getTmbInfoByTmbId({ tmbId });
    if (String(member.teamId) !== teamId || member.status !== TeamMemberStatusEnum.active) {
      throw TeamErrEnum.unAuthTeam;
    }
    const getTarget = await getAuthorizedReplacementTargets({
      actor,
      handle,
      teamPermission: member.permission
    });
    return {
      member: {
        teamId,
        permission: isRoot ? new TeamPermission({ isOwner: true }) : member.permission
      },
      targets: new Map(
        Array.from(targetRequirements, ([id, excludeUpcomingDeprecation]) => [
          id,
          getTarget(id, { excludeUpcomingDeprecation })
        ])
      )
    };
  };

  const { targets } = await validateTargets();
  const getTarget = (id: string) => {
    const target = targets.get(id);
    if (!target) throw new UserError(ModelErrEnum.unExist);
    return target;
  };

  const deletedAppSourceIds =
    body.resourceType === 'app'
      ? [
          ...new Set(
            body.items.flatMap(({ replacements }) =>
              replacements.flatMap(({ from }) => (lookup.byId.has(from) ? [] : [from]))
            )
          )
        ]
      : [];
  const deletedSources =
    deletedAppSourceIds.length > 0
      ? await findDeletedModelSummaries({ teamId, modelIds: deletedAppSourceIds })
      : [];
  const deletedSourceById = new Map(deletedSources.map((model) => [model._id, model]));
  if (body.resourceType === 'app') {
    for (const { replacements } of body.items) {
      for (const { from, to } of replacements) {
        const source = lookup.byId.get(from) ?? deletedSourceById.get(from);
        if (!source) throw new UserError(ModelErrEnum.unExist);
        const type = AppReplaceableModelTypeSchema.parse(source.type);
        if (type === undefined || getTarget(to).type !== type) {
          throw new UserConfigError(ModelErrEnum.invalidModelConfig);
        }
      }
    }
  }

  return {
    handle,
    lookup,
    getTarget,
    getSourceName: (modelId: string) =>
      (lookup.byId.get(modelId) ?? deletedSourceById.get(modelId))?.name,
    assertCanContinue: async () => (await validateTargets()).member
  };
};
