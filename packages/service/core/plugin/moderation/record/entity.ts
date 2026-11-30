import type { FindModerationRecordsPageFilter } from '@fastgpt/dal/db/repos/moderationRecord/repo.type';
import type { DbSession } from '@fastgpt/dal/db/types';
import type { ModerationRecordType } from '@fastgpt/global/core/plugin/moderation/type';
import type { ClientSession } from '../../../../common/mongo';
import { bridgeClientSessionToDbSession } from '../../../../common/mongo/sessionRun';
import { moderationRecordService } from './service';

export type RecordModerationEventParams = Omit<ModerationRecordType, '_id' | 'createTime'>;

export type ModerationRecordSessionOrTx = DbSession | ClientSession;

export type FindModerationRecordsQuery = FindModerationRecordsPageFilter & {
  offset?: number;
  limit?: number;
  tx?: DbSession;
  session?: ClientSession;
  useReadReplica?: boolean;
};

const isDbSession = (value: unknown): value is DbSession => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'dialect' in value &&
    (value.dialect === 'mongo' || value.dialect === 'oceanbase') &&
    'datasource' in value &&
    (value.datasource === 'main' || value.datasource === 'log') &&
    'afterCommit' in value &&
    typeof value.afterCommit === 'function'
  );
};

const resolveModerationRecordTx = (
  sessionOrTx?: ModerationRecordSessionOrTx
): DbSession | undefined => {
  if (sessionOrTx === undefined || sessionOrTx === null) {
    return undefined;
  }
  if (isDbSession(sessionOrTx)) {
    return sessionOrTx;
  }
  return bridgeClientSessionToDbSession(sessionOrTx, 'main');
};

/**
 * 插入单条内容审查审计记录
 */
export const createModerationRecord = async (
  params: RecordModerationEventParams,
  sessionOrTx?: ModerationRecordSessionOrTx
): Promise<ModerationRecordType> => {
  return moderationRecordService.createRecord({
    data: params,
    tx: resolveModerationRecordTx(sessionOrTx)
  });
};

/**
 * 异步静默记录审查事件
 *
 * 采用静默落库原则，内部捕获所有持久化异常并通过 logger 告警，绝不中断或抛出异常影响业务链路。
 */
export const recordModerationEvent = async (
  params: RecordModerationEventParams,
  sessionOrTx?: ModerationRecordSessionOrTx
): Promise<void> => {
  return moderationRecordService.recordEventSilently({
    data: params,
    // 会话桥接（如误传 log 数据源 ClientSession）必须留在静默边界内部执行，保证永不向外抛错。
    resolveTx: sessionOrTx !== undefined ? () => resolveModerationRecordTx(sessionOrTx) : undefined
  });
};

/**
 * 查询内容审查记录列表（支持过滤与分页，按时间倒序）
 */
export const findModerationRecords = async ({
  tx,
  session,
  ...query
}: FindModerationRecordsQuery = {}): Promise<{
  total: number;
  list: ModerationRecordType[];
}> => {
  return moderationRecordService.findRecords({
    ...query,
    tx: tx ?? bridgeClientSessionToDbSession(session, 'main')
  });
};
