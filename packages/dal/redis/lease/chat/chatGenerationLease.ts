import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { ChatIdSchema } from '@fastgpt/global/core/chat/schema';
import { z } from 'zod';
import { asRedisLogicalKey, redisCacheAdapter, type RedisCacheAdapter } from '../../adapter';
import { getWorkflowStopSignalKey } from '../../caches/workflowStopSignal';
import { RedisInvalidArgumentError, RedisInvalidResponseError } from '../../runtime/errors';
import { parsePositiveInteger } from '../../runtime/validation';

const CHAT_GENERATION_LEASE_PREFIX = 'chat:generation:lease';

// 获取脚本只读出旧停止标记，不做删除：命令可能在调用方超时放行后才实际执行。
const ACQUIRE_CHAT_GENERATION_LEASE_SCRIPT = `
if not redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2], "NX") then return {0, redis.call("GET", KEYS[1])} end
return {1, redis.call("GET", KEYS[2])}
`;
const AcquireResponseSchema = z.tuple([
  z.union([z.literal(0), z.literal(1)]),
  z.string().nullable()
]);
// 仅当当前值仍精确匹配 oldToken 时原位替换并保留剩余 TTL，防止失租后误覆写新持有者的租约。
const UPDATE_CHAT_GENERATION_LEASE_TOKEN_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[1], ARGV[2], "KEEPTTL")
return 1
`;
// 仅当当前值仍精确匹配 oldToken 时原位替换并刷新 PX TTL（供 Worker 接管 HTTP 租约时原子续期）。
const TAKEOVER_CHAT_GENERATION_LEASE_TOKEN_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[1], ARGV[2], "PX", ARGV[3])
return 1
`;
const UpdateTokenResponseSchema = z.union([z.literal(0), z.literal(1)]);

export const ChatGenerationLeaseParamsSchema = z.object({
  sourceType: z.string().min(1),
  sourceId: z.string().min(1),
  chatId: ChatIdSchema.min(1)
});
export type ChatGenerationLeaseParams = z.infer<typeof ChatGenerationLeaseParamsSchema>;

export type ChatGenerationLeaseCacheOptions = {
  redis?: RedisCacheAdapter;
};

/** 构造会话生成租约 key；App 与其他对话来源通过 sourceType 隔离。 */
export const getChatGenerationLeaseKey = (params: ChatGenerationLeaseParams) => {
  const parsed = ChatGenerationLeaseParamsSchema.parse(params);
  // Mongo ObjectId 大小写等价，避免同一资源因请求参数大小写不同而查到另一条 lease。
  const sourceId = normalizeEntityId(parsed.sourceId);
  return asRedisLogicalKey(
    `${CHAT_GENERATION_LEASE_PREFIX}:${parsed.sourceType}:${sourceId}:${parsed.chatId}`
  );
};

/** 按会话管理生成租约；token 仅用于原子续租和释放，不进入业务数据。 */
export class ChatGenerationLeaseCache {
  private readonly redis: RedisCacheAdapter;

  constructor({ redis = redisCacheAdapter }: ChatGenerationLeaseCacheOptions = {}) {
    this.redis = redis;
  }

  /** 获取成功返回旧 stop 快照；明确占用时返回当前 lease 值，供上层解析恢复信息。 */
  async tryAcquire({
    params,
    token,
    ttlMs
  }: {
    params: ChatGenerationLeaseParams;
    token: string;
    ttlMs: number;
  }) {
    const operation = 'chatGenerationLease.acquire';
    if (typeof token !== 'string' || token.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'token must be a non-empty string'
      });
    }
    const parsedTtlMs = parsePositiveInteger({ value: ttlMs, operation, field: 'ttlMs' });
    const result = await this.redis.evalScript({
      script: ACQUIRE_CHAT_GENERATION_LEASE_SCRIPT,
      keys: [getChatGenerationLeaseKey(params), getWorkflowStopSignalKey(params)],
      args: [token, parsedTtlMs]
    });
    const parsed = AcquireResponseSchema.safeParse(result);
    if (!parsed.success) {
      throw new RedisInvalidResponseError({
        operation,
        message: 'Redis chat generation lease acquire returned an unsupported response'
      });
    }
    const [acquired, snapshot] = parsed.data;
    return {
      acquired: acquired === 1,
      stopSignal: acquired === 1 ? snapshot : null,
      occupiedValue: acquired === 0 ? snapshot : null
    };
  }

  /** 原子 Lua CAS 替换租约载荷：未传 `ttlMs` 时沿用 `KEEPTTL`，传入 `ttlMs` 时同步刷新 PX TTL（用于 Worker 接管）。 */
  async updateToken({
    params,
    oldToken,
    newToken,
    ttlMs
  }: {
    params: ChatGenerationLeaseParams;
    oldToken: string;
    newToken: string;
    ttlMs?: number;
  }): Promise<boolean> {
    const operation = 'chatGenerationLease.updateToken';
    if (typeof oldToken !== 'string' || oldToken.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'oldToken must be a non-empty string'
      });
    }
    if (typeof newToken !== 'string' || newToken.length === 0) {
      throw new RedisInvalidArgumentError({
        operation,
        message: 'newToken must be a non-empty string'
      });
    }
    const result =
      ttlMs !== undefined
        ? await this.redis.evalScript({
            script: TAKEOVER_CHAT_GENERATION_LEASE_TOKEN_SCRIPT,
            keys: [getChatGenerationLeaseKey(params)],
            args: [
              oldToken,
              newToken,
              parsePositiveInteger({ value: ttlMs, operation, field: 'ttlMs' })
            ]
          })
        : await this.redis.evalScript({
            script: UPDATE_CHAT_GENERATION_LEASE_TOKEN_SCRIPT,
            keys: [getChatGenerationLeaseKey(params)],
            args: [oldToken, newToken]
          });
    const parsed = UpdateTokenResponseSchema.safeParse(result);
    if (!parsed.success) {
      throw new RedisInvalidResponseError({
        operation,
        message: 'Redis chat generation lease updateToken returned an unsupported response'
      });
    }
    return parsed.data === 1;
  }

  async renew({
    params,
    token,
    ttlMs
  }: {
    params: ChatGenerationLeaseParams;
    token: string;
    ttlMs: number;
  }) {
    return this.redis.renewLease({
      key: getChatGenerationLeaseKey(params),
      token,
      ttlMs
    });
  }

  async release({ params, token }: { params: ChatGenerationLeaseParams; token: string }) {
    return this.redis.releaseLease({
      key: getChatGenerationLeaseKey(params),
      token
    });
  }

  /** 一次 MGET 读取同一资源下的会话租约；结果与 chatIds 一一对应，不暴露 Redis 客户端。 */
  async getTokens({
    sourceType,
    sourceId,
    chatIds
  }: Omit<ChatGenerationLeaseParams, 'chatId'> & { chatIds: readonly string[] }) {
    return this.redis.getMany(
      chatIds.map((chatId) => getChatGenerationLeaseKey({ sourceType, sourceId, chatId }))
    );
  }
}
