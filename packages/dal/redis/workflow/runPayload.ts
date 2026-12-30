import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { ChatFileTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ChatGeneratingConflictDataSchema } from '@fastgpt/global/core/chat/error';
import {
  UserChatItemSchema,
  UserChatItemValueItemSchema,
  type UserChatItemValueItemType
} from '@fastgpt/global/core/chat/type';
import { WorkflowInterruptAnswerItemSchema } from '@fastgpt/global/core/workflow/checkpoint/type';
import {
  createRedisLogicalKey,
  redisCacheAdapter,
  RedisInvalidArgumentError,
  RedisInvalidResponseError,
  type RedisCacheAdapter
} from '../adapter';
import { WorkflowTransportErrorPayloadSchema } from './stream';

const WORKFLOW_RUN_INPUT_PREFIX = 'wf:input';
const WORKFLOW_RUN_RESULT_PREFIX = 'wf:result';

/** 实时运行输入载荷 TTL（秒），覆盖排队等待与短时恢复窗口。 */
export const WORKFLOW_RUN_INPUT_TTL_SECONDS = 600;
/** 实时运行结果载荷 TTL（秒），供非流式 JSON 与无持久化 `/v1` `detail=true` 读取后自然过期。 */
export const WORKFLOW_RUN_RESULT_TTL_SECONDS = 60;
/** 单次实时运行输入载荷硬上限（字节）：覆盖 10 MiB API 入参体与序列化开销，同时阻断失控大载荷压垮 Redis。 */
export const WORKFLOW_RUN_INPUT_MAX_BYTES = 12 * 1024 * 1024;
/** 单次实时运行结果载荷硬上限（字节）。 */
export const WORKFLOW_RUN_RESULT_MAX_BYTES = 8 * 1024 * 1024;

const AuthorizedFileTypeSchema = strictEnum(ChatFileTypeEnum, {
  reason: '工作流跨进程文件授权清单的文件类型严格限于 ChatFileTypeEnum 枚举值'
});

/** 跨进程工作流文件授权清单项：严禁携带临时预签名 URL，Worker 按 objectKey 懒签发。 */
export const AuthorizedFileManifestItemSchema = z.discriminatedUnion('sourceType', [
  z.object({
    sourceType: z.literal('chatObject'),
    objectKey: z.string().min(1),
    name: z.string().optional(),
    filename: z.string().optional(),
    fileType: AuthorizedFileTypeSchema.optional()
  }),
  z.object({
    sourceType: z.literal('externalHttp'),
    url: z.string().min(1),
    name: z.string().optional(),
    filename: z.string().optional(),
    fileType: AuthorizedFileTypeSchema.optional()
  })
]);
export type AuthorizedFileManifestItem = z.infer<typeof AuthorizedFileManifestItemSchema>;

/** 跨进程链路追踪与请求元信息透传载荷。 */
export const WorkflowRunRequestContextSchema = z.object({
  traceparent: z.string().min(1).optional(),
  tracestate: z.string().min(1).optional(),
  lang: z.string().min(1).optional(),
  requestOrigin: z.string().optional(),
  requestOrigins: z.array(z.string()).optional(),
  originIp: z.string().optional(),
  requestId: z.string().optional()
});
export type WorkflowRunRequestContext = z.infer<typeof WorkflowRunRequestContextSchema>;

/** HTTP 移交 Worker 的生成租约 CAS 交接信息。 */
export const WorkflowRunLeaseHandoverSchema = z.object({
  sourceType: z.string().min(1),
  sourceId: z.string().min(1),
  chatId: z.string().min(1),
  expectedValue: z.string().min(1),
  recovery: ChatGeneratingConflictDataSchema
});
export type WorkflowRunLeaseHandover = z.infer<typeof WorkflowRunLeaseHandoverSchema>;

/** 入口审核已完成标记，用于跨进程跳过重复 Entry Guard 审查。 */
export const WorkflowRunEntryModerationStateSchema = z.object({
  queryChecked: z.boolean(),
  variablesChecked: z.boolean()
});
export type WorkflowRunEntryModerationState = z.infer<typeof WorkflowRunEntryModerationStateSchema>;

