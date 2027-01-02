import { getSelectedInputRenderType } from '@fastgpt/global/common/workflow/reference';
import { isWorkflowSystemModelInput } from '@fastgpt/global/common/workflow/model/parse';
import { normalizeFlowNodeInputType } from '@fastgpt/global/core/app/formEdit/utils';
import { DatasetTagFilterVersionEnum } from '@fastgpt/global/core/dataset/constants';
import { isAutoDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import { getDatasetSearchFilterVersion } from './datasetFilter';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { workflowModelKeyMappings } from '@fastgpt/global/core/workflow/model/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { EmptyNode } from '@fastgpt/global/core/workflow/template/system/emptyNode';
import { HttpToolSetNode } from '@fastgpt/global/core/workflow/template/system/httpToolSet';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { FlowNodeItemType, StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { FlowNodeTemplateOutputItemType } from '@fastgpt/global/core/workflow/template/output';

/** 模板补全和画布新增动态输入时保留相同的控件约束。 */
export const getInputComponentProps = (input: FlowNodeInputItemType) => {
  return {
    referencePlaceholder: input.referencePlaceholder,
    placeholder: input.placeholder,
    maxLength: input.maxLength,
    list: input.list,
    markList: input.markList,
    step: input.step,
    max: input.max,
    min: input.min,
    defaultValue: input.defaultValue,
    customInputConfig: input.customInputConfig,
    ...(input.canAgentGenerated === undefined ? {} : { canAgentGenerated: input.canAgentGenerated })
  };
};

/** 编辑器和发布接口使用同一模板恢复历史输入、输出与默认配置。 */
export const materializeNode = ({
  storeNode,
  isTool,
  translate,
  parentNodeId
}: {
  storeNode: StoreNodeItemType;
  isTool: boolean;
  translate: (key: string) => string;
  parentNodeId?: string;
}): FlowNodeItemType => {
  // init some static data
  const nodeTemplate =
    (storeNode.flowNodeType === FlowNodeTypeEnum.toolSet &&
    !storeNode.pluginId &&
    storeNode.toolConfig?.httpToolSet &&
    !('toolId' in storeNode.toolConfig.httpToolSet)
      ? HttpToolSetNode
      : moduleTemplatesFlat.find((template) => template.flowNodeType === storeNode.flowNodeType)) ||
    EmptyNode;

  const storedInputs = storeNode.inputs;
  // 废弃模板输入仅在存量节点已有该字段时，按模板顺序保留。
  const orderedTemplateInputs = nodeTemplate.inputs.filter(
    (input) =>
      (!input.canEdit && input.deprecated !== true) ||
      (input.deprecated === true && storedInputs.some((item) => item.key === input.key))
  );
  const staticTemplateOutputs = nodeTemplate.outputs.filter(
    (output) => output.type !== FlowNodeOutputTypeEnum.dynamic
  );
  const dynamicInputTemplate = nodeTemplate.inputs.find(
    (input) => input.renderTypeList[0] === FlowNodeInputTypeEnum.addInputParam
  );
  const removedStoreInputs = new Set<FlowNodeInputItemType>();
  const replacedStoreInputs = new Map<FlowNodeInputItemType, FlowNodeInputItemType>();
  const isDynamicModelInput = (input: FlowNodeInputItemType) =>
    getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.reference ||
    Array.isArray(input.value) ||
    (typeof input.value === 'string' && /^\{\{.*\}\}$/.test(input.value));
  for (const [legacyKey, modelIdKey] of workflowModelKeyMappings) {
    const canonicalInputs = storeNode.inputs.filter(
      (input) => input.key === modelIdKey && isWorkflowSystemModelInput({ node: storeNode, input })
    );
    const legacyInputs = storeNode.inputs.filter(
      (input) => input.key === legacyKey && isWorkflowSystemModelInput({ node: storeNode, input })
    );

    if (canonicalInputs.length > 0) {
      canonicalInputs.slice(1).forEach((input) => removedStoreInputs.add(input));
      legacyInputs.forEach((input) => removedStoreInputs.add(input));
    } else {
      legacyInputs.slice(1).forEach((input) => removedStoreInputs.add(input));
      const legacyInput = legacyInputs[0];
      if (legacyInput && isDynamicModelInput(legacyInput)) {
        replacedStoreInputs.set(legacyInput, { ...legacyInput, key: modelIdKey });
      }
    }
  }
  const adaptedStoreInputs = storeNode.inputs
    .filter((input) => !removedStoreInputs.has(input))
    .map((input) => replacedStoreInputs.get(input) ?? input);

  const getStoredInputForTemplate = (templateInput: FlowNodeInputItemType) => {
    const exactInput = adaptedStoreInputs.find((input) => input.key === templateInput.key);
    if (exactInput) return exactInput;

    const legacyKey = workflowModelKeyMappings.find(
      ([, modelIdKey]) => modelIdKey === templateInput.key
    )?.[0];
    if (!legacyKey || !isWorkflowSystemModelInput({ node: storeNode, input: templateInput })) {
      return templateInput;
    }

    return (
      adaptedStoreInputs.find(
        (input) => input.key === legacyKey && isWorkflowSystemModelInput({ node: storeNode, input })
      ) ?? templateInput
    );
  };

  const storedInputIsRepresentedByTemplate = (storeInput: FlowNodeInputItemType) => {
    if (orderedTemplateInputs.some((templateInput) => templateInput.key === storeInput.key)) {
      return true;
    }
    if (!isWorkflowSystemModelInput({ node: storeNode, input: storeInput })) return false;

    const modelIdKey = workflowModelKeyMappings.find(
      ([legacyKey]) => legacyKey === storeInput.key
    )?.[1];
    return orderedTemplateInputs.some(
      (templateInput) =>
        templateInput.key === modelIdKey &&
        isWorkflowSystemModelInput({ node: storeNode, input: templateInput })
    );
  };

  const collectionFilterVersion =
    storeNode.flowNodeType === FlowNodeTypeEnum.datasetSearchNode
      ? getDatasetSearchFilterVersion(adaptedStoreInputs)
      : DatasetTagFilterVersionEnum.structured;
  const usesLegacyDatasetSearchFilter =
    storeNode.flowNodeType === FlowNodeTypeEnum.datasetSearchNode &&
    collectionFilterVersion === DatasetTagFilterVersionEnum.legacy;
  const isPluginNode = Boolean(storeNode.pluginId);

  // replace item data
  const nodeItem: FlowNodeItemType = {
    parentNodeId,
    ...nodeTemplate,
    ...storeNode,
    // 连接柄由当前模板控制，避免存量数据重新开启已禁用的 source。
    showSourceHandle: nodeTemplate.showSourceHandle,
    name:
      !isPluginNode && storeNode.name === nodeTemplate.name
        ? translate(nodeTemplate.name)
        : storeNode.name,
    intro: isPluginNode || !storeNode.intro ? storeNode.intro : translate(storeNode.intro),
    avatar:
      isPluginNode && storeNode.flowNodeType === FlowNodeTypeEnum.toolSet
        ? storeNode.avatar || nodeTemplate.avatar
        : (nodeTemplate.avatar ?? storeNode.avatar),
    version: nodeTemplate.version || storeNode.version,
    catchError: storeNode.catchError ?? nodeTemplate.catchError,
    // 按模板顺序恢复当前输入及存量废弃输入。
    inputs: orderedTemplateInputs
      .map<FlowNodeInputItemType>((inputTemplate) => {
        const storeInput = getStoredInputForTemplate(inputTemplate);
        const debugLabel = isPluginNode
          ? (storeInput.debugLabel ?? inputTemplate.debugLabel)
          : (inputTemplate.debugLabel ?? storeInput.debugLabel);
        const toolDescription = isPluginNode
          ? (storeInput.toolDescription ?? inputTemplate.toolDescription)
          : (inputTemplate.toolDescription ?? storeInput.toolDescription);
        const label =
          usesLegacyDatasetSearchFilter &&
          inputTemplate.key === NodeInputKeyEnum.collectionFilterMatch
            ? 'workflow:collection_metadata_filter'
            : isPluginNode
              ? (storeInput.label ?? inputTemplate.label)
              : inputTemplate.label;
        const description =
          usesLegacyDatasetSearchFilter &&
          inputTemplate.key === NodeInputKeyEnum.collectionFilterMatch
            ? 'workflow:filter_description'
            : isPluginNode
              ? (storeInput.description ?? inputTemplate.description)
              : inputTemplate.description;

        return {
          ...storeInput,
          // 插件节点保留实例 IO 文案快照；内部节点继续使用当前模板和 i18n key。
          ...inputTemplate,
          debugLabel: isPluginNode || !debugLabel ? debugLabel : translate(debugLabel),
          toolDescription:
            isPluginNode || !toolDescription ? toolDescription : translate(toolDescription),
          key: storeInput.key,
          label,
          description,
          placeholder: isPluginNode
            ? (storeInput.placeholder ?? inputTemplate.placeholder)
            : inputTemplate.placeholder,
          selectedType: (() => {
            // 旧节点用 textarea 手写 JSON；切到条件行渲染类型，但保留字符串 value 以便展示升级 UI。
            if (
              inputTemplate.key === NodeInputKeyEnum.collectionFilterMatch &&
              storeInput.selectedType === FlowNodeInputTypeEnum.textarea
            ) {
              return FlowNodeInputTypeEnum.datasetTagFilter;
            }
            // 自动过滤值统一归一到自动渲染类型：表单转图与存量数据可能只带自动标记，
            // selectedType 缺省或仍是手动输入时会被固化为手动控件，画布会同时渲染手动条件行
            // 与标签模型选择器，用户改写的手动条件也会被运行时的自动抽取彻底忽略。
            if (
              inputTemplate.key === NodeInputKeyEnum.collectionFilterMatch &&
              !usesLegacyDatasetSearchFilter &&
              inputTemplate.renderTypeList.includes(FlowNodeInputTypeEnum.datasetTagFilterAuto) &&
              (storeInput.selectedType === undefined ||
                storeInput.selectedType === FlowNodeInputTypeEnum.datasetTagFilter) &&
              isAutoDatasetTagFilterValue(storeInput.value)
            ) {
              return FlowNodeInputTypeEnum.datasetTagFilterAuto;
            }
            return storeInput.selectedType ?? inputTemplate.selectedType;
          })(),
          value:
            inputTemplate.key === NodeInputKeyEnum.collectionFilterVersion
              ? collectionFilterVersion
              : storeInput.value
        };
      })
      .concat(
        // 追加未按模板顺序恢复的存量输入，例如自定义动态字段。
        adaptedStoreInputs
          .filter((item) => !storedInputIsRepresentedByTemplate(item))
          .map((item) => {
            const inputTemplate = nodeTemplate.inputs.find((input) => input.key === item.key);

            if (!dynamicInputTemplate) {
              return {
                ...item,
                deprecated: inputTemplate?.deprecated
              };
            }

            return {
              ...item,
              ...getInputComponentProps(dynamicInputTemplate),
              ...(item.defaultToAgentGenerated === true
                ? { canAgentGenerated: item.canAgentGenerated }
                : {}),
              deprecated: inputTemplate?.deprecated
            };
          })
      ),
    outputs: staticTemplateOutputs
      .map<FlowNodeTemplateOutputItemType>((outputTemplate) => {
        const storeOutput =
          storeNode.outputs.find((item) => item.key === outputTemplate.key) || outputTemplate;
        const outputDescription = storeOutput.description ?? outputTemplate.description;
        const outputLabel = isPluginNode
          ? (storeOutput.label ?? outputTemplate.label)
          : outputTemplate.label;

        return {
          ...storeOutput,
          ...outputTemplate,
          label: outputLabel,
          description:
            isPluginNode || !outputDescription ? outputDescription : translate(outputDescription),
          id: storeOutput.id ?? outputTemplate.id,
          value: storeOutput.value ?? outputTemplate.value,
          // invalid 是编辑器层按当前模型能力计算的派生状态，不从持久化节点恢复。
          invalid: outputTemplate.invalid
        };
      })
      .concat(
        storeNode.outputs
          .filter((item) => !staticTemplateOutputs.find((output) => output.key === item.key))
          .map((item) => {
            const outputTemplate = nodeTemplate.outputs.find((output) => output.key === item.key);
            return {
              ...item,
              deprecated: outputTemplate?.deprecated
            };
          })
      )
  };

  // Loop 容器兜底：动态输出必须由同名 canEdit 输入声明驱动（NodeLoopRun 挂载时按
  // canEdit 输入集合同步删除/补全动态输出，未声明的动态输出会被删除并带走连线）。
  // AI 生成文档可能只声明了 outputs、未在 inputs 声明对应的 canEdit 输入
  // （loopCustomOutputs 的 addInputParam 机制要求两者成对出现），此处按动态输出
  // 自动补齐输入声明，避免应用后的画布内容被挂载逻辑误删还原。
  if (nodeItem.flowNodeType === FlowNodeTypeEnum.loopRun) {
    const declaredCanEditKeys = new Set(
      nodeItem.inputs.filter((input) => input.canEdit === true).map((input) => input.key)
    );
    const missingDynamicInputs = nodeItem.outputs
      .filter((output) => output.type === FlowNodeOutputTypeEnum.dynamic)
      .filter((output) => !declaredCanEditKeys.has(output.key))
      .map<FlowNodeInputItemType>((output) => ({
        key: output.key,
        label: output.label || output.key,
        valueType: output.valueType || WorkflowIOValueTypeEnum.any,
        renderTypeList: [FlowNodeInputTypeEnum.reference],
        selectedType: FlowNodeInputTypeEnum.reference,
        canEdit: true,
        required: false
      }));
    if (missingDynamicInputs.length > 0) {
      nodeItem.inputs = nodeItem.inputs.concat(missingDynamicInputs);
    }
  }
  nodeItem.inputs =
    nodeItem.flowNodeType === FlowNodeTypeEnum.pluginInput
      ? nodeItem.inputs.map((input) => {
          const renderTypeList = input.renderTypeList.filter(
            (type) => type !== FlowNodeInputTypeEnum.agentGenerated
          );
          return {
            ...input,
            renderTypeList,
            selectedType:
              input.selectedType === FlowNodeInputTypeEnum.agentGenerated
                ? renderTypeList[0]
                : input.selectedType
          };
        })
      : nodeItem.inputs.map((input) => normalizeFlowNodeInputType(input, { isTool }));

  return nodeItem;
};
