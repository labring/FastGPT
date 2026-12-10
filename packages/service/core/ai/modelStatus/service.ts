import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import {
  ModelStatusProbeConfigDefaults,
  ModelStatusProbeConfigSchema,
  type ModelStatusProbeConfig
} from '@fastgpt/global/common/system/config/modelStatus';
import { batchRun, delay, toPlainRecord } from '@fastgpt/global/common/system/utils';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModelStatusProbeStatusEnum,
  type ModelStatusProbeStatus,
  type ModelStatusProbeStatusRead
} from '@fastgpt/global/core/ai/model/status';
import type {
  GetModelStatusResponse,
  ModelStatusProbeConfigResponse,
  ModelStatusProbeModel,
  ModelStatusProbeRecord,
  ModelStatusProbeTimelinePoint,
  RunModelStatusProbeResponse,
  TestModelStatusWebhookBody,
  TestModelStatusWebhookResponse,
  UpdateModelStatusProbeConfigBody
} from '@fastgpt/global/openapi/admin/system/model/status';
import { getLogger, LogCategories } from '../../../common/logger';
import { isModelRequestError } from '../error';
import { ApiRequestInputParseError } from '../../../common/zod/requestParseError';
import { getSystemInstanceConfig } from '../../../common/system/systemInstanceConfig/runtime';
import { systemInstanceConfig } from '../../../common/system/systemInstanceConfig/service';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '../../../common/system/systemInstanceConfig/secrets';
import { validateSystemInstanceConfigOverrides } from '../../../common/system/systemInstanceConfig/validation';
import { MongoUser } from '../../../support/user/schema';
import { getUserDefaultTeam } from '../../../support/user/team/controller';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { writeSystemModelAudit, type ModelAuditActor } from '../model/audit';
import { getSystemModelHandle } from '../model/catalog/service';
import { MODEL_TEST_TIMEOUT_MS, testModelConnection } from '../model/test';
import type { ModelStatusProbeRecordDomainDTO } from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import { modelStatusProbeRecordService } from './recordService';

/** 单次模型探测产出的未落库记录结构，写路径状态严格限定为已知探测枚举。 */
export type ModelStatusProbeResult = Omit<ModelStatusProbeRecordDomainDTO, '_id' | 'status'> & {
  status: ModelStatusProbeStatus;
};

type ModelStatusProbeReadableRecord = Omit<ModelStatusProbeRecordDomainDTO, '_id'>;

/** 模型探测单次调用的超时时间（复用模型测试统一超时常量） */
const MODEL_STATUS_REQUEST_TIMEOUT_MS = MODEL_TEST_TIMEOUT_MS;

const logger = getLogger(LogCategories.MODULE.AI.MODEL);

/** 判定为慢响应/高延迟的阈值（毫秒），超过 30 秒记为 yellow 状态 */
const MODEL_STATUS_HIGH_LATENCY_MS = 30000;
/** 探测单次调用失败后的最大重试次数（首次 + 3 次重试共 4 次） */
const MODEL_STATUS_MAX_RETRIES = 3;
/** 探测失败后的重试间隔等待时间（毫秒） */
const MODEL_STATUS_RETRY_DELAY_MS = 500;
/** 多模型并发探测的最大并发数 */
const MODEL_STATUS_CONCURRENCY = 5;
/** 状态历史查询窗口（48 小时） */
const MODEL_STATUS_WINDOW_MS = 48 * 60 * 60 * 1000;
/** 聚合时间柱步长：30 分钟一个时间桶 */
const MODEL_STATUS_BUCKET_STEP_MS = 30 * 60 * 1000;
/** 手动全量探测的 Redis lease TTL；由 LeaseCache 自动续约，30 秒不是任务总时长。 */
const MANUAL_MODEL_STATUS_PROBE_LEASE_TTL_MS = 30_000;

