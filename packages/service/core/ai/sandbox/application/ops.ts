/**
 * Agent Sandbox 运维视图业务服务：
 * - 总览统计与列表分页仅查询 Mongo `agent_sandbox_instances_v3`（零容器穿透）；
 * - 单实例详情按需并发探测远端容器、execd CPU/内存、IDE Agent 磁盘与 volume-manager 持久卷；
 * - 单实例管控动作严格复用既有 `withSandboxLease` 与生命周期状态机，冷归档统一走异步运行记录模型。
 */
import { injectRepo } from '@fastgpt/dal/db/container';
import { OpsEventRepoToken } from '@fastgpt/dal/db/repos/opsEvent/repo';
import type { SandboxOpsEventDTO } from '@fastgpt/dal/db/repos/opsEvent/repo.type';
import { SandboxInstanceRepoToken } from '@fastgpt/dal/db/repos/sandboxInstance/repo';
import type {
  SandboxInstanceDTO,
  SandboxOpsStaleErrorPolicy
} from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { sandboxArchiveRunCache } from '@fastgpt/dal/redis/caches/sandboxArchiveRun';
import { OPS_EVENT_TIME_RANGE_MS_MAP } from '@fastgpt/global/common/opsEvent/constants';
import type { OpsEventLevel, OpsEventTimeRange } from '@fastgpt/global/common/opsEvent/type';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { SandboxInstanceStatusEnum } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  getSandboxImageStoredForms,
  resolveSandboxImage
} from '@fastgpt/global/core/ai/sandbox/image';
import type {
  OpenSandboxRuntime,
  SandboxArchiveRun,
  SandboxDiskUsageSnapshot,
  SandboxErrorCategory,
  SandboxEventOperation,
  SandboxInstanceStatusRead,
  SandboxMetrics,
  SandboxSourceType
} from '@fastgpt/global/core/ai/sandbox/type';
import type {
  AgentSandboxOpsActionResponse,
  AgentSandboxOpsActionType,
  AgentSandboxOpsArchiveBody,
  AgentSandboxOpsArchiveResponse,
  AgentSandboxOpsEventCategoryCount,
  AgentSandboxOpsEventItem,
  AgentSandboxOpsInstanceItem,
  AgentSandboxOpsStatusFilter,
  AgentSandboxProbeStatus,
  AgentSandboxRemoteInfoProbeData,
  AgentSandboxVolumeProbeData,
  GetAgentSandboxOpsDetailResponse,
  GetAgentSandboxOpsOverviewResponse
} from '@fastgpt/global/openapi/admin/ops/agentSandbox';
import { ApiHttpError } from '../../../../common/http/apiError';
import { getLogger, LogCategories } from '../../../../common/logger';
import {
  getAgentSandboxCommonConfig,
  getAgentSandboxOpenSandboxConfig,
  getAgentSandboxSecrets,
  isAgentSandboxEnabled,
  isAgentSandboxOpenSandboxConfigured
} from '../config';
import {
  SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS,
  SANDBOX_IN_FLIGHT_CREATE_PHASES,
  SANDBOX_STALE_OPERATION_TIMEOUT_MS
} from '../constants';
import {
  connectToOpenSandbox,
  createOpenSandboxResourceClient,
  disconnectSandbox,
  type OpenSandboxClient
} from '../infrastructure/opensandbox/opensandbox';
import {
  checkSessionVolumeExists,
  getSessionVolumeClaimName
} from '../infrastructure/volume/service';
import { sanitizeSandboxError, withTimeoutSignal } from '../utils';
import { dispatchSandboxArchive } from './archive';
import { getSandboxDiskUsage, getSandboxFilesystemUsage } from './ideAgent';
import { SandboxLifecycleStateError } from './lifecycle/error';
import { canResumeSandboxOperation } from './lifecycle/utils';
import { deleteSandboxResource, stopSandboxResource } from './resource';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);

