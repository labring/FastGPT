import { createEntityId, toUniqueEntityIds } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import { clampQueryLimit } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  DEFAULT_RECENT_APP_RECORD_LIMIT,
  MAX_RECENT_APP_RECORD_LIMIT,
  RecentAppRecordReadSchema,
  UpsertAppRecordWriteSchema,
  type AppRecordRepository,
  type RecentAppRecordDTO,
  type UpsertAppRecordWriteInput
} from '../repo.type';
import { AppRecordTableName, type AppRecordDatabase } from './table';

/** AppRecord 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAppRecordRepository
  extends OceanBaseRepositoryBase<
    AppRecordDatabase,
    typeof AppRecordTableName,
    typeof RecentAppRecordReadSchema
  >
  implements AppRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppRecordTableName,
      readSchema: RecentAppRecordReadSchema,
      runtime
    });
  }

  async upsertUsage({
    data,
    tx
  }: {
    data: UpsertAppRecordWriteInput;
    tx?: DbSession;
  }): Promise<void> {
    const _executor = this.db(tx);
    const parsed = UpsertAppRecordWriteSchema.parse(data);
    const lastUsedTime = parsed.lastUsedTime ?? new Date();

    // 依赖 UNIQUE KEY (tmb_id, app_id) 执行原子 INSERT ... ON DUPLICATE KEY UPDATE，保留首次插入时的 _id。
    await this.upsertRow({
      values: {
        _id: createEntityId(),
        tmb_id: parsed.tmbId,
        team_id: parsed.teamId,
        app_id: parsed.appId,
        last_used_time: lastUsedTime
      },
      update: {
        team_id: parsed.teamId,
        last_used_time: lastUsedTime
      },
      tx
    });
  }

  async findRecentByMember({
    tmbId,
    limit,
    tx,
    useReadReplica
  }: {
    tmbId: string;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<RecentAppRecordDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    if (normalizedTmbId === null) {
      return [];
    }

    const normalizedLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_RECENT_APP_RECORD_LIMIT,
      maxLimit: MAX_RECENT_APP_RECORD_LIMIT
    });

    const rows = await executor
      .selectFrom(AppRecordTableName)
      .select('app_id')
      .where('tmb_id', '=', normalizedTmbId)
      // 对齐联合索引 fg_app_records_tmb_last (tmb_id, last_used_time, _id)，以 _id DESC 作为同值确定性决胜副键，NULL 时间排在末尾。
      .orderBy('last_used_time', 'desc')
      .orderBy('_id', 'desc')
      .limit(normalizedLimit)
      .execute();

    return this.parseList(
      rows.map((row) => ({ appId: row.app_id })),
      RecentAppRecordReadSchema
    );
  }

  async countByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.readDb({ tx });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const validAppIds = toUniqueEntityIds(appIds);
    if (normalizedTeamId === null || validAppIds.length === 0) {
      return 0;
    }

    let total = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      const row = await executor
        .selectFrom(AppRecordTableName)
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('team_id', '=', normalizedTeamId)
        .where('app_id', 'in', chunk)
        .executeTakeFirstOrThrow();
      total += Number(row.count);
    }

    return total;
  }

  async deleteByMemberAndApp({
    tmbId,
    appId,
    tx
  }: {
    tmbId: string;
    appId: string;
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTmbId = this.tryNormalizeId(tmbId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTmbId === null || normalizedAppId === null) {
      return 0;
    }

    const result = await executor
      .deleteFrom(AppRecordTableName)
      .where('tmb_id', '=', normalizedTmbId)
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }

  async deleteByTeamAndAppIds({
    teamId,
    appIds,
    tx
  }: {
    teamId: string;
    appIds: readonly string[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedTeamId === null) {
      return 0;
    }

    const validAppIds = toUniqueEntityIds(appIds);
    if (validAppIds.length === 0) {
      return 0;
    }

    let totalDeleted = 0;
    for (const chunk of this.chunkBatch(validAppIds)) {
      // 无论是否携带外层 tx 均走有界 LIMIT 分批删除，避免热门应用在高命中率下让 SeekDB 退化为 TABLE FULL SCAN。
      totalDeleted += await this.deleteInBoundedBatches({
        executeBatch: (limit) =>
          executor
            .deleteFrom(AppRecordTableName)
            .where('team_id', '=', normalizedTeamId)
            .where('app_id', 'in', chunk)
            .limit(limit)
            .executeTakeFirst()
      });
    }

    return totalDeleted;
  }
}
