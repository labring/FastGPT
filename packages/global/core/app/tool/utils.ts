import { AppToolSourceEnum } from '../tool/constants';
import { FlowNodeTypeEnum } from '../../workflow/node/constant';
import type { NodeToolConfigReadType, NodeToolConfigType } from '../../workflow/type/node';
import type { SelectedToolItemType } from '../formEdit/type';
import { hashStr } from '../../../common/string/tools';
import type { localeType } from '../../../common/i18n/type';

/**
  Tool id rule:
  - personal: ObjectId(旧版), personal-objectId(新版)
  - commercial: commercial-ObjectId
  - systemtool: systemTool-id
  - mcp toolset: appId
  - mcp tool pluginId: mcp-appId/toolname
  - http toolset: appId
  - http tool pluginId: http-appId/toolname
  (deprecated) community: community-id
*/
export function splitCombineToolId(id: string): {
  source: AppToolSourceEnum | string;
  pluginId: string;
  authAppId?: string;
} {
  const splitRes = id.split('-');
  if (splitRes.length === 1) {
    // app id
    return {
      source: AppToolSourceEnum.personal,
      pluginId: id,
      authAppId: id
    };
  }

  const [source, ...rest] = id.split('-') as [AppToolSourceEnum, string | undefined];
  const toolId = rest.join('-');
  if (!source || !toolId) throw new Error('toolId not found');

  // 兼容4.10.0 之前的插件
  if (source === 'community' || id === 'commercial-dalle3') {
    return {
      source: AppToolSourceEnum.systemTool,
      pluginId: toolId
    };
  }

  if (source === AppToolSourceEnum.systemTool) {
    return {
      source: AppToolSourceEnum.systemTool,
      pluginId: toolId
    };
  }
  if (source === AppToolSourceEnum.commercial) {
    return {
      source: AppToolSourceEnum.commercial,
      pluginId: toolId
    };
  }

  // mcp-appId, mcp-appId/toolname
  if (source === AppToolSourceEnum.mcp) {
    const [parentId] = toolId.split('/');
    return {
      source: AppToolSourceEnum.mcp,
      pluginId: toolId,
      authAppId: parentId
    };
  }
  if (source === AppToolSourceEnum.http) {
    const [parentId] = toolId.split('/');
    return {
      source: AppToolSourceEnum.http,
      pluginId: toolId,
      authAppId: parentId
    };
  }
  if (source === AppToolSourceEnum.personal) {
    return {
      source: AppToolSourceEnum.personal,
      pluginId: toolId,
      authAppId: toolId
    };
  }

  throw new Error('Invalid tool id');
}

/**
 * 预览接口边界专用的无类型 V2 子工具反查解析器（如 `<parentId>/<toolName>` 或 `<parentId>//api/v1/users`）。
 * 独立于 splitCombineToolId，避免资源快照和运行时把子工具误归为父级 personal 应用。
 */
export const parseUntypedV2ChildToolLookupId = (
  appId: string
): { parentId: string; toolName: string } | null => {
  const { parentId, toolName } = splitToolsetToolPluginId(appId);
  return parentId && toolName && !parentId.includes('-') ? { parentId, toolName } : null;
};

/**
 * 判断工具是否允许使用旧版 toolDescription 推断 AI 参数。
 * 该兼容仅覆盖工作流工具和旧系统/商业工具，其他工具继续使用自身 schema annotation。
 */
export const shouldUseLegacyToolDescriptionFallback = ({
  toolId,
  flowNodeType
}: {
  toolId?: string;
  flowNodeType?: FlowNodeTypeEnum;
}) => {
  if (flowNodeType === FlowNodeTypeEnum.pluginModule) return true;
  if (!toolId) return false;

  try {
    const { source } = splitCombineToolId(toolId);
    return source === AppToolSourceEnum.systemTool || source === AppToolSourceEnum.commercial;
  } catch {
    return false;
  }
};

export const isSystemOrCommercialToolId = (toolId?: string) => {
  if (!toolId) return false;

  try {
    const { source } = splitCombineToolId(toolId);
    return source === AppToolSourceEnum.systemTool || source === AppToolSourceEnum.commercial;
  } catch {
    return false;
  }
};

const DebugToolSourcePrefix = 'debug:tmbId:';
const TeamPluginSourcePrefix = 'teamId:';

/** 工具身份由 source 与 id 共同决定，避免系统/团队同名插件互相覆盖。 */
export const getToolIdentityKey = (id?: string, source?: string) =>
  `${source || 'system'}:${id || ''}`;

