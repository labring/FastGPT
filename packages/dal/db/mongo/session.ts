import type { ClientSession, Connection } from 'mongoose';
import {
  DbConfigurationError,
  DbTransactionOutcomeUnknownError,
  isDbTransactionOutcomeUnknownError
} from '../errors';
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

const CSOT_GET_MORE_GUARDED_SYMBOL = Symbol.for('@fastgpt/dal/mongo-csot-getmore-guarded');

/**
 * 规避 mongodb@6.20.0 在 `session.withTransaction({ timeoutMS })` CSOT 模式下的上游缺陷：
 * `AbstractCursor.cursorInit` 仅按 `cursorOptions.timeoutMS` 设置 `omitMaxTimeMS`，导致事务内超过 101 条
 * 触发 `getMore` 的查询被注入 `maxTimeMS` 并被 MongoDB 服务端以
 * "cannot set maxTimeMS on getMore command for a non-awaitData cursor" 拒绝。
 * 仅对当前会话的 `timeoutContext` 实例跳过非 awaitData `getMore` 命令的 `maxTimeMS` 注入，
 * 完整保留 CSOT 剩余预算对全部读写、`socketTimeout` 与提交重试的约束。
 */
const guardCsotGetMoreOnTimeoutContext = (timeoutContext: unknown): void => {
  if (timeoutContext === null || typeof timeoutContext !== 'object') {
    return;
  }
  if (
    CSOT_GET_MORE_GUARDED_SYMBOL in timeoutContext &&
    timeoutContext[CSOT_GET_MORE_GUARDED_SYMBOL] === true
  ) {
    return;
  }
  if (!('addMaxTimeMSToCommand' in timeoutContext)) {
    return;
  }
  const origAddMaxTimeMS = timeoutContext.addMaxTimeMSToCommand;
  if (typeof origAddMaxTimeMS !== 'function') {
    return;
  }
  Object.defineProperty(timeoutContext, 'addMaxTimeMSToCommand', {
    configurable: true,
    writable: true,
    value: function (this: unknown, command: unknown, options: unknown): void {
      if (
        command !== null &&
        typeof command === 'object' &&
        'getMore' in command &&
        command.getMore !== undefined
      ) {
        return;
      }
      Reflect.apply(origAddMaxTimeMS, this, [command, options]);
    }
  });
  Object.defineProperty(timeoutContext, CSOT_GET_MORE_GUARDED_SYMBOL, {
    configurable: true,
    writable: true,
    value: true
  });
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

    // `'commit'` 仅向 Mongo 事务下发 `maxCommitTimeMS`（沿用原 `mongoSessionRun` 仅限提交语义），
    // `'transaction'`（默认）使用 CSOT `timeoutMS` 约束整笔事务预算。两者互斥透传。
    const txOptions: NonNullable<Parameters<ClientSession['withTransaction']>[1]> = {
      ...(timeoutScope === 'commit' ? { maxCommitTimeMS: timeoutMs } : { timeoutMS: timeoutMs }),
      readPreference: 'primary',
      ...(readConsistency === 'snapshot' ? { readConcern: { level: 'snapshot' } } : {}),
      ...(writeDurability === 'majority' ? { writeConcern: { w: 'majority' } } : {})
    };

    const session = await client.startSession();
    try {
      let txResult!: Awaited<ReturnType<typeof execute>>;
      let executeCompleted = false;
      try {
        await session.withTransaction(async () => {
          if ('timeoutContext' in session) {
            guardCsotGetMoreOnTimeoutContext(session.timeoutContext);
          }
          executeCompleted = false;
          txResult = await execute(session);
          executeCompleted = true;
        }, txOptions);
      } catch (error) {
        // 业务回调已执行完毕并在 commitTransaction 阶段超时时，服务端提交结果不可判定，
        // 强制归一化为 DbTransactionOutcomeUnknownError 以禁止外层盲目重放。
        if (
          executeCompleted &&
          (isDbTransactionOutcomeUnknownError(error) || isMongoTimeoutError(error))
        ) {
          throw error instanceof DbTransactionOutcomeUnknownError
            ? error
            : new DbTransactionOutcomeUnknownError(error);
        }
        throw error;
      }
      return txResult;
    } finally {
      await session.endSession();
    }
  };
};
