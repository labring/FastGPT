import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import {
  parseI18nString,
  selectPluginText,
  selectReadmeUrl
} from '@fastgpt/global/common/i18n/utils';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { AppFolderTypeList, AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { initToolInputsTypeByDefaultMode } from '@fastgpt/global/core/app/formEdit/utils';
import {
  jsonSchema2NodeInput,
  jsonSchema2NodeOutput,
  jsonSchema2SecretInput
} from '@fastgpt/global/core/app/jsonschema';
import { AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import { getHTTPToolRuntimeNode } from '@fastgpt/global/core/app/tool/httpTool/utils';
import { getMCPToolRuntimeNode } from '@fastgpt/global/core/app/tool/mcpTool/utils';
import {
  findToolByNameCandidates,
  isDebugToolSource,
  isTeamPluginSource,
  parseUntypedV2ChildToolLookupId,
  splitCombineToolId,
  splitToolsetToolPluginId
} from '@fastgpt/global/core/app/tool/utils';
import {
  FlowNodeTemplateTypeEnum,
  NodeInputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { Output_Template_Error_Message } from '@fastgpt/global/core/workflow/template/output';
import {
  type FlowNodeInputItemType,
  type FlowNodeOutputItemType,
  ToolReferenceNodeInputTypeSchema
} from '@fastgpt/global/core/workflow/type/io';
import {
  FlowNodeTemplateTypeSchema,
  type FlowNodeTemplateType,
  type NodeToolConfigType
} from '@fastgpt/global/core/workflow/type/node';
import {
  pluginData2FlowNodeIO,
  toolSetData2FlowNodeIO,
  toolData2FlowNodeIO,
  appData2FlowNodeIO
} from '@fastgpt/global/common/app/workflow';
import { projectExternalVariableInput } from '@fastgpt/global/common/workflow/input';
import { isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import { AppRepoToken } from '@fastgpt/dal/db/repos/app/repo';
import { getHTTPToolList } from '../../http';
import { getMCPChildren } from '../../mcp';
import { getAppVersionById, checkIsLatestVersion } from '../../version/controller';
import { SystemToolRepo } from '../systemTool/systemTool.repo';
import type {
  WorkflowTemplateBasicType,
  WorkflowTemplateType
} from '@fastgpt/global/core/workflow/type';
import type { PluginStatusType } from '@fastgpt/global/core/plugin/type';
import type { UserTagsType } from '@fastgpt/global/support/user/type';
import {
  assertDebugToolSourceAccess,
  assertTeamPluginSourceAccess,
  getRawPluginIdFromSystemToolId,
  normalizeTeamPluginStatus
} from '../../../plugin/teamPluginPolicy';
import { stripClientPreviewSecrets } from '../secretConfig';

type AppToolType = WorkflowTemplateType & {
  type?: AppTypeEnum;
  status?: PluginStatusType;
  // FastGPT-plugin tool
  inputs?: FlowNodeInputItemType[];
  outputs?: FlowNodeOutputItemType[];

  // Admin workflow tool
  associatedPluginId?: string;
  userGuide?: string;
  readmeUrl?: string;

  // commercial plugin config
  originCost?: number; // n points/one time
  currentCost?: number;
  systemKeyCost?: number;
  hasTokenFee?: boolean;
  pluginOrder?: number;

  tags?: string[] | null;
  isOfficial?: boolean;

  // Admin config
  inputList?: FlowNodeInputItemType['inputList'];
  inputListVal?: Record<string, any>;
  hasSystemSecret?: boolean;

  // User tag filtering
  hideTags?: UserTagsType[] | null;
  promoteTags?: UserTagsType[] | null;

  /** @deprecated */
  isActive?: boolean; //use tags instead
  /** @deprecated */
  templateType?: string;
} & {
  teamId?: string;
  tmbId?: string;
  workflow?: WorkflowTemplateBasicType;
  versionLabel?: string; // Auto computed
  isLatestVersion?: boolean; // Auto computed
};

/**
 * 构建返回给客户端的系统工具预览节点。
 */
export async function getClientSystemToolPreviewNode({
  pluginId,
  versionId,
  getLatestVersion,
  lang = 'en',
  source: toolSource = 'system',
  teamId,
  tmbId
}: {
  pluginId: string;
  versionId?: string;
  getLatestVersion?: boolean;
  lang?: localeType;
  source?: string;
  teamId?: string;
  tmbId?: string;
}): Promise<FlowNodeTemplateType> {
  const systemToolRepo = SystemToolRepo.getInstance();
  const runtimeSource = await (async () => {
    if (isDebugToolSource(toolSource)) {
      return assertDebugToolSourceAccess({ tmbId, source: toolSource });
    }
    if (!isTeamPluginSource(toolSource)) return toolSource;
    if (!teamId) return Promise.reject('plugin.team_id_required');

    await assertTeamPluginSourceAccess({
      teamId,
      source: toolSource,
      pluginId: getRawPluginIdFromSystemToolId(pluginId)
    });

    return toolSource;
  })();
  const toolDetail = await systemToolRepo.getSystemToolDetail({
    pluginId,
    version: versionId || undefined,
    lang,
    source: runtimeSource
  });
  const shouldReturnVersion = versionId ? true : versionId === undefined && getLatestVersion;
  const secrets = jsonSchema2SecretInput({ jsonSchema: toolDetail.secretSchema, lang });
  const schemaInputs = jsonSchema2NodeInput({
    jsonSchema: toolDetail.inputSchema,
    schemaType: 'systemTool',
    lang
  });
  const schemaOutputs = jsonSchema2NodeOutput({ jsonSchema: toolDetail.outputSchema, lang });
  const isWorkflowTool = !!toolDetail.associatedPluginId;

  const inputs = [
    ...(secrets?.length
      ? [
          {
            key: NodeInputKeyEnum.systemInputConfig,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.hidden],
            inputList: secrets
          }
        ]
      : []),
    ...(isWorkflowTool ? schemaInputs.map(projectExternalVariableInput) : schemaInputs)
  ];
  const toolConfigSource =
    isDebugToolSource(toolSource) || isTeamPluginSource(toolSource) ? toolSource : undefined;
  const displayStatus = isTeamPluginSource(toolSource)
    ? normalizeTeamPluginStatus(toolDetail.status)
    : toolDetail.status;

  return {
    id: getNanoid(),
    pluginId: pluginId,
    source: toolConfigSource,
    flowNodeType: isWorkflowTool
      ? FlowNodeTypeEnum.pluginModule
      : toolDetail.isToolSet
        ? FlowNodeTypeEnum.toolSet
        : FlowNodeTypeEnum.tool,
    avatar: toolDetail.avatar,
    name: selectPluginText(toolDetail.name, lang),
    intro: selectPluginText(toolDetail.intro, lang),
    metadataLocale: lang,
    courseUrl: toolDetail.courseUrl,
    readmeUrl: selectReadmeUrl(toolDetail, lang),
    userGuide: toolDetail.userGuide ?? undefined,
    showStatus: true,
    isTool: true,
    catchError: false,

    version: shouldReturnVersion ? toolDetail.version : '',
    versionLabel: shouldReturnVersion ? (toolDetail.versionLabel ?? toolDetail.version) : undefined,
    isLatestVersion: toolDetail.isLatestVersion,
    showSourceHandle: true,
    showTargetHandle: true,

    currentCost: toolDetail.currentCost,
    systemKeyCost: toolDetail.systemKeyCost,
    hasTokenFee: toolDetail.hasTokenFee,
    hasSystemSecret: toolDetail.hasSystemSecret,
    isFolder: !isWorkflowTool && toolDetail.isToolSet,
    status: displayStatus,
    // 工具预览是首次加入工作流/Agent，使用 schema 声明的默认输入方式。
    // 与普通工作流工具保持一致的 userChatInput 处理，避免该入参被固化为手动输入而误显示引用数组。
    inputs: initToolInputsTypeByDefaultMode(inputs, {
      forceDefaultMode: true,
      allowUserChatInputAgentGenerated: true
    }),

    outputs: schemaOutputs
      ? schemaOutputs.some((item) => item.type === FlowNodeOutputTypeEnum.error)
        ? schemaOutputs
        : [...schemaOutputs, Output_Template_Error_Message]
      : [],

    ...(isWorkflowTool
      ? {}
      : {
          toolConfig: {
            ...(toolDetail.isToolSet
              ? {
                  systemToolSet: {
                    toolId: pluginId,
                    ...(toolConfigSource ? { source: toolConfigSource } : {}),
                    toolList:
                      toolDetail.children?.map((child) => ({
                        description: selectPluginText(child.description, lang),
                        name: selectPluginText(child.name, lang),
                        toolId: child.id
                      })) ?? []
                  }
                }
              : {
                  systemTool: {
                    toolId: pluginId,
                    ...(toolConfigSource ? { source: toolConfigSource } : {})
                  }
                })
          }
        })
  } satisfies FlowNodeTemplateType;
}

/**
 * 构建返回给客户端的工具预览节点。
 *
 * 该结果只用于前端 UI 展示、工具选择和插入画布。运行时 JSON Schema
 * 在服务端内部用于转换节点 IO，不返回给客户端预览数据。
 */
export async function getClientToolPreviewNode({
  appId,
  versionId,
  getLatestVersion,
  lang = 'en',
  source: toolSource = 'system',
  teamId,
  tmbId
}: {
  appId: string;
  versionId?: string;
  getLatestVersion?: boolean;
  lang?: localeType;
  source?: string;
  teamId?: string;
  tmbId?: string;
}): Promise<FlowNodeTemplateType> {
  const untypedChildLookup = parseUntypedV2ChildToolLookupId(appId);
  const { source: idSource, pluginId } = untypedChildLookup
    ? { source: AppToolSourceEnum.personal, pluginId: appId }
    : splitCombineToolId(appId);

  const data = await (async () => {
    if (idSource === AppToolSourceEnum.systemTool || idSource === AppToolSourceEnum.commercial) {
      return getClientSystemToolPreviewNode({
        pluginId: appId,
        versionId,
        getLatestVersion,
        lang,
        source: toolSource,
        teamId,
        tmbId
      });
    }

    if (isDebugToolSource(toolSource)) {
      await assertDebugToolSourceAccess({ tmbId, source: toolSource });
    }

    // 存在 app 里面的插件的情况
    const app: AppToolType = await (async () => {
      const isTypedPrefix =
        idSource === AppToolSourceEnum.mcp || idSource === AppToolSourceEnum.http;
      const isChildToolsetLookup = isTypedPrefix || Boolean(untypedChildLookup);

      if (isChildToolsetLookup) {
        const { parentId, toolName } = untypedChildLookup ?? splitToolsetToolPluginId(pluginId);
        const appRepo = injectRepo(AppRepoToken);
        const item = isTypedPrefix
          ? await appRepo.findById({ id: parentId })
          : await appRepo.findActiveById({ id: parentId });
        if (!item) return Promise.reject(PluginErrEnum.unExist);

        const childKind =
          idSource === AppToolSourceEnum.mcp ||
          (!isTypedPrefix && item.type === AppTypeEnum.mcpToolSet)
            ? AppToolSourceEnum.mcp
            : idSource === AppToolSourceEnum.http ||
                (!isTypedPrefix && item.type === AppTypeEnum.httpToolSet)
              ? AppToolSourceEnum.http
              : undefined;
        if (!childKind) return Promise.reject(PluginErrEnum.unExist);

        // 无类型 V2 反查严格按完整工具名匹配；带类型前缀的旧 mcp-/http- 保留主干历史三段式候选兼容（v4.14.8）。
        const { toolName: matchedName, runtimeNode } = await (async () => {
          if (childKind === AppToolSourceEnum.mcp) {
            const tool = findToolByNameCandidates({
              tools: await getMCPChildren(item),
              toolName,
              exactOnly: !isTypedPrefix
            });
            if (!tool) return Promise.reject(PluginErrEnum.unExist);
            return {
              toolName: tool.name,
              runtimeNode: getMCPToolRuntimeNode({
                nodeId: getNanoid(6),
                toolSetId: item._id,
                toolsetName: item.name,
                avatar: item.avatar,
                tool: {
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                  name: tool.name
                }
              })
            };
          }

          const tool = findToolByNameCandidates({
            tools: await getHTTPToolList(item),
            toolName,
            exactOnly: !isTypedPrefix
          });
          if (!tool) return Promise.reject(PluginErrEnum.unExist);
          return {
            toolName: tool.name,
            runtimeNode: getHTTPToolRuntimeNode({
              nodeId: getNanoid(6),
              toolSetId: item._id,
              toolsetName: item.name,
              avatar: item.avatar,
              tool: {
                description: tool.description,
                inputSchema: tool.inputSchema,
                outputSchema: tool.outputSchema,
                name: tool.name
              }
            })
          };
        })();

        return {
          avatar: item.avatar,
          id: isTypedPrefix ? appId : `${childKind}-${String(item._id)}/${matchedName}`,
          name: matchedName,
          templateType: FlowNodeTemplateTypeEnum.tools,
          workflow: {
            nodes: [runtimeNode],
            edges: []
          },
          version: '',
          isLatestVersion: true
        };
      }

      // App / Mcp toolset / Http toolset
      if (idSource === AppToolSourceEnum.personal) {
        const item = await injectRepo(AppRepoToken).findActiveById({ id: pluginId });
        if (!item) return Promise.reject(PluginErrEnum.unExist);
        if (AppFolderTypeList.includes(item.type)) return Promise.reject(PluginErrEnum.unExist);

        const isToolSetApp =
          item.type === AppTypeEnum.mcpToolSet || item.type === AppTypeEnum.httpToolSet;
        const version = await getAppVersionById({
          appId: pluginId,
          versionId: versionId || undefined,
          app: item
        });

        const isLatest =
          !isToolSetApp && version.versionId && isValidEntityId(version.versionId)
            ? await checkIsLatestVersion({
                appId: pluginId,
                versionId: version.versionId
              })
            : true;

        const shouldReturnVersion =
          !isToolSetApp && (versionId ? true : versionId === undefined && getLatestVersion);

        return {
          id: String(item._id),
          teamId: String(item.teamId),
          type: item.type,
          name: item.name,
          avatar: item.avatar,
          intro: item.intro,
          showStatus: true,
          workflow: {
            nodes: version.nodes,
            edges: version.edges,
            chatConfig: version.chatConfig
          },
          templateType: FlowNodeTemplateTypeEnum.teamApp,

          version: shouldReturnVersion ? (version.versionId ?? '') : '',
          versionLabel: shouldReturnVersion ? version.versionName : undefined,
          isLatestVersion: isLatest,

          originCost: 0,
          currentCost: 0,
          hasTokenFee: false,
          pluginOrder: 0
        };
      }
      // System Tools/ Commercial system tools
      else {
        return Promise.reject('unknown tool source');
      }
    })();

    const { flowNodeType, nodeIOConfig } = await (async (): Promise<{
      flowNodeType: FlowNodeTypeEnum;
      nodeIOConfig: {
        inputs: FlowNodeInputItemType[];
        outputs: FlowNodeOutputItemType[];
        toolConfig?: NodeToolConfigType;
        showSourceHandle?: boolean;
        showTargetHandle?: boolean;
      };
    }> => {
      // Plugin workflow
      if (!!app.workflow.nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.pluginInput)) {
        // plugin app
        const nodeIOConfig = pluginData2FlowNodeIO({ nodes: app.workflow.nodes });

        return {
          flowNodeType: FlowNodeTypeEnum.pluginModule,
          nodeIOConfig
        };
      }

      // Mcp
      if (
        !!app.workflow.nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.toolSet) &&
        app.workflow.nodes.length === 1
      ) {
        // mcp tools
        return {
          flowNodeType: FlowNodeTypeEnum.toolSet,
          nodeIOConfig: toolSetData2FlowNodeIO({ nodes: app.workflow.nodes, toolSetId: app.id })
        };
      }

      if (
        !!app.workflow.nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.tool) &&
        app.workflow.nodes.length === 1
      ) {
        return {
          flowNodeType: FlowNodeTypeEnum.tool,
          nodeIOConfig: toolData2FlowNodeIO({ nodes: app.workflow.nodes })
        };
      }

      // Chat workflow
      return {
        flowNodeType: FlowNodeTypeEnum.appModule,
        nodeIOConfig: appData2FlowNodeIO({
          chatConfig: app.workflow.chatConfig,
          isChatAgent: app.type === AppTypeEnum.chatAgent
        })
      };
    })();

    // 预览节点来自工具定义，首次加入工具时才应用 defaultToAgentGenerated。
    const normalizedInputs = initToolInputsTypeByDefaultMode(nodeIOConfig.inputs, {
      forceDefaultMode: true,
      allowUserChatInputAgentGenerated: true
    });
    const resolvedIdSource = splitCombineToolId(app.id).source;
    const intro =
      resolvedIdSource === AppToolSourceEnum.mcp || resolvedIdSource === AppToolSourceEnum.http
        ? app.workflow.nodes.find((node) => node.flowNodeType === FlowNodeTypeEnum.tool)?.intro
        : app.intro;

    return {
      id: getNanoid(),
      pluginId: app.id,
      source:
        isDebugToolSource(toolSource) || isTeamPluginSource(toolSource) ? toolSource : undefined,
      flowNodeType,
      avatar: app.avatar,
      name: parseI18nString(app.name, lang),
      intro: parseI18nString(intro, lang),
      courseUrl: app.courseUrl,
      userGuide: app.userGuide,
      showStatus: true,
      isTool: true,
      catchError: false,

      version: app.version,
      versionLabel: app.versionLabel,
      isLatestVersion: app.isLatestVersion,
      showSourceHandle: true,
      showTargetHandle: true,

      currentCost: app.currentCost,
      systemKeyCost: app.systemKeyCost,
      hasTokenFee: app.hasTokenFee,
      hasSystemSecret: app.hasSystemSecret,
      isFolder: app.isFolder,
      status: app.status,

      ...nodeIOConfig,
      inputs: normalizedInputs,
      outputs: nodeIOConfig.outputs.some((item) => item.type === FlowNodeOutputTypeEnum.error)
        ? nodeIOConfig.outputs
        : [...nodeIOConfig.outputs, Output_Template_Error_Message]
    };
  })();

  // 面向客户端的工具预览不得携带任何凭据密文或内联鉴权头；运行时由服务端查库解析。
  const sanitizedData = stripClientPreviewSecrets(data);

  const isMcpOrHttpTool =
    idSource === AppToolSourceEnum.mcp ||
    idSource === AppToolSourceEnum.http ||
    !!sanitizedData.toolConfig?.mcpTool ||
    !!sanitizedData.toolConfig?.httpTool ||
    !!sanitizedData.toolConfig?.mcpToolSet ||
    !!sanitizedData.toolConfig?.httpToolSet;

  // 普通工作流和系统工具的自定义 IO 定义仍有效，不套用外部工具的裁剪契约。
  if (!isMcpOrHttpTool) return sanitizedData;

  return FlowNodeTemplateTypeSchema.parse({
    ...sanitizedData,
    inputs: ToolReferenceNodeInputTypeSchema.array().parse(sanitizedData.inputs)
  });
}
