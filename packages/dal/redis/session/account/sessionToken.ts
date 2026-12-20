import { normalizeEntityId } from '@fastgpt/global/common/string/entityId';
import { z } from 'zod';
import { asRedisLogicalKey, redisCacheAdapter, type RedisCacheAdapter } from '../../adapter';
import { RedisInvalidResponseError } from '../../runtime/errors';
import {
  DigestSchema,
  RotationResultSchema,
  SessionTokenDataSchema,
  type SessionTokenData,
  type SessionTokenRotationResult
} from './schema';
import {
  CREATE_ACCOUNT_SESSION_SCRIPT,
  GET_ACCOUNT_SESSION_DATA_SCRIPT,
  IS_ACCOUNT_SESSION_REPLAY_PROOF_SCRIPT,
  REPLACE_ACCOUNT_SESSION_SCRIPT,
  ROTATE_ACCOUNT_SESSION_SCRIPT,
  WAS_ACCOUNT_SESSION_CONSUMED_SCRIPT
} from './scripts';

/**
 * 账号双凭证会话的 Redis 存储。主记录与短期幂等 Key 使用相同 hash tag，兼容同槽原子脚本。
 * 读取、解析和写入错误均上抛，认证不能在 Redis 异常时放行。
 */
export class SessionTokenCache {
  private readonly redis: RedisCacheAdapter;

  constructor({ redis = redisCacheAdapter }: { redis?: RedisCacheAdapter } = {}) {
    this.redis = redis;
  }

  private getKey = (sessionId: string) => {
    // ID 只能是安全路由字符，禁止调用方注入 hash tag 或 SCAN glob。
    if (!/^[\w-]+:[\w-]+$/.test(sessionId)) throw new Error('Invalid stable session ID');
    return asRedisLogicalKey(`session-token:{${sessionId}}`);
  };

  private getReplayKey = (sessionId: string) => {
    this.getKey(sessionId);
    return asRedisLogicalKey(`session-token-replay:{${sessionId}}`);
  };

  /** 只创建不存在的设备会话，绝不覆盖已有会话或重新使用旧 ID。 */
  async create({ sessionId, data }: { sessionId: string; data: SessionTokenData }) {
    const parsed = SessionTokenDataSchema.parse(data);
    const result = await this.redis.evalScript({
      script: CREATE_ACCOUNT_SESSION_SCRIPT,
      keys: [this.getKey(sessionId)],
      args: [JSON.stringify(parsed), Math.min(parsed.refreshExpiresAt, parsed.absoluteExpiresAt)]
    });
    return result === 1;
  }

  /** 读取会话；缺失返回 undefined，损坏数据作为基础设施异常上报。 */
  async get(sessionId: string): Promise<SessionTokenData | undefined> {
    const raw = await this.redis.evalScript({
      script: GET_ACCOUNT_SESSION_DATA_SCRIPT,
      keys: [this.getKey(sessionId)]
    });
    if (raw === null) return;
    try {
      if (typeof raw !== 'string') throw new Error('Invalid Redis response');
      return SessionTokenDataSchema.parse(JSON.parse(raw));
    } catch {
      throw new RedisInvalidResponseError({
        operation: 'sessionToken.get',
        message: 'Invalid session data'
      });
    }
  }

  /** 验证旧 RT 是否确由当前安全上下文消费过，公开 ID 或随机摘要不能获得刷新身份。 */
  async wasConsumed({
    sessionId,
    refreshHash,
    contextVersion
  }: {
    sessionId: string;
    refreshHash: string;
    contextVersion: number;
  }) {
    return (
      (await this.redis.evalScript({
        script: WAS_ACCOUNT_SESSION_CONSUMED_SCRIPT,
        keys: [this.getKey(sessionId)],
        args: [DigestSchema.parse(refreshHash), z.int().positive().parse(contextVersion)]
      })) === 1
    );
  }

  /** 旧 RT 只在当前幂等窗口内可作为撤销操作的身份凭证，历史消费记录不授予权限。 */
  async isReplayProof({
    sessionId,
    refreshHash,
    generation,
    contextVersion
  }: {
    sessionId: string;
    refreshHash: string;
    generation: number;
    contextVersion: number;
  }) {
    return (
      (await this.redis.evalScript({
        script: IS_ACCOUNT_SESSION_REPLAY_PROOF_SCRIPT,
        keys: [this.getReplayKey(sessionId)],
        args: [
          DigestSchema.parse(refreshHash),
          z.int().positive().parse(generation),
          z.int().positive().parse(contextVersion)
        ]
      })) === 1
    );
  }

