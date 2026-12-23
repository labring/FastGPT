import { assertWorkflowDocumentStructure } from '@fastgpt/global/common/workflow/connection';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { hasDebugToolInNodes } from '@fastgpt/global/core/app/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { isWorkflowToolSetUnconfigured } from './resourceRules';
import { findAutomaticLoops } from './cycles';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  type WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  isNestedChildSystemNodeType,
  isNestedParentNodeType,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  WorkflowDocumentSchema,
  type WorkflowDocument
} from '@fastgpt/global/core/workflow/type/document';
import { WorkflowCommandError, type WorkflowDiagnostic } from '../domain/diagnostic';
import { createExecutionEdgeValidator } from '../edge/validation';
import type { ConditionListItemType } from '@fastgpt/global/core/workflow/template/system/ifElse/type';
import { VariableConditionEnum } from '@fastgpt/global/core/workflow/template/system/ifElse/constant';
import { assertParentAssignment } from '../nesting/service';
import { resolveWorkflowDocumentOutput } from '../reference/codec';
import { getWorkflowReferenceValues } from '../reference/service';
import {
  createDynamicOptionReferenceCheck,
  getWorkflowInputReferenceDiagnostics,
  resolveWorkflowReferenceDocument,
  type WorkflowInvalidReferencePolicy
} from '../reference/validation';
import { hasConfiguredValue } from '../template/defaultValue';
import { validateNodeIO } from './io';
import { checkWorkflowModels } from './model';
import { isVariableUpdateInputMissing } from '@fastgpt/global/common/workflow/variableUpdate';
import { getWorkflowGlobalVariables } from '@fastgpt/global/common/workflow/editor/variables';
import {
  getWorkflowReferenceItemsFromValue,
  areWorkflowValueTypesCompatible,
  isWorkflowReferenceItem,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { isReferenceOptionFormItem } from '@fastgpt/global/core/workflow/template/system/interactive/constants';
import type { FormInputConfigItemType } from '@fastgpt/global/core/workflow/template/system/interactive/type';

/**
 * 发布从全部入口开始，编辑器从受影响区的入口及上游边界开始。
 * 已知可达的节点保留在集合中，无需重复遍历。
 */
export const getReachableNodeIds = ({
  starts,
  getTargets,
  reachable = new Set<string>()
}: {
  starts: string[];
  getTargets: (nodeId: string) => readonly string[];
  reachable?: Set<string>;
}) => {
  const pending = [...starts];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    for (const target of getTargets(current)) if (!reachable.has(target)) pending.push(target);
  }
  return reachable;
};

const reachabilityIgnoredNodeTypes = new Set<FlowNodeTypeEnum>([
  FlowNodeTypeEnum.comment,
  FlowNodeTypeEnum.globalVariable,
  FlowNodeTypeEnum.emptyNode
]);

const entryTypes = new Set([
  FlowNodeTypeEnum.workflowStart,
  FlowNodeTypeEnum.pluginInput,
  FlowNodeTypeEnum.nestedStart,
  FlowNodeTypeEnum.loopRunStart
]);

export const isWorkflowEntry = (node: StoreNodeItemType) => entryTypes.has(node.flowNodeType);

/** 编辑器使用增量可达集合。发布只承认校验通过的边。 */
export function getNodeConnectionDiagnostic({
  node,
  reachableNodeIds,
  hasIncoming,
  connected
}: {
  node: StoreNodeItemType;
  reachableNodeIds: ReadonlySet<string>;
  hasIncoming: boolean;
  connected: boolean;
}): WorkflowDiagnostic | undefined {
  if (reachabilityIgnoredNodeTypes.has(node.flowNodeType)) return;
  if (!isWorkflowEntry(node) && !reachableNodeIds.has(node.nodeId))
    return {
      code: WorkflowDiagnosticCodeEnum.nodeNotReachable,
      severity: 'error',
      nodeId: node.nodeId,
      params: { reason: hasIncoming ? 'unreachable_from_start' : 'no_upstream' }
    };
  if (!connected)
    return {
      code: WorkflowDiagnosticCodeEnum.nodeIsolated,
      severity: 'error',
      nodeId: node.nodeId
    };
}

/** 编辑时只检查受影响的节点，整图校验也从这里执行同一份节点规则。 */
export const validateWorkflowNode = (context: Parameters<typeof validateNodeIO>[0]) => {
  validateNodeIO(context);
  validateSpecialNode(context);
  validateContainer(context);
};

