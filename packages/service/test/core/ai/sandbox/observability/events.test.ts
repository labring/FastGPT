import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import { RedisLeaseLostError } from '@fastgpt/dal/redis/caches';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { ConnectionError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';

const mocks = vi.hoisted(() => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  repoCreate: vi.fn(),
  injectRepoThrows: false,
  traceId: 'trace-abc-123' as string | undefined,
  recordAdmissionMetric: vi.fn(),
  recordOrphanMetric: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', () => ({
  getLogger: () => mocks.logger,
  LogCategories: { MODULE: { AI: { SANDBOX: ['ai', 'sandbox'] } } }
}));

vi.mock('@fastgpt/service/common/tracing/client', () => ({
  getTraceLogContext: () =>
    mocks.traceId ? { traceId: mocks.traceId, spanId: 'span-1' } : undefined
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/dal/db/container')>()),
  injectRepo: () => {
    if (mocks.injectRepoThrows) {
      throw new Error('DbConfigurationError: mongo log datasource not configured');
    }
    return { create: mocks.repoCreate };
  }
}));

vi.mock('@fastgpt/service/core/ai/sandbox/observability/metrics', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/observability/metrics')
  >()),
  getSandboxRuntimeLabel: () => 'kubernetes',
  recordSandboxAdmissionRejection: mocks.recordAdmissionMetric,
  recordSandboxOrphanReconciled: mocks.recordOrphanMetric
}));

import {
  isSandboxErrorRecorded,
  recordSandboxAdmissionRejectionEvent,
  recordSandboxDiskQuotaEvent,
  recordSandboxLifecycleOperationFailed,
  recordSandboxLifecycleRecoveryFailed,
  recordSandboxOrphanReconciledEvent,
  recordSandboxOrphanReconciliationFailed,
  recordSandboxPvcResizeFailed,
  recordSandboxRuntimeFailed,
  recordSandboxRuntimeSelfHealed,
  recordSandboxVolumeMissingEvent,
  resetSandboxEventDedupeForTest,
  SANDBOX_LOG_MESSAGES
} from '@fastgpt/service/core/ai/sandbox/observability/events';

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
};

