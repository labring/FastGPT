import { omit } from 'lodash-es';
import { migrateToolInputConfig } from '@fastgpt/global/core/app/formEdit/utils';
import { mergeToolSetChildDescriptions } from '@fastgpt/global/core/app/tool/utils';
import type { DeepReadonly, WorkflowNodeData } from '@fastgpt/global/core/workflow/editor/types';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { FlowNodeTemplateType } from '@fastgpt/global/core/workflow/type/node';
import { getColorSchemaByFlowNodeType } from '@fastgpt/web/core/workflow/utils';

export const mergeNodeTemplateWithSystemTool = (
  node: WorkflowNodeData,
  currentSystemToolTemplate?: FlowNodeTemplateType
) => ({
  ...node,
  ...node.pluginData,
  ...(currentSystemToolTemplate
    ? {
        status: currentSystemToolTemplate.status,
        engines: currentSystemToolTemplate.engines,
        compatible: currentSystemToolTemplate.compatible,
        courseUrl: currentSystemToolTemplate.courseUrl,
        readmeUrl:
          node.readmeUrl ??
          node.pluginData?.readmeUrl ??
          currentSystemToolTemplate.readmeUrl,
        userGuide: currentSystemToolTemplate.userGuide,
        diagram: currentSystemToolTemplate.diagram
      }
    : {})
});

const buildUpdatedVersionPluginData = (
  currentPluginData: DeepReadonly<WorkflowNodeData>['pluginData'],
  template: Pick<FlowNodeTemplateType, 'status' | 'engines' | 'compatible'>
): WorkflowNodeData['pluginData'] => {
  const hasMeta =
    currentPluginData !== undefined ||
    template.status !== undefined ||
    template.engines !== undefined ||
    template.compatible !== undefined;
  if (!hasMeta) return undefined;

  const preservedPluginData = currentPluginData
    ? omit(currentPluginData, ['engines', 'compatible'])
    : {};

  return {
    ...preservedPluginData,
    ...(template.status !== undefined ? { status: template.status } : {}),
    ...(template.engines !== undefined ? { engines: template.engines } : {}),
    ...(template.compatible !== undefined ? { compatible: template.compatible } : {})
  };
};

export const buildVersionUpdateNodePatch = ({
  current,
  template,
  savedNode
}: {
  current: DeepReadonly<WorkflowNodeData>;
  template: FlowNodeTemplateType;
  savedNode: Pick<
    WorkflowNodeData,
    'metadataLocale' | 'name' | 'intro' | 'avatar' | 'toolConfig'
  >;
}): Partial<DeepReadonly<WorkflowNodeData>> => {
  const { metadataLocale: templateMetadataLocale, ...templateRest } = template;
  const versionTemplate = {
    ...templateRest,
    ...(savedNode.metadataLocale !== undefined
      ? { metadataLocale: savedNode.metadataLocale }
      : {}),
    colorSchema:
      template.colorSchema ?? getColorSchemaByFlowNodeType(template.flowNodeType),
    name: savedNode.name,
    intro: savedNode.intro,
    avatar: savedNode.avatar,
    toolConfig: mergeToolSetChildDescriptions({
      savedToolConfig: savedNode.toolConfig,
      templateToolConfig: template.toolConfig,
      savedMetadataLocale: savedNode.metadataLocale,
      templateMetadataLocale
    })
  };
  const sourceInputMap = new Map(current.inputs.map((input) => [input.key, input]));
  const nextPluginData = buildUpdatedVersionPluginData(current.pluginData, template);

  // 切换版本 = 用新版本模板整体覆盖节点数据，保留位置、折叠与已配置的工具输入。
  // adapter 没有整节点替换句柄，这里拼出完整 patch 走 updateNode：Runtime 会用当前
  // Node View 覆盖 patch 里的 position/isFolded，教程地址等视图字段及顶层兼容字段也不进文档。
  return omit(
    {
      ...current,
      ...versionTemplate,
      ...(nextPluginData !== undefined ? { pluginData: nextPluginData } : {}),
      inputs: versionTemplate.inputs.map((input) =>
        migrateToolInputConfig({
          input,
          sourceInput: sourceInputMap.get(input.key) as FlowNodeInputItemType | undefined
        })
      )
    },
    ['debugResult', 'searchedText', 'courseUrl', 'readmeUrl', 'userGuide', 'engines', 'compatible']
  ) as Partial<DeepReadonly<WorkflowNodeData>>;
};