/** 记录当前正在执行的探测 Promise，用于同一进程防并发重入 */
let modelStatusProbeInFlight: Promise<RunModelStatusProbeResponse> | undefined;
const manualModelStatusProbeLease = new LeaseCache();

/**
 * 将内部配置结构转换为脱敏的外部响应对象。
 * 敏感信息 webhookToken 仅转换为布尔值 webhookTokenConfigured，永不回显明文。
 */
const toConfigResponse = (config: ModelStatusProbeConfig): ModelStatusProbeConfigResponse => ({
  enabled: config.enabled,
  intervalMinutes: config.intervalMinutes,
  ...(config.webhookUrl ? { webhookUrl: config.webhookUrl } : {}),
  webhookTokenConfigured: !!config.webhookToken
});

/**
 * 读取模型状态探测配置。
 * 包含自动探测开关、探测间隔分钟、告警 Webhook 地址及 Token 配置标记（脱敏）。
 */
export const getModelStatusProbeConfig = async () => {
  const config = getSystemInstanceConfig().modelStatusProbe;
  return toConfigResponse(config);
};

/**
 * 保存探测配置。
 * 规则：
 * 1. webhookUrl 未传时保持旧值，传入空串或新地址则覆盖；
 * 2. webhookToken 未传时保持旧值，仅在 clearWebhookToken=true 时彻底清除已保存 Token。
 */
export const updateModelStatusProbeConfig = async (
  input: UpdateModelStatusProbeConfigBody,
  options?: { audit?: ModelAuditActor }
) => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  // 读取主库的原值后再应用补丁。先严格校验旧值会让管理员无法替换损坏的凭据。
  const record = await instanceConfigRepo.findByDomain({ domain: 'modelStatusProbe' });
  const storedOverrides = record?.overrides;
  const decrypted = decryptDomainSecrets('modelStatusProbe', storedOverrides ?? {});
  const current = toPlainRecord(decrypted);
  const currentWebhookUrl = 'webhookUrl' in current ? current.webhookUrl : undefined;
  const currentWebhookToken = 'webhookToken' in current ? current.webhookToken : undefined;
  const webhookUrl = input.webhookUrl === undefined ? currentWebhookUrl : input.webhookUrl;
  const webhookToken = input.clearWebhookToken
    ? undefined
    : input.webhookToken === undefined
      ? currentWebhookToken
      : input.webhookToken;

  // 仍对最终写入值严格校验，未提交的无效旧凭据需要明确修复或清除。
  const result = ModelStatusProbeConfigSchema.safeParse({
    enabled: input.enabled,
    intervalMinutes: input.intervalMinutes,
    ...(webhookUrl !== undefined && webhookUrl !== '' ? { webhookUrl } : {}),
    ...(webhookToken !== undefined && webhookToken !== '' ? { webhookToken } : {})
  });
  if (!result.success) {
    throw new ApiRequestInputParseError(result.error, { inputSource: 'body' });
  }
  const value = result.data;
  const encrypted = encryptDomainSecrets({
    domain: 'modelStatusProbe',
    data: value,
    previousStored: storedOverrides
  });
  validateSystemInstanceConfigOverrides({
    domain: 'modelStatusProbe',
    overrides: encrypted
  });
  await instanceConfigRepo.upsertDomainOverrides({
    data: {
      domain: 'modelStatusProbe',
      mode: 'replace',
      overrides: encrypted
    }
  });

  // 写入已经成功，刷新失败不能把提交结果误报为失败；轮询会继续重试。
  await systemInstanceConfig.refresh().catch((error) => {
    logger.error('Failed to refresh model status probe config; polling will retry', { error });
  });

  if (options?.audit) {
    const prevEnabled =
      typeof current.enabled === 'boolean'
        ? current.enabled
        : ModelStatusProbeConfigDefaults.enabled;
    const prevIntervalMinutes =
      typeof current.intervalMinutes === 'number'
        ? current.intervalMinutes
        : ModelStatusProbeConfigDefaults.intervalMinutes;
    const prevWebhookUrl = typeof currentWebhookUrl === 'string' ? currentWebhookUrl.trim() : '';
    const nextWebhookUrl = typeof value.webhookUrl === 'string' ? value.webhookUrl.trim() : '';
    const webhookUrlAction =
      prevWebhookUrl === nextWebhookUrl
        ? undefined
        : nextWebhookUrl
          ? ('updated' as const)
          : ('cleared' as const);
    const prevWebhookToken =
      typeof currentWebhookToken === 'string' ? currentWebhookToken.trim() : '';
    const nextWebhookToken =
      typeof value.webhookToken === 'string' ? value.webhookToken.trim() : '';
    const webhookTokenAction =
      prevWebhookToken === nextWebhookToken
        ? undefined
        : nextWebhookToken
          ? ('updated' as const)
          : ('cleared' as const);
    const changed =
      prevEnabled !== value.enabled ||
      prevIntervalMinutes !== value.intervalMinutes ||
      webhookUrlAction !== undefined ||
      webhookTokenAction !== undefined;
    if (changed) {
      await writeSystemModelAudit({
        audit: options.audit,
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
        params: {
          enabled: value.enabled,
          intervalMinutes: value.intervalMinutes,
          ...(webhookUrlAction ? { webhookUrlAction } : {}),
          ...(webhookTokenAction ? { webhookTokenAction } : {})
        }
      });
    }
  }

  return toConfigResponse(value);
};

