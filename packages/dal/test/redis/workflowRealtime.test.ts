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
import { QueueNames } from '@fastgpt/dal/redis/bullmq/names';
import {
  defaultRemoveOnFail,
  WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS,
  workflowLegacyWorkerOptions,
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

type RedisAdapterDeps = ConstructorParameters<typeof RedisCacheAdapter>[0];
type AdapterCommandClient = ReturnType<RedisAdapterDeps['getCommandClient']>;
type AdapterSubscriberClient = ReturnType<
  NonNullable<RedisAdapterDeps['createSubscriberConnection']>
>;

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
  entryModerationChecked: { queryChecked: true, variablesChecked: true },
  authorizedFiles: [
    { sourceType: 'chatObject', objectKey: 'chat/app-1/user-1/file.png', name: 'file.png' }
  ],
  maxFileAmount: 10,
  maxBytesPerFile: 10 * 1024 * 1024,
  userContent: { obj: ChatRoleEnum.Human, value: [{ text: { content: 'hello' } }] },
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

const createMockSubscriberClient = (subscribeImpl = vi.fn(async () => 1)) => {
  const emitter = new EventEmitter();
  const unsubscribe = vi.fn(async () => 0);
  const client: AdapterSubscriberClient = {
    on: ((e: string, l: (...args: any[]) => void) => (
      emitter.on(e, l),
      client
    )) as AdapterSubscriberClient['on'],
    off: ((e: string, l: (...args: any[]) => void) => (
      emitter.off(e, l),
      client
    )) as AdapterSubscriberClient['off'],
    removeListener: ((e: string, l: (...args: any[]) => void) => (
      emitter.removeListener(e, l),
      client
    )) as AdapterSubscriberClient['removeListener'],
    subscribe: subscribeImpl,
    unsubscribe
  };
  return { emitter, client, subscribe: subscribeImpl, unsubscribe };
};

describe('WorkflowRealtimeMQService', () => {
  const add = vi.fn();
  const getJob = vi.fn();
  const evalFn = vi.fn();
  const fakeQueue = {
    add,
    getJob,
    toKey: vi.fn((n: string) => `bull:workflowRealtimeV2:${n}`),
    client: Promise.resolve({ eval: evalFn })
  };
  const worker: Pick<Worker, 'name'> = { name: 'workflowRealtimeV2' };
  const getQueueSpy = vi.fn((..._args: unknown[]) => fakeQueue);
  const getWorkerSpy = vi.fn((..._args: unknown[]) => worker);
  const binding: WorkflowRealtimeMQBinding = {
    getQueue: (...args) => (getQueueSpy(...args), fakeQueue),
    getWorker: ((...args: Parameters<BullMQBinding['getWorker']>) => (
      getWorkerSpy(...args),
      worker
    )) as BullMQBinding['getWorker']
  };
  const service = new WorkflowRealtimeMQService(binding);

  beforeEach(() => {
    vi.clearAllMocks();
    add.mockResolvedValue({ id: 'job-rt-1' });
  });

  it('enqueues deduplicated pointer, configures At-Most-Once worker, executes removePendingJob Lua, and checks isJobAlive', async () => {
    const jobId = buildWorkflowRealtimeJobId({ runId: 'run-abc', epoch: 2 });
    expect(jobId).toBe('workflow-realtime-run-abc-2');
    await expect(
      service.enqueueRun({ runId: 'run-abc', epoch: 2, kind: 'appChat' })
    ).resolves.toEqual({ id: 'job-rt-1' });
    expect(getQueueSpy).toHaveBeenCalledWith(QueueNames.workflowRealtimeV2, workflowQueueOptions);
    expect(add).toHaveBeenCalledWith(
      WORKFLOW_REALTIME_RUN_JOB_NAME,
      { runId: 'run-abc', epoch: 2, kind: 'appChat' },
      { jobId, deduplication: { id: jobId, ttl: WORKFLOW_ENQUEUE_DEDUPLICATION_TTL_MS } }
    );

    expect(WORKFLOW_REALTIME_DEFAULT_CONCURRENCY).toBe(50);
    const processor = vi.fn();
    expect(service.getWorker(processor)).toBe(worker);
    expect(getWorkerSpy).toHaveBeenCalledWith(
      QueueNames.workflowRealtimeV2,
      processor,
      expect.objectContaining({
        concurrency: 50,
        maxStalledCount: 1,
        lockDuration: 30_000,
        stalledInterval: 10_000,
        removeOnComplete: workflowRemoveOnComplete,
        removeOnFail: defaultRemoveOnFail
      })
    );
    service.getLegacyDrainWorker(processor);
    expect(getWorkerSpy).toHaveBeenCalledWith(
      QueueNames.workflowRealtime,
      processor,
      expect.objectContaining({
        ...workflowLegacyWorkerOptions,
        concurrency: 50,
        maxStalledCount: 0
      })
    );

    evalFn
      .mockResolvedValueOnce(1)
      .mockResolvedValueOnce(0)
      .mockRejectedValueOnce(new Error('reset'));
    await expect(service.removePendingJob({ runId: 'run-1', epoch: 1 })).resolves.toBe(true);
    const [script, keyCount, jobKey, prefix, idArg] = evalFn.mock.calls[0] as [
      string,
      number,
      string,
      string,
      string
    ];
    expect([keyCount, prefix, idArg, jobKey]).toEqual([
      1,
      'bull:workflowRealtimeV2:',
      'workflow-realtime-run-1-1',
      'bull:workflowRealtimeV2:workflow-realtime-run-1-1'
    ]);
    expect(script).toContain('ZSCORE", prefix .. "completed"');
    expect(script).toContain(':lock');
    await expect(service.removePendingJob({ runId: 'run-done', epoch: 1 })).resolves.toBe(false);
    await expect(service.removePendingJob({ runId: 'run-err', epoch: 1 })).rejects.toThrow('reset');

    for (const [state, expected] of [
      ['waiting', true],
      ['active', true],
      ['completed', false],
      ['failed', false]
    ] as const) {
      getJob.mockResolvedValueOnce({ getState: vi.fn().mockResolvedValue(state) });
      await expect(service.isJobAlive({ runId: `r-${state}`, epoch: 1 })).resolves.toBe(expected);
    }
    getJob.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('ETIMEDOUT'));
    await expect(service.isJobAlive({ runId: 'r-miss', epoch: 1 })).resolves.toBe(false);
    await expect(service.isJobAlive({ runId: 'r-err', epoch: 1 })).rejects.toThrow('ETIMEDOUT');
  });
});

