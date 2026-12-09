import type { PluginToolSecretDomainDTO } from '@fastgpt/dal/db/repos/pluginToolSecret/repo.type';
import { inputTypeValueTypeMap } from '@fastgpt/global/common/workflow/input';
import { parseToolsetToolId } from '@fastgpt/global/core/app/tool/utils';
import type { PluginToolSecretCollaboratorTargetType } from '@fastgpt/global/core/plugin/secret/type';
import { parseCollaboratorTarget } from '@fastgpt/global/core/plugin/secret/utils';
import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import type { InputConfigType } from '@fastgpt/global/core/workflow/type/io';
import type {
  PluginToolSecretListItemType,
  PluginToolSecretOwnerType
} from '@fastgpt/global/openapi/core/plugin/team/secret/api';
import type { CollaboratorItemType } from '@fastgpt/global/support/permission/collaborator';
import { ReadRoleVal } from '@fastgpt/global/support/permission/constant';

/** 归一化工具 ID 到父级 pluginId（ToolSet 子工具共享父级密钥）。 */
export const normalizeToolSecretPluginId = (toolId: string): string =>
  parseToolsetToolId(toolId.trim()).parentId;

/** 归一化工具来源，默认 system。 */
export const normalizeToolSecretSource = (source?: string): string => {
  const trimmed = source?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : 'system';
};

const isConfiguredToolSecretFieldValue = (value: unknown): boolean =>
  value !== undefined && value !== null && value !== '';

/**
 * 按目标工具版本的 secretSchema（inputList）过滤并校验解密后的密钥值：
 * 1. 仅保留 inputList 中声明的字段，自动忽略旧版本残留/多余字段；
 * 2. 必填项缺失有效值（undefined/null/''）时记录到 missingRequiredKeys（0 与 false 为有效值）；
 * 3. 按字段 inputType 格式化输出值，与手工临时密钥解析保持一致。
 */
export const evaluateToolSecretValues = ({
  decryptedValues,
  inputList
}: {
  decryptedValues?: Record<string, unknown>;
  inputList?: InputConfigType[];
}): {
  available: boolean;
  missingRequiredKeys: string[];
  filteredValues: Record<string, unknown>;
} => {
  if (!inputList || inputList.length === 0) {
    return {
      available: true,
      missingRequiredKeys: [],
      filteredValues: {}
    };
  }

  const missingRequiredKeys: string[] = [];
  const filteredValues: Record<string, unknown> = {};

  for (const input of inputList) {
    const rawValue = decryptedValues?.[input.key];
    if (!isConfiguredToolSecretFieldValue(rawValue)) {
      if (input.required === true) {
        missingRequiredKeys.push(input.key);
      }
      continue;
    }

    if (typeof rawValue === 'object') {
      throw new Error(`System tool secret field ${input.key} must resolve to a scalar`);
    }

    const valueType = inputTypeValueTypeMap[input.inputType];
    const valueForFormatting =
      input.inputType === 'switch' && (rawValue === 'true' || rawValue === 'false')
        ? rawValue === 'true'
        : rawValue;

    filteredValues[input.key] = valueTypeFormat({ value: valueForFormatting, valueType });
  }

  return {
    available: missingRequiredKeys.length === 0,
    missingRequiredKeys,
    filteredValues
  };
};

/** 归一化并去重细粒度协作者目标，过滤创建者本人并统一授予使用权（ReadRoleVal）。 */
export const dedupeCollaboratorTargets = ({
  collaborators,
  ownerTmbId
}: {
  collaborators: readonly PluginToolSecretCollaboratorTargetType[];
  ownerTmbId: string;
}): CollaboratorItemType[] => {
  const seen = new Set<string>();
  const result: CollaboratorItemType[] = [];

  for (const rawTarget of collaborators) {
    const parsed = parseCollaboratorTarget(rawTarget);
    if (!parsed) continue;
    if (parsed.kind === 'tmbId' && parsed.id === ownerTmbId) {
      continue;
    }
    if (seen.has(parsed.key)) continue;
    seen.add(parsed.key);

    result.push({ ...parsed.target, permission: ReadRoleVal });
  }

  return result;
};

/** 从成员映射中提取展示用的创建者信息，缺失时兜底为 Unknown。 */
export const resolveOwnerInfo = (
  tmbId: string,
  ownerMap: Map<string, PluginToolSecretOwnerType>
): PluginToolSecretOwnerType =>
  ownerMap.get(tmbId) ?? {
    tmbId,
    name: 'Unknown'
  };

/** 将密钥领域实体投影为列表展示 DTO（不含密文，按当前版本评估必填项完整性）。 */
export const toSecretListItem = ({
  secret,
  isOwner,
  isShared,
  ownerMap,
  decryptedValues,
  inputList
}: {
  secret: PluginToolSecretDomainDTO;
  isOwner: boolean;
  isShared: boolean;
  ownerMap: Map<string, PluginToolSecretOwnerType>;
  decryptedValues?: Record<string, unknown>;
  inputList?: InputConfigType[];
}): PluginToolSecretListItemType => {
  const { available, missingRequiredKeys } = evaluateToolSecretValues({
    decryptedValues,
    inputList
  });

  return {
    id: secret._id,
    name: secret.name,
    ...(secret.description !== undefined ? { description: secret.description } : {}),
    isShared,
    isOwner,
    owner: resolveOwnerInfo(secret.tmbId, ownerMap),
    available,
    missingRequiredKeys,
    createTime: secret.createTime.toISOString(),
    updateTime: secret.updateTime.toISOString()
  };
};