const WorkflowRunMemberCheckModeSchema = strictEnum(['activeOnly', 'allowPendingLeave', 'skip'], {
  reason: 'Worker 运行人成员状态复验模式仅限 activeOnly / allowPendingLeave / skip'
});

/**
 * HTTP 已鉴权确认的运行人复验策略（与 HTTP 四类鉴权口径保持 100% 同源）：
 * - 普通成员登录/Token：`activeOnly` + 校验团队与个人注销；
 * - 个人 API Key：`allowPendingLeave` + 校验团队与个人注销；
 * - 应用级 API Key：`skip`（不查归属人在职）+ 仅校验团队有效与团队注销（豁免归属人个人注销）；
 * - 免登录公开分享外链：`skip`（不查发布者在职）+ 校验团队有效与团队/发布者注销；
 * - 系统 Root：`isRoot: true`，豁免 `expectedTeamId` 与注销门禁。
 */
export const WorkflowRunAuthPolicySchema = z.object({
  isRoot: z.boolean().default(false),
  checkMemberActive: WorkflowRunMemberCheckModeSchema.default('activeOnly'),
  checkTeamCancellation: z.boolean().default(true),
  checkUserCancellation: z.boolean().default(true)
});
export type WorkflowRunAuthPolicy = z.infer<typeof WorkflowRunAuthPolicySchema>;

/** 跨进程工作流运行的用户消息契约（复用全局 `UserChatItemSchema` 并保留持久化 `dataId`）。 */
export const WorkflowRunUserContentSchema = UserChatItemSchema.extend({
  dataId: z.string().optional()
});
export type WorkflowRunUserContent = z.infer<typeof WorkflowRunUserContentSchema>;

const workflowRunInputCommonFields = {
  runId: z.string().min(1),
  epoch: z.number().int().positive(),
  teamId: z.string().min(1),
  tmbId: z.string().min(1),
  uid: z.string().min(1),
  chatId: z.string().min(1),
  responseChatItemId: z.string().min(1),
  stream: z.boolean(),
  enqueuedAt: z.number().int().nonnegative(),
  shouldPersistChatRound: z.boolean(),
  shouldFinalizePreparedRound: z.boolean(),
  /** 标记 API 侧 `preChatRound` 已在 `chats` 预写 `{ genRunId, genEpoch: 0, genFinalized: false }`（滚动升级旧 Pod 缺省）。 */
  chatEpochArmed: z.boolean().optional(),
  /** 标记当前流式客户端已声明支持 `streamReset` 控制事件（续跑时无条件发送 `streamReset` 并回放已备忘输出与卡片；未声明客户端在后台同样自动续跑落库，仅流式节点中途崩溃时报错断开脏流、下游崩溃时无缝续流）。 */
  supportsStreamReset: z.boolean().optional(),
  shouldGenerateTitle: z.boolean().default(false),
  fixedTitle: z.string().optional(),
  hasVerifiedMember: z.boolean().optional(),
  isAnonymousVisitor: z.boolean().optional(),
  authPolicy: WorkflowRunAuthPolicySchema.optional(),
  activeCheckpoint: z.unknown().optional(),
  answeringInterrupt: z.unknown().optional(),
  interruptAnswers: z.array(WorkflowInterruptAnswerItemSchema).optional(),
  requestContext: WorkflowRunRequestContextSchema,
  lease: WorkflowRunLeaseHandoverSchema.optional(),
  entryModerationChecked: WorkflowRunEntryModerationStateSchema,
  authorizedFiles: z.array(AuthorizedFileManifestItemSchema),
  maxFileAmount: z.number().int().nonnegative(),
  maxBytesPerFile: z.number().int().positive(),
  userContent: WorkflowRunUserContentSchema,
  /** 可选覆盖 query；缺省时统一由 `resolveWorkflowRunQuery` 从 `userContent.value` 推导，避免双份大文本导致载荷膨胀翻倍。 */
  query: z.array(UserChatItemValueItemSchema).optional(),
  extraMessages: z.array(z.unknown()).optional(),
  historyLimit: z.number().int().nonnegative()
};

