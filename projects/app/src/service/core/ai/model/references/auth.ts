import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';
import { UserConfigError, UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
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
export const authTeamModelReferences = async (req: ApiRequestProps) => {
  const { tmb, teamId, tmbId, isRoot } = await authUserPer({ req, authToken: true });
  if (String(tmb.teamId) !== teamId || !hasOwnerAccess(tmb, isRoot)) throw TeamErrEnum.unAuthTeam;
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
    body.mode === 'specific'
      ? body.replacements.map(({ sourceModelId, targetModelId }) => {
          const source = lookup.byId.get(sourceModelId);
          if (!source) throw new UserError(ModelErrEnum.unExist);
          if (!ReplaceableModelTypeSchema.safeParse(source.type).success) {
            throw new UserConfigError('Model type does not support reference replacement');
          }
          return { source, targetModelId, type: source.type };
        })
      : (
          [
            [ModelTypeEnum.llm, body.replacements.llmModelId],
            [ModelTypeEnum.embedding, body.replacements.embeddingModelId],
            [ModelTypeEnum.tts, body.replacements.ttsModelId],
            [ModelTypeEnum.rerank, body.replacements.rerankModelId]
          ] as const
        ).map(([type, targetModelId]) => ({ targetModelId, type }));

  const assertCanContinue = async () => {
    const member = await getTmbInfoByTmbId({ tmbId });
    if (String(member.teamId) !== teamId || !hasOwnerAccess(member, isRoot)) {
      throw TeamErrEnum.unAuthTeam;
    }

    const currentHandle = await getTeamModelHandle({ teamId });
    if (currentHandle.version !== handle.version) {
      throw new Error('Model catalog changed during replacement');
    }
    const authorizedIds = await getAuthorizedModelIds({
      actor: { teamId, tmbId, isRoot, teamPermission: member.permission },
      handle: currentHandle,
      // 绕过成员目录缓存，getModelData 再检查目标的实时启用态。
      includeInactive: true
    });
    return targetRequests.map(({ targetModelId, type }) => {
      const target = currentHandle.getModelData(
        { modelId: normalizeEntityId(targetModelId) },
        { type, authorizedIds }
      );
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
      // 与影响查询一致，只有停用或已经删除的模型引用进入失效替换。
      return source?.isActive ? undefined : targetsByType.get(type);
    }
    return source?.type === type ? targetsBySource.get(source.modelId) : undefined;
  };

  return {
    handle,
    assertCanContinue,
    resolveTarget,
    isKnownModelId: (id: string) => lookup.byId.has(normalizeEntityId(id)),
    matchesAppModelId: (id: string) => {
      if (body.mode === 'invalid') return !lookup.byId.get(id)?.isActive;
      const target = targetsBySource.get(id);
      return target !== undefined && target.type !== ModelTypeEnum.embedding;
    },
    affectsApps: targets.some(({ type }) => type !== ModelTypeEnum.embedding),
    affectsDatasets:
      targetsByType.has(ModelTypeEnum.llm) || targetsByType.has(ModelTypeEnum.embedding),
    needsVisionPreflight: targets.some(
      (target) => target.type === ModelTypeEnum.llm && !target.config.vision
    ),
    disableModelIds:
      body.mode === 'specific' && body.disableSourceModels
        ? targetRequests.flatMap(({ source }) =>
            source?.scope === ModelScopeEnum.team &&
            String(source.teamId) === teamId &&
            source.isActive
              ? [source.modelId]
              : []
          )
        : []
  };
};
