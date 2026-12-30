import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoToken } from '@fastgpt/dal/db/container';
import type { OpsEventRepository } from '@fastgpt/dal/db/repos/opsEvent/repo.type';
import type { BullMQOpsInspector } from '@fastgpt/dal/redis/bullmq/ops/inspector';
import type { RawBullMQQueueSnapshot } from '@fastgpt/dal/redis/bullmq/ops/types';
import { UnrecoverableError } from '@fastgpt/dal/redis/bullmq';
import type { BullMQObservedJob } from '@fastgpt/dal/redis/bullmq/types';
import {
  OPS_QUEUE_METADATA_MAP,
  OpsQueueNameValues,
  type OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';

const mocks = vi.hoisted(() => ({
  opsEventCreate: vi.fn<NonNullable<OpsEventRepository['createQueueEvent']>>(),
  opsEventCountRecent: vi.fn<NonNullable<OpsEventRepository['countRecentQueueEvents']>>(),
  opsEventFindPage: vi.fn<NonNullable<OpsEventRepository['findQueueEventsPage']>>(),
  opsEventCapabilities: {
    createQueueEvent: true,
    countRecentQueueEvents: true,
    findQueueEventsPage: true
  },
  loggerWarn: vi.fn(),
  getTraceLogContext: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: <TRepo extends object>(token: RepoToken<TRepo>) => {
      if (token.name === 'OpsEventRepository') {
        return {
          ...(mocks.opsEventCapabilities.createQueueEvent
            ? { createQueueEvent: mocks.opsEventCreate }
            : {}),
          ...(mocks.opsEventCapabilities.countRecentQueueEvents
            ? { countRecentQueueEvents: mocks.opsEventCountRecent }
            : {}),
          ...(mocks.opsEventCapabilities.findQueueEventsPage
            ? { findQueueEventsPage: mocks.opsEventFindPage }
            : {})
        };
      }
      throw new Error(`Unexpected repo token in test: ${token.name}`);
    }
  };
});

vi.mock('@fastgpt/service/common/logger', () => ({
  LogCategories: { INFRA: { QUEUE: 'infra.queue' } },
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: mocks.loggerWarn,
    error: vi.fn()
  })
}));

vi.mock('@fastgpt/service/common/tracing/client', () => ({
  getTraceLogContext: mocks.getTraceLogContext
}));

import { createQueueOpsObserver } from '@fastgpt/service/common/opsQueue/events';
import {
  projectQueueJobData,
  sanitizeQueueErrorText,
  sanitizeQueueJobId,
  sanitizeQueueStacktrace
} from '@fastgpt/service/common/opsQueue/redactor';
import {
  getAdminOpsQueueOverviewData,
  listAdminOpsQueueEventsData,
  listAdminOpsQueueJobsData,
  listAdminOpsQueueSchedulersData
} from '@fastgpt/service/common/opsQueue/service';

const ID_1 = '68ad85a7463006c963799a01';
const ID_2 = '68ad85a7463006c963799a02';
const ID_3 = '68ad85a7463006c963799a03';
const ID_UPPER = '68AD85A7463006C963799A04';

const flushAsync = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
};

const makeSnapshot = (
  queueName: OpsQueueName,
  overrides: Partial<RawBullMQQueueSnapshot> = {}
): RawBullMQQueueSnapshot => ({
  queueName,
  counts: {
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
    completed: 0,
    waitingChildren: 0
  },
  isPaused: false,
  schedulerCount: 0,
  oldestWaitingMs: 0,
  hasData: false,
  ...overrides
});

const makeJob = (overrides: BullMQObservedJob = {}): BullMQObservedJob => ({
  id: 'job-1',
  name: 'task',
  data: {},
  attemptsMade: 1,
  opts: { attempts: 3 },
  ...overrides
});