/**
 * 获取 root 用户的默认团队 ID。
 * 部分模型（如 LLM）在通过标准链路调用时需要提供 teamId 上下文，优先使用 root 团队。
 */
const getRootTeamId = async () => {
  const root = await MongoUser.findOne({ username: 'root' }, { _id: 1 }).lean();
  if (!root) return undefined;

  try {
    return (await getUserDefaultTeam({ userId: String(root._id) })).teamId;
  } catch (error) {
    logger.warn('Unable to resolve root team for model status probe', { error });
    return undefined;
  }
};

/**
 * 将数据库探测记录转换为对齐 OpenAPI 契约的响应对象，时间格式化为 ISO 8601 字符串。
 */
const toRecordResponse = (record: ModelStatusProbeReadableRecord): ModelStatusProbeRecord => ({
  modelId: record.modelId,
  name: record.name,
  model: record.model,
  provider: record.provider,
  type: record.type,
  status: record.status,
  ...(record.latencyMs === undefined ? {} : { latencyMs: record.latencyMs }),
  attempts: record.attempts,
  ...(record.error ? { error: record.error } : {}),
  startedAt: record.startedAt.toISOString(),
  requestStartedAt: record.requestStartedAt.toISOString(),
  requestEndedAt: record.requestEndedAt.toISOString()
});

/**
 * 将 48 小时内的原始探测记录按固定时间桶（30 分钟）聚合为时间柱点位。
 * 仅输出包含有效探测记录的时间桶，避免输出空白占位；
 * 桶内聚合规则：
 * 1. 存在任意一次 red（失败），则桶状态判定为 red；
 * 2. 无 red 但存在 yellow（高延迟），则判定为 yellow；
 * 3. 无 red/yellow 且存在 green（正常），则判定为 green；
 * 4. 仅含无法识别的跨版本状态（unknown）时保留 unknown，不伪造为健康；
 * 5. 记录该时间桶内的总次数、失败次数、最后一次有效延迟及最近一次报错。
 */
