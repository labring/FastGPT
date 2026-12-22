import z from 'zod';
import type { CanonicalWorkflowData } from '../../core/workflow/migration/schema';
import {
  CanonicalSelectedAgentToolSchema,
  CanonicalWorkflowDataSchema
} from '../../core/workflow/migration/schema';
import { SelectedToolItemTypeSchema } from '../../core/app/formEdit/type';
import { AppTTSConfigTypeReadSchema, normalizeChatConfigTtsForRead } from '../../core/app/type';
import { isSystemOrCommercialToolId } from '../../core/app/tool/utils';
import { isPlainRecord } from '../system/utils';
import type { LegacyWorkflowDataInput } from '../../core/workflow/migration/legacy/schema';
import { normalizeAgentToolInputs } from '../../core/workflow/migration/agentToolInput';
import { migrateLegacyVariableUpdates } from '../../core/workflow/migration/legacy/variableUpdate';
import { migrateLegacyWorkflowStructureToCurrent } from '../../core/workflow/migration/legacy/workflow';
import { legacySystemConfigNodeType } from '../../core/workflow/migration/legacy/systemConfig';
import { migrateWorkflowSecretValues } from '../../core/workflow/migration/secret';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  isNestedParentNodeType
} from '../../core/workflow/node/constant';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '../../core/workflow/constants';
import type { FlowNodeInputItemType } from '../../core/workflow/type/io';
import type { StoreNodeItemType } from '../../core/workflow/type/node';
import {
  indexWorkflowReferenceSnapshotOutputs,
  isWorkflowArrayReferenceInput,
  isWorkflowReferenceItem
} from './reference';

const canvasSizeInputKeys = new Set<string>([
  NodeInputKeyEnum.nodeWidth,
  NodeInputKeyEnum.nodeHeight,
  NodeInputKeyEnum.nestedNodeInputHeight
]);

/** 只剥掉容器旧模板的隐藏尺寸字段，保留同名业务参数与未变化的输入数组。 */
export const stripCanvasSizeInputs = ({
  flowNodeType,
  inputs
}: Pick<StoreNodeItemType, 'flowNodeType' | 'inputs'>): FlowNodeInputItemType[] => {
  if (!isNestedParentNodeType(flowNodeType)) return inputs;

  const isLegacySizeInput = (input: FlowNodeInputItemType) =>
    canvasSizeInputKeys.has(input.key) &&
    input.label === '' &&
    input.canEdit !== true &&
    input.valueType === WorkflowIOValueTypeEnum.number &&
    input.renderTypeList.length === 1 &&
    input.renderTypeList[0] === FlowNodeInputTypeEnum.hidden &&
    (input.selectedType === undefined || input.selectedType === FlowNodeInputTypeEnum.hidden);

  return inputs.some(isLegacySizeInput)
    ? inputs.filter((input) => !isLegacySizeInput(input))
    : inputs;
};

/**
 * 系统/商业工具调用节点不支持动态输入（addInputParam），历史快照可能残留工作流工具
 * 编辑器透传的 canEdit 标记；在迁移与读取边界移除该标记，保留固定版本、已保存的值与输入方式。
 */
export const stripLegacySystemToolInputCanEdit = ({
  flowNodeType,
  pluginId,
  toolConfig,
  inputs
}: Pick<
  StoreNodeItemType,
  'flowNodeType' | 'pluginId' | 'toolConfig' | 'inputs'
>): FlowNodeInputItemType[] => {
  const toolId = pluginId ?? toolConfig?.systemTool?.toolId;
  if (
    (flowNodeType !== FlowNodeTypeEnum.pluginModule && flowNodeType !== FlowNodeTypeEnum.tool) ||
    !isSystemOrCommercialToolId(toolId)
  ) {
    return inputs;
  }

  if (!inputs.some((input) => input.canEdit !== undefined)) {
    return inputs;
  }

  return inputs.map((input) => {
    if (input.canEdit === undefined) return input;
    const { canEdit: _legacyCanEdit, ...rest } = input;
    return rest;
  });
};

