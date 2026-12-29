import { mongo, type ClientSession, type Connection } from 'mongoose';
import {
  buildSafeDbErrorLogFields,
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  isDbTransactionOutcomeUnknownError
} from '../errors';
import { getDbLogger } from '../runtime';
import { unwrapNativeDbSession } from '../transaction';
import type { DbDatasource, DbSession, DbTransactionRunner } from '../types';
import { collectMongoErrorChain } from './errors';

export type MongoTxOpts = { session?: ClientSession };

export type MongoReadOpts = {
  session?: ClientSession;
  readPreference?: 'primary' | 'secondaryPreferred';
  readConcern?: { level: 'local' };
};

/** 仅在显式启用副本读且非会话路径时附带 `readConcern: { level: 'local' }`，保留其它仓储与事务内读关注级别。 */
export const withLocalReplicaReadOpts = (
  readOpts: MongoReadOpts,
  useReadReplica?: boolean
): MongoReadOpts =>
  useReadReplica === true && readOpts.session === undefined
    ? { ...readOpts, readConcern: { level: 'local' } }
    : readOpts;

export type MongoSessionStarter = {
  startSession: () => Promise<ClientSession>;
};

/** 通过 `hello: 1` 读取指定 Mongoose 连接所在 MongoDB 服务端权威时钟（`localTime`）。 */
export const readMongoServerTime = async (connection: Connection): Promise<Date> => {
  const database = connection.db;
  if (database === undefined) {
    throw new Error('MongoDB is not connected');
  }

  const { localTime } = await database.command({ hello: 1 });
  if (!(localTime instanceof Date) || Number.isNaN(localTime.getTime())) {
    throw new Error('MongoDB hello response does not contain valid localTime');
  }

  return localTime;
};

/** 解包绑定在 `DbSession` 上的原生 Mongoose `ClientSession`（仅限 Mongo 仓储及事务桥接层调用）。 */
export const unwrapMongoSession = (
  tx?: DbSession,
  datasource?: DbDatasource
): ClientSession | undefined =>
  unwrapNativeDbSession<ClientSession>(tx, {
    dialect: 'mongo',
    ...(datasource !== undefined ? { datasource } : {})
  });

const hasMongoTimeoutSignal = (node: object): boolean =>
  ('name' in node && node.name === 'MongoOperationTimeoutError') ||
  ('code' in node && node.code === 50) ||
  ('codeName' in node && node.codeName === 'MaxTimeMSExpired');

const isMongoTimeoutError = (error: unknown): boolean =>
  collectMongoErrorChain(error).some(
    (node) =>
      hasMongoTimeoutSignal(node) ||
      ('writeConcernError' in node &&
        typeof node.writeConcernError === 'object' &&
        node.writeConcernError !== null &&
        hasMongoTimeoutSignal(node.writeConcernError))
  );

/** 串行释放会话。清理失败不能覆盖已确认的提交结果、原始错误或提交结果未知状态。 */
const endMongoSession = async (session: ClientSession): Promise<void> => {
  try {
    await session.endSession();
  } catch (error) {
    getDbLogger().warn('Failed to end MongoDB session', buildSafeDbErrorLogFields(error));
  }
};

type MongoTransactionOptions = NonNullable<Parameters<ClientSession['startTransaction']>[0]>;

/**
 * 驱动 6.22 / 7.8 起忽略 timeoutMS。用 Core API 在每次重试和提交前检查同一截止时间。
 * 对外超时后仍由原任务串行回滚、结束会话，避免并发操作 session 或让迟到的写入落到事务外。
 */