describe('WorkflowRunPayloadStore', () => {
  const kv = new Map<string, { value: string; ttlMs?: number }>();
  const mockRedis: WorkflowRunPayloadRedisClient = {
    set: vi.fn(async ({ key, value, ttlMs }) => {
      kv.set(key, { value, ttlMs });
    }),
    get: vi.fn(async (key: string) => kv.get(key)?.value ?? null),
    delete: vi.fn(async (key: string) => kv.delete(key)),
    expire: vi.fn(async ({ key }) => kv.has(key))
  };
  const store = new WorkflowRunPayloadStore({ redis: mockRedis, maxInputBytes: 8 * 1024 });

  beforeEach(() => {
    vi.clearAllMocks();
    kv.clear();
  });

  it('persists wf:input/wf:result with TTLs, strips secrets/graph snapshots, enforces byte cap, and rejects corrupt JSON', async () => {
    const base = createValidAppChatInput();
    const withSecrets = {
      ...base,
      runningUserInfo: { token: 'sec' },
      apikey: 'plain',
      nodes: [{ nodeId: 'n1' }],
      future: 'vNext'
    };
    const parsed = WorkflowRunInputPayloadSchema.parse(withSecrets);
    expect(parsed).toEqual(base);
    await store.setInput(withSecrets as WorkflowAppChatRunInput);
    const inputKey = getWorkflowRunInputKey(base.runId);
    expect(kv.get(inputKey)?.ttlMs).toBe(WORKFLOW_RUN_INPUT_TTL_SECONDS * 1000);
    expect(kv.get(inputKey)?.value).not.toMatch(/runningUserInfo|plain|"nodes"/);
    await expect(store.getInput(base.runId)).resolves.toEqual(base);
    await expect(store.deleteInput(base.runId)).resolves.toBe(true);
    await expect(store.getInput(base.runId)).resolves.toBeUndefined();

    const res = {
      runId: base.runId,
      epoch: 1,
      status: 'completed' as const,
      assistantResponses: [{ type: 'text', text: { content: 'hi' } }]
    };
    await store.setResult(res);
    expect(kv.get(getWorkflowRunResultKey(base.runId))?.ttlMs).toBe(
      WORKFLOW_RUN_RESULT_TTL_SECONDS * 1000
    );
    await expect(store.getResult(base.runId)).resolves.toEqual(res);
    await expect(store.getResult(base.runId, 1)).resolves.toEqual(res);
    await expect(store.getResult(base.runId, 2)).resolves.toBeUndefined();

    // epoch > 1 按代次隔离结果键，旧代次迟到写入绝不覆盖新代次结果
    const resEpoch2 = {
      ...res,
      epoch: 2,
      assistantResponses: [{ type: 'text', text: { content: 'epoch-2' } }]
    };
    await store.setResult(resEpoch2);
    expect(getWorkflowRunResultKey(base.runId, 2)).toBe(`wf:result:${base.runId}:e2`);
    await expect(store.getResult(base.runId, 2)).resolves.toEqual(resEpoch2);
    await expect(store.getResult(base.runId, 1)).resolves.toEqual(res);

    const oversized = createValidAppChatInput({
      userContent: {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'x'.repeat(10 * 1024) } }]
      },
      query: undefined
    });
    expect(resolveWorkflowRunQuery(oversized)).toEqual(oversized.userContent.value);
    await expect(store.setInput(oversized)).rejects.toBeInstanceOf(RedisInvalidArgumentError);

    kv.set(getWorkflowRunInputKey('bad'), { value: '{broken' });
    await expect(store.getInput('bad')).rejects.toBeInstanceOf(RedisInvalidResponseError);
    kv.set(getWorkflowRunResultKey('bad'), {
      value: JSON.stringify({ runId: 'bad', epoch: 1, status: 'invalid' })
    });
    await expect(store.getResult('bad')).rejects.toBeInstanceOf(RedisInvalidResponseError);
  });
});

