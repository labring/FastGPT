import Redis from 'ioredis';
import type { RedisOptions } from 'ioredis';
import { parseRedisConnectionConfig, type RedisEndpoint } from './config';
import { getConnectionOptions, getInitialConnectionState } from './policy';
import { runWithTimeout } from './timeout';
import type {
  RedisClient,
  RedisConnectionRole,
  RedisConnectionState,
  RedisRuntimeLogger,
  RedisRuntimeMetrics
} from '../types';

export type { RedisRuntimeLogger } from '../types';

export type RedisConnectionSnapshot = {
  id: number;
  role: RedisConnectionRole;
  state: RedisConnectionState;
  createdAt: number;
  lastErrorAt?: number;
};

export type RedisClientFactory = (options: RedisOptions) => RedisClient;

export type RedisBeforeCloseHook = {
  name: string;
  close: () => Promise<void> | void;
};

const silentLogger: RedisRuntimeLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined
};

const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 3_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_BEFORE_CLOSE_TIMEOUT_MS = 15_000;

export type RedisRuntimeOptions = {
  redisUrl: string;
  logger?: RedisRuntimeLogger;
  metrics?: RedisRuntimeMetrics;
  clientFactory?: RedisClientFactory;
  healthCheckTimeoutMs?: number;
  closeTimeoutMs?: number;
  beforeCloseTimeoutMs?: number;
};

/**
 * 进程级 Redis Runtime。
 *
 * Runtime 统一管理不同角色的连接、状态、健康检查和关闭。所有 command 操作都经过
 * DAL adapter 显式转换 physical key，不再创建带隐式 keyPrefix 的 legacy client。
 */
export class RedisRuntime {
  readonly endpoint: RedisEndpoint;

  private readonly endpointOptions: RedisOptions;
  private readonly logger: RedisRuntimeLogger;
  private readonly metrics: RedisRuntimeMetrics;
  private readonly clientFactory: RedisClientFactory;
  private readonly healthCheckTimeoutMs: number;
  private readonly closeTimeoutMs: number;
  private readonly beforeCloseTimeoutMs: number;
  private readonly connections = new Map<RedisClient, RedisConnectionSnapshot>();
  private readonly connectionClosePromises = new Map<RedisClient, Promise<void>>();
  private readonly beforeCloseHooks = new Map<string, RedisBeforeCloseHook['close']>();
  private nextConnectionId = 1;
  private commandClient: RedisClient | undefined;
  private state: 'open' | 'closing' | 'closed' = 'open';
  private closePromise: Promise<void> | undefined;

  constructor({
    redisUrl,
    logger = silentLogger,
    metrics = {},
    clientFactory = (options) => new Redis(options),
    healthCheckTimeoutMs = DEFAULT_HEALTH_CHECK_TIMEOUT_MS,
    closeTimeoutMs = DEFAULT_CLOSE_TIMEOUT_MS,
    beforeCloseTimeoutMs = DEFAULT_BEFORE_CLOSE_TIMEOUT_MS
  }: RedisRuntimeOptions) {
    const { options: endpointOptions, endpoint } = parseRedisConnectionConfig(redisUrl);
    this.endpointOptions = endpointOptions;
    this.endpoint = endpoint;
    this.logger = logger;
    this.metrics = metrics;
    this.clientFactory = clientFactory;
    this.healthCheckTimeoutMs = healthCheckTimeoutMs;
    this.closeTimeoutMs = closeTimeoutMs;
    this.beforeCloseTimeoutMs = beforeCloseTimeoutMs;

    // 保留工厂返回对象原有的可解构调用行为，传给回调时也不会丢失 Runtime 上下文。
    this.getState = this.getState.bind(this);
    this.getCommandConnection = this.getCommandConnection.bind(this);
    this.createBlockingConnection = this.createBlockingConnection.bind(this);
    this.createSubscriberConnection = this.createSubscriberConnection.bind(this);
    this.createQueueConnection = this.createQueueConnection.bind(this);
    this.createWorkerConnection = this.createWorkerConnection.bind(this);
    this.registerBeforeCloseHook = this.registerBeforeCloseHook.bind(this);
    this.getConnectionSnapshot = this.getConnectionSnapshot.bind(this);
    this.checkHealth = this.checkHealth.bind(this);
    this.releaseConnection = this.releaseConnection.bind(this);
    this.close = this.close.bind(this);
  }