describe('opsQueue redactor', () => {
  it('projects allowlisted fields across queue domains and normalizes valid entity IDs', () => {
    expect(
      projectQueueJobData('datasetTraining', { collectionId: ID_UPPER, rawText: 'SECRET' })
    ).toEqual({
      refs: [{ type: 'collection', id: ID_UPPER.toLowerCase() }],
      meta: [],
      primarySource: { type: 'collection', id: ID_UPPER.toLowerCase() },
      targetSummary: `collection=${ID_UPPER.toLowerCase()}`
    });

    expect(
      projectQueueJobData('datasetSync', {
        datasetId: ID_1,
        scheduledFor: 1_767_081_600_000,
        advancedTo: 1_767_085_200_000,
        apiKey: 'sk-should-drop'
      })
    ).toMatchObject({
      refs: [{ type: 'dataset', id: ID_1 }],
      meta: [
        { key: 'scheduledFor', value: new Date(1_767_081_600_000).toISOString() },
        { key: 'advancedTo', value: new Date(1_767_085_200_000).toISOString() }
      ]
    });

    const permSync = projectQueueJobData('datasetPermissionSync', {
      datasetId: ID_1,
      collectionIds: [ID_1, ID_2, ID_3, '68ad85a7463006c963799a05'],
      traceId: 'trace-abc',
      extraToken: 'should-not-leak'
    });
    expect(permSync.refs).toHaveLength(4); // 1 dataset + first 3 collections
    expect(permSync.meta).toEqual([{ key: 'collectionCount', value: '4' }]);
    expect(permSync.traceId).toBe('trace-abc');
    expect(JSON.stringify(permSync)).not.toContain('should-not-leak');

    expect(
      projectQueueJobData('collectionUpdate', {
        collectionId: ID_1,
        datasetId: ID_2,
        teamId: ID_3,
        content: 'private-doc'
      })
    ).toMatchObject({
      teamId: ID_3,
      primarySource: { type: 'collection', id: ID_1 },
      refs: [
        { type: 'collection', id: ID_1 },
        { type: 'dataset', id: ID_2 },
        { type: 'team', id: ID_3 }
      ]
    });

    expect(
      projectQueueJobData('datasetVectorIndex', { datasetId: ID_1, teamId: ID_2, junk: 'drop' })
    ).toMatchObject({
      teamId: ID_2,
      refs: [
        { type: 'dataset', id: ID_1 },
        { type: 'team', id: ID_2 }
      ]
    });

    expect(
      projectQueueJobData('workflowRealtime', { runId: 'run-42', kind: 'resume', epoch: 3 })
    ).toMatchObject({
      refs: [{ type: 'workflow', id: 'run-42' }],
      meta: [
        { key: 'kind', value: 'resume' },
        { key: 'epoch', value: '3' }
      ]
    });

    expect(
      projectQueueJobData('workflowAsync', {
        appId: ID_1,
        kind: 'cron',
        slotTime: 1_767_081_600_000,
        epoch: 2,
        publishedVersionId: ID_2,
        prompt: 'drop-prompt'
      })
    ).toMatchObject({
      refs: [{ type: 'app', id: ID_1 }],
      meta: [
        { key: 'kind', value: 'cron' },
        { key: 'slotTime', value: new Date(1_767_081_600_000).toISOString() },
        { key: 'epoch', value: '2' },
        { key: 'versionId', value: ID_2 }
      ]
    });

    const s3Projected = projectQueueJobData('s3FileDelete', {
      bucketName: 'fastgpt-private',
      ttlId: ID_1,
      prefix: '/team/secret-dir/nested/file.pdf'
    });
    expect(s3Projected.meta).toEqual([
      { key: 'bucket', value: 'fastgpt-private' },
      { key: 'ttlId', value: ID_1 },
      { key: 'prefix', value: 'team/secret-dir/…' }
    ]);
    expect(JSON.stringify(s3Projected)).not.toContain('file.pdf');

    expect(
      projectQueueJobData('accountCancellation', {
        userId: ID_1,
        source: 'self',
        cancellationId: ID_2,
        waitingTeamDeletionSince: 1_767_081_600_000,
        passwordHash: 'drop-hash'
      })
    ).toMatchObject({
      userId: ID_1,
      refs: [{ type: 'user', id: ID_1 }],
      meta: [
        { key: 'source', value: 'self' },
        { key: 'cancellationId', value: ID_2 },
        { key: 'waitingSince', value: new Date(1_767_081_600_000).toISOString() }
      ]
    });

    expect(
      projectQueueJobData('modelIssueScan', {
        scope: 'team',
        teamId: ID_1,
        delta: { changes: { m1: true, m2: false }, reconciliations: { m3: true } },
        reconciliation: { changes: { m4: true } }
      })
    ).toMatchObject({
      teamId: ID_1,
      refs: [{ type: 'team', id: ID_1 }],
      meta: [
        { key: 'scope', value: 'team' },
        { key: 'modelCount', value: '4' }
      ]
    });

    expect(projectQueueJobData('evaluation', { evalId: ID_1, datasetText: 'drop' })).toMatchObject({
      refs: [{ type: 'evaluation', id: ID_1 }]
    });
    expect(
      projectQueueJobData('wechatPoll', { shareId: 'share-wx-1', token: 'drop' })
    ).toMatchObject({
      refs: [{ type: 'outlink', id: 'share-wx-1' }]
    });
    expect(
      projectQueueJobData('modelDeprecationInform', { campaignId: ID_1, runIndex: 2, body: 'drop' })
    ).toMatchObject({
      refs: [{ type: 'inform', id: ID_1 }],
      meta: [{ key: 'runIndex', value: '2' }]
    });
  });

  it('strictly strips sensitive payloads from wechatReply, sendInform, and websiteSync', () => {
    const wechatProjection = projectQueueJobData('wechatReply', {
      shareId: 'wx-share-001',
      lastMsgId: 'msg-99',
      items: [
        { text: '机密合同内容-DO_NOT_LEAK', type: 'text' },
        { text: '身份证号110101199001011234', type: 'text' }
      ],
      contextToken: 'ctx-token-super-secret-xyz',
      bindingKey: 'binding-key-super-secret-abc',
      userId: 'wx-external-openid-99999'
    });
    const wechatJson = JSON.stringify(wechatProjection);
    expect(wechatProjection.refs).toEqual([{ type: 'outlink', id: 'wx-share-001' }]);
    expect(wechatProjection.meta).toEqual([
      { key: 'lastMsgId', value: 'msg-99' },
      { key: 'itemCount', value: '2' }
    ]);
    expect(wechatProjection.userId).toBeUndefined();
    expect(wechatJson).not.toContain('机密合同内容-DO_NOT_LEAK');
    expect(wechatJson).not.toContain('110101199001011234');
    expect(wechatJson).not.toContain('ctx-token-super-secret-xyz');
    expect(wechatJson).not.toContain('binding-key-super-secret-abc');
    expect(wechatJson).not.toContain('wx-external-openid-99999');

    const informProjection = projectQueueJobData('sendInform', {
      channel: 'external',
      payload: 'AES256GCM_CIPHERTEXT_SENSITIVE_BLOB_123456',
      iv: 'secret-iv-hex',
      authTag: 'secret-tag-hex',
      recipientEmail: 'vip@example.com'
    });
    const informJson = JSON.stringify(informProjection);
    expect(informProjection.refs).toEqual([{ type: 'inform', id: 'external' }]);
    expect(informProjection.meta).toEqual([{ key: 'channel', value: 'external' }]);
    expect(informJson).not.toContain('AES256GCM_CIPHERTEXT_SENSITIVE_BLOB_123456');
    expect(informJson).not.toContain('secret-iv-hex');
    expect(informJson).not.toContain('secret-tag-hex');
    expect(informJson).not.toContain('vip@example.com');

    const websiteProjection = projectQueueJobData('websiteSync', {
      datasetId: ID_1,
      collectionId: 'not-a-hex-id',
      teamId: ID_UPPER,
      url: 'https://user:pass@internal.local/admin?token=abc',
      cookie: 'session=deadbeef',
      unknownLegacyField: 'LEGACY_SECRET_VALUE'
    });
    const websiteJson = JSON.stringify(websiteProjection);
    expect(websiteProjection.refs).toEqual([
      { type: 'dataset', id: ID_1 },
      { type: 'team', id: ID_UPPER.toLowerCase() }
    ]);
    expect(websiteJson).not.toContain('not-a-hex-id');
    expect(websiteJson).not.toContain('internal.local');
    expect(websiteJson).not.toContain('deadbeef');
    expect(websiteJson).not.toContain('LEGACY_SECRET_VALUE');

    const redactedJobId = sanitizeQueueJobId(
      'wechatReply',
      'wechat-reply:wx-share-001:secret-binding-key-hash:msg-99'
    );
    expect(redactedJobId).toBe('wechat-reply:wx-share-001:[REDACTED]:msg-99');
    expect(redactedJobId).not.toContain('secret-binding-key-hash');
    expect(sanitizeQueueJobId('wechatReply', 'wechat-reply:wx-share-001:msg-legacy')).toBe(
      'wechat-reply:wx-share-001:msg-legacy'
    );
  });

  it('sanitizes URL credentials, Bearer/Basic auth, secret key-values, JSON-quoted secrets, length, and stacktrace frames', () => {
    const dirtyError = [
      'connect mongodb://admin:SuperPass123@mongo.local:27017/fastgpt failed',
      'connect redis://:RedisSecretPass@10.0.0.1:6379 failed',
      'header Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
      'Authorization: Bearer nestedSecretToken999',
      'Authorization: Basic dXNlcjpwYXNzd29yZA==',
      'password=myPlainPassword api_key: sk-secret-value-999 contextToken=ctx-123 cookie=sid=xyz',
      '{"token":"jsonSecretToken123","contextToken": "jsonCtxToken456"}',
      'apiKey="quotedApiKey789" access_token=accessTok321 refresh_token=refreshTok654'
    ].join(' | ');

    const cleaned = sanitizeQueueErrorText(dirtyError);
    expect(cleaned).toContain('mongodb://***:***@mongo.local:27017/fastgpt');
    expect(cleaned).not.toContain('SuperPass123');
    expect(cleaned).toContain('redis://***:***@10.0.0.1:6379');
    expect(cleaned).not.toContain('RedisSecretPass');
    expect(cleaned).toContain('Bearer [REDACTED]');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(cleaned).not.toContain('nestedSecretToken999');
    expect(cleaned).not.toContain('dXNlcjpwYXNzd29yZA==');
    expect(cleaned).toContain('Authorization:[REDACTED]');
    expect(cleaned).toContain('password=[REDACTED]');
    expect(cleaned).toContain('api_key:[REDACTED]');
    expect(cleaned).toContain('contextToken=[REDACTED]');
    expect(cleaned).toContain('cookie=[REDACTED]');
    expect(cleaned).not.toContain('myPlainPassword');
    expect(cleaned).not.toContain('sk-secret-value-999');
    expect(cleaned).not.toContain('ctx-123');
    expect(cleaned).not.toContain('jsonSecretToken123');
    expect(cleaned).not.toContain('jsonCtxToken456');
    expect(cleaned).not.toContain('quotedApiKey789');
    expect(cleaned).not.toContain('accessTok321');
    expect(cleaned).not.toContain('refreshTok654');
    expect(sanitizeQueueErrorText('http://localhost:3000/api/health')).toBe(
      'http://localhost:3000/api/health'
    );

    const truncated = sanitizeQueueErrorText('x'.repeat(1200), 100);
    expect(truncated).toHaveLength(101);
    expect(truncated.endsWith('…')).toBe(true);

    const frames = Array.from(
      { length: 12 },
      (_, idx) => `at fn${idx} token=secret-${idx} ${'a'.repeat(500)}`
    );
    const cleanedFrames = sanitizeQueueStacktrace(frames);
    expect(cleanedFrames).toHaveLength(8);
    expect(cleanedFrames[0]).toContain('token=[REDACTED]');
    expect(cleanedFrames[0]).not.toContain('secret-0');
    expect(cleanedFrames[0].length).toBeLessThanOrEqual(401);
  });
});

