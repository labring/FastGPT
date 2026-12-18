import type { UseToastOptions } from '@chakra-ui/react';
import type { MutableRefObject } from 'react';
import type { TFunction } from 'next-i18next';
import type { StoreWorkflow } from '@fastgpt/global/common/workflow/editor/protocol';
import { WorkflowIssueCode } from '@fastgpt/global/core/workflow/editor/issueCode';
import type { WorkflowRuntimePort } from '@fastgpt/global/core/workflow/editor/types';
import { getWorkflowIssueIdentity } from '@fastgpt/global/common/workflow/editor/utils';
import { workflowInputUsesSecretValues } from '@fastgpt/global/common/workflow/reference';
import { serializeRuntime } from '../codec';
import { getWorkflowModelCheckData } from '@/web/core/workflow/modelData';
import { checkWorkflowBeforeRunOrPublish } from '@/web/core/workflow/check/check';
import { getWorkflowSandboxCheckData } from '@/web/core/workflow/sandbox';
import {
  collectWorkflowErrorIssues,
  renderWorkflowIssueMessage
} from '@/web/core/workflow/issueView';
import type { WorkflowIssueLike } from '@/web/core/workflow/issueView';
import type { WorkflowLocalDraft } from '@/web/core/workflow/localDraft/storage';

type WorkflowRuntimeRef = MutableRefObject<WorkflowRuntimePort | null>;
type PendingSaveRevisionRef = MutableRefObject<number | undefined>;

export type WorkflowSaveRequest = {
  runtime: WorkflowRuntimePort;
  sessionId: string;
  appId: string;
  contentRevision: number;
  requestToken: number;
  data: StoreWorkflow;
  localDraft?: WorkflowLocalDraft;
  /** 本次保存请求快照对应的来源版本 ID；undefined 表示无明确单一云端来源（如旧本地草稿）。 */
  sourceVersionId?: string;
  /** 保存成功后由保存队列调用，把同一快照线的来源推进到新落库的 versionId。 */
  onSourceVersionAdvanced?: (versionId: string, submittedSourceVersionId?: string) => void;
};

type WorkflowSaveRequestInput = Omit<WorkflowSaveRequest, 'requestToken'>;
type WorkflowSaveRequestScope = {
  runtime: WorkflowRuntimePort | null;
  sessionId: string;
  appId: string;
};

type WorkflowPersistenceArgs = {
  runtimeRef: WorkflowRuntimeRef;
  pendingSaveRevisionRef: PendingSaveRevisionRef;
};

type WorkflowIssueMessage = { issue: WorkflowIssueLike; message: string };

/**
 * Core 和 Runtime 各自已去重。保留各自的明细，只跳过 Core 已覆盖的 Runtime 问题。
 * 跨来源匹配使用稳定语义键，忽略展示参数和文案。
 */
export const dedupeWorkflowIssueMessages = ({
  core,
  runtime
}: {
  core: readonly WorkflowIssueMessage[];
  runtime: readonly WorkflowIssueMessage[];
}): string[] => {
  const getIdentity = ({ issue }: WorkflowIssueMessage) =>
    getWorkflowIssueIdentity(
      {
        nodeId: 'nodeId' in issue ? issue.nodeId : '',
        code: issue.code,
        inputKey: issue.inputKey,
        params: issue.params
      },
      { ignoreDisplayParams: true }
    );
  const coreIssueKeys = new Set(core.map(getIdentity));
  return core
    .concat(runtime.filter((entry) => !coreIssueKeys.has(getIdentity(entry))))
    .map(({ message }) => message);
};

/** 只接受当前 Session、Runtime、应用与请求 token 的保存响应。 */
export const createWorkflowSaveCoordinator = () => {
  let requestToken = 0;
  let activeRequest: WorkflowSaveRequest | undefined;

  return {
    begin: (input: WorkflowSaveRequestInput): WorkflowSaveRequest => {
      const request = {
        ...input,
        requestToken: ++requestToken
      };
      activeRequest = request;
      return request;
    },
    invalidate: () => {
      requestToken += 1;
      activeRequest = undefined;
    },
    isCurrent: (request: WorkflowSaveRequest, scope: WorkflowSaveRequestScope) =>
      activeRequest === request &&
      request.requestToken === requestToken &&
      scope.runtime === request.runtime &&
      scope.sessionId === request.sessionId &&
      scope.appId === request.appId &&
      !request.runtime.isDisposed()
  };
};

/** 序列化当前 Runtime，并记住本次请求对应的内容版本供保存成功后回填。 */
export const serializeWorkflowData = ({
  runtimeRef,
  pendingSaveRevisionRef
}: WorkflowPersistenceArgs): StoreWorkflow | undefined => {
  const current = runtimeRef.current;
  if (!current || current.isDisposed()) return undefined;
  pendingSaveRevisionRef.current = current.getSavepoint().contentRevision;
  return serializeRuntime(current);
};

