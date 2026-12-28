import { beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  LeaseCache,
  RedisLeaseUnavailableError,
  type RedisLeaseContext
} from '@fastgpt/dal/redis/caches';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import { withTeamLock, withUserLock } from '@fastgpt/service/support/user/lock';

const createLeaseContext = (): RedisLeaseContext => ({
  signal: new AbortController().signal,
  assertValid: () => undefined
});

describe('user and team locks', () => {
  let withLease: MockInstance<LeaseCache['withLease']>;

  beforeEach(() => {
    vi.restoreAllMocks();
    withLease = vi.spyOn(LeaseCache.prototype, 'withLease');
    withLease.mockImplementation(async ({ fn }) => fn(createLeaseContext()));
  });

  it('holds a team-scoped lease around the callback, forwards RedisLeaseContext, and returns its result', async () => {
    const leaseContext = createLeaseContext();
    withLease.mockImplementationOnce(async ({ fn }) => fn(leaseContext));
    const callback = vi.fn().mockResolvedValue('done');

    await expect(withTeamLock('team-1', callback)).resolves.toBe('done');

    expect(withLease).toHaveBeenCalledWith({
      key: 'team:team-1',
      label: 'team-operation',
      ttlMs: 600000,
      fn: expect.any(Function)
    });
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(leaseContext);
  });

  it('supports bounded wait and HTTP 409 conflict mapping on withTeamLock while keeping default fast-fail', async () => {
    const contention = new RedisLeaseUnavailableError({
      key: 'team:team-1',
      label: 'team-operation'
    });

    // 1. 默认行为保持立即失败，原样抛出 RedisLeaseUnavailableError
    withLease.mockRejectedValueOnce(contention);
    await expect(withTeamLock('team-1', vi.fn())).rejects.toBe(contention);
    expect(withLease).toHaveBeenCalledTimes(1);

    // 2. 开启有界等待后，短暂争用在超时前自动重入成功
    withLease.mockClear();
    withLease.mockRejectedValueOnce(contention);
    const recoveredCb = vi.fn().mockResolvedValue('acquired');
    await expect(
      withTeamLock({ teamId: 'team-1', waitTimeoutMs: 200, conflictAsHttp409: true }, recoveredCb)
    ).resolves.toBe('acquired');
    expect(withLease).toHaveBeenCalledTimes(2);
    expect(recoveredCb).toHaveBeenCalledOnce();

    // 3. 超时仍无法抢到锁且开启 conflictAsHttp409 时，映射为 HTTP 409 业务冲突
    withLease.mockClear();
    withLease.mockRejectedValue(contention);
    await expect(
      withTeamLock({ teamId: 'team-1', waitTimeoutMs: 30, conflictAsHttp409: true }, vi.fn())
    ).rejects.toMatchObject({
      statusCode: 409,
      message: i18nT('common:code_error.team_error.operation_in_progress')
    });
    await expect(
      withTeamLock({ teamId: 'team-1', waitTimeoutMs: 0, conflictAsHttp409: true }, vi.fn())
    ).rejects.toBeInstanceOf(ApiHttpError);

    // 4. 已进入临界区后业务回调抛出 RedisLeaseUnavailableError 或 Redis 故障绝不重试也不转 409
    withLease.mockReset();
    withLease.mockImplementation(async ({ fn }) => fn(createLeaseContext()));
    await expect(
      withTeamLock({ teamId: 'team-1', waitTimeoutMs: 200, conflictAsHttp409: true }, async () => {
        throw contention;
      })
    ).rejects.toBe(contention);
    expect(withLease).toHaveBeenCalledTimes(1);

    withLease.mockClear();
    const infraErr = new Error('redis connection lost');
    withLease.mockRejectedValueOnce(infraErr);
    await expect(
      withTeamLock({ teamId: 'team-1', waitTimeoutMs: 200, conflictAsHttp409: true }, vi.fn())
    ).rejects.toBe(infraErr);
    expect(withLease).toHaveBeenCalledTimes(1);
  });

  it('waits by default when bare userId contends with a concurrent holder such as session refresh', async () => {
    const contention = new RedisLeaseUnavailableError({
      key: 'user:user-1',
      label: 'user-operation'
    });
    withLease.mockRejectedValueOnce(contention);

    const callback = vi.fn().mockResolvedValue('switched');
    await expect(withUserLock('user-1', callback)).resolves.toBe('switched');
    expect(withLease).toHaveBeenCalledTimes(2);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('fails fast when waitTimeoutMs is 0 and never retries callback or non-lease errors', async () => {
    const contention = new RedisLeaseUnavailableError({
      key: 'user:user-1',
      label: 'user-operation'
    });
    withLease.mockRejectedValueOnce(contention);
    await expect(withUserLock({ userId: 'user-1', waitTimeoutMs: 0 }, vi.fn())).rejects.toBe(
      contention
    );
    expect(withLease).toHaveBeenCalledTimes(1);

    withLease.mockClear();
    await expect(
      withUserLock('user-1', async () => {
        throw contention;
      })
    ).rejects.toBe(contention);
    expect(withLease).toHaveBeenCalledTimes(1);

    withLease.mockClear();
    const infraError = new Error('redis down');
    withLease.mockRejectedValueOnce(infraError);
    await expect(withUserLock('user-1', vi.fn())).rejects.toBe(infraError);
    expect(withLease).toHaveBeenCalledTimes(1);
  });

  it('normalizes uppercase 24-hex entity IDs while preserving non-hex case-sensitive keys', async () => {
    const rawHexId = '65f0000000000000000000ab';
    await withUserLock(rawHexId.toUpperCase(), async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `user:${rawHexId}`
      })
    );

    withLease.mockClear();
    await withTeamLock(rawHexId.toUpperCase(), async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: `team:${rawHexId}`
      })
    );

    withLease.mockClear();
    await withUserLock('ext:github:CaseSensitive', async () => 'ok');
    expect(withLease).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'user:ext:github:CaseSensitive'
      })
    );
  });
});
