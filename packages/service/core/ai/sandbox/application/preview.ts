import { ChatIdSchema, ChatSourceTypeSchema } from '@fastgpt/global/core/chat/schema';
import {
  normalizeSandboxPreviewBaseUrl,
  resolveConfiguredSandboxSiteOrigins,
  resolveSandboxPreviewMode,
  type SandboxPreviewMode
} from '@fastgpt/global/core/ai/sandbox/preview';
import { getCurrentRequestOrigins } from '../../../../common/http/requestContext';
import { getSystemInstanceConfig } from '../../../../common/system/systemInstanceConfig/runtime';
/**
 * 沙盒业务层：创建并解析 workspace 只读预览 session。
 *
 * Preview token 为不含业务前缀的随机 session ID，sandbox 运行态查询参数只保存在主站，
 * 不包含 provider endpoint 或 IDE Agent 内部口令。文件路径必须落在当前 provider 的
 * workDirectory 内，并以 URL path segment 形式传给 agent-proxy。
 */
import {
  SANDBOX_PREVIEW_SESSION_TTL_SECONDS,
  SANDBOX_PREVIEW_SESSION_MAX_PER_SANDBOX,
  SANDBOX_PREVIEW_SESSION_ID_LENGTH
} from '../constants';
import z from 'zod';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { getAgentSandboxProxyConfig } from '../config';
import { getSandboxStaticRuntimePaths } from '../infrastructure/opensandbox/runtimeProfile';
import { resolveSandboxRuntimePath, trimSandboxPathRight } from '../utils';
const SANDBOX_PREVIEW_SESSION_KEY_PREFIX = 'sandbox:preview';
const CREATE_SANDBOX_PREVIEW_SESSION_SCRIPT = `
redis.call("zremrangebyscore", KEYS[1], "-inf", ARGV[1])
if redis.call("zcard", KEYS[1]) >= tonumber(ARGV[2]) then
  return 0
end
redis.call("set", KEYS[2], ARGV[3], "EX", ARGV[4])
redis.call("zadd", KEYS[1], tonumber(ARGV[1]) + tonumber(ARGV[4]) * 1000, ARGV[5])
redis.call("expire", KEYS[1], ARGV[4])
return 1
`;

const SandboxPreviewSessionIdSchema = z
  .string()
  .length(SANDBOX_PREVIEW_SESSION_ID_LENGTH)
  .regex(new RegExp(`^[a-z][a-zA-Z0-9]{${SANDBOX_PREVIEW_SESSION_ID_LENGTH - 1}}$`));

const SandboxPreviewSessionSchema = z.object({
  sandboxId: z.string().min(1),
  sourceType: ChatSourceTypeSchema,
  sourceId: z.string().min(1),
  userId: z.string(),
  chatId: ChatIdSchema.min(1),
  downloadOnly: z.boolean().optional()
});
export type SandboxPreviewSession = z.infer<typeof SandboxPreviewSessionSchema>;

export const getConfiguredSandboxSiteOrigins = (): string[] =>
  resolveConfiguredSandboxSiteOrigins(getSystemInstanceConfig().site);

export const getCurrentSandboxPreviewMode = (requestOrigins?: readonly string[]) =>
  resolveSandboxPreviewMode({
    previewUrl: getAgentSandboxProxyConfig().previewUrl,
    siteOrigins: getConfiguredSandboxSiteOrigins(),
    requestOrigins: requestOrigins ?? getCurrentRequestOrigins()
  });

const sandboxPreviewUnavailableErrorBrand = Symbol.for('fastgpt.SandboxPreviewUnavailableError');

export class SandboxPreviewUnavailableError extends Error {
  readonly [sandboxPreviewUnavailableErrorBrand] = true;
  override name = 'SandboxPreviewUnavailableError';
  constructor(readonly mode: Exclude<SandboxPreviewMode, 'preview'>) {
    super(
      mode === 'disabled'
        ? 'Agent Sandbox preview proxy URL is not configured'
        : 'Agent Sandbox HTML preview is disabled when site origin is unconfigured or matches preview URL'
    );
  }
}

export const isSandboxPreviewUnavailableError = (
  error: unknown
): error is SandboxPreviewUnavailableError =>
  error instanceof SandboxPreviewUnavailableError ||
  (error instanceof Error &&
    sandboxPreviewUnavailableErrorBrand in error &&
    error[sandboxPreviewUnavailableErrorBrand] === true);

const getSandboxPreviewSessionIndexKey = (sandboxId: string) =>
  asRedisLogicalKey(`${SANDBOX_PREVIEW_SESSION_KEY_PREFIX}:${sandboxId}:active`);
const getPreviewSessionKey = (sessionId: string) =>
  asRedisLogicalKey(`${SANDBOX_PREVIEW_SESSION_KEY_PREFIX}:session:${sessionId}`);

export class SandboxPreviewSessionLimitError extends Error {
  constructor() {
    super(
      `Active sandbox preview session limit reached (${SANDBOX_PREVIEW_SESSION_MAX_PER_SANDBOX})`
    );
    this.name = 'SandboxPreviewSessionLimitError';
  }
}

// Next.js/Turbopack 按需拆包可能多次加载模块，使用进程内共享 Symbol 保持错误身份。
const sandboxPreviewSessionInvalidErrorBrand = Symbol.for(
  'fastgpt.SandboxPreviewSessionInvalidError'
);

export class SandboxPreviewSessionInvalidError extends Error {
  readonly [sandboxPreviewSessionInvalidErrorBrand] = true;
  override name = 'SandboxPreviewSessionInvalidError';
}

