import { vi } from 'vitest';
import { BullMQBinding, type Job, type Queue, type Worker } from '@fastgpt/dal/redis/bullmq';
import type { RedisRuntimeLogger } from '@fastgpt/dal/redis/runtime';

export type QueueStub = Partial<
  Pick<
    Queue,
    | 'add'
    | 'getJob'
    | 'getActive'
    | 'getWaiting'
    | 'getDelayed'
    | 'getFailed'
    | 'getFailedCount'
    | 'getRanges'
  >
>;
export type WorkerStub = Partial<Pick<Worker, 'name'>>;

export const createLogger = () => ({
  info: vi.fn<RedisRuntimeLogger['info']>(),
  warn: vi.fn<RedisRuntimeLogger['warn']>(),
  error: vi.fn<RedisRuntimeLogger['error']>()
});

export const createBinding = ({
  queue = {},
  worker = {},
  logger = createLogger()
}: {
  queue?: QueueStub;
  worker?: WorkerStub;
  logger?: RedisRuntimeLogger;
} = {}) => {
  const binding = new BullMQBinding();
  const getQueueSpy = vi.spyOn(binding, 'getQueue').mockReturnValue(queue as Queue);
  const getWorkerSpy = vi.spyOn(binding, 'getWorker').mockReturnValue(worker as Worker);
  const getLoggerSpy = vi.spyOn(binding, 'getLogger').mockReturnValue(logger);
  return Object.assign(binding, { logger, getQueueSpy, getWorkerSpy, getLoggerSpy });
};

/** 取出 getWorker 收到的包装后 processor；调用方必须显式指定任务夹具类型 `TJob`。 */
export const getWrappedProcessor = <TJob extends Partial<Job<any, any, any>> = never>(
  binding: ReturnType<typeof createBinding>
) => {
  const processor = binding.getWorkerSpy.mock.calls[0]?.[1];
  if (typeof processor !== 'function') {
    throw new Error('Expected getWorker to be called with a processor function');
  }
  return (job: TJob, token?: string) => processor(job as Job, token);
};
