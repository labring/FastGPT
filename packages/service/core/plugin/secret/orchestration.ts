import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UserError } from '@fastgpt/global/common/error/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  isDebugToolSource,
  isTeamPluginSource,
  parseDebugToolSource
} from '@fastgpt/global/core/app/tool/utils';
import type { PluginToolSecretCollaboratorTargetType } from '@fastgpt/global/core/plugin/secret/type';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type {
  GetPluginToolSecretDetailResponseType,
  ListPluginToolSecretsResponseType,
  PluginToolSecretCollaboratorItemType,
  PluginToolSecretListItemType,
  PluginToolSecretOwnerType,
  SelectedPluginToolSecretStatusType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import { PerResourceTypeEnum } from '@fastgpt/global/support/permission/constant';
import {
  getClbsInfo,
  getResourceOwnedClbs,
  getResourceOwnedClbsByResourceIds
} from '../../../support/permission/controller';
import {
  getSharedToolSecretIds,
  hasToolSecretReadAccess,
  isToolSecretOwner
} from '../../../support/permission/toolSecret/auth';
import { getTeamMemberMap } from '../../../support/user/team/utils';
import {
  decryptSystemToolSecrets,
  encryptSystemToolSecrets,
  getSystemToolSecretKeys,
  maskSystemToolSecrets
} from '../../app/tool/systemTool/secrets';
import { SystemToolRepo } from '../../app/tool/systemTool/systemTool.repo';
import { assertTeamPluginSourceAccess, getRawPluginIdFromSystemToolId } from '../teamPluginPolicy';
import { PluginToolSecretService } from './service';
import {
  dedupeCollaboratorTargets,
  evaluateToolSecretValues,
  normalizeToolSecretPluginId,
  normalizeToolSecretSource,
  resolveOwnerInfo,
  toSecretListItem
} from './utils';

export type TeamMemberSummary = {
  name?: string;
  avatar?: string;
};

export type LoadTeamMemberMapFn = (params: {
  teamId?: string;
  memberIds?: string[];
  fields?: string;
}) => Promise<Map<string, TeamMemberSummary>>;

export type SelectedSecretInspectionResult =
  | boolean
  | {
      allowed: boolean;
      boundByTmbId?: string;
    };

export type CanInspectSelectedSecretFn = (params: {
  secretId: string;
  pluginId: string;
  source: string;
}) => Promise<SelectedSecretInspectionResult>;

const assertSecretToolSourceAccess = async ({
  teamId,
  tmbId,
  toolId,
  source
}: {
  teamId: string;
  tmbId: string;
  toolId: string;
  source?: string;
}) => {
  if (isTeamPluginSource(source)) {
    await assertTeamPluginSourceAccess({
      teamId,
      source,
      pluginId: getRawPluginIdFromSystemToolId(toolId)
    });
    return;
  }

  if (isDebugToolSource(source) && parseDebugToolSource(source)?.tmbId !== tmbId) {
    throw new UserError('No permission to access debug tool secrets of another member');
  }
};

const loadToolSecretInputList = async ({
  toolId,
  source,
  version,
  ignoreError = false
}: {
  toolId: string;
  source?: string;
  version?: string;
  ignoreError?: boolean;
}): Promise<InputConfigType[] | undefined> => {
  try {
    const toolDetail = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: toolId,
      source: normalizeToolSecretSource(source),
      version,
      fallbackLatestVersion: true
    });
    return jsonSchema2SecretInput({ jsonSchema: toolDetail.secretSchema });
  } catch (error) {
    if (ignoreError) {
      return undefined;
    }
    throw error;
  }
};

const getOwnerInfoMap = async ({
  teamId,
  tmbIds,
  loadTeamMemberMap
}: {
  teamId: string;
  tmbIds: readonly string[];
  loadTeamMemberMap: LoadTeamMemberMapFn;
}): Promise<Map<string, PluginToolSecretOwnerType>> => {
  const uniqueIds = Array.from(new Set(tmbIds.filter((id) => id.length > 0)));
  if (uniqueIds.length === 0) return new Map();

  const memberMap = await loadTeamMemberMap({
    teamId,
    memberIds: uniqueIds,
    fields: '_id name avatar'
  });

  const ownerMap = new Map<string, PluginToolSecretOwnerType>();
  for (const [id, member] of memberMap.entries()) {
    ownerMap.set(id, {
      tmbId: id,
      name: member.name || 'Unknown',
      ...(member.avatar ? { avatar: member.avatar } : {})
    });
  }
  return ownerMap;
};