const WorkflowAppChatApiVersionSchema = strictEnum(['v1', 'v2'], {
  reason: '在线应用对话工作流仅支持 v1 与 v2 协议版本'
});

/**
 * 线上发布应用对话输入载荷（`/v1/chat/completions` 与 `/v2/chat/completions`）。
 *
 * 严格约束（默认 `z.object` 写入前自动剥离未声明字段并兼容滚动升级）：
 * - 不声明且自动剥离 `runningUserInfo`、`apikey` 明文凭据；
 * - 不声明且自动剥离 `nodes` / `edges` / `chatConfig` / `resources` 100KB+ 图快照，Worker 按 `appVersionId` 查库加载。
 */
export const WorkflowAppChatRunInputSchema = z.object({
  kind: z.literal('appChat'),
  ...workflowRunInputCommonFields,
  apiVersion: WorkflowAppChatApiVersionSchema,
  appId: z.string().min(1),
  appVersionId: z.string().min(1).optional(),
  detail: z.boolean(),
  showCite: z.boolean(),
  showFullText: z.boolean().optional(),
  canDownloadSource: z.boolean().optional(),
  showRunningStatus: z.boolean(),
  responseAllData: z.boolean(),
  workflowRetainDatasetCite: z.boolean(),
  jsonRetainDatasetCite: z.boolean(),
  authType: z.string().min(1),
  source: z.string().min(1),
  sourceName: z.string(),
  publishSource: z.unknown().optional(),
  shareId: z.string().optional(),
  outLinkUid: z.string().optional(),
  apiKeyId: z.string().min(1).optional(),
  variables: z.record(z.string(), z.unknown()),
  pluginInputVariables: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});
export type WorkflowAppChatRunInput = z.infer<typeof WorkflowAppChatRunInputSchema>;

/** 编辑器临时草稿测试输入载荷（`chatTest`），承载未落库的草稿节点与边。 */
export const WorkflowAppTestRunInputSchema = z.object({
  kind: z.literal('appTest'),
  ...workflowRunInputCommonFields,
  appId: z.string().min(1),
  appName: z.string(),
  isRoot: z.boolean(),
  nodes: z.array(z.unknown()),
  edges: z.array(z.unknown()),
  chatConfig: z.record(z.string(), z.unknown()),
  resources: z.array(z.unknown()),
  variables: z.record(z.string(), z.unknown()),
  pluginInputVariables: z.record(z.string(), z.unknown()).optional(),
  appSandboxEnabled: z.boolean()
});
export type WorkflowAppTestRunInput = z.infer<typeof WorkflowAppTestRunInputSchema>;

/** Skill 编辑态调试对话输入载荷（`skill/debugChat`）。 */
export const WorkflowSkillDebugRunInputSchema = z.object({
  kind: z.literal('skillDebug'),
  ...workflowRunInputCommonFields,
  skillId: z.string().min(1),
  skillName: z.string(),
  modelId: z.string().min(1),
  systemPrompt: z.string(),
  isRoot: z.boolean(),
  /** HTTP 侧前置执行 `agentSandboxPrepareActions`（如 `pro` 内置 Skill 同步）产出的沙箱扫描目录。 */
  skillScanDirectories: z.array(z.string().min(1)).optional()
});
export type WorkflowSkillDebugRunInput = z.infer<typeof WorkflowSkillDebugRunInputSchema>;

export const WorkflowRunInputPayloadSchema = z.discriminatedUnion('kind', [
  WorkflowAppChatRunInputSchema,
  WorkflowAppTestRunInputSchema,
  WorkflowSkillDebugRunInputSchema
]);
export type WorkflowRunInputPayload = z.infer<typeof WorkflowRunInputPayloadSchema>;

