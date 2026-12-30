import type { OpsQueueName } from '@fastgpt/global/common/opsQueue/constants';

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

  // Workflow
  workflowRealtime = 'workflowRealtime',
  workflowAsync = 'workflowAsync',

  // Delete Queue
  collectionDelete = 'collectionDelete',
  datasetDelete = 'datasetDelete',
  appDelete = 'appDelete',
  agentSkillDelete = 'agentSkillDelete',
  teamDelete = 'teamDelete',
  teamMemberLeaveHandover = 'teamMemberLeaveHandover',
  accountCancellation = 'accountCancellation',
  modelDeprecationInform = 'modelDeprecationInform',
  sendInform = 'sendInform',

  // Publish
  wechatPoll = 'wechatPoll',
  wechatReply = 'wechatReply',

  /** @deprecated */
  websiteSync = 'websiteSync'
}

/** 工作流双车道队列清单（在线实时对话与后台定时/异步调度物理隔离）。 */
export const WORKFLOW_QUEUE_NAMES = [
  QueueNames.workflowRealtime,
  QueueNames.workflowAsync
] as const;

const WORKFLOW_QUEUE_NAME_SET: ReadonlySet<string> = new Set(WORKFLOW_QUEUE_NAMES);

/** 判断队列名是否属于工作流双车道队列，用于启用优雅停机排空与防重放策略。 */
export const isWorkflowQueueName = (name: string): boolean => WORKFLOW_QUEUE_NAME_SET.has(name);

type AssertExactUnion<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
// 编译期双向校验：QueueNames 与全局 OpsQueueName 必须严格 1:1 对齐，新增队列时必须同步元数据与白名单投影。
const _assertOpsQueueNameParity: AssertExactUnion<`${QueueNames}`, OpsQueueName> = true;
void _assertOpsQueueNameParity;