const projectMaskedScalarValues = (
  maskedSecretsVal?: Record<string, unknown>
): GetPluginToolSecretDetailResponseType['secretsVal'] => {
  if (!maskedSecretsVal) return {};

  const result: GetPluginToolSecretDetailResponseType['secretsVal'] = {};
  for (const [key, value] of Object.entries(maskedSecretsVal)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result[key] = value;
      continue;
    }
    if (value !== undefined && value !== null) {
      result[key] = isSecretValueConfigured(value) ? SystemToolSecretMaskedValue : '';
    }
  }
  return result;
};

const encryptAndValidateSecretValues = ({
  secretsVal,
  existingSecretsVal,
  inputList
}: {
  secretsVal: Record<string, unknown>;
  existingSecretsVal?: Record<string, unknown>;
  inputList?: InputConfigType[];
}): Record<string, unknown> => {
  const allowedKeys = inputList ? new Set(inputList.map((item) => item.key)) : undefined;
  const filteredSecretsVal = allowedKeys
    ? Object.fromEntries(Object.entries(secretsVal).filter(([key]) => allowedKeys.has(key)))
    : secretsVal;
  const secretKeys = getSystemToolSecretKeys(inputList);
  const encrypted =
    encryptSystemToolSecrets({
      secretsVal: filteredSecretsVal,
      existingSecretsVal,
      secretKeys
    }) ?? {};

  const decrypted = decryptSystemToolSecrets(encrypted);
  const { available, missingRequiredKeys } = evaluateToolSecretValues({
    decryptedValues: decrypted,
    inputList
  });
  if (!available) {
    throw new UserError(`Missing required secret fields: ${missingRequiredKeys.join(', ')}`);
  }

  return encrypted;
};

/**
 * 查询当前成员在目标工具下可用的密钥列表（我的密钥 + 他人共享的团队密钥），
 * 并可选回显节点当前已绑定 selectedSecretId 的脱敏状态（他人私有密钥仅在合法绑定校验通过时回显）。
 */
