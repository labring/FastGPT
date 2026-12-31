import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Call } from '@test/utils/request';
import type { RepoToken } from '@fastgpt/dal/db/container';
import { CommonErrEnum } from '@fastgpt/global/common/error/code/common';
import { ERROR_ENUM } from '@fastgpt/global/common/error/errorCode';
import {
  OPS_QUEUE_METADATA_MAP,
  type OpsQueueName
} from '@fastgpt/global/common/opsQueue/constants';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import { ApiHttpError } from '@fastgpt/service/common/http/apiError';
import type { RawAdminOpsQueueJobItem } from '@fastgpt/service/common/opsQueue/service';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';

const mocks = vi.hoisted(() => ({
  authSystemAdmin: vi.fn(),
  env: { PRO_URL: undefined as string | undefined },
  inspectQueues: vi.fn(),
  listJobs: vi.fn(),
  listSchedulers: vi.fn(),
  opsEventCountRecent: vi.fn(),
  opsEventFindPage: vi.fn(),
  opsEventCapabilities: {
    countRecentQueueEvents: true,
    findQueueEventsPage: true
  },
  datasetListNamesByIds: vi.fn(),
  collectionListNamesByIds: vi.fn(),
  outLinkListNamesByShareIdsAndType: vi.fn(),
  evaluationListNamesByIds: vi.fn(),
  getTeamNameMap: vi.fn(),
  getAppNameAndDeletedMap: vi.fn(),
  getSkillNameAndDeletedMap: vi.fn(),
  getUsernameMap: vi.fn(),
  loggerWarn: vi.fn()
}));

vi.mock('@fastgpt/service/support/permission/user/auth', () => ({
  authSystemAdmin: mocks.authSystemAdmin
}));
vi.mock('@fastgpt/service/env', () => ({
  serviceEnv: mocks.env
}));
vi.mock('@fastgpt/dal/redis/bullmq/ops/inspector', () => ({
  bullMQOpsInspector: {
    inspectQueues: mocks.inspectQueues,
    listJobs: mocks.listJobs,
    listSchedulers: mocks.listSchedulers
  }
}));
vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: <TRepo extends object>(token: RepoToken<TRepo>) => {
      switch (token.name) {
        case 'OpsEventRepository':
          return {
            ...(mocks.opsEventCapabilities.countRecentQueueEvents
              ? { countRecentQueueEvents: mocks.opsEventCountRecent }
              : {}),
            ...(mocks.opsEventCapabilities.findQueueEventsPage
              ? { findQueueEventsPage: mocks.opsEventFindPage }
              : {})
          };
        case 'DatasetRepository':
          return { listNamesByIds: mocks.datasetListNamesByIds };
        case 'DatasetCollectionRepository':
          return { listNamesByIds: mocks.collectionListNamesByIds };
        case 'OutLinkRepository':
          return { listNamesByShareIdsAndType: mocks.outLinkListNamesByShareIdsAndType };
        case 'EvaluationRepository':
          return { listNamesByIds: mocks.evaluationListNamesByIds };
        default:
          throw new Error(`Unexpected repo token in test: ${token.name}`);
      }
    }
  };
});
vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getTeamNameMap: mocks.getTeamNameMap
}));
vi.mock('@fastgpt/service/core/app/controller', () => ({
  getAppNameAndDeletedMap: mocks.getAppNameAndDeletedMap
}));
vi.mock('@fastgpt/service/core/ai/skill/manage/query', () => ({
  getSkillNameAndDeletedMap: mocks.getSkillNameAndDeletedMap
}));
vi.mock('@fastgpt/service/support/user/controller', () => ({
  getUsernameMap: mocks.getUsernameMap
}));
vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      warn: mocks.loggerWarn,
      error: vi.fn()
    })
  };
});

import overviewHandler from '@/pages/api/admin/ops/queue/overview';
import jobsHandler from '@/pages/api/admin/ops/queue/jobs';
import schedulersHandler from '@/pages/api/admin/ops/queue/schedulers';
import eventsHandler from '@/pages/api/admin/ops/queue/events';
import {
  enrichAdminOpsQueueEvents,
  enrichAdminOpsQueueJobs,
  enrichAdminOpsQueueSchedulers
} from '@/service/admin/queueOps';

