import { i18nT } from '@fastgpt/global/common/i18n/utils';

/** 调度错误跨 Worker、断点和历史记录传递完整 key，由 HTTP 出口和前端按请求语言翻译。 */
export const workflowScheduleMessages = {
  stepLimit: i18nT('common:api_error.workflow_step_limit'),
  deadLoop: i18nT('common:api_error.workflow_dead_loop'),
  timeout: i18nT('common:api_error.workflow_timeout'),
  operationLimit: i18nT('common:api_error.workflow_operation_limit'),
  depthLimit: i18nT('common:api_error.workflow_depth_limit'),
  loopDepthLimit: i18nT('common:api_error.workflow_loop_depth_limit'),
  blocked: i18nT('common:api_error.workflow_blocked'),
  duplicateEntry: i18nT('common:api_error.workflow_duplicate_entry'),
  missingEntry: i18nT('common:api_error.workflow_missing_entry'),
  checkpointNode: i18nT('common:api_error.workflow_checkpoint_node'),
  checkpointEdge: i18nT('common:api_error.workflow_checkpoint_edge'),
  checkpointPlan: i18nT('common:api_error.workflow_checkpoint_plan'),
  started: i18nT('common:api_error.workflow_already_started'),
  signalConflict: i18nT('common:api_error.workflow_signal_conflict')
} as const;