export const listPluginToolSecrets = async ({
  teamId,
  tmbId,
  toolId,
  source,
  version,
  selectedSecretId,
  canInspectSelectedSecret,
  secretService = new PluginToolSecretService(),
  loadTeamMemberMap = getTeamMemberMap,
  checkSecretAccess = hasToolSecretReadAccess
}: {
  teamId: string;
  tmbId: string;
  toolId: string;
  source?: string;
  version?: string;
  selectedSecretId?: string;
  /** 当 selectedSecretId 不在当前成员可见列表时，校验调用方是否因应用绑定而有权查看其脱敏状态，并可选返回绑定者 boundByTmbId。 */
  canInspectSelectedSecret?: CanInspectSelectedSecretFn;
  secretService?: PluginToolSecretService;
  loadTeamMemberMap?: LoadTeamMemberMapFn;
  checkSecretAccess?: typeof hasToolSecretReadAccess;
}): Promise<ListPluginToolSecretsResponseType> => {
  await assertSecretToolSourceAccess({ teamId, tmbId, toolId, source });

  const normalizedPluginId = normalizeToolSecretPluginId(toolId);
  const normalizedSource = normalizeToolSecretSource(source);

  const [sharedSecretIds, inputList] = await Promise.all([
    getSharedToolSecretIds({ teamId, tmbId }),
    loadToolSecretInputList({ toolId, source: normalizedSource, version, ignoreError: true })
  ]);

  const secrets = await secretService.listAccessibleByTool({
    teamId,
    tmbId,
    sharedSecretIds,
    source: normalizedSource,
    toolId: normalizedPluginId
  });

  const normalizedSelectedSecretId = selectedSecretId
    ? normalizeEntityId(selectedSecretId.trim())
    : undefined;

  const selectedSecret: PluginToolSecretDomainDTO | null = await (async () => {
    if (!normalizedSelectedSecretId) return null;

    const matchedInList = secrets.find((item) => item._id === normalizedSelectedSecretId);
    const rawInspection = canInspectSelectedSecret
      ? await canInspectSelectedSecret({
          secretId: normalizedSelectedSecretId,
          pluginId: normalizedPluginId,
          source: normalizedSource
        })
      : undefined;
    const inspection =
      typeof rawInspection === 'boolean'
        ? { allowed: rawInspection, boundByTmbId: undefined }
        : rawInspection;

    const candidate = await (async (): Promise<PluginToolSecretDomainDTO | null> => {
      if (matchedInList) return matchedInList;
      if (!inspection?.allowed) return null;
      const found = await secretService.findById({ id: normalizedSelectedSecretId, teamId });
      return found && found.pluginId === normalizedPluginId && found.source === normalizedSource
        ? found
        : null;
    })();

    if (!candidate) return null;

    // 若已记录该节点的绑定者 boundByTmbId，校验绑定者是否仍具备该密钥的使用权（撤回团队共享后立即失效）。
    const boundByTmbId = inspection?.boundByTmbId?.trim();
    if (boundByTmbId) {
      if (boundByTmbId === tmbId) {
        if (!matchedInList) return null;
      } else {
        const binderStillAuthorized = await checkSecretAccess({
          teamId,
          tmbId: boundByTmbId,
          secret: candidate
        });
        if (!binderStillAuthorized) return null;
      }
    }

    return candidate;
  })();

  const allResourceIds = Array.from(
    new Set([...secrets.map((item) => item._id), ...(selectedSecret ? [selectedSecret._id] : [])])
  );
  const allOwnerTmbIds = Array.from(
    new Set([
      ...secrets.map((item) => item.tmbId),
      ...(selectedSecret ? [selectedSecret.tmbId] : [])
    ])
  );

  const [clbRows, ownerMap] = await Promise.all([
    getResourceOwnedClbsByResourceIds({
      teamId,
      resourceType: PerResourceTypeEnum.toolSecret,
      resourceIds: allResourceIds
    }),
    getOwnerInfoMap({ teamId, tmbIds: allOwnerTmbIds, loadTeamMemberMap })
  ]);

  const sharedSet = new Set(
    clbRows
      .filter((row) => row.resourceId && Number(row.permission) > 0)
      .map((row) => String(row.resourceId))
  );

  const mySecrets: PluginToolSecretListItemType[] = [];
  const teamSecrets: PluginToolSecretListItemType[] = [];

  for (const secret of secrets) {
    const item = toSecretListItem({
      secret,
      isOwner: isToolSecretOwner({ secret, teamId, tmbId }),
      isShared: sharedSet.has(secret._id),
      ownerMap,
      decryptedValues: decryptSystemToolSecrets(secret.secretsVal),
      inputList
    });
    if (item.isOwner) {
      mySecrets.push(item);
    } else {
      teamSecrets.push(item);
    }
  }

  const selectedSecretStatus: SelectedPluginToolSecretStatusType | undefined = (() => {
    if (!normalizedSelectedSecretId) return undefined;
    if (!selectedSecret) {
      return {
        id: normalizedSelectedSecretId,
        exists: false,
        available: false,
        missingRequiredKeys: []
      };
    }

    const decrypted = decryptSystemToolSecrets(selectedSecret.secretsVal);
    const { available, missingRequiredKeys } = evaluateToolSecretValues({
      decryptedValues: decrypted,
      inputList
    });
    return {
      id: selectedSecret._id,
      exists: true,
      available,
      missingRequiredKeys,
      name: selectedSecret.name,
      isShared: sharedSet.has(selectedSecret._id),
      isOwner: isToolSecretOwner({ secret: selectedSecret, teamId, tmbId }),
      owner: resolveOwnerInfo(selectedSecret.tmbId, ownerMap)
    };
  })();

  return {
    mySecrets,
    teamSecrets,
    ...(selectedSecretStatus ? { selectedSecretStatus } : {})
  };
};

/**
 * 获取单套密钥的脱敏编辑详情（严格限定仅创建者本人可访问）。
 */
