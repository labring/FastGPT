import {
  NodeInputKeyEnum,
  VariableInputEnum,
  WorkflowIOValueTypeEnum,
  WorkflowTimeGranularityValues
} from '../../constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  NodeColorSchemaEnum
} from '../../node/constant';
import { PluginInputModule } from '../../template/system/pluginInput';
import { PluginOutputModule } from '../../template/system/pluginOutput';
import { WorkflowStart } from '../../template/system/workflowStart';
import { normalizeUserInputFormItem } from '../../template/system/interactive/constants';
import { PluginStatusEnum } from '../../../plugin/type';
import { normalizeVariableValueType } from '../../../app/variable/utils';
import { BoolSchema } from '../../../../common/zod';

const inputTypes = new Set<string>(Object.values(FlowNodeInputTypeEnum));
const outputTypes = new Set(Object.values(FlowNodeOutputTypeEnum));
const nodeTypes = new Set(Object.values(FlowNodeTypeEnum));
const colorSchemas = new Set<string>(NodeColorSchemaEnum);
const timeGranularities = new Set<string>(WorkflowTimeGranularityValues);
const legacyNodeTypes = new Set(['userGuide', 'pluginConfig']);
const templatesByLegacyName = new Map([
  ['workflow:template.plugin_start', PluginInputModule],
  ['common:core.module.template.self_output', PluginOutputModule],
  ['common:core.module.template.work_start', WorkflowStart]
]);