const OPS_DETAIL_PROBE_TIMEOUT_MS = 5_000;
const OPS_DETAIL_RECENT_EVENTS_LIMIT = 20;
const OPS_EVENT_MESSAGE_MAX_LENGTH = 1_000;

const OPS_STALE_ERROR_POLICY: SandboxOpsStaleErrorPolicy = {
  staleOperationTimeoutMs: SANDBOX_STALE_OPERATION_TIMEOUT_MS,
  createUncertainTimeoutMs: SANDBOX_CREATE_UNCERTAIN_TIMEOUT_MS,
  inFlightCreatePhases: SANDBOX_IN_FLIGHT_CREATE_PHASES
};

function sanitizeOpsError(error: unknown, secrets = getAgentSandboxSecrets()): string {
  return sanitizeSandboxError({ error, secrets });
}

/**
 * 在抢占 Mongo 过渡态或分布式租约前校验依赖基础设施端点已配置（不受 `enabled` 开关限制，
 * 允许禁用新沙盒创建后继续停机、归档或清理存量资源），防止未配置环境下把健康记录推进卡死过渡态。
 */
function assertSandboxProvidersConfigured(requirements: {
  openSandbox?: boolean;
  volumeManager?: boolean;
}): void {
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  if (requirements.openSandbox && (!opensandbox.baseUrl?.trim() || !opensandbox.apiKey?.trim())) {
    throw new ApiHttpError(
      409,
      'OpenSandbox endpoint (baseUrl / apiKey) is not configured in Agent Sandbox settings'
    );
  }
  if (requirements.volumeManager && !opensandbox.volumeManagerUrl?.trim()) {
    throw new ApiHttpError(409, 'Volume manager URL is not configured in Agent Sandbox settings');
  }
}

export type RawSandboxOpsInstanceItem = Omit<
  AgentSandboxOpsInstanceItem,
  'sourceName' | 'sourceDeleted' | 'teamName' | 'userName'
>;

export type RawSandboxOpsEventItem = Omit<
  AgentSandboxOpsEventItem,
  'sourceName' | 'sourceDeleted' | 'teamName' | 'userName'
>;

export type RawSandboxOpsOverviewData = Omit<GetAgentSandboxOpsOverviewResponse, 'topTeams'> & {
  topTeams: Array<Omit<GetAgentSandboxOpsOverviewResponse['topTeams'][number], 'teamName'>>;
};

/** 将异常事件文档归一化为运维视图 DTO（不含跨集合反查名称），并对消息二次脱敏归一化。 */
function formatRawSandboxOpsEvent(params: {
  doc: SandboxOpsEventDTO;
  secrets: ReadonlyArray<string | undefined>;
}): RawSandboxOpsEventItem {
  const { doc, secrets } = params;
  const { detail } = doc;
  const sanitizedMessage = sanitizeSandboxError({
    error: doc.message,
    secrets,
    fallback: '',
    maxLength: OPS_EVENT_MESSAGE_MAX_LENGTH
  });

  return {
    id: doc._id,
    createdAt: doc.createdAt.toISOString(),
    level: doc.level,
    operation: doc.operation,
    ...(detail.phase ? { phase: detail.phase } : {}),
    ...(detail.previousStatus ? { previousStatus: detail.previousStatus } : {}),
    errorCategory: doc.category,
    ...(detail.upstreamStatus !== undefined ? { upstreamStatus: detail.upstreamStatus } : {}),
    ...(detail.upstreamCode ? { upstreamCode: detail.upstreamCode } : {}),
    message: sanitizedMessage,
    ...(doc.resourceId ? { sandboxId: doc.resourceId } : {}),
    ...(detail.instanceId ? { instanceId: detail.instanceId } : {}),
    ...(detail.claimName ? { claimName: detail.claimName } : {}),
    ...(doc.sourceType ? { sourceType: doc.sourceType } : {}),
    ...(doc.sourceId ? { sourceId: doc.sourceId } : {}),
    ...(doc.teamId ? { teamId: doc.teamId } : {}),
    ...(doc.userId ? { userId: doc.userId } : {}),
    ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
    ...(detail.stages && Object.keys(detail.stages).length > 0 ? { stages: detail.stages } : {}),
    ...(doc.traceId ? { traceId: doc.traceId } : {})
  };
}

