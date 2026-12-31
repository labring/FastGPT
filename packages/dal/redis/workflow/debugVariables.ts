import { z } from 'zod';
import {
  createRedisLogicalKey,
  redisCacheAdapter,
  RedisInvalidResponseError,
  type RedisCacheAdapter
} from '../adapter';

/** 单步调试会话密码变量缓存 TTL（秒），覆盖多步人工交互调试窗口。 */
export const WORKFLOW_DEBUG_VARIABLES_TTL_SECONDS = 2 * 60 * 60;

export type WorkflowDebugVariablesScope = {
  tmbId: string;
  appId: string;
  sessionId: string;
};

const WorkflowDebugPasswordVariablesSchema = z.record(
  z.string(),
  z.object({
    secret: z.string().min(1)
  })
);
export type WorkflowDebugPasswordVariables = z.infer<typeof WorkflowDebugPasswordVariablesSchema>;

export type WorkflowDebugVariablesRedisClient = Pick<RedisCacheAdapter, 'get' | 'set' | 'delete'>;

export type WorkflowDebugVariablesCacheOptions = {
  redis?: WorkflowDebugVariablesRedisClient;
};

/**
 * 工作流画布单步调试会话的密码变量存储（仅保存密文 `{ secret }`）。
 *
 * 按 `(tmbId, appId, sessionId)` 隔离；Redis miss 返回 `null`，损坏数据抛出
 * `RedisInvalidResponseError`，由上层 fail-closed 提示重新填写，绝不静默回退默认值或空串。
 */
export class WorkflowDebugVariablesCache {
  private readonly redis: WorkflowDebugVariablesRedisClient;

  constructor({ redis = redisCacheAdapter }: WorkflowDebugVariablesCacheOptions = {}) {
    this.redis = redis;
  }

  private getKey = (scope: WorkflowDebugVariablesScope) =>
    createRedisLogicalKey({
      namespace: 'wf-debug-vars',
      segments: [scope.tmbId, scope.appId, scope.sessionId]
    });

  /** 校验并保存本次调试会话的密码变量密文映射，刷新 TTL。 */
  async save({
    tmbId,
    appId,
    sessionId,
    variables,
    ttlMs = WORKFLOW_DEBUG_VARIABLES_TTL_SECONDS * 1000
  }: WorkflowDebugVariablesScope & {
    variables: WorkflowDebugPasswordVariables;
    ttlMs?: number;
  }): Promise<void> {
    const validated = WorkflowDebugPasswordVariablesSchema.parse(variables);
    await this.redis.set({
      key: this.getKey({ tmbId, appId, sessionId }),
      value: JSON.stringify(validated),
      ttlMs
    });
  }

  /** 读取并校验调试会话密码变量；不存在时返回 `null`，损坏数据时抛错。 */
  async get(scope: WorkflowDebugVariablesScope): Promise<WorkflowDebugPasswordVariables | null> {
    const raw = await this.redis.get(this.getKey(scope));
    if (raw === null) return null;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      throw new RedisInvalidResponseError({
        operation: 'workflowDebugVariables.get',
        message: 'Workflow debug variables cache contains invalid JSON'
      });
    }

    const parsed = WorkflowDebugPasswordVariablesSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new RedisInvalidResponseError({
        operation: 'workflowDebugVariables.get',
        message: `Workflow debug variables cache failed schema validation: ${parsed.error.message}`
      });
    }
    return parsed.data;
  }

  /** 清理指定调试会话的密码变量快照。 */
  async delete(scope: WorkflowDebugVariablesScope): Promise<boolean> {
    return this.redis.delete(this.getKey(scope));
  }
}

export const workflowDebugVariablesCache = new WorkflowDebugVariablesCache();
