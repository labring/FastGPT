import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import {
  normalizeChatConfigTtsForRead,
  type AppTemplateSchemaType
} from '@fastgpt/global/core/app/type';
import {
  migrateWorkflowToCurrent,
  normalizeStoredWorkflowTtsForRead
} from '@fastgpt/global/common/workflow/migration';
import { filterWorkflowEdgesWithExistingNodes } from '@fastgpt/global/common/workflow/connection';
import { WorkflowReferenceSnapshotSchema } from '@fastgpt/global/core/workflow/type/io';

/**
 * 将模板内的历史工作流迁移为当前结构。
 *
 * 高级应用和工作流工具会迁移完整节点、连线与聊天配置；简易应用没有节点工作流，
 * 仅复用同一迁移器清理 chatConfig。未知模板类型保持原样，避免模板市场被单条外部数据拖垮。
 */
export const migrateAppTemplateWorkflowToCurrent = (
  template: AppTemplateSchemaType
): AppTemplateSchemaType => {
  if (!template.workflow || typeof template.workflow !== 'object') return template;

  if (template.type === AppTypeEnum.simple) {
    const migrated = migrateWorkflowToCurrent({
      nodes: [],
      edges: [],
      chatConfig: normalizeChatConfigTtsForRead(template.workflow.chatConfig)
    });

    return {
      ...template,
      workflow: {
        ...template.workflow,
        chatConfig: migrated.chatConfig
      }
    };
  }

  if (template.type !== AppTypeEnum.workflow && template.type !== AppTypeEnum.workflowTool) {
    return template;
  }

  const workflow = template.workflow;
  // 插件模板是不可信边界；单条坏快照不能触发严格迁移异常并清空整个模板目录。
  const rawReferenceSnapshots = Array.isArray(workflow.referenceSnapshots)
    ? workflow.referenceSnapshots
    : [];
  const referenceSnapshots = rawReferenceSnapshots.flatMap((snapshot) => {
    const parsed = WorkflowReferenceSnapshotSchema.safeParse(snapshot);
    return parsed.success ? [parsed.data] : [];
  });
  const migrated = migrateWorkflowToCurrent(
    normalizeStoredWorkflowTtsForRead({
      nodes: Array.isArray(workflow.nodes) ? workflow.nodes : [],
      edges: workflow.edges,
      chatConfig: workflow.chatConfig,
      referenceSnapshots
    })
  );

  return {
    ...template,
    workflow: { ...migrated, edges: filterWorkflowEdgesWithExistingNodes(migrated) }
  };
};