/** 将 Mongo 实例文档归一化为运维视图 DTO（不含跨集合反查名称）。 */
function formatRawSandboxOpsInstance(params: {
  doc: SandboxInstanceDTO;
  currentImage?: string;
  now: Date;
  secrets: ReadonlyArray<string | undefined>;
  includeObjectKey?: boolean;
}): RawSandboxOpsInstanceItem {
  const { doc, currentImage, now, secrets, includeObjectKey = false } = params;
  const claimName = getSessionVolumeClaimName(doc.storage);
  const archive = doc.storage?.archive;
  const normalizedImage = resolveSandboxImage(doc.image);
  const isOutdatedImage =
    (doc.status === SandboxInstanceStatusEnum.running ||
      doc.status === SandboxInstanceStatusEnum.stopped) &&
    Boolean(currentImage) &&
    normalizedImage !== currentImage;

  const cpuCount = doc.limit?.cpuCount;
  const memoryMiB = doc.limit?.memoryMiB;
  const normalizedLimit = {
    ...(typeof cpuCount === 'number' && Number.isFinite(cpuCount) ? { cpuCount } : {}),
    ...(typeof memoryMiB === 'number' && Number.isFinite(memoryMiB) ? { memoryMiB } : {})
  };

  // `storage` 在 Mongo Schema 中为无结构 Mixed，仅在该边界对脏归档字段做容错，避免单条异常记录打挂整页列表。
  const formattedArchive = (() => {
    if (!archive || typeof archive !== 'object') return undefined;
    const archivedAt =
      archive.archivedAt !== undefined && archive.archivedAt !== null
        ? new Date(archive.archivedAt)
        : undefined;
    if (!archivedAt || Number.isNaN(archivedAt.getTime())) return undefined;
    const rawSize = Number(archive.sizeBytes);
    const sizeBytes = Number.isFinite(rawSize) ? Math.max(0, Math.round(rawSize)) : 0;
    return {
      sizeBytes,
      archivedAt: archivedAt.toISOString(),
      ...(includeObjectKey && typeof archive.objectKey === 'string' && archive.objectKey
        ? { objectKey: archive.objectKey }
        : {})
    };
  })();

  return {
    sandboxId: doc.sandboxId,
    ...(doc.instanceId ? { instanceId: doc.instanceId } : {}),
    sourceType: doc.sourceType,
    sourceId: doc.sourceId,
    ...(doc.teamId ? { teamId: doc.teamId } : {}),
    userId: doc.userId,
    status: doc.status,
    ...(normalizedImage ? { image: normalizedImage } : {}),
    isOutdatedImage,
    ...(Object.keys(normalizedLimit).length > 0 ? { limit: normalizedLimit } : {}),
    ...(claimName ? { claimName } : {}),
    ...(doc.storage?.mountPath ? { mountPath: doc.storage.mountPath } : {}),
    ...(formattedArchive ? { archive: formattedArchive } : {}),
    ...(doc.operation
      ? {
          operation: {
            type: doc.operation.type,
            phase: doc.operation.phase,
            ...(doc.operation.previousStatus
              ? { previousStatus: doc.operation.previousStatus }
              : {}),
            startedAt: new Date(doc.operation.startedAt).toISOString(),
            heartbeatAt: new Date(doc.operation.heartbeatAt).toISOString(),
            ...(doc.operation.failedAt
              ? { failedAt: new Date(doc.operation.failedAt).toISOString() }
              : {}),
            ...(doc.operation.retryAfter
              ? { retryAfter: new Date(doc.operation.retryAfter).toISOString() }
              : {}),
            ...(doc.operation.error
              ? { error: sanitizeOpsError(doc.operation.error, secrets) }
              : {}),
            isStale: canResumeSandboxOperation(doc, now)
          }
        }
      : {}),
    lastActiveAt: new Date(doc.lastActiveAt).toISOString(),
    createdAt: new Date(doc.createdAt ?? doc.lastActiveAt).toISOString()
  };
}

