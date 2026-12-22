/**
 * DAL 内部物理集合名目录（不对外导出）。
 *
 * 供集合声明与跨集合只读聚合查询共享单一事实源，避免在内核 `db/mongo/` 放置业务常量
 * 或在业务仓储中重复手写物理集合字符串。
 */
export const DAL_MONGO_COLLECTION_NAMES = {
  appVersions: 'app_versions',
  apps: 'apps',
  datasets: 'datasets',
  datasetCollections: 'dataset_collections',
  datasetDatas: 'dataset_datas',
  datasetParseChunks: 'dataset_parse_chunks',
  datasetQaTrainings: 'dataset_qa_trainings',
  datasetTrainingPauses: 'dataset_training_pauses',
  evals: 'evals',
  evalItems: 'eval_items',
  groupMembers: 'team_group_members',
  memberGroups: 'team_member_groups',
  orgMembers: 'team_org_members',
  orgs: 'team_orgs',
  teamMembers: 'team_members',
  teams: 'teams',
  users: 'users'
} as const;