  private updateConnection(
    client: RedisClient,
    state: RedisConnectionState,
    extra?: Pick<RedisConnectionSnapshot, 'lastErrorAt'>
  ) {
    const connection = this.connections.get(client);
    if (!connection) return;

    this.connections.set(client, {
      ...connection,
      ...extra,
      state
    });
  }

  /** metrics 属于可选观测能力，第三方 recorder 失败不能影响 Redis 生命周期。 */
  private recordMetric(name: string, callback: () => void) {
    try {
      callback();
    } catch (error) {
      this.logger.warn('Redis metrics callback failed', { name, error });
    }
  }

  private defineConnection(client: RedisClient, role: RedisConnectionRole) {
    this.connections.set(client, {
      id: this.nextConnectionId++,
      role,
      state: getInitialConnectionState(client),
      createdAt: Date.now()
    });

    client.on('connect', () => {
      this.updateConnection(client, 'connected');
      this.logger.info('Redis connection established', { role });
    });
    client.on('ready', () => {
      this.updateConnection(client, 'ready');
      this.logger.info('Redis connection ready', { role });
    });
    client.on('reconnecting', () => {
      this.updateConnection(client, 'reconnecting');
    });
    client.on('error', (error: Error) => {
      this.updateConnection(client, this.connections.get(client)?.state ?? 'connecting', {
        lastErrorAt: Date.now()
      });
      this.logger.error('Redis connection error', { role, error });
      this.recordMetric('connection.error', () => this.metrics.connectionError?.(role));
    });
    client.on('close', () => {
      this.updateConnection(client, 'closed');
      this.logger.warn('Redis connection closed', { role });
    });
    client.on('end', () => {
      this.updateConnection(client, 'ended');
      const removed = this.connections.delete(client);
      if (removed) {
        this.recordMetric('connection.closed', () => this.metrics.connectionClosed?.(role));
      }
      if (this.commandClient === client) {
        this.commandClient = undefined;
      }
    });

    this.recordMetric('connection.created', () => this.metrics.connectionCreated?.(role));

    return client;
  }

  private assertOpen() {
    if (this.state !== 'open') {
      throw new Error(`Redis runtime is ${this.state}`);
    }
  }

  private createConnection(role: RedisConnectionRole) {
    this.assertOpen();
    const client = this.clientFactory(
      getConnectionOptions({ endpointOptions: this.endpointOptions, role, logger: this.logger })
    );
    return this.defineConnection(client, role);
  }

  getState() {
    return this.state;
  }

  /** 返回 Runtime 配置时绑定的通用日志 port，供 DAL 内部 adapter 复用。 */
  getLogger() {
    return this.logger;
  }

  getCommandConnection() {
    this.assertOpen();
    this.commandClient ??= this.createConnection('command');
    return this.commandClient;
  }

  createBlockingConnection() {
    return this.createConnection('blocking');
  }

  /** 创建独立 Pub/Sub 订阅连接；进入 SUBSCRIBE 模式后不得复用为普通命令连接。 */
  createSubscriberConnection() {
    return this.createConnection('subscriber');
  }

  createQueueConnection() {
    return this.createConnection('queue');
  }

  createWorkerConnection() {
    return this.createConnection('worker');
  }

  registerBeforeCloseHook({ name, close }: RedisBeforeCloseHook) {
    this.assertOpen();
    this.beforeCloseHooks.set(name, close);

    return () => {
      if (this.beforeCloseHooks.get(name) === close) {
        this.beforeCloseHooks.delete(name);
      }
    };
  }

  getConnectionSnapshot() {
    return Array.from(this.connections.values()).map((item) => ({ ...item }));
  }