/** 统一解析跨进程运行载荷中的有效 query（优先显式 `query` 兼容滚动升级旧载荷，否则回读已校验的 `userContent.value`）。 */
export const resolveWorkflowRunQuery = (
  input: Pick<WorkflowRunInputPayload, 'userContent' | 'query'>
): UserChatItemValueItemType[] => input.query ?? input.userContent.value;

const WorkflowRunResultStatusSchema = strictEnum(['completed', 'stopped', 'error'], {
  reason: '实时工作流运行结果终态严格限于 completed / stopped / error'
});

/** 实时运行结果载荷（`wf:result:{runId}`），供非流式 JSON 与无持久化 `/v1` `detail=true` 终态补读。 */
export const WorkflowRunResultPayloadSchema = z.object({
  runId: z.string().min(1),
  epoch: z.number().int().positive(),
  status: WorkflowRunResultStatusSchema,
  error: WorkflowTransportErrorPayloadSchema.optional(),
  errorMessage: z.string().optional(),
  errorCode: z.number().int().optional(),
  errorData: z.unknown().optional(),
  assistantResponses: z.array(z.unknown()).optional(),
  newVariables: z.record(z.string(), z.unknown()).optional(),
  generatedTitle: z.string().optional(),
  finalError: z.unknown().optional(),
  flowResponses: z.array(z.unknown()).optional(),
  durationSeconds: z.number().optional(),
  stopped: z.boolean().optional()
});
export type WorkflowRunResultPayload = z.infer<typeof WorkflowRunResultPayloadSchema>;

export const getWorkflowRunInputKey = (runId: string) =>
  createRedisLogicalKey({ namespace: WORKFLOW_RUN_INPUT_PREFIX, segments: [runId] });

export const getWorkflowRunResultKey = (runId: string, epoch = 1) =>
  createRedisLogicalKey({
    namespace: WORKFLOW_RUN_RESULT_PREFIX,
    segments: [runId, String(epoch)]
  });

export type WorkflowRunPayloadRedisClient = Pick<
  RedisCacheAdapter,
  'set' | 'get' | 'delete' | 'expire'
>;

export type WorkflowRunPayloadStoreOptions = {
  redis?: WorkflowRunPayloadRedisClient;
  inputTtlSeconds?: number;
  resultTtlSeconds?: number;
  maxInputBytes?: number;
  maxResultBytes?: number;
};

/** 校验序列化后的输入载荷字节数不超过硬上限，供生产 BullMQ、Loopback 及入队前置 fail-fast 共用。 */
export const assertWorkflowRunInputSizeWithinLimit = ({
  serialized,
  maxBytes = WORKFLOW_RUN_INPUT_MAX_BYTES,
  operation = 'workflowRunPayload.setInput'
}: {
  serialized: string;
  maxBytes?: number;
  operation?: string;
}): number => {
  const sizeBytes = Buffer.byteLength(serialized, 'utf8');
  if (sizeBytes > maxBytes) {
    throw new RedisInvalidArgumentError({
      operation,
      message: `Workflow run input payload exceeds max bytes (${sizeBytes} > ${maxBytes})`
    });
  }
  return sizeBytes;
};

/**
 * 跨进程工作流运行载荷存储（`wf:input:{runId}` 与 `wf:result:{runId}`）。
 *
 * 默认走主 `redisCacheAdapter`（与 BullMQ Job 同库），避免独立 `STREAM_REDIS_URL`（`volatile-ttl`）
 * 在高水位下优先驱逐 60s 短 TTL 的 `wf:result` 或在途 `wf:input`。
 */
export class WorkflowRunPayloadStore {
  private readonly redis: WorkflowRunPayloadRedisClient;
  private readonly inputTtlMs: number;
  private readonly resultTtlMs: number;
  private readonly maxInputBytes: number;
  private readonly maxResultBytes: number;