  /**
   * 用 Refresh 摘要原子兑换唯一后继；同一旧值的短期重试返回同一加密结果。
   * known-used 摘要保存在主会话中；随机无效值或旧上下文值不触发撤销，避免被用于踢人。
   */
  async rotate({
    sessionId,
    refreshHash,
    accessHash,
    now,
    preRefreshMs,
    replayTtlMs,
    next,
    envelope
  }: {
    sessionId: string;
    refreshHash: string;
    accessHash?: string;
    now: number;
    preRefreshMs: number;
    replayTtlMs: number;
    next: SessionTokenData;
    envelope: string;
  }): Promise<SessionTokenRotationResult> {
    const result = await this.redis.evalScript({
      script: ROTATE_ACCOUNT_SESSION_SCRIPT,
      keys: [this.getKey(sessionId), this.getReplayKey(sessionId)],
      args: [
        z.int().nonnegative().parse(now),
        DigestSchema.parse(refreshHash),
        accessHash === undefined ? '' : DigestSchema.parse(accessHash),
        z.int().nonnegative().parse(preRefreshMs),
        JSON.stringify(SessionTokenDataSchema.parse(next)),
        z.string().min(1).parse(envelope),
        z.int().positive().parse(replayTtlMs)
      ]
    });
    if (typeof result !== 'string')
      throw new RedisInvalidResponseError({
        operation: 'sessionToken.rotate',
        message: 'Invalid rotation response'
      });
    return RotationResultSchema.parse(JSON.parse(result));
  }

  /** 安全轮换 / 切团队原子替换上下文；保留原始设备身份和绝对上限，删除旧刷新恢复结果。 */
  async replace({
    sessionId,
    next,
    now,
    expectedGeneration,
    expectedContextVersion
  }: {
    sessionId: string;
    next: SessionTokenData;
    now: number;
    expectedGeneration: number;
    expectedContextVersion: number;
  }) {
    return (
      (await this.redis.evalScript({
        script: REPLACE_ACCOUNT_SESSION_SCRIPT,
        keys: [this.getKey(sessionId), this.getReplayKey(sessionId)],
        args: [
          JSON.stringify(SessionTokenDataSchema.parse(next)),
          z.int().nonnegative().parse(now),
          z.int().positive().parse(expectedGeneration),
          z.int().positive().parse(expectedContextVersion)
        ]
      })) === 1
    );
  }

  /** 撤销整个设备会话并删除其短期刷新结果。 */
  async delete(sessionId: string) {
    await this.redis.deleteMany([this.getKey(sessionId), this.getReplayKey(sessionId)]);
  }

  /** 按稳定用户前缀仅扫描设备会话 ID（不读取或反序列化 value），避免单条脏数据阻断全设备撤销或计数。 */
  async listSessionIdsByUser(userId: string): Promise<string[]> {
    const normalizedUserId = normalizeEntityId(String(userId));
    if (!/^[\w-]+$/.test(normalizedUserId)) throw new Error('Invalid session user ID');
    const keyPrefix = 'session-token:{';
    const sessionIds = new Set<string>();
    for await (const keys of this.redis.iterateByPrefix({
      prefix: asRedisLogicalKey(`${keyPrefix}${normalizedUserId}`)
    })) {
      for (const key of keys) {
        if (!key.startsWith(keyPrefix) || !key.endsWith('}')) continue;
        const sessionId = key.slice(keyPrefix.length, -1);
        if (/^[\w-]+:[\w-]+$/.test(sessionId)) {
          sessionIds.add(sessionId);
        }
      }
    }
    return Array.from(sessionIds);
  }

  /** 按稳定用户前缀枚举可解析的设备会话；单条损坏记录隔离跳过，连接等基础设施错误继续上抛。 */
  async listByUser(userId: string) {
    const sessionIds = await this.listSessionIdsByUser(userId);
    const result: { sessionId: string; data: SessionTokenData }[] = [];
    for (const sessionId of sessionIds) {
      try {
        const data = await this.get(sessionId);
        if (data) result.push({ sessionId, data });
      } catch (error) {
        if (error instanceof RedisInvalidResponseError) continue;
        throw error;
      }
    }
    return result;
  }
}
