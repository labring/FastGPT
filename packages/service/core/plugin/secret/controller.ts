import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { UserError } from '@fastgpt/global/common/error/utils';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { isDebugToolSource, isTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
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
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import { PerResourceTypeEnum, ReadRoleVal } from '@fastgpt/global/support/permission/constant';
import { bridgeClientSessionToDbSession, mongoSessionRun } from '../../../common/mongo/sessionRun';
import {
  decryptSystemToolSecrets,
  encryptSystemToolSecrets,
  getSystemToolSecretKeys,
  maskSystemToolSecrets
} from '../../app/tool/systemTool/secrets';
import { SystemToolRepo } from '../../app/tool/systemTool/systemTool.repo';
import {
  getClbsInfo,
  getResourceOwnedClbs,
  getResourceOwnedClbsByResourceIds
} from '../../../support/permission/controller';
import { resourcePermissionRepo } from '../../../support/permission/repository/resourcePermissionRepo';
import {
  getSharedToolSecretIds,
  isToolSecretOwner
} from '../../../support/permission/toolSecret/auth';
import { MongoTeamMember } from '../../../support/user/team/teamMemberSchema';
import { assertTeamPluginSourceAccess, getRawPluginIdFromSystemToolId } from '../teamPluginPolicy';
import {
  PluginToolSecretService,
  evaluateToolSecretValues,
  normalizeToolSecretPluginId,
  normalizeToolSecretSource
} from './service';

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

  if (isDebugToolSource(source) && source !== `debug:tmbId:${tmbId}`) {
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

const dedupeCollaboratorTargets = ({
  collaborators,
  ownerTmbId
}: {
  collaborators: readonly PluginToolSecretCollaboratorTargetType[];
  ownerTmbId: string;
}): CollaboratorItemType[] => {
  const seen = new Set<string>();
  const result: CollaboratorItemType[] = [];

  for (const target of collaborators) {
    if (target.tmbId && target.tmbId === ownerTmbId) {
      continue;
    }
    const key = target.tmbId
      ? `tmb:${target.tmbId}`
      : target.groupId
        ? `group:${target.groupId}`
        : target.orgId
          ? `org:${target.orgId}`
          : '';
    if (!key || seen.has(key)) continue;
    seen.add(key);

    if (target.tmbId) {
      result.push({ tmbId: target.tmbId, permission: ReadRoleVal });
    } else if (target.groupId) {
      result.push({ groupId: target.groupId, permission: ReadRoleVal });
    } else if (target.orgId) {
      result.push({ orgId: target.orgId, permission: ReadRoleVal });
    }
  }

  return result;
};

const getOwnerInfoMap = async ({
  teamId,
  tmbIds
}: {
  teamId: string;
  tmbIds: readonly string[];
}): Promise<Map<string, PluginToolSecretOwnerType>> => {
  const uniqueIds = Array.from(new Set(tmbIds.filter((id) => id.length > 0)));
  if (uniqueIds.length === 0) return new Map();

  const members = await MongoTeamMember.find(
    { _id: { $in: uniqueIds }, teamId },
    '_id name avatar'
  ).lean();

  const map = new Map<string, PluginToolSecretOwnerType>();
  for (const member of members) {
    const id = String(member._id);
    map.set(id, {
      tmbId: id,
      name: member.name || 'Unknown',
      ...(member.avatar ? { avatar: member.avatar } : {})
    });
  }
  return map;
};

const resolveOwnerInfo = (
  tmbId: string,
  ownerMap: Map<string, PluginToolSecretOwnerType>
): PluginToolSecretOwnerType =>
  ownerMap.get(tmbId) ?? {
    tmbId,
    name: 'Unknown'
  };

const toSecretListItem = ({
  secret,
  currentTmbId,
  isShared,
  ownerMap,
  inputList
}: {
  secret: PluginToolSecretDomainDTO;
  currentTmbId: string;
  isShared: boolean;
  ownerMap: Map<string, PluginToolSecretOwnerType>;
  inputList?: InputConfigType[];
}): PluginToolSecretListItemType => {
  const decrypted = decryptSystemToolSecrets(secret.secretsVal);
  const { available, missingRequiredKeys } = evaluateToolSecretValues({
    decryptedValues: decrypted,
    inputList
  });

  return {
    id: secret._id,
    name: secret.name,
    ...(secret.description !== undefined ? { description: secret.description } : {}),
    isShared,
    isOwner: isToolSecretOwner({ secret, teamId: secret.teamId, tmbId: currentTmbId }),
    owner: resolveOwnerInfo(secret.tmbId, ownerMap),
    available,
    missingRequiredKeys,
    createTime: secret.createTime.toISOString(),
    updateTime: secret.updateTime.toISOString()
  };
};

/**
 * 查询当前成员在目标工具下可用的密钥列表（我的密钥 + 他人共享的团队密钥），
 * 并可选回显节点当前已绑定 selectedSecretId 的脱敏状态（含他人私有密钥已配置态与失效/缺必填字段检测）。
 */
export const listPluginToolSecrets = async ({
  teamId,
  tmbId,
  toolId,
  source,
  version,
  selectedSecretId,
  secretService = new PluginToolSecretService()
}: {
  teamId: string;
  tmbId: string;
  toolId: string;
  source?: string;
  version?: string;
  selectedSecretId?: string;
  secretService?: PluginToolSecretService;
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

  let selectedSecret: PluginToolSecretDomainDTO | null = null;
  if (selectedSecretId) {
    const matchedInList = secrets.find((item) => item._id === selectedSecretId);
    if (matchedInList) {
      selectedSecret = matchedInList;
    } else {
      const candidate = await secretService.findById({ id: selectedSecretId, teamId });
      if (
        candidate &&
        candidate.pluginId === normalizedPluginId &&
        candidate.source === normalizedSource
      ) {
        selectedSecret = candidate;
      }
    }
  }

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
    getOwnerInfoMap({ teamId, tmbIds: allOwnerTmbIds })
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
      currentTmbId: tmbId,
      isShared: sharedSet.has(secret._id),
      ownerMap,
      inputList
    });
    if (item.isOwner) {
      mySecrets.push(item);
    } else {
      teamSecrets.push(item);
    }
  }

  let selectedSecretStatus: SelectedPluginToolSecretStatusType | undefined;
  if (selectedSecretId) {
    if (!selectedSecret) {
      selectedSecretStatus = {
        id: selectedSecretId,
        exists: false,
        available: false,
        missingRequiredKeys: []
      };
    } else {
      const decrypted = decryptSystemToolSecrets(selectedSecret.secretsVal);
      const { available, missingRequiredKeys } = evaluateToolSecretValues({
        decryptedValues: decrypted,
        inputList
      });
      selectedSecretStatus = {
        id: selectedSecret._id,
        exists: true,
        available,
        missingRequiredKeys,
        name: selectedSecret.name,
        isShared: sharedSet.has(selectedSecret._id),
        isOwner: isToolSecretOwner({ secret: selectedSecret, teamId, tmbId }),
        owner: resolveOwnerInfo(selectedSecret.tmbId, ownerMap)
      };
    }
  }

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
  const maskedSecretsVal =
    maskSystemToolSecrets({
      secretsVal: secret.secretsVal,
      secretKeys
    }) ?? {};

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
  secretService = new PluginToolSecretService()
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
}): Promise<PluginToolSecretListItemType> => {
  await assertSecretToolSourceAccess({ teamId, tmbId, toolId, source });

  const normalizedSource = normalizeToolSecretSource(source);
  const inputList = await loadToolSecretInputList({
    toolId,
    source: normalizedSource,
    version
  });
  const secretKeys = getSystemToolSecretKeys(inputList);
  const encryptedSecretsVal =
    encryptSystemToolSecrets({
      secretsVal,
      secretKeys
    }) ?? {};

  const decrypted = decryptSystemToolSecrets(encryptedSecretsVal);
  const { available, missingRequiredKeys } = evaluateToolSecretValues({
    decryptedValues: decrypted,
    inputList
  });
  if (!available) {
    throw new UserError(`Missing required secret fields: ${missingRequiredKeys.join(', ')}`);
  }

  const dedupedClbs = dedupeCollaboratorTargets({
    collaborators,
    ownerTmbId: tmbId
  });

  let created: PluginToolSecretDomainDTO;
  try {
    created = await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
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
        await resourcePermissionRepo.replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceId: doc._id,
          collaborators: dedupedClbs,
          session
        });
      }

      return doc;
    });
  } catch (error) {
    if (error instanceof DbUniqueConflictError) {
      throw new UserError('A tool secret with the same name already exists');
    }
    throw error;
  }

  const ownerMap = await getOwnerInfoMap({ teamId, tmbIds: [tmbId] });
  return toSecretListItem({
    secret: created,
    currentTmbId: tmbId,
    isShared: dedupedClbs.length > 0,
    ownerMap,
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
  secretService = new PluginToolSecretService()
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

  let nextEncryptedSecretsVal: Record<string, unknown> | undefined;
  if (secretsVal !== undefined) {
    const secretKeys = getSystemToolSecretKeys(inputList);
    nextEncryptedSecretsVal =
      encryptSystemToolSecrets({
        secretsVal,
        existingSecretsVal: existing.secretsVal,
        secretKeys
      }) ?? {};

    const decrypted = decryptSystemToolSecrets(nextEncryptedSecretsVal);
    const { available, missingRequiredKeys } = evaluateToolSecretValues({
      decryptedValues: decrypted,
      inputList
    });
    if (!available) {
      throw new UserError(`Missing required secret fields: ${missingRequiredKeys.join(', ')}`);
    }
  }

  const dedupedClbs =
    collaborators !== undefined
      ? dedupeCollaboratorTargets({ collaborators, ownerTmbId: tmbId })
      : undefined;

  let updated: PluginToolSecretDomainDTO | null;
  try {
    updated = await mongoSessionRun(async (session) => {
      const tx = bridgeClientSessionToDbSession(session, 'main');
      const doc = await secretService.updateByOwner({
        id,
        teamId,
        tmbId,
        data: {
          ...(name !== undefined ? { name } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(nextEncryptedSecretsVal !== undefined ? { secretsVal: nextEncryptedSecretsVal } : {})
        },
        tx
      });

      if (!doc) {
        return null;
      }

      if (dedupedClbs !== undefined) {
        await resourcePermissionRepo.replaceResource({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceId: id,
          collaborators: dedupedClbs,
          session
        });
      }

      return doc;
    });
  } catch (error) {
    if (error instanceof DbUniqueConflictError) {
      throw new UserError('A tool secret with the same name already exists');
    }
    throw error;
  }

  if (!updated) {
    throw new UserError('No permission to update this tool secret');
  }

  const [ownerMap, currentClbs] = await Promise.all([
    getOwnerInfoMap({ teamId, tmbIds: [tmbId] }),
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
    currentTmbId: tmbId,
    isShared: currentClbs.length > 0,
    ownerMap,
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

  const deleted = await mongoSessionRun(async (session) => {
    const tx = bridgeClientSessionToDbSession(session, 'main');
    const ok = await secretService.deleteByOwner({ id, teamId, tmbId, tx });
    if (ok) {
      await resourcePermissionRepo.deleteByResource({
        teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: id,
        session
      });
    }
    return ok;
  });

  if (!deleted) {
    throw new UserError('No permission to delete this tool secret');
  }
};