/** 聚合获取 Agent 沙盒运维总览数据（团队名称由上层应用编排层批量补齐；日志库异常时近 24h 事件汇总 fail-open）。 */
export async function getAgentSandboxOpsOverviewData(
  now = new Date()
): Promise<RawSandboxOpsOverviewData> {
  const enabled = isAgentSandboxEnabled();
  const common = getAgentSandboxCommonConfig();
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  const currentImage = opensandbox.image.trim();
  const currentImageForms = getSandboxImageStoredForms(currentImage);
  const maxPerTeam = common.maxPerTeam ?? null;
  const since24h = new Date(now.getTime() - OPS_EVENT_TIME_RANGE_MS_MAP['24h']);

  const [stats, recentEvents24hCount] = await Promise.all([
    injectRepo(SandboxInstanceRepoToken).getOpsOverviewStats({
      now,
      staleErrorPolicy: OPS_STALE_ERROR_POLICY,
      currentImageForms,
      maxPerTeam,
      topTeamsLimit: 10
    }),
    // 日志库波动或纯 OceanBase 无伴生 Mongo 时 fail-open 降级为 0，避免拖挂主概览接口。
    (async (): Promise<number> => {
      try {
        return await injectRepo(OpsEventRepoToken).countRecent({
          domain: 'sandbox',
          since: since24h
        });
      } catch (error) {
        logger.warn('Failed to load recent sandbox ops events count, falling back to 0', {
          error: sanitizeOpsError(error)
        });
        return 0;
      }
    })()
  ]);

  return {
    config: {
      enabled,
      runtime: opensandbox.runtime,
      currentImage
    },
    quota: {
      activeCount: stats.activeCount,
      maxEditDebug: common.maxEditDebug,
      maxPerTeam,
      teamsAtLimitCount: stats.teamsAtLimitCount
    },
    statusCounts: {
      total: stats.total,
      running: stats.running,
      stopped: stats.stopped,
      archived: stats.archived,
      transitional: stats.transitional,
      errorCount: stats.errorCount
    },
    storage: {
      totalArchiveSizeBytes: stats.totalArchiveSizeBytes,
      warmVolumeCount: stats.warmVolumeCount
    },
    outdatedImageCount: stats.outdatedImageCount,
    topTeams: stats.topTeams,
    recentEvents24hCount
  };
}

/** 按有界时间范围分页查询 Agent 沙盒异常事件及错误分类计数汇总（业务名称由上层应用编排层批量补齐）。 */
export async function listAgentSandboxOpsEventsData(params: {
  range: OpsEventTimeRange;
  level?: OpsEventLevel;
  operation?: SandboxEventOperation;
  errorCategory?: SandboxErrorCategory;
  teamId?: string;
  sandboxId?: string;
  keyword?: string;
  matchedUserIds?: readonly string[];
  offset: number;
  pageSize: number;
  now?: Date;
}): Promise<{
  total: number;
  list: RawSandboxOpsEventItem[];
  summaryByCategory: AgentSandboxOpsEventCategoryCount[];
}> {
  const now = params.now ?? new Date();
  const since = new Date(now.getTime() - OPS_EVENT_TIME_RANGE_MS_MAP[params.range]);
  const secrets = getAgentSandboxSecrets();

  const page = await injectRepo(OpsEventRepoToken).findPage({
    domain: 'sandbox',
    since,
    level: params.level,
    operation: params.operation,
    category: params.errorCategory,
    teamId: params.teamId,
    resourceId: params.sandboxId,
    keyword: params.keyword,
    matchedUserIds: params.matchedUserIds,
    offset: params.offset,
    pageSize: params.pageSize
  });

  return {
    total: page.total,
    list: page.list.map((doc) => formatRawSandboxOpsEvent({ doc, secrets })),
    summaryByCategory: page.summaryByCategory
  };
}

