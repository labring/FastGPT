import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { isNestedChildSystemNodeType } from '@fastgpt/global/core/workflow/node/constant';
import {
  WorkflowDiagnosticCodeEnum as Code,
  WorkflowCheckIssueCodeEnum
} from '@fastgpt/global/core/workflow/diagnostic/constants';
import { workflowSystemModelSlots } from '@fastgpt/global/core/workflow/model/constants';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { checkWorkflowNodeResourceRules } from '../validation/resource';
import { getWorkflowInputNameParams } from '@fastgpt/global/common/workflow/editor/utils';
import type {
  WorkflowConfigIssue,
  WorkflowEnvironment
} from '@fastgpt/global/core/workflow/editor/types';
import type {
  WorkflowCheckIssue,
  StoreNodeItemType
} from '@fastgpt/global/core/workflow/type/node';
import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import type {
  GraphIndex,
  DocumentReadApi
} from '@fastgpt/global/common/workflow/editor/runtime/types';
import type { WorkflowDiagnostic } from '../domain/diagnostic';
import { checkWorkflowModels } from '../validation/model';
import { getDiagnosticIssueCode, getDiagnosticInputKey } from '../validation/issues';
import { getNodeConnectionDiagnostic, validateWorkflowNode } from '../validation/index';

type IssueRuleInput = {
  document: WorkflowDocument;
  graph: GraphIndex;
  isSourceEdgeValid: DocumentReadApi['isSourceEdgeValid'];
  reachableNodeIds: ReadonlySet<string>;
  environment: WorkflowEnvironment;
};

/** 模型和聊天配置共用发布端的目录判定，未加载目录时保持编辑器的空状态。 */
const modelIssues = ({ document, environment }: IssueRuleInput, node?: StoreNodeItemType) =>
  environment.models
    ? checkWorkflowModels({
        document: {
          ...document,
          nodes: node ? [node] : [],
          chatConfig: node ? {} : document.chatConfig
        },
        templates: moduleTemplatesFlat,
        modelData: {
          references: environment.models,
          defaultModelIds: environment.defaultModelIds ?? {}
        }
      })
    : [];

/** 只负责把 Core 诊断定位到编辑器字段，不对输入值重新判定。 */
export const collectNodeIssues = (
  context: IssueRuleInput,
  node: StoreNodeItemType
): WorkflowCheckIssue[] => {
  const { document, environment, reachableNodeIds, graph } = context;
  const nodeId = node.nodeId;
  const diagnostics: WorkflowDiagnostic[] = modelIssues(context, node);
  validateWorkflowNode({ document, node, diagnostics, requireBindings: true });
  const hasIncoming = graph.byTarget.get(nodeId)?.some(context.isSourceEdgeValid) ?? false;
  const connection = getNodeConnectionDiagnostic({
    node,
    reachableNodeIds,
    hasIncoming,
    connected: hasIncoming || !!graph.bySource.get(nodeId)?.some(context.isSourceEdgeValid)
  });
  // 容器自动生成的起点在编辑中允许暂时孤立。正式发布仍检查全部入口。
  if (
    connection &&
    !(connection.code === Code.nodeIsolated && isNestedChildSystemNodeType(node.flowNodeType))
  )
    diagnostics.push(connection);
  const issues: WorkflowCheckIssue[] = checkWorkflowNodeResourceRules({
    data: node,
    sandbox: {
      showSandbox: environment.sandbox.configured,
      enableSandbox: environment.sandbox.planSupported
    }
  }).map(({ code, inputKey, params }) => ({
    nodeId,
    level: 'error',
    inputKey,
    params,
    code:
      code === WorkflowCheckIssueCodeEnum.sandboxSystemUnavailable
        ? 'sandbox_not_configured'
        : code === WorkflowCheckIssueCodeEnum.sandboxPlanUnavailable
          ? 'sandbox_plan_not_supported'
          : code
  }));
  for (const diagnostic of diagnostics) {
    const { code: kind, params, severity: level } = diagnostic;
    const inputKey = getDiagnosticInputKey(diagnostic);
    let code: WorkflowCheckIssue['code'] | undefined = getDiagnosticIssueCode(diagnostic, node);
    if (kind === Code.referenceTypeMismatch) code = 'invalid_reference_type';
    if (kind === Code.referenceSourceNotUpstream) code = 'unreachable_reference';
    if (!code) continue;
    const issue: WorkflowCheckIssue = { code, nodeId, level, ...(inputKey ? { inputKey } : {}) };
    const input = node.inputs.find((input) => input.key === inputKey);
    const field = params?.field ?? inputKey?.match(/\.(variable|value)$/)?.[1];
    if (field === 'variable' || field === 'value') {
      issue.params = {
        ...(inputKey?.startsWith(NodeInputKeyEnum.updateList) ? { field } : {}),
        inputNameKey: field === 'variable' ? 'common:core.workflow.variable' : 'common:value'
      };
    } else if (
      inputKey &&
      (kind === Code.requiredInputMissing ||
        kind === Code.modelRequired ||
        kind === Code.modelUnavailable ||
        kind === Code.modelUpcomingDeprecation ||
        code === 'invalid_reference' ||
        code === 'invalid_reference_type' ||
        code === 'unreachable_reference')
    ) {
      const key = typeof params?.slotKey === 'string' ? params.slotKey : inputKey;
      const inputNameKey = workflowSystemModelSlots.find(
        ({ modelIdKey, legacyKey }) => key === modelIdKey || key === legacyKey
      )?.label;
      issue.params =
        getWorkflowInputNameParams({ node, input: key === inputKey && input ? input : { key } }) ??
        (inputNameKey ? { inputNameKey } : { inputName: key });
      if (typeof params?.model === 'string')
        Object.assign(issue.params, { model: params.model, nodeName: node.name });
    }
    issues.push(issue);
  }
  return issues;
};

/** 聊天模型错误定位到全局配置，不挂到画布节点。 */
export const collectConfigIssues = (context: IssueRuleInput): WorkflowConfigIssue[] =>
  modelIssues(context).map(({ code, severity, params, path }) => {
    const inputNameKey =
      path?.[1] === 'questionGuide'
        ? 'common:core.app.Question Guide'
        : 'common:core.app.tts.Speech model';
    return {
      level: severity,
      code:
        code === Code.modelUnavailable
          ? 'model_unavailable_short'
          : code === Code.modelRequired
            ? 'model_required'
            : 'model_upcoming_deprecation',
      inputKey: inputNameKey,
      params: {
        inputNameKey,
        ...(typeof params?.model === 'string' ? { model: params.model } : {})
      }
    };
  });