  async checkHealth() {
    const startedAt = Date.now();
    try {
      const response = await runWithTimeout({
        operation: this.getCommandConnection().ping(),
        timeoutMs: this.healthCheckTimeoutMs,
        timeoutMessage: 'Redis health check timed out'
      });
      if (response !== 'PONG') {
        throw new Error('Redis health check returned an unexpected response');
      }
      const result = {
        latencyMs: Date.now() - startedAt,
        endpoint: this.endpoint
      };
      this.recordMetric('health.check', () =>
        this.metrics.healthCheck?.({ success: true, latencyMs: result.latencyMs })
      );
      return result;
    } catch (error) {
      this.recordMetric('health.check', () =>
        this.metrics.healthCheck?.({ success: false, latencyMs: Date.now() - startedAt })
      );
      throw error;
    }
  }

  releaseConnection(client: RedisClient) {
    const activeClose = this.connectionClosePromises.get(client);
    if (activeClose) return activeClose;
    if (!this.connections.has(client)) return Promise.resolve();

    const role = this.connections.get(client)?.role;
    const connectionClosePromise = (async () => {
      try {
        await runWithTimeout({
          operation: client.quit(),
          timeoutMs: this.closeTimeoutMs,
          timeoutMessage: `Redis ${role ?? 'unknown'} connection close timed out`
        });
      } catch (error) {
        this.logger.warn('Redis graceful close failed, disconnecting socket', {
          role,
          error
        });
        try {
          client.disconnect();
        } catch (disconnectError) {
          this.logger.warn('Redis forced disconnect failed', { role, error: disconnectError });
        }
      } finally {
        const removed = this.connections.delete(client);
        if (removed) {
          this.recordMetric('connection.closed', () =>
            this.metrics.connectionClosed?.(role ?? 'unknown')
          );
        }
        this.connectionClosePromises.delete(client);
        if (this.commandClient === client) {
          this.commandClient = undefined;
        }
      }
    })();
    this.connectionClosePromises.set(client, connectionClosePromise);

    return connectionClosePromise;
  }

  close() {
    if (this.closePromise) return this.closePromise;

    this.state = 'closing';
    const startedAt = Date.now();
    this.closePromise = (async () => {
      const hooks = Array.from(this.beforeCloseHooks.entries());
      this.beforeCloseHooks.clear();

      for (const [name, closeHook] of hooks) {
        await runWithTimeout({
          operation: Promise.resolve().then(closeHook),
          timeoutMs: this.beforeCloseTimeoutMs,
          timeoutMessage: `Redis before-close hook ${name} timed out`
        }).catch((error) => {
          this.logger.warn('Redis before-close hook failed', { name, error });
        });
      }

      // 阻塞和订阅连接先退出，随后关闭队列连接，最后才关闭普通命令连接。
      const closeRoleGroups: readonly RedisConnectionRole[][] = [
        ['blocking', 'subscriber'],
        ['worker', 'queue'],
        ['command']
      ];
      for (const roles of closeRoleGroups) {
        const clients = Array.from(this.connections.entries())
          .filter(([, connection]) => roles.includes(connection.role))
          .map(([client]) => client);
        await Promise.all(clients.map(this.releaseConnection));
      }
      this.state = 'closed';
    })().finally(() => {
      this.recordMetric('shutdown.completed', () =>
        this.metrics.shutdownCompleted?.({ durationMs: Date.now() - startedAt })
      );
    });

    return this.closePromise;
  }
}

type RedisRuntimeRegistration = {
  configurationKey: string;
  runtime: RedisRuntime;
};

type DalRuntimeContext = {
  resources: Map<string, RedisRuntimeRegistration>;
};

const DAL_RUNTIME_CONTEXT_SYMBOL = Symbol.for('@fastgpt/dal/runtime-context');
const DEFAULT_REDIS_RESOURCE_ID = 'redis:default';
const STREAM_REDIS_RESOURCE_ID = 'redis:stream';

/** 获取跨模块热重载复用的唯一 DAL Runtime context。 */
const getDalRuntimeContext = (): DalRuntimeContext => {
  const existing = Reflect.get(globalThis, DAL_RUNTIME_CONTEXT_SYMBOL) as
    | DalRuntimeContext
    | undefined;
  if (existing) return existing;

  const context: DalRuntimeContext = { resources: new Map() };
  Reflect.set(globalThis, DAL_RUNTIME_CONTEXT_SYMBOL, context);
  return context;
};

