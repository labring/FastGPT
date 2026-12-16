import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RedisCacheAdapter,
  RedisInvalidArgumentError,
  RedisInvalidResponseError,
  createRedisLogicalKey
} from '@fastgpt/dal/redis/adapter';
import type { BullMQBinding } from '@fastgpt/dal/redis/bullmq/binding';
import type { Worker } from '@fastgpt/dal/redis/bullmq/types';

type RedisAdapterDeps = ConstructorParameters<typeof RedisCacheAdapter>[0];
type AdapterCommandClient = ReturnType<RedisAdapterDeps['getCommandClient']>;
type AdapterSubscriberClient = ReturnType<
  NonNullable<RedisAdapterDeps['createSubscriberConnection']>
>;
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import {
  defaultRemoveOnFail,
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  workflowQueueOptions,
  workflowRemoveOnComplete
} from '@fastgpt/dal/redis/bullmq/options';
import {
  buildWorkflowRealtimeJobId,
  WORKFLOW_REALTIME_DEFAULT_CONCURRENCY,
  WORKFLOW_REALTIME_RUN_JOB_NAME,
  WorkflowRealtimeMQService,
  type WorkflowRealtimeMQBinding
} from '@fastgpt/dal/redis/bullmq/services/workflowRealtime';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import {
  getWorkflowRunInputKey,
  getWorkflowRunResultKey,
  resolveWorkflowRunQuery,
  WORKFLOW_RUN_INPUT_TTL_SECONDS,
  WORKFLOW_RUN_RESULT_TTL_SECONDS,
  WorkflowRunInputPayloadSchema,
  WorkflowRunPayloadStore,
  type WorkflowAppChatRunInput,
  type WorkflowRunPayloadRedisClient
} from '@fastgpt/dal/redis/workflow/runPayload';
import {
  formatWorkflowNotifyDoorbell,
  getWorkflowNotifyChannel,
  getWorkflowStreamKey,
  parseWorkflowNotifyDoorbell,
  parseWorkflowStreamEntry,
  WorkflowStreamStore,
  type WorkflowStreamRedisClient
} from '@fastgpt/dal/redis/workflow/stream';
import { toPhysicalRedisKey } from '@fastgpt/dal/redis/runtime/keyspace';

const createValidAppChatInput = (
  overrides: Partial<WorkflowAppChatRunInput> = {}
): WorkflowAppChatRunInput => ({
  kind: 'appChat',
  runId: 'run-123',
  epoch: 1,
  teamId: 'team-1',
  tmbId: 'tmb-1',
  uid: 'uid-1',
  chatId: 'chat-1',
  responseChatItemId: 'resp-1',
  stream: true,
  enqueuedAt: 1700000000000,
  shouldPersistChatRound: true,
  shouldFinalizePreparedRound: true,
  shouldGenerateTitle: true,
  requestContext: {
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    lang: 'zh-CN'
  },
  entryModerationChecked: {
    queryChecked: true,
    variablesChecked: true
  },
  authorizedFiles: [
    {
      sourceType: 'chatObject',
      objectKey: 'chat/app-1/user-1/file.png',
      name: 'file.png'
    }
  ],
  maxFileAmount: 10,
  maxBytesPerFile: 10 * 1024 * 1024,
  userContent: {
    obj: ChatRoleEnum.Human,
    value: [{ text: { content: 'hello' } }]
  },
  query: [{ text: { content: 'hello' } }],
  historyLimit: 6,
  apiVersion: 'v2',
  appId: 'app-1',
  appVersionId: 'ver-1',
  detail: false,
  showCite: true,
  showRunningStatus: true,
  responseAllData: false,
  workflowRetainDatasetCite: true,
  jsonRetainDatasetCite: false,
  authType: 'token',
  source: 'online',
  sourceName: 'web',
  variables: {},
  ...overrides
});