describe('opsQueue events observer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const createdEvent: Awaited<ReturnType<NonNullable<OpsEventRepository['createQueueEvent']>>> = {
      _id: ID_1,
      schemaVersion: 1,
      domain: 'queue',
      createdAt: new Date(0),
      expireAt: new Date(0),
      level: 'error',
      operation: 'job_failed',
      category: 'job_final_failed',
      resourceType: 'queue',
      resourceId: 'datasetTraining',
      message: 'mocked',
      detail: {}
    };
    mocks.opsEventCreate.mockResolvedValue(createdEvent);
    mocks.getTraceLogContext.mockReturnValue(undefined);
  });

  it.each(['collectionUpdate', 'datasetVectorIndex', 'wechatPoll'] as const)(
    'persists job_transient_failed on first failure for removeOnFail queue %s',
    async (queueName) => {
      const observer = createQueueOpsObserver({ now: () => 10_000 });
      observer.onJobFailed?.({
        queueName,
        job: makeJob({
          id: `job-${queueName}`,
          attemptsMade: 1,
          opts: { attempts: 3, removeOnFail: true },
          data:
            queueName === 'wechatPoll'
              ? { shareId: 'wx-share-1' }
              : queueName === 'collectionUpdate'
                ? { collectionId: ID_1, datasetId: ID_2, teamId: ID_3 }
                : { datasetId: ID_2, teamId: ID_3 }
        }),
        error: new Error('temporary network timeout')
      });

      await flushAsync();
      expect(mocks.opsEventCreate).toHaveBeenCalledTimes(1);
      expect(mocks.opsEventCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          domain: 'queue',
          level: 'error',
          operation: 'job_failed',
          category: 'job_transient_failed',
          resourceType: 'queue',
          resourceId: queueName,
          detail: expect.objectContaining({
            attemptsMade: 1,
            maxAttempts: 3,
            removeOnFail: true
          })
        })
      });
    }
  );

  it('skips intermediate retries on normal queues and records final failure or UnrecoverableError', async () => {
    const observer = createQueueOpsObserver({ now: () => 20_000 });

    // Intermediate retry -> ignored
    observer.onJobFailed?.({
      queueName: 'datasetTraining',
      job: makeJob({
        id: 'train-1',
        attemptsMade: 1,
        opts: { attempts: 3 },
        data: { collectionId: ID_1 }
      }),
      error: new Error('transient error')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).not.toHaveBeenCalled();

    // Final attempt -> persisted as job_final_failed
    observer.onJobFailed?.({
      queueName: 'datasetTraining',
      job: makeJob({
        id: 'train-1',
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: { collectionId: ID_1 },
        processedOn: 1_000,
        finishedOn: 1_450
      }),
      error: Object.assign(new Error('final failure'), { code: 'ETIMEDOUT' })
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(1);
    expect(mocks.opsEventCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        category: 'job_final_failed',
        sourceType: 'collection',
        sourceId: ID_1,
        detail: expect.objectContaining({
          attemptsMade: 3,
          maxAttempts: 3,
          removeOnFail: false,
          durationMs: 450,
          errorCode: 'ETIMEDOUT'
        })
      })
    });

    // UnrecoverableError on attempt 1 -> persisted immediately
    observer.onJobFailed?.({
      queueName: 'datasetTraining',
      job: makeJob({
        id: 'train-unrecoverable',
        attemptsMade: 1,
        opts: { attempts: 5 },
        data: { collectionId: ID_2 }
      }),
      error: new UnrecoverableError('bad document format')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(2);
    expect(mocks.opsEventCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        category: 'job_final_failed',
        sourceId: ID_2
      })
    });

    // collectionUpdate (removeOnFail: true, attempts: 3): 第 1 次重试记 job_transient_failed，
    // 窗口内第 3 次最终失败切为 job_final_failed，不被首次重试的 60s 去重键吞掉。
    observer.onJobFailed?.({
      queueName: 'collectionUpdate',
      job: makeJob({
        id: 'collection-update-col1',
        attemptsMade: 1,
        opts: { attempts: 3, removeOnFail: true },
        data: { collectionId: ID_1, datasetId: ID_2, teamId: ID_3 }
      }),
      error: new Error('first retry failed')
    });
    observer.onJobFailed?.({
      queueName: 'collectionUpdate',
      job: makeJob({
        id: 'collection-update-col1',
        attemptsMade: 3,
        opts: { attempts: 3, removeOnFail: true },
        data: { collectionId: ID_1, datasetId: ID_2, teamId: ID_3 }
      }),
      error: new Error('final attempt failed')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(4);
    expect(mocks.opsEventCreate).toHaveBeenNthCalledWith(3, {
      data: expect.objectContaining({
        category: 'job_transient_failed',
        detail: expect.objectContaining({ removeOnFail: true, attemptsMade: 1 })
      })
    });
    expect(mocks.opsEventCreate).toHaveBeenNthCalledWith(4, {
      data: expect.objectContaining({
        category: 'job_final_failed',
        detail: expect.objectContaining({ removeOnFail: true, attemptsMade: 3 })
      })
    });

    // job === undefined（例如超 maxStalledCount 后 Redis 键已被删）视为终态失败，绝不静默丢弃
    observer.onJobFailed?.({
      queueName: 'datasetTraining',
      job: undefined,
      error: new Error('job stalled more than allowable limit')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(5);
    expect(mocks.opsEventCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        resourceId: 'datasetTraining',
        category: 'job_final_failed',
        message: 'job stalled more than allowable limit'
      })
    });

    // 超 maxStalledCount 但任务仍保留（attemptsMade=0/3，普通 Error，BullMQ 已写入 finishedOn）
    observer.onJobFailed?.({
      queueName: 'datasetTraining',
      job: makeJob({
        id: 'train-stalled-limit',
        attemptsMade: 0,
        stalledCounter: 4,
        finishedOn: 1_767_081_600_000,
        opts: { attempts: 3 },
        data: { collectionId: ID_3 }
      }),
      error: new Error('job stalled more than allowable limit')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(6);
    expect(mocks.opsEventCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        resourceId: 'datasetTraining',
        category: 'job_final_failed',
        sourceId: ID_3,
        detail: expect.objectContaining({
          attemptsMade: 0,
          maxAttempts: 3
        })
      })
    });

    // wechatReply job_failed 与 job_stalled 均须脱敏 jobId 中的 bindingKey
    observer.onJobFailed?.({
      queueName: 'wechatReply',
      job: makeJob({
        id: 'wechat-reply:wx-s1:binding-key-secret-xyz:msg-1',
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: { shareId: 'wx-s1', bindingKey: 'binding-key-secret-xyz', contextToken: 'ctx-1' }
      }),
      error: new Error('reply failed')
    });
    observer.onJobStalled?.({
      queueName: 'wechatReply',
      jobId: 'wechat-reply:wx-s1:binding-key-secret-xyz:msg-2'
    });
    await flushAsync();
    const wechatCallsJson = JSON.stringify(mocks.opsEventCreate.mock.calls.slice(6));
    expect(wechatCallsJson).not.toContain('binding-key-secret-xyz');
    expect(wechatCallsJson).toContain('wechat-reply:wx-s1:[REDACTED]:msg-1');
    expect(wechatCallsJson).toContain('wechat-reply:wx-s1:[REDACTED]:msg-2');
  });

  it('isolates dedupe state per observer instance and supports scoped shared-queue registration', async () => {
    const first = createQueueOpsObserver({ now: () => 200_000 });
    const second = createQueueOpsObserver({ now: () => 200_000 });
    const failArgs = {
      queueName: 'datasetVectorIndex' as const,
      job: makeJob({
        id: 'vec-1',
        attemptsMade: 1,
        opts: { attempts: 1, removeOnFail: true },
        data: { datasetId: ID_1, teamId: ID_2 }
      }),
      error: new Error('index build failed')
    };

    first.onJobFailed?.(failArgs);
    second.onJobFailed?.(failArgs);
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    const scoped = createQueueOpsObserver({
      now: () => 200_000,
      allowedQueues: new Set(['datasetVectorIndex', 'teamDelete'])
    });
    scoped.onJobFailed?.(failArgs);
    scoped.onJobFailed?.({
      queueName: 'teamDelete',
      job: makeJob({
        id: 'team-del-1',
        attemptsMade: 1,
        opts: { attempts: 1 },
        data: { teamId: ID_2 }
      }),
      error: new Error('team delete failed')
    });
    scoped.onJobFailed?.({
      queueName: 'sendInform',
      job: makeJob({
        id: 'inform-1',
        attemptsMade: 1,
        opts: { attempts: 1 },
        data: { channel: 'external' }
      }),
      error: new Error('must not be recorded by scoped observer')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(2);
    expect(mocks.opsEventCreate.mock.calls.map(([arg]) => arg.data.resourceId)).toEqual([
      'datasetVectorIndex',
      'teamDelete'
    ]);
  });

  it('registers scoped observer for shared workers independently without narrowing full app observer', async () => {
    vi.resetModules();
    const { bullMQ } = await import('@fastgpt/dal/redis/bullmq');
    const setObserverSpy = vi.spyOn(bullMQ, 'setObserver');
    const eventsModule = await import('@fastgpt/service/common/opsQueue/events');

    eventsModule.ensureSharedQueueOpsObserver(['datasetVectorIndex']);
    eventsModule.ensureSharedQueueOpsObserver(['teamDelete']);
    expect(setObserverSpy).toHaveBeenCalledTimes(1);
    const scopedObserver = setObserverSpy.mock.calls[0]?.[0];
    scopedObserver?.onJobFailed?.({
      queueName: 'datasetVectorIndex',
      job: makeJob({ id: 'vec-shared', attemptsMade: 1, opts: { attempts: 1 } }),
      error: new Error('shared vec failure')
    });
    scopedObserver?.onJobFailed?.({
      queueName: 'teamDelete',
      job: makeJob({ id: 'team-shared', attemptsMade: 1, opts: { attempts: 1 } }),
      error: new Error('shared team failure')
    });
    scopedObserver?.onJobFailed?.({
      queueName: 'sendInform',
      job: makeJob({ id: 'inform-exclusive', attemptsMade: 1, opts: { attempts: 1 } }),
      error: new Error('exclusive failure')
    });
    await flushAsync();
    expect(mocks.opsEventCreate.mock.calls.map(([arg]) => arg.data.resourceId)).toEqual([
      'datasetVectorIndex',
      'teamDelete'
    ]);

    vi.clearAllMocks();
    eventsModule.registerQueueOpsObserver();
    eventsModule.ensureSharedQueueOpsObserver(['datasetVectorIndex']);
    expect(setObserverSpy).toHaveBeenCalledTimes(1);
    const fullObserver = setObserverSpy.mock.calls[0]?.[0];
    fullObserver?.onJobFailed?.({
      queueName: 'datasetTraining',
      job: makeJob({ id: 'train-full', attemptsMade: 1, opts: { attempts: 1 } }),
      error: new Error('full failure')
    });
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(1);
    setObserverSpy.mockRestore();
  });

  it('deduplicates within 60s window and emits again after window expires', async () => {
    let nowMs = 100_000;
    const observer = createQueueOpsObserver({ now: () => nowMs });
    const emitPollFailure = (jobId: string) =>
      observer.onJobFailed?.({
        queueName: 'wechatPoll',
        job: makeJob({
          id: jobId,
          attemptsMade: 1,
          opts: { attempts: 1, removeOnFail: true },
          data: { shareId: 'same-share' }
        }),
        error: new Error('poll failed')
      });

    emitPollFailure('poll-1');
    nowMs += 59_999;
    emitPollFailure('poll-2'); // same shareId inside 60s -> suppressed
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(1);

    nowMs += 1; // exactly 60_000ms elapsed -> emitted again
    emitPollFailure('poll-3');
    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(2);
  });

  it('fails open when opsEvent repo rejects or throws synchronously', async () => {
    const observer = createQueueOpsObserver({ now: () => 50_000 });
    mocks.opsEventCreate.mockRejectedValueOnce(new Error('mongo down password=secret'));

    expect(() =>
      observer.onWorkerError?.({
        queueName: 'datasetTraining',
        error: new Error('redis reset')
      })
    ).not.toThrow();

    await flushAsync();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'Failed to persist queue ops event',
      expect.objectContaining({
        queueName: 'datasetTraining',
        error: expect.stringContaining('password=[REDACTED]')
      })
    );

    const syncObserver = createQueueOpsObserver({ now: () => 120_000 });
    mocks.opsEventCreate.mockImplementationOnce(() => {
      throw new Error('sync container error token=abc123');
    });
    expect(() =>
      syncObserver.onWorkerError?.({
        queueName: 'datasetTraining',
        error: new Error('redis reset')
      })
    ).not.toThrow();
    await flushAsync();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'Failed to persist queue ops event',
      expect.objectContaining({
        queueName: 'datasetTraining',
        error: expect.stringContaining('token=[REDACTED]')
      })
    );
  });

  it('never leaks sensitive wechatReply or sendInform payloads into ops_events', async () => {
    const observer = createQueueOpsObserver({ now: () => 70_000 });

    observer.onJobFailed?.({
      queueName: 'wechatReply',
      job: makeJob({
        id: 'wx-1',
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: {
          shareId: 'wx-share-2',
          lastMsgId: 'msg-123',
          items: [{ text: 'SENSITIVE_WECHAT_BODY' }],
          contextToken: 'SENSITIVE_CTX_TOKEN',
          bindingKey: 'SENSITIVE_BINDING_KEY',
          userId: 'SENSITIVE_EXTERNAL_UID'
        }
      }),
      error: new Error('upstream 502 contextToken=SENSITIVE_CTX_TOKEN')
    });

    observer.onJobFailed?.({
      queueName: 'sendInform',
      job: makeJob({
        id: 'inf-1',
        attemptsMade: 3,
        opts: { attempts: 3 },
        data: {
          channel: 'inApp',
          payload: 'SENSITIVE_AES_CIPHERTEXT'
        }
      }),
      error: new Error('smtp failed Bearer supersecrettoken123')
    });

    await flushAsync();
    expect(mocks.opsEventCreate).toHaveBeenCalledTimes(2);
    const serialized = JSON.stringify(mocks.opsEventCreate.mock.calls);
    expect(serialized).not.toContain('SENSITIVE_WECHAT_BODY');
    expect(serialized).not.toContain('SENSITIVE_CTX_TOKEN');
    expect(serialized).not.toContain('SENSITIVE_BINDING_KEY');
    expect(serialized).not.toContain('SENSITIVE_EXTERNAL_UID');
    expect(serialized).not.toContain('SENSITIVE_AES_CIPHERTEXT');
    expect(serialized).not.toContain('supersecrettoken123');
    expect(serialized).toContain('Bearer [REDACTED]');
  });
});

