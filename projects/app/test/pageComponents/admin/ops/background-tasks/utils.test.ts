import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import type { AdminOpsQueueSummaryItem } from '@fastgpt/global/openapi/admin/ops/queue';
import {
  filterQueueSummaries,
  formatCompactCount,
  formatDurationMs,
  formatQueueWaitMs,
  formatShortDateTime,
  getDistributionSegments,
  getQueueDeliveryLabelKey,
  getQueueDomainLabelKey,
  getQueueErrorCategoryLabelKey,
  getQueueEventLevelLabelKey,
  getQueueEventOperationLabelKey,
  getQueueJobStateLabelKey,
  getQueueLagLevel,
  getQueueNameLabelKey,
  getQueueRefTypeLabelKey,
  getQueueRowSeverity,
  groupQueueSummariesByDomain,
  orderQueueErrorCategoriesByCount,
  resolveDefaultQueueDrawerTab
} from '@/pageComponents/admin/ops/background-tasks/utils';

const makeQueueItem = (
  overrides: Partial<AdminOpsQueueSummaryItem> = {}
): AdminOpsQueueSummaryItem => ({
  queueName: 'datasetTraining',
  domain: 'dataset',
  edition: 'community',
  deprecated: false,
  deliverySemantics: 'at_least_once',
  removesFailedJob: false,
  isPaused: false,
  counts: {
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
    completed: 0,
    waitingChildren: 0
  },
  schedulerCount: 0,
  oldestWaitingMs: 0,
  lagWarnMs: 300_000,
  lagErrorMs: 1_800_000,
  ...overrides
});