/** 分页查询 Agent 沙盒实例列表（业务名称由上层应用编排层批量补齐）。 */
export async function listAgentSandboxOpsInstancesData(params: {
  status?: AgentSandboxOpsStatusFilter;
  sourceType?: SandboxSourceType;
  teamId?: string;
  keyword?: string;
  matchedUserIds?: readonly string[];
  onlyError?: boolean;
  onlyOutdatedImage?: boolean;
  offset: number;
  pageSize: number;
  now?: Date;
}): Promise<{ total: number; list: RawSandboxOpsInstanceItem[] }> {
  const now = params.now ?? new Date();
  const opensandbox = getAgentSandboxOpenSandboxConfig();
  const currentImage = opensandbox.image.trim() || undefined;
  const currentImageForms = getSandboxImageStoredForms(currentImage);
  const secrets = getAgentSandboxSecrets();

  const page = await injectRepo(SandboxInstanceRepoToken).findOpsInstancesPage({
    status: params.status,
    sourceType: params.sourceType,
    teamId: params.teamId,
    keyword: params.keyword,
    matchedUserIds: params.matchedUserIds,
    onlyError: params.onlyError,
    onlyOutdatedImage: params.onlyOutdatedImage,
    currentImageForms,
    staleErrorPolicy: OPS_STALE_ERROR_POLICY,
    offset: params.offset,
    pageSize: params.pageSize,
    now
  });

  return {
    total: page.total,
    list: page.list.map((doc) => formatRawSandboxOpsInstance({ doc, currentImage, now, secrets }))
  };
}

type ProbeResult<T> = {
  status: AgentSandboxProbeStatus;
  data?: T;
  error?: string;
};

/** 判定 Mongo 持久化状态与 OpenSandbox 远端容器状态之间是否存在漂移。 */
function isRemoteStateDrifted(params: {
  docStatus: SandboxInstanceStatusRead;
  docInstanceId?: string;
  remoteState: AgentSandboxRemoteInfoProbeData['state'];
  remoteId?: string;
}): boolean {
  const { docStatus, docInstanceId, remoteState, remoteId } = params;
  if (docStatus === SandboxInstanceStatusEnum.running) {
    if (remoteState !== 'Running') return true;
    if (docInstanceId && remoteId && docInstanceId !== remoteId) return true;
    return false;
  }
  if (
    docStatus === SandboxInstanceStatusEnum.stopped ||
    docStatus === SandboxInstanceStatusEnum.archived
  ) {
    return remoteState !== 'UnExist';
  }
  return false;
}

/** 探测单实例远端 OpenSandbox 容器信息（严格只读，不触发创建或唤醒，共享 5s 截止信号）。 */
async function probeRemoteContainer(
  doc: SandboxInstanceDTO,
  secrets: ReadonlyArray<string | undefined>
): Promise<ProbeResult<AgentSandboxRemoteInfoProbeData>> {
  if (!isAgentSandboxOpenSandboxConfigured()) {
    return { status: 'skipped' };
  }
  if (doc.status === SandboxInstanceStatusEnum.archived && !doc.instanceId) {
    return { status: 'skipped' };
  }

  const signal = withTimeoutSignal(undefined, OPS_DETAIL_PROBE_TIMEOUT_MS);
  const client = createOpenSandboxResourceClient({
    sandboxId: doc.sandboxId,
    instanceId: doc.instanceId
  });
  try {
    const info = await client.getInfo({ signal });
    if (!info) {
      return {
        status: 'ok',
        data: {
          exists: false,
          state: 'UnExist',
          drifted: isRemoteStateDrifted({
            docStatus: doc.status,
            docInstanceId: doc.instanceId,
            remoteState: 'UnExist'
          })
        }
      };
    }

    const exists = info.status.state !== 'UnExist';
    return {
      status: 'ok',
      data: {
        exists,
        id: info.id,
        state: info.status.state,
        ...(info.status.reason ? { reason: info.status.reason } : {}),
        ...(info.status.message ? { message: sanitizeOpsError(info.status.message, secrets) } : {}),
        ...(info.image ? { image: info.image } : {}),
        drifted: isRemoteStateDrifted({
          docStatus: doc.status,
          docInstanceId: doc.instanceId,
          remoteState: info.status.state,
          remoteId: info.id
        })
      }
    };
  } catch (error) {
    return {
      status: 'error',
      error: sanitizeOpsError(error, secrets)
    };
  } finally {
    await disconnectSandbox(client);
  }
}

