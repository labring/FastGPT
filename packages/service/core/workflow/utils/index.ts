import { type SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { countPromptTokensBatch } from '../../../common/string/tiktoken/index';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { SystemToolRepo } from '../../app/tool/systemTool/systemTool.repo';
import { jsonSchema2NodeInput, jsonSchema2NodeOutput } from '@fastgpt/global/core/app/jsonschema';
import {
  getSystemToolSetChildId,
  getToolSetChildDescription,
  isDebugToolSource,
  isTeamPluginSource
} from '@fastgpt/global/core/app/tool/utils';
import {
  assertDebugToolSourceAccess,
  assertTeamPluginSourceAccess,
  getRawPluginIdFromSystemToolId
} from '../../plugin/teamPluginPolicy';

/* filter search result */
export const filterSearchResultsByMaxChars = async (
  list: SearchDataResponseItemType[],
  maxTokens: number
) => {
  const results: SearchDataResponseItemType[] = [];
  let totalTokens = 0;
  const itemTokens = await countPromptTokensBatch(
    list.map((item) => item.q + item.a),
    'dataset_recall'
  );

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    totalTokens += itemTokens[i] || 0;
    if (totalTokens > maxTokens + 500) {
      break;
    }
    results.push(item);
    if (totalTokens > maxTokens) {
      break;
    }
  }

  return results.length === 0 ? list.slice(0, 1) : results;
};

/**
 * 把 SystemTool Toolset 替换为 Tool 节点
 */
export async function getSystemToolRunTimeNodeFromSystemToolset({
  toolSetNode,
  teamId,
  tmbId,
  lang
}: {
  toolSetNode: Pick<
    RuntimeNodeItemType,
    'toolConfig' | 'inputs' | 'nodeId' | 'version' | 'metadataLocale'
  >;
  teamId?: string;
  tmbId?: string;
  lang?: localeType;
}): Promise<RuntimeNodeItemType[]> {
  const metadataLocale = toolSetNode.metadataLocale ?? lang ?? 'en';
  const systemToolId = toolSetNode.toolConfig?.systemToolSet?.toolId;
  if (!systemToolId) return [];
  const toolConfigSource = (() => {
    const toolConfigSource = toolSetNode.toolConfig?.systemToolSet?.source;
    if (isDebugToolSource(toolConfigSource)) return toolConfigSource;
    if (isTeamPluginSource(toolConfigSource)) return toolConfigSource;

    return 'system';
  })();
  const systemToolSource = await (async () => {
    if (isDebugToolSource(toolConfigSource)) {
      return assertDebugToolSourceAccess({ tmbId, source: toolConfigSource });
    }
    if (!isTeamPluginSource(toolConfigSource)) return toolConfigSource;
    if (!teamId) return Promise.reject('plugin.team_id_required');

    await assertTeamPluginSourceAccess({
      teamId,
      source: toolConfigSource,
      pluginId: getRawPluginIdFromSystemToolId(systemToolId)
    });

    return toolConfigSource;
  })();
  const selectedTools = toolSetNode.toolConfig?.systemToolSet?.toolList ?? [];
  if (!selectedTools.length) return [];

  const toolsetInputConfig = toolSetNode.inputs.find(
    (item) => item.key === NodeInputKeyEnum.systemInputConfig
  );
  const systemToolRepo = SystemToolRepo.getInstance();
  const tool = await systemToolRepo.getSystemToolDetail({
    pluginId: systemToolId,
    lang: metadataLocale,
    source: systemToolSource,
    version: toolSetNode.version,
    fallbackLatestVersion: true
  });

  if (!tool.children) return [];

  const runtimeVersion = tool.version || toolSetNode.version;
  const childMap = new Map<string, (typeof tool.children)[number]>(
    tool.children.map((child) => [getSystemToolSetChildId(systemToolId, child.id), child])
  );
  tool.children.forEach((child) => {
    childMap.set(child.id, child);
  });

  const nodes = selectedTools.flatMap((selectedTool) => {
    const child = childMap.get(selectedTool.toolId);
    if (!child) return [];

    const pluginId = getSystemToolSetChildId(systemToolId, child.id);
    const localizedChildName = selectPluginText(child.name, metadataLocale);
    const shouldHealLegacyFallbackName =
      !toolSetNode.metadataLocale &&
      Boolean(lang && lang !== 'en') &&
      selectedTool.name === selectPluginText(child.name, 'en');
    const childName = shouldHealLegacyFallbackName
      ? localizedChildName || selectedTool.name
      : selectedTool.name || localizedChildName;
    const childDescription = selectPluginText(child.description, metadataLocale);
    const intro = getToolSetChildDescription(selectedTool.description, childDescription);
    const childInputs = jsonSchema2NodeInput({
      jsonSchema: child.inputSchema,
      schemaType: 'systemTool',
      lang: metadataLocale
    });
    const childOutputs = jsonSchema2NodeOutput({
      jsonSchema: child.outputSchema,
      lang: metadataLocale
    });

    return {
      flowNodeType: FlowNodeTypeEnum.tool,
      avatar: tool.avatar,
      inputs: toolsetInputConfig ? [toolsetInputConfig, ...childInputs] : childInputs,
      outputs: childOutputs,
      name: childName,
      intro,
      metadataLocale,
      nodeId: `${toolSetNode.nodeId}${child.id}`,
      version: runtimeVersion,
      jsonSchema: child.inputSchema,
      toolConfig: {
        systemTool: {
          toolId: pluginId,
          ...(isDebugToolSource(toolConfigSource) || isTeamPluginSource(toolConfigSource)
            ? { source: toolConfigSource }
            : {})
        }
      },
      pluginId
      // BUG: 不知道 catchError 从哪里拿，后续需要优化实现
      // catchError: toolSetNode.
    } satisfies RuntimeNodeItemType;
  });

  return nodes;
}