export const aggregateRecordsToTimelinePoints = ({
  records,
  bucketStepMs = MODEL_STATUS_BUCKET_STEP_MS
}: {
  records: ModelStatusProbeReadableRecord[];
  bucketStepMs?: number;
}): ModelStatusProbeTimelinePoint[] => {
  if (records.length === 0) return [];

  const buckets = new Map<number, ModelStatusProbeReadableRecord[]>();
  for (const record of records) {
    const time = record.requestEndedAt.getTime();
    const bucketKey = Math.floor(time / bucketStepMs) * bucketStepMs;
    const list = buckets.get(bucketKey) ?? [];
    list.push(record);
    buckets.set(bucketKey, list);
  }

  const sortedKeys = Array.from(buckets.keys()).sort((a, b) => a - b);
  return sortedKeys.map((bucketStart) => {
    const list = buckets.get(bucketStart)!;
    const totalChecks = list.length;
    const failedChecks = list.filter((r) => r.status === ModelStatusProbeStatusEnum.red).length;
    const hasYellow = list.some((r) => r.status === ModelStatusProbeStatusEnum.yellow);
    const hasGreen = list.some((r) => r.status === ModelStatusProbeStatusEnum.green);
    const latestSuccess = list
      .filter(
        (r) =>
          r.status === ModelStatusProbeStatusEnum.green ||
          r.status === ModelStatusProbeStatusEnum.yellow
      )
      .at(-1);
    const latestError = list.filter((r) => !!r.error).at(-1)?.error;

    const status =
      failedChecks > 0
        ? ModelStatusProbeStatusEnum.red
        : hasYellow
          ? ModelStatusProbeStatusEnum.yellow
          : hasGreen
            ? ModelStatusProbeStatusEnum.green
            : UNKNOWN_ENUM_VALUE;

    return {
      startTime: new Date(bucketStart).toISOString(),
      endTime: new Date(bucketStart + bucketStepMs).toISOString(),
      status,
      ...(latestSuccess?.latencyMs === undefined ? {} : { latencyMs: latestSuccess.latencyMs }),
      totalChecks,
      failedChecks,
      ...(latestError ? { error: latestError } : {})
    };
  });
};

/**
 * 将单个模型及其 48 小时内的探测历史聚合为模型状态展示对象。
 * 包含：
 * - 最新一次探测状态与详情；
 * - 48 小时成功率（百分比保留 2 位小数，排除 red 异常状态）；
 * - 总探测次数与完整时间线记录。
 */
const getModelStatusItem = ({
  model,
  records
}: {
  model: AIModelDataType;
  records: ModelStatusProbeRecordDomainDTO[];
}): ModelStatusProbeModel => {
  const latest = records.at(-1);
  // 保守 fail-closed 稳定率口径：分子仅计入显式识别为 green / yellow 的记录，
  // 分母包含跨版本 unknown 探测（不虚高可用率，如 1 green + 1 unknown = 50%），时间线 failedChecks 仅计确认失败的 red。
  const successfulCount = records.filter(
    (record) =>
      record.status === ModelStatusProbeStatusEnum.green ||
      record.status === ModelStatusProbeStatusEnum.yellow
  ).length;
  const stabilityPercent = records.length
    ? Number(((successfulCount / records.length) * 100).toFixed(2))
    : 0;

  return {
    modelId: model.modelId,
    name: model.name,
    model: model.model,
    provider: model.provider,
    ...(model.avatar ? { avatar: model.avatar } : {}),
    type: model.type,
    status: latest?.status ?? UNKNOWN_ENUM_VALUE,
    latest: latest ? toRecordResponse(latest) : null,
    points: aggregateRecordsToTimelinePoints({ records }),
    stabilityPercent,
    totalChecks: records.length
  };
};

/**
 * 返回启用模型最近 48 小时的状态快照。记录按模型、时间升序分组，保证前端时间线可直接渲染。
 * 同时统计绿/黄/红状态的模型总数与最近一次探测完成时间。
 */
