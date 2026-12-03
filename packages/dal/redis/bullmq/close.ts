import { runWithTimeout } from '../runtime/timeout';
import type { RedisRuntimeLogger } from '../types';
import type { BullMQDisconnectable } from './types';

const isBullMQDisconnectable = (value: unknown): value is BullMQDisconnectable =>
  typeof value === 'object' &&
  value !== null &&
  'disconnect' in value &&
  typeof value.disconnect === 'function';

/** 从 BullMQ Queue / Worker 实例读取可强制断开的底层连接属性。 */
export const getDisconnectableConnection = (
  target: object,
  key: 'connection' | 'blockingConnection' = 'connection'
): BullMQDisconnectable | undefined => {
  const conn: unknown = Reflect.get(target, key);
  return isBullMQDisconnectable(conn) ? conn : undefined;
};

export const closeWithTimeout = ({
  operation,
  resource,
  timeoutMs
}: {
  operation: () => Promise<void>;
  resource: string;
  timeoutMs: number;
}) =>
  runWithTimeout({
    operation: Promise.resolve().then(operation),
    timeoutMs,
    timeoutMessage: `${resource} close timed out`
  });

/** BullMQ close 超时后断开指定连接；强制断开失败只记录日志，不阻塞其他资源关闭。 */
export const forceDisconnect = ({
  name,
  resource,
  disconnect,
  logger
}: {
  name: string;
  resource: string;
  disconnect: () => Promise<void> | void;
  logger: RedisRuntimeLogger;
}) => {
  try {
    void Promise.resolve(disconnect()).catch((error) => {
      logger.warn(`BullMQ ${resource} forced disconnect failed`, { name, error });
    });
  } catch (error) {
    logger.warn(`BullMQ ${resource} forced disconnect failed`, { name, error });
  }
};