/** 跨 chunk 识别无效或已过期预览会话错误；非 Error 对象及 Redis 等基础设施异常返回 false。 */
export const isSandboxPreviewSessionInvalidError = (
  error: unknown
): error is SandboxPreviewSessionInvalidError =>
  error instanceof SandboxPreviewSessionInvalidError ||
  (error instanceof Error &&
    sandboxPreviewSessionInvalidErrorBrand in error &&
    error[sandboxPreviewSessionInvalidErrorBrand] === true);

/**
 * 创建短期 Preview session。
 *
 * Lua 脚本在一次原子操作内清理过期索引、检查限额并写入 session，避免扫描 Redis 全库，
 * 也防止并发签发突破单 Sandbox 上限。session key 和活动索引均按 TTL 自动清理。
 * session 按随机 token 查询，按 sandboxId 统计限额；proxy 无需理解 sandboxId 或来源类型。
 */
export async function createSandboxPreviewSession(context: SandboxPreviewSession): Promise<string> {
  const parsedContext = SandboxPreviewSessionSchema.parse(context);
  const sessionId = getNanoid(SANDBOX_PREVIEW_SESSION_ID_LENGTH);
  const created = await redisCacheAdapter.evalScript({
    script: CREATE_SANDBOX_PREVIEW_SESSION_SCRIPT,
    keys: [
      getSandboxPreviewSessionIndexKey(parsedContext.sandboxId),
      getPreviewSessionKey(sessionId)
    ],
    args: [
      Date.now(),
      SANDBOX_PREVIEW_SESSION_MAX_PER_SANDBOX,
      JSON.stringify(parsedContext),
      SANDBOX_PREVIEW_SESSION_TTL_SECONDS,
      sessionId
    ]
  });
  if (Number(created) !== 1) {
    throw new SandboxPreviewSessionLimitError();
  }

  return sessionId;
}

/**
 * 解析 Preview session（仅支持新格式随机 sessionId，Redis key：`sandbox:preview:session:<sessionId>`）。
 */
export async function resolveSandboxPreviewSession(
  credential: string
): Promise<SandboxPreviewSession> {
  let sessionKey: ReturnType<typeof getPreviewSessionKey>;
  try {
    sessionKey = getPreviewSessionKey(SandboxPreviewSessionIdSchema.parse(credential));
  } catch {
    throw new SandboxPreviewSessionInvalidError('Invalid sandbox preview session');
  }

  // Redis 读取异常保持原样上抛，不与“会话不存在/已过期”混淆。
  const serializedContext = await redisCacheAdapter.get(sessionKey);
  if (!serializedContext) {
    throw new SandboxPreviewSessionInvalidError('Invalid or expired sandbox preview session');
  }

  try {
    return SandboxPreviewSessionSchema.parse(JSON.parse(serializedContext));
  } catch {
    throw new SandboxPreviewSessionInvalidError('Invalid sandbox preview session');
  }
}

/**
 * 将工具/API 输入路径规整为 provider 绝对路径和 workspace 相对路径。
 *
 * 调用方已通过 `resolveRuntimePath` 验证过 workspace 边界；这里统一提取相对路径，
 * workspace 外路径、空路径、反斜杠、控制字符和非规范 segment 一律拒绝。
 */
export function resolveSandboxPreviewPath(filePath: string): {
  providerPath: string;
  relativePath: string;
} {
  if (!filePath || filePath.includes('\\') || /[\u0000-\u001F\u007F]/.test(filePath)) {
    throw new Error('Invalid sandbox preview path');
  }

  const workDirectory = trimSandboxPathRight(getSandboxStaticRuntimePaths().workDirectory);
  const providerPath = resolveSandboxRuntimePath({
    path: filePath,
    runtimePaths: {
      workspaceRoot: workDirectory,
      sessionWorkDirectory: workDirectory
    },
    options: {
      allowAbsolutePath: true,
      allowOutsideWorkspace: false
    }
  });
  const relativePath = providerPath.slice(workDirectory.length).replace(/^\/+/, '');
  const segments = relativePath.split('/');
  if (
    !relativePath ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error('Invalid sandbox preview path');
  }

  return { providerPath, relativePath };
}

const getSandboxPreviewProxyBaseUrl = () => {
  const normalized = normalizeSandboxPreviewBaseUrl(getAgentSandboxProxyConfig().previewUrl);
  if (!normalized) {
    throw new Error('Agent Sandbox preview proxy URL is not configured');
  }
  return normalized;
};

type SandboxPreviewTarget =
  | { relativePath: string; filePath?: never }
  | { filePath: string; relativePath?: never };

/** 使用已创建的 Preview session 构建一个 workspace 文件 URL。 */
export function buildSandboxPreviewFileUrl(
  params: { sessionId: string } & SandboxPreviewTarget
): string {
  const relativePath =
    params.relativePath !== undefined
      ? params.relativePath
      : resolveSandboxPreviewPath(params.filePath).relativePath;
  const encodedPath = relativePath.split('/').map(encodeURIComponent).join('/');
  return `${getSandboxPreviewProxyBaseUrl()}/preview/${encodeURIComponent(params.sessionId)}/${encodedPath}`;
}

/** 为一个 workspace 文件创建 session 并返回完整 direct preview URL（仅独立跨源 preview 模式可用）。 */
export async function createSandboxPreviewFileUrl({
  context,
  ...target
}: {
  context: SandboxPreviewSession;
} & SandboxPreviewTarget): Promise<string> {
  const mode = getCurrentSandboxPreviewMode();
  if (mode !== 'preview') throw new SandboxPreviewUnavailableError(mode);
  return buildSandboxPreviewFileUrl({
    sessionId: await createSandboxPreviewSession(context),
    ...target
  });
}