export const getModelStatus = async (): Promise<GetModelStatusResponse> => {
  const config = getSystemInstanceConfig().modelStatusProbe;
  const modelHandle = await getSystemModelHandle();
  const models = [...modelHandle.getActiveModels()] as AIModelDataType[];
  const modelIds = models.map((model) => model.modelId);
  const since = new Date(Date.now() - MODEL_STATUS_WINDOW_MS);
  const records = modelIds.length
    ? await modelStatusProbeRecordService.findRecentByModelIds({
        modelIds,
        since
      })
    : [];

  const recordsByModelId = new Map<string, ModelStatusProbeRecordDomainDTO[]>();
  for (const record of records) {
    const modelRecords = recordsByModelId.get(record.modelId) ?? [];
    modelRecords.push(record);
    recordsByModelId.set(record.modelId, modelRecords);
  }

  const statusModels = models.map((model) =>
    getModelStatusItem({ model, records: recordsByModelId.get(model.modelId) ?? [] })
  );
  const summary = statusModels.reduce(
    (result, model) => {
      if (model.status === 'unknown') result.unknown += 1;
      else result[model.status] += 1;
      return result;
    },
    { enabledModels: models.length, green: 0, yellow: 0, red: 0, unknown: 0 }
  );
  const lastProbeTime = records.at(-1)?.requestEndedAt.toISOString() ?? null;

  return {
    config: toConfigResponse(config),
    summary,
    models: statusModels,
    lastProbeTime
  };
};

/**
 * 格式化模型探活失败记录：日志与告警记录不需要经过 i18n 翻译，已登记业务错误直接输出错误码
 * （携带上游状态码时附带 HTTP 状态），其余错误保留原有英文提示文本。
 */
const formatProbeErrorMessage = (error: unknown): string => {
  if (isModelRequestError(error) && error.errorCode) {
    return error.upstreamStatus !== undefined
      ? `${error.errorCode} (HTTP ${error.upstreamStatus})`
      : error.errorCode;
  }

  const errorCode =
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof error.message === 'string' &&
    Object.hasOwn(ERROR_RESPONSE, error.message)
      ? error.message
      : typeof error === 'string' && Object.hasOwn(ERROR_RESPONSE, error)
        ? error
        : undefined;
  if (errorCode) return errorCode;

  return getErrText(error, 'Model test failed');
};

/**
 * 对单个模型执行一次探测并计算最终状态。通过注入 test 函数保留纯业务边界，便于验证重试和延迟阈值。
 * 规则：
 * 1. 首次请求失败后自动重试最多 3 次（单轮最多 4 次调用）；
 * 2. 只要有任意一次调用成功即判定为有效：耗时 > 30s 记为 yellow（高延迟），耗时 <= 30s 记为 green（正常）；
 * 3. 连续 4 次均失败则判定为 red（异常），错误详情以模型名称开头，整体截断至 1000 字符。
 */
export const probeModelStatus = async ({
  model,
  teamId,
  signal,
  test = testModelConnection
}: {
  model: AIModelDataType;
  teamId?: string;
  signal?: AbortSignal;
  test?: typeof testModelConnection;
}): Promise<ModelStatusProbeResult> => {
  let lastError: unknown;
  const startedAt = new Date();
  let requestStartedAt = startedAt;
  let requestEndedAt = startedAt;
  let hasObservedRequestStart = false;

  for (let retry = 0; retry <= MODEL_STATUS_MAX_RETRIES; retry++) {
    signal?.throwIfAborted();
    let requestStartedInAttempt = false;
    if (!hasObservedRequestStart) requestStartedAt = new Date();
    try {
      await test({
        model,
        teamId,
        timeoutMs: MODEL_STATUS_REQUEST_TIMEOUT_MS,
        signal,
        onRequestStart: () => {
          hasObservedRequestStart = true;
          requestStartedInAttempt = true;
          requestStartedAt = new Date();
        }
      });
      if (requestStartedInAttempt || !hasObservedRequestStart) requestEndedAt = new Date();
      const latencyMs = requestEndedAt.getTime() - requestStartedAt.getTime();
      return {
        modelId: model.modelId,
        name: model.name,
        model: model.model,
        provider: model.provider,
        type: model.type,
        status:
          latencyMs > MODEL_STATUS_HIGH_LATENCY_MS
            ? ModelStatusProbeStatusEnum.yellow
            : ModelStatusProbeStatusEnum.green,
        latencyMs,
        attempts: retry + 1,
        startedAt,
        requestStartedAt,
        requestEndedAt
      };
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      if (requestStartedInAttempt || !hasObservedRequestStart) requestEndedAt = new Date();
      lastError = error;
      if (retry < MODEL_STATUS_MAX_RETRIES) await delay(MODEL_STATUS_RETRY_DELAY_MS);
    }
  }

  return {
    modelId: model.modelId,
    name: model.name,
    model: model.model,
    provider: model.provider,
    type: model.type,
    status: ModelStatusProbeStatusEnum.red,
    attempts: MODEL_STATUS_MAX_RETRIES + 1,
    // 告警接收端可能只展示 probe.error，因此错误文本也携带模型名称以便定位。
    error: `${model.name}: ${formatProbeErrorMessage(lastError)}`.slice(0, 1000),
    startedAt,
    requestStartedAt,
    requestEndedAt
  };
};