describe('sandbox observability events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-11T10:00:00.000Z'));
    mocks.injectRepoThrows = false;
    mocks.traceId = 'trace-abc-123';
    mocks.repoCreate.mockResolvedValue({ _id: 'evt-1' });
    resetSandboxEventDedupeForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetSandboxEventDedupeForTest();
  });

  it('writes lifecycle failure directly with traceId, stages, upstream fields, and marks error recorded', async () => {
    const err = new ConnectionError('Failed to create sandbox', {
      cause: new SandboxApiException({
        message: 'timeout',
        statusCode: 504,
        rawBody: 'RAW_SECRET_LEAK',
        error: { code: 'KUBERNETES::POD_READY_TIMEOUT', message: 'Pod ready timeout' }
      })
    });

    recordSandboxLifecycleOperationFailed({
      operation: 'provision',
      error: err,
      phase: 'claimed',
      durationMs: 120_400,
      stages: { ensure_volume: 120, provider_ensure: 120_280 },
      context: {
        sandboxId: 'app-1234',
        claimName: 'fastgpt-session-app-1234-0',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-id',
        teamId: 'team-1',
        userId: 'user-1'
      }
    });
    await flushMicrotasks();

    expect(isSandboxErrorRecorded(err)).toBe(true);
    expect(mocks.logger.error).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.lifecycleOperationFailed,
      expect.objectContaining({
        operation: 'provision',
        phase: 'claimed',
        errorCategory: 'pod_ready_timeout',
        upstreamStatus: 504,
        upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
        runtime: 'kubernetes',
        sandboxId: 'app-1234',
        traceId: 'trace-abc-123',
        stages: { ensure_volume: 120, provider_ensure: 120_280 }
      })
    );
    expect(JSON.stringify(mocks.logger.error.mock.calls)).not.toContain('RAW_SECRET_LEAK');

    expect(mocks.repoCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        domain: 'sandbox',
        level: 'error',
        operation: 'provision',
        category: 'pod_ready_timeout',
        resourceType: 'sandbox',
        resourceId: 'app-1234',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-id',
        teamId: 'team-1',
        userId: 'user-1',
        traceId: 'trace-abc-123',
        detail: {
          phase: 'claimed',
          upstreamStatus: 504,
          upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT',
          claimName: 'fastgpt-session-app-1234-0',
          durationMs: 120_400,
          stages: { ensure_volume: 120, provider_ensure: 120_280 }
        }
      })
    });
  });

  it('ignores 511000 agentSandboxPermissionDenied completely', async () => {
    recordSandboxRuntimeFailed({
      error: new UserError(SandboxErrEnum.agentSandboxPermissionDenied),
      context: { sandboxId: 'app-denied' }
    });
    await flushMicrotasks();

    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    expect(mocks.repoCreate).not.toHaveBeenCalled();
  });

  it('deduplicates high-frequency admission warnings per 60s window while counting metrics 100%', async () => {
    for (let i = 0; i < 5; i += 1) {
      recordSandboxAdmissionRejectionEvent({
        reason: 'team_quota',
        errorCategory: 'quota_exceeded',
        message: 'Team limit reached',
        context: { sandboxId: 'sbx-q1', teamId: 'team-1' }
      });
    }
    await flushMicrotasks();

    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(5);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.admissionRejected,
      expect.objectContaining({
        operation: 'admission',
        errorCategory: 'quota_exceeded',
        reason: 'team_quota',
        sandboxId: 'sbx-q1',
        teamId: 'team-1'
      })
    );
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);

    // 同一沙盒的不同错误分类不互相抑制
    recordSandboxDiskQuotaEvent({
      sandboxId: 'sbx-q1',
      claimName: 'claim-q1',
      usedBytes: 2 * 1024 ** 3,
      limitBytes: 1024 ** 3
    });
    await flushMicrotasks();
    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(6);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(2);

    // 超过 60s 窗口后重新放行下一条样本
    vi.advanceTimersByTime(60_000);
    recordSandboxAdmissionRejectionEvent({
      reason: 'team_quota',
      errorCategory: 'quota_exceeded',
      message: 'Team limit reached again',
      context: { sandboxId: 'sbx-q1', teamId: 'team-1' }
    });
    await flushMicrotasks();
    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(7);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(3);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(3);
  });

  it('fails open without throwing when OpsEventRepoToken rejects async or throws sync', async () => {
    mocks.repoCreate.mockRejectedValueOnce(new Error('log db unavailable'));
    expect(() =>
      recordSandboxLifecycleRecoveryFailed({
        error: new Error('delete failed'),
        context: { sandboxId: 'sbx-rec' }
      })
    ).not.toThrow();
    await flushMicrotasks();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.lifecycleRecoveryFailed,
      expect.objectContaining({ sandboxId: 'sbx-rec', operation: 'recover' })
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Failed to persist sandbox observability event',
      expect.objectContaining({ sandboxId: 'sbx-rec' })
    );

    mocks.logger.warn.mockClear();
    mocks.injectRepoThrows = true;
    expect(() =>
      recordSandboxPvcResizeFailed({
        claimName: 'claim-1',
        sandboxId: 'sbx-pvc',
        message: 'Timed out waiting for PVC expansion'
      })
    ).not.toThrow();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.pvcResizeFailed,
      expect.objectContaining({
        operation: 'pvc_resize',
        errorCategory: 'volume_error',
        sandboxId: 'sbx-pvc',
        claimName: 'claim-1'
      })
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Failed to persist sandbox observability event',
      expect.objectContaining({ sandboxId: 'sbx-pvc' })
    );
  });

  it('emits stable logs and direct DB writes for self-heal and orphan reconciliation events', async () => {
    recordSandboxRuntimeSelfHealed({
      resource: {
        sandboxId: 'sbx-heal',
        instanceId: 'pod-dead-1',
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        userId: 'user-1',
        storage: { volumes: [{ name: 'workspace', claimName: 'c-1', mountPath: '/home/sandbox' }] }
      },
      error: new Error('container OOMKilled')
    });

    recordSandboxOrphanReconciledEvent({
      resource: 'volume',
      sandboxId: 'sbx-orphan',
      claimName: 'fastgpt-session-sbx-orphan-0',
      message: 'Reconciled orphan volume'
    });

    recordSandboxOrphanReconciliationFailed({
      resource: 'container',
      instanceId: 'pod-orphan-2',
      error: new Error('kill failed')
    });

    recordSandboxOrphanReconciledEvent({
      resource: 'volume',
      claimName: 'fastgpt-session-pvc-only-0',
      message: 'Reconciled orphan PVC without sandboxId'
    });
    await flushMicrotasks();

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.runtimeSelfHealed,
      expect.objectContaining({
        operation: 'self_heal',
        errorCategory: 'container_unavailable',
        sandboxId: 'sbx-heal'
      })
    );
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.orphanReconciled,
      expect.objectContaining({
        operation: 'reconcile',
        resource: 'volume',
        errorCategory: 'orphan_reconciled'
      })
    );
    expect(mocks.logger.error).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.orphanReconciliationFailed,
      expect.objectContaining({
        operation: 'reconcile',
        resource: 'container',
        instanceId: 'pod-orphan-2'
      })
    );
    expect(mocks.recordOrphanMetric).toHaveBeenNthCalledWith(1, {
      resource: 'volume',
      outcome: 'ok'
    });
    expect(mocks.recordOrphanMetric).toHaveBeenNthCalledWith(2, {
      resource: 'container',
      outcome: 'error'
    });
    expect(mocks.recordOrphanMetric).toHaveBeenNthCalledWith(3, {
      resource: 'volume',
      outcome: 'ok'
    });
    expect(mocks.repoCreate).toHaveBeenCalledTimes(4);
    expect(mocks.repoCreate).toHaveBeenNthCalledWith(3, {
      data: expect.objectContaining({
        domain: 'sandbox',
        operation: 'reconcile',
        detail: { instanceId: 'pod-orphan-2' }
      })
    });
    const thirdCallData = mocks.repoCreate.mock.calls[2][0].data;
    expect(thirdCallData.resourceType).toBeUndefined();
    expect(thirdCallData.resourceId).toBeUndefined();

    expect(mocks.repoCreate).toHaveBeenNthCalledWith(4, {
      data: expect.objectContaining({
        domain: 'sandbox',
        operation: 'reconcile',
        category: 'orphan_reconciled',
        resourceType: 'pvc',
        detail: { claimName: 'fastgpt-session-pvc-only-0' }
      })
    });
    expect(mocks.repoCreate.mock.calls[3][0].data.resourceId).toBeUndefined();
  });

  it('caps in-memory admission dedupe cache at 1000 keys by sweeping expired/oldest entries', async () => {
    for (let i = 0; i < 1005; i += 1) {
      recordSandboxAdmissionRejectionEvent({
        reason: 'lease_timeout',
        errorCategory: 'lease_conflict',
        message: 'lock timeout',
        context: { sandboxId: `sbx-cap-${i}` }
      });
    }
    await flushMicrotasks();

    // 最早的 key 已被淘汰，再次触发应重新放行
    recordSandboxAdmissionRejectionEvent({
      reason: 'lease_timeout',
      errorCategory: 'lease_conflict',
      message: 'lock timeout',
      context: { sandboxId: 'sbx-cap-0' }
    });
    await flushMicrotasks();

    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(1006);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1006);
  });

  it('does not double-count admission metric when the same RedisLeaseLostError instance is rethrown across nested leases', async () => {
    const sharedLeaseLostError = new RedisLeaseLostError({
      key: 'agent-sandbox:lease:sbx-nested',
      label: 'agent-sandbox-runtime:sbx-nested'
    });

    // 内层 ensureSandboxRuntime 先捕获并记录完整上下文
    recordSandboxAdmissionRejectionEvent({
      reason: 'lease_timeout',
      errorCategory: 'lease_conflict',
      error: sharedLeaseLostError,
      context: { sandboxId: 'sbx-nested', teamId: 'team-1', sourceId: 'app-1' }
    });
    // 外层 withAgentSandboxLease 捕获 leaseCache.withLease assertValid() 重抛的同一实例
    recordSandboxAdmissionRejectionEvent({
      reason: 'lease_timeout',
      errorCategory: 'lease_conflict',
      error: sharedLeaseLostError,
      context: { sandboxId: 'sbx-nested' }
    });
    await flushMicrotasks();

    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(1);
    expect(mocks.logger.warn).toHaveBeenCalledTimes(1);
    expect(mocks.repoCreate).toHaveBeenCalledTimes(1);
    expect(mocks.repoCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        domain: 'sandbox',
        resourceType: 'sandbox',
        resourceId: 'sbx-nested',
        teamId: 'team-1',
        sourceId: 'app-1',
        category: 'lease_conflict'
      })
    });

    // 另一笔独立的失租错误仍应正常计入 Metric（不受 WeakSet 影响）
    recordSandboxAdmissionRejectionEvent({
      reason: 'lease_timeout',
      errorCategory: 'lease_conflict',
      error: new RedisLeaseLostError({
        key: 'agent-sandbox:lease:sbx-nested',
        label: 'agent-sandbox-runtime:sbx-nested'
      }),
      context: { sandboxId: 'sbx-nested' }
    });
    expect(mocks.recordAdmissionMetric).toHaveBeenCalledTimes(2);
  });

  it('records structured volume-missing warning logs and ops_events entries', async () => {
    recordSandboxVolumeMissingEvent({
      operation: 'self_heal',
      fallbackAction: 'restore_from_archive',
      previousStatus: 'running',
      resource: {
        sandboxId: 'sbx-pvc-lost',
        teamId: 'team-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        userId: 'user-1'
      },
      claimName: 'fastgpt-session-sbx-pvc-lost-0',
      instanceId: 'pod-dead-1',
      archive: {
        objectKey: 'sandbox/archive-v2/sbx-pvc-lost/gen2.tar.zst',
        generation: 'gen2',
        sizeBytes: 2048
      }
    });
    await flushMicrotasks();

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      SANDBOX_LOG_MESSAGES.volumeMissingWakeupFallbackArchive,
      expect.objectContaining({
        operation: 'self_heal',
        errorCategory: 'volume_error',
        fallbackAction: 'restore_from_archive',
        previousStatus: 'running',
        hasValidArchive: true,
        runtime: 'kubernetes',
        sandboxId: 'sbx-pvc-lost',
        instanceId: 'pod-dead-1',
        claimName: 'fastgpt-session-sbx-pvc-lost-0',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app-1',
        teamId: 'team-1',
        userId: 'user-1',
        archiveObjectKey: 'sandbox/archive-v2/sbx-pvc-lost/gen2.tar.zst',
        archiveGeneration: 'gen2',
        archiveSizeBytes: 2048
      })
    );
    expect(mocks.repoCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        domain: 'sandbox',
        level: 'warn',
        operation: 'self_heal',
        category: 'volume_error',
        resourceType: 'sandbox',
        resourceId: 'sbx-pvc-lost',
        detail: expect.objectContaining({
          previousStatus: 'running',
          instanceId: 'pod-dead-1',
          claimName: 'fastgpt-session-sbx-pvc-lost-0'
        })
      })
    });
  });
});