describe('WorkflowRealtimeMQService', () => {
  const add = vi.fn();
  const getJob = vi.fn();
  const evalFn = vi.fn();
  const toKey = vi.fn((name: string) => `bull:workflowRealtime:${name}`);
  const fakeQueue = {
    add,
    getJob,
    toKey,
    client: Promise.resolve({ eval: evalFn })
  };
  const worker: Pick<Worker, 'name'> = { name: 'workflowRealtime' };
  const getQueueSpy = vi.fn((..._args: unknown[]) => fakeQueue);
  const getWorkerSpy = vi.fn((..._args: unknown[]) => worker);
  const binding: WorkflowRealtimeMQBinding = {
    getQueue: (...args) => {
      getQueueSpy(...args);
      return fakeQueue;
    },
    getWorker: ((...args: Parameters<BullMQBinding['getWorker']>) => {
      getWorkerSpy(...args);
      return worker;
    }) as BullMQBinding['getWorker']
  };

  const service = new WorkflowRealtimeMQService(binding);

  beforeEach(() => {
    vi.clearAllMocks();
    add.mockResolvedValue({ id: 'job-rt-1' });
  });

  it('enqueues lightweight realtime run pointer with deduplication TTL and BullMQ-safe jobId', async () => {
    const jobId = buildWorkflowRealtimeJobId({ runId: 'run-abc', epoch: 2 });
    expect(jobId).toBe('workflow-realtime-run-abc-2');
    expect(jobId).not.toContain(':');

    await expect(
      service.enqueueRun({ runId: 'run-abc', epoch: 2, kind: 'appChat' })
    ).resolves.toEqual({ id: 'job-rt-1' });

    expect(getQueueSpy).toHaveBeenCalledWith(QueueNames.workflowRealtime, workflowQueueOptions);
    expect(add).toHaveBeenCalledWith(
      WORKFLOW_REALTIME_RUN_JOB_NAME,
      { runId: 'run-abc', epoch: 2, kind: 'appChat' },
      {
        jobId,
        deduplication: {
          id: jobId,
          ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS
        }
      }
    );
  });

  it('configures workflowRealtime worker with default concurrency 50 and At-Most-Once options', () => {
    expect(WORKFLOW_REALTIME_DEFAULT_CONCURRENCY).toBe(50);
    const processor = vi.fn();
    expect(service.getWorker(processor)).toBe(worker);
    expect(getWorkerSpy).toHaveBeenCalledWith(
      QueueNames.workflowRealtime,
      processor,
      expect.objectContaining({
        concurrency: 50,
        maxStalledCount: 0,
        lockDuration: 120_000,
        removeOnComplete: workflowRemoveOnComplete,
        removeOnFail: defaultRemoveOnFail
      })
    );
  });

  it('removePendingJob atomically removes only waiting/pending jobs via Lua without touching completed/failed/active jobs', async () => {
    evalFn.mockResolvedValueOnce(1);
    await expect(service.removePendingJob({ runId: 'run-1', epoch: 1 })).resolves.toBe(true);
    const [script, keyCount, jobKey, prefix, jobId] = evalFn.mock.calls[0] as [
      string,
      number,
      string,
      string,
      string
    ];
    expect(keyCount).toBe(1);
    expect(prefix).toBe('bull:workflowRealtime:');
    expect(jobId).toBe('workflow-realtime-run-1-1');
    expect(jobKey).toBe('bull:workflowRealtime:workflow-realtime-run-1-1');
    expect(script).toContain('ZSCORE", prefix .. "completed"');
    expect(script).toContain('ZSCORE", prefix .. "failed"');
    expect(script).toContain(':lock');

    evalFn.mockResolvedValueOnce(0);
    await expect(service.removePendingJob({ runId: 'run-completed', epoch: 1 })).resolves.toBe(
      false
    );

    evalFn.mockRejectedValueOnce(new Error('Redis connection reset'));
    await expect(service.removePendingJob({ runId: 'run-err', epoch: 1 })).rejects.toThrow(
      'Redis connection reset'
    );
  });

  it('isJobAlive distinguishes active/waiting jobs from completed/failed/missing and propagates Redis errors', async () => {
    getJob.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue('waiting') });
    await expect(service.isJobAlive({ runId: 'run-wait', epoch: 1 })).resolves.toBe(true);

    getJob.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue('active') });
    await expect(service.isJobAlive({ runId: 'run-active', epoch: 1 })).resolves.toBe(true);

    getJob.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue('completed') });
    await expect(service.isJobAlive({ runId: 'run-done', epoch: 1 })).resolves.toBe(false);

    getJob.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue('failed') });
    await expect(service.isJobAlive({ runId: 'run-fail', epoch: 1 })).resolves.toBe(false);

    getJob.mockResolvedValueOnce(undefined);
    await expect(service.isJobAlive({ runId: 'run-missing', epoch: 1 })).resolves.toBe(false);

    getJob.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await expect(service.isJobAlive({ runId: 'run-err', epoch: 1 })).rejects.toThrow('ETIMEDOUT');
  });
});