const TEAM_ID = '68ad85a7463006c963799a01';
const DATASET_ID = '68ad85a7463006c963799a02';
const COLLECTION_ID = '68ad85a7463006c963799a03';
const APP_ID = '68ad85a7463006c963799a04';
const SKILL_ID = '68ad85a7463006c963799a05';
const USER_ID = '68ad85a7463006c963799a06';
const EVAL_ID = '68ad85a7463006c963799a07';
const MISSING_ID = '68ad85a7463006c963799a99';

const queueRoutes = [
  ['GET /overview', overviewHandler, () => mocks.inspectQueues],
  ['GET /jobs', jobsHandler, () => mocks.listJobs],
  ['GET /schedulers', schedulersHandler, () => mocks.listSchedulers],
  ['GET /events', eventsHandler, () => mocks.opsEventFindPage]
] as const;

describe('Admin Ops Queue API routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.env.PRO_URL = undefined;
    mocks.authSystemAdmin.mockResolvedValue({ userId: 'root' });
    mocks.opsEventCountRecent.mockResolvedValue(0);
    mocks.opsEventFindPage.mockResolvedValue({ total: 0, list: [], summaryByCategory: [] });
    mocks.inspectQueues.mockImplementation(async (names: OpsQueueName[]) =>
      names
        .filter((name) => name in OPS_QUEUE_METADATA_MAP)
        .map((queueName) => ({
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
          hasData: false
        }))
    );
    mocks.listJobs.mockResolvedValue({ total: 0, list: [] });
    mocks.listSchedulers.mockResolvedValue({ total: 0, list: [] });
    mocks.datasetListNamesByIds.mockResolvedValue([]);
    mocks.collectionListNamesByIds.mockResolvedValue([]);
    mocks.outLinkListNamesByShareIdsAndType.mockResolvedValue([]);
    mocks.evaluationListNamesByIds.mockResolvedValue([]);
    mocks.getTeamNameMap.mockResolvedValue(new Map());
    mocks.getAppNameAndDeletedMap.mockResolvedValue(new Map());
    mocks.getSkillNameAndDeletedMap.mockResolvedValue(new Map());
    mocks.getUsernameMap.mockResolvedValue(new Map());
  });

  it.each(queueRoutes)(
    '%s rejects non-GET requests and unauthorized non-root callers',
    async (_name, handler, getBackendMock) => {
      const wrongMethodRes = await Call(handler, { method: 'POST' });
      expect(wrongMethodRes).toMatchObject({ code: 500, error: CommonErrEnum.invalidParams });
      expect(mocks.authSystemAdmin).not.toHaveBeenCalled();

      mocks.authSystemAdmin.mockRejectedValueOnce(ERROR_ENUM.unAuthorization);
      const unauthRes = await Call(handler, {
        method: 'GET',
        query: { queueName: 'datasetTraining', state: 'failed' }
      });
      expect(unauthRes).toMatchObject({ code: 500, error: ERROR_ENUM.unAuthorization });
      expect(getBackendMock()).not.toHaveBeenCalled();
    }
  );

  it('rejects pageSize > 50 with 400 validation error on jobs and schedulers', async () => {
    const jobsRes = await Call(jobsHandler, {
      method: 'GET',
      query: { queueName: 'datasetTraining', state: 'failed', pageSize: 51 }
    });
    expect(jobsRes.error).toBeInstanceOf(ApiRequestInputParseError);
    expect((jobsRes.error as ApiRequestInputParseError).context).toEqual({ inputSource: 'query' });
    expect(
      (jobsRes.error as ApiRequestInputParseError).cause.issues.some((issue) =>
        issue.path.includes('pageSize')
      )
    ).toBe(true);
    expect(mocks.listJobs).not.toHaveBeenCalled();

    const schedulersRes = await Call(schedulersHandler, {
      method: 'GET',
      query: { queueName: 'datasetTraining', pageSize: 51 }
    });
    expect(schedulersRes.error).toBeInstanceOf(ApiRequestInputParseError);
    expect((schedulersRes.error as ApiRequestInputParseError).context).toEqual({
      inputSource: 'query'
    });
    expect(
      (schedulersRes.error as ApiRequestInputParseError).cause.issues.some((issue) =>
        issue.path.includes('pageSize')
      )
    ).toBe(true);
    expect(mocks.listSchedulers).not.toHaveBeenCalled();
  });

  it('rejects Pro queue datasetSync with 403 in community edition across jobs, schedulers, and events', async () => {
    mocks.env.PRO_URL = undefined;

    const jobsRes = await Call(jobsHandler, {
      method: 'GET',
      query: { queueName: 'datasetSync', state: 'failed' }
    });
    expect(jobsRes.error).toBeInstanceOf(ApiHttpError);
    expect((jobsRes.error as ApiHttpError).statusCode).toBe(403);
    expect(mocks.listJobs).not.toHaveBeenCalled();

    const schedulersRes = await Call(schedulersHandler, {
      method: 'GET',
      query: { queueName: 'datasetSync' }
    });
    expect(schedulersRes.error).toBeInstanceOf(ApiHttpError);
    expect((schedulersRes.error as ApiHttpError).statusCode).toBe(403);
    expect(mocks.listSchedulers).not.toHaveBeenCalled();

    const eventsRes = await Call(eventsHandler, {
      method: 'GET',
      query: { queueName: 'datasetSync' }
    });
    expect(eventsRes.error).toBeInstanceOf(ApiHttpError);
    expect((eventsRes.error as ApiHttpError).statusCode).toBe(403);
    expect(mocks.opsEventFindPage).not.toHaveBeenCalled();
  });

  it('serves overview, jobs, schedulers, and events end-to-end with redaction and edition gating', async () => {
    mocks.env.PRO_URL = 'https://pro.example.com';
    mocks.opsEventCountRecent.mockResolvedValueOnce(7);

    const overviewRes = await Call(overviewHandler, { method: 'GET' });
    expect(overviewRes.code).toBe(200);
    expect(overviewRes.data?.isProService).toBe(true);
    expect(overviewRes.data?.queues).toHaveLength(24);
    expect(overviewRes.data?.attention.recentEvents24hCount).toBe(7);

    mocks.listJobs.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          id: 'wx-job-1',
          name: 'wechatReply',
          state: 'failed',
          rawData: {
            shareId: 'wx-share-1',
            lastMsgId: 'msg-1',
            items: [{ text: 'SECRET_MESSAGE_BODY' }],
            contextToken: 'SECRET_CONTEXT_TOKEN'
          },
          timestamp: 1_767_081_600_000,
          delay: 0,
          delayUntilMs: undefined,
          processedOn: 1_767_081_601_000,
          finishedOn: 1_767_081_602_000,
          attemptsMade: 3,
          maxAttempts: 3,
          stalledCount: 0,
          failedReason: 'upstream failed Bearer secret_jwt_token_1234',
          stacktrace: ['at sendReply (token=abc123)'],
          repeatJobKey: undefined
        }
      ]
    });
    mocks.outLinkListNamesByShareIdsAndType.mockResolvedValueOnce([
      { shareId: 'wx-share-1', name: '客服微信号' }
    ]);

    const jobsRes = await Call(jobsHandler, {
      method: 'GET',
      query: { queueName: 'wechatReply', state: 'failed', pageNum: 1, pageSize: 20 }
    });
    expect(jobsRes.code).toBe(200);
    expect(mocks.outLinkListNamesByShareIdsAndType).toHaveBeenCalledWith({
      shareIds: ['wx-share-1'],
      type: PublishChannelEnum.wechat,
      useReadReplica: true
    });
    const jobsJson = JSON.stringify(jobsRes.data);
    expect(jobsJson).not.toContain('SECRET_MESSAGE_BODY');
    expect(jobsJson).not.toContain('SECRET_CONTEXT_TOKEN');
    expect(jobsJson).not.toContain('secret_jwt_token_1234');
    expect(jobsJson).not.toContain('abc123');
    expect(jobsRes.data?.list[0].refs).toEqual([
      { type: 'outlink', id: 'wx-share-1', name: '客服微信号', deleted: false }
    ]);

    mocks.listSchedulers.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          key: 'sched-1',
          name: 'sync-dataset',
          nextRunMs: 1_767_168_000_000,
          pattern: '0 2 * * *',
          everyMs: undefined,
          tz: 'Asia/Shanghai',
          iterationCount: 5,
          limit: undefined,
          endDateMs: undefined,
          rawData: { datasetId: DATASET_ID }
        }
      ]
    });
    mocks.datasetListNamesByIds.mockResolvedValueOnce([{ _id: DATASET_ID, name: '产品知识库' }]);

    const schedulersRes = await Call(schedulersHandler, {
      method: 'GET',
      query: { queueName: 'datasetSync', pageNum: 1, pageSize: 10 }
    });
    expect(schedulersRes.code).toBe(200);
    expect(schedulersRes.data?.list[0].refs).toEqual([
      { type: 'dataset', id: DATASET_ID, name: '产品知识库', deleted: false }
    ]);

    mocks.opsEventFindPage.mockResolvedValueOnce({
      total: 1,
      list: [
        {
          _id: '68ad85a7463006c963799b01',
          schemaVersion: 1,
          domain: 'queue',
          createdAt: new Date('2026-12-30T07:55:12.000Z'),
          expireAt: new Date('2027-01-06T07:55:12.000Z'),
          level: 'error',
          operation: 'job_failed',
          category: 'job_transient_failed',
          resourceType: 'queue',
          resourceId: 'collectionUpdate',
          sourceType: 'collection',
          sourceId: COLLECTION_ID,
          teamId: TEAM_ID,
          userId: USER_ID,
          message: 'update timeout',
          detail: { jobId: 'cu-1', attemptsMade: 1, maxAttempts: 3, removeOnFail: true }
        }
      ],
      summaryByCategory: [{ category: 'job_transient_failed', count: 1 }]
    });
    mocks.collectionListNamesByIds.mockResolvedValueOnce([
      { _id: COLLECTION_ID, name: '说明书.pdf' }
    ]);
    mocks.getTeamNameMap.mockResolvedValueOnce(new Map([[TEAM_ID, '核心研发团队']]));
    mocks.getUsernameMap.mockResolvedValueOnce(new Map([[USER_ID, 'alice']]));

    const eventsRes = await Call(eventsHandler, {
      method: 'GET',
      query: { range: '24h', queueName: 'collectionUpdate', pageNum: 1, pageSize: 20 }
    });
    expect(eventsRes.code).toBe(200);
    expect(eventsRes.data?.summaryByCategory).toEqual([
      { category: 'job_transient_failed', count: 1 }
    ]);
    expect(eventsRes.data?.list[0]).toMatchObject({
      sourceName: '说明书.pdf',
      sourceDeleted: false,
      teamName: '核心研发团队',
      userName: 'alice'
    });
  });

  it('enrichAdminOpsQueueJobs degrades deleted resources, invalid IDs, and single lookup failures gracefully', async () => {
    mocks.getTeamNameMap.mockResolvedValueOnce(new Map([[TEAM_ID, 'Core Team']]));
    // Simulate dataset batch lookup outage -> fail-open (name: null, deleted: false)
    mocks.datasetListNamesByIds.mockRejectedValueOnce(new Error('replica offline password=secret'));
    // Collection missing valid ID -> deleted: true
    mocks.collectionListNamesByIds.mockResolvedValueOnce([]);
    // App soft-deleted
    mocks.getAppNameAndDeletedMap.mockResolvedValueOnce(
      new Map([[APP_ID, { name: 'Old App', deleted: true }]])
    );
    // Skill alive
    mocks.getSkillNameAndDeletedMap.mockResolvedValueOnce(
      new Map([[SKILL_ID, { name: 'SQL Skill', deleted: false }]])
    );
    mocks.getUsernameMap.mockResolvedValueOnce(new Map([[USER_ID, 'bob']]));
    // Evaluation batch lookup fails -> fail-open (name: null, deleted: false)
    mocks.evaluationListNamesByIds.mockRejectedValueOnce(new Error('eval lookup timeout'));
    // OutLink missing -> deleted: true
    mocks.outLinkListNamesByShareIdsAndType.mockResolvedValueOnce([]);

    const rawJobs: RawAdminOpsQueueJobItem[] = [
      {
        id: 'job-enrich-1',
        name: 'mixed',
        state: 'failed',
        attemptsMade: 1,
        maxAttempts: 3,
        stalledCount: 0,
        delayMs: 0,
        stacktrace: [],
        meta: [],
        refs: [
          { type: 'team', id: TEAM_ID.toUpperCase() },
          { type: 'dataset', id: DATASET_ID },
          { type: 'collection', id: MISSING_ID },
          { type: 'collection', id: 'not-valid-24-hex' },
          { type: 'app', id: APP_ID },
          { type: 'skill', id: SKILL_ID },
          { type: 'user', id: USER_ID },
          { type: 'evaluation', id: EVAL_ID },
          { type: 'outlink', id: 'deleted-wx-share' },
          { type: 'workflow', id: 'run-123' },
          { type: 'sandbox', id: 'sbx-123' },
          { type: 'inform', id: 'external' }
        ]
      }
    ];

    const [enriched] = await enrichAdminOpsQueueJobs(rawJobs);
    expect(enriched.refs).toEqual([
      { type: 'team', id: TEAM_ID.toUpperCase(), name: 'Core Team', deleted: false },
      { type: 'dataset', id: DATASET_ID, name: null, deleted: false },
      { type: 'collection', id: MISSING_ID, name: null, deleted: true },
      { type: 'collection', id: 'not-valid-24-hex', name: null, deleted: false },
      { type: 'app', id: APP_ID, name: 'Old App', deleted: true },
      { type: 'skill', id: SKILL_ID, name: 'SQL Skill', deleted: false },
      { type: 'user', id: USER_ID, name: 'bob', deleted: false },
      { type: 'evaluation', id: EVAL_ID, name: null, deleted: false },
      { type: 'outlink', id: 'deleted-wx-share', name: null, deleted: true },
      { type: 'workflow', id: 'run-123', name: null, deleted: false },
      { type: 'sandbox', id: 'sbx-123', name: null, deleted: false },
      { type: 'inform', id: 'external', name: null, deleted: false }
    ]);
    expect(mocks.datasetListNamesByIds).toHaveBeenCalledWith({
      ids: [DATASET_ID],
      useReadReplica: true
    });
    expect(mocks.collectionListNamesByIds).toHaveBeenCalledWith({
      ids: [MISSING_ID],
      useReadReplica: true
    });
    expect(mocks.evaluationListNamesByIds).toHaveBeenCalledWith({
      ids: [EVAL_ID],
      useReadReplica: true
    });
    expect(mocks.loggerWarn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.loggerWarn.mock.calls)).not.toContain('secret');

    // Empty inputs short-circuit without DB calls
    vi.clearAllMocks();
    await expect(enrichAdminOpsQueueJobs([])).resolves.toEqual([]);
    await expect(enrichAdminOpsQueueSchedulers([])).resolves.toEqual([]);
    await expect(enrichAdminOpsQueueEvents([])).resolves.toEqual([]);
    expect(mocks.getTeamNameMap).not.toHaveBeenCalled();
  });

  it('returns overview count 0 and events 501 when optional queue repo methods are absent (distinct from 500 on repo error)', async () => {
    mocks.opsEventCapabilities.countRecentQueueEvents = false;
    mocks.opsEventCapabilities.findQueueEventsPage = false;

    try {
      const overviewRes = await Call(overviewHandler, { method: 'GET', query: {} });
      expect(overviewRes.code).toBe(200);
      expect(
        (overviewRes.data as { attention: { recentEvents24hCount: number } }).attention
          .recentEvents24hCount
      ).toBe(0);

      const eventsRes = await Call(eventsHandler, {
        method: 'GET',
        query: { range: '24h', pageNum: 1, pageSize: 20 }
      });
      expect(eventsRes.error).toBeInstanceOf(ApiHttpError);
      expect((eventsRes.error as ApiHttpError).statusCode).toBe(501);
      expect(mocks.opsEventFindPage).not.toHaveBeenCalled();
    } finally {
      mocks.opsEventCapabilities.countRecentQueueEvents = true;
      mocks.opsEventCapabilities.findQueueEventsPage = true;
    }

    mocks.opsEventFindPage.mockRejectedValueOnce(new Error('mongo connection reset'));
    const failedEventsRes = await Call(eventsHandler, {
      method: 'GET',
      query: { range: '24h', pageNum: 1, pageSize: 20 }
    });
    expect(failedEventsRes.code).toBe(500);
    expect(failedEventsRes.error).not.toBeInstanceOf(ApiHttpError);
    expect((failedEventsRes.error as Error).message).toContain('mongo connection reset');
  });
});
