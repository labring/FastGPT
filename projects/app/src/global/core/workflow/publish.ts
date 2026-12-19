import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { WorkflowIssueCode } from '@fastgpt/global/core/workflow/editor/issueCode';
import type { WorkflowRuntimePort } from '@fastgpt/global/core/workflow/editor/types';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';
import { createWorkflowEditor } from '@fastgpt/global/common/workflow/editor/runtime/runtime';
import { getDuplicateWorkflowPortKeys } from '@fastgpt/global/common/workflow/connection';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { validateWorkflowForPublication } from '@fastgpt/workflow-core/validation';
import { createWorkflowCheckDocument } from './document';
import { materializeCanonicalWorkflow } from './materialize';

/** 模型诊断按当前团队目录重算，其余编辑器错误（包含文本插值）在发布时保留。 */
export const getPublishEditorErrors = (runtime: WorkflowRuntimePort) => {
  runtime.refreshIssues('all');
  const { issues, chatConfigIssues } = runtime.getWorkflowIssues();
  return [...issues, ...chatConfigIssues].filter(
    (issue) =>
      issue.level === 'error' &&
      issue.code !== WorkflowIssueCode.modelRequired &&
      issue.code !== WorkflowIssueCode.modelUnavailable &&
      issue.code !== WorkflowIssueCode.modelUnavailableShort
  );
};

/** 先检查模板合并会覆盖的原始端口，校验通过后用同一份输入输出发布。 */
export function prepareWorkflowPublication(workflow: CanonicalWorkflowData, type: AppTypeEnum) {
  if (type === AppTypeEnum.mcpToolSet || type === AppTypeEnum.httpToolSet) return;
  for (const { inputs, outputs } of workflow.nodes) {
    if (getDuplicateWorkflowPortKeys(inputs).length || getDuplicateWorkflowPortKeys(outputs).length)
      return i18nT('common:api_error.workflow_invalid_structure');
  }
  // 模板补全已经迁移到当前格式，直接派生编辑器字段和诊断，避免重复迁移。
  const runtime = createWorkflowEditor(materializeCanonicalWorkflow(workflow));
  try {
    const errors = getPublishEditorErrors(runtime);
    const { nodes, edges, chatConfig } = runtime.getWorkflowData();
    const { document, diagnostics } = createWorkflowCheckDocument({
      nodes: nodes.map((data) => ({ data })),
      edges,
      chatConfig,
      appType: type
    });
    const issues = [
      ...diagnostics,
      ...validateWorkflowForPublication(document, {
        modelCheck: { templates: moduleTemplatesFlat }
      })
    ];
    if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.debugToolNotAllowed))
      return i18nT('app:publish_remove_debug_tool_tip');
    if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.deadLoop))
      return i18nT('common:api_error.workflow_dead_loop');
    if (issues.some((issue) => issue.code === WorkflowDiagnosticCodeEnum.startCountInvalid))
      return i18nT('common:api_error.workflow_invalid_entry');
    if (
      issues.some(
        (issue) =>
          issue.code === WorkflowDiagnosticCodeEnum.referenceOutputNotFound ||
          issue.code === WorkflowDiagnosticCodeEnum.referenceSourceNotUpstream ||
          issue.code === WorkflowDiagnosticCodeEnum.referenceTypeMismatch
      ) ||
      errors.some((issue) => issue.code === WorkflowIssueCode.invalidReference)
    )
      return i18nT('common:api_error.workflow_invalid_reference');
    if (issues.some((issue) => issue.severity === 'error') || errors.length)
      return i18nT('common:core.workflow.Check Failed');

    // 仅提交本轮校验的可执行端口，保留原节点的版本、展示信息和工具配置。
    const checked = new Map(nodes.map((node) => [node.nodeId, node]));
    for (const node of workflow.nodes) {
      const data = checked.get(node.nodeId);
      if (!data) return i18nT('common:api_error.workflow_invalid_structure');
      node.inputs = data.inputs;
      node.outputs = data.outputs;
    }
  } finally {
    runtime.dispose();
  }
}