/**
 * 检查并发送模型状态变动 Webhook 告警。
 * 告警触发规则（边沿触发与防风暴机制）：
 * - 故障告警 (model_status_error): 模型状态由非红色（正常/高延迟）变为红色时发送；
 * - 恢复通知 (model_status_recovered): 模型状态由红色恢复为非红色（正常/高延迟）时发送；
 * - 状态无变化时（持续正常或持续异常）不重复发送，避免告警风暴。
 * 单次 Webhook 请求超时限制为 5 秒，失败仅记录日志不阻断探测流程。
 */
/**
 * 向指定 Webhook 地址推送 JSON 通知。
 * 若服务端返回非 2xx 或网络超时/异常则抛出 Error。
 */
const postWebhookNotification = async ({
  webhookUrl,
  webhookToken,
  payload,
  timeoutMs = 5000
}: {
  webhookUrl: string;
  webhookToken?: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}) => {
  let response: Response;
  try {
    response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(webhookToken ? { Authorization: `Bearer ${webhookToken}` } : {})
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error: any) {
    const errorMsg =
      error?.name === 'TimeoutError'
        ? `Request timed out (${timeoutMs / 1000}s)`
        : error?.message || String(error);
    throw new Error(errorMsg);
  }

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    const detail = errorText ? `: ${errorText.slice(0, 200)}` : '';
    throw new Error(`HTTP ${response.status}${detail}`);
  }
};

const sendModelWebhook = async ({
  config,
  record,
  previousStatus
}: {
  config: ModelStatusProbeConfig;
  record: ModelStatusProbeRecordDomainDTO;
  previousStatus?: ModelStatusProbeStatusRead;
}) => {
  if (!config.webhookUrl) return;

  const isHealthyRecord =
    record.status === ModelStatusProbeStatusEnum.green ||
    record.status === ModelStatusProbeStatusEnum.yellow;
  const event =
    record.status === ModelStatusProbeStatusEnum.red && previousStatus !== record.status
      ? 'model_status_error'
      : isHealthyRecord && previousStatus === ModelStatusProbeStatusEnum.red
        ? 'model_status_recovered'
        : undefined;
  if (!event) return;

  try {
    await postWebhookNotification({
      webhookUrl: config.webhookUrl,
      webhookToken: config.webhookToken,
      payload: {
        event,
        status: record.status,
        model: {
          modelId: record.modelId,
          name: record.name,
          model: record.model,
          provider: record.provider,
          type: record.type
        },
        probe: {
          attempts: record.attempts,
          latencyMs: record.latencyMs,
          error: record.error,
          startedAt: record.startedAt.toISOString(),
          requestStartedAt: record.requestStartedAt.toISOString(),
          requestEndedAt: record.requestEndedAt.toISOString()
        }
      }
    });
  } catch (error) {
    logger.warn('Model status webhook failed', {
      event,
      modelId: record.modelId,
      error
    });
  }
};

