import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppDeleteMQService,
  appDeleteMQService
} from '@fastgpt/dal/redis/bullmq/services/appDelete';
import { DatasetDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/datasetDelete';
import {
  DatasetSyncMQService,
  datasetSyncMQService
} from '@fastgpt/dal/redis/bullmq/services/datasetSync';
import { CollectionUpdateMQService } from '@fastgpt/dal/redis/bullmq/services/collectionUpdate';
import { S3FileDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/s3FileDelete';
import { SkillDeleteMQService } from '@fastgpt/dal/redis/bullmq/services/skillDelete';
import { createBinding, createLogger } from './bullmqTestHelpers';

describe('BullMQ business services', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the default MQ singleton lazy until a queue operation is needed', () => {
    expect(appDeleteMQService).toBeInstanceOf(AppDeleteMQService);
    expect(datasetSyncMQService).toBeInstanceOf(DatasetSyncMQService);
  });

  it('allows queue binding injection while keeping queue contracts in the service class', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue({ id: 'job-1' }),
      getJob: vi.fn().mockResolvedValue(null)
    };
    const binding = createBinding({ queue });
    const service = new AppDeleteMQService(binding);
    const data = { teamId: 'team-1', appId: 'app-1' };

    await expect(service.addJob(data)).resolves.toEqual({ id: 'job-1' });
    expect(binding.getQueue).toHaveBeenCalledWith('appDelete', {
      defaultJobOptions: {
        attempts: 10,
        backoff: {
          type: 'exponential',
          delay: 5000
        },
        removeOnComplete: true,
        removeOnFail: { count: 10000 }
      }
    });
    expect(queue.add).toHaveBeenCalledWith('delete_app', data, {
      jobId: 'team-1-app-1',
      delay: 1000
    });
    expect(queue.getJob).toHaveBeenCalledWith('team-1-app-1');
  });

  it('uses the scheduler offset despite queue creation latency and detects a missing job', async () => {
    const queue = {
      getJobScheduler: vi.fn().mockResolvedValue({ next: 86400000 }),
      getJob: vi.fn().mockResolvedValueOnce({
        timestamp: 86400012,
        opts: { delay: 3600000, repeat: { offset: 3600000 } }
      })
    };
    const service = new DatasetSyncMQService(createBinding({ queue }));
    await expect(service.getScheduledTime('dataset')).resolves.toEqual(new Date(90000000));
    expect(queue.getJob).toHaveBeenCalledWith('repeat:dataset:86400000');
    await expect(service.getScheduledTime('dataset')).resolves.toBeUndefined();
  });

  it('distinguishes active periodic syncs from manual and unrelated jobs during backfill', async () => {
    const queue = {
      getActive: vi
        .fn()
        .mockResolvedValue([{ data: { datasetId: 'manual' } }, { repeatJobKey: 'daily' }])
    };
    const service = new DatasetSyncMQService(createBinding({ queue }));
    await expect(service.hasActiveSchedule('manual')).resolves.toBe(false);
    await expect(service.hasActiveSchedule('daily')).resolves.toBe(true);
  });

  it('uses failed-job recovery for Dataset deletion jobs', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue({ id: 'job-2' }),
      getJob: vi.fn().mockResolvedValue(null)
    };
    const binding = createBinding({ queue });
    const service = new DatasetDeleteMQService(binding);
    const data = { teamId: 'team-1', datasetId: 'dataset-1' };

    await expect(service.addJob(data)).resolves.toEqual({ id: 'job-2' });

    expect(queue.getJob).toHaveBeenCalledWith('team-1-dataset-1');
    expect(queue.add).toHaveBeenCalledWith('delete_dataset', data, {
      jobId: 'team-1-dataset-1',
      delay: 1000
    });
  });

  it('configures collection update retries and removes terminal jobs before requeueing', async () => {
    const terminalJob = {
      getState: vi.fn().mockResolvedValue('failed'),
      remove: vi.fn().mockResolvedValue(undefined)
    };
    const queue = {
      add: vi.fn().mockResolvedValue({ id: 'job-2' }),
      getJob: vi.fn().mockResolvedValue(terminalJob)
    };
    const binding = createBinding({ queue });
    const service = new CollectionUpdateMQService(binding);
    const data = { teamId: 'team-1', datasetId: 'dataset-1', collectionId: 'collection-1' };

    await expect(service.pushJob(data)).resolves.toBeUndefined();

    expect(binding.getQueue).toHaveBeenCalledWith('collectionUpdate', {
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnFail: true
      }
    });
    expect(queue.getJob).toHaveBeenCalledWith('collection-update-collection-1');
    expect(terminalJob.remove).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledWith('updateCollection', data, {
      jobId: 'collection-update-collection-1',
      delay: 5000
    });
  });

  it('forces terminal failure cleanup on the collection update worker', () => {
    const worker = { name: 'collectionUpdate' };
    const binding = createBinding({ worker });
    const service = new CollectionUpdateMQService(binding);
    const processor = vi.fn();

    expect(service.getWorker(processor)).toBe(worker);
    expect(binding.getWorker).toHaveBeenCalledWith('collectionUpdate', processor, {
      concurrency: 3,
      removeOnComplete: { count: 0 },
      removeOnFail: { count: 0 }
    });
  });

  it('uses failed-job recovery for Skill deletion jobs', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue({ id: 'job-skill-delete' }),
      getJob: vi.fn().mockResolvedValue(null)
    };
    const binding = createBinding({ queue });
    const service = new SkillDeleteMQService(binding);
    const data = { teamId: 'team-1', skillId: 'skill-1' };

    await expect(service.addJob(data)).resolves.toEqual({ id: 'job-skill-delete' });

    expect(queue.getJob).toHaveBeenCalledWith('team-1-skill-1');
    expect(queue.add).toHaveBeenCalledWith('delete_agent_skill', data, {
      jobId: 'team-1-skill-1',
      delay: 1000
    });
  });

  it('rethrows collection update enqueue failures after logging', async () => {
    const error = new Error('queue unavailable');
    const queue = {
      add: vi.fn().mockRejectedValue(error),
      getJob: vi.fn().mockResolvedValue(null)
    };
    const logger = createLogger();
    const binding = createBinding({ queue, logger });
    const service = new CollectionUpdateMQService(binding);

    await expect(
      service.pushJob({ teamId: 'team-1', datasetId: 'dataset-1', collectionId: 'collection-1' })
    ).rejects.toBe(error);
    expect(logger.error).toHaveBeenCalledWith('Failed to push collection update job', {
      collectionId: 'collection-1',
      error
    });
  });

  it('treats a concurrent active duplicate as an idempotent enqueue success', async () => {
    const terminalJob = {
      getState: vi.fn().mockResolvedValue('failed'),
      remove: vi.fn().mockResolvedValue(undefined)
    };
    const activeJob = {
      getState: vi.fn().mockResolvedValue('delayed'),
      remove: vi.fn()
    };
    const queue = {
      add: vi.fn().mockRejectedValue(new Error('Job already exists')),
      getJob: vi.fn().mockResolvedValueOnce(terminalJob).mockResolvedValueOnce(activeJob)
    };
    const logger = createLogger();
    const binding = createBinding({ queue, logger });
    const service = new CollectionUpdateMQService(binding);

    await expect(
      service.pushJob({ teamId: 'team-1', datasetId: 'dataset-1', collectionId: 'collection-1' })
    ).resolves.toBeUndefined();
    expect(activeJob.remove).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith('Collection update job already queued', {
      collectionId: 'collection-1',
      state: 'delayed'
    });
  });

  it('deduplicates S3 deletes by bucket and TTL record, including independent jobs for the same prefix', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue({ id: 'job-3' }),
      getJob: vi.fn().mockResolvedValue(null)
    };
    const service = new S3FileDeleteMQService(createBinding({ queue }));
    const jobs = [
      { bucketName: 'bucket-a', key: 'folder/a:b.txt', ttlId: '1' },
      { bucketName: 'bucket-a', keys: ['k1', 'k2'], ttlId: '2' },
      { bucketName: 'bucket-a', prefix: 'folder/a:b/', ttlId: '3' },
      { bucketName: 'bucket-a', prefix: 'folder/a:b/', ttlId: '4' }
    ];

    for (const job of jobs) {
      await service.addJob(job);
      expect(queue.add).toHaveBeenLastCalledWith(
        'delete-s3-files',
        job,
        expect.objectContaining({ jobId: `s3-ttl-bucket-a|${job.ttlId}` })
      );
    }
    queue.getJob.mockResolvedValue({ getState: async () => 'active' });
    await service.addJob(jobs[0]);
    expect(queue.add).toHaveBeenCalledTimes(jobs.length);
  });
});