describe('WorkflowRunPayloadStore', () => {
  const kv = new Map<string, { value: string; ttlMs?: number }>();
  const mockRedis: WorkflowRunPayloadRedisClient = {
    set: vi.fn(async ({ key, value, ttlMs }: { key: string; value: string; ttlMs?: number }) => {
      kv.set(key, { value, ttlMs });
    }),
    get: vi.fn(async (key: string) => kv.get(key)?.value ?? null),
    delete: vi.fn(async (key: string) => kv.delete(key))
  };

  const store = new WorkflowRunPayloadStore({ redis: mockRedis, maxInputBytes: 8 * 1024 });

  beforeEach(() => {
    vi.clearAllMocks();
    kv.clear();
  });

  it('writes and reads wf:input with EX 600s and wf:result with EX 60s via logical keys', async () => {
    const input = createValidAppChatInput();
    await store.setInput(input);

    const inputKey = getWorkflowRunInputKey(input.runId);
    expect(kv.get(inputKey)?.ttlMs).toBe(WORKFLOW_RUN_INPUT_TTL_SECONDS * 1000);
    await expect(store.getInput(input.runId)).resolves.toEqual(input);

    await expect(store.deleteInput(input.runId)).resolves.toBe(true);
    await expect(store.getInput(input.runId)).resolves.toBeUndefined();

    const resultPayload = {
      runId: input.runId,
      epoch: 1,
      status: 'completed' as const,
      assistantResponses: [{ type: 'text', text: { content: 'hi' } }],
      flowResponses: [{ id: 'node-1', moduleName: 'chat' }]
    };
    await store.setResult(resultPayload);
    const resultKey = getWorkflowRunResultKey(input.runId);
    expect(kv.get(resultKey)?.ttlMs).toBe(WORKFLOW_RUN_RESULT_TTL_SECONDS * 1000);
    await expect(store.getResult(input.runId)).resolves.toEqual(resultPayload);
  });

  it('strips undeclared secrets (runningUserInfo, apikey) and app graph snapshots while staying rolling-upgrade compatible', async () => {
    const base = createValidAppChatInput();
    const withExtraFields = {
      ...base,
      runningUserInfo: { token: 'secret' },
      apikey: 'fastgpt-plaintext-secret',
      nodes: [{ nodeId: 'n1' }],
      edges: [],
      futureOptionalField: 'vNext'
    };

    const parsed = WorkflowRunInputPayloadSchema.parse(withExtraFields);
    expect(parsed).toEqual(base);
    expect('runningUserInfo' in parsed).toBe(false);
    expect('apikey' in parsed).toBe(false);
    expect('nodes' in parsed).toBe(false);
    expect('edges' in parsed).toBe(false);

    await store.setInput(withExtraFields as WorkflowAppChatRunInput);
    const storedRaw = kv.get(getWorkflowRunInputKey(base.runId))?.value ?? '';
    expect(storedRaw).not.toContain('runningUserInfo');
    expect(storedRaw).not.toContain('fastgpt-plaintext-secret');
    expect(storedRaw).not.toContain('"nodes"');
  });

  it('enforces max payload byte cap and rejects malformed stored JSON', async () => {
    const oversized = createValidAppChatInput({
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'x'.repeat(10 * 1024) } }]
      },
      query: undefined
    });
    expect(resolveWorkflowRunQuery(oversized)).toEqual(oversized.userContent.value);
    await expect(store.setInput(oversized)).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    kv.set(getWorkflowRunInputKey('corrupt-json'), { value: '{broken' });
    await expect(store.getInput('corrupt-json')).rejects.toBeInstanceOf(RedisInvalidResponseError);

    kv.set(getWorkflowRunResultKey('bad-schema'), {
      value: JSON.stringify({ runId: 'bad-schema', epoch: 1, status: 'invalid-status' })
    });
    await expect(store.getResult('bad-schema')).rejects.toBeInstanceOf(RedisInvalidResponseError);
  });
});

