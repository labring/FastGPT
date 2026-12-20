import type { Selectable } from 'kysely';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { OceanBaseRepositoryBase, parseOceanBaseJsonColumn } from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import {
  CreateModerationRecordWriteSchema,
  DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
  MAX_MODERATION_RECORD_PAGE_LIMIT,
  ModerationRecordDomainReadSchema,
  type CreateModerationRecordWriteInput,
  type FindModerationRecordsPageFilter,
  type ModerationRecordDomainDTO,
  type ModerationRecordRepository
} from '../repo.type';
import {
  ModerationRecordTableName,
  type ModerationRecordDatabase,
  type ModerationRecordOceanBaseRow
} from './table';

/** ModerationRecord 仓储的 OceanBase（Kysely + mysql2）策略实现。 */
export class OceanBaseModerationRecordRepository
  extends OceanBaseRepositoryBase<
    ModerationRecordDatabase,
    typeof ModerationRecordTableName,
    typeof ModerationRecordDomainReadSchema
  >
  implements ModerationRecordRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: ModerationRecordTableName,
      readSchema: ModerationRecordDomainReadSchema,
      runtime
    });
  }

  private mapRow(row: Selectable<ModerationRecordOceanBaseRow>) {
    const parsedDetail = parseOceanBaseJsonColumn(row.detail);
    // `detail` 损坏为非对象时保留空对象，使下游 Zod 对必填 `content` 触发与 Mongo 一致的坏行拦截/Warn & Skip。
    const detail = isPlainRecord(parsedDetail) ? parsedDetail : {};

    return {
      ...detail,
      _id: row._id,
      teamId: row.team_id,
      appId: row.app_id,
      stage: row.stage,
      verdict: row.verdict,
      actionTaken: row.action_taken,
      createTime: row.create_time
    };
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: {
    id: string;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<ModerationRecordDomainDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(ModerationRecordTableName)
      .selectAll()
      .where('_id', '=', normalizedId)
      .limit(1)
      .executeTakeFirst();

    if (row === undefined) {
      return null;
    }

    return this.parseNullable(this.mapRow(row));
  }

  async create({
    data,
    tx
  }: {
    data: CreateModerationRecordWriteInput;
    tx?: DbSession;
  }): Promise<ModerationRecordDomainDTO> {
    const executor = this.db(tx);
    const parsed = CreateModerationRecordWriteSchema.parse(data);
    const id = parsed._id !== undefined ? this.normalizeId(parsed._id) : createEntityId();
    const createTime = parsed.createTime ?? new Date();
    const detail = omitUndefinedFields({
      tmbId: parsed.tmbId,
      chatId: parsed.chatId,
      responseChatItemId: parsed.responseChatItemId,
      requestId: parsed.requestId,
      nodeId: parsed.nodeId,
      nodeName: parsed.nodeName,
      targetField: parsed.targetField,
      content: parsed.content,
      pluginId: parsed.pluginId,
      provider: parsed.provider,
      keywords: parsed.keywords,
      hits: parsed.hits,
      errorMessage: parsed.errorMessage,
      duration: parsed.duration
    });

    await this.withUniqueConflict(
      () =>
        executor
          .insertInto(ModerationRecordTableName)
          .values({
            _id: id,
            team_id: parsed.teamId ?? null,
            app_id: parsed.appId ?? null,
            stage: parsed.stage,
            verdict: parsed.verdict,
            action_taken: parsed.actionTaken,
            create_time: createTime,
            detail: JSON.stringify(detail)
          })
          .execute(),
      { table: ModerationRecordTableName }
    );

    return this.parseRow({
      ...detail,
      _id: id,
      teamId: parsed.teamId,
      appId: parsed.appId,
      stage: parsed.stage,
      verdict: parsed.verdict,
      actionTaken: parsed.actionTaken,
      createTime
    });
  }

  async findPage({
    filter,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    filter?: FindModerationRecordsPageFilter;
    offset?: number;
    limit?: number;
    tx?: DbSession;
    useReadReplica?: boolean;
  }): Promise<{ total: number; list: ModerationRecordDomainDTO[] }> {
    const executor = this.readDb({ tx, useReadReplica });
    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
      maxLimit: MAX_MODERATION_RECORD_PAGE_LIMIT
    });

    let filtered = executor.selectFrom(ModerationRecordTableName);
    if (filter !== undefined) {
      if (filter.teamId !== undefined && filter.teamId !== '') {
        filtered = filtered.where('team_id', '=', filter.teamId);
      }
      if (filter.appId !== undefined && filter.appId !== '') {
        filtered = filtered.where('app_id', '=', filter.appId);
      }
      if (filter.stage !== undefined) {
        filtered = filtered.where('stage', '=', filter.stage);
      }
      if (filter.verdict !== undefined) {
        filtered = filtered.where('verdict', '=', filter.verdict);
      }
      if (filter.actionTaken !== undefined) {
        filtered = filtered.where('action_taken', '=', filter.actionTaken);
      }
      if (filter.startTime !== undefined) {
        filtered = filtered.where('create_time', '>=', PersistedDateSchema.parse(filter.startTime));
      }
      if (filter.endTime !== undefined) {
        filtered = filtered.where('create_time', '<=', PersistedDateSchema.parse(filter.endTime));
      }
    }

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        filtered.select((eb) => eb.fn.countAll<number | string>().as('count')).executeTakeFirst(),
      runSecond: () =>
        filtered
          .selectAll()
          .orderBy('create_time', 'desc')
          .orderBy('_id', 'desc')
          .limit(safeLimit)
          .offset(safeOffset)
          .execute()
    });

    return {
      total: Number(countRow?.count ?? 0),
      list: this.parseList(rows.map((row) => this.mapRow(row)))
    };
  }
}
