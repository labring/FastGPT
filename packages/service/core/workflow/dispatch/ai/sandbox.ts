import type { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  workflowSseEvent,
  type WorkflowResponseType
} from '@fastgpt/global/core/workflow/runtime/sse';
import { getRunningSandboxId } from '../../../ai/sandbox/utils/id';
import { getWorkflowContext } from '../context';

export type WorkflowSandboxPhase = 'lazyInit' | 'upgrading' | 'ready';

const noop = () => {};

/** 构造带连续重复状态合并与升级恢复语义的 Workflow Sandbox 状态推送器，供主链与 Pro Builder 共用。 */
export function createWorkflowSandboxPhaseReporter({
  sandboxId,
  workflowStreamResponse
}: {
  sandboxId: string;
  workflowStreamResponse?: WorkflowResponseType;
}) {
  let reportedPhase: WorkflowSandboxPhase | undefined;

  const report = (phase: WorkflowSandboxPhase) => {
    if (reportedPhase === phase) return;
    reportedPhase = phase;
    workflowStreamResponse?.(workflowSseEvent.sandboxStatus({ sandboxId, phase }));
  };

  return {
    report,
    onUpgrade: () => report('upgrading'),
    onUpgradeComplete: () => {
      if (reportedPhase === 'upgrading') {
        report('lazyInit');
      }
    }
  };
}

/**
 * 编排 Workflow AI 节点的虚拟机准备流程，并按会话归属推送准备、升级与就绪状态。
 *
 * - 物理层始终通过 `prepareRuntime` 复用根会话共享容器；
 * - 子应用/插件（`isChildApp === true`）跳过根级 `sandboxStatus` SSE，
 *   确保根应用自身沙盒配置是唯一的 UI 事实源；
 * - 根应用自身节点与 `skillEdit` 正常推送准备、升级与就绪状态，任何阶段失败均不误报就绪。
 */
export async function ensureWorkflowSandboxReadyForUse<T>({
  sourceType,
  sourceId,
  userId,
  isChildApp = false,
  prepareRuntime
}: {
  sourceType: ChatSourceTypeEnum;
  sourceId: string;
  userId: string;
  isChildApp?: boolean;
  prepareRuntime: (options: { onUpgrade: () => void; onUpgradeComplete: () => void }) => Promise<T>;
}): Promise<T> {
  const { workflowStreamResponse } = getWorkflowContext();
  if (isChildApp) {
    return prepareRuntime({ onUpgrade: noop, onUpgradeComplete: noop });
  }

  const sandboxId = getRunningSandboxId({ sourceType, sourceId, userId });
  const reporter = createWorkflowSandboxPhaseReporter({
    sandboxId,
    workflowStreamResponse
  });

  reporter.report('lazyInit');
  const runtime = await prepareRuntime({
    onUpgrade: reporter.onUpgrade,
    onUpgradeComplete: reporter.onUpgradeComplete
  });

  reporter.report('ready');
  return runtime;
}
