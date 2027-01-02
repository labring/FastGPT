import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { getWorkflowSandboxIssue } from './resourceRules';
import { getDuplicateWorkflowPortKeys } from '@fastgpt/global/common/workflow/connection';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { StoreNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import {
  getSelectedInputRenderType,
  getWorkflowInputReferences,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import {
  canInputBeAgentGenerated,
  initToolInputTypeByDefaultMode,
  isAgentGeneratedToolInput
} from '@fastgpt/global/core/app/formEdit/utils';
import { getInputAutomationMeta } from '@fastgpt/global/core/workflow/template/automationMeta';
import type { WorkflowDiagnostic } from '../domain/diagnostic';
import { valueMatchesType, getWorkflowSecretReferences } from '../reference/service';
import { hasConfiguredValue } from '../template/defaultValue';
import { getNodeInputValueSchema, valueMatchesSchema } from '../template/valueSchema';
import { isWorkflowSystemModelInput } from '@fastgpt/global/common/workflow/model/parse';
import { valueTypeFormat } from '@fastgpt/global/core/workflow/runtime/utils';
import {
  getSecretReferenceValue,
  isSecretValueConfigured
} from '@fastgpt/global/common/secret/utils';
import { normalizeToolInputValue } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { isToolParamInput } from '@fastgpt/global/common/workflow/editor/utils';
import { getWorkflowInputReferenceDiagnostics } from '../reference/validation';
import {
  getWorkflowInputValueForValidation,
  isWorkflowInputReferenceForValidation
} from '../template/inputValue';

/**
 * 按 Web 的默认值、输入方式及工具生成策略校验必填项；保留 Core 的 IO 唯一性、类型和 Schema 检查。
 * 流程开始的用户问题由运行时提供，保留历史输入声明但跳过其静态输入检查。
 * JSON 编辑器和标签过滤复用运行时转换；动态表达式延后校验，密钥按存储结构校验。
 * 不修改文档。最终交付检查必填绑定是否已填写，实时可用性由调用环境校验。
 * 工具激活由 Web 运行/发布前检查，生成阶段允许暂不配置密钥。
 */
export const validateNodeIO = ({
  document,
  node,
  diagnostics,
  strictReferences = true,
  requireBindings = false
}: {
  document: WorkflowDocument;
  node: StoreNodeItemType;
  diagnostics: WorkflowDiagnostic[];
  strictReferences?: boolean;
  requireBindings?: boolean;
}) => {
  // 注释只属于编辑器，输入没有运行时渲染方式，也不参与工作流执行校验。
  if (node.flowNodeType === FlowNodeTypeEnum.comment) return;

  if (requireBindings && node.flowNodeType === FlowNodeTypeEnum.agent) {
    const skills = node.inputs.find((input) => input.key === NodeInputKeyEnum.skills)?.value;
    const issue = getWorkflowSandboxIssue({
      hasSkills: Array.isArray(skills) && skills.length > 0,
      useSandbox: Boolean(
        node.inputs.find((input) => input.key === NodeInputKeyEnum.useAgentSandbox)?.value
      )
    });
    if (issue === 'skills_unavailable') {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.skillSandboxRequired,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: NodeInputKeyEnum.skills
      });
    }
  }

  const isToolNode = document.executionEdges.some(
    (edge) => edge.target.kind === 'selectedTools' && edge.target.nodeId === node.nodeId
  );
  const skipNodeRequiredCheck = [
    FlowNodeTypeEnum.workflowStart,
    FlowNodeTypeEnum.pluginInput
  ].includes(node.flowNodeType);

  /** 单引用的空占位符也算未填写；数组引用只在整个列表为空时触发必填错误。 */
  const isReferenceValueMissing = (value: unknown, isArrayType: boolean) => {
    // 已填的非法格式交由引用检查报告，避免被必填错误掩盖。
    if (!Array.isArray(value)) return !hasConfiguredValue(value);
    if (value.length === 0) return true;
    if (isArrayType) return false;
    if (value.length === 2 && !Array.isArray(value[0])) {
      return typeof value[0] !== 'string' || !value[0] || !value[1];
    }
    return false;
  };

  for (const inputKey of getDuplicateWorkflowPortKeys(node.inputs)) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.inputKeyDuplicated,
      severity: 'error',
      nodeId: node.nodeId,
      inputKey
    });
  }
  for (const input of node.inputs) {
    // 流程开始不提供用户问题的配置界面，输入来自运行时 query 或调用参数。
    // 旧节点可能保留占位、失效引用或调试值；兼容这些存量值，不按普通输入预检。
    if (
      node.flowNodeType === FlowNodeTypeEnum.workflowStart &&
      input.key === NodeInputKeyEnum.userChatInput
    ) {
      continue;
    }

    const normalizedInput =
      isToolNode || input.key === NodeInputKeyEnum.userChatInput
        ? initToolInputTypeByDefaultMode(input, {
            allowUserChatInputAgentGenerated: isToolNode
          })
        : input;
    getWorkflowSecretReferences({
      flowNodeType: node.flowNodeType,
      input: normalizedInput
    }).forEach(({ value, valueType }) => {
      diagnostics.push(
        ...getWorkflowInputReferenceDiagnostics({
          document,
          nodeId: node.nodeId,
          input: { ...normalizedInput, value, valueType }
        })
      );
    });
    const selectedType = getSelectedInputRenderType(normalizedInput);
    if (selectedType === undefined) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.inputModeInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: input.key
      });
      continue;
    }

    // Agent 生成模式不会使用旧的手动值，不能要求预填或把残留引用当成实际输入。
    if (
      isToolNode &&
      isAgentGeneratedToolInput(normalizedInput) &&
      canInputBeAgentGenerated(normalizedInput)
    ) {
      continue;
    }

    const isUnusedConditionalLoopArray =
      node.flowNodeType === FlowNodeTypeEnum.loopRun &&
      input.key === NodeInputKeyEnum.loopRunInputArray &&
      node.inputs.find((item) => item.key === NodeInputKeyEnum.loopRunMode)?.value ===
        LoopRunModeEnum.conditional;
    // 条件循环不消费数组输入，和 Web 一样忽略其残留值。
    if (isUnusedConditionalLoopArray) continue;
    // 动态选项按选择器的“至少一个有效引用”规则统一检查，避免通用引用与节点检查重复报错。
    if (
      node.flowNodeType === FlowNodeTypeEnum.userSelect &&
      input.key === NodeInputKeyEnum.userSelectOptions &&
      nodeInputIsReference(normalizedInput)
    )
      continue;
    const meta = getInputAutomationMeta(node.flowNodeType, input.key);
    const defaultPolicy = meta?.defaultPolicy;
    const isExternalBinding =
      defaultPolicy === 'userRequired' || defaultPolicy === 'remoteValidated';
    const storedValue = input.value ?? input.defaultValue;
    const isDynamicJson =
      selectedType === FlowNodeInputTypeEnum.JSONEditor &&
      typeof storedValue === 'string' &&
      storedValue.includes('{{');
    // JSON 编辑器持久化文本，和执行时一样按目标类型转换；不改写画布或文档中的原值。
    const effectiveValue = getWorkflowInputValueForValidation({
      input: normalizedInput,
      value:
        selectedType === FlowNodeInputTypeEnum.JSONEditor && !isDynamicJson
          ? valueTypeFormat({ value: storedValue, valueType: input.valueType })
          : storedValue,
      automationMeta: meta
    });
    // 兼容历史密码结构后再校验当前格式；引用密钥也视为已配置。
    const shouldValidateSecret =
      selectedType === FlowNodeInputTypeEnum.password &&
      effectiveValue !== undefined &&
      effectiveValue !== null;
    const secretValue = shouldValidateSecret
      ? normalizeToolInputValue({ value: effectiveValue, inputType: 'secret' })
      : undefined;
    const isReference = isWorkflowInputReferenceForValidation({
      input: normalizedInput,
      flowNodeType: node.flowNodeType,
      value: storedValue
    });
    // 结构化密钥、表单选项、条件和更新项有专用的类型校验。纯文本允许插入任意可见输出。
    const checkedSeparately =
      (isToolNode &&
        node.flowNodeType === FlowNodeTypeEnum.httpRequest468 &&
        isToolParamInput(input)) ||
      (node.flowNodeType === FlowNodeTypeEnum.formInput &&
        input.key === NodeInputKeyEnum.userInputForms) ||
      (node.flowNodeType === FlowNodeTypeEnum.ifElseNode &&
        input.key === NodeInputKeyEnum.ifElseList) ||
      (node.flowNodeType === FlowNodeTypeEnum.variableUpdate &&
        input.key === NodeInputKeyEnum.updateList);
    if (strictReferences && !isReference && !skipNodeRequiredCheck && !checkedSeparately) {
      const refs = getWorkflowInputReferences({
        input: normalizedInput,
        flowNodeType: node.flowNodeType
      });
      if (refs.length)
        diagnostics.push(
          ...getWorkflowInputReferenceDiagnostics({
            document,
            nodeId: node.nodeId,
            input: { ...input, value: refs, valueType: undefined }
          })
        );
    }
    const isMissingValue = (() => {
      if (secretValue) return !isSecretValueConfigured(secretValue);
      return isReference
        ? isReferenceValueMissing(effectiveValue, !!input.valueType?.startsWith('array'))
        : !hasConfiguredValue(effectiveValue);
    })();
    const skipGenericRequiredCheck =
      skipNodeRequiredCheck ||
      (node.flowNodeType === FlowNodeTypeEnum.userSelect &&
        input.key === NodeInputKeyEnum.userSelectOptions) ||
      selectedType === FlowNodeInputTypeEnum.hidden ||
      selectedType === FlowNodeInputTypeEnum.off ||
      !input.valueType ||
      input.valueType === WorkflowIOValueTypeEnum.boolean ||
      // 静态模型必填由可选模型检查统一负责；CLI 生成不检查模型，动态引用仍执行结构校验。
      (!isReference &&
        (selectedType === FlowNodeInputTypeEnum.selectLLMModel ||
          isWorkflowSystemModelInput({ node, input }))) ||
      (node.flowNodeType === FlowNodeTypeEnum.code && input.canEdit);

    // 代码动态变量遵循 Web 的完整性检查，和通用必填规则分开，避免同一缺项重复报错。
    if (
      !skipNodeRequiredCheck &&
      node.flowNodeType === FlowNodeTypeEnum.code &&
      input.canEdit &&
      ![NodeInputKeyEnum.code, NodeInputKeyEnum.codeType, NodeInputKeyEnum.addInputParam].includes(
        input.key as NodeInputKeyEnum
      ) &&
      (!input.key ||
        !input.label ||
        !Array.isArray(input.value) ||
        isReferenceValueMissing(input.value, false))
    ) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.codeInputIncomplete,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: input.key
      });
      continue;
    }

    if (
      !skipGenericRequiredCheck &&
      input.required === true &&
      (!isExternalBinding ||
        (requireBindings && meta?.resourceKind && meta.resourceKind !== 'model')) &&
      isMissingValue
    ) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: input.key
      });
      continue;
    }
    if (shouldValidateSecret) {
      if (!secretValue) {
        diagnostics.push({
          code: WorkflowDiagnosticCodeEnum.inputValueSchemaInvalid,
          severity: 'error',
          nodeId: node.nodeId,
          inputKey: input.key
        });
        continue;
      }
      const reference = getSecretReferenceValue(secretValue);
      if (reference) {
        diagnostics.push(
          ...getWorkflowInputReferenceDiagnostics({
            document,
            nodeId: node.nodeId,
            input: { ...normalizedInput, value: reference }
          })
        );
        continue;
      }
      // 密文无法按明文字符串检查；明文 wrapper 与历史原始字符串共用下面的校验。
      if ('secret' in secretValue) continue;
    }
    const validationValue =
      secretValue && 'value' in secretValue ? secretValue.value : effectiveValue;
    if (!hasConfiguredValue(validationValue)) continue;
    // 编辑器变量替换后才能确定 JSON 的最终结构，静态阶段不能按未展开文本拒绝。
    if (isDynamicJson) continue;

    if (isReference) {
      diagnostics.push(
        ...getWorkflowInputReferenceDiagnostics({
          document,
          nodeId: node.nodeId,
          input: { ...normalizedInput, value: validationValue }
        })
      );
    } else if (!valueMatchesType(validationValue, input.valueType)) {
      diagnostics.push({
        code: WorkflowDiagnosticCodeEnum.inputValueTypeInvalid,
        severity: 'error',
        nodeId: node.nodeId,
        inputKey: input.key,
        params: { expected: input.valueType }
      });
    } else {
      const valueSchema = getNodeInputValueSchema({
        input,
        automationMeta: getInputAutomationMeta(node.flowNodeType, input.key)
      });
      if (valueSchema && !valueMatchesSchema(validationValue, valueSchema)) {
        diagnostics.push({
          code: WorkflowDiagnosticCodeEnum.inputValueSchemaInvalid,
          severity: 'error',
          nodeId: node.nodeId,
          inputKey: input.key
        });
      }
    }
  }

  for (const outputKey of getDuplicateWorkflowPortKeys(node.outputs)) {
    diagnostics.push({
      code: WorkflowDiagnosticCodeEnum.outputKeyDuplicated,
      severity: 'error',
      nodeId: node.nodeId,
      params: { outputKey }
    });
  }
};
