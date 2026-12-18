import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { OceanBaseRepositoryBase } from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  AppLogKeysRecordReadSchema,
  UpsertAppLogKeysWriteSchema,
  type AppLogKeysRecordDTO,
  type AppLogKeysRepository,
  type UpsertAppLogKeysWriteInput
} from '../repo.type';
import { AppLogKeysTableName, type AppLogKeysDatabase } from './table';

/** AppLogKeys 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseAppLogKeysRepository
  extends OceanBaseRepositoryBase<
    AppLogKeysDatabase,
    typeof AppLogKeysTableName,
    typeof AppLogKeysRecordReadSchema
  >
  implements AppLogKeysRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: AppLogKeysTableName,
      readSchema: AppLogKeysRecordReadSchema,
      runtime
    });
  }

  async findByTeamAndApp({
    teamId,
    appId,
    tx,
    useReadReplica
  }: {
    teamId: string;
    appId: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<AppLogKeysRecordDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedTeamId = this.tryNormalizeId(teamId);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedTeamId === null || normalizedAppId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(AppLogKeysTableName)
      .select(['team_id', 'app_id', 'log_keys'])
      .where('team_id', '=', normalizedTeamId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    let rawLogKeys: unknown = row.log_keys;
    if (typeof row.log_keys === 'string') {
      try {
        rawLogKeys = JSON.parse(row.log_keys);
      } catch {
        rawLogKeys = row.log_keys;
      }
    }

    return this.parseNullable({
      teamId: row.team_id,
      appId: row.app_id,
      logKeys: rawLogKeys
    });
  }

  async upsert({ data, tx }: { data: UpsertAppLogKeysWriteInput; tx?: DbSession }): Promise<void> {
    const _executor = this.db(tx);
    const parsed = UpsertAppLogKeysWriteSchema.parse(data);
    const serializedLogKeys = JSON.stringify(parsed.logKeys);

    // 依赖 UNIQUE KEY (team_id, app_id) 执行原子 INSERT ... ON DUPLICATE KEY UPDATE。
    await this.upsertRow({
      values: {
        _id: createEntityId(),
        team_id: parsed.teamId,
        app_id: parsed.appId,
        log_keys: serializedLogKeys
      },
      update: {
        log_keys: serializedLogKeys
      },
      tx
    });
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) {
      return 0;
    }

    const result = await executor
      .deleteFrom(AppLogKeysTableName)
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();

    return Number(result.numDeletedRows ?? 0n);
  }
}