const runWithDeadline = async <T>({
  session,
  execute,
  options,
  timeoutMs
}: {
  session: ClientSession;
  execute: (session: ClientSession) => Promise<T>;
  options: MongoTransactionOptions;
  timeoutMs: number;
}): Promise<T> => {
  const deadline = performance.now() + timeoutMs;
  let committing = false;
  let expired = false;
  const timeoutError = () => {
    const error = new mongo.MongoOperationTimeoutError('MongoDB transaction deadline exceeded');
    return committing ? new DbTransactionOutcomeUnknownError(error) : error;
  };
  const checkDeadline = () => {
    if (expired || performance.now() >= deadline) throw timeoutError();
  };

  const run = async (): Promise<T> => {
    while (true) {
      checkDeadline();
      session.startTransaction(options);
      let result: T;
      try {
        result = await execute(session);
        checkDeadline();
      } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        if (
          error instanceof mongo.MongoError &&
          error.hasErrorLabel('TransientTransactionError') &&
          !isDbTransactionOutcomeUnknownError(error)
        ) {
          continue;
        }
        throw error;
      }

      // 提交结果不明确时只重试同一次提交。只有明确可重放的瞬态失败才能重新执行业务。
      committing = true;
      while (true) {
        try {
          await session.commitTransaction();
          return result;
        } catch (error) {
          if (isMongoTimeoutError(error)) throw new DbTransactionOutcomeUnknownError(error);
          if (
            error instanceof mongo.MongoError &&
            error.hasErrorLabel('UnknownTransactionCommitResult')
          ) {
            checkDeadline();
            continue;
          }
          if (isDbTransactionOutcomeUnknownError(error)) {
            throw new DbTransactionOutcomeUnknownError(error);
          }
          if (
            error instanceof mongo.MongoError &&
            error.hasErrorLabel('TransientTransactionError')
          ) {
            committing = false;
            break;
          }
          throw error;
        }
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // 超过 Node 定时器上限的预算分段等待，避免溢出后立即触发。
    const schedule = () => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining > 0) {
        timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
        return;
      }
      expired = true;
      reject(timeoutError());
    };
    schedule();
  });
  const work = run().finally(() => {
    clearTimeout(timer);
    return endMongoSession(session);
  });
  return Promise.race([work, timeout]);
};

/** 构建基于 Mongoose 连接的 `DbTransactionRunner`，供 `mongo/runtime.ts` 与启动入口注入 `configureDbRuntime`。 */
export const createMongoTransactionRunner = ({
  getMainClient,
  getLogClient
}: {
  getMainClient: () => MongoSessionStarter;
  getLogClient?: () => MongoSessionStarter | undefined;
}): DbTransactionRunner => {
  return async ({
    datasource,
    timeoutMs,
    timeoutScope = 'transaction',
    readConsistency,
    writeDurability,
    execute
  }) => {
    const client = datasource === 'main' ? getMainClient() : getLogClient?.();
    if (client === undefined) {
      throw new DbConfigurationError('Separate log Mongo client is not configured');
    }

    const options: MongoTransactionOptions = {
      maxCommitTimeMS: Math.ceil(timeoutMs),
      readPreference: 'primary',
      ...(readConsistency === 'snapshot' ? { readConcern: { level: 'snapshot' } } : {}),
      ...(writeDurability === 'majority' ? { writeConcern: { w: 'majority' } } : {})
    };

    const session = await client.startSession();
    if (timeoutScope === 'transaction') {
      return runWithDeadline({ session, execute, options, timeoutMs });
    }

    // 兼容原 mongoSessionRun，仅限制提交，继续由驱动处理事务重试。
    let executeCompleted = false;
    try {
      return await session.withTransaction(async () => {
        executeCompleted = false;
        const result = await execute(session);
        executeCompleted = true;
        return result;
      }, options);
    } catch (error) {
      if (
        executeCompleted &&
        (isDbTransactionOutcomeUnknownError(error) || isMongoTimeoutError(error))
      ) {
        throw error instanceof DbTransactionOutcomeUnknownError
          ? error
          : new DbTransactionOutcomeUnknownError(error);
      }
      throw error;
    } finally {
      await endMongoSession(session);
    }
  };
};
