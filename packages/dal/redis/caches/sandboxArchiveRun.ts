import {
  SandboxArchiveRunSchema,
  type SandboxArchiveRun
} from '@fastgpt/global/core/ai/sandbox/type';
import { createRedisLogicalKey, redisCacheAdapter, type RedisCacheAdapter } from '../adapter';
import type { RedisCacheLogger } from '../types';

export type SandboxArchiveRunCacheOptions = {
  redis?: RedisCacheAdapter;
  logger?: RedisCacheLogger<'warn'>;
};

const noopLogger: RedisCacheLogger<'warn'> = {
  warn: () => undefined
};

/**
 * Agent Sandbox 异步归档运行状态缓存。
 * 每个 `runId` 仅由持锁派发者单写者通过整包 JSON SET 更新进度并刷新 TTL；
 * 进程异常中断后键随短 TTL 过期，查询端返回 `null`（由 API 转为 404）。
 */
export class SandboxArchiveRunCache {
  private readonly redis: RedisCacheAdapter;
  private readonly logger: RedisCacheLogger<'warn'>;

  constructor({
    redis = redisCacheAdapter,
    logger = noopLogger
  }: SandboxArchiveRunCacheOptions = {}) {
    this.redis = redis;
    this.logger = logger;
  }

  private getKey = (runId: string) =>
    createRedisLogicalKey({
      namespace: 'agent-sandbox',
      segments: ['archive-run', runId]
    });

  /** 写入归档运行快照并刷新存活 TTL。 */
  async save({ run, ttlMs }: { run: SandboxArchiveRun; ttlMs: number }): Promise<void> {
    const validated = SandboxArchiveRunSchema.parse(run);
    await this.redis.set({
      key: this.getKey(validated.runId),
      value: JSON.stringify(validated),
      ttlMs
    });
  }

  /** 读取归档运行快照；不存在或数据损坏时返回 `null`。 */
  async get(runId: string): Promise<SandboxArchiveRun | null> {
    const raw = await this.redis.get(this.getKey(runId));
    if (!raw) return null;

    try {
      const parsed = SandboxArchiveRunSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        return parsed.data;
      }
      this.logger.warn('Invalid sandbox archive run cache payload', {
        runId,
        issues: parsed.error.issues
      });
    } catch (error) {
      this.logger.warn('Failed to parse sandbox archive run cache payload', {
        runId,
        error
      });
    }
    return null;
  }
}

export const sandboxArchiveRunCache = new SandboxArchiveRunCache();
