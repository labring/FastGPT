import { injectRepo } from '@fastgpt/dal/db/container';
import { DbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { PluginToolSecretRepoToken } from '@fastgpt/dal/db/repos/pluginToolSecret/repo';
import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { TeamMemberRepoToken } from '@fastgpt/dal/db/repos/teamMember/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isSecretValueConfigured } from '@fastgpt/global/common/secret/utils';
import { jsonSchema2SecretInput } from '@fastgpt/global/core/app/jsonschema';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { SystemToolSecretMaskedValue } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  isDebugToolSource,
  isTeamPluginSource,
  parseDebugToolSource
} from '@fastgpt/global/core/app/tool/utils';
import type { PluginToolSecretCollaboratorTargetType } from '@fastgpt/global/core/plugin/secret/type';
import {
  hasCombineToolPrefix,
  normalizeToolSecretPluginId
} from '@fastgpt/global/core/plugin/secret/utils';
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
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { addAuditLog } from '../../../support/user/audit/util';

/** 构造协作者脱敏目标 ID 摘要，供创建与更新工具密钥审计复用。 */
const buildCollaboratorAuditSummary = (
  clbs: Array<{ tmbId?: string; groupId?: string; orgId?: string }>
) => {
  const tmbList = clbs.flatMap((c) => (c.tmbId ? [c.tmbId] : []));
  const groupList = clbs.flatMap((c) => (c.groupId ? [c.groupId] : []));
  const orgList = clbs.flatMap((c) => (c.orgId ? [c.orgId] : []));
  return {
    ...(tmbList.length > 0 ? { tmbList } : {}),
    ...(groupList.length > 0 ? { groupList } : {}),
    ...(orgList.length > 0 ? { orgList } : {})
  };
};
import { assertCollaboratorMembersNotLeft } from '../../../support/permission/collaboratorGuard';
import {
  getClbsInfo,
  getResourceOwnedClbs,
  getResourceOwnedClbsByResourceIds
} from '../../../support/permission/controller';
import {
  getSharedToolSecretIds,
  isToolSecretOwner
} from '../../../support/permission/toolSecret/auth';
import { withTeamLock } from '../../../support/user/lock';
import { isProVersion } from '../../../common/system/constants';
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
  createToolSecretUserError,
  dedupeCollaboratorTargets,
  evaluateToolSecretValues,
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

export type CanInspectSelectedSecretFn = (params: {
  secretId: string;
  pluginId: string;
  source: string;
}) => Promise<boolean>;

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
    throw createToolSecretUserError({
      message: 'No permission to access debug tool secrets of another member',
      displayKey: i18nT('app:tool_secret_error_debug_no_permission')
    });
  }
};