  constructor({
    redis = redisCacheAdapter,
    inputTtlSeconds = WORKFLOW_RUN_INPUT_TTL_SECONDS,
    resultTtlSeconds = WORKFLOW_RUN_RESULT_TTL_SECONDS,
    maxInputBytes = WORKFLOW_RUN_INPUT_MAX_BYTES,
    maxResultBytes = WORKFLOW_RUN_RESULT_MAX_BYTES
  }: WorkflowRunPayloadStoreOptions = {}) {
    this.redis = redis;
    this.inputTtlMs = inputTtlSeconds * 1000;
    this.resultTtlMs = resultTtlSeconds * 1000;
    this.maxInputBytes = maxInputBytes;
    this.maxResultBytes = maxResultBytes;
  }

  /** 写入 `wf:input:{runId}`（默认 EX 600s），先经 Zod 校验并拦截超限大载荷。 */
  async setInput(payload: WorkflowRunInputPayload): Promise<void> {
    const parsed = WorkflowRunInputPayloadSchema.parse(payload);
    const serialized = JSON.stringify(parsed);
    assertWorkflowRunInputSizeWithinLimit({
      serialized,
      maxBytes: this.maxInputBytes
    });

    await this.redis.set({
      key: getWorkflowRunInputKey(parsed.runId),
      value: serialized,
      ttlMs: this.inputTtlMs
    });
  }

  /** 读取并校验 `wf:input:{runId}`；缺失或已过期时返回 undefined。 */
  async getInput(runId: string): Promise<WorkflowRunInputPayload | undefined> {
    const raw = await this.redis.get(getWorkflowRunInputKey(runId));
    if (raw === null) return undefined;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunPayload.getInput',
        message: 'Workflow run input payload is not valid JSON'
      });
    }

    const parsed = WorkflowRunInputPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunPayload.getInput',
        message: `Workflow run input payload failed schema validation: ${parsed.error.message}`
      });
    }
    return parsed.data;
  }

  /** 续期 `wf:input:{runId}` TTL（运行心跳期间与闸门键同步续期，防止长任务 >10min 后交接/接管读不到入参）。 */
  async touchInput(runId: string): Promise<boolean> {
    return this.redis.expire({
      key: getWorkflowRunInputKey(runId),
      ttlSeconds: Math.max(1, Math.ceil(this.inputTtlMs / 1000))
    });
  }

  /** 删除 `wf:input:{runId}`（用于排队超时取消或 Worker 读取完毕后尽早释放内存）。 */
  async deleteInput(runId: string): Promise<boolean> {
    return this.redis.delete(getWorkflowRunInputKey(runId));
  }

  /** 写入 `wf:result:{runId}`（默认 EX 60s）。 */
  async setResult(payload: WorkflowRunResultPayload): Promise<void> {
    const parsed = WorkflowRunResultPayloadSchema.parse(payload);
    const serialized = JSON.stringify(parsed);
    const sizeBytes = Buffer.byteLength(serialized, 'utf8');
    if (sizeBytes > this.maxResultBytes) {
      throw new RedisInvalidArgumentError({
        operation: 'workflowRunPayload.setResult',
        message: `Workflow run result payload exceeds max bytes (${sizeBytes} > ${this.maxResultBytes})`
      });
    }

    await this.redis.set({
      key: getWorkflowRunResultKey(parsed.runId, parsed.epoch),
      value: serialized,
      ttlMs: this.resultTtlMs
    });
  }

  /** 读取并校验 `wf:result:{runId}:{epoch}`；缺失、已过期或代次不匹配时返回 undefined。 */
  async getResult(runId: string, expectedEpoch = 1): Promise<WorkflowRunResultPayload | undefined> {
    const raw = await this.redis.get(getWorkflowRunResultKey(runId, expectedEpoch));
    if (raw === null) return undefined;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunPayload.getResult',
        message: 'Workflow run result payload is not valid JSON'
      });
    }

    const parsed = WorkflowRunResultPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new RedisInvalidResponseError({
        operation: 'workflowRunPayload.getResult',
        message: `Workflow run result payload failed schema validation: ${parsed.error.message}`
      });
    }
    if (parsed.data.epoch !== expectedEpoch) {
      return undefined;
    }
    return parsed.data;
  }
}

export const workflowRunPayloadStore = new WorkflowRunPayloadStore();