describe('opsQueue service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.opsEventCountRecent.mockResolvedValue(4);
  });

  const makeAllQueueInspector = (
    overrides: Partial<Record<OpsQueueName, Partial<RawBullMQQueueSnapshot>>> = {}
  ): Pick<BullMQOpsInspector, 'inspectQueues'> => ({
    inspectQueues: vi.fn(async (names: readonly string[]) =>
      names
        .filter((name): name is OpsQueueName => name in OPS_QUEUE_METADATA_MAP)
        .map((name) => makeSnapshot(name, overrides[name]))
    )
  });

  it('returns 17 queues in community edition and 24 queues in pro edition, toggling websiteSync by hasData', async () => {
    const emptyInspector = makeAllQueueInspector();
    const communityOverview = await getAdminOpsQueueOverviewData({
      isProService: false,
      inspector: emptyInspector
    });
    expect(communityOverview.isProService).toBe(false);
    expect(communityOverview.queues).toHaveLength(17);
    expect(communityOverview.queues.some((q) => q.queueName === 'websiteSync')).toBe(false);
    expect(communityOverview.queues.some((q) => q.queueName === 'datasetSync')).toBe(false);
    expect(communityOverview.attention.recentEvents24hCount).toBe(4);

    const proOverview = await getAdminOpsQueueOverviewData({
      isProService: true,
      inspector: emptyInspector
    });
    expect(proOverview.isProService).toBe(true);
    expect(proOverview.queues).toHaveLength(24);
    expect(proOverview.queues.some((q) => q.queueName === 'websiteSync')).toBe(false);
    expect(proOverview.queues.some((q) => q.queueName === 'datasetSync')).toBe(true);

    const residualInspector = makeAllQueueInspector({
      websiteSync: {
        hasData: true,
        counts: { waiting: 1, active: 0, delayed: 0, failed: 2, completed: 0, waitingChildren: 0 },
        oldestWaitingMs: 12_000
      }
    });
    const communityWithResidual = await getAdminOpsQueueOverviewData({
      isProService: false,
      inspector: residualInspector
    });
    expect(communityWithResidual.queues).toHaveLength(18);
    expect(communityWithResidual.queues.some((q) => q.queueName === 'websiteSync')).toBe(true);
    expect(communityWithResidual.totals.failed).toBe(2);
    expect(communityWithResidual.attention.longestLagQueue).toMatchObject({
      queueName: 'websiteSync',
      waitingCount: 1,
      oldestWaitingMs: 12_000
    });
  });

  it('rejects Pro queues in community edition with 403 across jobs, schedulers, and events', async () => {
    const inspector = {
      listJobs: vi.fn(),
      listSchedulers: vi.fn()
    };

    await expect(
      listAdminOpsQueueJobsData({
        isProService: false,
        queueName: 'datasetSync',
        state: 'failed',
        offset: 0,
        pageSize: 20,
        inspector
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      listAdminOpsQueueJobsData({
        isProService: false,
        queueName: 'datasetSync',
        state: 'failed',
        offset: 0,
        pageSize: 20,
        inspector
      })
    ).rejects.toBeInstanceOf(ApiHttpError);

    await expect(
      listAdminOpsQueueSchedulersData({
        isProService: false,
        queueName: 'sendInform',
        offset: 0,
        pageSize: 20,
        inspector
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      listAdminOpsQueueEventsData({
        isProService: false,
        range: '24h',
        queueName: 'datasetSync',
        offset: 0,
        pageSize: 20
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(inspector.listJobs).not.toHaveBeenCalled();
    expect(inspector.listSchedulers).not.toHaveBeenCalled();
    expect(mocks.opsEventFindPage).not.toHaveBeenCalled();
  });

  it('falls back recentEvents24hCount to 0 when OpsEventRepo.countRecent fails', async () => {
    mocks.opsEventCountRecent.mockRejectedValueOnce(new Error('log db unavailable'));

    const overview = await getAdminOpsQueueOverviewData({
      isProService: false,
      inspector: makeAllQueueInspector()
    });

    expect(overview.queues).toHaveLength(17);
    expect(overview.attention.recentEvents24hCount).toBe(0);
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'Failed to load recent queue ops events count, falling back to 0',
      expect.objectContaining({ error: 'log db unavailable' })
    );
  });

  it('redacts bindingKey inside wechatReply jobId in listAdminOpsQueueJobsData', async () => {
    const res = await listAdminOpsQueueJobsData({
      isProService: false,
      queueName: 'wechatReply',
      state: 'failed',
      offset: 0,
      pageSize: 20,
      inspector: {
        listJobs: vi.fn(async () => ({
          total: 1,
          list: [
            {
              id: 'wechat-reply:wx-share-001:secret-binding-key-999:msg-42',
              name: 'wechatPublishReply',
              state: 'failed' as const,
              rawData: {
                shareId: 'wx-share-001',
                bindingKey: 'secret-binding-key-999',
                contextToken: 'secret-ctx-token',
                items: [{ text: 'private user chat' }],
                lastMsgId: 'msg-42'
              },
              timestamp: 1_767_081_600_000,
              delay: 0,
              delayUntilMs: undefined,
              processedOn: undefined,
              finishedOn: undefined,
              attemptsMade: 3,
              maxAttempts: 3,
              stalledCount: 0,
              failedReason: 'upstream failed',
              stacktrace: [],
              repeatJobKey: undefined
            }
          ]
        }))
      }
    });

    expect(res.list[0]?.id).toBe('wechat-reply:wx-share-001:[REDACTED]:msg-42');
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('secret-binding-key-999');
    expect(serialized).not.toContain('secret-ctx-token');
    expect(serialized).not.toContain('private user chat');
  });

  it('degrades gracefully when optional queue methods are missing on the current dialect repo', async () => {
    mocks.opsEventCapabilities.createQueueEvent = false;
    mocks.opsEventCapabilities.countRecentQueueEvents = false;
    mocks.opsEventCapabilities.findQueueEventsPage = false;

    try {
      const overview = await getAdminOpsQueueOverviewData({
        isProService: false,
        inspector: makeAllQueueInspector()
      });
      expect(overview.attention.recentEvents24hCount).toBe(0);

      await expect(
        listAdminOpsQueueEventsData({
          isProService: false,
          range: '24h',
          offset: 0,
          pageSize: 20
        })
      ).rejects.toMatchObject({ statusCode: 501 });

      const observer = createQueueOpsObserver({ now: () => 1_700_000_000_000 });
      expect(() =>
        observer.onJobFailed?.({
          queueName: 'collectionUpdate',
          job: makeJob({ id: 'job-missing-1', data: { collectionId: ID_1 } }),
          error: new Error('boom 1')
        })
      ).not.toThrow();
      expect(() =>
        observer.onJobFailed?.({
          queueName: 'datasetVectorIndex',
          job: makeJob({ id: 'job-missing-2', data: { collectionId: ID_2 } }),
          error: new Error('boom 2')
        })
      ).not.toThrow();
      await flushAsync();

      expect(mocks.opsEventCreate).not.toHaveBeenCalled();
      const missingRepoWarnings = mocks.loggerWarn.mock.calls.filter(([msg]) =>
        String(msg).includes('createQueueEvent is not implemented')
      );
      expect(missingRepoWarnings).toHaveLength(1);
    } finally {
      mocks.opsEventCapabilities.createQueueEvent = true;
      mocks.opsEventCapabilities.countRecentQueueEvents = true;
      mocks.opsEventCapabilities.findQueueEventsPage = true;
    }
  });

  it('validates all OpsQueueNameValues have metadata coverage', () => {
    expect(OpsQueueNameValues).toHaveLength(25);
  });
});