export const getPluginToolSecretDetail = async ({
  teamId,
  tmbId,
  id,
  version,
  secretService = new PluginToolSecretService()
}: {
  teamId: string;
  tmbId: string;
  id: string;
  version?: string;
  secretService?: PluginToolSecretService;
}): Promise<GetPluginToolSecretDetailResponseType> => {
  const secret = await secretService.findById({ id, teamId });
  if (!secret || !isToolSecretOwner({ secret, teamId, tmbId })) {
    throw new UserError('No permission to access this tool secret');
  }

  const [inputList, rawClbs] = await Promise.all([
    loadToolSecretInputList({
      toolId: secret.pluginId,
      source: secret.source,
      version,
      ignoreError: true
    }),
    getResourceOwnedClbs({
      teamId,
      resourceType: PerResourceTypeEnum.toolSecret,
      resourceId: secret._id
    })
  ]);

  const clbDetails = await getClbsInfo({
    clbs: rawClbs,
    teamId
  });
  const collaborators: PluginToolSecretCollaboratorItemType[] = clbDetails.map((item) => ({
    ...(item.tmbId ? { tmbId: String(item.tmbId) } : {}),
    ...(item.groupId ? { groupId: String(item.groupId) } : {}),
    ...(item.orgId ? { orgId: String(item.orgId) } : {}),
    name: item.name,
    ...(item.avatar ? { avatar: item.avatar } : {})
  }));

  const secretKeys = getSystemToolSecretKeys(inputList);
  const maskedSecretsVal = projectMaskedScalarValues(
    maskSystemToolSecrets({
      secretsVal: secret.secretsVal,
      secretKeys
    })
  );

  return {
    id: secret._id,
    pluginId: secret.pluginId,
    source: secret.source,
    name: secret.name,
    ...(secret.description !== undefined ? { description: secret.description } : {}),
    isShared: collaborators.length > 0,
    collaborators,
    secretsVal: maskedSecretsVal,
    createTime: secret.createTime.toISOString(),
    updateTime: secret.updateTime.toISOString()
  };
};

/**
 * 新增工具密钥（任意团队成员均可创建，按目标工具版本校验必填项并加密存储）。
 */
export const createPluginToolSecret = async ({
  teamId,
  tmbId,
  toolId,
  source,
  version,
  name,
  description,
  collaborators,
  secretsVal,
  secretService = new PluginToolSecretService(),
  loadTeamMemberMap = getTeamMemberMap
}: {
  teamId: string;
  tmbId: string;
  toolId: string;
  source?: string;
  version?: string;
  name: string;
  description?: string;
  collaborators: readonly PluginToolSecretCollaboratorTargetType[];
  secretsVal: Record<string, unknown>;
  secretService?: PluginToolSecretService;
  loadTeamMemberMap?: LoadTeamMemberMapFn;
}): Promise<PluginToolSecretListItemType> => {
  await assertSecretToolSourceAccess({ teamId, tmbId, toolId, source });

  const normalizedSource = normalizeToolSecretSource(source);
  const inputList = await loadToolSecretInputList({
    toolId,
    source: normalizedSource,
    version
  });
  const encryptedSecretsVal = encryptAndValidateSecretValues({
    secretsVal,
    inputList
  });

  const dedupedClbs = dedupeCollaboratorTargets({
    collaborators,
    ownerTmbId: tmbId
  });

  const created = await (async (): Promise<PluginToolSecretDomainDTO> => {
    try {
      return await runInTransaction(
        async (tx) => {
          const doc = await secretService.create({
            data: {
              teamId,
              tmbId,
              toolId,
              source: normalizedSource,
              name,
              description,
              secretsVal: encryptedSecretsVal
            },
            tx
          });

          if (dedupedClbs.length > 0) {
            await injectRepo(ResourcePermissionRepoToken).replaceResource({
              teamId,
              resourceType: PerResourceTypeEnum.toolSecret,
              resourceId: doc._id,
              collaborators: dedupedClbs,
              tx
            });
          }

          return doc;
        },
        { repos: [PluginToolSecretRepoToken, ResourcePermissionRepoToken] }
      );
    } catch (error) {
      if (error instanceof DbUniqueConflictError) {
        throw new UserError('A tool secret with the same name already exists');
      }
      throw error;
    }
  })();

  const ownerMap = await getOwnerInfoMap({ teamId, tmbIds: [tmbId], loadTeamMemberMap });
  return toSecretListItem({
    secret: created,
    isOwner: isToolSecretOwner({ secret: created, teamId, tmbId }),
    isShared: dedupedClbs.length > 0,
    ownerMap,
    decryptedValues: decryptSystemToolSecrets(created.secretsVal),
    inputList
  });
};

/**
 * 更新工具密钥（严格限定仅创建者本人可修改；密文字段按字段增量覆盖，保留占位原值）。
 */
