import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  buildArchiveRunTerminalToast,
  formatBytes,
  formatDurationMs,
  formatShortDateTime,
  getOpenSandboxRuntimeLabel,
  getRemoteStateColor,
  getRemoteStateLabel,
  getSandboxErrorCategoryLabelKey,
  getSandboxEventLevelLabelKey,
  getSandboxEventOperationLabelKey,
  getSandboxOperationTypeLabel,
  getSandboxOpsAllowedActions,
  getSandboxSourceLabelKey,
  getSandboxStatusColor,
  getSandboxStatusLabelKey,
  isNotFoundError,
  isOperationErrorCoveredByEvent,
  orderSandboxErrorCategoriesByCount,
  resolveEventsRangeForTimestamp,
  shouldShowEventUpstream
} from '@/pageComponents/admin/ops/agent-sandbox/utils';

const mockT = (key: string, options?: Record<string, unknown>) =>
  options ? `${key}:${JSON.stringify(options)}` : key;

const makeRun = (
  overrides: Partial<Parameters<typeof buildArchiveRunTerminalToast>[0]['run']> = {}
) => ({
  runId: 'run-1',
  matchedCount: 1,
  succeeded: 0,
  skipped: 0,
  failed: 0,
  finished: true,
  ...overrides
});

describe('agent-sandbox ops utils', () => {
  it.each([
    [undefined, '-'],
    [null, '-'],
    [Number.NaN, '-'],
    [-1, '-'],
    [0, '0 B'],
    [0.5, '1 B'],
    [1023.9, '1.00 KiB'],
    [1536, '1.50 KiB'],
    [10 * 1024 * 1024, '10.0 MiB'],
    [1024 ** 4, '1.00 TiB']
  ])('formatBytes(%s) => %s', (input, expected) => {
    expect(formatBytes(input)).toBe(expected);
  });

  it.each([
    [undefined, '-'],
    [null, '-'],
    [Number.NaN, '-'],
    [-5, '-'],
    [0, '0 ms'],
    [180.4, '180 ms'],
    [1000, '1 s'],
    [1200, '1.2 s'],
    [1250, '1.25 s'],
    [10_000, '10 s'],
    [12_340, '12.3 s'],
    [59_999, '1m'],
    [60_000, '1m'],
    [120_450, '2m'],
    [125_000, '2m 5s']
  ])('formatDurationMs(%s) => %s', (input, expected) => {
    expect(formatDurationMs(input)).toBe(expected);
  });

  it('isNotFoundError matches only envelope 404 errors', () => {
    expect(isNotFoundError({ code: 404, message: 'Not found' })).toBe(true);
    expect(isNotFoundError({ code: 500 })).toBe(false);
    expect(isNotFoundError(new Error('network'))).toBe(false);
    expect(isNotFoundError(null)).toBe(false);
  });

  it('orderSandboxErrorCategoriesByCount places non-zero categories first sorted by count desc', () => {
    const ordered = orderSandboxErrorCategoriesByCount([
      { category: 'volume_error', count: 1 },
      { category: 'pod_ready_timeout', count: 4 },
      { category: 'quota_exceeded', count: 1 }
    ]);

    expect(ordered.slice(0, 3)).toEqual([
      { category: 'pod_ready_timeout', count: 4 },
      { category: 'volume_error', count: 1 },
      { category: 'quota_exceeded', count: 1 }
    ]);
    expect(ordered.slice(3).every((item) => item.count === 0)).toBe(true);
    expect(ordered).toHaveLength(12);
  });

  it('formatShortDateTime formats valid timestamps as MM-DD HH:mm:ss and guards invalid values', () => {
    expect(formatShortDateTime(undefined)).toBe('-');
    expect(formatShortDateTime(null)).toBe('-');
    expect(formatShortDateTime('not-a-date')).toBe('-');
    expect(formatShortDateTime('2026-12-12T00:45:58.000Z')).toMatch(
      /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
    );
  });

  it('resolveEventsRangeForTimestamp widens range only when needed to include timestamp', () => {
    const nowMs = Date.parse('2026-12-13T12:00:00.000Z');
    expect(
      resolveEventsRangeForTimestamp({
        iso: '2026-12-13T11:30:00.000Z',
        currentRange: '1h',
        nowMs
      })
    ).toBe('1h');
    expect(
      resolveEventsRangeForTimestamp({
        iso: '2026-12-13T06:00:00.000Z',
        currentRange: '1h',
        nowMs
      })
    ).toBe('24h');
    expect(
      resolveEventsRangeForTimestamp({
        iso: '2026-12-10T12:00:00.000Z',
        currentRange: '24h',
        nowMs
      })
    ).toBe('7d');
    expect(
      resolveEventsRangeForTimestamp({
        iso: '2026-12-03T12:00:00.000Z',
        currentRange: '24h',
        nowMs
      })
    ).toBe('7d');
    expect(
      resolveEventsRangeForTimestamp({
        iso: '2026-12-13T11:30:00.000Z',
        currentRange: '7d',
        nowMs
      })
    ).toBe('7d');
    expect(
      resolveEventsRangeForTimestamp({
        iso: 'invalid',
        currentRange: '24h',
        nowMs
      })
    ).toBe('24h');
  });

  it('isOperationErrorCoveredByEvent matches identical or contained diagnostic messages', () => {
    expect(isOperationErrorCoveredByEvent(undefined, 'some error')).toBe(false);
    expect(isOperationErrorCoveredByEvent('some error', undefined)).toBe(false);
    expect(isOperationErrorCoveredByEvent('  ', 'some error')).toBe(false);
    expect(
      isOperationErrorCoveredByEvent(
        'Failed to delete sandbox: 500 Internal Server Error',
        'Failed to delete sandbox: 500 Internal Server Error'
      )
    ).toBe(true);
    expect(
      isOperationErrorCoveredByEvent(
        'IDE Agent /archive/pack failed (502)',
        '[502 UPSTREAM_ERROR] IDE Agent /archive/pack failed (502)'
      )
    ).toBe(true);
    expect(
      isOperationErrorCoveredByEvent('Volume resize failed', 'Container start timed out after 120s')
    ).toBe(false);
  });

  it('resolves sandbox event enum labels and degrades UNKNOWN_ENUM_VALUE safely', () => {
    expect(getSandboxEventLevelLabelKey('error')).toBe('admin:ops_sandbox_event_level_error');
    expect(getSandboxEventLevelLabelKey('warn')).toBe('admin:ops_sandbox_event_level_warn');
    expect(getSandboxEventLevelLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getSandboxEventOperationLabelKey('provision')).toBe(
      'admin:ops_sandbox_event_op_provision'
    );
    expect(getSandboxEventOperationLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getSandboxErrorCategoryLabelKey('pod_ready_timeout')).toBe(
      'admin:ops_sandbox_event_cat_pod_ready_timeout'
    );
    expect(getSandboxErrorCategoryLabelKey('unknown')).toBe('admin:ops_sandbox_event_cat_unknown');
  });

  it('shouldShowEventUpstream hides redundant upstream info already embedded in message', () => {
    expect(shouldShowEventUpstream({ message: 'No upstream info' })).toBe(false);
    expect(
      shouldShowEventUpstream({
        message: 'Failed to start [504 KUBERNETES::POD_READY_TIMEOUT]',
        upstreamStatus: 504,
        upstreamCode: 'KUBERNETES::POD_READY_TIMEOUT'
      })
    ).toBe(false);
    expect(
      shouldShowEventUpstream({
        message: 'Sandbox container exited unexpectedly',
        upstreamStatus: 502,
        upstreamCode: 'SANDBOX::EXITED'
      })
    ).toBe(true);
    expect(
      shouldShowEventUpstream({
        message: 'Upstream gateway error',
        upstreamStatus: 502
      })
    ).toBe(true);
  });

  it.each([
    [
      'instance',
      makeRun({ failed: 1, reason: 'pack 502' }),
      { status: 'error', title: 'admin:ops_sandbox_archive_instance_failed:{"reason":"pack 502"}' }
    ],
    [
      'instance',
      makeRun({ interrupted: true, reason: 'mongo timeout' }),
      {
        status: 'error',
        title: 'admin:ops_sandbox_archive_instance_failed:{"reason":"mongo timeout"}'
      }
    ],
    [
      'instance',
      makeRun({ skipped: 1, reason: 'status changed' }),
      { status: 'warning', title: 'admin:ops_sandbox_action_skipped:{"reason":"status changed"}' }
    ],
    [
      'instance',
      makeRun({ succeeded: 1 }),
      { status: 'success', title: 'admin:ops_sandbox_action_archive_success' }
    ],
    [
      'batch',
      makeRun({
        matchedCount: 20,
        succeeded: 20,
        interrupted: true,
        reason: 'mongo page 2 timeout'
      }),
      {
        status: 'warning',
        title:
          'admin:ops_sandbox_batch_archive_interrupted:{"succeeded":20,"skipped":0,"failed":0}',
        description: 'mongo page 2 timeout'
      }
    ],
    [
      'batch',
      makeRun({ matchedCount: 2, interrupted: true, reason: 'sweep lease lost' }),
      {
        status: 'error',
        title: 'admin:ops_sandbox_batch_archive_interrupted:{"succeeded":0,"skipped":0,"failed":0}',
        description: 'sweep lease lost'
      }
    ],
    [
      'batch',
      makeRun({ failed: 1, reason: 'timeout' }),
      {
        status: 'error',
        title:
          'admin:ops_sandbox_batch_archive_finished_with_errors:{"succeeded":0,"skipped":0,"failed":1}',
        description: 'timeout'
      }
    ],
    [
      'batch',
      makeRun({ matchedCount: 4, succeeded: 2, skipped: 1, failed: 1, reason: 'upload failed' }),
      {
        status: 'warning',
        title:
          'admin:ops_sandbox_batch_archive_finished_with_errors:{"succeeded":2,"skipped":1,"failed":1}',
        description: 'upload failed'
      }
    ],
    [
      'batch',
      makeRun({ matchedCount: 2, skipped: 2, reason: 'lease held' }),
      {
        status: 'warning',
        title: 'admin:ops_sandbox_batch_archive_skipped_only:{"skipped":2}',
        description: 'lease held'
      }
    ],
    [
      'batch',
      makeRun({ matchedCount: 1 }),
      { status: 'warning', title: 'admin:ops_sandbox_batch_archive_skipped_only:{"skipped":1}' }
    ],
    [
      'batch',
      makeRun({ matchedCount: 3, succeeded: 2, skipped: 1, reason: 'lease held' }),
      {
        status: 'success',
        title: 'admin:ops_sandbox_batch_archive_done_with_skipped:{"succeeded":2,"skipped":1}',
        description: 'lease held'
      }
    ],
    [
      'batch',
      makeRun({ matchedCount: 3, succeeded: 3 }),
      { status: 'success', title: 'admin:ops_sandbox_batch_archive_done' }
    ]
  ] as const)('buildArchiveRunTerminalToast(%s, %j)', (scope, run, expected) => {
    expect(buildArchiveRunTerminalToast({ scope, run, t: mockT })).toEqual(expected);
  });

  it('safely maps unknown cross-version status, source, operation, remoteState, and runtime display helpers', () => {
    expect(getSandboxStatusLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');
    expect(getSandboxStatusColor(UNKNOWN_ENUM_VALUE)).toBe('gray');
    expect(getSandboxSourceLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');
    expect(getSandboxOperationTypeLabel(UNKNOWN_ENUM_VALUE, mockT)).toBe('common:UnKnow');
    expect(getSandboxOperationTypeLabel('archive', mockT)).toBe('archive');
    expect(getRemoteStateColor(UNKNOWN_ENUM_VALUE)).toBe('gray');
    expect(getRemoteStateLabel(UNKNOWN_ENUM_VALUE, mockT)).toBe('common:UnKnow');
    expect(getRemoteStateLabel('Running', mockT)).toBe('Running');
    expect(getOpenSandboxRuntimeLabel('kubernetes', mockT)).toBe('Kubernetes');
    expect(getOpenSandboxRuntimeLabel('docker', mockT)).toBe('Docker');
    expect(getOpenSandboxRuntimeLabel(UNKNOWN_ENUM_VALUE, mockT)).toBe('common:UnKnow');
  });

  it('derives ops row and drawer actions from shared lifecycle controllability across normal and single-field unknown instances', () => {
    const baseOperation = {
      type: 'provision' as const,
      phase: 'claimed',
      startedAt: '2026-12-12T10:00:00.000Z',
      heartbeatAt: '2026-12-12T10:00:00.000Z',
      isStale: false
    };

    // 正常实例基线对照（含缺省 operation 及缺省 previousStatus 的合法场景）
    expect(
      getSandboxOpsAllowedActions({ status: 'running', sourceType: ChatSourceTypeEnum.app })
    ).toEqual({
      canStop: true,
      canArchive: true,
      canDelete: true
    });
    expect(
      getSandboxOpsAllowedActions({ status: 'stopped', sourceType: ChatSourceTypeEnum.skillEdit })
    ).toEqual({
      canStop: false,
      canArchive: true,
      canDelete: true
    });
    expect(
      getSandboxOpsAllowedActions({
        status: 'archived',
        sourceType: ChatSourceTypeEnum.workflowBuilder
      })
    ).toEqual({
      canStop: false,
      canArchive: false,
      canDelete: true
    });
    expect(
      getSandboxOpsAllowedActions({
        status: 'provisioning',
        sourceType: ChatSourceTypeEnum.app,
        operation: baseOperation
      })
    ).toEqual({
      canStop: false,
      canArchive: false,
      canDelete: true
    });
    expect(
      getSandboxOpsAllowedActions({
        status: 'provisioning',
        sourceType: ChatSourceTypeEnum.app,
        operation: { ...baseOperation, previousStatus: 'stopped' }
      })
    ).toEqual({
      canStop: false,
      canArchive: false,
      canDelete: true
    });

    // 4 项单字段未知变异一律禁用暂停、归档与删除入口，与服务端 409 拦截保持完全一致
    const uncontrollableCases: Array<Parameters<typeof getSandboxOpsAllowedActions>[0]> = [
      { status: UNKNOWN_ENUM_VALUE, sourceType: ChatSourceTypeEnum.app },
      { status: 'running', sourceType: UNKNOWN_ENUM_VALUE },
      {
        status: 'provisioning',
        sourceType: ChatSourceTypeEnum.app,
        operation: { ...baseOperation, type: UNKNOWN_ENUM_VALUE }
      },
      {
        status: 'provisioning',
        sourceType: ChatSourceTypeEnum.app,
        operation: { ...baseOperation, previousStatus: UNKNOWN_ENUM_VALUE }
      }
    ];
    for (const uncontrollable of uncontrollableCases) {
      expect(getSandboxOpsAllowedActions(uncontrollable)).toEqual({
        canStop: false,
        canArchive: false,
        canDelete: false
      });
    }
  });
});
