import { z } from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import { InternalIpAllowlistSchema } from '@fastgpt/global/common/system/internalIpAllowlist';
import { env } from '../env';
import { PythonIsolatedRunner } from '../isolated/python-isolated-runner';
import { ProcessPool } from './process-pool';

const queueIdSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  const queueId = value.trim();
  return queueId || undefined;
}, z.string().max(128).optional());

const taskSchema = z.object({
  code: z
    .string()
    .min(1)
    .max(5 * 1024 * 1024),
  variables: z.record(z.string(), z.any()).default({}),
  queueId: queueIdSchema,
  internalIpAllowlist: InternalIpAllowlistSchema.optional()
});

// 仅已启用 Bearer 认证的主站可随任务下发例外。调度器不持有 token，IPC 必须单独校验任务。
export const executeSchema = env.SANDBOX_TOKEN
  ? taskSchema
  : taskSchema.omit({ internalIpAllowlist: true });

const requestSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('health') }),
  z.object({
    method: strictEnum(['js', 'python'], { reason: '调度 IPC 只允许已知的执行引擎' }),
    task: taskSchema
  })
]);

export const messageSchema = z.object({ id: z.number().int().positive(), request: requestSchema });

export type PoolRequest = z.infer<typeof requestSchema>;

export function createPools() {
  const js = new ProcessPool(env.SANDBOX_POOL_SIZE);
  const python = new PythonIsolatedRunner();
  return {
    ready: Promise.all([js.init(), python.init()]),
    async dispatch(request: PoolRequest) {
      switch (request.method) {
        case 'health':
          return { js: js.stats, python: python.stats };
        case 'js':
          return js.execute(request.task);
        case 'python':
          return python.execute(request.task);
      }
    },
    shutdown: () => Promise.allSettled([js.shutdown(), python.shutdown()])
  };
}

export type PoolResponse = Awaited<ReturnType<ReturnType<typeof createPools>['dispatch']>>;
