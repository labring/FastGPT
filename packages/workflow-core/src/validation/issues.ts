import {
  WorkflowDiagnosticCodeEnum,
  WorkflowCheckIssueCodeEnum
} from '@fastgpt/global/core/workflow/diagnostic/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import type { WorkflowDiagnostic } from '../domain/diagnostic';

const issueCodes: Partial<Record<WorkflowDiagnosticCodeEnum, WorkflowCheckIssueCodeEnum>> = {
  [WorkflowDiagnosticCodeEnum.skillSandboxRequired]:
    WorkflowCheckIssueCodeEnum.sandboxSkillUnavailable,
  [WorkflowDiagnosticCodeEnum.requiredInputMissing]: WorkflowCheckIssueCodeEnum.requiredInputEmpty,
  [WorkflowDiagnosticCodeEnum.extractFieldsRequired]:
    WorkflowCheckIssueCodeEnum.contextExtractEmpty,
  [WorkflowDiagnosticCodeEnum.variableUpdateTargetMissing]:
    WorkflowCheckIssueCodeEnum.requiredInputEmpty,
  [WorkflowDiagnosticCodeEnum.variableUpdateValueMissing]:
    WorkflowCheckIssueCodeEnum.requiredInputEmpty,
  [WorkflowDiagnosticCodeEnum.variableUpdateItemInvalid]:
    WorkflowCheckIssueCodeEnum.variableUpdateIncomplete,
  [WorkflowDiagnosticCodeEnum.conditionalLoopBreakRequired]:
    WorkflowCheckIssueCodeEnum.loopRunMissingBreak,
  [WorkflowDiagnosticCodeEnum.toolSetNotConfigured]:
    WorkflowCheckIssueCodeEnum.toolSetNotConfigured,
  [WorkflowDiagnosticCodeEnum.toolRequired]: WorkflowCheckIssueCodeEnum.toolCallEmpty,
  [WorkflowDiagnosticCodeEnum.codeInputIncomplete]: WorkflowCheckIssueCodeEnum.codeInputIncomplete,
  [WorkflowDiagnosticCodeEnum.toolInputConfigurationMissing]:
    WorkflowCheckIssueCodeEnum.toolWaitingConfig,
  [WorkflowDiagnosticCodeEnum.nodeNotReachable]: WorkflowCheckIssueCodeEnum.noUpstream,
  [WorkflowDiagnosticCodeEnum.nodeIsolated]: WorkflowCheckIssueCodeEnum.isolatedNode,
  [WorkflowDiagnosticCodeEnum.referenceFormatInvalid]: WorkflowCheckIssueCodeEnum.invalidReference,
  [WorkflowDiagnosticCodeEnum.referenceOutputNotFound]: WorkflowCheckIssueCodeEnum.invalidReference,
  [WorkflowDiagnosticCodeEnum.referenceSourceNotUpstream]:
    WorkflowCheckIssueCodeEnum.invalidReference,
  [WorkflowDiagnosticCodeEnum.modelRequired]: WorkflowCheckIssueCodeEnum.modelRequired,
  [WorkflowDiagnosticCodeEnum.modelUnavailable]: WorkflowCheckIssueCodeEnum.modelUnavailable,
  [WorkflowDiagnosticCodeEnum.modelUpcomingDeprecation]:
    WorkflowCheckIssueCodeEnum.modelUpcomingDeprecation
};

/** 共享编辑器稳定问题码，翻译和整图独有诊断由应用层展示。 */
export const getDiagnosticIssueCode = (
  diagnostic: WorkflowDiagnostic,
  node?: { flowNodeType: FlowNodeTypeEnum }
) => {
  const { code, inputKey, params } = diagnostic;
  if (params?.reason === 'invalid_reference') return WorkflowCheckIssueCodeEnum.invalidReference;
  if (
    code === WorkflowDiagnosticCodeEnum.requiredInputMissing &&
    node?.flowNodeType === FlowNodeTypeEnum.httpRequest468 &&
    inputKey === NodeInputKeyEnum.httpReqUrl
  )
    return WorkflowCheckIssueCodeEnum.httpUrlEmpty;
  if (
    code === WorkflowDiagnosticCodeEnum.nodeNotReachable &&
    params?.reason === 'unreachable_from_start'
  )
    return WorkflowCheckIssueCodeEnum.unreachableFromStart;
  if (
    code === WorkflowDiagnosticCodeEnum.formInputConfigurationInvalid &&
    params?.reason === 'empty'
  )
    return WorkflowCheckIssueCodeEnum.formInputEmpty;
  if (code === WorkflowDiagnosticCodeEnum.branchConfigurationInvalid) {
    if (node?.flowNodeType === FlowNodeTypeEnum.ifElseNode)
      return WorkflowCheckIssueCodeEnum.ifElseIncomplete;
    if (params?.reason === 'invalid_keys') return;
    const empty = params?.reason === 'empty';
    return node?.flowNodeType === FlowNodeTypeEnum.userSelect
      ? empty
        ? WorkflowCheckIssueCodeEnum.userSelectEmpty
        : WorkflowCheckIssueCodeEnum.userSelectValueEmpty
      : empty
        ? WorkflowCheckIssueCodeEnum.classifyQuestionEmpty
        : WorkflowCheckIssueCodeEnum.classifyQuestionValueEmpty;
  }
  return issueCodes[code];
};

/** 特殊节点的诊断定位与画布字段保持一致。 */
export const getDiagnosticInputKey = ({ code, inputKey }: WorkflowDiagnostic) => {
  if (code === WorkflowDiagnosticCodeEnum.codeInputIncomplete) return;
  if (code === WorkflowDiagnosticCodeEnum.toolRequired) return NodeInputKeyEnum.useAgentSandbox;
  return inputKey;
};
