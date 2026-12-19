import {
  documentToCanonical,
  prepareEditorDocument
} from '@fastgpt/global/common/workflow/editor/runtime/documentRules';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  WorkflowDiagnosticCodeEnum,
  WorkflowCheckIssueCodeEnum
} from '@fastgpt/global/core/workflow/diagnostic/constants';
import { checkWorkflowNodeResourceRules } from '@fastgpt/workflow-core/validation/resource';
import { getDiagnosticIssueCode } from '@fastgpt/workflow-core/validation/issues';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';
import { getDuplicateWorkflowPortKeys } from '@fastgpt/global/common/workflow/connection';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { validateWorkflowSnapshot } from '@fastgpt/workflow-core/validation/document';
import { materializeCanonicalWorkflow } from './materialize';

/** 先检查模板合并会覆盖的原始端口，校验通过后用同一份输入输出发布。 */
export function prepareWorkflowPublication(workflow: CanonicalWorkflowData, type: AppTypeEnum) {
  if (type === AppTypeEnum.mcpToolSet || type === AppTypeEnum.httpToolSet) return;
  for (const { inputs, outputs } of workflow.nodes) {
    if (getDuplicateWorkflowPortKeys(inputs).length || getDuplicateWorkflowPortKeys(outputs).length)
      return i18nT('common:api_error.workflow_invalid_structure');
  }
  const { nodes, edges, chatConfig } = documentToCanonical(
    prepareEditorDocument(materializeCanonicalWorkflow(workflow))
  );
  const { diagnostics: issues } = validateWorkflowSnapshot({
    nodes: nodes.map((data) => ({ data })),
    edges,
    chatConfig,
    appType: type
  });
  if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.debugToolNotAllowed))
    return i18nT('app:publish_remove_debug_tool_tip');
  if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.deadLoop))
    return i18nT('common:api_error.workflow_dead_loop');
  if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.startCountInvalid))
    return i18nT('common:api_error.workflow_invalid_entry');
  if (
    issues.some(
      (issue) =>
        getDiagnosticIssueCode(issue) === WorkflowCheckIssueCodeEnum.invalidReference ||
        issue.code === WorkflowDiagnosticCodeEnum.referenceTypeMismatch
    )
  )
    return i18nT('common:api_error.workflow_invalid_reference');
  if (
    issues.some((issue) => issue.severity === 'error') ||
    nodes.some((data) => checkWorkflowNodeResourceRules({ data }).length > 0)
  )
    return i18nT('common:core.workflow.Check Failed');

  // 仅提交本轮校验的可执行端口，保留原节点的版本、展示信息和工具配置。
  const checked = new Map(nodes.map((node) => [node.nodeId, node]));
  for (const node of workflow.nodes) {
    const data = checked.get(node.nodeId);
    if (!data) return i18nT('common:api_error.workflow_invalid_structure');
    node.inputs = data.inputs;
    node.outputs = data.outputs;
  }
}