/** 对 running 实例复用单次直连句柄并发探测 execd 指标与 IDE Agent 磁盘用量，共享同一 5s 截止信号。 */
async function probeRunningMetricsAndDisk(params: {
  doc: SandboxInstanceDTO;
  runtime: OpenSandboxRuntime;
  secrets: ReadonlyArray<string | undefined>;
}): Promise<{
  metrics: ProbeResult<SandboxMetrics>;
  diskUsage: ProbeResult<SandboxDiskUsageSnapshot>;
}> {
  const { doc, runtime, secrets } = params;
  if (
    doc.status !== SandboxInstanceStatusEnum.running ||
    !isAgentSandboxOpenSandboxConfigured() ||
    !doc.instanceId
  ) {
    return {
      metrics: { status: 'skipped' },
      diskUsage: { status: 'skipped' }
    };
  }

  const signal = withTimeoutSignal(undefined, OPS_DETAIL_PROBE_TIMEOUT_MS);
  let client: OpenSandboxClient | undefined;
  try {
    client = await connectToOpenSandbox({
      sandboxId: doc.sandboxId,
      remoteSandboxId: doc.instanceId,
      verifyHealth: false,
      signal
    });
    const activeClient = client;

    const [metricsResult, diskResult] = await Promise.allSettled([
      activeClient.getMetrics({ signal }),
      (async (): Promise<SandboxDiskUsageSnapshot> => {
        if (runtime === 'kubernetes') {
          const filesystem = await getSandboxFilesystemUsage(activeClient, { signal });
          if (filesystem) {
            return { usedBytes: filesystem.usedBytes, filesystem };
          }
        }
        return getSandboxDiskUsage({
          sandbox: activeClient,
          signal
        });
      })()
    ]);

    const metrics: ProbeResult<SandboxMetrics> =
      metricsResult.status === 'fulfilled'
        ? { status: 'ok', data: metricsResult.value }
        : { status: 'error', error: sanitizeOpsError(metricsResult.reason, secrets) };

    const diskUsage: ProbeResult<SandboxDiskUsageSnapshot> =
      diskResult.status === 'fulfilled'
        ? { status: 'ok', data: diskResult.value }
        : { status: 'error', error: sanitizeOpsError(diskResult.reason, secrets) };

    return { metrics, diskUsage };
  } catch (error) {
    const sanitized = sanitizeOpsError(error, secrets);
    return {
      metrics: { status: 'error', error: sanitized },
      diskUsage: { status: 'error', error: sanitized }
    };
  } finally {
    if (client) {
      await disconnectSandbox(client);
    }
  }
}

/** 探测 volume-manager 持久卷状态；404 视为明确缺失（exists: false），不误报探针异常。 */
async function probeSessionVolume(
  doc: SandboxInstanceDTO,
  secrets: ReadonlyArray<string | undefined>
): Promise<ProbeResult<AgentSandboxVolumeProbeData>> {
  const claimName = getSessionVolumeClaimName(doc.storage);
  if (!claimName) {
    return { status: 'skipped' };
  }

  const opensandbox = getAgentSandboxOpenSandboxConfig();
  if (!isAgentSandboxEnabled() || !opensandbox.volumeManagerUrl) {
    return { status: 'skipped' };
  }

  const signal = withTimeoutSignal(undefined, OPS_DETAIL_PROBE_TIMEOUT_MS);
  try {
    const exists = await checkSessionVolumeExists(claimName, { signal });
    return {
      status: 'ok',
      data: {
        claimName,
        exists
      }
    };
  } catch (error) {
    return {
      status: 'error',
      error: sanitizeOpsError(error, secrets)
    };
  }
}

