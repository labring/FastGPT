/** Redis DAL 管理的业务队列名称和稳定 job namespace。 */
export enum QueueNames {
  datasetSync = 'datasetSync',
  datasetPermissionSync = 'datasetPermissionSync',
  evaluation = 'evaluation',
  s3FileDelete = 's3FileDelete',
  collectionUpdate = 'collectionUpdate',
  datasetVectorIndex = 'datasetVectorIndex',
  usageSettlement = 'usageSettlement',
  datasetTraining = 'datasetTraining',
  agentSkillCreate = 'agentSkillCreate',
  sandboxDiskCheck = 'sandboxDiskCheck',
  modelIssueScan = 'modelIssueScan',

  // Workflow（阶段二启用独立 v2 队列隔离旧版消费者，v1 保留仅供滚动升级期只读排空）
  workflowRealtime = 'workflowRealtime',
  workflowRealtimeV2 = 'workflowRealtimeV2',
  workflowAsync = 'workflowAsync',
  workflowAsyncV2 = 'workflowAsyncV2',

  // Delete Queue
  collectionDelete = 'collectionDelete',
  datasetDelete = 'datasetDelete',
  appDelete = 'appDelete',
  agentSkillDelete = 'agentSkillDelete',
  teamDelete = 'teamDelete',
  accountCancellation = 'accountCancellation',
  modelDeprecationInform = 'modelDeprecationInform',
  sendInform = 'sendInform',

  // Publish
  wechatPoll = 'wechatPoll',
  wechatReply = 'wechatReply',

  /** @deprecated */
  websiteSync = 'websiteSync'
}

/** 工作流双车道队列清单（含阶段一遗留排空队列与阶段二隔离恢复队列，均纳入两阶段优雅停机排空）。 */
export const WORKFLOW_QUEUE_NAMES = [
  QueueNames.workflowRealtime,
  QueueNames.workflowRealtimeV2,
  QueueNames.workflowAsync,
  QueueNames.workflowAsyncV2
] as const;

const WORKFLOW_QUEUE_NAME_SET: ReadonlySet<string> = new Set(WORKFLOW_QUEUE_NAMES);

/** 判断队列名是否属于工作流双车道队列，用于启用优雅停机排空与防重放策略。 */
export const isWorkflowQueueName = (name: string): boolean => WORKFLOW_QUEUE_NAME_SET.has(name);
