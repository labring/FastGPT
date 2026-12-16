import { EventEmitter } from 'node:events';
import type { RedisOptions } from 'ioredis';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('ioredis', () => {
  class DefaultRedisClient {
    status = 'ready';
    readonly options: Record<string, unknown>;
    readonly ping = async () => 'PONG';
    readonly quit = async () => 'OK';
    readonly disconnect = () => undefined;

    constructor(options: Record<string, unknown>) {
      this.options = options;
    }

    on() {
      return this;
    }
  }

  return { default: DefaultRedisClient };
});

import {
  closeRedisRuntime,
  configureRedisRuntime,
  getConfiguredRedisRuntime,
  getRedisRuntime,
  RedisRuntime,
  type RedisClient,
  type RedisClientFactory
} from '@fastgpt/dal/redis/runtime';
import {
  closeStreamRedisRuntime,
  configureStreamRedisRuntime,
  getConfiguredStreamRedisRuntime,
  getStreamRedisRuntime,
  hasSeparateStreamRedisRuntime
} from '@fastgpt/dal/redis/runtime/connection';

class FakeRedisClient extends EventEmitter {
  status: RedisClient['status'] = 'connecting';
  readonly options: RedisOptions;
  readonly ping = vi.fn(async () => 'PONG');
  readonly quit = vi.fn(async () => 'OK' as const);
  readonly disconnect = vi.fn(() => undefined);

  constructor(options: RedisOptions) {
    super();
    this.options = options;
  }
}

const toRedisClient = (client: FakeRedisClient): RedisClient => {
  const partialClient: Pick<RedisClient, 'status' | 'options' | 'disconnect'> = client;
  return partialClient as RedisClient;
};

const asFakeClient = (client: RedisClient): FakeRedisClient => {
  if (client instanceof FakeRedisClient) return client;
  throw new Error('Expected FakeRedisClient instance');
};

const createClientFactory = () => {
  const clients: FakeRedisClient[] = [];
  const factory: RedisClientFactory = (options) => {
    const client = new FakeRedisClient(options);
    clients.push(client);
    return toRedisClient(client);
  };

  return { clients, factory };
};

afterEach(async () => {
  await closeStreamRedisRuntime();
  await closeRedisRuntime();
});