type ToolConfigIdentityLike = {
  readonly systemTool?: { readonly toolId?: string; readonly source?: string };
  readonly systemToolSet?: { readonly toolId?: string; readonly source?: string };
};

/** 读取 Agent 工具来源，兼容仅在工具配置中保存来源的历史数据。 */
export const getAgentToolSource = ({
  source,
  toolConfig
}: {
  source?: string;
  toolConfig?: ToolConfigIdentityLike;
}) => source ?? toolConfig?.systemTool?.source ?? toolConfig?.systemToolSet?.source;

/** 读取系统工具用于密钥查询的 toolId，兼容 toolConfig 中保存的系统工具 ID 与未水合顶层字段的数据。 */
export const getSystemToolSecretToolId = ({
  pluginId,
  id,
  toolConfig
}: {
  pluginId?: string;
  id?: string;
  toolConfig?: ToolConfigIdentityLike;
}) => toolConfig?.systemTool?.toolId || toolConfig?.systemToolSet?.toolId || pluginId || id;

/**
 * 统一解析系统/商业工具向 SystemToolRepo 请求详情时使用的 source，
 * 确保资源快照提取与 Agent 运行时加载遵循同一身份规则。
 */
export const resolveSystemToolDetailSource = ({
  idSource,
  runtimeSource
}: {
  idSource: AppToolSourceEnum | string;
  runtimeSource?: string;
}): string => {
  if (isDebugToolSource(runtimeSource) || isTeamPluginSource(runtimeSource)) {
    return runtimeSource;
  }
  return idSource === AppToolSourceEnum.commercial ? idSource : 'system';
};

/** 归一化系统工具集的子工具 ID，保留子工具名内部的斜线。 */
export const getSystemToolSetChildId = (toolSetId: string, childId: string) => {
  const prefix = `${toolSetId}/`;
  return childId.startsWith(prefix) ? childId : `${prefix}${childId}`;
};

/** 构造 plugin service 使用的团队隔离 source。 */
export const getTeamPluginSource = (teamId: string) => `${TeamPluginSourcePrefix}${teamId}`;

export function isTeamPluginSource(source?: string): source is string {
  return typeof source === 'string' && source.startsWith(TeamPluginSourcePrefix);
}

export function parseTeamPluginSource(source?: string): { teamId: string } | undefined {
  if (!isTeamPluginSource(source)) return;
  const teamMatch = /^teamId:([^:]+)$/.exec(source);
  if (teamMatch) {
    return {
      teamId: teamMatch[1]
    };
  }
}

export function isDebugToolSource(source?: string): source is string {
  return typeof source === 'string' && source.startsWith(DebugToolSourcePrefix);
}

export function parseDebugToolSource(source?: string): { tmbId: string } | undefined {
  if (!isDebugToolSource(source)) return;
  const tmbMatch = /^debug:tmbId:([^:]+)$/.exec(source);
  if (tmbMatch) {
    return {
      tmbId: tmbMatch[1]
    };
  }
}

export function hasDebugToolInSelectedTools(selectedTools?: SelectedToolItemType[] | null) {
  return selectedTools?.some((tool) => isDebugToolSource(getAgentToolSource(tool))) ?? false;
}

export const getToolRawId = (id: string) => {
  const toolId = splitCombineToolId(id).pluginId;

  // 兼容 toolset
  return toolId.split('/')[0];
};

/**
 * 只用第一个 `/` 分隔工具集与子工具，保留完整的子工具名（含前导斜线）。
 */
export const splitToolsetToolPluginId = (pluginId: string) => {
  const [parentId, ...toolNameParts] = pluginId.split('/');
  return {
    parentId,
    toolName: toolNameParts.join('/')
  };
};

/**
 * 从组合工具 ID 中解析工具集和完整子工具名。
 */
export const parseToolsetToolId = (id: string) => {
  const { pluginId } = splitCombineToolId(id);
  return splitToolsetToolPluginId(pluginId);
};

/**
 * 生成工具名查找候选。优先使用完整 toolName；旧版 appId/toolsetName/toolName
 * 持久化数据在完整名查不到时回退到最后一段。
 */
export const getToolNameCandidates = (toolName?: string) => {
  if (!toolName) return [];

  const candidates = [toolName];
  const lastSegment = toolName.split('/').at(-1);
  if (lastSegment && lastSegment !== toolName) {
    candidates.push(lastSegment);
  }

  return candidates;
};