export type RawSandboxOpsInstanceDetailData = Omit<
  GetAgentSandboxOpsDetailResponse,
  'instance' | 'recentEvents'
> & {
  instance: RawSandboxOpsInstanceItem | null;
  recentEvents: RawSandboxOpsEventItem[];
};

/**
 * 获取单个 Agent 沙盒详情、按需并发执行 4 路实时探测，并读取该实例近期异常事件（单路探针与事件查询均独立降级）。
 * 若主实例已物理删除或回滚清除，但仍存在历史异常事件，返回 `instance: null, probes: null` 而非 404。
 */
export async function getAgentSandboxOpsInstanceDetailData(params: {
  sandboxId: string;
  now?: Date;
}): Promise<RawSandboxOpsInstanceDetailData> {
  const now = params.now ?? new Date();
  const secrets = getAgentSandboxSecrets();

  const [doc, recentEventDocs] = await Promise.all([
    injectRepo(SandboxInstanceRepoToken).findBySandboxId({
      sandboxId: params.sandboxId
    }),
    // 异常事件查询 fail-open，日志库波动或无伴生 Mongo 时不阻断存量实例探针与管控。
    (async (): Promise<SandboxOpsEventDTO[]> => {
      try {
        return await injectRepo(OpsEventRepoToken).listRecentByResource({
          domain: 'sandbox',
          resourceId: params.sandboxId,
          limit: OPS_DETAIL_RECENT_EVENTS_LIMIT
        });
      } catch (error) {
        logger.warn('Failed to load recent sandbox ops events for detail, falling back to empty', {
          sandboxId: params.sandboxId,
          error: sanitizeOpsError(error, secrets)
        });
        return [];
      }
    })()
  ]);

  const recentEvents = recentEventDocs.map((eventDoc) =>
    formatRawSandboxOpsEvent({ doc: eventDoc, secrets })
  );

  // 首次建盒失败回滚或实例被彻底删除后，仍允许通过历史异常记录打开详情抽屉排障，仅两者皆空时返回 404。
  if (!doc) {
    if (recentEvents.length > 0) {
      return {
        instance: null,
        probes: null,
        recentEvents
      };
    }
    throw new ApiHttpError(404, `Sandbox instance not found: ${params.sandboxId}`);
  }

  const opensandbox = getAgentSandboxOpenSandboxConfig();
  const currentImage = opensandbox.image.trim() || undefined;
  const runtime = opensandbox.runtime;

  const [remote, runningProbes, volume] = await Promise.all([
    probeRemoteContainer(doc, secrets),
    probeRunningMetricsAndDisk({ doc, runtime, secrets }),
    probeSessionVolume(doc, secrets)
  ]);

  return {
    instance: formatRawSandboxOpsInstance({
      doc,
      currentImage,
      now,
      secrets,
      includeObjectKey: true
    }),
    probes: {
      remote,
      metrics: runningProbes.metrics,
      diskUsage: runningProbes.diskUsage,
      volume
    },
    recentEvents
  };
}

function mapOpsActionError(error: unknown): never {
  if (error instanceof ApiHttpError) {
    throw error;
  }
  if (error instanceof SandboxLifecycleStateError) {
    throw new ApiHttpError(409, sanitizeOpsError(error));
  }
  // 意外 5xx 抛出已脱敏文案的普通 Error，由 NextAPI 统一记录 5xx 日志、设置 statusText: 'error' 与 OTel span 错误。
  throw new Error(sanitizeOpsError(error));
}

/**
 * 执行单实例安全运维管控动作（暂停 / 彻底删除）。
 * 全部先校验依赖端点配置，再走既有 `withSandboxLease` 与 Mongo CAS，操作完成后按 ID 回读权威状态确认结果。
 */
