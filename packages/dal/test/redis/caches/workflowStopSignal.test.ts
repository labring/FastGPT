import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  WorkflowStopSignalCache,
  getWorkflowRunStopReceiptKey,
  getWorkflowStopSignalKey,
  parseWorkflowStopSignalRunId,
  WORKFLOW_RUN_STOP_SIGNAL_TTL_SECONDS,
  WORKFLOW_STOP_SIGNAL_TTL_SECONDS
} from '@fastgpt/dal/redis/caches/workflowStopSignal';

const params = {
  sourceType: ChatSourceTypeEnum.app,
  sourceId: 'app-1',
  chatId: 'chat-1'
};

describe('WorkflowStopSignalCache', () => {
  const logger = { warn: vi.fn() };
  const redis = {
    delete: vi.fn(),
    evalScript: vi.fn(),
    get: vi.fn(),
    getMany: vi.fn(),
    set: vi.fn(),
    setPair: vi.fn()
  } as any;

  beforeEach(() => {
    vi.clearAllMocks();
    redis.delete.mockResolvedValue(true);
    redis.evalScript.mockResolvedValue(1);
    redis.get.mockResolvedValue(null);
    redis.getMany.mockResolvedValue([null, null]);
    redis.set.mockResolvedValue(undefined);
    redis.setPair.mockResolvedValue(undefined);
  });

  it('builds the historical logical key with source type isolation', () => {
    expect(getWorkflowStopSignalKey(params)).toBe('agent_runtime_stopping:app:app-1:chat-1');
    expect(getWorkflowStopSignalKey({ ...params, sourceType: ChatSourceTypeEnum.skillEdit })).toBe(
      'agent_runtime_stopping:skillEdit:app-1:chat-1'
    );
  });

  it('normalizes Mongo source IDs like the generation lease', () => {
    expect(getWorkflowStopSignalKey({ ...params, sourceId: '507F1F77BCF86CD799439012' })).toBe(
      'agent_runtime_stopping:app:507f1f77bcf86cd799439012:chat-1'
    );
  });

  it('writes a new stop version for each request with a one-minute TTL', async () => {
    const cache = new WorkflowStopSignalCache({ redis, logger });

    await cache.set(params);
    await cache.set(params);

    expect(redis.set).toHaveBeenCalledWith({
      key: 'agent_runtime_stopping:app:app-1:chat-1',
      value: expect.any(String),
      ttlMs: WORKFLOW_STOP_SIGNAL_TTL_SECONDS * 1000
    });
    expect(redis.setPair).not.toHaveBeenCalled();
    expect(redis.set.mock.calls[0][0].value).not.toBe(redis.set.mock.calls[1][0].value);
  });

  it('reads present and missing stop signals', async () => {
    const cache = new WorkflowStopSignalCache({ redis, logger });

    redis.get.mockResolvedValueOnce('1').mockResolvedValueOnce(null);
    await expect(cache.isStopping(params)).resolves.toBe(true);
    await expect(cache.isStopping(params)).resolves.toBe(false);
    expect(redis.get).toHaveBeenNthCalledWith(1, 'agent_runtime_stopping:app:app-1:chat-1');
  });

  it('fails open on read errors and keeps clear best-effort', async () => {
    const readError = new Error('read failed');
    const clearError = new Error('clear failed');
    redis.get.mockRejectedValue(readError);
    redis.delete.mockRejectedValue(clearError);
    const cache = new WorkflowStopSignalCache({ redis, logger });

    await expect(cache.isStopping(params)).resolves.toBe(false);
    await expect(cache.clear(params)).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenNthCalledWith(
      1,
      'Workflow stop signal read failed open',
      expect.objectContaining({ key: 'agent_runtime_stopping:app:app-1:chat-1', error: readError })
    );
    expect(logger.warn).toHaveBeenNthCalledWith(
      2,
      'Workflow stop signal clear failed',
      expect.objectContaining({ key: 'agent_runtime_stopping:app:app-1:chat-1', error: clearError })
    );
  });

  it('propagates write errors so stop requests fail closed', async () => {
    const error = new Error('write failed');
    redis.set.mockRejectedValue(error);
    const cache = new WorkflowStopSignalCache({ redis, logger });

    await expect(cache.set(params)).rejects.toBe(error);
  });

  it('conditionally clears only the observed stop version without a separate read', async () => {
    const cache = new WorkflowStopSignalCache({ redis, logger });
    await cache.clear(params, 'observed-stop');
    expect(redis.evalScript).toHaveBeenCalledWith({
      script: expect.any(String),
      keys: ['agent_runtime_stopping:app:app-1:chat-1'],
      args: ['observed-stop']
    });
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.delete).not.toHaveBeenCalled();
  });

  it.each([
    { ...params, sourceId: '' },
    { ...params, chatId: '' },
    { ...params, sourceType: '' },
    { ...params, runId: '' }
  ])('rejects empty stop signal segments %#', (invalidParams) => {
    expect(() => getWorkflowStopSignalKey(invalidParams as any)).toThrow(
      'sourceType, sourceId and chatId must be non-empty strings'
    );
  });

  it('isolates stop signals by runId while preserving backward compatibility for legacy values', async () => {
    const cache = new WorkflowStopSignalCache({ redis, logger });
    const receiptKey = getWorkflowRunStopReceiptKey({ ...params, runId: 'run:a/1' });
    expect(receiptKey).toBe('agent_runtime_stop_receipt:app:app-1:chat-1:run%3Aa%2F1');

    // 碰撞隔离与 runId 强校验：独立命名空间 + RFC3986 逐段转义杜绝含 ':' chatId 与回执键碰撞
    expect(getWorkflowRunStopReceiptKey({ ...params, chatId: 'foo', runId: 'r1' })).not.toBe(
      getWorkflowStopSignalKey({ ...params, chatId: 'foo:stopped:r1' })
    );
    expect(() => getWorkflowRunStopReceiptKey({ ...params, runId: '' })).toThrow(
      'sourceType, sourceId, chatId and runId must be non-empty strings'
    );
    expect(() => Reflect.apply(getWorkflowRunStopReceiptKey, undefined, [params])).toThrow(
      'sourceType, sourceId, chatId and runId must be non-empty strings'
    );

    await cache.set({ ...params, runId: 'run:a/1' });
    expect(redis.set).not.toHaveBeenCalled();
    expect(redis.setPair).toHaveBeenCalledTimes(1);
    expect(redis.setPair).toHaveBeenCalledWith({
      first: {
        key: 'agent_runtime_stopping:app:app-1:chat-1',
        value: expect.stringMatching(/^run:run%3Aa%2F1:/),
        ttlMs: WORKFLOW_RUN_STOP_SIGNAL_TTL_SECONDS * 1000
      },
      second: {
        key: receiptKey,
        value: '1',
        ttlMs: WORKFLOW_STOP_SIGNAL_TTL_SECONDS * 1000
      }
    });
    expect(WORKFLOW_RUN_STOP_SIGNAL_TTL_SECONDS).toBe(600);
    expect(WORKFLOW_STOP_SIGNAL_TTL_SECONDS).toBe(60);
    const storedValue = redis.setPair.mock.calls[0][0].first.value;
    expect(parseWorkflowStopSignalRunId(storedValue)).toBe('run:a/1');

    // 同 runId 命中，不同 runId 隔离；读取侧或写入侧缺省 runId 时兼容放行
    redis.get.mockResolvedValueOnce(storedValue);
    await expect(cache.isStopping({ ...params, runId: 'run:a/1' })).resolves.toBe(true);

    redis.get.mockResolvedValueOnce(storedValue);
    await expect(cache.isStopping({ ...params, runId: 'run-b' })).resolves.toBe(false);

    redis.get.mockResolvedValueOnce(storedValue);
    await expect(cache.isStopping(params)).resolves.toBe(true);

    redis.get.mockResolvedValueOnce('legacy-uuid-without-run-prefix');
    await expect(cache.isStopping({ ...params, runId: 'run-b' })).resolves.toBe(true);

    // clear 携带 runId 时走前缀 CAS Lua（同 runId 或无 run: 前缀兼容信号均放行，严禁误删其他 runId 停止信号）
    await cache.clear({ ...params, runId: 'run:a/1' });
    expect(redis.delete).not.toHaveBeenCalled();
    expect(redis.evalScript).toHaveBeenCalledWith({
      script: expect.stringContaining('string.sub'),
      keys: ['agent_runtime_stopping:app:app-1:chat-1'],
      args: ['run:run%3Aa%2F1:', 'run:']
    });

    // getMany 单 RTT 读回执全分支：主键被新 run 覆盖仍凭回执命中旧 run、新 run 为 false、读异常 fail-open
    redis.getMany.mockResolvedValueOnce(['run:run-b:uuid', '1']);
    await expect(
      cache.isStopping({ ...params, runId: 'run:a/1' }, { includeRunReceipt: true })
    ).resolves.toBe(true);
    expect(redis.getMany).toHaveBeenLastCalledWith([
      'agent_runtime_stopping:app:app-1:chat-1',
      receiptKey
    ]);
    redis.getMany.mockResolvedValueOnce([null, null]);
    await expect(
      cache.isStopping({ ...params, runId: 'run-b' }, { includeRunReceipt: true })
    ).resolves.toBe(false);
    redis.getMany.mockRejectedValueOnce(new Error('mget failed'));
    await expect(
      cache.isStopping({ ...params, runId: 'run:a/1' }, { includeRunReceipt: true })
    ).resolves.toBe(false);
  });
});
