import { injectRepo } from '@fastgpt/dal/db/container';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';

import type { AppResource } from '@fastgpt/global/core/app/type';
import { AgentSkillSourceEnum, AgentSkillTypeEnum } from '@fastgpt/global/core/ai/skill/constants';
import { isTeamModel } from '@fastgpt/global/core/ai/model/utils';
import type { TeamTmbItemType } from '@fastgpt/global/support/user/team/type';

import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { DbSession } from '@fastgpt/dal/db/types';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import type { ModelHandle } from '../../../core/ai/model/catalog/handle';
import { getTeamModelHandle } from '../../../core/ai/model/catalog/service';
import { getAppResourceKey, mergeAppResources } from '../../../core/app/resource/utils';

import { getTmbInfoByTmbId } from '../../user/team/controller';
import { authDatasetByTmbId } from '../dataset/auth';
import { authModels } from '../model/auth';
import { authSkillByTmbId } from '../skill/auth';
import { authAppByTmbId } from './auth';

import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { TeamErrEnum } from '@fastgpt/global/common/error/code/team';

type UnauthorizedAppResource = {
  resource: AppResource;
  error: unknown;
};

// 已知业务无权限与资源已删除错误标识
const KNOWN_UNAUTHORIZED_ERRORS = new Set<string>([
  AppErrEnum.unAuthApp,
  AppErrEnum.unExist,
  DatasetErrEnum.unAuthDataset,
  DatasetErrEnum.unExist,
  SkillErrEnum.unAuthSkill,
  SkillErrEnum.unExist,
  ModelErrEnum.unExist,
  ERROR_ENUM.unAuthModel,
  ERROR_ENUM.unAuthorization,
  CommonErrEnum.fileNotFound,
  CommonErrEnum.unAuthFile,
  TeamErrEnum.unAuthTeam,
  'member not exist',
  'tmbId or userId is required',
  'Member not found',
  'Permission denied',
  'permission denied'
]);

const getErrorKey = (error: unknown): string => {
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const err = error as Record<string, any>;
    return String(err.statusText || err.message || err.reason || err.code || '');
  }
  return '';
};

/** 判断是否属于已知明确的无权限 / 资源不存在业务错误。 */
export const isKnownUnauthorizedError = (error: unknown): boolean => {
  return KNOWN_UNAUTHORIZED_ERRORS.has(getErrorKey(error));
};

/** 按与 mergeAppResources 相同的规范键记录首个原始请求资源，供拒绝项保留调用方原键。 */
const mapOriginalResourcesByKey = (resources: AppResource[]) => {
  const originalByKey = new Map<string, AppResource>();
  for (const resource of resources) {
    const key = getAppResourceKey(mergeAppResources([resource])[0] ?? resource);
    if (!originalByKey.has(key)) {
      originalByKey.set(key, resource);
    }
  }
  return originalByKey;
};

/**
 * 核对已授权快照的资源归属，不重新检查操作人的 ACL。
 * 按资源类型批量查询，系统模型和系统 Skill 保持全局可用；快照不能绕过团队边界。
 */
export const getAppResourcesOutsideTeam = async ({
  resources,
  teamId,
  modelHandle,
  tx
}: {
  resources: AppResource[];
  teamId: string;
  modelHandle?: ModelHandle;
  tx?: DbSession;
}): Promise<UnauthorizedAppResource[]> => {
  const normalizedTeamId = normalizeEntityId(String(teamId));
  const originalByKey = mapOriginalResourcesByKey(resources);
  const normalized = mergeAppResources(resources);
  const getIds = (types: AppResource['type'][]) =>
    normalized
      .filter((resource) => types.includes(resource.type) && isValidEntityId(resource.id))
      .map(({ id }) => id);
  const appIds = getIds(['agent', 'tool']);
  const datasetIds = getIds(['dataset']);
  const skillIds = getIds(['skill']);
  // 保存和发布会传入事务 tx，同一事务内的数据库查询必须依次执行。
  const allowedAppIds = appIds.length
    ? await injectRepo(AppRepoToken).findActiveIdsByTeamAndIds({
        teamId: normalizedTeamId,
        ids: appIds,
        tx
      })
    : [];
  const allowedDatasetIds = datasetIds.length
    ? await injectRepo(DatasetRepoToken).findActiveIdsByTeamAndIds({
        teamId: normalizedTeamId,
        ids: datasetIds,
        tx
      })
    : [];
  const activeSkillIds = skillIds.length
    ? await injectRepo(AgentSkillRepoToken).findActiveIdsByIds({
        ids: skillIds,
        teamId: normalizedTeamId,
        allowSystem: true,
        tx
      })
    : [];
  const handle = normalized.some(({ type }) => type === 'model')
    ? (modelHandle ?? (await getTeamModelHandle({ teamId: normalizedTeamId })))
    : undefined;
  const allowedApps = new Set(allowedAppIds.map(normalizeEntityId));
  const allowedDatasets = new Set(allowedDatasetIds.map(normalizeEntityId));
  const allowedSkills = new Set(activeSkillIds.map(normalizeEntityId));
  const allowedModels = new Set(
    handle
      ?.getAllModels()
      .filter(
        (model) =>
          !isTeamModel(model) || normalizeEntityId(String(model.teamId)) === normalizedTeamId
      )
      .map(({ modelId }) => normalizeEntityId(modelId))
  );

  return normalized.flatMap((resource): UnauthorizedAppResource[] => {
    const normalizedId = normalizeEntityId(resource.id);
    const originalResource = originalByKey.get(getAppResourceKey(resource)) ?? resource;
    if (resource.type === 'agent' || resource.type === 'tool') {
      return allowedApps.has(normalizedId)
        ? []
        : [{ resource: originalResource, error: AppErrEnum.unAuthApp }];
    }
    if (resource.type === 'dataset') {
      return allowedDatasets.has(normalizedId)
        ? []
        : [{ resource: originalResource, error: DatasetErrEnum.unAuthDataset }];
    }
    if (resource.type === 'skill') {
      return allowedSkills.has(normalizedId)
        ? []
        : [{ resource: originalResource, error: SkillErrEnum.unAuthSkill }];
    }
    return allowedModels.has(normalizedId)
      ? []
      : [{ resource: originalResource, error: ERROR_ENUM.unAuthModel }];
  });
};