describe('RedisRuntime', () => {
  it('uses the default ioredis client factory when none is supplied', async () => {
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost' });
    const client = runtime.getCommandConnection();

    expect(client.options).toMatchObject({
      connectTimeout: 10_000,
      enableOfflineQueue: true,
      maxRetriesPerRequest: 1
    });
    await runtime.close();
  });

  it('creates role-specific clients with explicit command policies', () => {
    const { clients, factory } = createClientFactory();
    const runtime = new RedisRuntime({
      redisUrl: 'redis://user:password@localhost:6379/3',
      clientFactory: factory
    });

    const command = runtime.getCommandConnection();
    expect(runtime.getCommandConnection()).toBe(command);
    const blocking = runtime.createBlockingConnection();
    const queue = runtime.createQueueConnection();
    const worker = runtime.createWorkerConnection();

    expect(clients).toHaveLength(4);
    expect(asFakeClient(command).options).toMatchObject({
      autoResendUnfulfilledCommands: false,
      commandTimeout: 5_000,
      enableOfflineQueue: true,
      maxRetriesPerRequest: 1
    });
    expect(asFakeClient(command).options.keyPrefix).toBeUndefined();
    expect(asFakeClient(blocking).options).toMatchObject({
      autoResendUnfulfilledCommands: false,
      maxRetriesPerRequest: null
    });
    expect(asFakeClient(blocking).options.commandTimeout).toBeUndefined();
    expect(asFakeClient(queue).options).toMatchObject({
      maxRetriesPerRequest: 3
    });
    expect(asFakeClient(worker).options).toMatchObject({
      maxRetriesPerRequest: null
    });
    expect(asFakeClient(queue).options.keyPrefix).toBeUndefined();
    expect(runtime.getConnectionSnapshot().map(({ role }) => role)).toEqual([
      'command',
      'blocking',
      'queue',
      'worker'
    ]);
  });

  it('tracks connection lifecycle and removes ended clients', () => {
    const { clients, factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'localhost:6379', clientFactory: factory });
    const client = asFakeClient(runtime.getCommandConnection());

    client.emit('connect');
    expect(runtime.getConnectionSnapshot()[0]?.state).toBe('connected');
    client.emit('ready');
    expect(runtime.getConnectionSnapshot()[0]?.state).toBe('ready');
    client.emit('reconnecting');
    expect(runtime.getConnectionSnapshot()[0]?.state).toBe('reconnecting');
    client.emit('error', new Error('transient'));
    expect(runtime.getConnectionSnapshot()[0]?.lastErrorAt).toEqual(expect.any(Number));
    client.emit('close');
    expect(runtime.getConnectionSnapshot()[0]?.state).toBe('closed');
    client.emit('end');
    client.emit('error', new Error('late error after end'));

    expect(runtime.getConnectionSnapshot()).toEqual([]);
    expect(clients).toHaveLength(1);
    expect(runtime.getCommandConnection()).not.toBe(client);
  });

  it('records connection, health, and shutdown metrics without changing Runtime behavior', async () => {
    const { factory } = createClientFactory();
    const metrics = {
      connectionCreated: vi.fn(),
      connectionClosed: vi.fn(),
      connectionError: vi.fn(),
      healthCheck: vi.fn(),
      shutdownCompleted: vi.fn()
    };
    const runtime = new RedisRuntime({
      redisUrl: 'redis://localhost',
      clientFactory: factory,
      metrics
    });
    const client = asFakeClient(runtime.getCommandConnection());

    client.emit('error', new Error('transient'));
    await runtime.checkHealth();
    await runtime.close();

    expect(metrics.connectionCreated).toHaveBeenCalledWith('command');
    expect(metrics.connectionError).toHaveBeenCalledWith('command');
    expect(metrics.healthCheck).toHaveBeenCalledWith({
      success: true,
      latencyMs: expect.any(Number)
    });
    expect(metrics.connectionClosed).toHaveBeenCalledWith('command');
    expect(metrics.shutdownCompleted).toHaveBeenCalledWith({
      durationMs: expect.any(Number)
    });
  });

  it('contains metrics callback failures to the Runtime logger', async () => {
    const { factory } = createClientFactory();
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    };
    const runtime = new RedisRuntime({
      redisUrl: 'redis://localhost',
      clientFactory: factory,
      logger,
      metrics: {
        connectionCreated: () => {
          throw new Error('metrics unavailable');
        }
      }
    });

    expect(() => runtime.getCommandConnection()).not.toThrow();
    await runtime.close();

    expect(logger.warn).toHaveBeenCalledWith('Redis metrics callback failed', {
      name: 'connection.created',
      error: expect.any(Error)
    });
  });

  it('supports health checks and rejects unexpected responses', async () => {
    const { clients, factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });

    await expect(runtime.checkHealth()).resolves.toMatchObject({
      endpoint: { host: 'localhost', port: 6379 },
      latencyMs: expect.any(Number)
    });
    clients[0].ping.mockResolvedValueOnce('READY');
    await expect(runtime.checkHealth()).rejects.toThrow(
      'Redis health check returned an unexpected response'
    );
  });

  it('releases tracked connections once under concurrent cleanup and ignores unknown clients', async () => {
    const { factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });
    const trackedConn = runtime.createBlockingConnection();
    const tracked = asFakeClient(trackedConn);
    const unknown = toRedisClient(new FakeRedisClient({}));
    let resolveQuit: ((value: 'OK') => void) | undefined;
    tracked.quit.mockImplementationOnce(
      () =>
        new Promise<'OK'>((resolve) => {
          resolveQuit = resolve;
        })
    );

    const firstClose = runtime.releaseConnection(trackedConn);
    const concurrentClose = runtime.releaseConnection(trackedConn);
    expect(concurrentClose).toBe(firstClose);
    resolveQuit?.('OK');
    await firstClose;
    await runtime.releaseConnection(unknown);
    tracked.emit('end');

    expect(tracked.quit).toHaveBeenCalledTimes(1);
    expect(runtime.getConnectionSnapshot()).toEqual([]);
  });

  it('falls back to disconnect when graceful close fails and is idempotent', async () => {
    const { factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });
    const client = asFakeClient(runtime.getCommandConnection());
    client.quit.mockRejectedValueOnce(new Error('close failed'));

    await runtime.close();
    await runtime.close();

    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(runtime.getConnectionSnapshot()).toEqual([]);
    expect(() => runtime.getCommandConnection()).toThrow('Redis runtime is closed');
  });

  it('records forced disconnect failures after a graceful close failure', async () => {
    const { factory } = createClientFactory();
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    };
    const runtime = new RedisRuntime({
      redisUrl: 'redis://localhost',
      clientFactory: factory,
      logger
    });
    const client = asFakeClient(runtime.getCommandConnection());
    const disconnectError = new Error('socket already closed');
    client.quit.mockRejectedValueOnce(new Error('close failed'));
    client.disconnect.mockImplementationOnce(() => {
      throw disconnectError;
    });

    await runtime.close();

    expect(logger.warn).toHaveBeenCalledWith('Redis forced disconnect failed', {
      role: 'command',
      error: disconnectError
    });
  });

  it('runs before-close hooks and closes connections in role order', async () => {
    const { clients, factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });
    const order: string[] = [];
    const command = asFakeClient(runtime.getCommandConnection());
    const blocking = asFakeClient(runtime.createBlockingConnection());
    const queue = asFakeClient(runtime.createQueueConnection());
    const worker = asFakeClient(runtime.createWorkerConnection());
    command.quit.mockImplementation(async () => {
      order.push('command');
      return 'OK';
    });
    blocking.quit.mockImplementation(async () => {
      order.push('blocking');
      return 'OK';
    });
    queue.quit.mockImplementation(async () => {
      order.push('queue');
      return 'OK';
    });
    worker.quit.mockImplementation(async () => {
      order.push('worker');
      return 'OK';
    });
    runtime.registerBeforeCloseHook({
      name: 'bullmq',
      close: () => {
        order.push('hook');
      }
    });

    await runtime.close();

    expect(order[0]).toBe('hook');
    expect(order.indexOf('blocking')).toBeLessThan(order.indexOf('worker'));
    expect(order.indexOf('blocking')).toBeLessThan(order.indexOf('queue'));
    expect(order.indexOf('worker')).toBeLessThan(order.indexOf('command'));
    expect(clients.every((client) => client.quit.mock.calls.length === 1)).toBe(true);
    expect(clients.every((client) => client.disconnect.mock.calls.length === 0)).toBe(true);
  });

  it('bounds health checks, close hooks, and graceful connection close', async () => {
    vi.useFakeTimers();
    try {
      const { clients, factory } = createClientFactory();
      const runtime = new RedisRuntime({
        redisUrl: 'redis://localhost',
        clientFactory: factory,
        healthCheckTimeoutMs: 10,
        closeTimeoutMs: 10,
        beforeCloseTimeoutMs: 10
      });
      const command = asFakeClient(runtime.getCommandConnection());
      command.ping.mockImplementationOnce(() => new Promise(() => undefined));

      const healthAssertion = expect(runtime.checkHealth()).rejects.toThrow(
        'Redis health check timed out'
      );
      await vi.advanceTimersByTimeAsync(10);
      await healthAssertion;

      command.quit.mockImplementationOnce(() => new Promise(() => undefined));
      runtime.registerBeforeCloseHook({
        name: 'hanging-resource',
        close: () => new Promise(() => undefined)
      });
      const closePromise = runtime.close();
      expect(runtime.close()).toBe(closePromise);
      expect(() => runtime.createQueueConnection()).toThrow('Redis runtime is closing');

      await vi.advanceTimersByTimeAsync(20);
      await closePromise;

      expect(command.disconnect).toHaveBeenCalledTimes(1);
      expect(clients).toHaveLength(1);
      expect(runtime.getConnectionSnapshot()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('allows a registered before-close hook to be replaced or removed', async () => {
    const { factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });
    const first = vi.fn();
    const replacement = vi.fn();
    const unregisterFirst = runtime.registerBeforeCloseHook({ name: 'resource', close: first });
    runtime.registerBeforeCloseHook({ name: 'resource', close: replacement });
    unregisterFirst();

    const removed = vi.fn();
    const unregisterRemoved = runtime.registerBeforeCloseHook({ name: 'removed', close: removed });
    unregisterRemoved();
    await runtime.close();

    expect(first).not.toHaveBeenCalled();
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(removed).not.toHaveBeenCalled();
  });

  it('exposes reconnect policy without resending unknown command writes', () => {
    const { factory } = createClientFactory();
    const runtime = new RedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory });
    const client = asFakeClient(runtime.getCommandConnection());
    const { retryStrategy, reconnectOnError } = client.options;
    if (!retryStrategy || !reconnectOnError) {
      throw new Error('Expected reconnect policy callbacks on Redis client options');
    }

    expect(retryStrategy(1)).toBe(50);
    expect(retryStrategy(30)).toBe(1500);
    expect(retryStrategy(100)).toBe(2000);
    expect(reconnectOnError(new Error('READONLY replica'))).toBe(true);
    expect(reconnectOnError(new Error('WRONGTYPE'))).toBe(false);
    expect(Reflect.apply(reconnectOnError, undefined, ['ECONNRESET'])).toBe(true);
    expect(Reflect.apply(reconnectOnError, undefined, [null])).toBe(false);
  });

  it('requires explicit configuration before the shared Runtime can be read', () => {
    expect(getConfiguredRedisRuntime()).toBeUndefined();
    expect(() => getRedisRuntime()).toThrow('Redis runtime has not been configured');
  });

  it('reuses an identical process configuration without creating a connection', () => {
    const { factory } = createClientFactory();
    const runtime = configureRedisRuntime({
      redisUrl: ' redis://localhost ',
      clientFactory: factory
    });

    expect(configureRedisRuntime({ redisUrl: 'redis://localhost', clientFactory: factory })).toBe(
      runtime
    );
    expect(getRedisRuntime()).toBe(runtime);
    expect(runtime.getConnectionSnapshot()).toEqual([]);
  });

  it('rejects a runtime target change until the current instance is closed', async () => {
    const runtime = configureRedisRuntime({ redisUrl: 'redis://localhost' });

    expect(() => configureRedisRuntime({ redisUrl: 'redis://other-redis' })).toThrow(
      'Redis runtime is already configured with a different connection target'
    );

    await closeRedisRuntime();
    const replacement = configureRedisRuntime({ redisUrl: 'redis://other-redis' });
    expect(replacement).not.toBe(runtime);
  });

  it('replaces a registered Runtime that was closed directly', async () => {
    const runtime = configureRedisRuntime({ redisUrl: 'redis://localhost' });
    await runtime.close();

    const replacement = configureRedisRuntime({ redisUrl: 'redis://other-redis' });

    expect(replacement).not.toBe(runtime);
    expect(getConfiguredRedisRuntime()).toBe(replacement);
  });

  it('falls back getStreamRedisRuntime to default runtime when unset and isolates separate stream runtime', async () => {
    const { factory: defaultFactory } = createClientFactory();
    const { factory: streamFactory } = createClientFactory();
    const defaultRuntime = configureRedisRuntime({
      redisUrl: 'redis://default-redis:6379/0',
      clientFactory: defaultFactory
    });

    expect(getConfiguredStreamRedisRuntime()).toBeUndefined();
    expect(hasSeparateStreamRedisRuntime()).toBe(false);
    expect(getStreamRedisRuntime()).toBe(defaultRuntime);

    const streamRuntime = configureStreamRedisRuntime({
      redisUrl: 'redis://stream-redis:6379/1',
      clientFactory: streamFactory
    });
    expect(streamRuntime).not.toBe(defaultRuntime);
    expect(getConfiguredStreamRedisRuntime()).toBe(streamRuntime);
    expect(hasSeparateStreamRedisRuntime()).toBe(true);
    expect(getStreamRedisRuntime()).toBe(streamRuntime);
    expect(
      configureStreamRedisRuntime({
        redisUrl: ' redis://stream-redis:6379/1 ',
        clientFactory: streamFactory
      })
    ).toBe(streamRuntime);

    expect(() =>
      configureStreamRedisRuntime({
        redisUrl: 'redis://other-stream-redis:6379/2',
        clientFactory: streamFactory
      })
    ).toThrow('Stream Redis runtime is already configured with a different connection target');

    // Closing stream runtime leaves default runtime intact and restores fallback.
    await closeStreamRedisRuntime();
    expect(getConfiguredStreamRedisRuntime()).toBeUndefined();
    expect(hasSeparateStreamRedisRuntime()).toBe(false);
    expect(getStreamRedisRuntime()).toBe(defaultRuntime);
    expect(getConfiguredRedisRuntime()).toBe(defaultRuntime);
  });
});
