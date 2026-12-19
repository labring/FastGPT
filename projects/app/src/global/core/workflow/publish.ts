import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { WorkflowIssueCode } from '@fastgpt/global/core/workflow/editor/issueCode';
import type { WorkflowRuntimePort } from '@fastgpt/global/core/workflow/editor/types';
import type { CanonicalWorkflowData } from '@fastgpt/global/core/workflow/migration/schema';
import { hydrateWorkflowEditor } from '@fastgpt/global/common/workflow/editor/protocol';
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

/** 在已通过基础结构检查的写入快照上复现编辑器检查。只把旧引用迁移写回，模板字段不写入数据库。 */
export function prepareWorkflowPublication(workflow: CanonicalWorkflowData, type: AppTypeEnum) {
  if (type === AppTypeEnum.mcpToolSet || type === AppTypeEnum.httpToolSet) return;
  const runtime = hydrateWorkflowEditor(materializeCanonicalWorkflow(workflow));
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
  } finally {
    runtime.dispose();
  }
}
