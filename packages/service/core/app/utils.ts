import { getDatasetModelReference } from '../dataset/model';
import { MongoDataset } from '../dataset/schema';
import { DatasetTypeEnum, DatasetTypeMap } from '@fastgpt/global/core/dataset/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  getSelectedInputRenderType,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { projectExternalVariableInput } from '@fastgpt/global/common/workflow/input';
import {
  initAgentToolInputType,
  normalizeFlowNodeInputType
} from '@fastgpt/global/core/app/formEdit/utils';
import { getClientToolPreviewNode } from './tool/utils/client';
import { authAppByTmbId } from '../../support/permission/app/auth';
import { authDatasetByTmbId } from '../../support/permission/dataset/auth';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import {
  getAgentToolSource,
  isSystemOrCommercialToolId,
  mergeToolSetChildDescriptions,
  splitCombineToolId
} from '@fastgpt/global/core/app/tool/utils';
import { AgentToolInputModeEnum, AppToolSourceEnum } from '@fastgpt/global/core/app/tool/constants';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { AgentToolSchema } from '@fastgpt/global/core/app/tool/type';
import {
  SelectedAgentSkillItemTypeSchema,
  StoredSelectedAgentSkillItemTypeSchema,
  type AppFormEditFormType,
  type StoredSelectedAgentSkillItemType,
  type SelectedAgentSkillItemType
} from '@fastgpt/global/core/app/formEdit/type';
import { authSkillByTmbId } from '../../support/permission/skill/auth';
import { MongoAgentSkills } from '../ai/skill/model/schema';
import { AgentSkillSourceEnum } from '@fastgpt/global/core/ai/skill/constants';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { DatasetErrEnum } from '@fastgpt/global/common/error/code/dataset';
import { getAppResourceKey, normalizeAppToolResource } from './resource/utils';
import {
  StoredSelectedDatasetSchema,
  type FlowNodeInputItemType,
  type SelectedDatasetType
} from '@fastgpt/global/core/workflow/type/io';
import type { AppResourcesType } from '@fastgpt/global/core/app/type';
import { formatToolConfigHeaderSecrets, formatToolInputSecrets } from './tool/secretConfig';
import { storeSecretValue } from '../../common/secret/utils';
import { StoreSecretValueTypeSchema } from '@fastgpt/global/common/secret/type';
import z from 'zod';

type DetailWorkflowNode = StoreNodeItemType;

/**
 * 重写应用工作流节点并填充资源详情；工作流外部引用只返回摘要，ToolSet source app 保留自有鉴权配置。
 */
