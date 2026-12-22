import { describe, expect, it, vi } from 'vitest';
import { asRedisLogicalKey, RedisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { AccountCancellationCache } from '@fastgpt/dal/redis/caches/accountCancellation';
import { DailyActiveDedupeCache } from '@fastgpt/dal/redis/caches/dailyActiveDedupe';
import { SystemVersionCache } from '@fastgpt/dal/redis/caches/systemVersion';
import { TeamPointCache } from '@fastgpt/dal/redis/caches/teamPoint';
import { TeamQpmCache } from '@fastgpt/dal/redis/caches/teamQpm';
import { VectorCountCache } from '@fastgpt/dal/redis/caches/vectorCount';
import { WechatQrLoginCache } from '@fastgpt/dal/redis/caches/wechatQrLogin';
import { getWorkflowStopSignalKey } from '@fastgpt/dal/redis/caches/workflowStopSignal';
import { getChatGenerationLeaseKey } from '@fastgpt/dal/redis/lease/chat/chatGenerationLease';
import { StreamResumeCache } from '@fastgpt/dal/redis/lease/chat/streamResume';
import { getQuotaLockKey } from '@fastgpt/dal/redis/lease/quotaLock';
import { SessionTokenCache } from '@fastgpt/dal/redis/session/account/sessionToken';
import { AppDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/appDelete';
import { CollectionUpdateMQService } from '@fastgpt/dal/redis/bullmq/services/collectionUpdate';
import { DatasetDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/datasetDelete';
import {
  DatasetPermissionSyncMQService,
  getDatasetPermissionSyncJobKey
} from '@fastgpt/dal/redis/bullmq/services/datasetPermissionSync';
import { DatasetSyncMQService } from '@fastgpt/dal/redis/bullmq/services/datasetSync';
import { EvaluationMQService } from '@fastgpt/dal/redis/bullmq/services/evaluation';
import { SkillCreateMQService } from '@fastgpt/dal/redis/bullmq/services/skillCreate';
import { SkillDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/skillDelete';
import { TeamDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/teamDelete';
import type { Queue } from '@fastgpt/dal/redis/bullmq';
import { createBinding } from './bullmqTestHelpers';

const TEAM_ID = '65f000000000000000000a01';
const USER_ID = '65f000000000000000000a02';
const TMB_ID = '65f000000000000000000a03';
const APP_ID = '65f000000000000000000a04';
const DATASET_ID = '65f000000000000000000a05';
const COLLECTION_ID = '65f000000000000000000a06';
const SKILL_ID = '65f000000000000000000a07';
const EVAL_ID = '65f000000000000000000a08';

describe('DAL Redis & BullMQ 24-hex entity ID normalization', () => {
  it('normalizes 24-hex IDs across Redis caches, leases, and session prefix scans', async () => {
    const redis = new RedisCacheAdapter({
      getCommandClient: () => {
        throw new Error('Unexpected Redis command');
      }
    });
    const get = vi.spyOn(redis, 'get').mockResolvedValue(null);
    const getOrSet = vi.spyOn(redis, 'getOrSet').mockResolvedValue('v1');
    const getPair = vi.spyOn(redis, 'getPair').mockResolvedValue([null, null]);
    const setIfAbsent = vi.spyOn(redis, 'setIfAbsent').mockResolvedValue(true);
    const evalScript = vi.spyOn(redis, 'evalScript').mockResolvedValue(null);
    const iterateByPrefix = vi
      .spyOn(redis, 'iterateByPrefix')
      .mockImplementation(async function* () {
        yield [asRedisLogicalKey(`session-token:{${USER_ID}:device1}`)];
      });
    const logger = { warn: vi.fn() };

    await new AccountCancellationCache({ redis, logger }).get('team', TEAM_ID.toUpperCase());
    expect(evalScript).toHaveBeenCalledWith(
      expect.objectContaining({ keys: [`account-cancellation:team:${TEAM_ID}`] })
    );

    await new DailyActiveDedupeCache({ redis, logger }).shouldRecord({
      uid: USER_ID.toUpperCase(),
      date: '2026-12-20'
    });
    expect(setIfAbsent).toHaveBeenCalledWith(
      expect.objectContaining({ key: `cache:dailyUserActive:${USER_ID}_2026-12-20` })
    );

    await new SystemVersionCache({ redis }).getOrInitialize({
      key: 'model',
      id: TEAM_ID.toUpperCase()
    });
    expect(getOrSet).toHaveBeenCalledWith(
      expect.objectContaining({ key: `VERSION_KEY:model:${TEAM_ID}` })
    );

    await new TeamPointCache({ redis, logger }).get(TEAM_ID.toUpperCase());
    expect(getPair).toHaveBeenCalledWith({
      first: `cache:team_point_surplus:${TEAM_ID}`,
      second: `cache:team_point_total:${TEAM_ID}`
    });

    await new TeamQpmCache({ redis }).getCachedLimit(TEAM_ID.toUpperCase());
    expect(get).toHaveBeenCalledWith(`cache:team_qpm_limit:${TEAM_ID}`);

    await new VectorCountCache({ redis, logger }).get({
      teamId: TEAM_ID.toUpperCase(),
      datasetId: DATASET_ID.toUpperCase()
    });
    expect(get).toHaveBeenCalledWith(`cache:dataset_vector_count:${TEAM_ID}:${DATASET_ID}`);

    await new WechatQrLoginCache({ redis }).get({
      outLinkId: APP_ID.toUpperCase(),
      tmbId: TMB_ID.toUpperCase(),
      attemptId: 'Attempt-1'
    });
    expect(get).toHaveBeenCalledWith(`cache:publish:wechat:qrcode:${APP_ID}:${TMB_ID}:Attempt-1`);

    expect(
      getWorkflowStopSignalKey({
        sourceType: 'app',
        sourceId: APP_ID.toUpperCase(),
        chatId: 'Chat-1'
      })
    ).toBe(`agent_runtime_stopping:app:${APP_ID}:Chat-1`);
    expect(
      getChatGenerationLeaseKey({
        sourceType: 'app',
        sourceId: APP_ID.toUpperCase(),
        chatId: 'Chat-1'
      })
    ).toBe(`chat:generation:lease:app:${APP_ID}:Chat-1`);
    expect(
      new StreamResumeCache({
        redis,
        logger: { error: vi.fn() },
        streamTtlSeconds: 60,
        postCompleteTtlSeconds: 60,
        ttlTouchIntervalMs: 1000
      }).getKeys({
        teamId: TEAM_ID.toUpperCase(),
        sourceType: 'app',
        sourceId: APP_ID.toUpperCase(),
        chatId: 'Chat-1'
      })
    ).toEqual({
      keyOfStream: `stream:resume:data:${TEAM_ID}:app:${APP_ID}:Chat-1`,
      keyOfUnavailable: `stream:resume:unavailable:${TEAM_ID}:app:${APP_ID}:Chat-1`,
      keyOfActive: `stream:resume:active:${TEAM_ID}:app:${APP_ID}:Chat-1`
    });
    expect(getQuotaLockKey({ scope: 'team', teamId: TEAM_ID.toUpperCase(), resource: 'app' })).toBe(
      `quota:team:${TEAM_ID}:app`
    );

    const sessionIds = await new SessionTokenCache({ redis }).listSessionIdsByUser(
      USER_ID.toUpperCase()
    );
    expect(iterateByPrefix).toHaveBeenCalledWith({ prefix: `session-token:{${USER_ID}` });
    expect(sessionIds).toEqual([`${USER_ID}:device1`]);
  });

  it('normalizes 24-hex IDs across BullMQ jobId, deduplication ID, and payloads', async () => {
    const add = vi.fn().mockResolvedValue(undefined);
    const getJob = vi.fn().mockResolvedValue(undefined);
    const getDeduplicationJobId = vi.fn().mockResolvedValue(null);
    const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    const getJobScheduler = vi.fn().mockResolvedValue(undefined);
    const removeJobScheduler = vi.fn().mockResolvedValue(true);
    const queue = {
      add,
      getJob,
      getDeduplicationJobId,
      upsertJobScheduler,
      getJobScheduler,
      removeJobScheduler
    } as Partial<Queue>;
    const binding = createBinding({ queue });

    await new AppDeleteMQService(binding).addJob({
      teamId: TEAM_ID.toUpperCase(),
      appId: APP_ID.toUpperCase()
    });
    expect(add).toHaveBeenLastCalledWith(
      'delete_app',
      { teamId: TEAM_ID, appId: APP_ID },
      expect.objectContaining({ jobId: `${TEAM_ID}-${APP_ID}` })
    );

    await new CollectionUpdateMQService(binding).pushJob({
      teamId: TEAM_ID.toUpperCase(),
      datasetId: DATASET_ID.toUpperCase(),
      collectionId: COLLECTION_ID.toUpperCase()
    });
    expect(add).toHaveBeenLastCalledWith(
      'updateCollection',
      { teamId: TEAM_ID, datasetId: DATASET_ID, collectionId: COLLECTION_ID },
      expect.objectContaining({ jobId: `collection-update-${COLLECTION_ID}` })
    );

    await new DatasetDeleteMQService(binding).addJob({
      teamId: TEAM_ID.toUpperCase(),
      datasetId: DATASET_ID.toUpperCase()
    });
    expect(add).toHaveBeenLastCalledWith(
      'delete_dataset',
      { teamId: TEAM_ID, datasetId: DATASET_ID },
      expect.objectContaining({ jobId: `${TEAM_ID}-${DATASET_ID}` })
    );

    const permKeyLower = getDatasetPermissionSyncJobKey({
      datasetId: DATASET_ID,
      collectionIds: [COLLECTION_ID]
    });
    const permKeyUpper = getDatasetPermissionSyncJobKey({
      datasetId: DATASET_ID.toUpperCase(),
      collectionIds: [COLLECTION_ID.toUpperCase()]
    });
    expect(permKeyUpper).toBe(permKeyLower);
    await new DatasetPermissionSyncMQService(binding).addJob({
      datasetId: DATASET_ID.toUpperCase(),
      collectionIds: [COLLECTION_ID.toUpperCase()]
    });
    expect(add).toHaveBeenLastCalledWith(
      permKeyLower,
      { datasetId: DATASET_ID, collectionIds: [COLLECTION_ID] },
      { deduplication: { id: permKeyLower } }
    );

    const datasetSync = new DatasetSyncMQService(binding);
    await datasetSync.addJob({ datasetId: DATASET_ID.toUpperCase() });
    expect(add).toHaveBeenLastCalledWith(
      DATASET_ID,
      { datasetId: DATASET_ID },
      { deduplication: { id: DATASET_ID } }
    );
    await datasetSync.getDatasetStatus(DATASET_ID.toUpperCase());
    expect(getDeduplicationJobId).toHaveBeenLastCalledWith(DATASET_ID);
    await datasetSync.getScheduler(DATASET_ID.toUpperCase());
    expect(getJobScheduler).toHaveBeenLastCalledWith(DATASET_ID);
    await datasetSync.removeScheduler(DATASET_ID.toUpperCase());
    expect(removeJobScheduler).toHaveBeenLastCalledWith(DATASET_ID);
    await datasetSync.removeSchedulerByKey(DATASET_ID.toUpperCase());
    expect(removeJobScheduler).toHaveBeenLastCalledWith(DATASET_ID.toUpperCase());

    const evalMq = new EvaluationMQService(binding);
    await evalMq.addJob({ evalId: EVAL_ID.toUpperCase() });
    expect(add).toHaveBeenLastCalledWith(
      EVAL_ID,
      { evalId: EVAL_ID },
      { deduplication: { id: EVAL_ID } }
    );
    await evalMq.isJobActive(EVAL_ID.toUpperCase());
    expect(getDeduplicationJobId).toHaveBeenLastCalledWith(EVAL_ID);

    await new SkillCreateMQService(binding).addJob({
      skillId: SKILL_ID.toUpperCase(),
      teamId: TEAM_ID.toUpperCase(),
      tmbId: TMB_ID.toUpperCase()
    });
    expect(add).toHaveBeenLastCalledWith(
      SKILL_ID,
      { skillId: SKILL_ID, teamId: TEAM_ID, tmbId: TMB_ID },
      { jobId: SKILL_ID }
    );

    await new SkillDeleteMQService(binding).addJob({
      teamId: TEAM_ID.toUpperCase(),
      skillId: SKILL_ID.toUpperCase()
    });
    expect(add).toHaveBeenLastCalledWith(
      'delete_agent_skill',
      { teamId: TEAM_ID, skillId: SKILL_ID },
      expect.objectContaining({ jobId: `${TEAM_ID}-${SKILL_ID}` })
    );

    await new TeamDeleteMQService(binding).addJob({ teamId: TEAM_ID.toUpperCase() });
    expect(add).toHaveBeenLastCalledWith(
      'delete_team',
      { teamId: TEAM_ID },
      expect.objectContaining({ jobId: TEAM_ID })
    );
  });
});
