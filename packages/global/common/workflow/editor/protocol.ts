import {
  CanonicalWorkflowDataSchema,
  type CanonicalWorkflowData
} from '../../../core/workflow/migration/schema';
import { migrateWorkflowForEditor } from '../migration';
import { StoreWorkflowInputSchema } from '../../../core/workflow/migration/legacy/schema';
import type { WorkflowRuntimePort } from '../../../core/workflow/editor/types';

export type StoreWorkflow = CanonicalWorkflowData;

/** 编辑器输入边界，迁移历史结构并保留详情接口回填的工具字段。 */
export const migrateStoreWorkflow = (input: unknown): CanonicalWorkflowData => {
  return migrateWorkflowForEditor(StoreWorkflowInputSchema.parse(input));
};

/** 读取 runtime 的持久化数据并再次通过 canonical schema，移除 runtime-only 字段。 */
export const serializeWorkflowEditor = (editor: WorkflowRuntimePort): StoreWorkflow => {
  return CanonicalWorkflowDataSchema.parse(editor.getWorkflowData());
};