/**
 * 持久化单条模型探测记录，并比对上一条记录状态判断是否触发 Webhook 告警推送。
 */
const saveProbeRecord = async ({
  config,
  record
}: {
  config: ModelStatusProbeConfig;
  record: ModelStatusProbeResult;
}) => {
  // 未配置告警 Webhook 时无需比对历史状态，直接写入本轮探测结果，避免无效回表与无关脏行阻断写入。
  if (!config.webhookUrl) {
    return modelStatusProbeRecordService.createRecord({ data: record });
  }

  const previous = await modelStatusProbeRecordService.findLatestStatusByModelId({
    modelId: record.modelId
  });

  const created = await modelStatusProbeRecordService.createRecord({ data: record });
  await sendModelWebhook({
    config,
    record: created,
    previousStatus: previous?.status
  });

  return created;
};

/** 执行一轮探测；可选 lease 上下文用于让手动探测在失去租约时中止请求。 */
const executeModelStatusProbe = async ({
  teamId,
  config,
  signal,
  assertLeaseValid
}: {
  teamId?: string;
  config: ModelStatusProbeConfig;
  signal?: AbortSignal;
  assertLeaseValid?: () => void;
}): Promise<RunModelStatusProbeResponse> => {
  const startedAt = new Date();
  const [modelHandle, resolvedTeamId] = await Promise.all([
    getSystemModelHandle(),
    teamId ? Promise.resolve(teamId) : getRootTeamId()
  ]);
  const models = modelHandle.getActiveModels();
  const records = await batchRun({
    arr: models,
    fn: async (model) => {
      signal?.throwIfAborted();
      assertLeaseValid?.();
      const record = await probeModelStatus({ model, teamId: resolvedTeamId, signal });
      signal?.throwIfAborted();
      assertLeaseValid?.();
      return saveProbeRecord({ config, record });
    },
    batchSize: MODEL_STATUS_CONCURRENCY
  });

  return {
    skipped: false,
    startedAt: startedAt.toISOString(),
    records: records.map(toRecordResponse)
  };
};

/** 定时任务调用入口；仅 cron 共享本进程 Promise，手动探测通过独立 Redis lease 互斥。 */
export const runModelStatusProbe = async ({
  teamId
}: {
  teamId?: string;
} = {}): Promise<RunModelStatusProbeResponse> => {
  const config = getSystemInstanceConfig().modelStatusProbe;
  if (!config.enabled) return { skipped: true, startedAt: new Date().toISOString(), records: [] };
  if (modelStatusProbeInFlight) return modelStatusProbeInFlight;

  const probePromise = executeModelStatusProbe({ teamId, config });
  modelStatusProbeInFlight = probePromise;
  try {
    return await probePromise;
  } finally {
    if (modelStatusProbeInFlight === probePromise) modelStatusProbeInFlight = undefined;
  }
};

/** 手动探测单独记录一轮状态；Redis LeaseCache 阻止多节点重复手动触发并自动续约。 */
export const runManualModelStatusProbe = async ({
  teamId
}: {
  teamId: string;
}): Promise<RunModelStatusProbeResponse> => {
  try {
    return await manualModelStatusProbeLease.withLease({
      key: 'ai:model-status:manual-probe',
      label: 'manual-model-status-probe',
      ttlMs: MANUAL_MODEL_STATUS_PROBE_LEASE_TTL_MS,
      fn: async ({ signal, assertValid }) =>
        executeModelStatusProbe({
          teamId,
          config: getSystemInstanceConfig().modelStatusProbe,
          signal,
          assertLeaseValid: assertValid
        })
    });
  } catch (error) {
    if (error instanceof RedisLeaseUnavailableError) {
      throw new UserError(ModelErrEnum.probeTaskRunning);
    }
    throw error;
  }
};

