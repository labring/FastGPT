import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { AIModelDataType, ModelReferenceType } from '@fastgpt/global/core/ai/model/schema';
import {
  ReplaceableModelTypeSchema,
  type ReplaceModelReferencesBody
} from '@fastgpt/global/openapi/core/ai/model/references';
import {
  TeamMemberRoleEnum,
  TeamMemberStatusEnum
} from '@fastgpt/global/support/user/team/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import {
  assertMemberRateLimit,
  type MemberRateLimitPolicy
} from '@fastgpt/service/common/rateLimit/interface/member';
import { getTeamModelHandle } from '@fastgpt/service/core/ai/model/catalog/service';
import { getAuthorizedModelIds } from '@fastgpt/service/support/permission/model/auth';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { getTmbInfoByTmbId } from '@fastgpt/service/support/user/team/controller';
import { createReferenceModelLookup } from './reference';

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

type TargetRequest = { targetModelId: string; type: ModelTypeEnum; source?: AIModelDataType };

/** 解析一次替换映射，并在写入前以同一目录版本重新核验身份与目标模型权限。 */
export const prepareTeamModelReplacement = async (
  { teamId, tmbId, isRoot }: Awaited<ReturnType<typeof authTeamModelReferences>>,
  body: ReplaceModelReferencesBody
) => {
  const handle = await getTeamModelHandle({ teamId });
  const lookup = createReferenceModelLookup(handle.getAllModels());
  const targetRequests: TargetRequest[] =
    body.mode === 'invalid'
      ? (
          [
            [ModelTypeEnum.llm, body.replacements.llmModelId],
            [ModelTypeEnum.embedding, body.replacements.embeddingModelId],
            [ModelTypeEnum.tts, body.replacements.ttsModelId],
            [ModelTypeEnum.rerank, body.replacements.rerankModelId]
          ] as const
        ).flatMap(([type, targetModelId]) => (targetModelId ? [{ targetModelId, type }] : []))
      : body.replacements.map(({ sourceModelId, targetModelId }) => {
          const source = lookup.byId.get(sourceModelId);
          if (!source) throw new UserError(ModelErrEnum.unExist);
          if (!ReplaceableModelTypeSchema.safeParse(source.type).success) {
            throw new UserConfigError('Model type does not support reference replacement');
          }
          if (body.mode === 'disabled' && source.isActive) {
            throw new UserConfigError(i18nT('config_model:replace_conditions_changed'));
          }
          if (body.mode === 'upcoming' && (!source.isActive || !source.isUpcomingDeprecation)) {
            throw new UserConfigError(i18nT('config_model:replace_conditions_changed'));
          }
          return { source, targetModelId, type: source.type };
        });

  const assertCanContinue = async () => {
    const member = await getTmbInfoByTmbId({ tmbId });
    if (String(member.teamId) !== teamId || !hasOwnerAccess(member, isRoot)) {
      throw TeamErrEnum.unAuthTeam;
    }

    const authorizedIds = await getAuthorizedModelIds({
      actor: { teamId, tmbId, isRoot, teamPermission: member.permission },
      handle,
      // 绕过成员目录缓存，以本次替换的目录快照计算权限。
      includeInactive: true
    });
    // ACL 查询结束后再复验目录。删除已停用系统模型时，可能只有修订号变化。
    const currentHandle = await getTeamModelHandle({ teamId });
    if (currentHandle.revision !== handle.revision || currentHandle.version !== handle.version) {
      throw new Error('Model catalog changed during replacement');
    }
    return targetRequests.map(({ targetModelId, type }) => {
      const target = currentHandle.getModelData(
        { modelId: normalizeEntityId(targetModelId) },
        { type, authorizedIds }
      );
      if (body.mode === 'upcoming' && target.isUpcomingDeprecation) {
        throw new UserConfigError(i18nT('config_model:replace_target_upcoming'));
      }
      if (
        target.type === ModelTypeEnum.tts &&
        !target.config.voices.some(({ value }) => value.trim())
      ) {
        throw new UserConfigError('Replacement TTS must have an available voice');
      }
      return target;
    });
  };

  const targets = await assertCanContinue();
  const targetsByType = new Map(targets.map((target) => [target.type, target]));
  const targetsBySource = new Map(
    targetRequests.flatMap(({ source }, index) =>
      source ? [[source.modelId, targets[index]] as const] : []
    )
  );
  const resolveTarget = (reference: ModelReferenceType, type: ModelTypeEnum) => {
    const source = lookup.find(reference);
    if (body.mode === 'invalid') {
      // 失效替换模式下，非本槽位类型的有效模型（含缺失与跨类型错配）一律替换为本槽位目标模型。
      return source?.type === type ? undefined : targetsByType.get(type);
    }
    return source?.type === type ? targetsBySource.get(source.modelId) : undefined;
  };

  return {
    handle,
    assertCanContinue,
    resolveTarget,
    findModel: lookup.find,
    matchesAppModelId: (id: string) => {
      if (body.mode === 'invalid') return lookup.isMissingModelId(id);
      const target = targetsBySource.get(id);
      return target !== undefined && target.type !== ModelTypeEnum.embedding;
    },
    affectsApps: targets.some(({ type }) => type !== ModelTypeEnum.embedding),
    affectsDatasets:
      targetsByType.has(ModelTypeEnum.llm) || targetsByType.has(ModelTypeEnum.embedding),
    needsVisionPreflight: targets.some(
      (target) => target.type === ModelTypeEnum.llm && !target.config.vision
    )
  };
};
