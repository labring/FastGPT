import type { CollaboratorIdType } from '../../../support/permission/collaborator';
import { AppToolSourceEnum } from '../../app/tool/constants';
import { parseToolsetToolId, splitToolsetToolPluginId } from '../../app/tool/utils';

const KNOWN_COMBINE_TOOL_PREFIXES = [
  `${AppToolSourceEnum.systemTool}-`,
  `${AppToolSourceEnum.commercial}-`,
  `${AppToolSourceEnum.mcp}-`,
  `${AppToolSourceEnum.http}-`,
  `${AppToolSourceEnum.personal}-`,
  'community-'
] as const;

/** 判断工具 ID 是否已携带已知组合前缀，避免对无前缀的含连字符 ID 误拆分。 */
export const hasCombineToolPrefix = (id: string): boolean =>
  KNOWN_COMBINE_TOOL_PREFIXES.some((prefix) => id.startsWith(prefix));

/**
 * 幂等地将工具 ID 归一化到父级 pluginId（ToolSet 子工具共享父级密钥）。
 * 既支持带前缀的组合 ID（如 `systemTool-bocha-search/web`），也支持已剥离前缀或原始无前缀 ID（如 `bocha-search`）。
 */
export const normalizeToolSecretPluginId = (toolId: string): string => {
  const trimmed = toolId.trim();
  if (!trimmed) return '';
  return hasCombineToolPrefix(trimmed)
    ? parseToolsetToolId(trimmed).parentId
    : splitToolsetToolPluginId(trimmed).parentId;
};

export type ParsedCollaboratorTarget = {
  kind: 'tmbId' | 'groupId' | 'orgId';
  id: string;
  key: string;
  target: CollaboratorIdType;
};

const COLLABORATOR_TARGET_FIELDS = [
  { kind: 'tmbId', prefix: 'tmb', build: (id: string): CollaboratorIdType => ({ tmbId: id }) },
  {
    kind: 'groupId',
    prefix: 'group',
    build: (id: string): CollaboratorIdType => ({ groupId: id })
  },
  { kind: 'orgId', prefix: 'org', build: (id: string): CollaboratorIdType => ({ orgId: id }) }
] as const;

/** 统一解析细粒度协作者目标（成员 / 群组 / 部门），避免在多处重复分支判断。 */
export const parseCollaboratorTarget = (input: {
  tmbId?: string;
  groupId?: string;
  orgId?: string;
}): ParsedCollaboratorTarget | null => {
  for (const field of COLLABORATOR_TARGET_FIELDS) {
    const rawId = input[field.kind];
    if (typeof rawId === 'string' && rawId.length > 0) {
      return {
        kind: field.kind,
        id: rawId,
        key: `${field.prefix}:${rawId}`,
        target: field.build(rawId)
      };
    }
  }
  return null;
};
