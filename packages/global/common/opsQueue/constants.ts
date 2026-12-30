/**
 * 运维看板 - 后台任务（BullMQ 队列）共享常量、元数据与异常事件域枚举。
 *
 * - 严格保持 browser-safe，供 `@fastgpt/dal`、`@fastgpt/service`、`projects/app` 共享单一事实源；
 * - 队列清单与 `@fastgpt/dal/redis/bullmq/names.ts` 的 `QueueNames` 通过编译期双向类型守卫强制 1:1 对齐。
 */

/** 队列任务/定时规则分页单页最大条数（严格有界防 Redis 大读）。 */
export const OPS_QUEUE_MAX_PAGE_SIZE = 50;

/** 队列任务/定时规则分页默认条数。 */
export const OPS_QUEUE_DEFAULT_PAGE_SIZE = 20;

/** 后台任务 5 大业务域分组。 */
export const OpsQueueDomainValues = [
  'dataset',
  'workflow',
  'cleanup',
  'ai_billing',
  'notification'
] as const;
export type OpsQueueDomain = (typeof OpsQueueDomainValues)[number];

/** 队列所属部署版本边界。 */
export const OpsQueueEditionValues = ['community', 'pro'] as const;
export type OpsQueueEdition = (typeof OpsQueueEditionValues)[number];

/** 队列投递语义（用于观测与文档约束，v1 不开放任何写操作）。 */
export const OpsQueueDeliverySemanticsValues = ['at_most_once', 'at_least_once'] as const;
export type OpsQueueDeliverySemantics = (typeof OpsQueueDeliverySemanticsValues)[number];

/** 实时队列任务详情支持的 4 类只读状态视图。 */
export const OpsQueueJobStateValues = ['failed', 'waiting', 'active', 'delayed'] as const;
export type OpsQueueJobState = (typeof OpsQueueJobStateValues)[number];

/**
 * 全部托管 BullMQ 队列清单（17 个开源活跃队列 + 7 个商业版专属活跃队列 + 1 个废弃队列 `websiteSync`）。
 * 顺序即看板默认展示顺序（按 5 大业务域分组）。
 */
export const OpsQueueNameValues = [
  // 1. 知识库域
  'datasetTraining',
  'datasetSync',
  'datasetPermissionSync',
  'collectionUpdate',
  'datasetVectorIndex',
  'websiteSync',

  // 2. 工作流域
  'workflowRealtime',
  'workflowAsync',

  // 3. 资源清理域
  's3FileDelete',
  'collectionDelete',
  'datasetDelete',
  'appDelete',
  'agentSkillDelete',
  'teamDelete',
  'teamMemberLeaveHandover',
  'accountCancellation',

  // 4. AI 与账务域
  'agentSkillCreate',
  'sandboxDiskCheck',
  'modelIssueScan',
  'usageSettlement',
  'evaluation',

  // 5. 通知与渠道域
  'wechatPoll',
  'wechatReply',
  'sendInform',
  'modelDeprecationInform'
] as const;
export type OpsQueueName = (typeof OpsQueueNameValues)[number];

const OPS_QUEUE_NAME_SET: ReadonlySet<string> = new Set(OpsQueueNameValues);

export const isOpsQueueName = (value: string): value is OpsQueueName =>
  OPS_QUEUE_NAME_SET.has(value);

/** 队列异常事件（`ops_events`, `domain: 'queue'`）操作类型封闭枚举。 */
export const OpsQueueEventOperationValues = [
  'job_failed',
  'job_stalled',
  'worker_error',
  'worker_closed',
  'worker_restart_failed'
] as const;
export type OpsQueueEventOperation = (typeof OpsQueueEventOperationValues)[number];

/** 队列异常事件（`ops_events`, `domain: 'queue'`）低基数错误分类封闭枚举。 */
export const OpsQueueErrorCategoryValues = [
  'job_final_failed',
  'job_transient_failed',
  'job_stalled',
  'worker_disconnected',
  'worker_error',
  'worker_restart_failed',
  'unknown'
] as const;
export type OpsQueueErrorCategory = (typeof OpsQueueErrorCategoryValues)[number];

/** 队列白名单投影与异常事件关联的业务实体类型。 */
export const OpsQueueRefTypeValues = [
  'dataset',
  'collection',
  'app',
  'skill',
  'team',
  'user',
  'workflow',
  'outlink',
  'sandbox',
  'evaluation',
  'inform'
] as const;
export type OpsQueueRefType = (typeof OpsQueueRefTypeValues)[number];

export type OpsQueueMetadata = {
  name: OpsQueueName;
  domain: OpsQueueDomain;
  edition: OpsQueueEdition;
  deprecated: boolean;
  deliverySemantics: OpsQueueDeliverySemantics;
  /** 失败后是否立即从 Redis 移除（为 true 时历史失败主要依赖 `ops_events` 留痕）。 */
  removesFailedJob: boolean;
  /** 队列排队滞留告警阈值（ms）。 */
  lagWarnMs: number;
  /** 队列排队滞留严重告警阈值（ms）。 */
  lagErrorMs: number;
};

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/**
 * 全部 25 个托管队列的静态元数据注册表（单一事实源）。
 * - 开源版可见 17 个 `edition: 'community'` 非废弃队列；
 * - 商业版额外可见 7 个 `edition: 'pro'` 队列；
 * - `websiteSync` 仅在 Redis 仍存在残留数据时动态展示。
 */