const validateContainer = ({
  document,
  node,
  diagnostics
}: {
  document: WorkflowDocument;
  node: StoreNodeItemType;
  diagnostics: WorkflowDiagnostic[];
}) => {
  if (!isNestedParentNodeType(node.flowNodeType)) return;
  const children = document.nodes.filter((item) => item.parentNodeId === node.nodeId);
  const listedChildren = node.inputs.find(
    (item) => item.key === NodeInputKeyEnum.childrenNodeIdList
  )?.value;
  const actualIds = children.map((item) => item.nodeId).sort();
  const listedIds = Array.isArray(listedChildren)
    ? listedChildren.filter((item): item is string => typeof item === 'string').sort()
    : [];
  if (JSON.stringify(actualIds) !== JSON.stringify(listedIds)) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.containerChildrenOutOfSync,
      severity: 'error',
      nodeId: node.nodeId
    });
  }

  const requiredSystemTypes =
    node.flowNodeType === FlowNodeTypeEnum.loopRun
      ? [FlowNodeTypeEnum.loopRunStart]
      : [FlowNodeTypeEnum.nestedStart, FlowNodeTypeEnum.nestedEnd];
  for (const systemType of requiredSystemTypes) {
    const count = children.filter((item) => item.flowNodeType === systemType).length;
    if (count !== 1) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.containerSystemChildInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        params: { systemType, count }
      });
    }
  }

  if (node.flowNodeType === FlowNodeTypeEnum.loopRun) {
    const mode = node.inputs.find((item) => item.key === NodeInputKeyEnum.loopRunMode)?.value;
    if (
      mode === LoopRunModeEnum.conditional &&
      !children.some((item) => item.flowNodeType === FlowNodeTypeEnum.loopRunBreak)
    ) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.conditionalLoopBreakRequired,
        severity: 'error',
        nodeId: node.nodeId
      });
    }
  }
};