/**
 * 返回当前成员不可读或不存在的资源。
 *
 * App、Dataset 和 Skill 复用各自的标准鉴权函数，避免在 App 域复制权限继承规则。
 * root 保留同团队资源的 ACL 旁路，任何身份都不能跨团队引用；系统模型和系统 Skill 除外。
 * 仅处理明确已知的无权限错误并标记绕过，其他任何未知异常直接抛出。
 */
export const getUnauthorizedAppResources = async ({
  resources,
  tmbId,
  teamId: targetTeamId,
  isRoot = false,
  modelHandle
}: {
  resources: AppResource[];
  tmbId: string;
  /** 已鉴权的目标团队；缺省使用操作人所属团队。 */
  teamId?: string;
  isRoot?: boolean;
  /** 调用方已读取的同团队模型目录；不传时按成员所属团队读取。 */
  modelHandle?: ModelHandle;
}) => {
  const normalizedTargetTeamId =
    targetTeamId !== null && targetTeamId !== undefined
      ? normalizeEntityId(String(targetTeamId))
      : undefined;
  const originalByKey = mapOriginalResourcesByKey(resources);
  const normalizedResources = mergeAppResources(resources);
  const modelResources = normalizedResources.filter((resource) => resource.type === 'model');
  let tmbInfoPromise:
    | Promise<Pick<TeamTmbItemType, 'teamId' | 'permission'> | undefined>
    | undefined;
  const getTmbInfo = () => {
    if (!tmbInfoPromise) {
      tmbInfoPromise = getTmbInfoByTmbId({ tmbId, allowPendingLeave: true });
    }
    return tmbInfoPromise;
  };
  const getExpectedTeamId = (tmbInfo?: Pick<TeamTmbItemType, 'teamId' | 'permission'>) =>
    normalizedTargetTeamId ??
    (tmbInfo?.teamId ? normalizeEntityId(String(tmbInfo.teamId)) : undefined);

  let modelCatalogPromise:
    | Promise<
        | {
            activeModelIds: Set<string>;
            deniedModelIds: Set<string>;
          }
        | undefined
      >
    | undefined;
  const getModelCatalog = () => {
    if (!modelCatalogPromise) {
      modelCatalogPromise = (async () => {
        if (modelResources.length === 0) return;
        const tmbInfo = await getTmbInfo();
        if (!tmbInfo) return;
        const teamId = getExpectedTeamId(tmbInfo)!;
        const handle = modelHandle ?? (await getTeamModelHandle({ teamId }));
        const denied = await authModels({
          actor: { teamId, tmbId, isRoot, teamPermission: tmbInfo.permission },
          modelIds: modelResources.map(({ id }) => id),
          action: 'use',
          handle
        });
        return {
          activeModelIds: new Set(
            handle
              .getActiveModels()
              .filter(
                (model) => !isTeamModel(model) || normalizeEntityId(String(model.teamId)) === teamId
              )
              .map((model) => normalizeEntityId(model.modelId))
          ),
          deniedModelIds: new Set(denied.map(normalizeEntityId))
        };
      })();
    }
    return modelCatalogPromise;
  };

  const results = await Promise.all(
    normalizedResources.map(async (resource): Promise<UnauthorizedAppResource | undefined> => {
      const originalResource = originalByKey.get(getAppResourceKey(resource)) ?? resource;
      try {
        if (resource.type === 'agent' || resource.type === 'tool') {
          if (!isValidEntityId(resource.id)) {
            return { resource: originalResource, error: AppErrEnum.unExist };
          }
          const tmbInfo = await getTmbInfo();
          const authorized = await authAppByTmbId({
            appId: resource.id,
            tmbId,
            per: ReadPermissionVal,
            isRoot,
            ...(tmbInfo ? { tmbInfo } : {})
          });
          if (normalizeEntityId(String(authorized.app.teamId)) !== getExpectedTeamId(tmbInfo)) {
            throw AppErrEnum.unAuthApp;
          }
          return;
        }
        if (resource.type === 'dataset') {
          if (!isValidEntityId(resource.id)) {
            return { resource: originalResource, error: DatasetErrEnum.unExist };
          }
          const tmbInfo = await getTmbInfo();
          const authorized = await authDatasetByTmbId({
            datasetId: resource.id,
            tmbId,
            per: ReadPermissionVal,
            isRoot,
            ...(tmbInfo ? { tmbInfo } : {})
          });
          if (normalizeEntityId(String(authorized.dataset.teamId)) !== getExpectedTeamId(tmbInfo)) {
            throw DatasetErrEnum.unAuthDataset;
          }
          return;
        }
        if (resource.type === 'skill') {
          if (!isValidEntityId(resource.id)) {
            return { resource: originalResource, error: SkillErrEnum.unExist };
          }
          const tmbInfo = await getTmbInfo();
          const authorized = await authSkillByTmbId({
            skillId: resource.id,
            tmbId,
            per: ReadPermissionVal,
            isRoot,
            ...(tmbInfo ? { tmbInfo } : {})
          });
          if (authorized.skill.type !== AgentSkillTypeEnum.skill) {
            throw SkillErrEnum.unAuthSkill;
          }
          if (
            authorized.skill.source !== AgentSkillSourceEnum.system &&
            normalizeEntityId(String(authorized.skill.teamId)) !== getExpectedTeamId(tmbInfo)
          ) {
            throw SkillErrEnum.unAuthSkill;
          }
          return;
        }

        const modelCatalog = await getModelCatalog();
        const normalizedModelId = normalizeEntityId(resource.id);
        if (!modelCatalog?.activeModelIds.has(normalizedModelId)) {
          return { resource: originalResource, error: ModelErrEnum.unExist };
        }
        if (modelCatalog.deniedModelIds.has(normalizedModelId)) {
          return { resource: originalResource, error: ERROR_ENUM.unAuthModel };
        }
      } catch (error) {
        if (isKnownUnauthorizedError(error)) {
          return { resource: originalResource, error };
        }
        throw error;
      }
    })
  );

  return results.filter((result): result is UnauthorizedAppResource => result !== undefined);
};

