import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import type { WorkflowExecutionEdge } from '@fastgpt/global/core/workflow/type/edge';
import { createExecutionEdgeValidator } from '../../src/edge/validation';

/** 单独检查已有边时读取当前文档，避免复用编辑前的拓扑。 */
export const assertExecutionEdge = (document: WorkflowDocument, edge: WorkflowExecutionEdge) => {
  const check = createExecutionEdgeValidator({
    edges: document.executionEdges,
    getNodeById: (nodeId) => document.nodes.find((node) => node.nodeId === nodeId),
    checkDuplicate: false
  });
  check(edge);
};