export const OPS_QUEUE_METADATA_MAP: Readonly<Record<OpsQueueName, OpsQueueMetadata>> = {
  // 1. 知识库域
  datasetTraining: {
    name: 'datasetTraining',
    domain: 'dataset',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 5 * MINUTE,
    lagErrorMs: 30 * MINUTE
  },
  datasetSync: {
    name: 'datasetSync',
    domain: 'dataset',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  datasetPermissionSync: {
    name: 'datasetPermissionSync',
    domain: 'dataset',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 5 * MINUTE,
    lagErrorMs: 30 * MINUTE
  },
  collectionUpdate: {
    name: 'collectionUpdate',
    domain: 'dataset',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: true,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },
  datasetVectorIndex: {
    name: 'datasetVectorIndex',
    domain: 'dataset',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: true,
    lagWarnMs: 15 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  websiteSync: {
    name: 'websiteSync',
    domain: 'dataset',
    edition: 'community',
    deprecated: true,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },

  // 2. 工作流域
  workflowRealtime: {
    name: 'workflowRealtime',
    domain: 'workflow',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_most_once',
    removesFailedJob: false,
    lagWarnMs: 10 * SECOND,
    lagErrorMs: 30 * SECOND
  },
  workflowAsync: {
    name: 'workflowAsync',
    domain: 'workflow',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_most_once',
    removesFailedJob: false,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },

  // 3. 资源清理域
  s3FileDelete: {
    name: 's3FileDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  collectionDelete: {
    name: 'collectionDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  datasetDelete: {
    name: 'datasetDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  appDelete: {
    name: 'appDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  agentSkillDelete: {
    name: 'agentSkillDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  teamDelete: {
    name: 'teamDelete',
    domain: 'cleanup',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  teamMemberLeaveHandover: {
    name: 'teamMemberLeaveHandover',
    domain: 'cleanup',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  accountCancellation: {
    name: 'accountCancellation',
    domain: 'cleanup',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },

  // 4. AI 与账务域
  agentSkillCreate: {
    name: 'agentSkillCreate',
    domain: 'ai_billing',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_most_once',
    removesFailedJob: false,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },
  sandboxDiskCheck: {
    name: 'sandboxDiskCheck',
    domain: 'ai_billing',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },
  modelIssueScan: {
    name: 'modelIssueScan',
    domain: 'ai_billing',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  },
  usageSettlement: {
    name: 'usageSettlement',
    domain: 'ai_billing',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },
  evaluation: {
    name: 'evaluation',
    domain: 'ai_billing',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 5 * MINUTE,
    lagErrorMs: 30 * MINUTE
  },

  // 5. 通知与渠道域
  wechatPoll: {
    name: 'wechatPoll',
    domain: 'notification',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: true,
    lagWarnMs: 1 * MINUTE,
    lagErrorMs: 5 * MINUTE
  },
  wechatReply: {
    name: 'wechatReply',
    domain: 'notification',
    edition: 'community',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 30 * SECOND,
    lagErrorMs: 2 * MINUTE
  },
  sendInform: {
    name: 'sendInform',
    domain: 'notification',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 2 * MINUTE,
    lagErrorMs: 10 * MINUTE
  },
  modelDeprecationInform: {
    name: 'modelDeprecationInform',
    domain: 'notification',
    edition: 'pro',
    deprecated: false,
    deliverySemantics: 'at_least_once',
    removesFailedJob: false,
    lagWarnMs: 10 * MINUTE,
    lagErrorMs: 60 * MINUTE
  }
};

/** 返回当前部署版本可见的队列清单（默认不含废弃队列，巡检总览需额外探测废弃队列残留时传入 `includeDeprecated: true`）。 */
export const getInspectableOpsQueueNames = ({
  isProService,
  includeDeprecated = false
}: {
  isProService: boolean;
  includeDeprecated?: boolean;
}): OpsQueueName[] =>
  OpsQueueNameValues.filter((name) => {
    const meta = OPS_QUEUE_METADATA_MAP[name];
    if (!includeDeprecated && meta.deprecated) return false;
    if (!isProService && meta.edition === 'pro') return false;
    return true;
  });

/** 判断指定队列是否在当前部署版本下允许被运维接口查询（废弃队列仅按残留或显式允许开放）。 */
export const isOpsQueueAllowedForEdition = ({
  queueName,
  isProService
}: {
  queueName: OpsQueueName;
  isProService: boolean;
}): boolean => {
  const meta = OPS_QUEUE_METADATA_MAP[queueName];
  if (!isProService && meta.edition === 'pro') return false;
  return true;
};