const validateSpecialNode = ({
  document,
  node,
  diagnostics
}: {
  document: WorkflowDocument;
  node: StoreNodeItemType;
  diagnostics: WorkflowDiagnostic[];
}) => {
  const getInputValue = (key: NodeInputKeyEnum) =>
    node.inputs.find((item) => item.key === key)?.value;

  // 这些缺项在 Web 中始终阻断，不依赖模型目录、权限或远端资源状态。
  if (
    node.flowNodeType === FlowNodeTypeEnum.httpRequest468 &&
    !hasConfiguredValue(getInputValue(NodeInputKeyEnum.httpReqUrl))
  ) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
      severity: 'error',
      nodeId: node.nodeId,
      inputKey: NodeInputKeyEnum.httpReqUrl
    });
  }
  const extractFields = getInputValue(NodeInputKeyEnum.extractKeys);
  if (
    node.flowNodeType === FlowNodeTypeEnum.contentExtract &&
    (!Array.isArray(extractFields) || extractFields.length === 0)
  ) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.extractFieldsRequired,
      severity: 'error',
      nodeId: node.nodeId,
      inputKey: NodeInputKeyEnum.extractKeys
    });
  }
  if (
    node.flowNodeType === FlowNodeTypeEnum.datasetConcatNode &&
    !node.inputs.some((input) => input.canEdit)
  ) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
      severity: 'error',
      nodeId: node.nodeId,
      inputKey: NodeInputKeyEnum.datasetQuoteList
    });
  }

  // 行内的变量和引用值也服从普通输入的来源、作用域和类型规则。路径与编辑器字段一致。
  const checkRowReference = (key: string, value: unknown, valueType?: WorkflowIOValueTypeEnum) => {
    diagnostics.push(
      ...getWorkflowInputReferenceDiagnostics({
        document,
        nodeId: node.nodeId,
        input: {
          key,
          label: '',
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          value,
          valueType
        }
      })
    );
  };
  const resolveTarget = (value: unknown) => {
    if (!isWorkflowReferenceItem(value)) return;
    const [nodeId, outputKey] = value;
    if (nodeId === VARIABLE_NODE_ID)
      return getWorkflowGlobalVariables({ chatConfig: document.chatConfig }).find(
        ({ key }) => key === outputKey
      );
    const source = document.nodes.find((item) => item.nodeId === nodeId);
    return source && resolveWorkflowDocumentOutput(source.outputs, outputKey).output;
  };

  if (node.flowNodeType === FlowNodeTypeEnum.variableUpdate) {
    const updateList = getInputValue(NodeInputKeyEnum.updateList);
    if (!Array.isArray(updateList) || updateList.length === 0) {
      diagnostics.push(
        {
          code: WorkflowDiagnosticCodeEnum.variableUpdateTargetMissing,
          severity: 'error',
          nodeId: node.nodeId,
          inputKey: NodeInputKeyEnum.updateList,
          params: { field: 'variable' }
        },
        {
          code: WorkflowDiagnosticCodeEnum.variableUpdateValueMissing,
          severity: 'error',
          nodeId: node.nodeId,
          inputKey: NodeInputKeyEnum.updateList,
          params: { field: 'value' }
        }
      );
    } else {
      updateList.forEach((item, index) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          diagnostics.push({
            code: WorkflowDiagnosticCodeEnum.variableUpdateItemInvalid,
            severity: 'error',
            nodeId: node.nodeId,
            inputKey: NodeInputKeyEnum.updateList,
            params: { index }
          });
          return;
        }

        const prefix = `${NodeInputKeyEnum.updateList}[${index}]`;
        const target = resolveTarget(item.variable);
        const missingField = (field: 'variable' | 'value', brokenReference: boolean) => {
          diagnostics.push({
            code:
              field === 'variable'
                ? WorkflowDiagnosticCodeEnum.variableUpdateTargetMissing
                : WorkflowDiagnosticCodeEnum.variableUpdateValueMissing,
            severity: 'error',
            nodeId: node.nodeId,
            inputKey: brokenReference ? prefix + '.' + field : NodeInputKeyEnum.updateList,
            params: { index, field, ...(brokenReference ? { reason: 'invalid_reference' } : {}) }
          });
        };
        if (target) checkRowReference(prefix + '.variable', item.variable);
        else missingField('variable', isWorkflowReferenceItem(item.variable));

        if (item.renderType === FlowNodeInputTypeEnum.reference) {
          const references = getWorkflowReferenceValues(item.value);
          const invalid = references?.find((reference) => !resolveTarget(reference));
          if (!references?.length || invalid) {
            missingField('value', isWorkflowReferenceItem(invalid));
            return;
          }
        } else if (isVariableUpdateInputMissing(item, target)) {
          missingField('value', false);
          return;
        }
        if (
          target &&
          item.valueType &&
          !areWorkflowValueTypesCompatible({ actual: item.valueType, expected: target.valueType })
        ) {
          diagnostics.push({
            code: WorkflowDiagnosticCodeEnum.referenceTypeMismatch,
            severity: 'error',
            nodeId: node.nodeId,
            inputKey: prefix + '.variable',
            params: { expected: target.valueType, actual: item.valueType }
          });
        }
        if (item.renderType === FlowNodeInputTypeEnum.reference) {
          checkRowReference(prefix + '.value', item.value, target?.valueType);
        } else {
          const references = getWorkflowReferenceItemsFromValue(item.value, {
            includeCanonicalReferences: false
          });
          if (references.length) checkRowReference(prefix + '.value', references);
        }
      });
    }
  }

  if (node.flowNodeType === FlowNodeTypeEnum.ifElseNode) {
    const branches = getInputValue(NodeInputKeyEnum.ifElseList);
    let invalid = !Array.isArray(branches) || !branches.length;
    if (Array.isArray(branches))
      branches.forEach((branch, branchIndex) => {
        if (!Array.isArray(branch?.list) || !branch.list.length) {
          invalid = true;
          return;
        }
        branch.list.forEach((condition: unknown, index: number) => {
          if (!condition || typeof condition !== 'object') {
            invalid = true;
            return;
          }
          const row = condition as Partial<ConditionListItemType>;
          const needsValue =
            row.condition !== VariableConditionEnum.isEmpty &&
            row.condition !== VariableConditionEnum.isNotEmpty;
          const prefix = `${NodeInputKeyEnum.ifElseList}[${branchIndex}].list[${index}]`;
          if (
            !row.condition ||
            !isWorkflowReferenceItem(row.variable) ||
            (needsValue &&
              (row.value === undefined ||
                (row.valueType === 'reference' && !isWorkflowReferenceItem(row.value))))
          ) {
            invalid = true;
            return;
          }
          checkRowReference(prefix + '.variable', row.variable);
          if (needsValue && row.valueType === 'reference')
            checkRowReference(prefix + '.value', row.value, resolveTarget(row.variable)?.valueType);
        });
      });
    if (invalid) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.branchConfigurationInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: NodeInputKeyEnum.ifElseList
      });
    }
  }

  if (
    node.flowNodeType === FlowNodeTypeEnum.userSelect ||
    node.flowNodeType === FlowNodeTypeEnum.classifyQuestion
  ) {
    const key =
      node.flowNodeType === FlowNodeTypeEnum.userSelect
        ? NodeInputKeyEnum.userSelectOptions
        : NodeInputKeyEnum.agents;
    const input = node.inputs.find((item) => item.key === key);
    const options = input?.value;
    const isDynamicOptions =
      node.flowNodeType === FlowNodeTypeEnum.userSelect && input && nodeInputIsReference(input);
    const optionKeys = Array.isArray(options)
      ? options.map((item) =>
          item && typeof item === 'object' ? (item as { key?: unknown }).key : undefined
        )
      : [];
    const reason = (() => {
      if (isDynamicOptions) {
        const isSelectable = createDynamicOptionReferenceCheck({
          document,
          nodeId: node.nodeId,
          input
        });
        return isSelectable(options ?? input.defaultValue) ? undefined : 'empty';
      }
      if (!Array.isArray(options) || options.length === 0) return 'empty';
      if (
        options.some(
          (item) =>
            !item ||
            typeof item !== 'object' ||
            typeof (item as { value?: unknown }).value !== 'string' ||
            !(item as { value: string }).value
        )
      )
        return 'value_empty';
      if (
        optionKeys.some((key) => typeof key !== 'string') ||
        new Set(optionKeys).size !== optionKeys.length
      )
        return 'invalid_keys';
    })();
    if (reason) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.branchConfigurationInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: key,
        params: { reason }
      });
    }
  }

  if (node.flowNodeType === FlowNodeTypeEnum.formInput) {
    const formsInput = node.inputs.find((item) => item.key === NodeInputKeyEnum.userInputForms);
    const forms = formsInput?.value ?? formsInput?.defaultValue;
    if (formsInput && Array.isArray(forms)) {
      const isSelectable = createDynamicOptionReferenceCheck({
        document,
        nodeId: node.nodeId,
        input: formsInput
      });
      forms.forEach((form, index) => {
        if (!form || typeof form !== 'object' || Array.isArray(form)) return;
        const field = form as Partial<FormInputConfigItemType>;
        if (
          !field.type ||
          !isReferenceOptionFormItem({ type: field.type, listInputType: field.listInputType })
        )
          return;
        if (!isSelectable(field.listReference)) {
          diagnostics.push({
            code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
            severity: 'error',
            nodeId: node.nodeId,
            inputKey: NodeInputKeyEnum.userInputForms,
            params: { fieldKey: field.key, fieldLabel: field.label || field.key, index }
          });
        }
      });
    }
    const formKeys = Array.isArray(forms)
      ? forms.map((form) =>
          form && typeof form === 'object' ? (form as { key?: unknown }).key : undefined
        )
      : [];
    const hasInvalidField =
      !Array.isArray(forms) ||
      forms.length === 0 ||
      formKeys.some((key) => typeof key !== 'string' || !key) ||
      new Set(formKeys).size !== formKeys.length ||
      formKeys.some(
        (key) => typeof key === 'string' && !node.outputs.some((output) => output.key === key)
      );
    if (hasInvalidField) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.formInputConfigurationInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: NodeInputKeyEnum.userInputForms,
        params: {
          reason: !Array.isArray(forms) || forms.length === 0 ? 'empty' : 'invalid_field',
          fieldKeys: formKeys.filter((key): key is string => typeof key === 'string')
        }
      });
    }
  }

  if (
    node.flowNodeType === FlowNodeTypeEnum.toolSet &&
    !node.pluginId &&
    isWorkflowToolSetUnconfigured(node.toolConfig)
  ) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.toolSetNotConfigured,
      severity: 'error',
      nodeId: node.nodeId
    });
  }

  if (node.flowNodeType === FlowNodeTypeEnum.toolCall) {
    const hasTool = document.executionEdges.some(
      (edge) => edge.source.kind === 'selectedTools' && edge.source.nodeId === node.nodeId
    );
    const usesSandbox = Boolean(getInputValue(NodeInputKeyEnum.useAgentSandbox));
    if (!hasTool && !usesSandbox) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.toolRequired,
        severity: 'error',
        nodeId: node.nodeId
      });
    }
  }
};