export async function rewriteAppWorkflowToDetail({
  nodes,
  teamId,
  isRoot,
  ownerTmbId,
  viewerTmbId,
  lang,
  resources = []
}: {
  nodes: DetailWorkflowNode[];
  teamId: string;
  isRoot: boolean;
  ownerTmbId: string;
  /** 当前请求操作者；仅对快照外新增资源做 UI 侧权限提示。 */
  viewerTmbId?: string;
  lang?: localeType;
  resources?: AppResourcesType;
}) {
  // 快照内资源属于已确认的历史基线，不使用当前操作者或应用 owner 重新鉴权。
  const snapshotResourceKeys = new Set(resources.map(getAppResourceKey));
  const hasSnapshotResource = (type: 'agent' | 'tool' | 'dataset' | 'skill', id: string) =>
    snapshotResourceKeys.has(getAppResourceKey({ type, id }));
  type SelectedDatasetSnapshot = Pick<SelectedDatasetType, 'datasetId'> &
    Partial<SelectedDatasetType>;
  const defaultDeletedDatasetAvatar = DatasetTypeMap[DatasetTypeEnum.dataset].avatar;

  /**
   * 校验快照引用的外部应用工具权限与存在状态。
   * 返回值约定：
   * - undefined: 鉴权通过或无需应用级鉴权；
   * - 'tool_missing': 工具不存在或已被软删除；
   * - 'resource_no_permission': 当前用户无权访问该工具。
   */
  const authSnapshotExternalTool = async ({
    id,
    resourceType
  }: {
    id: string;
    resourceType: 'agent' | 'tool';
  }): Promise<'resource_no_permission' | 'tool_missing' | undefined> => {
    let parsed: ReturnType<typeof splitCombineToolId> | undefined;
    try {
      parsed = splitCombineToolId(id);
    } catch {
      // 无法被解析为有效 toolId 时，如果快照中有则放行，否则视为未授权
      return !hasSnapshotResource(resourceType, id) ? 'resource_no_permission' : undefined;
    }

    // 系统工具或商业版公共工具无需应用级鉴权
    if (
      parsed.source === AppToolSourceEnum.systemTool ||
      parsed.source === AppToolSourceEnum.commercial ||
      parsed.source === AppToolSourceEnum.community
    ) {
      return undefined;
    }

    const normalizedResource = normalizeAppToolResource(id);
    const targetAppId = normalizedResource?.id ?? parsed.authAppId ?? parsed.pluginId;
    if (!targetAppId) return 'tool_missing';

    const resourceInSnapshot = hasSnapshotResource(resourceType, targetAppId);
    if ((!viewerTmbId || resourceInSnapshot) && !isRoot) return undefined;

    try {
      await authAppByTmbId({
        tmbId: viewerTmbId ?? ownerTmbId,
        appId: targetAppId,
        per: ReadPermissionVal,
        isRoot
      });
      return undefined;
    } catch (error) {
      // 区分资源已删除/不存在与无访问权限
      if (error === AppErrEnum.unExist) {
        return 'tool_missing';
      }
      return 'resource_no_permission';
    }
  };

  const loadToolNode = async ({
    id,
    versionId,
    source,
    resourceType = 'tool',
    metadataLocale
  }: {
    id: string;
    versionId?: string;
    source?: string;
    resourceType?: 'agent' | 'tool';
    metadataLocale?: localeType;
  }) => {
    const authError = await authSnapshotExternalTool({ id, resourceType });
    if (authError) {
      return {
        success: false,
        error: authError
      };
    }

    try {
      const preview = await getClientToolPreviewNode({
        appId: id,
        versionId,
        lang: metadataLocale ?? 'en',
        source,
        teamId
      });

      return {
        success: true,
        data: preview
      };
    } catch (error) {
      return {
        success: false,
        error:
          error === PluginErrEnum.unExist || error === AppErrEnum.unExist
            ? 'tool_missing'
            : getErrText(error, '', lang)
      };
    }
  };
  type AgentSkillSnapshot = StoredSelectedAgentSkillItemType & Partial<SelectedAgentSkillItemType>;
  const AgentSkillSnapshotSchema = SelectedAgentSkillItemTypeSchema.partial().extend({
    skillId: StoredSelectedAgentSkillItemTypeSchema.shape.skillId
  });

  /**
   * 通用外部资源快照解析驱动：
   * 负责统一处理资源快照基线判断（hasSnapshotResource）、Viewer 鉴权与 DB 查询（均包含 deleteTime: null）、
   * 统一未授权与缺失错误映射（resource_no_permission / resource_missing），以及失效时保留快照元数据。
   */
  const resolveSnapshotResource = async <TSnapshot, TViewerLive, TDbLive, TOutput>({
    resourceType,
    resourceId,
    snapshot,
    fetchLiveByViewer,
    fetchLiveFromDb,
    unAuthError,
    formatLive,
    formatFallback
  }: {
    resourceType: 'agent' | 'tool' | 'skill' | 'dataset';
    resourceId: string;
    snapshot: TSnapshot;
    fetchLiveByViewer?: () => PromiseLike<TViewerLive>;
    fetchLiveFromDb?: () => PromiseLike<TDbLive | null | undefined>;
    unAuthError: unknown;
    formatLive: (live: TViewerLive | TDbLive) => TOutput;
    formatFallback: (
      snapshot: TSnapshot,
      error: 'resource_no_permission' | 'resource_missing'
    ) => TOutput;
  }): Promise<TOutput> => {
    const resourceInSnapshot = hasSnapshotResource(resourceType, resourceId);
    let live: TViewerLive | TDbLive | null | undefined;
    let isNoPermission = false;

    try {
      if (viewerTmbId && !resourceInSnapshot) {
        live = await fetchLiveByViewer?.();
      } else {
        live = await fetchLiveFromDb?.();
      }
    } catch (error) {
      isNoPermission = error === unAuthError;
    }

    if (live) {
      return formatLive(live);
    }

    return formatFallback(snapshot, isNoPermission ? 'resource_no_permission' : 'resource_missing');
  };

  const loadAgentSkill = async (
    selectedSkill: AgentSkillSnapshot
  ): Promise<SelectedAgentSkillItemType> => {
    const skillId = String(selectedSkill.skillId);
    return resolveSnapshotResource({
      resourceType: 'skill',
      resourceId: skillId,
      snapshot: selectedSkill,
      fetchLiveByViewer: async () =>
        (
          await authSkillByTmbId({
            tmbId: viewerTmbId!,
            skillId,
            per: ReadPermissionVal,
            isRoot
          })
        ).skill,
      fetchLiveFromDb: () =>
        MongoAgentSkills.findOne({
          _id: skillId,
          deleteTime: null,
          ...(isRoot ? {} : { $or: [{ teamId }, { source: AgentSkillSourceEnum.system }] })
        }).lean(),
      unAuthError: SkillErrEnum.unAuthSkill,
      formatLive: (skill): SelectedAgentSkillItemType => ({
        skillId: String(skill._id),
        source: skill.source,
        name: skill.name,
        description: skill.description,
        avatar: skill.avatar
      }),
      formatFallback: (snapshot, error): SelectedAgentSkillItemType => ({
        skillId: snapshot.skillId,
        ...(snapshot.source ? { source: snapshot.source } : {}),
        name: snapshot.name ?? 'Invalid',
        description: snapshot.description ?? '',
        avatar: snapshot.avatar,
        error
      })
    });
  };
  type ToolInputSnapshot = Pick<FlowNodeInputItemType, 'key' | 'renderTypeList'> &
    Partial<FlowNodeInputItemType>;

  const mergeToolInputDetail = ({
    previewInput,
    savedInput
  }: {
    previewInput: FlowNodeInputItemType;
    savedInput?: ToolInputSnapshot;
  }) => {
    const hasSavedValue = !!savedInput && Object.prototype.hasOwnProperty.call(savedInput, 'value');
    const renderTypeList = Array.from(
      new Set([...(savedInput?.renderTypeList ?? []), ...previewInput.renderTypeList])
    );
    const normalizedInput = normalizeFlowNodeInputType(
      {
        ...previewInput,
        label: savedInput?.label ?? previewInput.label,
        description: savedInput?.description ?? previewInput.description,
        placeholder: savedInput?.placeholder ?? previewInput.placeholder,
        renderTypeList,
        selectedType: savedInput?.selectedType,
        defaultToAgentGenerated:
          savedInput?.defaultToAgentGenerated ?? previewInput.defaultToAgentGenerated,
        toolDescription: savedInput?.toolDescription ?? previewInput.toolDescription
      },
      { deferDefaultSelection: true }
    );

    return projectExternalVariableInput({
      ...normalizedInput,
      value: hasSavedValue ? savedInput.value : normalizedInput.value
    });
  };
  const toSelectedDatasetSnapshots = (value: unknown): SelectedDatasetSnapshot[] | undefined => {
    if (value === undefined || value === null) return undefined;
    const rawItems = Array.isArray(value) ? value : [value];
    const snapshots: SelectedDatasetSnapshot[] = [];
    for (const item of rawItems) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed) {
          snapshots.push({ datasetId: trimmed });
        }
        continue;
      }
      const parsed = StoredSelectedDatasetSchema.safeParse(item);
      if (!parsed.success) continue;
      const datasetId = parsed.data.datasetId.trim();
      if (!datasetId) continue;
      const error =
        typeof item === 'object' &&
        item !== null &&
        'error' in item &&
        typeof item.error === 'string'
          ? item.error
          : undefined;
      snapshots.push({
        datasetId,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.avatar !== undefined ? { avatar: parsed.data.avatar } : {}),
        ...(parsed.data.vectorModel?.model !== undefined
          ? {
              vectorModel: {
                modelId: parsed.data.vectorModel.modelId,
                model: parsed.data.vectorModel.model
              }
            }
          : {}),
        ...(error !== undefined ? { error } : {})
      });
    }
    return snapshots;
  };
  const hydrateToolSelectDatasetInputs = async (inputs: FlowNodeInputItemType[]) => {
    await Promise.all(
      inputs.map(async (input) => {
        if (nodeInputIsReference(input)) return;
        if (getSelectedInputRenderType(input) !== FlowNodeInputTypeEnum.selectDataset) return;
        const snapshots = toSelectedDatasetSnapshots(input.value);
        if (!snapshots) return;
        const datasets = await formatSelectedDatasetValue(snapshots);
        if (datasets) {
          input.value = datasets;
        }
      })
    );
  };
  const formatSelectedDatasetValue = async (
    value?: SelectedDatasetSnapshot[] | SelectedDatasetSnapshot
  ): Promise<SelectedDatasetType[] | undefined> => {
    const loadDatasetInfo = async (
      snapshot: SelectedDatasetSnapshot
    ): Promise<SelectedDatasetType> => {
      const datasetId = String(snapshot.datasetId);
      return resolveSnapshotResource({
        resourceType: 'dataset',
        resourceId: datasetId,
        snapshot,
        fetchLiveByViewer: async () =>
          (
            await authDatasetByTmbId({
              tmbId: viewerTmbId!,
              datasetId,
              per: ReadPermissionVal,
              isRoot
            })
          ).dataset,
        fetchLiveFromDb: () =>
          MongoDataset.findOne({
            _id: datasetId,
            deleteTime: null,
            ...(!isRoot && teamId && { teamId })
          }).lean(),
        unAuthError: DatasetErrEnum.unAuthDataset,
        formatLive: (dataset) => {
          const modelReference = getDatasetModelReference(dataset, 'embedding');

          return {
            datasetId: String(dataset._id),
            avatar: dataset.avatar ?? undefined,
            name: dataset.name,
            // 详情接口只返回知识库绑定的模型引用，不因模型停用或下架阻断应用详情。
            vectorModel: {
              modelId: modelReference.modelId ?? undefined,
              model: modelReference.model ?? ''
            }
          };
        },
        formatFallback: (snapshot, error) => ({
          datasetId,
          avatar: defaultDeletedDatasetAvatar,
          name: snapshot.name || 'Invalid',
          vectorModel: {
            modelId: snapshot.vectorModel?.modelId,
            model: snapshot.vectorModel?.model ?? ''
          },
          error
        })
      });
    };

    if (!value) return;
    const datasets = Array.isArray(value) ? value : [value];
    return Promise.all(datasets.map(loadDatasetInfo));
  };

  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const getToolSetReferenceId = (value: unknown) =>
    isRecord(value) && typeof value.toolId === 'string' && value.toolId ? value.toolId : undefined;
  type ExternalToolSetReferenceIds = Record<'mcpToolSet' | 'httpToolSet', string | undefined>;
  const externalToolSetReferenceIds = new Map<DetailWorkflowNode, ExternalToolSetReferenceIds>();
  await Promise.all(
    nodes.map(async (node) => {
      if (node.flowNodeType !== FlowNodeTypeEnum.pluginInput) {
        node.inputs = node.inputs.map((input) =>
          normalizeFlowNodeInputType(input, { deferDefaultSelection: true })
        );
      }

      // Tool node
      const mcpTool = node.toolConfig?.mcpTool;
      const httpTool = node.toolConfig?.httpTool;
      const mcpToolSet = node.toolConfig?.mcpToolSet;
      const httpToolSet = node.toolConfig?.httpToolSet;
      const mcpToolSetId = getToolSetReferenceId(mcpToolSet) ?? node.pluginId;
      const httpToolSetId = getToolSetReferenceId(httpToolSet) ?? node.pluginId;
      if (node.pluginId) {
        externalToolSetReferenceIds.set(node, {
          mcpToolSet: mcpToolSetId,
          httpToolSet: httpToolSetId
        });
      }
      const toolId = (() => {
        if (node.pluginId) {
          if (mcpToolSet) return mcpToolSetId;
          if (httpToolSet) return httpToolSetId;
          return node.pluginId;
        }
        return (
          (mcpTool && 'toolId' in mcpTool ? mcpTool.toolId : undefined) ??
          (httpTool && 'toolId' in httpTool ? httpTool.toolId : undefined)
        );
      })();
      if (toolId) {
        const result = await loadToolNode({
          id: toolId,
          versionId: node.version ?? '',
          resourceType: node.flowNodeType === FlowNodeTypeEnum.appModule ? 'agent' : 'tool',
          metadataLocale: node.metadataLocale,
          source: getAgentToolSource(node)
        });
        if (result.success) {
          const preview = result.data!;
          node.source = preview.source ?? node.source;
          node.avatar = preview.avatar ?? node.avatar;
          node.isFolder = preview.isFolder;
          node.pluginData = {
            name: node.pluginData?.name ?? preview.name,
            avatar: preview.avatar,
            status: preview.status,
            diagram: preview.diagram,
            userGuide: preview.userGuide,
            courseUrl: preview.courseUrl,
            readmeUrl: node.pluginData?.readmeUrl ?? preview.readmeUrl
          };
          node.versionLabel = preview.versionLabel;
          node.isLatestVersion = preview.isLatestVersion;
          node.version = preview.version;

          node.currentCost = preview.currentCost;
          node.systemKeyCost = preview.systemKeyCost;
          node.hasTokenFee = preview.hasTokenFee;
          node.hasSystemSecret = preview.hasSystemSecret;

          const { source } = splitCombineToolId(toolId);
          if (
            (source === AppToolSourceEnum.mcp || source === AppToolSourceEnum.http) &&
            node.intro !== '' &&
            !node.intro
          ) {
            node.intro = preview.intro;
          }

          node.toolConfig = mergeToolSetChildDescriptions({
            savedToolConfig: node.toolConfig,
            templateToolConfig: preview.toolConfig
          });

          // Latest version
          if (!node.version) {
            const inputsMap = new Map(node.inputs.map((item) => [item.key, item]));
            const outputsMap = new Map(node.outputs.map((item) => [item.key, item]));

            node.inputs = preview.inputs.map((item) =>
              mergeToolInputDetail({
                previewInput: item,
                savedInput: inputsMap.get(item.key)
              })
            );
            node.outputs = preview.outputs.map((item) => {
              const output = outputsMap.get(item.key);
              return {
                ...item,
                label: output?.label ?? item.label,
                description: output?.description ?? item.description,
                value: output?.value
              };
            });
          }
        } else {
          node.pluginData = {
            error: result.error
          };
        }
      }
      // 只有子应用节点消费外部变量；当前工作流入口和其他节点保留原始输入定义。
      if (
        node.flowNodeType === FlowNodeTypeEnum.appModule ||
        node.flowNodeType === FlowNodeTypeEnum.pluginModule
      ) {
        node.inputs = node.inputs.map(projectExternalVariableInput);
      }

      // Agent, parse subapp
      if (node.flowNodeType === FlowNodeTypeEnum.agent) {
        // Tool load
        const toolInput = node.inputs.find((item) => item.key === NodeInputKeyEnum.selectedTools);
        if (toolInput && !nodeInputIsReference(toolInput)) {
          const tools = Array.isArray(toolInput.value)
            ? toolInput.value.flatMap((value) => {
                const result = AgentToolSchema.safeParse(value);
                return result.success ? [result.data] : [];
              })
            : [];
          const toolNodes = await Promise.all(
            tools.map(async (tool) => {
              // 历史工具可能只保存配置内的来源，用它预览以避免加载同名系统工具。
              const source = getAgentToolSource(tool);
              const result = await loadToolNode({
                id: tool.id,
                versionId: tool.version,
                source,
                resourceType: 'tool',
                metadataLocale: tool.metadataLocale
              });
              if (result.success) {
                const data = result.data!;
                // Merge saved config back into inputs
                const savedToolInputs = tool.inputs ?? [];
                const hasMissingToolInputs = tool.inputs === undefined;
                const toolInputConfigMap = new Map(
                  savedToolInputs.map((input) => [input.key, input])
                );
                const mergedInputs = data.inputs.map((input) => {
                  const savedMode = toolInputConfigMap.get(input.key)?.mode;
                  const mode =
                    (Object.values(AgentToolInputModeEnum).includes(
                      savedMode as AgentToolInputModeEnum
                    )
                      ? (savedMode as AgentToolInputModeEnum)
                      : undefined) ??
                    (hasMissingToolInputs &&
                    (isSystemOrCommercialToolId(tool.id) ||
                      (data.flowNodeType === FlowNodeTypeEnum.pluginModule &&
                        !!input.toolDescription))
                      ? AgentToolInputModeEnum.agentGenerated
                      : undefined);
                  const inputWithTypeConfig = initAgentToolInputType({
                    input,
                    mode
                  });

                  return {
                    ...inputWithTypeConfig,
                    value:
                      tool.config && tool.config[input.key] !== undefined
                        ? tool.config[input.key] // Use saved config value
                        : inputWithTypeConfig.value // Keep default value
                  };
                });

                await hydrateToolSelectDatasetInputs(mergedInputs);

                formatToolInputSecrets({ inputs: mergedInputs, flowNodeType: data.flowNodeType });
                // 旧工具用英文重建缺失文案，但不把回退语言写成历史 metadataLocale。
                const { metadataLocale: previewLocale, ...toolData } = data;
                void previewLocale;

                return {
                  ...toolData,
                  id: toolData.pluginId ?? toolData.id,
                  ...(tool.metadataLocale !== undefined
                    ? { metadataLocale: tool.metadataLocale }
                    : {}),
                  name: tool.name ?? data.name,
                  avatar: tool.avatar ?? data.avatar,
                  source: source ?? getAgentToolSource(data),
                  toolConfig:
                    (tool.toolConfig?.mcpToolSet && 'toolId' in tool.toolConfig.mcpToolSet) ||
                    (tool.toolConfig?.httpToolSet && 'toolId' in tool.toolConfig.httpToolSet) ||
                    (tool.toolConfig?.mcpTool && 'toolId' in tool.toolConfig.mcpTool) ||
                    (tool.toolConfig?.httpTool && 'toolId' in tool.toolConfig.httpTool)
                      ? data.toolConfig
                      : (tool.toolConfig ?? data.toolConfig),
                  inputs: mergedInputs
                };
              } else {
                return {
                  id: tool.id,
                  pluginId: tool.id,
                  source,
                  version: tool.version ?? '',
                  metadataLocale: tool.metadataLocale,
                  toolConfig: tool.toolConfig,
                  config: tool.config ?? {},
                  inputs: [],
                  rawInputs: tool.inputs,
                  templateType: 'personalTool' as const,
                  flowNodeType: FlowNodeTypeEnum.tool,
                  name: tool.name ?? 'Invalid',
                  avatar: tool.avatar ?? '',
                  intro: '',
                  showStatus: false,
                  weight: 0,
                  isTool: true,
                  outputs: [],
                  pluginData: {
                    error: result.error
                  }
                };
              }
            })
          );
          toolInput.value = toolNodes.filter((tool): tool is NonNullable<typeof tool> => !!tool);
        }

        // Skill load
        const skillsInput = node.inputs.find((item) => item.key === NodeInputKeyEnum.skills);
        if (skillsInput && !nodeInputIsReference(skillsInput)) {
          const skillParse = z.array(AgentSkillSnapshotSchema).safeParse(skillsInput.value || []);
          const skills = skillParse.success ? skillParse.data : [];
          if (skills.length > 0) {
            skillsInput.value = await Promise.all(skills.map(loadAgentSkill));
          }
        }
      }
      // Dataset load
      if (
        node.flowNodeType === FlowNodeTypeEnum.datasetSearchNode ||
        node.flowNodeType === FlowNodeTypeEnum.agent
      ) {
        await Promise.all(
          node.inputs.map(async (input) => {
            if (nodeInputIsReference(input)) return;
            // Agent / DatasetSearch
            if (input.key === NodeInputKeyEnum.datasetSelectList) {
              const datasets = await formatSelectedDatasetValue(input.value);
              if (datasets) {
                input.value = datasets;
              }
            }
            // Legacy Agent datasetParams
            if (input.key === NodeInputKeyEnum.datasetParams) {
              const datasetParams = input.value as AppFormEditFormType['dataset'] | undefined;
              if (datasetParams?.datasets) {
                const datasets = await formatSelectedDatasetValue(datasetParams.datasets);
                if (!datasets) return;

                input.value = {
                  ...datasetParams,
                  datasets
                };
              }
            }
          })
        );
      }
      if (node.flowNodeType === FlowNodeTypeEnum.tool) {
        await hydrateToolSelectDatasetInputs(node.inputs);
      }
    })
  );

  // 外部引用只保留资源 ID 与展示摘要；inline ToolSet parent auth 则由本节点持有。
  const stripHeaderSecret = (value: unknown) => {
    if (!isRecord(value) || !('headerSecret' in value)) return value;
    const sanitized = { ...value };
    delete sanitized.headerSecret;
    return sanitized;
  };
  const encryptToolHeaderSecret = (tool: unknown) => {
    if (
      !isRecord(tool) ||
      !('headerSecret' in tool) ||
      tool.headerSecret === null ||
      tool.headerSecret === undefined
    ) {
      return tool;
    }
    const headerSecret = StoreSecretValueTypeSchema.safeParse(tool.headerSecret);
    if (!headerSecret.success) return stripHeaderSecret(tool);
    return { ...tool, headerSecret: storeSecretValue(headerSecret.data) };
  };
  const projectToolSetSummary = (toolSet: Record<string, unknown>, toolId?: string) => ({
    ...(toolId ? { toolId } : {}),
    ...(Array.isArray(toolSet.toolList)
      ? {
          toolList: toolSet.toolList.flatMap((tool) =>
            isRecord(tool) && typeof tool.name === 'string' && typeof tool.description === 'string'
              ? [{ name: tool.name, description: tool.description }]
              : []
          )
        }
      : {})
  });
  const clearToolCredentials = ({
    toolConfig,
    externalNodeReference = false,
    referenceIds
  }: {
    toolConfig: unknown;
    externalNodeReference?: boolean;
    referenceIds?: ExternalToolSetReferenceIds;
  }) => {
    if (!isRecord(toolConfig)) return;

    (['mcpTool', 'httpTool'] as const).forEach((key) => {
      const tool = toolConfig[key];
      if (isRecord(tool)) toolConfig[key] = stripHeaderSecret(tool);
    });

    (['mcpToolSet', 'httpToolSet'] as const).forEach((key) => {
      const toolSet = toolConfig[key];
      if (!isRecord(toolSet)) return;
      if (externalNodeReference) {
        const toolId =
          referenceIds && Object.prototype.hasOwnProperty.call(referenceIds, key)
            ? referenceIds[key]
            : getToolSetReferenceId(toolSet);
        toolConfig[key] = projectToolSetSummary(toolSet, toolId);
        return;
      }
      const sanitizedToolSet = { ...toolSet };
      if (Array.isArray(toolSet.toolList)) {
        sanitizedToolSet.toolList = toolSet.toolList.map(encryptToolHeaderSecret);
      }
      toolConfig[key] = sanitizedToolSet;
    });
  };

  nodes.forEach((node) => {
    if (node.flowNodeType === FlowNodeTypeEnum.agent) {
      const selectedTools = node.inputs.find(
        (input) => input.key === NodeInputKeyEnum.selectedTools
      );
      if (
        selectedTools &&
        !nodeInputIsReference(selectedTools) &&
        Array.isArray(selectedTools.value)
      ) {
        // 历史版本可能含明文；详情只输出安全包装，等待用户保存时再写回。
        selectedTools.value.forEach((tool) => {
          if (isRecord(tool)) formatToolConfigHeaderSecrets(tool.toolConfig);
        });
      }
    }

    clearToolCredentials({
      toolConfig: node.toolConfig,
      externalNodeReference: Boolean(node.pluginId),
      referenceIds: externalToolSetReferenceIds.get(node)
    });

    const mcpToolSet = node.toolConfig?.mcpToolSet;
    if (
      mcpToolSet &&
      'headerSecret' in mcpToolSet &&
      mcpToolSet.headerSecret !== null &&
      mcpToolSet.headerSecret !== undefined
    ) {
      mcpToolSet.headerSecret = storeSecretValue(mcpToolSet.headerSecret);
    }

    const httpToolSet = node.toolConfig?.httpToolSet;
    if (
      httpToolSet &&
      'headerSecret' in httpToolSet &&
      httpToolSet.headerSecret !== null &&
      httpToolSet.headerSecret !== undefined
    ) {
      httpToolSet.headerSecret = storeSecretValue(httpToolSet.headerSecret);
    }
  });

  return nodes;
}
