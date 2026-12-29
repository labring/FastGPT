import { z } from 'zod';
import { createSender } from './pool/ipc';
import { createPools, requestSchema } from './pool/runtime';
import { getErrText } from './utils';
import { configureLogger } from './utils/logger';

if (!process.send) throw new Error('Sandbox scheduler requires IPC');
await configureLogger();
const pools = createPools();
const send = createSender((data, done) => process.send!(data, done));
const messageSchema = z.strictObject({ id: z.number().int().positive(), request: requestSchema });

async function shutdown(code: number) {
  await pools.shutdown();
  process.exit(code);
}

process.once('disconnect', () => void shutdown(0));
process.once('SIGTERM', () => void shutdown(0));
process.once('SIGINT', () => void shutdown(0));
if (!process.connected) await shutdown(0);

// 调度器只接受固定的任务和健康查询，不接受进程、命令、文件路径等启动参数。
process.on('message', async (raw) => {
  const parsed = messageSchema.safeParse(raw);
  if (!parsed.success) return shutdown(1);
  const { id, request } = parsed.data;
  const result = await pools.dispatch(request).catch((err) => ({
    success: false,
    message: getErrText(err)
  }));
  await send({ id, result }).catch(() => shutdown(1));
});

try {
  await pools.ready;
  await send({ ready: true });
} catch (err) {
  console.error('Failed to init process pool:', getErrText(err));
  await shutdown(1);
}
