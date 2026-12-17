import type { WorkflowDocument } from '@fastgpt/global/core/workflow/type/document';
import { createWorkflowDocument } from './document';
import { addNodeFromTemplate, type AddNodeDependencies } from '../node/add';

export const WORKFLOW_START_NODE_ID = 'start';

/** 创建与 FastGPT Web 默认结构一致的空工作流。 */
export const createDefaultWorkflowDocument = async ({
  app = {},
  dependencies
}: {
  app?: WorkflowDocument['app'];
  dependencies: AddNodeDependencies;
}) => {
  const document = createWorkflowDocument({ app });
  const workflowStartResult = await addNodeFromTemplate({
    document,
    template: { kind: 'builtin', templateId: 'workflow-start' },
    nodeId: WORKFLOW_START_NODE_ID,
    position: { x: 560, y: 120 },
    dependencies
  });

  return {
    document,
    nodeIds: workflowStartResult.nodeIds,
    warnings: workflowStartResult.warnings
  };
};