describe('WorkflowStreamStore and RedisCacheAdapter stream/pubsub extensions', () => {
  it('handles doorbell encoding, single-key Lua append, entry parsing, CROSSSLOT XREAD fallback, and per-stream error isolation', async () => {
    const encoded = formatWorkflowNotifyDoorbell({ epoch: 2, seq: 15, isTerminal: true });
    expect(encoded).toBe('2:15:1');
    expect(parseWorkflowNotifyDoorbell({ runId: 'r1', message: encoded })).toEqual({
      runId: 'r1',
      epoch: 2,
      seq: 15,
      isTerminal: true
    });
    expect(parseWorkflowNotifyDoorbell({ runId: 'r1', message: '0:1:0' })).toBeUndefined();

    const evalScript = vi.fn().mockResolvedValue('1700000000000-0');
    const badKey = getWorkflowStreamKey({ runId: 'run-bad', epoch: 1 });
    const goodKey = getWorkflowStreamKey({ runId: 'run-good', epoch: 1 });
    const mockAdapter: WorkflowStreamRedisClient = {
      evalScript,
      expireStream: vi.fn(async () => undefined),
      rangeStream: vi.fn().mockResolvedValue([
        {
          id: '1700000000000-0',
          fields: { seq: '1', kind: 'sse', payload: '{"items":[{"event":"answer","data":"hi"}]}' }
        }
      ]),
      readStreamsNonBlocking: vi.fn(
        async () =>
          new Map([
            [badKey, [{ id: '1-0', fields: { seq: '1', kind: 'sse', payload: '{corrupt' } }]],
            [
              goodKey,
              [
                {
                  id: '2-0',
                  fields: { seq: '1', kind: 'started', payload: '{"startedAt":123,"future":true}' }
                }
              ]
            ]
          ])
      ),
      createDynamicChannelSubscriber: vi.fn(),
      getMemoryInfo: vi.fn(async () => ({}))
    };

    const store = new WorkflowStreamStore({ redis: mockAdapter });
    expect(
      await store.appendFrameAndNotify({
        runId: 'run-9',
        epoch: 1,
        frame: { kind: 'sse', seq: 1, payload: { items: [{ event: 'answer', data: 'hi' }] } },
        ttlSeconds: 300
      })
    ).toBe('1700000000000-0');
    expect(evalScript).toHaveBeenCalledWith(
      expect.objectContaining({
        script: expect.stringContaining('TTL'),
        keys: [getWorkflowStreamKey({ runId: 'run-9', epoch: 1 })],
        args: [
          1,
          'sse',
          '{"items":[{"event":"answer","data":"hi"}]}',
          300,
          toPhysicalRedisKey(getWorkflowNotifyChannel('run-9')),
          '1:1:0'
        ]
      })
    );
    expect(await store.rangeEntries({ runId: 'run-9', epoch: 1, start: '-', count: 100 })).toEqual([
      {
        id: '1700000000000-0',
        kind: 'sse',
        seq: 1,
        payload: { items: [{ event: 'answer', data: 'hi' }] }
      }
    ]);
    expect(() =>
      parseWorkflowStreamEntry({
        id: '1-0',
        fields: { seq: '0', kind: 'sse', payload: 'not-json' }
      })
    ).toThrow(RedisInvalidResponseError);

    // Per-stream parse error isolation
    const streamErrors: Array<{ streamRef: string; error: unknown }> = [];
    const readRes = await store.readStreamsNonBlocking({
      streams: [
        { runId: 'run-bad', epoch: 1, cursor: '0-0' },
        { runId: 'run-good', epoch: 1, cursor: '0-0' }
      ],
      count: 50,
      onStreamError: (e) => streamErrors.push(e)
    });
    expect(streamErrors).toHaveLength(1);
    expect(streamErrors[0]?.streamRef).toBe('run-bad:1');
    expect(readRes.get('run-good:1')).toEqual([
      { id: '2-0', kind: 'started', seq: 1, payload: { startedAt: 123 } }
    ]);
    expect(readRes.has('run-bad:1')).toBe(false);

    // CROSSSLOT fallback on multi-key XREAD
    const k1 = createRedisLogicalKey({ namespace: 'wf:stream', segments: ['run-a', 1] });
    const k2 = createRedisLogicalKey({ namespace: 'wf:stream', segments: ['run-b', 1] });
    const [p1, p2] = [toPhysicalRedisKey(k1), toPhysicalRedisKey(k2)];
    const call = vi.fn(async (...args: unknown[]) => {
      if (args[0] === 'XREAD' && args.length > 6)
        throw new Error('CROSSSLOT Keys do not hash to the same slot');
      if (args[4] === p1)
        return [[p1, [['1-0', ['seq', '1', 'kind', 'started', 'payload', '{"startedAt":10}']]]]];
      if (args[4] === p2)
        return [[p2, [['2-0', ['seq', '2', 'kind', 'started', 'payload', '{"startedAt":20}']]]]];
      return null;
    });
    const commandClient: Pick<AdapterCommandClient, 'call'> = { call };
    const adapter = new RedisCacheAdapter({
      getCommandClient: () => commandClient as AdapterCommandClient
    });
    const xreadRes = await adapter.readStreamsNonBlocking({
      streams: [
        { key: k1, cursor: '0-0' },
        { key: k2, cursor: '0-0' }
      ],
      count: 50
    });
    expect(call).toHaveBeenCalledTimes(3);
    expect(xreadRes.get(k1)?.[0]?.id).toBe('1-0');
    expect(xreadRes.get(k2)?.[0]?.id).toBe('2-0');
  });

  it('handles dynamic Pub/Sub lifecycle, reconnect catchup, and hung SUBSCRIBE timeout auto-unsubscribe', async () => {
    const quit = vi.fn(async () => 'OK');
    const sub1 = createMockSubscriberClient();
    const adapter1 = new RedisCacheAdapter({
      getCommandClient: () => ({}) as AdapterCommandClient,
      createSubscriberConnection: () => sub1.client,
      releaseConnection: vi.fn(async () => {
        await quit();
      })
    });
    const store = new WorkflowStreamStore({ redis: adapter1 });
    const doorbells: unknown[] = [];
    const onReconnect = vi.fn();
    const notify = store.createNotifySubscriber({
      onDoorbell: (d) => {
        doorbells.push(d);
      },
      onReconnect
    });

    await notify.subscribeRun('run-x');
    const phys = toPhysicalRedisKey(getWorkflowNotifyChannel('run-x'));
    expect(sub1.subscribe).toHaveBeenCalledWith(phys);
    sub1.emitter.emit('message', phys, '1:3:0');
    sub1.emitter.emit('message', phys, 'bad-payload');
    expect(doorbells).toEqual([{ runId: 'run-x', epoch: 1, seq: 3, isTerminal: false }]);

    sub1.emitter.emit('ready');
    await Promise.resolve();
    expect(onReconnect).not.toHaveBeenCalled();
    sub1.emitter.emit('close');
    sub1.emitter.emit('ready');
    await Promise.resolve();
    await Promise.resolve();
    expect(onReconnect).toHaveBeenCalledTimes(1);

    await notify.unsubscribeRun('run-x');
    sub1.emitter.emit('message', phys, '1:4:1');
    expect(doorbells).toHaveLength(1);
    await notify.close();
    expect(quit).toHaveBeenCalledTimes(1);

    // Hung SUBSCRIBE times out and auto-unsubscribes late completion
    vi.useFakeTimers();
    try {
      let resolveSub!: () => void;
      const sub2 = createMockSubscriberClient(
        vi.fn(
          () =>
            new Promise<number>((r) => {
              resolveSub = () => r(1);
            })
        )
      );
      const adapter2 = new RedisCacheAdapter({
        getCommandClient: () => ({}) as AdapterCommandClient,
        createSubscriberConnection: () => sub2.client,
        releaseConnection: vi.fn(async () => undefined)
      });
      const dyn = adapter2.createDynamicChannelSubscriber({ onMessage: vi.fn() });
      const ch = getWorkflowNotifyChannel('run-hung');
      const caught = dyn.subscribe(ch).catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5_000);
      const err = await caught;
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain('timed out');
      resolveSub();
      await Promise.resolve();
      await Promise.resolve();
      expect(sub2.unsubscribe).toHaveBeenCalledWith(toPhysicalRedisKey(ch));
      await dyn.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