/** 判断节点列表是否包含带 moduleId 但缺少有效 nodeId 的 V1 历史节点。 */
export const isLegacyV1Workflow = (nodes: unknown): boolean => {
  if (!Array.isArray(nodes)) return false;
  return nodes.some((node) => {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return false;
    const record = node as Record<string, unknown>;
    const hasModuleId = typeof record.moduleId === 'string' && record.moduleId.length > 0;
    const hasValidNodeId = typeof record.nodeId === 'string' && record.nodeId.length > 0;
    return hasModuleId && !hasValidNodeId;
  });
};

/** 在刚解析的图上升级快照确认的旧单引用，保留没有快照依据的字面数组。 */
export const normalizeWorkflowSnapshotArrayReferences = ({
  nodes,
  referenceSnapshots
}: Pick<CanonicalWorkflowData, 'nodes' | 'referenceSnapshots'>) => {
  if (referenceSnapshots.length === 0) return;
  const snapshotOutputIds = indexWorkflowReferenceSnapshotOutputs(referenceSnapshots);
  for (const { flowNodeType, inputs } of nodes) {
    for (const input of inputs) {
      if (!isWorkflowArrayReferenceInput(flowNodeType, input)) continue;
      for (const key of ['value', 'defaultValue'] as const) {
        const value: unknown = input[key];
        if (isWorkflowReferenceItem(value) && snapshotOutputIds.get(value[0])?.has(value[1])) {
          input[key] = [value];
        }
      }
    }
  }
};

const StoredAgentToolMigrationSchema = z.preprocess((tool) => {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return tool;

  const { inputs, config } = normalizeAgentToolInputs({
    rawInputs: 'inputs' in tool ? tool.inputs : undefined,
    rawConfig: 'config' in tool ? tool.config : undefined
  });
  return { ...tool, inputs, config };
}, CanonicalSelectedAgentToolSchema);

const StoredAgentToolListSchema = z.array(StoredAgentToolMigrationSchema);
const EditorAgentToolListSchema = z.array(
  z.union([
    SelectedToolItemTypeSchema.extend({
      config: CanonicalSelectedAgentToolSchema.shape.config.optional()
    }),
    StoredAgentToolMigrationSchema
  ])
);

/** 来源只由旧图导入调用方提供，不进入保存结构，重开草稿时不再使用。 */
type WorkflowImportOptions = { sourceVersion?: string };

/**
 * 存量版本读取与模板加载进入严格迁移前的读侧 TTS 归一化：
 * 将顶层 `chatConfig.ttsConfig.type` 与历史 `userGuide` 系统配置节点的 `tts` 输入中的未知模式
 * 统一降级为 `'none'`，不合成缺省值，也不放宽创建/更新/发布等写入入口的严格校验。
 */
export const normalizeStoredWorkflowTtsForRead = <T extends LegacyWorkflowDataInput>(
  workflow: T
): T => {
  const nextChatConfig = normalizeChatConfigTtsForRead(workflow.chatConfig);
  let nodesChanged = false;
  const nextNodes = Array.isArray(workflow.nodes)
    ? workflow.nodes.map((node) => {
        if (
          !isPlainRecord(node) ||
          node.flowNodeType !== legacySystemConfigNodeType ||
          !Array.isArray(node.inputs)
        ) {
          return node;
        }
        let inputsChanged = false;
        const nextInputs = node.inputs.map((input) => {
          if (
            !isPlainRecord(input) ||
            input.key !== NodeInputKeyEnum.tts ||
            !isPlainRecord(input.value)
          ) {
            return input;
          }
          const nextType = AppTTSConfigTypeReadSchema.parse(input.value.type);
          if (nextType === input.value.type) return input;
          inputsChanged = true;
          return {
            ...input,
            value: {
              ...input.value,
              type: nextType
            }
          };
        });
        if (!inputsChanged) return node;
        nodesChanged = true;
        return {
          ...node,
          inputs: nextInputs
        };
      })
    : workflow.nodes;

  if (nextChatConfig === workflow.chatConfig && !nodesChanged) {
    return workflow;
  }

  return {
    ...workflow,
    ...(nodesChanged ? { nodes: nextNodes } : {}),
    ...(nextChatConfig !== workflow.chatConfig ? { chatConfig: nextChatConfig } : {})
  };
};