/**
 * 运行与发布共用的校验 gate：Core 完整检查结构、IO、模型和绑定，Runtime 补充编辑期引用与资源问题。
 * 模型权限按应用基线回查；异步检查期间文档或 Session 变化时丢弃结果，避免放行未检查的数据。
 * 普通保存直接使用 serializeWorkflowData。校验失败时标红并提示，拒绝运行或发布。
 * 发布方可在模型不可用时打开异常清单；hideTip 抑制全部错误反馈。
 */
export const prepareWorkflowForRunOrPublish = async ({
  runtimeRef,
  pendingSaveRevisionRef,
  hideTip = false,
  toast,
  t,
  appId,
  focusIssueNode,
  onUnavailableModel
}: WorkflowPersistenceArgs & {
  hideTip?: boolean;
  toast: (options?: UseToastOptions) => void;
  t: TFunction;
  appId?: string;
  focusIssueNode: (nodeId?: string) => void;
  onUnavailableModel?: () => void;
}): Promise<{ data: StoreWorkflow; hasUpcomingModelDeprecation: boolean } | undefined> => {
  const current = runtimeRef.current;
  if (!current || current.isDisposed()) return undefined;

  const contentRevision = current.getSavepoint().contentRevision;
  const { nodes, chatConfig } = current.getWorkflowData();
  const modelData = await getWorkflowModelCheckData({ nodes, chatConfig, appId }).catch(
    () => undefined
  );
  if (
    current.isDisposed() ||
    runtimeRef.current !== current ||
    current.getSavepoint().contentRevision !== contentRevision
  )
    return undefined;
  if (!modelData) {
    if (!hideTip) toast({ status: 'error', title: t('common:model_catalog_load_failed') });
    return undefined;
  }

  // 模型能力刷新不改变内容版本。鉴权返回后先刷新，再校验未经出站归一化的编辑快照。
  const runtimeErrors = collectWorkflowErrorIssues(current);
  const snapshot = current.getWorkflowData();
  const checked = checkWorkflowBeforeRunOrPublish({
    nodes: snapshot.nodes.map((node) => ({
      id: node.nodeId,
      position: node.position ?? { x: 0, y: 0 },
      data: { ...node, id: node.nodeId }
    })),
    edges: snapshot.edges,
    chatConfig: snapshot.chatConfig,
    modelData,
    sandbox: getWorkflowSandboxCheckData(),
    t
  });

  const nodesById = new Map(snapshot.nodes.map((node) => [node.nodeId, node]));
  const errors = runtimeErrors.filter((issue) => {
    // 运行和发布时，普通失效引用交给 Core 清理后校验，必填条件按清理后的值判断。
    switch (issue.code) {
      case WorkflowIssueCode.modelRequired:
      case WorkflowIssueCode.modelUnavailable:
      case WorkflowIssueCode.modelUnavailableShort:
        return false;
      case WorkflowIssueCode.invalidReference:
      case WorkflowIssueCode.invalidReferenceType:
      case WorkflowIssueCode.unreachableReference: {
        const node =
          'nodeId' in issue && typeof issue.nodeId === 'string'
            ? nodesById.get(issue.nodeId)
            : undefined;
        const input = node?.inputs.find(({ key }) => key === issue.inputKey);
        return !input || workflowInputUsesSecretValues(input, node?.flowNodeType);
      }
      default:
        return true;
    }
  });
  if (!checked.hasError && errors.length === 0) {
    focusIssueNode(undefined);
    pendingSaveRevisionRef.current = contentRevision;
    const data = serializeRuntime(current);
    if (!data) return undefined;
    return { data, hasUpcomingModelDeprecation: checked.hasUpcomingModelDeprecation };
  }

  if (!hideTip) {
    const firstErrorNodeId = snapshot.nodes.find(
      (node) =>
        checked.errorNodeIds.includes(node.nodeId) ||
        errors.some((issue) => 'nodeId' in issue && issue.nodeId === node.nodeId)
    )?.nodeId;
    if (firstErrorNodeId) focusIssueNode(firstErrorNodeId);
    toast({
      status: 'warning',
      title: t('common:core.workflow.Check Failed'),
      description: dedupeWorkflowIssueMessages({
        core: checked.errorIssueMessages,
        runtime: errors.map((issue) => ({
          issue,
          message: renderWorkflowIssueMessage(issue, t)
        }))
      })
        .slice(0, 3)
        .join('\n')
    });
    if (
      checked.errorIssueMessages.some(
        ({ issue }) => issue.code === WorkflowIssueCode.modelUnavailable
      )
    ) {
      onUnavailableModel?.();
    }
  }
  return undefined;
};