describe('WorkflowStreamStore and RedisCacheAdapter stream/pubsub extensions', () => {
  it('encodes and parses lightweight doorbell notifications without carrying frame payloads', () => {
    const encoded = formatWorkflowNotifyDoorbell({ epoch: 2, seq: 15, isTerminal: true });
    expect(encoded).toBe('2:15:1');
    expect(parseWorkflowNotifyDoorbell({ runId: 'run-1', message: encoded })).toEqual({
      runId: 'run-1',
      epoch: 2,
      seq: 15,
      isTerminal: true
    });
    expect(parseWorkflowNotifyDoorbell({ runId: 'run-1', message: 'malformed' })).toBeUndefined();
    expect(parseWorkflowNotifyDoorbell({ runId: 'run-1', message: '0:1:0' })).toBeUndefined();
    expect(parseWorkflowNotifyDoorbell({ runId: 'run-1', message: '1:1:2' })).toBeUndefined();
  });

  it('executes single-key Cluster-safe Lua for appendFrameAndNotify and parses stream entries', async () => {
    const evalScript = vi.fn().mockResolvedValue('1700000000000-0');
    const rangeStream = vi.fn().mockResolvedValue([
      {
        id: '1700000000000-0',
        fields: {
          seq: '1',
          kind: 'sse',
          payload: JSON.stringify({ items: [{ event: 'answer', data: '{"text":"hi"}' }] })
        }
      }
    ]);
    const mockAdapter: WorkflowStreamRedisClient = {
      evalScript,
      expireStream: vi.fn(async () => undefined),
      rangeStream,
      readStreamsNonBlocking: vi.fn(async () => new Map()),
      createDynamicChannelSubscriber: vi.fn(),
      getMemoryInfo: vi.fn(async () => ({}))
    };

    const store = new WorkflowStreamStore({ redis: mockAdapter });
    const streamId = await store.appendFrameAndNotify({
      runId: 'run-9',
      epoch: 1,
      frame: {
        kind: 'sse',
        seq: 1,
        payload: { items: [{ event: 'answer', data: '{"text":"hi"}' }] }
      },
      ttlSeconds: 300
    });

    expect(streamId).toBe('1700000000000-0');
    expect(evalScript).toHaveBeenCalledWith(
      expect.objectContaining({
        script: expect.stringContaining('TTL'),
        keys: [getWorkflowStreamKey({ runId: 'run-9', epoch: 1 })],
        args: [
          1,
          'sse',
          JSON.stringify({ items: [{ event: 'answer', data: '{"text":"hi"}' }] }),
          300,
          toPhysicalRedisKey(getWorkflowNotifyChannel('run-9')),
          '1:1:0'
        ]
      })
    );

    const entries = await store.rangeEntries({
      runId: 'run-9',
      epoch: 1,
      start: '-',
      count: 100
    });
    expect(entries).toEqual([
      {
        id: '1700000000000-0',
        kind: 'sse',
        seq: 1,
        payload: { items: [{ event: 'answer', data: '{"text":"hi"}' }] }
      }
    ]);

    expect(() =>
      parseWorkflowStreamEntry({
        id: '1-0',
        fields: { seq: '0', kind: 'sse', payload: 'not-json' }
      })
    ).toThrow(RedisInvalidResponseError);
  });

  it('falls back to parallel single-key XREAD when multi-key XREAD hits Redis Cluster CROSSSLOT', async () => {
    const key1 = createRedisLogicalKey({ namespace: 'wf:stream', segments: ['run-a', 1] });
    const key2 = createRedisLogicalKey({ namespace: 'wf:stream', segments: ['run-b', 1] });
    const phys1 = toPhysicalRedisKey(key1);
    const phys2 = toPhysicalRedisKey(key2);

    const call = vi.fn(async (...args: unknown[]) => {
      if (args[0] === 'XREAD' && args.length > 6) {
        throw new Error('CROSSSLOT Keys in request do not hash to the same slot');
      }
      if (args[0] === 'XREAD' && args[4] === phys1) {
        return [[phys1, [['1-0', ['seq', '1', 'kind', 'started', 'payload', '{"startedAt":10}']]]]];
      }
      if (args[0] === 'XREAD' && args[4] === phys2) {
        return [[phys2, [['2-0', ['seq', '2', 'kind', 'started', 'payload', '{"startedAt":20}']]]]];
      }
      return null;
    });

    const commandClient: Pick<AdapterCommandClient, 'call'> = { call };
    const adapter = new RedisCacheAdapter({
      getCommandClient: () => commandClient as AdapterCommandClient
    });
    const result = await adapter.readStreamsNonBlocking({
      streams: [
        { key: key1, cursor: '0-0' },
        { key: key2, cursor: '0-0' }
      ],
      count: 50
    });

    expect(call).toHaveBeenCalledTimes(3);
    expect(result.get(key1)).toEqual([
      {
        id: '1-0',
        fields: { seq: '1', kind: 'started', payload: '{"startedAt":10}' }
      }
    ]);
    expect(result.get(key2)).toEqual([
      {
        id: '2-0',
        fields: { seq: '2', kind: 'started', payload: '{"startedAt":20}' }
      }
    ]);
  });

  it('serializes dynamic subscribe/unsubscribe and invokes reconnect catchup callback', async () => {
    const emitter = new EventEmitter();
    const subscribe = vi.fn(async () => 1);
    const unsubscribe = vi.fn(async () => 0);
    const quit = vi.fn(async () => 'OK');
    const subscriberClient: AdapterSubscriberClient = {
      on: ((event: string, listener: (...args: any[]) => void) => {
        emitter.on(event, listener);
        return subscriberClient;
      }) as AdapterSubscriberClient['on'],
      off: ((event: string, listener: (...args: any[]) => void) => {
        emitter.off(event, listener);
        return subscriberClient;
      }) as AdapterSubscriberClient['off'],
      removeListener: ((event: string, listener: (...args: any[]) => void) => {
        emitter.removeListener(event, listener);
        return subscriberClient;
      }) as AdapterSubscriberClient['removeListener'],
      subscribe,
      unsubscribe
    };
    const releaseConnection = vi.fn(async () => {
      await quit();
    });
    const stubCommandClient: Partial<AdapterCommandClient> = {};
    const adapter = new RedisCacheAdapter({
      getCommandClient: () => stubCommandClient as AdapterCommandClient,
      createSubscriberConnection: () => subscriberClient,
      releaseConnection
    });
    const store = new WorkflowStreamStore({ redis: adapter });

    const doorbells: unknown[] = [];
    const onReconnect = vi.fn();
    const notify = store.createNotifySubscriber({
      onDoorbell: (d) => {
        doorbells.push(d);
      },
      onReconnect
    });

    await notify.subscribeRun('run-x');
    const physChannel = toPhysicalRedisKey(getWorkflowNotifyChannel('run-x'));
    expect(subscribe).toHaveBeenCalledWith(physChannel);

    // Emit valid doorbell + malformed doorbell (ignored)
    emitter.emit('message', physChannel, '1:3:0');
    emitter.emit('message', physChannel, 'bad-payload');
    expect(doorbells).toEqual([{ runId: 'run-x', epoch: 1, seq: 3, isTerminal: false }]);

    // Initial 'ready' without prior disconnect does not fire onReconnect
    emitter.emit('ready');
    await Promise.resolve();
    expect(onReconnect).not.toHaveBeenCalled();

    // Disconnect followed by 'ready' fires onReconnect
    emitter.emit('close');
    emitter.emit('ready');
    await Promise.resolve();
    await Promise.resolve();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    await notify.unsubscribeRun('run-x');
    expect(unsubscribe).toHaveBeenCalledWith(physChannel);

    // Messages after unsubscribe are ignored
    emitter.emit('message', physChannel, '1:4:1');
    expect(doorbells).toHaveLength(1);

    await notify.close();
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('isolates per-stream parse errors in readStreamsNonBlocking so healthy sibling streams keep flowing', async () => {
    const badKey = getWorkflowStreamKey({ runId: 'run-bad', epoch: 1 });
    const goodKey = getWorkflowStreamKey({ runId: 'run-good', epoch: 1 });
    const mockAdapter: WorkflowStreamRedisClient = {
      evalScript: vi.fn(),
      expireStream: vi.fn(async () => undefined),
      rangeStream: vi.fn(async () => []),
      readStreamsNonBlocking: vi.fn(
        async () =>
          new Map([
            [badKey, [{ id: '1-0', fields: { seq: '1', kind: 'sse', payload: '{corrupt-json' } }]],
            [
              goodKey,
              [
                {
                  id: '2-0',
                  fields: {
                    seq: '1',
                    kind: 'started',
                    payload: '{"startedAt":123,"futureField":true}'
                  }
                }
              ]
            ]
          ])
      ),
      createDynamicChannelSubscriber: vi.fn(),
      getMemoryInfo: vi.fn(async () => ({}))
    };

    const store = new WorkflowStreamStore({ redis: mockAdapter });
    const streamErrors: Array<{ streamRef: string; error: unknown }> = [];
    const results = await store.readStreamsNonBlocking({
      streams: [
        { runId: 'run-bad', epoch: 1, cursor: '0-0' },
        { runId: 'run-good', epoch: 1, cursor: '0-0' }
      ],
      count: 50,
      onStreamError: (err) => {
        streamErrors.push(err);
      }
    });

    expect(streamErrors).toHaveLength(1);
    expect(streamErrors[0]?.streamRef).toBe('run-bad:1');
    expect(streamErrors[0]?.error).toBeInstanceOf(RedisInvalidResponseError);
    expect(results.get('run-good:1')).toEqual([
      { id: '2-0', kind: 'started', seq: 1, payload: { startedAt: 123 } }
    ]);
    expect(results.has('run-bad:1')).toBe(false);
  });

  it('bounds hung dynamic SUBSCRIBE calls with a timeout and auto-unsubscribes late completions', async () => {
    vi.useFakeTimers();
    try {
      const emitter = new EventEmitter();
      let resolveSubscribe!: () => void;
      const subscribe = vi.fn(
        () =>
          new Promise<number>((resolve) => {
            resolveSubscribe = () => resolve(1);
          })
      );
      const unsubscribe = vi.fn(async () => 0);
      const subscriberClient: AdapterSubscriberClient = {
        on: ((event: string, listener: (...args: any[]) => void) => {
          emitter.on(event, listener);
          return subscriberClient;
        }) as AdapterSubscriberClient['on'],
        off: ((event: string, listener: (...args: any[]) => void) => {
          emitter.off(event, listener);
          return subscriberClient;
        }) as AdapterSubscriberClient['off'],
        removeListener: ((event: string, listener: (...args: any[]) => void) => {
          emitter.removeListener(event, listener);
          return subscriberClient;
        }) as AdapterSubscriberClient['removeListener'],
        subscribe,
        unsubscribe
      };
      const adapter = new RedisCacheAdapter({
        getCommandClient: () => ({}) as AdapterCommandClient,
        createSubscriberConnection: () => subscriberClient,
        releaseConnection: vi.fn(async () => undefined)
      });

      const sub = adapter.createDynamicChannelSubscriber({ onMessage: vi.fn() });
      const channel = getWorkflowNotifyChannel('run-hung');
      const subPromise = sub.subscribe(channel);
      const caught = subPromise.catch((err) => err as Error);

      await vi.advanceTimersByTimeAsync(5_000);
      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('timed out');

      // Late SUBSCRIBE resolution after timeout auto-unsubscribes the leaked channel
      resolveSubscribe();
      await Promise.resolve();
      await Promise.resolve();
      expect(unsubscribe).toHaveBeenCalledWith(toPhysicalRedisKey(channel));

      await sub.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