describe('background-tasks ops utils', () => {
  it.each([
    [undefined, '-'],
    [null, '-'],
    [Number.NaN, '-'],
    [-1, '-'],
    [0, '0 ms'],
    [250.4, '250 ms'],
    [1_000, '1 s'],
    [1_250, '1.25 s'],
    [12_340, '12.3 s'],
    [59_999, '1m'],
    [125_000, '2m 5s'],
    [3_600_000, '1h'],
    [5_400_000, '1h 30m']
  ])('formatDurationMs(%s) => %s', (input, expected) => {
    expect(formatDurationMs(input)).toBe(expected);
  });

  it('formatQueueWaitMs renders dash for zero, negative or invalid wait values', () => {
    expect(formatQueueWaitMs(0)).toBe('-');
    expect(formatQueueWaitMs(-100)).toBe('-');
    expect(formatQueueWaitMs(undefined)).toBe('-');
    expect(formatQueueWaitMs(Number.NaN)).toBe('-');
    expect(formatQueueWaitMs(12_000)).toBe('12 s');
  });

  it('formatCompactCount and formatShortDateTime handle boundary values cleanly', () => {
    expect(formatCompactCount(-3)).toBe('0');
    expect(formatCompactCount(42)).toBe('42');
    expect(formatCompactCount(1_250)).toBe('1.3k');
    expect(formatCompactCount(10_400)).toBe('10k');
    expect(formatShortDateTime(undefined)).toBe('-');
    expect(formatShortDateTime('invalid-date')).toBe('-');
    expect(formatShortDateTime('2026-12-30T08:15:30.000Z')).toMatch(
      /^\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
    );
  });

  it('evaluates lag levels and row severity accurately', () => {
    expect(
      getQueueLagLevel({ oldestWaitingMs: 0, lagWarnMs: 300_000, lagErrorMs: 1_800_000 })
    ).toBe('normal');
    expect(
      getQueueLagLevel({ oldestWaitingMs: 299_999, lagWarnMs: 300_000, lagErrorMs: 1_800_000 })
    ).toBe('normal');
    expect(
      getQueueLagLevel({ oldestWaitingMs: 300_000, lagWarnMs: 300_000, lagErrorMs: 1_800_000 })
    ).toBe('warn');
    expect(
      getQueueLagLevel({ oldestWaitingMs: 1_800_000, lagWarnMs: 300_000, lagErrorMs: 1_800_000 })
    ).toBe('error');

    expect(getQueueRowSeverity(makeQueueItem())).toBe('normal');
    expect(getQueueRowSeverity(makeQueueItem({ isPaused: true }))).toBe('warn');
    expect(getQueueRowSeverity(makeQueueItem({ oldestWaitingMs: 300_000 }))).toBe('warn');
    expect(
      getQueueRowSeverity(
        makeQueueItem({
          isPaused: true,
          counts: { waiting: 3, active: 0, delayed: 0, failed: 1, completed: 0, waitingChildren: 0 }
        })
      )
    ).toBe('error');
  });

  it('maps known enum values and degrades UNKNOWN_ENUM_VALUE safely to common:UnKnow', () => {
    expect(getQueueDomainLabelKey('dataset')).toBe('admin:ops_queue_domain_dataset');
    expect(getQueueDomainLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueNameLabelKey('datasetTraining')).toBe('admin:ops_queue_name_datasetTraining');
    expect(getQueueNameLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueJobStateLabelKey('failed')).toBe('admin:ops_queue_state_failed');
    expect(getQueueJobStateLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueEventLevelLabelKey('error')).toBe('admin:ops_queue_event_level_error');
    expect(getQueueEventLevelLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueEventOperationLabelKey('job_stalled')).toBe(
      'admin:ops_queue_event_op_job_stalled'
    );
    expect(getQueueEventOperationLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueRefTypeLabelKey('collection')).toBe('admin:ops_queue_ref_collection');
    expect(getQueueRefTypeLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueDeliveryLabelKey('at_least_once')).toBe(
      'admin:ops_queue_delivery_at_least_once'
    );
    expect(getQueueDeliveryLabelKey(UNKNOWN_ENUM_VALUE)).toBe('common:UnKnow');

    expect(getQueueErrorCategoryLabelKey('job_final_failed')).toBe(
      'admin:ops_queue_event_cat_job_final_failed'
    );
    expect(getQueueErrorCategoryLabelKey(UNKNOWN_ENUM_VALUE)).toBe(
      'admin:ops_queue_event_cat_unknown'
    );
  });

  it('filters and groups queues cleanly without mutating the source array', () => {
    const sampleQueues = [
      makeQueueItem({
        queueName: 'datasetTraining',
        domain: 'dataset',
        counts: { waiting: 5, active: 1, delayed: 0, failed: 0, completed: 0, waitingChildren: 0 }
      }),
      makeQueueItem({
        queueName: 'workflowRealtime',
        domain: 'workflow',
        counts: { waiting: 0, active: 2, delayed: 3, failed: 1, completed: 0, waitingChildren: 0 }
      }),
      makeQueueItem({
        queueName: 'wechatPoll',
        domain: 'notification',
        counts: { waiting: 0, active: 0, delayed: 0, failed: 0, completed: 0, waitingChildren: 0 }
      }),
      makeQueueItem({
        queueName: UNKNOWN_ENUM_VALUE,
        domain: UNKNOWN_ENUM_VALUE,
        counts: { waiting: 1, active: 0, delayed: 0, failed: 0, completed: 0, waitingChildren: 0 }
      })
    ];

    expect(
      filterQueueSummaries({
        queues: sampleQueues,
        statusFilter: 'failed',
        domainFilter: 'all',
        keyword: ''
      }).map((q) => q.queueName)
    ).toEqual(['workflowRealtime']);

    expect(
      filterQueueSummaries({
        queues: sampleQueues,
        statusFilter: 'waiting',
        domainFilter: 'all',
        keyword: ''
      }).map((q) => q.queueName)
    ).toEqual(['datasetTraining', UNKNOWN_ENUM_VALUE]);

    expect(
      filterQueueSummaries({
        queues: sampleQueues,
        statusFilter: 'active',
        domainFilter: 'dataset',
        keyword: ''
      }).map((q) => q.queueName)
    ).toEqual(['datasetTraining']);

    expect(
      filterQueueSummaries({
        queues: sampleQueues,
        statusFilter: 'delayed',
        domainFilter: 'all',
        keyword: ''
      }).map((q) => q.queueName)
    ).toEqual(['workflowRealtime']);

    expect(
      filterQueueSummaries({
        queues: sampleQueues,
        statusFilter: 'all',
        domainFilter: 'all',
        keyword: '微信',
        getDisplayName: (name) => (name === 'wechatPoll' ? '微信消息轮询' : name)
      }).map((q) => q.queueName)
    ).toEqual(['wechatPoll']);

    const grouped = groupQueueSummariesByDomain(sampleQueues);
    expect(grouped.map((g) => g.domain)).toEqual([
      'dataset',
      'workflow',
      'notification',
      'unknown'
    ]);
    expect(sampleQueues).toHaveLength(4);
  });

  it('orders error categories, computes distribution segments, and picks default drawer tab', () => {
    const ordered = orderQueueErrorCategoriesByCount([
      { category: 'worker_error', count: 1 },
      { category: 'job_final_failed', count: 6 }
    ]);
    expect(ordered.slice(0, 2)).toEqual([
      { category: 'job_final_failed', count: 6 },
      { category: 'worker_error', count: 1 }
    ]);
    expect(ordered).toHaveLength(7);

    expect(getDistributionSegments({ waiting: 0, active: 0, delayed: 0, failed: 0 }).total).toBe(0);
    expect(getDistributionSegments({ waiting: 2, active: 1, delayed: 1, failed: 0 })).toEqual({
      total: 4,
      waitingPct: 50,
      activePct: 25,
      delayedPct: 25,
      failedPct: 0
    });

    expect(
      resolveDefaultQueueDrawerTab(
        makeQueueItem({
          counts: { waiting: 3, active: 1, delayed: 2, failed: 1, completed: 0, waitingChildren: 0 }
        })
      )
    ).toBe('failed');
    expect(
      resolveDefaultQueueDrawerTab(
        makeQueueItem({
          counts: { waiting: 3, active: 1, delayed: 0, failed: 0, completed: 0, waitingChildren: 0 }
        })
      )
    ).toBe('waiting');
    expect(resolveDefaultQueueDrawerTab(makeQueueItem({ schedulerCount: 2 }))).toBe('schedulers');
  });
});
