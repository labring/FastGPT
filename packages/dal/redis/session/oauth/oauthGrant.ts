import { z } from 'zod';
import { asRedisLogicalKey, redisCacheAdapter, type RedisCacheAdapter } from '../../adapter';
import { RedisInvalidResponseError } from '../../runtime/errors';
import { DigestSchema } from '../account/schema';
import {
  OAuthAuthCodeConsumeResultSchema,
  OAuthAuthCodeDataSchema,
  OAuthDeviceApproveResultSchema,
  OAuthDeviceGrantDataSchema,
  OAuthDevicePollResultSchema,
  type OAuthAuthCodeConsumeResult,
  type OAuthAuthCodeData,
  type OAuthDeviceApproveResult,
  type OAuthDeviceGrantData,
  type OAuthDevicePollResult
} from './schema';
import {
  APPROVE_OAUTH_DEVICE_SCRIPT,
  CONSUME_OAUTH_CODE_SCRIPT,
  CREATE_OAUTH_KEY_NX_SCRIPT,
  POLL_OAUTH_DEVICE_SCRIPT
} from './scripts';

/**
 * OAuth 短期授权态（Authorization Code 与 Device Code）的 Redis 持久化封装。
 * 所有键仅接受 SHA-256 摘要，不落盘任何原始授权码明文；全部 Lua 脚本严格单键操作，兼容 Redis Cluster。
 */
export class OAuthGrantCache {
  private readonly redis: RedisCacheAdapter;

  constructor({ redis = redisCacheAdapter }: { redis?: RedisCacheAdapter } = {}) {
    this.redis = redis;
  }

  private getAuthCodeKey = (codeHash: string) =>
    asRedisLogicalKey(`oauth-code:${DigestSchema.parse(codeHash)}`);

  private getDeviceKey = (deviceCodeHash: string) =>
    asRedisLogicalKey(`oauth-device:${DigestSchema.parse(deviceCodeHash)}`);

  private getUserCodeKey = (userCodeHash: string) =>
    asRedisLogicalKey(`oauth-user-code:${DigestSchema.parse(userCodeHash)}`);

  /** 仅在授权码摘要不存在时写入 60s 一次性授权码。 */
  async createAuthCode({
    codeHash,
    data,
    ttlMs
  }: {
    codeHash: string;
    data: OAuthAuthCodeData;
    ttlMs: number;
  }): Promise<boolean> {
    const parsed = OAuthAuthCodeDataSchema.parse(data);
    const result = await this.redis.evalScript({
      script: CREATE_OAUTH_KEY_NX_SCRIPT,
      keys: [this.getAuthCodeKey(codeHash)],
      args: [JSON.stringify(parsed), z.int().positive().parse(ttlMs)]
    });
    return result === 1;
  }

  /** 原子单次消费授权码；并发双换票最多只有一次返回 consumed。 */
  async consumeAuthCode({
    codeHash,
    now
  }: {
    codeHash: string;
    now: number;
  }): Promise<OAuthAuthCodeConsumeResult> {
    const result = await this.redis.evalScript({
      script: CONSUME_OAUTH_CODE_SCRIPT,
      keys: [this.getAuthCodeKey(codeHash)],
      args: [z.int().nonnegative().parse(now)]
    });
    if (typeof result !== 'string') {
      throw new RedisInvalidResponseError({
        operation: 'oauthGrant.consumeAuthCode',
        message: 'Invalid auth code consume response'
      });
    }
    return OAuthAuthCodeConsumeResultSchema.parse(JSON.parse(result));
  }

  /** 创建设备授权记录及其 user_code 反查索引；若主记录写入碰撞则回滚索引键。 */
  async createDeviceGrant({
    deviceCodeHash,
    userCodeHash,
    data,
    ttlMs
  }: {
    deviceCodeHash: string;
    userCodeHash: string;
    data: OAuthDeviceGrantData;
    ttlMs: number;
  }): Promise<boolean> {
    const parsed = OAuthDeviceGrantDataSchema.parse(data);
    const parsedTtl = z.int().positive().parse(ttlMs);
    const validDeviceHash = DigestSchema.parse(deviceCodeHash);
    const userCodeKey = this.getUserCodeKey(userCodeHash);
    const deviceKey = this.getDeviceKey(validDeviceHash);

    const indexed = await this.redis.evalScript({
      script: CREATE_OAUTH_KEY_NX_SCRIPT,
      keys: [userCodeKey],
      args: [validDeviceHash, parsedTtl]
    });
    if (indexed !== 1) return false;

    const created = await this.redis.evalScript({
      script: CREATE_OAUTH_KEY_NX_SCRIPT,
      keys: [deviceKey],
      args: [JSON.stringify(parsed), parsedTtl]
    });
    if (created !== 1) {
      await this.redis.deleteMany([userCodeKey]);
      return false;
    }
    return true;
  }