/** 按候选工具名顺序匹配子工具；exactOnly=true 时仅精确匹配完整工具名。 */
export const findToolByNameCandidates = <T extends { name: string }>({
  tools,
  toolName,
  exactOnly = false
}: {
  tools: T[];
  toolName: string;
  exactOnly?: boolean;
}): T | undefined => {
  const candidates = exactOnly ? [toolName] : getToolNameCandidates(toolName);
  return candidates.map((name) => tools.find((entry) => entry.name === name)).find(Boolean);
};

/** 返回工具集子工具的有效描述；主动保存空字符串时保留空字符串。 */
export const getToolSetChildDescription = (
  savedDescription?: string | null | false | 0,
  definitionDescription = ''
) => (savedDescription === '' ? savedDescription : savedDescription || definitionDescription);

/**
 * 将当前节点保存的子工具描述合并到新模板配置。
 *
 * 系统工具集按归一化后的 `toolId` 匹配（兼容完整 ID 与相对 ID，保留子 ID 内部斜线），
 * MCP/HTTP 工具集用 `name` 匹配；保留用户保存的描述，以便新增工具和历史缺失值继续使用新模板的工具定义描述。
 * 当未显式保存 `savedMetadataLocale` 且模板语言为空或 `'en'` 时，系统工具集子项也会保留已保存的非空名称。
 */
export const mergeToolSetChildDescriptions = ({
  savedToolConfig,
  templateToolConfig,
  savedMetadataLocale,
  templateMetadataLocale
}: {
  savedToolConfig?: NodeToolConfigReadType;
  templateToolConfig?: NodeToolConfigType;
  savedMetadataLocale?: localeType;
  templateMetadataLocale?: localeType;
}) => {
  if (!templateToolConfig) return templateToolConfig;

  const preserveSavedSystemChildName =
    !savedMetadataLocale && (!templateMetadataLocale || templateMetadataLocale === 'en');
  const templateSystemToolSet = templateToolConfig.systemToolSet;

  const mergeToolList = <T extends { description: string; name: string }>({
    templateList,
    savedList,
    getKey,
    preserveSavedName = false
  }: {
    templateList: T[];
    savedList: T[] | undefined;
    getKey: (tool: T) => string;
    preserveSavedName?: boolean;
  }) => {
    const savedToolMap = new Map(savedList?.map((tool) => [getKey(tool), tool]));

    return templateList.map((tool) => {
      const savedTool = savedToolMap.get(getKey(tool));
      const description = getToolSetChildDescription(savedTool?.description, tool.description);
      const name = preserveSavedName ? savedTool?.name || tool.name : tool.name;
      return description === tool.description && name === tool.name
        ? tool
        : { ...tool, description, name };
    });
  };

  return {
    ...templateToolConfig,
    ...(templateSystemToolSet
      ? {
          systemToolSet: {
            ...templateSystemToolSet,
            toolList: mergeToolList({
              templateList: templateSystemToolSet.toolList,
              savedList: savedToolConfig?.systemToolSet?.toolList,
              getKey: (tool) => getSystemToolSetChildId(templateSystemToolSet.toolId, tool.toolId),
              preserveSavedName: preserveSavedSystemChildName
            })
          }
        }
      : {}),
    ...(templateToolConfig.mcpToolSet
      ? {
          mcpToolSet: {
            ...templateToolConfig.mcpToolSet,
            toolList: mergeToolList({
              templateList: templateToolConfig.mcpToolSet.toolList ?? [],
              savedList: savedToolConfig?.mcpToolSet?.toolList,
              getKey: (tool) => tool.name
            })
          }
        }
      : {}),
    ...(templateToolConfig.httpToolSet
      ? {
          httpToolSet: {
            ...templateToolConfig.httpToolSet,
            toolList: mergeToolList({
              templateList: templateToolConfig.httpToolSet.toolList ?? [],
              savedList: savedToolConfig?.httpToolSet?.toolList,
              getKey: (tool) => tool.name
            })
          }
        }
      : {})
  } as NodeToolConfigType;
};

/** 内联 MCP/HTTP 子工具使用远端稳定标识生成模型 function name。 */
const getInlineToolSetChildIdentity = (
  tool: { name: string } | { method: string; path: string }
) => ('method' in tool ? `${tool.method.toUpperCase()}:${tool.path}` : `mcp:${tool.name}`);

export const getInlineToolSetChildNodeId = ({
  toolSetNodeId,
  tool
}: {
  toolSetNodeId: string;
  tool: { name: string } | { method: string; path: string };
}) => {
  return `t${hashStr(`${toolSetNodeId}:${getInlineToolSetChildIdentity(tool)}`).slice(0, 32)}`;
};