const configureNamedRedisRuntime = ({
  resourceId,
  label,
  options
}: {
  resourceId: string;
  label: string;
  options: RedisRuntimeOptions;
}): RedisRuntime => {
  const context = getDalRuntimeContext();
  const configurationKey = options.redisUrl.trim();
  const existing = context.resources.get(resourceId);

  if (existing?.runtime.getState() === 'closed') {
    context.resources.delete(resourceId);
  } else if (existing) {
    if (existing.configurationKey !== configurationKey) {
      throw new Error(`${label} is already configured with a different connection target`);
    }
    return existing.runtime;
  }

  const runtime = new RedisRuntime(options);
  context.resources.set(resourceId, { configurationKey, runtime });
  return runtime;
};

const closeNamedRedisRuntime = async (resourceId: string): Promise<void> => {
  const context = getDalRuntimeContext();
  const registration = context.resources.get(resourceId);
  if (!registration) return;

  await registration.runtime.close();
  if (context.resources.get(resourceId) === registration) {
    context.resources.delete(resourceId);
  }
};

/**
 * 配置默认 Redis Runtime。
 *
 * 同一配置在热重载期间复用同一实例；运行中切换 URL 必须先显式关闭，避免同一进程访问
 * 两个 Redis 实例。配置 key 仅保存在内存中且不会进入错误或日志。
 */
export const configureRedisRuntime = (options: RedisRuntimeOptions): RedisRuntime =>
  configureNamedRedisRuntime({
    resourceId: DEFAULT_REDIS_RESOURCE_ID,
    label: 'Redis runtime',
    options
  });

/** 返回已经配置的默认 Runtime；未初始化时不隐式读取环境变量。 */
export const getConfiguredRedisRuntime = (): RedisRuntime | undefined =>
  getDalRuntimeContext().resources.get(DEFAULT_REDIS_RESOURCE_ID)?.runtime;

/** 获取默认 Runtime；应用必须先通过 service binding 或 instrumentation 完成配置。 */
export const getRedisRuntime = (): RedisRuntime => {
  const runtime = getConfiguredRedisRuntime();
  if (!runtime) {
    throw new Error('Redis runtime has not been configured');
  }
  return runtime;
};

/** 关闭并移除当前默认 Runtime；并发替换时只删除本次关闭的原实例。 */
export const closeRedisRuntime = (): Promise<void> =>
  closeNamedRedisRuntime(DEFAULT_REDIS_RESOURCE_ID);

/**
 * 配置可选的独立流式通道 Redis Runtime（对应 `STREAM_REDIS_URL`）。
 *
 * 独立配置后，工作流实时流（Stream/PubSub 及执行载荷）全部隔离至此实例；未配置时自动复用默认 Redis Runtime。
 */
export const configureStreamRedisRuntime = (options: RedisRuntimeOptions): RedisRuntime =>
  configureNamedRedisRuntime({
    resourceId: STREAM_REDIS_RESOURCE_ID,
    label: 'Stream Redis runtime',
    options
  });

/** 返回已显式配置的独立流式通道 Runtime；未配置时返回 undefined。 */
export const getConfiguredStreamRedisRuntime = (): RedisRuntime | undefined =>
  getDalRuntimeContext().resources.get(STREAM_REDIS_RESOURCE_ID)?.runtime;

/** 判断当前进程是否启用了独立流式通道 Redis（用于区分共享/独立内存水位阈值）。 */
export const hasSeparateStreamRedisRuntime = (): boolean => {
  const runtime = getConfiguredStreamRedisRuntime();
  return runtime !== undefined && runtime.getState() !== 'closed';
};

/** 获取工作流流式通道使用的 Redis Runtime；未独立配置时自动回退复用默认 Redis Runtime。 */
export const getStreamRedisRuntime = (): RedisRuntime => {
  const configured = getConfiguredStreamRedisRuntime();
  if (configured && configured.getState() !== 'closed') {
    return configured;
  }
  return getRedisRuntime();
};

/** 关闭并移除独立流式通道 Redis Runtime；未配置独立实例时为空操作，绝不影响默认 Redis Runtime。 */
export const closeStreamRedisRuntime = (): Promise<void> =>
  closeNamedRedisRuntime(STREAM_REDIS_RESOURCE_ID);

export type { RedisEndpoint };
