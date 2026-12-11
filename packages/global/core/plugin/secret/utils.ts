import type { CollaboratorIdType } from '../../../support/permission/collaborator';
import { AppToolSourceEnum } from '../../app/tool/constants';
import { parseToolsetToolId, splitToolsetToolPluginId } from '../../app/tool/utils';

const SYSTEM_COMBINE_TOOL_PREFIXES = [
  `${AppToolSourceEnum.systemTool}-`,
  `${AppToolSourceEnum.commercial}-`,
  'community-'
] as const;

const KNOWN_COMBINE_TOOL_PREFIXES = [
  ...SYSTEM_COMBINE_TOOL_PREFIXES,
  `${AppToolSourceEnum.mcp}-`,
  `${AppToolSourceEnum.http}-`,
  `${AppToolSourceEnum.personal}-`
] as const;

const NON_SYSTEM_COMBINE_SOURCES: ReadonlySet<string> = new Set([
  AppToolSourceEnum.mcp,
  AppToolSourceEnum.http,
  AppToolSourceEnum.personal
]);

const getCombineToolPrefixesForSource = (source?: string): readonly string[] => {
  const trimmedSource = source?.trim();
  if (!trimmedSource) {
    return KNOWN_COMBINE_TOOL_PREFIXES;
  }
  if (NON_SYSTEM_COMBINE_SOURCES.has(trimmedSource)) {
    return [`${trimmedSource}-`];
  }
  return SYSTEM_COMBINE_TOOL_PREFIXES;
};

/**
 * 判断工具 ID 是否已携带组合前缀。
 * 传入 source 时仅匹配该来源允许的前缀，避免将本身带 `http-` / `mcp-` / `personal-` 的系统插件（如 `http-search`）误判为组合前缀。
 */
export const hasCombineToolPrefix = (id: string, source?: string): boolean =>
  getCombineToolPrefixesForSource(source).some((prefix) => id.startsWith(prefix));

/**
 * 幂等地将工具 ID 归一化到父级 pluginId（ToolSet 子工具共享父级密钥）。
 * 既支持带前缀的组合 ID（如 `systemTool-bocha-search/web`），也支持已剥离前缀或原始无前缀 ID（如 `http-search`）。
 */
export const normalizeToolSecretPluginId = (toolId: string, source?: string): string => {
  const trimmed = toolId.trim();
  if (!trimmed) return '';
  return hasCombineToolPrefix(trimmed, source)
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
