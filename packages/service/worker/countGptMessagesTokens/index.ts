import { parentPort } from 'node:worker_threads';
import { createWorkerTaskErrorPayload } from '../utils/error';
import { getWorkerLogger, runWithWorkerLogger } from '../utils/logger';
import { createTokenCountTask } from './task';
import type { CountGptMessagesTokensWorkerPayload } from './protocol';

const logger = getWorkerLogger();
const countTokens = createTokenCountTask();

/** 单条消息和批量计数共用线程内编码器，按输入顺序返回计数和本次任务的统计。 */
parentPort?.on(
  'message',
  ({ id, ...payload }: CountGptMessagesTokensWorkerPayload & { id: string }) => {
    return runWithWorkerLogger({ taskId: id, parentPort }, async () => {
      try {
        const data = await countTokens(payload);
        parentPort?.postMessage({ id, type: 'success', data });
      } catch (error) {
        logger.error('Token count worker failed', { error });
        parentPort?.postMessage({
          id,
          type: 'error',
          ...createWorkerTaskErrorPayload(error, {
            data: error instanceof Error ? error.message : String(error)
          })
        });
      }
    });
  }
);
