import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { nextRunAt } from '@fastgpt/global/core/app/scheduledTask/schedule';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseTinyIntBoolean,
  sqlOceanBaseJson,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  ScheduledTaskRecordReadSchema,
  ScheduledTaskVersionWriteSchema,
  type ScheduledTaskRecordDTO,
  type ScheduledTaskRepository,
  type ScheduledTaskVersionWriteInput
} from '../repo.type';
import { ScheduledTaskTableName, type ScheduledTaskDatabase } from './table';

const DEFAULT_DUE_LIMIT = 100;
const LIST_LIMIT = 200;

type ScheduledTaskSelectRow = {
  _id: string;
  app_id: string;
  team_id: string;
  client_id: string | null;
  name: string;
  enabled: number;
  rule_json: unknown;
  version_id: string;
  is_published: number;
  global_variables_json: unknown;
  preset_text: string;
  files_json: unknown;
  next_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

/** ScheduledTask 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseScheduledTaskRepository
  extends OceanBaseRepositoryBase<
    ScheduledTaskDatabase,
    typeof ScheduledTaskTableName,
    typeof ScheduledTaskRecordReadSchema
  >
  implements ScheduledTaskRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ScheduledTaskTableName,
      readSchema: ScheduledTaskRecordReadSchema,
      runtime
    });
  }

  private mapRow(row: ScheduledTaskSelectRow) {
    return {
      _id: row._id,
      appId: row.app_id,
      teamId: row.team_id,
      clientId: row.client_id ?? undefined,
      name: row.name,
      // TINYINT(1) 列按 0/1 归一为布尔；其余取值原样交给读 Schema 校验（非法行被隔离跳过）。
      enabled: parseOceanBaseTinyIntBoolean(row.enabled),
      rule: parseOceanBaseJsonColumn(row.rule_json),
      versionId: row.version_id,
      isPublished: parseOceanBaseTinyIntBoolean(row.is_published),
      globalVariables: parseOceanBaseJsonColumn(row.global_variables_json),
      presetText: row.preset_text,
      files: parseOceanBaseJsonColumn(row.files_json),
      nextRunAt: row.next_run_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  async listByAppId({
    appId,
    versionId,
    tx,
    useReadReplica
  }: {
    appId: string;
    versionId?: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ScheduledTaskRecordDTO[]> {
    // 先解析执行器：事务句柄非法（跨方言 / 跨数据源 / 已销毁）必须 fail-closed 抛配置异常，
    // 不能被「ID 非法直接返回空结果」的短路吞掉。
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) return [];
    let query = executor
      .selectFrom(ScheduledTaskTableName)
      .selectAll()
      .where('app_id', '=', normalizedAppId);
    if (versionId !== undefined) {
      query = query.where('version_id', '=', versionId);
    }
    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('_id', 'asc')
      .limit(LIST_LIMIT)
      .execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async countByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const executor = this.readDb({ tx });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) return 0;
    const row = await executor
      .selectFrom(ScheduledTaskTableName)
      .select((eb) => eb.fn.countAll<string>().as('cnt'))
      .where('app_id', '=', normalizedAppId)
      .executeTakeFirst();
    return Number(row?.cnt ?? 0);
  }

  async getById({
    appId,
    id,
    tx
  }: {
    appId: string;
    id: string;
    tx?: DbSession;
  }): Promise<ScheduledTaskRecordDTO | null> {
    const executor = this.readDb({ tx });
    const normalizedAppId = this.tryNormalizeId(appId);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedAppId === null || normalizedId === null) return null;
    const row = await executor
      .selectFrom(ScheduledTaskTableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .where('app_id', '=', normalizedAppId)
      .limit(1)
      .executeTakeFirst();
    return row ? this.parseNullable(this.mapRow(row)) : null;
  }

  async replaceByVersion({
    appId,
    teamId,
    versionId,
    tasks,
    tx
  }: {
    appId: string;
    teamId: string;
    versionId: string;
    tasks: ScheduledTaskVersionWriteInput[];
    tx?: DbSession;
  }): Promise<number> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    const normalizedTeamId = this.tryNormalizeId(teamId);
    if (normalizedAppId === null || normalizedTeamId === null) return 0;

    const now = new Date();
    const parsedTasks = tasks.map((task) => ScheduledTaskVersionWriteSchema.parse(task));

    await executor
      .deleteFrom(ScheduledTaskTableName)
      .where('app_id', '=', normalizedAppId)
      .where('version_id', '=', versionId)
      .executeTakeFirst();

    if (parsedTasks.length === 0) return 0;

    await executor
      .insertInto(ScheduledTaskTableName)
      .values(
        parsedTasks.map((parsed) => ({
          _id: createEntityId(),
          app_id: normalizedAppId,
          team_id: normalizedTeamId,
          // 自由文本列按 UTF-8 字节绑定，规避会话 NO_BACKSLASH_ESCAPES 下反斜杠翻倍导致的写入改值。
          client_id: sqlOceanBaseUtf8Bin(parsed.id),
          name: sqlOceanBaseUtf8Bin(parsed.name),
          enabled: parsed.enabled ? 1 : 0,
          rule_json: sqlOceanBaseJson(parsed.rule),
          version_id: versionId,
          is_published: 0,
          global_variables_json: sqlOceanBaseJson(parsed.globalVariables),
          preset_text: sqlOceanBaseUtf8Bin(parsed.presetText),
          files_json: sqlOceanBaseJson(parsed.files),
          next_run_at: null,
          created_at: now,
          updated_at: now
        }))
      )
      .executeTakeFirst();
    return parsedTasks.length;
  }

  async cloneVersion({
    appId,
    fromVersionId,
    toVersionId,
    tx
  }: {
    appId: string;
    fromVersionId: string;
    toVersionId: string;
    tx?: DbSession;
  }): Promise<number> {
    const source = await this.listByAppId({ appId, versionId: fromVersionId, tx });
    if (source.length === 0) return 0;
    await this.replaceByVersion({
      appId,
      teamId: String(source[0]!.teamId),
      versionId: toVersionId,
      tasks: source.map((row) => ({
        id: row.clientId,
        name: row.name,
        enabled: row.enabled,
        rule: row.rule,
        globalVariables: row.globalVariables,
        presetText: row.presetText,
        files: row.files
      })),
      tx
    });
    return source.length;
  }

  async markVersionPublished({
    appId,
    versionId,
    now,
    tx
  }: {
    appId: string;
    versionId: string;
    now: Date;
    tx?: DbSession;
  }): Promise<void> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) return;

    // 该应用所有非目标版本的行一律退回未发布并清空调度时间。
    await executor
      .updateTable(ScheduledTaskTableName)
      .set({ is_published: 0, next_run_at: null, updated_at: now })
      .where('app_id', '=', normalizedAppId)
      .where('version_id', '!=', versionId)
      .executeTakeFirst();

    // 目标版本启用行置为已发布并按规则计算下次执行时间；停用行保持未发布。
    const rows = await this.listByAppId({ appId, versionId, tx });
    for (const row of rows) {
      // 发布前已对启用任务做完整校验；此处兜底：规则无法解析时不抛错，仅不安排下次执行。
      let next: Date | null = null;
      if (row.enabled) {
        try {
          next = nextRunAt(row.rule, { from: now });
        } catch {
          next = null;
        }
      }
      // 启用即保持发布语义；没有下次执行时间（如已过期的一次性任务）只是不会被调度。
      const isPublished = row.enabled;
      await executor
        .updateTable(ScheduledTaskTableName)
        .set({
          is_published: isPublished ? 1 : 0,
          next_run_at: next,
          updated_at: now
        })
        .where('_id', '=', row._id)
        .where('app_id', '=', normalizedAppId)
        .executeTakeFirst();
    }
  }

  async listVersionIdsWithData({
    appId,
    tx
  }: {
    appId: string;
    tx?: DbSession;
  }): Promise<string[]> {
    const executor = this.readDb({ tx });
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) return [];
    const rows = await executor
      .selectFrom(ScheduledTaskTableName)
      .select('version_id')
      .distinct()
      .where('app_id', '=', normalizedAppId)
      .execute();
    return rows
      .map((row) => row.version_id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  async listDue({
    now,
    limit = DEFAULT_DUE_LIMIT,
    tx
  }: {
    now: Date;
    limit?: number;
    tx?: DbSession;
  }): Promise<ScheduledTaskRecordDTO[]> {
    const executor = this.readDb({ tx });
    const rows = await executor
      .selectFrom(ScheduledTaskTableName)
      .selectAll()
      .where('is_published', '=', 1)
      .where('enabled', '=', 1)
      .where('next_run_at', '<=', now)
      .orderBy('next_run_at', 'asc')
      .orderBy('_id', 'asc')
      .limit(limit)
      .execute();
    return this.parseList(rows.map((row) => this.mapRow(row)));
  }

  async claimDue({
    id,
    expectedNextTime,
    nextRunAt,
    disable,
    tx
  }: {
    id: string;
    expectedNextTime: Date;
    nextRunAt: Date | null;
    disable?: boolean;
    tx?: DbSession;
  }): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) return false;
    const result = await executor
      .updateTable(ScheduledTaskTableName)
      .set({
        next_run_at: nextRunAt,
        ...(disable ? { enabled: 0 } : {}),
        updated_at: new Date()
      })
      .where('_id', '=', normalizedId)
      .where('is_published', '=', 1)
      .where('enabled', '=', 1)
      .where('next_run_at', '=', expectedNextTime)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n) > 0;
  }

  async deleteByAppId({ appId, tx }: { appId: string; tx?: DbSession }): Promise<number> {
    const executor = this.db(tx);
    const normalizedAppId = this.tryNormalizeId(appId);
    if (normalizedAppId === null) return 0;
    return this.deleteInBoundedBatches({
      executeBatch: (limit) =>
        executor
          .deleteFrom(ScheduledTaskTableName)
          .where('app_id', '=', normalizedAppId)
          .limit(limit)
          .executeTakeFirst()
    });
  }
}