/**
 * 共享静态校验：通用输入和连通性遵循 Web 规则，并保留 Core 的唯一性、类型、端口及容器约束。
 * CLI、辅助生成及运行/发布入口统一执行完整检查，包括主入口与嵌套入口的孤立检查。
 * 返回诊断供调用方决定阻断或展示；保存草稿不调用此检查。
 * 仅显式传入 modelCheck 时检查模型；CLI 生成不传，Web 注入目录和模板。资源状态由 Web/服务端补充。
 * 调用方必须显式选择引用策略：error 保留失效引用报错；asEmpty 剔除普通失效项后再执行必填及模型检查。
 * 结构化 Secret 引用不受 asEmpty 清理，发布校验仍会拒绝失效来源。
 */
export const validateWorkflow = (
  sourceDocument: WorkflowDocument,
  {
    requireBindings = false,
    modelCheck,
    invalidReferencePolicy
  }: {
    requireBindings?: boolean;
    modelCheck?: Omit<Parameters<typeof checkWorkflowModels>[0], 'document'>;
    invalidReferencePolicy: WorkflowInvalidReferencePolicy;
  }
): WorkflowDiagnostic[] => {
  const schemaResult = WorkflowDocumentSchema.safeParse(sourceDocument);
  if (!schemaResult.success) {
    return schemaResult.error.issues.map((issue) => ({
      code: WorkflowDiagnosticCodeEnum.schemaInvalid,
      severity: 'error' as const,
      path: issue.path.map((item) => (typeof item === 'symbol' ? item.toString() : item)),
      params: { reason: issue.message }
    }));
  }

  const document = resolveWorkflowReferenceDocument({
    document: sourceDocument,
    invalidReferencePolicy
  });
  const diagnostics: WorkflowDiagnostic[] = [];
  const nodesById = new Map<string, StoreNodeItemType>();
  for (const node of document.nodes) {
    if (nodesById.has(node.nodeId)) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.nodeIdDuplicated,
        severity: 'error',
        nodeId: node.nodeId
      });
      continue;
    }
    nodesById.set(node.nodeId, node);
  }

  // AI 候选尚未经过画布建图，先复用草稿的节点身份和父链约束。语义边由下方逐条诊断。
  if (nodesById.size === document.nodes.length) {
    try {
      assertWorkflowDocumentStructure({ nodes: document.nodes, edges: [] });
    } catch (error) {
      if (!(error instanceof UserConfigError)) throw error;
      return [
        {
          code: WorkflowDiagnosticCodeEnum.schemaInvalid,
          severity: 'error',
          path: ['nodes'],
          params: { reason: error.message }
        }
      ];
    }
  }

  for (const node of document.nodes) {
    if (node.parentNodeId && !nodesById.has(node.parentNodeId)) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.parentNodeNotFound,
        severity: 'error',
        nodeId: node.nodeId,
        params: { parentNodeId: node.parentNodeId }
      });
    } else if (node.parentNodeId) {
      try {
        assertParentAssignment({
          document,
          node,
          parentNodeId: node.parentNodeId,
          allowSystemChild: isNestedChildSystemNodeType(node.flowNodeType)
        });
      } catch (error) {
        if (error instanceof WorkflowCommandError) diagnostics.push(...error.diagnostics);
      }
    } else if (
      node.flowNodeType === FlowNodeTypeEnum.loopRunBreak ||
      isNestedChildSystemNodeType(node.flowNodeType)
    ) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.systemOrBreakParentRequired,
        severity: 'error',
        nodeId: node.nodeId
      });
    }
    validateWorkflowNode({
      document,
      node,
      diagnostics,
      strictReferences: invalidReferencePolicy === 'error',
      requireBindings
    });
  }

  const startNodes = document.nodes.filter(
    (node) =>
      node.flowNodeType === FlowNodeTypeEnum.workflowStart ||
      node.flowNodeType === FlowNodeTypeEnum.pluginInput
  );
  const appType = document.app.appType;
  const expectedEntry =
    appType === AppTypeEnum.workflowTool
      ? FlowNodeTypeEnum.pluginInput
      : appType === AppTypeEnum.workflow ||
          appType === AppTypeEnum.simple ||
          appType === AppTypeEnum.chatAgent
        ? FlowNodeTypeEnum.workflowStart
        : undefined;
  if (startNodes.length !== 1 || (expectedEntry && startNodes[0].flowNodeType !== expectedEntry)) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.startCountInvalid,
      severity: 'error',
      params: { count: startNodes.length }
    });
  }

  const checkEdge = createExecutionEdgeValidator({
    edges: document.executionEdges,
    getNodeById: (id) => nodesById.get(id),
    checkDuplicate: false // 已有边按下方的 edgeKeys 判重，不能与自身比较。
  });
  const edgeKeys = new Set<string>();
  const serialCycles: WorkflowDocument['executionEdges'] = [];
  const validEdges: WorkflowDocument['executionEdges'] = [];
  for (const edge of document.executionEdges) {
    const edgeKey = JSON.stringify(edge);
    if (edgeKeys.has(edgeKey)) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.edgeDuplicated,
        severity: 'error',
        params: { edge }
      });
    }
    edgeKeys.add(edgeKey);
    try {
      checkEdge(edge);
      validEdges.push(edge);
    } catch (error) {
      if (error instanceof WorkflowCommandError) {
        // 单边规则会提前拒绝串行环，仍保留这些边以便整图诊断定位确定性死循环。
        if (
          error.diagnostics.some(
            (issue) => issue.code === WorkflowDiagnosticCodeEnum.edgeCreatesCycle
          )
        )
          serialCycles.push(edge);
        diagnostics.push(
          ...error.diagnostics.map((diagnostic) => ({
            ...diagnostic,
            params: { ...diagnostic.params, edge }
          }))
        );
      } else {
        diagnostics.push({
          code: WorkflowDiagnosticCodeEnum.edgeInvalid,
          severity: 'error',
          params: { edge, reason: error instanceof Error ? error.message : String(error) }
        });
      }
    }
  }

  if (nodesById.size === document.nodes.length) {
    for (const nodeId of findAutomaticLoops(document.nodes, [...validEdges, ...serialCycles])) {
      diagnostics.push({ code: WorkflowDiagnosticCodeEnum.deadLoop, severity: 'error', nodeId });
    }
  }

  const entryNodeIds = document.nodes.filter(isWorkflowEntry).map((node) => node.nodeId);
  // 非法端口/作用域已单独报错，不能再让这些边把不可达节点伪装成已连通。
  const outgoing = new Map<string, string[]>();
  for (const edge of validEdges) {
    const targets = outgoing.get(edge.source.nodeId) ?? [];
    targets.push(edge.target.nodeId);
    outgoing.set(edge.source.nodeId, targets);
  }
  const reachableNodeIds = getReachableNodeIds({
    starts: entryNodeIds,
    getTargets: (nodeId) => outgoing.get(nodeId) ?? []
  });
  // 普通孤立节点已由不可达检查阻断；入口天然可达，需要单独检查，避免重复诊断。
  const incomingNodeIds = new Set(validEdges.map((edge) => edge.target.nodeId));
  for (const node of document.nodes) {
    const issue = getNodeConnectionDiagnostic({
      node,
      reachableNodeIds,
      hasIncoming: incomingNodeIds.has(node.nodeId),
      connected: outgoing.has(node.nodeId) || incomingNodeIds.has(node.nodeId)
    });
    if (issue) diagnostics.push(issue);
  }

  return modelCheck
    ? [...diagnostics, ...checkWorkflowModels({ document, ...modelCheck })]
    : diagnostics;
};

/** AI 最终交付、CLI 和发布共用静态规则。画布调试时允许临时工具，正式发布由调用方再次确认。 */
export const validateWorkflowForPublication = (
  document: WorkflowDocument,
  {
    modelCheck,
    allowDebugTools = false
  }: {
    modelCheck?: Omit<Parameters<typeof checkWorkflowModels>[0], 'document'>;
    allowDebugTools?: boolean;
  } = {}
) => {
  const issues = validateWorkflow(document, {
    invalidReferencePolicy: 'error',
    requireBindings: true,
    modelCheck
  });
  if (
    !allowDebugTools &&
    !issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.schemaInvalid) &&
    hasDebugToolInNodes(document.nodes)
  ) {
    issues.push({ code: WorkflowDiagnosticCodeEnum.debugToolNotAllowed, severity: 'error' });
  }
  return issues;
};
