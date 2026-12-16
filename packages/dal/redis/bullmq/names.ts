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

  // Delete Queue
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
