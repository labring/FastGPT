/**
 * 后台任务（BullMQ）白名单脱敏投影与错误信息清洗：
 * - 通过 `Record<OpsQueueName, QueueJobDataProjector>` 穷举声明全部 25 个队列的允许字段；
 * - 强制屏蔽 `wechatReply` 消息正文 / `contextToken` / `bindingKey` / 外部 `userId`、`sendInform` AES 密文等敏感载荷；
 * - 绝不向 API、前端或 `ops_events` 透传裸 `job.data`。
 */
import type { OpsQueueName, OpsQueueRefType } from '@fastgpt/global/common/opsQueue/constants';
import type { OpsQueueJobMetaField } from '@fastgpt/global/common/opsQueue/type';
import { isValidEntityId, normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';

export type RawOpsQueueTargetRef = {
  type: OpsQueueRefType;
  id: string;
};

export type ProjectedQueueJobData = {
  refs: RawOpsQueueTargetRef[];
  meta: OpsQueueJobMetaField[];
  traceId?: string;
  teamId?: string;
  userId?: string;
  primarySource?: RawOpsQueueTargetRef;
  targetSummary?: string;
};

const MAX_ERROR_MESSAGE_LENGTH = 1_000;
const MAX_STACKTRACE_FRAMES = 8;
const MAX_STACKTRACE_LINE_LENGTH = 400;
const MAX_SCALAR_DISPLAY_LENGTH = 128;

const URL_CREDENTIAL_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]*):([^/\s@]+)@/g;
const AUTH_SCHEME_RE = /\b((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const KV_SECRET_RE =
  /\b((?:access_|refresh_|id_|auth_|client_)?(?:password|passwd|secret|token|apikey|api_key|authorization|contexttoken|cookie)["']?)\s*([=:])\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|[^\s,;'"`}]+)/gi;

const toSafeString = (
  value: unknown,
  maxLength = MAX_SCALAR_DISPLAY_LENGTH
): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
};

const toSafeEntityId = (value: unknown): string | undefined => {
  const str = toSafeString(value, 64);
  if (!str) return undefined;
  return isValidEntityId(str) ? normalizeEntityId(str) : str;
};

const toSafeNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const toSafeIsoFromMs = (value: unknown): string | undefined => {
  const ms = toSafeNumber(value);
  if (ms === undefined || ms <= 0) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
};

/** 对 S3 对象 key / prefix 做路径级脱敏：保留前两段逻辑前缀（如 `dataset/<id>/...`），避免透出长文件名或敏感路径。 */
const summarizeS3Path = (rawPath: string): string => {
  const normalized = rawPath.replace(/^\/+/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 2) return normalized.slice(0, 96);
  return `${segments[0]}/${segments[1]}/…`;
};

const buildProjectedResult = ({
  refs = [],
  meta = [],
  traceId,
  teamId,
  userId
}: {
  refs?: RawOpsQueueTargetRef[];
  meta?: OpsQueueJobMetaField[];
  traceId?: string;
  teamId?: string;
  userId?: string;
}): ProjectedQueueJobData => {
  // 同一 `(type, id)` 去重保序
  const seen = new Set<string>();
  const uniqueRefs: RawOpsQueueTargetRef[] = [];
  for (const ref of refs) {
    if (!ref.id) continue;
    const key = `${ref.type}:${ref.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueRefs.push(ref);
  }

  const resolvedTeamId = teamId ?? uniqueRefs.find((ref) => ref.type === 'team')?.id;
  const resolvedUserId = userId ?? uniqueRefs.find((ref) => ref.type === 'user')?.id;
  const primarySource =
    uniqueRefs.find((ref) => ref.type !== 'team' && ref.type !== 'user') ?? uniqueRefs[0];

  const summaryParts = [
    ...uniqueRefs.slice(0, 3).map((ref) => `${ref.type}=${ref.id}`),
    ...meta.slice(0, 2).map((field) => `${field.key}=${field.value}`)
  ];

  return {
    refs: uniqueRefs,
    meta,
    ...(traceId ? { traceId } : {}),
    ...(resolvedTeamId ? { teamId: resolvedTeamId } : {}),
    ...(resolvedUserId ? { userId: resolvedUserId } : {}),
    ...(primarySource ? { primarySource } : {}),
    ...(summaryParts.length > 0 ? { targetSummary: summaryParts.join(', ') } : {})
  };
};

type QueueJobDataProjector = (raw: Record<string, unknown>) => ProjectedQueueJobData;

/**
 * 全部 25 个受管队列的白名单投影器（TypeScript 穷举约束，新增队列未声明投影器将直接编译报错）。
 */
const QUEUE_JOB_DATA_PROJECTORS: Readonly<Record<OpsQueueName, QueueJobDataProjector>> = {
  // 1. 知识库域
  datasetTraining: (raw) => {
    const collectionId = toSafeEntityId(raw.collectionId);
    return buildProjectedResult({
      refs: collectionId ? [{ type: 'collection', id: collectionId }] : []
    });
  },
  datasetSync: (raw) => {
    const datasetId = toSafeEntityId(raw.datasetId);
    const meta: OpsQueueJobMetaField[] = [];
    const scheduledFor = toSafeIsoFromMs(raw.scheduledFor);
    if (scheduledFor) meta.push({ key: 'scheduledFor', value: scheduledFor });
    const advancedTo = toSafeIsoFromMs(raw.advancedTo);
    if (advancedTo) meta.push({ key: 'advancedTo', value: advancedTo });
    return buildProjectedResult({
      refs: datasetId ? [{ type: 'dataset', id: datasetId }] : [],
      meta
    });
  },
  datasetPermissionSync: (raw) => {
    const datasetId = toSafeEntityId(raw.datasetId);
    const refs: RawOpsQueueTargetRef[] = datasetId ? [{ type: 'dataset', id: datasetId }] : [];
    const meta: OpsQueueJobMetaField[] = [];
    if (Array.isArray(raw.collectionIds)) {
      const validCollectionIds = raw.collectionIds
        .map((id) => toSafeEntityId(id))
        .filter((id): id is string => Boolean(id));
      meta.push({ key: 'collectionCount', value: String(validCollectionIds.length) });
      for (const collectionId of validCollectionIds.slice(0, 3)) {
        refs.push({ type: 'collection', id: collectionId });
      }
    }
    return buildProjectedResult({
      refs,
      meta,
      traceId: toSafeString(raw.traceId, 128)
    });
  },
  collectionUpdate: (raw) => {
    const collectionId = toSafeEntityId(raw.collectionId);
    const datasetId = toSafeEntityId(raw.datasetId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (collectionId) refs.push({ type: 'collection', id: collectionId });
    if (datasetId) refs.push({ type: 'dataset', id: datasetId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  datasetVectorIndex: (raw) => {
    const datasetId = toSafeEntityId(raw.datasetId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (datasetId) refs.push({ type: 'dataset', id: datasetId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  websiteSync: (raw) => {
    // 废弃队列 fail-closed：仅提取合法 24-hex 实体定位 ID，其余未知历史字段一律丢弃。
    const refs: RawOpsQueueTargetRef[] = [];
    const pushIfHex = (type: OpsQueueRefType, value: unknown) => {
      if (typeof value === 'string' && isValidEntityId(value.trim())) {
        refs.push({ type, id: normalizeEntityId(value.trim()) });
      }
    };
    pushIfHex('dataset', raw.datasetId);
    pushIfHex('collection', raw.collectionId);
    pushIfHex('team', raw.teamId);
    return buildProjectedResult({ refs });
  },

  // 2. 工作流域
  workflowRealtime: (raw) => {
    const runId = toSafeString(raw.runId, 128);
    const meta: OpsQueueJobMetaField[] = [];
    const kind = toSafeString(raw.kind, 32);
    if (kind) meta.push({ key: 'kind', value: kind });
    const epoch = toSafeNumber(raw.epoch);
    if (epoch !== undefined) meta.push({ key: 'epoch', value: String(epoch) });
    return buildProjectedResult({
      refs: runId ? [{ type: 'workflow', id: runId }] : [],
      meta
    });
  },
  workflowAsync: (raw) => {
    const appId = toSafeEntityId(raw.appId);
    const meta: OpsQueueJobMetaField[] = [];
    const kind = toSafeString(raw.kind, 32);
    if (kind) meta.push({ key: 'kind', value: kind });
    const slotTime = toSafeIsoFromMs(raw.slotTime);
    if (slotTime) meta.push({ key: 'slotTime', value: slotTime });
    const epoch = toSafeNumber(raw.epoch);
    if (epoch !== undefined) meta.push({ key: 'epoch', value: String(epoch) });
    const publishedVersionId = toSafeEntityId(raw.publishedVersionId);
    if (publishedVersionId) meta.push({ key: 'versionId', value: publishedVersionId });
    return buildProjectedResult({
      refs: appId ? [{ type: 'app', id: appId }] : [],
      meta
    });
  },

  // 3. 资源清理域
  s3FileDelete: (raw) => {
    const meta: OpsQueueJobMetaField[] = [];
    const bucketName = toSafeString(raw.bucketName, 64);
    if (bucketName) meta.push({ key: 'bucket', value: bucketName });
    const ttlId = toSafeEntityId(raw.ttlId);
    if (ttlId) meta.push({ key: 'ttlId', value: ttlId });
    if (Array.isArray(raw.keys) && raw.keys.length > 0) {
      meta.push({ key: 'keysCount', value: String(raw.keys.length) });
    } else if (typeof raw.prefix === 'string' && raw.prefix.trim()) {
      meta.push({ key: 'prefix', value: summarizeS3Path(raw.prefix.trim()) });
    } else if (typeof raw.key === 'string' && raw.key.trim()) {
      meta.push({ key: 'objectScope', value: summarizeS3Path(raw.key.trim()) });
    }
    return buildProjectedResult({ meta });
  },
  collectionDelete: (raw) => {
    const datasetId = toSafeEntityId(raw.datasetId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (datasetId) refs.push({ type: 'dataset', id: datasetId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  datasetDelete: (raw) => {
    const datasetId = toSafeEntityId(raw.datasetId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (datasetId) refs.push({ type: 'dataset', id: datasetId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  appDelete: (raw) => {
    const appId = toSafeEntityId(raw.appId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (appId) refs.push({ type: 'app', id: appId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  agentSkillDelete: (raw) => {
    const skillId = toSafeEntityId(raw.skillId);
    const teamId = toSafeEntityId(raw.teamId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (skillId) refs.push({ type: 'skill', id: skillId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    return buildProjectedResult({ refs, teamId });
  },
  teamDelete: (raw) => {
    const teamId = toSafeEntityId(raw.teamId);
    return buildProjectedResult({
      refs: teamId ? [{ type: 'team', id: teamId }] : [],
      teamId
    });
  },
  teamMemberLeaveHandover: (raw) => {
    const teamId = toSafeEntityId(raw.teamId);
    const taskId = toSafeEntityId(raw.taskId);
    const meta: OpsQueueJobMetaField[] = [];
    if (taskId) meta.push({ key: 'taskId', value: taskId });
    return buildProjectedResult({
      refs: teamId ? [{ type: 'team', id: teamId }] : [],
      meta,
      teamId
    });
  },
  accountCancellation: (raw) => {
    const userId = toSafeEntityId(raw.userId);
    const meta: OpsQueueJobMetaField[] = [];
    const source = toSafeString(raw.source, 32);
    if (source) meta.push({ key: 'source', value: source });
    const cancellationId = toSafeEntityId(raw.cancellationId);
    if (cancellationId) meta.push({ key: 'cancellationId', value: cancellationId });
    const waitingSince = toSafeIsoFromMs(raw.waitingTeamDeletionSince);
    if (waitingSince) meta.push({ key: 'waitingSince', value: waitingSince });
    return buildProjectedResult({
      refs: userId ? [{ type: 'user', id: userId }] : [],
      meta,
      userId
    });
  },

  // 4. AI 与账务域
  agentSkillCreate: (raw) => {
    const skillId = toSafeEntityId(raw.skillId);
    const teamId = toSafeEntityId(raw.teamId);
    const tmbId = toSafeEntityId(raw.tmbId);
    const refs: RawOpsQueueTargetRef[] = [];
    if (skillId) refs.push({ type: 'skill', id: skillId });
    if (teamId) refs.push({ type: 'team', id: teamId });
    const meta: OpsQueueJobMetaField[] = tmbId ? [{ key: 'tmbId', value: tmbId }] : [];
    return buildProjectedResult({ refs, meta, teamId });
  },
  sandboxDiskCheck: (raw) => {
    const sandboxId = toSafeString(raw.sandboxId, 128);
    const meta: OpsQueueJobMetaField[] = [];
    const claimName = toSafeString(raw.claimName, 128);
    if (claimName) meta.push({ key: 'claimName', value: claimName });
    const sourceType = toSafeString(raw.sourceType, 32);
    if (sourceType) meta.push({ key: 'sourceType', value: sourceType });
    return buildProjectedResult({
      refs: sandboxId ? [{ type: 'sandbox', id: sandboxId }] : [],
      meta
    });
  },
  modelIssueScan: (raw) => {
    const scope = toSafeString(raw.scope, 16);
    const teamId = scope === 'team' ? toSafeEntityId(raw.teamId) : undefined;
    const meta: OpsQueueJobMetaField[] = [];
    if (scope) meta.push({ key: 'scope', value: scope });

    const countWindowModels = (win: unknown): number => {
      if (!isPlainRecord(win)) return 0;
      const changesCount = isPlainRecord(win.changes) ? Object.keys(win.changes).length : 0;
      const reconCount = isPlainRecord(win.reconciliations)
        ? Object.keys(win.reconciliations).length
        : 0;
      return changesCount + reconCount;
    };
    const modelCount = countWindowModels(raw.delta) + countWindowModels(raw.reconciliation);
    if (modelCount > 0) meta.push({ key: 'modelCount', value: String(modelCount) });

    return buildProjectedResult({
      refs: teamId ? [{ type: 'team', id: teamId }] : [],
      meta,
      teamId
    });
  },
  usageSettlement: (raw) => {
    const teamId = toSafeEntityId(raw.teamId);
    return buildProjectedResult({
      refs: teamId ? [{ type: 'team', id: teamId }] : [],
      teamId
    });
  },
  evaluation: (raw) => {
    const evalId = toSafeEntityId(raw.evalId);
    return buildProjectedResult({
      refs: evalId ? [{ type: 'evaluation', id: evalId }] : []
    });
  },

  // 5. 通知与渠道域（强制屏蔽敏感载荷）
  wechatPoll: (raw) => {
    const shareId = toSafeString(raw.shareId, 128);
    return buildProjectedResult({
      refs: shareId ? [{ type: 'outlink', id: shareId }] : []
    });
  },
  wechatReply: (raw) => {
    // 强制脱敏红线：绝不透出 items 消息正文、contextToken、bindingKey 与外部 userId。
    const shareId = toSafeString(raw.shareId, 128);
    const meta: OpsQueueJobMetaField[] = [];
    const lastMsgId = toSafeString(raw.lastMsgId, 96);
    if (lastMsgId) meta.push({ key: 'lastMsgId', value: lastMsgId });
    if (Array.isArray(raw.items)) {
      meta.push({ key: 'itemCount', value: String(raw.items.length) });
    }
    return buildProjectedResult({
      refs: shareId ? [{ type: 'outlink', id: shareId }] : [],
      meta
    });
  },
  sendInform: (raw) => {
    // 强制脱敏红线：绝不解密、绝不透传 AES-256-GCM 密文 payload。
    const channel = raw.channel === 'external' || raw.channel === 'inApp' ? raw.channel : undefined;
    const meta: OpsQueueJobMetaField[] = [];
    if (channel) meta.push({ key: 'channel', value: channel });
    return buildProjectedResult({
      refs: channel ? [{ type: 'inform', id: channel }] : [],
      meta
    });
  },
  modelDeprecationInform: (raw) => {
    const campaignId = toSafeEntityId(raw.campaignId);
    const meta: OpsQueueJobMetaField[] = [];
    const runIndex = toSafeNumber(raw.runIndex);
    if (runIndex !== undefined) meta.push({ key: 'runIndex', value: String(runIndex) });
    return buildProjectedResult({
      refs: campaignId ? [{ type: 'inform', id: campaignId }] : [],
      meta
    });
  }
};

/** 对单个 BullMQ 任务的原始 `job.data` 执行按队列白名单脱敏投影。 */
export const projectQueueJobData = (
  queueName: OpsQueueName,
  rawData: unknown
): ProjectedQueueJobData => {
  if (!isPlainRecord(rawData)) {
    return buildProjectedResult({});
  }
  return QUEUE_JOB_DATA_PROJECTORS[queueName](rawData);
};

/**
 * 对 BullMQ `jobId` 执行按队列脱敏：
 * - `wechatReply` 的 4 段式 `wechat-reply:<shareId>:<bindingKey>:<lastMsgId>` 强制遮蔽第 3 段 `bindingKey`；
 * - 其余队列同样走通用敏感凭据清洗与长度截断兜底。
 */
export const sanitizeQueueJobId = (queueName: OpsQueueName, jobId: string): string => {
  const trimmed = jobId.trim();
  if (!trimmed) return '';
  if (queueName === 'wechatReply' && trimmed.startsWith('wechat-reply:')) {
    const parts = trimmed.split(':');
    if (parts.length >= 4) {
      return sanitizeQueueErrorText(
        `${parts[0]}:${parts[1]}:[REDACTED]:${parts.slice(3).join(':')}`,
        256
      );
    }
  }
  return sanitizeQueueErrorText(trimmed, 256);
};

/** 清洗并截断队列错误信息，剥离连接串账密、Bearer Token 及常见密钥键值对。 */
export const sanitizeQueueErrorText = (
  input: unknown,
  maxLength = MAX_ERROR_MESSAGE_LENGTH
): string => {
  const raw =
    input instanceof Error
      ? input.message || input.name
      : typeof input === 'string'
        ? input
        : input === null || input === undefined
          ? ''
          : String(input);

  const cleaned = raw
    .replace(URL_CREDENTIAL_RE, '$1***:***@')
    .replace(AUTH_SCHEME_RE, '$1[REDACTED]')
    .replace(KV_SECRET_RE, '$1$2[REDACTED]')
    .trim();

  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength)}…`;
};

/** 清洗并截断任务堆栈帧，限制帧数与单帧长度。 */
export const sanitizeQueueStacktrace = (frames: readonly string[]): string[] =>
  frames
    .slice(0, MAX_STACKTRACE_FRAMES)
    .map((frame) => sanitizeQueueErrorText(frame, MAX_STACKTRACE_LINE_LENGTH))
    .filter((frame) => frame.length > 0);