export const updatePluginToolSecret = async ({
  teamId,
  tmbId,
  id,
  version,
  name,
  description,
  collaborators,
  secretsVal,
  secretService = new PluginToolSecretService(),
  loadTeamMemberMap = getTeamMemberMap
}: {
  teamId: string;
  tmbId: string;
  id: string;
  version?: string;
  name?: string;
  description?: string;
  collaborators?: readonly PluginToolSecretCollaboratorTargetType[];
  secretsVal?: Record<string, unknown>;
  secretService?: PluginToolSecretService;
  loadTeamMemberMap?: LoadTeamMemberMapFn;
}): Promise<PluginToolSecretListItemType> => {
  const existing = await secretService.findById({ id, teamId });
  if (!existing || !isToolSecretOwner({ secret: existing, teamId, tmbId })) {
    throw new UserError('No permission to update this tool secret');
  }

  const inputList = await loadToolSecretInputList({
    toolId: existing.pluginId,
    source: existing.source,
    version,
    ignoreError: secretsVal === undefined
  });

  const nextEncryptedSecretsVal =
    secretsVal !== undefined
      ? encryptAndValidateSecretValues({
          secretsVal,
          existingSecretsVal: existing.secretsVal,
          inputList
        })
      : undefined;

  const dedupedClbs =
    collaborators !== undefined
      ? dedupeCollaboratorTargets({ collaborators, ownerTmbId: tmbId })
      : undefined;

  const updated = await (async (): Promise<PluginToolSecretDomainDTO | null> => {
    try {
      return await runInTransaction(
        async (tx) => {
          const doc = await secretService.updateByOwner({
            id,
            teamId,
            tmbId,
            data: {
              ...(name !== undefined ? { name } : {}),
              ...(description !== undefined ? { description } : {}),
              ...(nextEncryptedSecretsVal !== undefined
                ? { secretsVal: nextEncryptedSecretsVal }
                : {})
            },
            tx
          });

          if (!doc) {
            return null;
          }

          if (dedupedClbs !== undefined) {
            await injectRepo(ResourcePermissionRepoToken).replaceResource({
              teamId,
              resourceType: PerResourceTypeEnum.toolSecret,
              resourceId: id,
              collaborators: dedupedClbs,
              tx
            });
          }

          return doc;
        },
        { repos: [PluginToolSecretRepoToken, ResourcePermissionRepoToken] }
      );
    } catch (error) {
      if (error instanceof DbUniqueConflictError) {
        throw new UserError('A tool secret with the same name already exists');
      }
      throw error;
    }
  })();

  if (!updated) {
    throw new UserError('No permission to update this tool secret');
  }

  const [ownerMap, currentClbs] = await Promise.all([
    getOwnerInfoMap({ teamId, tmbIds: [tmbId], loadTeamMemberMap }),
    dedupedClbs === undefined
      ? getResourceOwnedClbs({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceId: id
        })
      : Promise.resolve(dedupedClbs)
  ]);

  return toSecretListItem({
    secret: updated,
    isOwner: isToolSecretOwner({ secret: updated, teamId, tmbId }),
    isShared: currentClbs.length > 0,
    ownerMap,
    decryptedValues: decryptSystemToolSecrets(updated.secretsVal),
    inputList
  });
};

/**
 * 删除工具密钥（严格限定仅创建者本人可删除，并同步清理关联的细粒度协作者记录）。
 */
export const deletePluginToolSecret = async ({
  teamId,
  tmbId,
  id,
  secretService = new PluginToolSecretService()
}: {
  teamId: string;
  tmbId: string;
  id: string;
  secretService?: PluginToolSecretService;
}): Promise<void> => {
  const existing = await secretService.findById({ id, teamId });
  if (!existing || !isToolSecretOwner({ secret: existing, teamId, tmbId })) {
    throw new UserError('No permission to delete this tool secret');
  }

  const deleted = await runInTransaction(
    async (tx) => {
      const ok = await secretService.deleteByOwner({ id, teamId, tmbId, tx });
      if (ok) {
        await injectRepo(ResourcePermissionRepoToken).deleteByResource({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceId: id,
          tx
        });
      }
      return ok;
    },
    { repos: [PluginToolSecretRepoToken, ResourcePermissionRepoToken] }
  );

  if (!deleted) {
    throw new UserError('No permission to delete this tool secret');
  }
};
