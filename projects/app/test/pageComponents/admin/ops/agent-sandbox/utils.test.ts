import { describe, expect, it } from 'vitest';
import {
  buildArchiveRunTerminalToast,
  formatBytes,
  isNotFoundError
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

  it('isNotFoundError matches only envelope 404 errors', () => {
    expect(isNotFoundError({ code: 404, message: 'Not found' })).toBe(true);
    expect(isNotFoundError({ code: 500 })).toBe(false);
    expect(isNotFoundError(new Error('network'))).toBe(false);
    expect(isNotFoundError(null)).toBe(false);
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
});