  /** 按 user_code 摘要查询待确认的设备授权记录，用于浏览器展示客户端与有效期。 */
  async getDeviceGrantByUserCode(
    userCodeHash: string
  ): Promise<{ deviceCodeHash: string; data: OAuthDeviceGrantData } | undefined> {
    const deviceCodeHash = await this.redis.get(this.getUserCodeKey(userCodeHash));
    if (!deviceCodeHash) return undefined;

    const parsedHash = DigestSchema.safeParse(deviceCodeHash);
    if (!parsedHash.success) return undefined;

    const raw = await this.redis.get(this.getDeviceKey(parsedHash.data));
    if (!raw) return undefined;

    try {
      return {
        deviceCodeHash: parsedHash.data,
        data: OAuthDeviceGrantDataSchema.parse(JSON.parse(raw))
      };
    } catch {
      throw new RedisInvalidResponseError({
        operation: 'oauthGrant.getDeviceGrantByUserCode',
        message: 'Invalid device grant data'
      });
    }
  }

  /** 按 user_code 原子批准 pending 设备授权，成功后清理 user_code 索引防止重复查询。 */
  async approveDeviceGrantByUserCode({
    userCodeHash,
    now,
    approval
  }: {
    userCodeHash: string;
    now: number;
    approval: {
      userId: string;
      teamId: string;
      tmbId: string;
      isRoot: boolean;
    };
  }): Promise<OAuthDeviceApproveResult> {
    const userCodeKey = this.getUserCodeKey(userCodeHash);
    const deviceCodeHash = await this.redis.get(userCodeKey);
    if (!deviceCodeHash) return { status: 'invalid' };

    const parsedHash = DigestSchema.safeParse(deviceCodeHash);
    if (!parsedHash.success) return { status: 'invalid' };

    const result = await this.redis.evalScript({
      script: APPROVE_OAUTH_DEVICE_SCRIPT,
      keys: [this.getDeviceKey(parsedHash.data)],
      args: [z.int().nonnegative().parse(now), JSON.stringify(approval)]
    });
    if (typeof result !== 'string') {
      throw new RedisInvalidResponseError({
        operation: 'oauthGrant.approveDeviceGrantByUserCode',
        message: 'Invalid device approve response'
      });
    }
    const parsed = OAuthDeviceApproveResultSchema.parse(JSON.parse(result));
    if (parsed.status === 'approved' || parsed.status === 'expired') {
      await this.redis.deleteMany([userCodeKey]);
    }
    return parsed;
  }

  /** 原子轮询并按需单次消费已批准的设备授权；过频轮询自动递增 interval。 */
  async pollDeviceGrant({
    deviceCodeHash,
    clientId,
    now,
    slowDownIncrementSeconds,
    maxIntervalSeconds
  }: {
    deviceCodeHash: string;
    clientId: string;
    now: number;
    slowDownIncrementSeconds: number;
    maxIntervalSeconds: number;
  }): Promise<OAuthDevicePollResult> {
    const result = await this.redis.evalScript({
      script: POLL_OAUTH_DEVICE_SCRIPT,
      keys: [this.getDeviceKey(deviceCodeHash)],
      args: [
        z.int().nonnegative().parse(now),
        z.int().positive().parse(slowDownIncrementSeconds),
        z.int().positive().parse(maxIntervalSeconds),
        z.string().min(1).parse(clientId)
      ]
    });
    if (typeof result !== 'string') {
      throw new RedisInvalidResponseError({
        operation: 'oauthGrant.pollDeviceGrant',
        message: 'Invalid device poll response'
      });
    }
    const parsed = OAuthDevicePollResultSchema.parse(JSON.parse(result));
    if (parsed.status === 'approved' && parsed.data) {
      await this.redis.deleteMany([this.getUserCodeKey(parsed.data.userCodeHash)]);
    }
    return parsed;
  }
}