const loadToolSecretInputList = async ({
  toolId,
  isRawPluginId = false,
  source,
  version,
  ignoreError = false
}: {
  toolId: string;
  /** 为 true 时表示传入的已经是剥离组合前缀后的数据库 pluginId，无条件补全商业版/系统工具前缀。 */
  isRawPluginId?: boolean;
  source?: string;
  version?: string;
  ignoreError?: boolean;
}): Promise<InputConfigType[] | undefined> => {
  try {
    const trimmedToolId = toolId.trim();
    const normalizedSource = normalizeToolSecretSource(source);
    const prefixedPluginId =
      normalizedSource === AppToolSourceEnum.commercial
        ? `${AppToolSourceEnum.commercial}-${trimmedToolId}`
        : SystemToolCodec.getDBPluginId(trimmedToolId);
    const lookupPluginId =
      !isRawPluginId && hasCombineToolPrefix(trimmedToolId, normalizedSource)
        ? trimmedToolId
        : prefixedPluginId;
    const toolDetail = await SystemToolRepo.getInstance().getSystemToolDetail({
      pluginId: lookupPluginId,
      source: normalizedSource,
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
}): { encrypted: Record<string, unknown>; rotatedSecret: boolean } => {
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
    throw createToolSecretUserError({
      message: `Missing required secret fields: ${missingRequiredKeys.join(', ')}`,
      displayKey: i18nT('app:tool_secret_error_missing_fields'),
      params: { fields: missingRequiredKeys.join(', ') }
    });
  }

  // 复用同一组 secretKeys 与解密结果计算轮换标记，避免与加密校验规则分叉。
  let rotatedSecret = false;
  if (existingSecretsVal !== undefined) {
    const prevDecrypted = decryptSystemToolSecrets(existingSecretsVal) ?? {};
    const nextDecrypted = decrypted ?? {};
    rotatedSecret = Array.from(secretKeys).some((key) => prevDecrypted[key] !== nextDecrypted[key]);
  }

  return { encrypted, rotatedSecret };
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
  loadTeamMemberMap = getTeamMemberMap
}: {
  teamId: string;
  tmbId: string;
  toolId: string;
  source?: string;
  version?: string;
  selectedSecretId?: string;
  /** 当 selectedSecretId 不在当前成员可见列表时，校验调用方是否因应用绑定而有权查看其脱敏状态。 */
  canInspectSelectedSecret?: CanInspectSelectedSecretFn;
  secretService?: PluginToolSecretService;
  loadTeamMemberMap?: LoadTeamMemberMapFn;
}): Promise<ListPluginToolSecretsResponseType> => {
  await assertSecretToolSourceAccess({ teamId, tmbId, toolId, source });

  const normalizedSource = normalizeToolSecretSource(source);
  const normalizedPluginId = normalizeToolSecretPluginId(toolId, normalizedSource);
  const proVersion = isProVersion();

  const [sharedSecretIds, inputList] = await Promise.all([
    proVersion ? getSharedToolSecretIds({ teamId, tmbId }) : Promise.resolve([]),
    loadToolSecretInputList({ toolId, source: normalizedSource, version, ignoreError: true })
  ]);

  const secrets = await secretService.listAccessibleByTool({
    teamId,
    tmbId,
    sharedSecretIds,
    source: normalizedSource,
    pluginId: normalizedPluginId
  });

  const normalizedSelectedSecretId = selectedSecretId
    ? normalizeEntityId(selectedSecretId.trim())
    : undefined;

  const selectedSecret: PluginToolSecretDomainDTO | null = await (async () => {
    if (!normalizedSelectedSecretId) return null;

    const matchedInList = secrets.find((item) => item._id === normalizedSelectedSecretId);
    if (matchedInList) return matchedInList;

    const allowed = canInspectSelectedSecret
      ? await canInspectSelectedSecret({
          secretId: normalizedSelectedSecretId,
          pluginId: normalizedPluginId,
          source: normalizedSource
        })
      : false;
    if (!allowed) return null;

    const found = await secretService.findById({ id: normalizedSelectedSecretId, teamId });
    return found && found.pluginId === normalizedPluginId && found.source === normalizedSource
      ? found
      : null;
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
    proVersion
      ? getResourceOwnedClbsByResourceIds({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceIds: allResourceIds
        })
      : Promise.resolve([]),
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
    throw createToolSecretUserError({
      message: 'No permission to access this tool secret',
      displayKey: i18nT('app:tool_secret_error_no_access_permission')
    });
  }

  const proVersion = isProVersion();
  const [inputList, rawClbs] = await Promise.all([
    loadToolSecretInputList({
      toolId: secret.pluginId,
      isRawPluginId: true,
      source: secret.source,
      version,
      ignoreError: true
    }),
    proVersion
      ? getResourceOwnedClbs({
          teamId,
          resourceType: PerResourceTypeEnum.toolSecret,
          resourceId: secret._id
        })
      : Promise.resolve([])
  ]);

  const clbDetails =
    rawClbs.length > 0
      ? await getClbsInfo({
          clbs: rawClbs,
          teamId
        })
      : [];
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
  const normalizedPluginId = normalizeToolSecretPluginId(toolId, normalizedSource);
  const inputList = await loadToolSecretInputList({
    toolId,
    source: normalizedSource,
    version
  });
  const { encrypted: encryptedSecretsVal } = encryptAndValidateSecretValues({
    secretsVal,
    inputList
  });

  // 开源版不开放团队协作者共享：即使入参传了 collaborators，也强制收口为空列表。
  const dedupedClbs = isProVersion()
    ? dedupeCollaboratorTargets({
        collaborators,
        ownerTmbId: tmbId
      })
    : [];

  const hasPersonalCollaboratorWrite = dedupedClbs.some((clb) => Boolean(clb.tmbId));
  const created = await (async (): Promise<PluginToolSecretDomainDTO> => {
    const runCreateTx = async (lock?: RedisLeaseContext) =>
      runInTransaction(
        async (tx) => {
          const doc = await secretService.create({
            data: {
              teamId,
              tmbId,
              pluginId: normalizedPluginId,
              source: normalizedSource,
              name,
              description,
              secretsVal: encryptedSecretsVal
            },
            tx
          });

          if (dedupedClbs.length > 0) {
            if (hasPersonalCollaboratorWrite) {
              await assertCollaboratorMembersNotLeft({
                teamId,
                tmbIds: dedupedClbs.map((clb) => clb.tmbId),
                tx
              });
            }
            await injectRepo(ResourcePermissionRepoToken).replaceResource({
              teamId,
              resourceType: PerResourceTypeEnum.toolSecret,
              resourceId: doc._id,
              collaborators: dedupedClbs,
              tx
            });
          }

          lock?.assertValid();
          return doc;
        },
        {
          repos: hasPersonalCollaboratorWrite
            ? [PluginToolSecretRepoToken, ResourcePermissionRepoToken, TeamMemberRepoToken]
            : [PluginToolSecretRepoToken, ResourcePermissionRepoToken]
        }
      );

    try {
      return hasPersonalCollaboratorWrite
        ? await withTeamLock({ teamId, waitTimeoutMs: 5000, conflictAsHttp409: true }, (lock) =>
            runCreateTx(lock)
          )
        : await runCreateTx();
    } catch (error) {
      if (error instanceof DbUniqueConflictError) {
        throw createToolSecretUserError({
          message: 'A tool secret with the same name already exists',
          displayKey: i18nT('app:tool_secret_error_duplicate_name')
        });
      }
      throw error;
    }
  })();

  // 事务提交后、补充展示信息前记录审计，避免事务重试重复写日志且不记录任何凭据值。
  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.CREATE_TOOL_SECRET,
    params: {
      secretId: created._id,
      secretName: created.name,
      pluginId: created.pluginId,
      source: created.source,
      sharedCount: dedupedClbs.length,
      ...buildCollaboratorAuditSummary(dedupedClbs)
    }
  });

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
    throw createToolSecretUserError({
      message: 'No permission to update this tool secret',
      displayKey: i18nT('app:tool_secret_error_no_update_permission')
    });
  }

  const inputList = await loadToolSecretInputList({
    toolId: existing.pluginId,
    isRawPluginId: true,
    source: existing.source,
    version,
    ignoreError: secretsVal === undefined
  });

  const proVersion = isProVersion();
  // 开源版不开放团队协作者共享：跳过协作者记录读写，仅保留并更新密钥本体。
  const dedupedClbs =
    proVersion && collaborators !== undefined
      ? dedupeCollaboratorTargets({ collaborators, ownerTmbId: tmbId })
      : undefined;

  const hasPersonalCollaboratorWrite =
    dedupedClbs !== undefined && dedupedClbs.some((clb) => Boolean(clb.tmbId));
  const updateResult = await (async (): Promise<{
    doc: PluginToolSecretDomainDTO;
    rotatedSecret: boolean;
  } | null> => {
    const runUpdateTx = async (lock?: RedisLeaseContext) =>
      runInTransaction(
        async (tx) => {
          // 事务内重读最新密文，避免并发部分更新时按事务前旧快照合并占位符覆盖先提交字段。
          const current = await secretService.findById({ id, teamId, tx });
          if (!current || !isToolSecretOwner({ secret: current, teamId, tmbId })) {
            return null;
          }

          const secretUpdate =
            secretsVal !== undefined
              ? encryptAndValidateSecretValues({
                  secretsVal,
                  existingSecretsVal: current.secretsVal,
                  inputList
                })
              : undefined;
          const nextEncryptedSecretsVal = secretUpdate?.encrypted;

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
            if (hasPersonalCollaboratorWrite) {
              await assertCollaboratorMembersNotLeft({
                teamId,
                tmbIds: dedupedClbs.map((clb) => clb.tmbId),
                tx
              });
            }
            await injectRepo(ResourcePermissionRepoToken).replaceResource({
              teamId,
              resourceType: PerResourceTypeEnum.toolSecret,
              resourceId: id,
              collaborators: dedupedClbs,
              tx
            });
          }

          lock?.assertValid();
          return { doc, rotatedSecret: secretUpdate?.rotatedSecret ?? false };
        },
        {
          repos: hasPersonalCollaboratorWrite
            ? [PluginToolSecretRepoToken, ResourcePermissionRepoToken, TeamMemberRepoToken]
            : [PluginToolSecretRepoToken, ResourcePermissionRepoToken]
        }
      );

    try {
      return hasPersonalCollaboratorWrite
        ? await withTeamLock({ teamId, waitTimeoutMs: 5000, conflictAsHttp409: true }, (lock) =>
            runUpdateTx(lock)
          )
        : await runUpdateTx();
    } catch (error) {
      if (error instanceof DbUniqueConflictError) {
        throw createToolSecretUserError({
          message: 'A tool secret with the same name already exists',
          displayKey: i18nT('app:tool_secret_error_duplicate_name')
        });
      }
      throw error;
    }
  })();

  if (!updateResult) {
    throw createToolSecretUserError({
      message: 'No permission to update this tool secret',
      displayKey: i18nT('app:tool_secret_error_no_update_permission')
    });
  }

  const { doc: updated, rotatedSecret } = updateResult;
  const updatedClbAudit =
    dedupedClbs !== undefined
      ? {
          sharedCount: dedupedClbs.length,
          ...buildCollaboratorAuditSummary(dedupedClbs)
        }
      : {};
  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.UPDATE_TOOL_SECRET,
    params: {
      secretId: updated._id,
      secretName: updated.name,
      pluginId: updated.pluginId,
      source: updated.source,
      rotatedSecret,
      collaboratorsUpdated: dedupedClbs !== undefined,
      ...updatedClbAudit
    }
  });

  const [ownerMap, currentClbs] = await Promise.all([
    getOwnerInfoMap({ teamId, tmbIds: [tmbId], loadTeamMemberMap }),
    !proVersion
      ? Promise.resolve([])
      : dedupedClbs === undefined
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
  const deleted = await runInTransaction(
    async (tx) => {
      // 事务内读取被删除记录的最新快照，避免并发改名后审计记录旧名称。
      const current = await secretService.findById({ id, teamId, tx });
      if (!current || !isToolSecretOwner({ secret: current, teamId, tmbId })) {
        return null;
      }
      const ok = await secretService.deleteByOwner({ id, teamId, tmbId, tx });
      if (!ok) {
        return null;
      }
      await injectRepo(ResourcePermissionRepoToken).deleteByResource({
        teamId,
        resourceType: PerResourceTypeEnum.toolSecret,
        resourceId: id,
        tx
      });
      return current;
    },
    { repos: [PluginToolSecretRepoToken, ResourcePermissionRepoToken] }
  );

  if (!deleted) {
    throw createToolSecretUserError({
      message: 'No permission to delete this tool secret',
      displayKey: i18nT('app:tool_secret_error_no_delete_permission')
    });
  }

  addAuditLog({
    tmbId,
    teamId,
    event: AuditEventEnum.DELETE_TOOL_SECRET,
    params: {
      secretId: deleted._id,
      secretName: deleted.name,
      pluginId: deleted.pluginId,
      source: deleted.source
    }
  });
};
