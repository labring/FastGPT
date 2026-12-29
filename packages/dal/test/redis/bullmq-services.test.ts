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
import { ModelDeprecationMQService } from '@fastgpt/dal/redis/bullmq/services/modelDeprecation';
import { createBinding, createLogger, getWrappedProcessor } from './bullmqTestHelpers';

describe('BullMQ business services', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the default MQ singleton lazy until a queue operation is needed', () => {
    expect(appDeleteMQService).toBeInstanceOf(AppDeleteMQService);
    expect(datasetSyncMQService).toBeInstanceOf(DatasetSyncMQService);
  });

  it('deduplicates scheduled deprecation by model, action and date and validates the serialized payload', async () => {
    const queue = {
      getJob: vi.fn().mockResolvedValue(null),
      add: vi.fn(),
      remove: vi.fn()
    };
    const binding = createBinding({ queue });
    const service = new ModelDeprecationMQService(binding);
    const modelId = '68ad85a7463006c963799a07';
    const plannedDeprecationAt = new Date('2027-01-31T00:00:00+08:00');
    const task = { modelId, plannedDeprecationAt };
    const data = { modelId, plannedDeprecationAt: plannedDeprecationAt.toISOString() };
    const warn = `modelDeprecation:${modelId}:warn:${plannedDeprecationAt.getTime()}`;
    const disable = `modelDeprecation:${modelId}:disable:${plannedDeprecationAt.getTime()}`;
    const now = vi.spyOn(Date, 'now').mockReturnValue(plannedDeprecationAt.getTime() - 1000);
    try {
      await service.addJob({ ...task, action: 'disable' }, plannedDeprecationAt.getTime());
      await service.addJob({ ...task, action: 'warn' }, plannedDeprecationAt.getTime() - 2000);
      queue.getJob.mockResolvedValueOnce({ getState: async () => 'delayed' });
      await service.addJob({ ...task, action: 'disable' }, plannedDeprecationAt.getTime());
    } finally {
      now.mockRestore();
    }
    expect(queue.add.mock.calls).toEqual([
      ['modelDeprecation', { ...data, action: 'disable' }, { jobId: disable, delay: 1000 }],
      ['modelDeprecation', { ...data, action: 'warn' }, { jobId: warn, delay: 0 }]
    ]);
    await service.cancelJobs(task);
    expect(queue.remove).toHaveBeenCalledWith(warn);
    expect(queue.remove).toHaveBeenCalledWith(disable);

    const process = vi.fn();
    service.getWorker(process);
    const run = getWrappedProcessor<{ data: typeof data & { action: string } }>(binding);
    await run({ data: { ...data, action: 'warn' } });
    expect(() => run({ data: { ...data, action: 'unknown' } })).toThrow();
    expect(() =>
      run({ data: { ...data, action: 'warn', plannedDeprecationAt: 'invalid' } })
    ).toThrow();
    expect(process).toHaveBeenCalledExactlyOnceWith({ ...task, action: 'warn' });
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

  it('keeps older pending repeat slots during backoff without blocking the next slot or manual jobs', async () => {
    const queue = {
      getJob: vi.fn(),
      getRanges: vi
        .fn()
        .mockResolvedValue([
          '123',
          'repeat:daily:86400000',
          'repeat:daily:172800000',
          'repeat:future:172800000'
        ])
    };
    const service = new DatasetSyncMQService(createBinding({ queue }));
    const next = new Date(172800005);
    expect(
      await service.getPendingScheduleIds(
        new Map([
          ['daily', next],
          ['future', next],
          ['manual', undefined]
        ])
      )
    ).toEqual(new Set(['daily']));
    expect(queue.getRanges).toHaveBeenCalledWith(
      expect.arrayContaining(['active', 'wait', 'delayed']),
      0,
      99,
      true
    );
    expect(queue.getJob).not.toHaveBeenCalled();
  });

  it('batches scheduler and job reads, preserving slots across missing jobs and per-job errors', async () => {
    const failure = new Error('unavailable');
    const opts = JSON.stringify({ repeat: { offset: 3600000 } });
    const pipeline = {
      zscore: vi.fn(),
      hget: vi.fn(),
      exec: vi
        .fn()
        .mockResolvedValueOnce([
          [null, '86400000'],
          [null, null],
          [null, '86400000'],
          [null, '86400000']
        ])
        .mockResolvedValueOnce([
          [failure, null],
          [null, null],
          [null, opts]
        ])
        .mockResolvedValueOnce([[null, '86400000']])
        .mockResolvedValueOnce([[null, opts]])
    };
    const client = { pipeline: () => pipeline, zrange: vi.fn().mockResolvedValue(['a', 'c', 'd']) };
    const queue = {
      client: Promise.resolve(client),
      keys: { repeat: 'schedules' },
      toKey: (key: string) => key,
      getJob: vi.fn(),
      getJobSchedulersCount: vi.fn().mockResolvedValue(3)
    };
    const service = new DatasetSyncMQService(createBinding({ queue }));
    await expect(service.getScheduledTimes(['a', 'b', 'c', 'd'])).resolves.toEqual([
      { status: 'rejected', reason: failure },
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: new Date(90000000) }
    ]);
    expect(pipeline.exec).toHaveBeenCalledTimes(2);
    expect(pipeline.hget.mock.calls.map(([key]) => key)).toEqual([
      'repeat:a:86400000',
      'repeat:c:86400000',
      'repeat:d:86400000'
    ]);
    expect(queue.getJob).not.toHaveBeenCalled();
    await expect(service.getScheduledTime('d')).resolves.toEqual(new Date(90000000));
    expect(await Array.fromAsync(service.iterateSchedulerIds())).toEqual([['a', 'c', 'd']]);
    expect(client.zrange).toHaveBeenCalledWith('schedules', 0, 2);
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