/** 在保存、发布或 Test/Debug 边界校验应用引用资源的读取权限。 */
export const checkAppResourceReadPermissions = async (
  props: Parameters<typeof getUnauthorizedAppResources>[0]
) => {
  const unauthorized = await getUnauthorizedAppResources(props);
  if (unauthorized[0]) throw unauthorized[0].error;
};

/**
 * 过滤操作人有权限访问的资源快照：
 * 1. 仅保留操作人有读取权限的资源，无权限项静默剔除；
 * 2. 若明确为成员不存在或离职，按安全规则全部剔除为 []；
 * 3. 其他非无权限异常一律直接抛出，让外层记录错误并触发重试。
 */
export const filterAuthorizedAppResources = async ({
  resources,
  tmbId,
  teamId,
  isRoot = false,
  modelHandle
}: {
  resources: AppResource[];
  tmbId: unknown;
  teamId?: string;
  isRoot?: boolean;
  modelHandle?: ModelHandle;
}): Promise<AppResource[]> => {
  if (resources.length === 0) return [];

  const validTmbId = typeof tmbId === 'string' && tmbId.length > 0 ? tmbId : String(tmbId ?? '');
  if (!validTmbId || !isValidEntityId(validTmbId)) {
    return [];
  }

  const unauthorized = await getUnauthorizedAppResources({
    resources,
    tmbId: validTmbId,
    teamId,
    isRoot,
    modelHandle
  });
  if (unauthorized.length === 0) return resources;

  const unauthorizedKeys = new Set(unauthorized.map((item) => getAppResourceKey(item.resource)));
  return resources.filter((resource) => !unauthorizedKeys.has(getAppResourceKey(resource)));
};
