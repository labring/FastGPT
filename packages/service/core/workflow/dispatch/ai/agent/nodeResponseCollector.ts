import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { isUnrecoverableWorkflowPersistenceError } from '../../../../chat/nodeResponseStorage';
import type { WorkflowNodeResponseContext } from '../../context/nodeResponse';
import type { WorkflowRuntimeSummaryType } from '../../type';
import { createWorkflowRuntimeSummary, summarizeRuntimeNodeResponses } from '../../utils/summary';

/**
 * 收集 Agent 内部持续产生的 nodeResponse。
 *
 * Agent 在一次节点运行中会产生多条内部详情。运行 Context 总会提供响应
 * Scope，详情逐条串行发布并释放；scope.publish 已写入当前层总账，这里只维护本 Agent 的摘要。
 */
export const createAgentNodeResponseCollector = ({
  nodeResponseSink,
  nodeResponseParentId
}: {
  nodeResponseSink: WorkflowNodeResponseContext;
  nodeResponseParentId?: string;
}) => {
  let workflowRuntimeSummary: WorkflowRuntimeSummaryType = createWorkflowRuntimeSummary();
  let writeQueue = Promise.resolve();
  let fatalError: unknown;

  const appendNodeResponse = (nodeResponse: ChatHistoryItemResType) => {
    workflowRuntimeSummary = summarizeRuntimeNodeResponses(workflowRuntimeSummary, [nodeResponse]);
    // 工作流 Agent 节点会将内部产生的主模型、工具、规划、追问和压缩步骤挂载到当前 Agent 根响应下；
    // 已自带 parentId 的步骤（如挂在具体工具下的 toolResponseCompress）保留自身层级。
    const parentId = nodeResponse.parentId ?? nodeResponseParentId;
    // Agent runtime 可能连续同步 append 多条详情，这里串行交给共享 sink，避免乱序。
    writeQueue = writeQueue
      .then(() =>
        nodeResponseSink.publish([
          {
            response: nodeResponse,
            ...(parentId !== undefined ? { parentId } : {})
          }
        ])
      )
      .then(
        () => undefined,
        (error) => {
          // 保留首个不可恢复持久化异常（含 DAL 6225 与权威响应 503），不被后续异步写覆盖并在 flush() 原样上抛，阻止外层继续落成功 Memo；
          // 普通详情失败仍保持降级语义，不阻断主流程与业务备忘。
          if (fatalError === undefined && isUnrecoverableWorkflowPersistenceError(error)) {
            fatalError = error;
          }
        }
      );
  };

  return {
    appendNodeResponse,
    flush: async () => {
      await writeQueue;
      if (fatalError !== undefined) throw fatalError;
    },
    getWorkflowRuntimeSummary: () => workflowRuntimeSummary
  };
};