/**
 * 定时任务检查并执行模型探测：
 * 校验自动探测配置是否启用，以及当前分钟是否满足探测间隔要求，
 * 满足条件时触发本轮模型探测。
 * 内部捕获异常并记录日志，避免失败抛出阻断外部调用。
 */
export const checkAndRunModelStatusProbe = async (now: Date = new Date()) => {
  try {
    const config = await getModelStatusProbeConfig();
    if (!config.enabled) return;

    if (now.getMinutes() % config.intervalMinutes !== 0) return;

    return await runModelStatusProbe();
  } catch (error) {
    // 探测失败不能阻断同一进程的其他定时任务，具体模型失败已记录为红色。
    logger.error('Model status probe cron failed', { error });
  }
};

/** 获取模型状态探测内部常量（供单测与调试使用） */
export const getModelStatusProbeConstants = () => ({
  highLatencyMs: MODEL_STATUS_HIGH_LATENCY_MS,
  maxRetries: MODEL_STATUS_MAX_RETRIES,
  requestTimeoutMs: MODEL_STATUS_REQUEST_TIMEOUT_MS
});

/**
 * 测试系统模型状态告警 Webhook 连通性。
 * 会依次发送一条模拟失败消息（model_status_error）与一条模拟恢复消息（model_status_recovered）。
 * 遇到网络异常或服务端非 2xx 响应时抛出清晰的 UserError。
 */
export const testModelStatusWebhook = async (
  input?: TestModelStatusWebhookBody
): Promise<TestModelStatusWebhookResponse> => {
  const config = getSystemInstanceConfig().modelStatusProbe;
  const modelHandle = await getSystemModelHandle();
  const targetUrl = input?.webhookUrl?.trim() || config.webhookUrl;
  if (!targetUrl) {
    throw new UserError('Webhook URL is required');
  }

  // 未提交时沿用已存令牌，明确传入空字符串时按无凭据测试。
  const targetToken = input?.webhookToken ?? config.webhookToken;

  const activeModels = [...modelHandle.getActiveModels()] as AIModelDataType[];
  const sampleModel =
    activeModels[0] || (modelHandle.getAllModels()[0] as AIModelDataType | undefined);

  const modelInfo = sampleModel
    ? {
        modelId: sampleModel.modelId,
        name: sampleModel.name,
        model: sampleModel.model,
        provider: sampleModel.provider,
        type: sampleModel.type
      }
    : {
        modelId: 'test-model',
        name: 'Test Model',
        model: 'test-model',
        provider: 'FastGPT',
        type: 'llm' as const
      };

  const now = new Date();

  // 1. 发送模拟异常通知 (model_status_error)
  try {
    await postWebhookNotification({
      webhookUrl: targetUrl,
      webhookToken: targetToken,
      payload: {
        event: 'model_status_error',
        status: ModelStatusProbeStatusEnum.red,
        model: modelInfo,
        probe: {
          attempts: 4,
          latencyMs: 5000,
          error: 'Connection timeout (test probe alert)',
          startedAt: now.toISOString(),
          requestStartedAt: now.toISOString(),
          requestEndedAt: now.toISOString()
        }
      }
    });
  } catch (error: any) {
    throw new UserError(`Webhook error event failed: ${error?.message || getErrText(error)}`);
  }

  // 2. 发送模拟恢复通知 (model_status_recovered)
  try {
    await postWebhookNotification({
      webhookUrl: targetUrl,
      webhookToken: targetToken,
      payload: {
        event: 'model_status_recovered',
        status: ModelStatusProbeStatusEnum.green,
        model: modelInfo,
        probe: {
          attempts: 1,
          latencyMs: 350,
          error: null,
          startedAt: now.toISOString(),
          requestStartedAt: now.toISOString(),
          requestEndedAt: now.toISOString()
        }
      }
    });
  } catch (error: any) {
    throw new UserError(`Webhook recovered event failed: ${error?.message || getErrText(error)}`);
  }

  return { success: true };
};