/** 清理历史或跨版本无法识别的时间粒度；保留合法粒度与缺省键语义，供输入与两类历史变量来源共用。 */
export const stripInvalidTimeGranularity = <T extends { timeGranularity?: unknown }>(
  item: T
): T => {
  if (
    item.timeGranularity === undefined ||
    (typeof item.timeGranularity === 'string' && timeGranularities.has(item.timeGranularity))
  ) {
    return item;
  }

  const next = { ...item };
  delete next.timeGranularity;
  return next;
};
const valueTypes = new Set(Object.values(WorkflowIOValueTypeEnum));
const variableTypes = new Set(Object.values(VariableInputEnum));
// 这些字段在历史数据中允许为 null；迁移后删除 null，让 canonical schema 只接收有效值或缺省值。
const optionalNodeFields = [
  'parentNodeId',
  'avatar',
  'avatarLinear',
  'intro',
  'version',
  'versionLabel',
  'metadataLocale',
  'pluginId',
  'source',
  'readmeUrl',
  'position',
  'toolConfig',
  'pluginData',
  'abandon',
  'showStatus',
  'isLatestVersion',
  'catchError',
  'isFolder',
  'hasTokenFee',
  'hasSystemSecret',
  'currentCost',
  'systemKeyCost'
];
// 输入字段同样清理历史 null，保留有业务意义的空字符串、false 和 0。
const optionalInputFields = [
  'selectedType',
  'referencePlaceholder',
  'placeholder',
  'valueDesc',
  'debugLabel',
  'description',
  'toolDescription',
  'enum',
  'list',
  'markList',
  'inputList',
  'required',
  'canEdit',
  'isPro',
  'isToolOutput',
  'deprecated',
  'maxLength',
  'minLength',
  'step',
  'max',
  'min',
  'precision'
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const enumExpressionValue = <T extends Record<string, string>>({
  value,
  enumObject,
  prefix
}: {
  value: unknown;
  enumObject: T;
  prefix: string;
}) => {
  if (typeof value !== 'string' || !value.startsWith(prefix)) return value;
  const key = value.slice(prefix.length);
  return enumObject[key as keyof T] ?? value;
};
const normalizeValueType = (value: unknown) => {
  const normalized = enumExpressionValue({
    value,
    enumObject: WorkflowIOValueTypeEnum,
    prefix: 'WorkflowIOValueTypeEnum.'
  });
  return normalized === undefined ||
    (typeof normalized === 'string' && valueTypes.has(normalized as any))
    ? normalized
    : WorkflowIOValueTypeEnum.any;
};
const normalizeInputType = (value: unknown) =>
  enumExpressionValue({
    value,
    enumObject: FlowNodeInputTypeEnum,
    prefix: 'FlowNodeInputTypeEnum.'
  });
const normalizeOutputType = (value: unknown) =>
  enumExpressionValue({
    value,
    enumObject: FlowNodeOutputTypeEnum,
    prefix: 'FlowNodeOutputTypeEnum.'
  });

/** Repair deterministic storage defects before the V2 boundary schema runs. */
export const migrateLegacyWorkflowStructureData = ({
  nodes,
  edges,
  chatConfig
}: {
  nodes: unknown[];
  edges: unknown;
  chatConfig: unknown;
}) => {
  const normalizeToolConfig = (value: unknown) => {
    if (!isRecord(value)) return value === null ? undefined : value;
    const toolConfig = { ...value };
    const systemToolSet = toolConfig.systemToolSet;
    if (isRecord(systemToolSet) && Array.isArray(systemToolSet.toolList)) {
      // 旧 systemToolSet 的子工具可能只有 key 或 name；补出稳定 toolId、name 和 description。
      toolConfig.systemToolSet = {
        ...systemToolSet,
        toolList: systemToolSet.toolList.filter(isRecord).map((tool, index) => {
          const toolId =
            typeof tool.toolId === 'string' && tool.toolId
              ? tool.toolId
              : typeof tool.key === 'string' && tool.key
                ? tool.key
                : typeof tool.name === 'string' && tool.name
                  ? tool.name
                  : `${String(systemToolSet.toolId ?? 'systemTool')}_${index}`;
          return {
            ...tool,
            toolId,
            name: typeof tool.name === 'string' ? tool.name : toolId,
            description: typeof tool.description === 'string' ? tool.description : ''
          };
        })
      };
    }
    if (
      isRecord(toolConfig.httpToolSet) &&
      typeof toolConfig.httpToolSet.customHeaders !== 'string'
    ) {
      // 历史 HTTP ToolSet 的 customHeaders 曾保存为布尔值等非字符串，当前结构不再保留该字段。
      const { customHeaders: _, ...httpToolSet } = toolConfig.httpToolSet;
      toolConfig.httpToolSet = httpToolSet;
    }
    return toolConfig;
  };
  const normalizePluginData = (value: unknown) => {
    if (!isRecord(value)) return value === null ? undefined : value;
    const pluginData = { ...value };
    // 插件展示字段的 null 没有有效语义，删除后交给当前默认值或 schema 处理。
    ['diagram', 'userGuide', 'courseUrl', 'readmeUrl', 'name', 'avatar', 'error'].forEach((key) => {
      if (pluginData[key] === null) delete pluginData[key];
    });
    if (pluginData.status !== undefined) {
      // 旧数据使用 1/2/3 数字状态；转换为当前枚举，未知状态直接删除。
      const status =
        typeof pluginData.status === 'number'
          ? ({
              1: PluginStatusEnum.Normal,
              2: PluginStatusEnum.SoonOffline,
              3: PluginStatusEnum.Offline
            }[pluginData.status] ?? undefined)
          : pluginData.status;
      if (
        Object.values(PluginStatusEnum).includes(
          status as (typeof PluginStatusEnum)[keyof typeof PluginStatusEnum]
        )
      ) {
        pluginData.status = status;
      } else {
        delete pluginData.status;
      }
    }
    return pluginData;
  };
  const normalizeInputList = (value: unknown) => {
    if (!Array.isArray(value)) return value === null ? undefined : value;
    return value.map((item) => {
      if (!isRecord(item)) return item;
      if (item.value === null) {
        const { value: _value, ...normalizedItem } = item;
        return normalizedItem;
      }
      if (typeof item.value === 'object' || item.value === undefined) return item;
      if (typeof item.value !== 'string' && typeof item.value !== 'number') return item;
      // 历史 secret/inputList 值可能直接保存为原始字符串或数字，当前协议要求 { value } 包装。
      return { ...item, value: { value: String(item.value) } };
    });
  };
  const normalizedNodes = nodes.map((value, index) => {
    if (!isRecord(value)) {
      // 非对象节点无法恢复原始内容，保留位置并降级为空节点，保证整个 workflow 可继续迁移。
      return {
        nodeId: `legacy-${index}`,
        name: FlowNodeTypeEnum.emptyNode,
        flowNodeType: FlowNodeTypeEnum.emptyNode,
        inputs: [],
        outputs: []
      };
    }
    const node = { ...value };
    // React Flow 的 id 只属于画布运行态；历史持久化数据携带它时必须在 canonical 边界删除。
    delete node.id;
    // 清理节点可选字段中的 null；null 在当前 schema 中等价于字段缺省。
    optionalNodeFields.forEach((key) => {
      if (node[key] === null) delete node[key];
    });
    // 历史版本号可能是数字，统一转成当前持久化格式的字符串。
    if (typeof node.version === 'number') node.version = String(node.version);
    // 优先复用旧 moduleId 作为 nodeId，缺失时生成稳定的批次内兜底 ID。
    if (typeof node.nodeId !== 'string' || node.nodeId.length === 0) {
      node.nodeId =
        typeof node.moduleId === 'string' && node.moduleId ? node.moduleId : `legacy-${index}`;
    }
    // 节点名称缺失时使用 flowNodeType 或 nodeId，保证 UI 和 schema 获得字符串。
    if (typeof node.name !== 'string') {
      node.name = String(node.flowNodeType ?? node.flowType ?? node.nodeId);
    } else {
      // 仅迁移对应节点的旧模板键，保留用户改名和已翻译的标题。
      const template = templatesByLegacyName.get(node.name);
      if (template && template.flowNodeType === node.flowNodeType) node.name = template.name;
    }
    if (
      node.colorSchema !== undefined &&
      (typeof node.colorSchema !== 'string' || !colorSchemas.has(node.colorSchema))
    ) {
      // 历史或跨版本无法识别的节点配色在迁移边界清理，避免阻断整条工作流读取。
      delete node.colorSchema;
    }
    if (
      node.flowNodeType === 'lafModule' ||
      typeof node.flowNodeType !== 'string' ||
      (!nodeTypes.has(node.flowNodeType as FlowNodeTypeEnum) &&
        !legacyNodeTypes.has(node.flowNodeType))
    ) {
      // lafModule、未知类型和非字符串类型无法由当前 runtime 执行，统一降级为空节点。
      node.flowNodeType = FlowNodeTypeEnum.emptyNode;
    }
    node.inputs = (Array.isArray(node.inputs) ? node.inputs : []).map((value, inputIndex) => {
      const input = isRecord(value) ? { ...value } : {};
      // 非对象输入降级为空对象，后续规则补齐 key、label 和类型字段。
      // llmModelType 是旧版模型选择器的展示字段，当前输入协议不再持久化该字段。
      delete input.llmModelType;
      optionalInputFields.forEach((key) => {
        if (input[key] === null) delete input[key];
      });
      if (typeof input.key !== 'string') input.key = `inputs_${inputIndex}`;
      if (typeof input.label !== 'string') input.label = input.key;

      // 4.18 并行节点的两个计数器只支持手填整数。运行时会转为数字，文档校验则检查存储值本身。
      if (
        node.flowNodeType === FlowNodeTypeEnum.parallelRun &&
        (input.key === NodeInputKeyEnum.parallelRunMaxConcurrency ||
          input.key === NodeInputKeyEnum.parallelRunMaxRetryTimes) &&
        input.valueType === WorkflowIOValueTypeEnum.number &&
        Array.isArray(input.renderTypeList) &&
        input.renderTypeList.length === 1 &&
        input.renderTypeList[0] === FlowNodeInputTypeEnum.numberInput &&
        // 通用迁移会把冲突选择回退为 numberInput 并移除旧下标。再次读取时它不能证明原值是手填。
        ((input.selectedType === undefined && input.selectedTypeIndex === undefined) ||
          (input.selectedTypeIndex === 0 &&
            (input.selectedType === undefined ||
              input.selectedType === FlowNodeInputTypeEnum.numberInput))) &&
        typeof input.value === 'string'
      ) {
        const count = Number(input.value);
        const isConcurrency = input.key === NodeInputKeyEnum.parallelRunMaxConcurrency;
        if (
          Number.isSafeInteger(count) &&
          String(count) === input.value &&
          (isConcurrency ? count >= 1 : count >= 0 && count <= 5) &&
          (input.min === undefined || (typeof input.min === 'number' && count >= input.min)) &&
          (input.max === undefined || (typeof input.max === 'number' && count <= input.max))
        ) {
          input.value = count;
        }
      }

      // 缺失或非法 valueType 统一使用 any，避免严格 schema 阻断整条 workflow。
      input.valueType = normalizeValueType(input.valueType);

      // 将字符串形式的枚举表达式还原为枚举值，并过滤当前版本无法识别的输入类型。
      const inputTypesBeforeFilter = Array.isArray(input.renderTypeList)
        ? input.renderTypeList.map(normalizeInputType)
        : [];
      const renderTypeList = inputTypesBeforeFilter.filter(
        (type): type is FlowNodeInputTypeEnum => typeof type === 'string' && inputTypes.has(type)
      );
      // 与历史 dataClean 保持一致：旧输入缺少有效渲染方式时回退为 reference，避免 canonical 数据进入不可渲染状态。
      input.renderTypeList =
        renderTypeList.length > 0 ? renderTypeList : [FlowNodeInputTypeEnum.reference];
      // 选中类型也可能已被移除；在严格校验前清理，由后续迁移选择有效的默认类型。
      const selectedType = normalizeInputType(input.selectedType);
      if (typeof selectedType === 'string' && inputTypes.has(selectedType)) {
        input.selectedType = selectedType;
      } else if (
        node.flowNodeType === FlowNodeTypeEnum.appModule &&
        input.key === NodeInputKeyEnum.history &&
        input.valueType === WorkflowIOValueTypeEnum.chatHistory &&
        isRecord(value) &&
        (value.selectedType !== undefined ||
          inputTypesBeforeFilter[0] !== FlowNodeInputTypeEnum.numberInput) &&
        input.selectedTypeIndex === undefined &&
        renderTypeList[0] === FlowNodeInputTypeEnum.numberInput &&
        // 旧工具标记可能是字符串或数字，按后续输入 Schema 的语义保留 Agent 默认模式。
        BoolSchema.safeParse(input.isToolParam).data !== true &&
        BoolSchema.safeParse(input.defaultToAgentGenerated).data !== true
      ) {
        // 清理 null 或未知控件后仍沿用数字回退，避免误判为未保存模式的子应用历史。
        input.selectedType = FlowNodeInputTypeEnum.numberInput;
      } else {
        delete input.selectedType;
      }
      const cleanedInput = stripInvalidTimeGranularity(input);

      // 旧表单清空可选数值限制后可能保存空串，或以 undefined 落库为 null；画布表单配置只接受可选数字。
      if (
        node.flowNodeType === FlowNodeTypeEnum.formInput &&
        cleanedInput.key === NodeInputKeyEnum.userInputForms &&
        Array.isArray(cleanedInput.value)
      ) {
        cleanedInput.value = cleanedInput.value.map((field: unknown) =>
          isRecord(field) ? normalizeUserInputFormItem(field) : field
        );
      }

      const inputList = normalizeInputList(cleanedInput.inputList);
      // null inputList 表示历史字段缺省；保留合法数组或其他原始值交给后续 schema 判断。
      if (inputList === undefined) delete cleanedInput.inputList;
      else cleanedInput.inputList = inputList;
      return cleanedInput;
    });
    node.outputs = (Array.isArray(node.outputs) ? node.outputs : []).map((value, outputIndex) => {
      const output = isRecord(value) ? { ...value } : {};
      // 输出缺少 key/id/label 时按数组位置补齐稳定字段。
      if (typeof output.key !== 'string') output.key = `outputs_${outputIndex}`;
      if (typeof output.id !== 'string') output.id = output.key;
      if (typeof output.label !== 'string') output.label = output.key;
      // 还原输出类型枚举；未知类型按普通静态输出处理。
      const type = normalizeOutputType(output.type);
      output.type =
        typeof type === 'string' && outputTypes.has(type as FlowNodeOutputTypeEnum)
          ? type
          : FlowNodeOutputTypeEnum.static;
      // 输出 valueType 与输入使用同一套兼容规则。
      output.valueType = normalizeValueType(output.valueType);
      return output;
    });
    const toolConfig = normalizeToolConfig(node.toolConfig);
    // null toolConfig/pluginData 表示字段缺省，删除后避免把 null 写回 canonical 数据。
    if (toolConfig === undefined) delete node.toolConfig;
    else node.toolConfig = toolConfig;
    const pluginData = normalizePluginData(node.pluginData);
    if (pluginData === undefined) delete node.pluginData;
    else node.pluginData = pluginData;
    return node;
  });
  const normalizedChatConfig = isRecord(chatConfig) ? { ...chatConfig } : {};
  // chatConfig 缺失、非对象或包含 null 字段时，先归一为可继续迁移的对象。
  // Mongo 子文档遗留的 _id 不属于应用对话配置，不能进入 canonical workflow。
  delete normalizedChatConfig._id;
  Object.keys(normalizedChatConfig).forEach((key) => {
    if (normalizedChatConfig[key] === null) delete normalizedChatConfig[key];
  });
  if (typeof normalizedChatConfig.questionGuide === 'boolean') {
    // 历史 questionGuide 使用布尔值；当前格式要求包含 open 字段的配置对象。
    normalizedChatConfig.questionGuide = { open: normalizedChatConfig.questionGuide };
  }
  if (typeof normalizedChatConfig.chatInputGuide === 'string') {
    // 历史版本未开启输入引导时可能保存空字符串；canonical 结构要求配置对象或未定义。
    delete normalizedChatConfig.chatInputGuide;
  }
  if (
    isRecord(normalizedChatConfig.scheduledTriggerConfig) &&
    typeof normalizedChatConfig.scheduledTriggerConfig.defaultPrompt !== 'string'
  ) {
    // 定时触发新增 defaultPrompt 必填字段；历史配置未设置时补齐空字符串默认值。
    normalizedChatConfig.scheduledTriggerConfig.defaultPrompt = '';
  }
  if (Array.isArray(normalizedChatConfig.variables)) {
    // 变量列表只保留对象，并补齐当前 schema 依赖的 key、label、description、valueType 和 type。
    normalizedChatConfig.variables = normalizedChatConfig.variables
      .filter(isRecord)
      .map((value, index) => {
        const variable = { ...value };
        // 缺少 key/label/description 时使用稳定兜底值，保证变量可被引用和展示。
        if (typeof variable.key !== 'string' || !variable.key) variable.key = `variable_${index}`;
        if (typeof variable.label !== 'string') variable.label = variable.key;
        if (typeof variable.description !== 'string') variable.description = '';
        // 兼容旧的语义类型名称，并将未知类型降级为普通输入。
        const legacyVariableType = {
          string: VariableInputEnum.input,
          text: VariableInputEnum.input,
          number: VariableInputEnum.numberInput,
          boolean: VariableInputEnum.switch,
          multiSelect: VariableInputEnum.multipleSelect
        }[String(variable.type)];
        const currentVariableType =
          typeof variable.type === 'string' && variableTypes.has(variable.type as VariableInputEnum)
            ? (variable.type as VariableInputEnum)
            : undefined;
        const mappedVariableType = legacyVariableType ?? currentVariableType;
        variable.valueType = normalizeVariableValueType({
          type: mappedVariableType,
          valueType: variable.valueType
        });
        variable.type = mappedVariableType ?? VariableInputEnum.input;
        if (typeof variable.maxLength !== 'number' || variable.maxLength < 0) {
          // 负数或非数字长度没有有效含义，删除后使用当前默认约束。
          delete variable.maxLength;
        }
        const cleanedVariable = stripInvalidTimeGranularity(variable);
        if (typeof cleanedVariable.enums === 'string') {
          // 旧版本可能把枚举数组序列化成 JSON 字符串；解析失败时删除脏值。
          try {
            cleanedVariable.enums = JSON.parse(cleanedVariable.enums);
          } catch {
            delete cleanedVariable.enums;
          }
        }
        if (Array.isArray(cleanedVariable.enums)) {
          // 枚举项缺少 label 时复用 value，保证选择控件有展示文本。
          cleanedVariable.enums = cleanedVariable.enums.map((item) =>
            isRecord(item) && item.label === undefined && typeof item.value === 'string'
              ? { ...item, label: item.value }
              : item
          );
        }
        return cleanedVariable;
      });
  }
  return {
    nodes: normalizedNodes,
    // 只保留 source、target 及两侧 handle 均完整的边，过滤历史残缺边。
    edges: Array.isArray(edges)
      ? edges.filter(
          (edge) =>
            isRecord(edge) &&
            typeof edge.source === 'string' &&
            typeof edge.target === 'string' &&
            typeof edge.sourceHandle === 'string' &&
            typeof edge.targetHandle === 'string'
        )
      : [],
    chatConfig: normalizedChatConfig
  };
};