export async function executeAgentSandboxOpsAction(params: {
  sandboxId: string;
  action: AgentSandboxOpsActionType;
}): Promise<AgentSandboxOpsActionResponse> {
  const { sandboxId, action } = params;
  const sandboxRepo = injectRepo(SandboxInstanceRepoToken);
  const current = await sandboxRepo.findBySandboxId({ sandboxId });
  if (!current) {
    throw new ApiHttpError(404, `Sandbox instance not found: ${sandboxId}`);
  }
  if (current.status === UNKNOWN_ENUM_VALUE) {
    throw new ApiHttpError(409, `Cannot perform ${action} on sandbox in unknown status`);
  }

  logger.info('Executing admin ops sandbox action', {
    sandboxId,
    action,
    currentStatus: current.status
  });

  try {
    if (action === 'stop') {
      if (current.status === SandboxInstanceStatusEnum.stopped) {
        return {
          sandboxId,
          action,
          outcome: 'skipped',
          status: SandboxInstanceStatusEnum.stopped,
          reason: 'Sandbox is already stopped'
        };
      }
      if (current.status !== SandboxInstanceStatusEnum.running) {
        throw new ApiHttpError(409, `Cannot stop sandbox in status: ${current.status}`);
      }
      assertSandboxProvidersConfigured({ openSandbox: true });

      await stopSandboxResource({ sandboxId }, { waitTimeoutMs: 0 });
      const latest = await sandboxRepo.findBySandboxId({ sandboxId });
      if (latest?.status === SandboxInstanceStatusEnum.stopped) {
        return {
          sandboxId,
          action,
          outcome: 'completed',
          status: SandboxInstanceStatusEnum.stopped
        };
      }
      return {
        sandboxId,
        action,
        outcome: 'skipped',
        ...(latest ? { status: latest.status } : {}),
        reason: 'Sandbox lease is busy or status changed'
      };
    }

    // action === 'delete'
    assertSandboxProvidersConfigured({
      openSandbox: !(current.status === SandboxInstanceStatusEnum.archived && !current.instanceId),
      volumeManager: Boolean(getSessionVolumeClaimName(current.storage))
    });
    await deleteSandboxResource({ sandboxId }, { waitTimeoutMs: 0 });
    const latest = await sandboxRepo.findBySandboxId({ sandboxId });
    if (!latest) {
      return {
        sandboxId,
        action,
        outcome: 'completed'
      };
    }
    return {
      sandboxId,
      action,
      outcome: 'skipped',
      status: latest.status,
      reason: 'Sandbox lease is busy or deletion is still in progress'
    };
  } catch (error) {
    mapOpsActionError(error);
  }
}

/**
 * 异步派发单实例或批量冷归档：
 * - 抢占租约前先完成实例存在性、状态合法性与 OpenSandbox / volume-manager 端点校验；
 * - 校验通过后委托 `dispatchSandboxArchive` 抢锁并返回服务端权威运行快照。
 */
export async function dispatchAgentSandboxOpsArchive(
  body: AgentSandboxOpsArchiveBody
): Promise<AgentSandboxOpsArchiveResponse> {
  try {
    if (body.scope === 'instance') {
      const current = await injectRepo(SandboxInstanceRepoToken).findBySandboxId({
        sandboxId: body.sandboxId
      });
      if (!current) {
        throw new ApiHttpError(404, `Sandbox instance not found: ${body.sandboxId}`);
      }
      if (
        current.status !== SandboxInstanceStatusEnum.running &&
        current.status !== SandboxInstanceStatusEnum.stopped
      ) {
        throw new ApiHttpError(409, `Cannot archive sandbox in status: ${current.status}`);
      }
    }

    assertSandboxProvidersConfigured({ openSandbox: true, volumeManager: true });
    return await dispatchSandboxArchive(body);
  } catch (error) {
    mapOpsActionError(error);
  }
}

/** 查询异步冷归档任务进度与终态；未知、已过期或执行进程中断后返回 404。 */
export async function getAgentSandboxOpsArchiveRun(runId: string): Promise<SandboxArchiveRun> {
  const run = await sandboxArchiveRunCache.get(runId);
  if (!run) {
    throw new ApiHttpError(404, `Sandbox archive run not found: ${runId}`);
  }
  return run;
}