/** 将外部工作流迁移为持久化结构，Agent 工具仅保留可保存的配置。 */
export const migrateWorkflowToCurrent = (
  input: LegacyWorkflowDataInput,
  options?: WorkflowImportOptions
): CanonicalWorkflowData => migrateWorkflow(input, StoredAgentToolListSchema, options);

/** 将工作流载入编辑器，保留接口回填的 Agent 工具详情供卡片与资源校验使用。 */
export const migrateWorkflowForEditor = (
  input: LegacyWorkflowDataInput,
  options?: WorkflowImportOptions
): CanonicalWorkflowData => migrateWorkflow(input, EditorAgentToolListSchema, options);

const migrateWorkflow = (
  input: LegacyWorkflowDataInput,
  agentToolListSchema: z.ZodType<unknown[]>,
  options?: WorkflowImportOptions
): CanonicalWorkflowData => {
  // V1 工作流已不再支持，普通入口只接受 V2/current 数据。
  if (isLegacyV1Workflow(input.nodes)) {
    throw new Error('V1 workflows are no longer supported');
  }

  const workflow = migrateWorkflowSecretValues(
    migrateLegacyWorkflowStructureToCurrent(input, options?.sourceVersion)
  );

  const nodes = workflow.nodes.map((rawNode) => {
    const normalizedInputs = stripLegacySystemToolInputCanEdit({
      ...rawNode,
      inputs: stripCanvasSizeInputs(rawNode)
    });
    const nodeWithPasswordReference = {
      ...rawNode,
      inputs: normalizedInputs.map((input) => {
        if (
          !input.renderTypeList.includes(FlowNodeInputTypeEnum.password) ||
          input.renderTypeList.includes(FlowNodeInputTypeEnum.reference)
        ) {
          return input;
        }

        // 新增引用能力不改变旧节点的默认模式和已保存的密码值。
        return {
          ...input,
          renderTypeList: [...input.renderTypeList, FlowNodeInputTypeEnum.reference]
        };
      })
    };

    if (nodeWithPasswordReference.flowNodeType !== FlowNodeTypeEnum.agent) {
      return nodeWithPasswordReference;
    }

    return {
      ...nodeWithPasswordReference,
      inputs: nodeWithPasswordReference.inputs.map((input) => {
        if (input.key !== NodeInputKeyEnum.selectedTools || !Array.isArray(input.value)) {
          return input;
        }

        const rawSelectedTools = input.value;
        // 工作流变量引用形态 `[nodeId, outputId]` 不是工具列表，原样保留。
        if (
          rawSelectedTools.length === 2 &&
          rawSelectedTools.every((item) => typeof item === 'string')
        ) {
          return input;
        }

        return {
          ...input,
          value: agentToolListSchema.parse(rawSelectedTools)
        };
      })
    };
  });

  // 结构迁移只处理 nodes/edges/chatConfig，根级快照要显式带上，否则入站就被剥掉。
  const canonical = CanonicalWorkflowDataSchema.parse({
    ...workflow,
    nodes,
    referenceSnapshots: input.referenceSnapshots
  });
  if (options?.sourceVersion) migrateLegacyVariableUpdates(canonical, options.sourceVersion);
  normalizeWorkflowSnapshotArrayReferences(canonical);
  return canonical;
};
