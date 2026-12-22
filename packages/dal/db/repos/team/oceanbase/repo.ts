import { createHash } from 'node:crypto';
import { sql, type InsertObject, type UpdateObject } from 'kysely';
import {
  createEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { DbRecordCorruptedError, DbUniqueConflictError } from '../../../errors';
import {
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  parseOceanBaseUtcDate,
  sqlCaseInsensitiveContains,
  sqlOceanBaseJsonLiteral,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbWriteOptions } from '../../../types';
import {
  CreateTeamWriteSchema,
  DEFAULT_TEAM_PAGE_LIMIT,
  MAX_TEAM_PAGE_LIMIT,
  TeamAdminPageItemReadSchema,
  TeamAuditDisplayReadSchema,
  TeamAvatarReadSchema,
  TeamBasicDisplayReadSchema,
  TeamClaimedBalanceReadSchema,
  TeamExternalProviderReadSchema,
  TeamIdReadSchema,
  TeamInformTargetReadSchema,
  TeamNameReadSchema,
  TeamOwnerNameReadSchema,
  TeamOwnerReadSchema,
  TeamReadSchema,
  TeamSelectorItemReadSchema,
  UpdateTeamProfileWriteSchema,
  UpdateTeamSettingsWriteSchema,
  type CreateTeamWriteInput,
  type TeamAdminPageItemDTO,
  type TeamAuditDisplayDTO,
  type TeamBasicDisplayDTO,
  type TeamDTO,
  type TeamExternalProviderDTO,
  type TeamInformTargetDTO,
  type TeamNameDTO,
  type TeamOwnerDTO,
  type TeamOwnerNameDTO,
  type TeamRepository,
  type TeamSelectorItemDTO,
  type UpdateTeamProfileWriteInput,
  type UpdateTeamSettingsWriteInput
} from '../repo.type';
import { NonNegativeIntDeltaSchema, PositiveIntDeltaSchema } from '../../_shared/team';
import { TeamTableName, type TeamDatabase, type TeamOceanBaseRow } from './table';

const TEAM_ID_CURSOR_LIMIT_MAX = 2000;
const WECOM_CORP_ID_NULL_KEY = 'null:' as const;

const TEAM_SELECT_COLUMNS = [
  '_id',
  'name',
  'owner_id',
  'avatar',
  'create_time',
  'balance',
  'last_export_dataset_time',
  'last_website_sync_time',
  'openai_account',
  'external_workflow_variables',
  'notification_account',
  'notification_account_is_null',
  'meta',
  'wecom_corp_id',
  'wecom_corp_id_uk',
  'wecom_permanent_code',
  'wecom_license_capacity',
  'wecom_license_pending_capacity',
  'delete_time'
] as const;

const buildWecomCorpIdMissingKey = (teamId: string): string => `missing:${teamId}`;
const buildWecomCorpIdValueKey = (corpId: string): string =>
  `val:${createHash('sha256').update(corpId, 'utf8').digest('hex')}`;

const toNullableFiniteNumber = (raw: number | string | null): number | undefined => {
  if (raw === null) {
    return undefined;
  }
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
};

/** `teams` 领域仓储的 OceanBase（Kysely + mysql2）实现。 */
export class OceanBaseTeamRepository
  extends OceanBaseRepositoryBase<TeamDatabase, typeof TeamTableName, typeof TeamReadSchema>
  implements TeamRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: TeamTableName,
      readSchema: TeamReadSchema,
      runtime
    });
  }

  private mapWecomCorpIdConflict(error: unknown): never {
    if (
      this.isUniqueConflictOnKey({
        error,
        table: TeamTableName,
        keyNames: ['fg_teams_wecom_corp_id']
      })
    ) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: 'meta.wecom.corpId',
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  private mapNotificationAccount(
    row: Pick<TeamOceanBaseRow, 'notification_account' | 'notification_account_is_null'>
  ) {
    if (row.notification_account !== null) {
      return row.notification_account;
    }
    return row.notification_account_is_null === 1 ? null : undefined;
  }

  private mapMeta(row: TeamOceanBaseRow): unknown {
    const rawMeta = parseOceanBaseJsonColumn(row.meta);
    const hasScalarWecom =
      row.wecom_corp_id !== null ||
      row.wecom_permanent_code !== null ||
      row.wecom_license_capacity !== null ||
      row.wecom_license_pending_capacity !== null;

    if (!hasScalarWecom) {
      return rawMeta;
    }

    const baseMeta: Record<string, unknown> = isPlainRecord(rawMeta) ? { ...rawMeta } : {};
    const existingWecom: Record<string, unknown> = isPlainRecord(baseMeta.wecom)
      ? { ...baseMeta.wecom }
      : {};

    if (row.wecom_corp_id !== null) {
      existingWecom.corpId = row.wecom_corp_id;
    }
    if (row.wecom_permanent_code !== null) {
      existingWecom.permanentCode = row.wecom_permanent_code;
    }
    if (row.wecom_license_capacity !== null) {
      existingWecom.licenseCapacity = Number(row.wecom_license_capacity);
    }
    if (row.wecom_license_pending_capacity !== null) {
      existingWecom.licensePendingCapacity = Number(row.wecom_license_pending_capacity);
    }

    return {
      ...baseMeta,
      wecom: existingWecom
    };
  }

  private mapFullRow(row: TeamOceanBaseRow) {
    return {
      _id: row._id,
      name: row.name ?? undefined,
      ownerId: row.owner_id ?? undefined,
      avatar: row.avatar ?? undefined,
      createTime: row.create_time ?? undefined,
      balance: toNullableFiniteNumber(row.balance),
      openaiAccount: parseOceanBaseJsonColumn(row.openai_account),
      externalWorkflowVariables: parseOceanBaseJsonColumn(row.external_workflow_variables),
      notificationAccount: this.mapNotificationAccount(row),
      meta: this.mapMeta(row),
      deleteTime: row.delete_time ?? undefined
    };
  }

  async *iterateMarkedDeletionIds(): AsyncGenerator<string> {
    const executor = this.readDb({ useReadReplica: false });
    let cursor: { deleteTime: Date; id: string } | undefined;
    // 以 DATETIME(3) 最小合法值替代 IS NOT NULL，使首页与翻页均走 fg_teams_delete_time_id 覆盖范围扫描
    const minDeleteTime = new Date('1000-01-01T00:00:00.000Z');

    while (true) {
      let query = executor
        .selectFrom(TeamTableName)
        .select(['_id', 'delete_time'])
        .orderBy('delete_time', 'asc')
        .orderBy('_id', 'asc')
        .limit(100);

      if (cursor === undefined) {
        query = query.where('delete_time', '>=', minDeleteTime);
      } else {
        const currentCursor = cursor;
        query = query
          .where('delete_time', '>=', currentCursor.deleteTime)
          .where((eb) =>
            eb.or([
              eb('delete_time', '>', currentCursor.deleteTime),
              eb.and([
                eb('delete_time', '=', currentCursor.deleteTime),
                eb('_id', '>', currentCursor.id)
              ])
            ])
          );
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      for (const row of this.parseList(rows, TeamIdReadSchema)) {
        yield row._id;
      }

      const tail = rows[rows.length - 1];
      if (rows.length < 100 || tail === undefined) {
        break;
      }
      const tailDeleteTime = parseOceanBaseUtcDate(tail.delete_time);
      if (tailDeleteTime === null) {
        throw new DbRecordCorruptedError({
          table: TeamTableName,
          recordId: tail._id,
          issues: [{ path: ['delete_time'], message: 'Invalid delete_time cursor value' }]
        });
      }
      cursor = { deleteTime: tailDeleteTime, id: tail._id };
    }
  }

  async create({ data, tx }: { data: CreateTeamWriteInput } & DbWriteOptions): Promise<TeamDTO> {
    const executor = this.db(tx);
    const parsed = CreateTeamWriteSchema.parse(data);
    const id = parsed._id !== undefined ? normalizeEntityId(parsed._id) : createEntityId();
    const rawWecom =
      parsed.meta !== undefined && isPlainRecord(parsed.meta.wecom) ? parsed.meta.wecom : undefined;

    const hasExplicitNullCorpId =
      rawWecom !== undefined && Object.hasOwn(rawWecom, 'corpId') && rawWecom.corpId === null;
    const wecomCorpId =
      rawWecom !== undefined && typeof rawWecom.corpId === 'string' ? rawWecom.corpId : null;
    const wecomCorpIdUk =
      wecomCorpId !== null
        ? buildWecomCorpIdValueKey(wecomCorpId)
        : hasExplicitNullCorpId
          ? WECOM_CORP_ID_NULL_KEY
          : buildWecomCorpIdMissingKey(id);
    const wecomPermanentCode =
      rawWecom !== undefined && typeof rawWecom.permanentCode === 'string'
        ? rawWecom.permanentCode
        : null;
    const wecomLicenseCapacity =
      rawWecom !== undefined &&
      typeof rawWecom.licenseCapacity === 'number' &&
      Number.isFinite(rawWecom.licenseCapacity)
        ? rawWecom.licenseCapacity
        : null;
    const wecomLicensePendingCapacity =
      rawWecom !== undefined &&
      typeof rawWecom.licensePendingCapacity === 'number' &&
      Number.isFinite(rawWecom.licensePendingCapacity)
        ? rawWecom.licensePendingCapacity
        : null;

    const row: TeamOceanBaseRow = {
      _id: id,
      name: parsed.name,
      owner_id: parsed.ownerId !== undefined ? normalizeEntityId(parsed.ownerId) : null,
      avatar: parsed.avatar ?? '/icon/logo.svg',
      create_time: parsed.createTime ?? new Date(),
      balance: parsed.balance ?? null,
      last_export_dataset_time: null,
      last_website_sync_time: null,
      openai_account:
        parsed.openaiAccount !== undefined
          ? JSON.stringify(omitUndefinedFields(parsed.openaiAccount))
          : null,
      // 对齐 Mongoose 默认 minimize: true 语义：省略或空 {} 不落库返回，避免与 Mongo create().toObject() 出现多余空对象差异
      external_workflow_variables:
        parsed.externalWorkflowVariables !== undefined &&
        Object.keys(parsed.externalWorkflowVariables).length > 0
          ? JSON.stringify(parsed.externalWorkflowVariables)
          : null,
      notification_account: parsed.notificationAccount ?? null,
      notification_account_is_null: 0,
      meta: parsed.meta !== undefined ? JSON.stringify(parsed.meta) : null,
      wecom_corp_id: wecomCorpId,
      wecom_corp_id_uk: wecomCorpIdUk,
      wecom_permanent_code: wecomPermanentCode,
      wecom_license_capacity: wecomLicenseCapacity,
      wecom_license_pending_capacity: wecomLicensePendingCapacity,
      delete_time: parsed.deleteTime ?? null
    };

    const insertValues: InsertObject<TeamDatabase, typeof TeamTableName> = {
      ...row,
      name: row.name !== null ? sqlOceanBaseUtf8Bin(row.name) : null,
      avatar: row.avatar !== null ? sqlOceanBaseUtf8Bin(row.avatar) : null,
      openai_account:
        typeof row.openai_account === 'string'
          ? sqlOceanBaseJsonLiteral(row.openai_account)
          : row.openai_account,
      external_workflow_variables:
        typeof row.external_workflow_variables === 'string'
          ? sqlOceanBaseJsonLiteral(row.external_workflow_variables)
          : row.external_workflow_variables,
      notification_account:
        row.notification_account !== null ? sqlOceanBaseUtf8Bin(row.notification_account) : null,
      meta: typeof row.meta === 'string' ? sqlOceanBaseJsonLiteral(row.meta) : row.meta,
      wecom_corp_id: row.wecom_corp_id !== null ? sqlOceanBaseUtf8Bin(row.wecom_corp_id) : null,
      wecom_permanent_code:
        row.wecom_permanent_code !== null ? sqlOceanBaseUtf8Bin(row.wecom_permanent_code) : null
    };

    try {
      await this.withUniqueConflict(
        () => executor.insertInto(TeamTableName).values(insertValues).execute(),
        { table: TeamTableName }
      );
    } catch (error) {
      this.mapWecomCorpIdConflict(error);
    }

    return this.parseRow(this.mapFullRow(row));
  }

  async existsById({ id, tx, useReadReplica }: { id: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return row !== undefined;
  }

  async existsActiveById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return row !== undefined;
  }

  async findById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(TEAM_SELECT_COLUMNS)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined, TeamReadSchema);
  }

  async findByIdAndOwner({
    id,
    ownerId,
    tx,
    useReadReplica
  }: { id: string; ownerId: string } & DbReadOptions): Promise<TeamOwnerNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedId === null || normalizedOwnerId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'owner_id'])
      .where('_id', '=', normalizedId)
      .where('owner_id', '=', normalizedOwnerId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, ownerId: row.owner_id ?? undefined }
        : undefined,
      TeamOwnerNameReadSchema
    );
  }

  async findByWecomCorpId({
    corpId,
    tx,
    useReadReplica
  }: { corpId: string } & DbReadOptions): Promise<TeamDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (corpId.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(TEAM_SELECT_COLUMNS)
      .where('wecom_corp_id_uk', '=', buildWecomCorpIdValueKey(corpId))
      .limit(1)
      .executeTakeFirst();

    if (row === undefined || row.wecom_corp_id !== corpId) {
      return null;
    }

    return this.parseNullable(this.mapFullRow(row), TeamReadSchema);
  }

  async findNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, name: row.name ?? undefined } : undefined,
      TeamNameReadSchema
    );
  }

  async findActiveNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, name: row.name ?? undefined } : undefined,
      TeamNameReadSchema
    );
  }

  async findOwnerById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamOwnerDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'owner_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, ownerId: row.owner_id ?? undefined } : undefined,
      TeamOwnerReadSchema
    );
  }

  async findOwnerNameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamOwnerNameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'owner_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, ownerId: row.owner_id ?? undefined }
        : undefined,
      TeamOwnerNameReadSchema
    );
  }

  async findBasicDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamBasicDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'avatar', 'owner_id'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            name: row.name ?? undefined,
            avatar: row.avatar ?? undefined,
            ownerId: row.owner_id ?? undefined
          }
        : undefined,
      TeamBasicDisplayReadSchema
    );
  }

  async findAuditDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamAuditDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, avatar: row.avatar ?? undefined }
        : undefined,
      TeamAuditDisplayReadSchema
    );
  }

  async findActiveBasicDisplayById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamBasicDisplayDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'avatar', 'owner_id'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            name: row.name ?? undefined,
            avatar: row.avatar ?? undefined,
            ownerId: row.owner_id ?? undefined
          }
        : undefined,
      TeamBasicDisplayReadSchema
    );
  }

  async findActiveSelectorByIdExcludingOwner({
    id,
    excludeOwnerId,
    searchKey,
    tx,
    useReadReplica
  }: {
    id: string;
    excludeOwnerId: string;
    searchKey?: string;
  } & DbReadOptions): Promise<TeamSelectorItemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    const normalizedExcludeOwnerId = this.tryNormalizeId(excludeOwnerId);
    if (normalizedId === null || normalizedExcludeOwnerId === null) {
      return null;
    }

    let query = executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'avatar'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .where((eb) =>
        eb.or([eb('owner_id', 'is', null), eb('owner_id', '!=', normalizedExcludeOwnerId)])
      );

    if (searchKey !== undefined && searchKey.length > 0) {
      query = query.where(() => sqlCaseInsensitiveContains('name', searchKey));
    }

    const row = await query.executeTakeFirst();
    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, name: row.name ?? undefined, avatar: row.avatar ?? undefined }
        : undefined,
      TeamSelectorItemReadSchema
    );
  }

  async findExternalProviderById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamExternalProviderDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name', 'openai_account', 'external_workflow_variables'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            name: row.name ?? undefined,
            openaiAccount: parseOceanBaseJsonColumn(row.openai_account),
            externalWorkflowVariables: parseOceanBaseJsonColumn(row.external_workflow_variables)
          }
        : undefined,
      TeamExternalProviderReadSchema
    );
  }

  async findInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamInformTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'owner_id', 'name', 'notification_account', 'notification_account_is_null'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            ownerId: row.owner_id ?? undefined,
            name: row.name ?? undefined,
            notificationAccount: this.mapNotificationAccount(row)
          }
        : undefined,
      TeamInformTargetReadSchema
    );
  }

  async findActiveInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<TeamInformTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'owner_id', 'name', 'notification_account', 'notification_account_is_null'])
      .where('_id', '=', normalizedId)
      .where('delete_time', 'is', null)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            ownerId: row.owner_id ?? undefined,
            name: row.name ?? undefined,
            notificationAccount: this.mapNotificationAccount(row)
          }
        : undefined,
      TeamInformTargetReadSchema
    );
  }

  async findOldestActiveIdByOwner({
    ownerId,
    excludeTeamId,
    sortBy = 'createTime',
    tx,
    useReadReplica
  }: {
    ownerId: string;
    excludeTeamId?: string;
    sortBy?: 'createTime' | '_id';
  } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return null;
    }
    const normalizedExcludeId =
      excludeTeamId !== undefined ? this.tryNormalizeId(excludeTeamId) : null;
    if (excludeTeamId !== undefined && normalizedExcludeId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('owner_id', '=', normalizedOwnerId)
      .where('delete_time', 'is', null)
      .$if(normalizedExcludeId !== null, (qb) => qb.where('_id', '!=', normalizedExcludeId ?? ''))
      .$if(sortBy === '_id', (qb) => qb.orderBy('_id', 'asc'))
      .$if(sortBy !== '_id', (qb) => qb.orderBy('create_time', 'asc').orderBy('_id', 'asc'))
      .limit(1)
      .executeTakeFirst();
    return this.parseNullable(row, TeamIdReadSchema)?._id ?? null;
  }

  async findOldestByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<TeamDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(TEAM_SELECT_COLUMNS)
      .where('owner_id', '=', normalizedOwnerId)
      .orderBy('create_time', 'asc')
      .orderBy('_id', 'asc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row !== undefined ? this.mapFullRow(row) : undefined, TeamReadSchema);
  }

  async findLatestActiveId(params: DbReadOptions = {}): Promise<string | null> {
    const executor = this.readDb(params);
    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('delete_time', 'is', null)
      .orderBy('_id', 'desc')
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row, TeamIdReadSchema)?._id ?? null;
  }

  async listActiveInformTargetsByIdRange({
    cursorTeamId,
    upperTeamId,
    limit,
    tx,
    useReadReplica
  }: {
    cursorTeamId: string | null;
    upperTeamId: string;
    limit: number;
  } & DbReadOptions): Promise<{ items: TeamInformTargetDTO[]; nextCursor: string | null }> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedUpperId = this.tryNormalizeId(upperTeamId);
    if (normalizedUpperId === null) {
      return { items: [], nextCursor: null };
    }
    const normalizedCursorId = cursorTeamId !== null ? this.tryNormalizeId(cursorTeamId) : null;
    if (cursorTeamId !== null && normalizedCursorId === null) {
      return { items: [], nextCursor: null };
    }
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: 100,
      maxLimit: TEAM_ID_CURSOR_LIMIT_MAX
    });

    let query = executor
      .selectFrom(TeamTableName)
      .select(['_id', 'owner_id', 'name', 'notification_account', 'notification_account_is_null'])
      .where('delete_time', 'is', null)
      .where('_id', '<=', normalizedUpperId);

    if (normalizedCursorId !== null) {
      query = query.where('_id', '>', normalizedCursorId);
    }

    const rows = await query.orderBy('_id', 'asc').limit(safeLimit).execute();

    // 基于原始物理行尾推进游标，避免 parseList 过滤脏行后提前截断扫描。
    const tailRow = rows.length > 0 ? rows[rows.length - 1] : undefined;
    const nextCursor =
      tailRow !== undefined ? this.parseRow({ _id: tailRow._id }, TeamIdReadSchema)._id : null;

    return {
      items: this.parseList(
        rows.map((row) => ({
          _id: row._id,
          ownerId: row.owner_id ?? undefined,
          name: row.name ?? undefined,
          notificationAccount: this.mapNotificationAccount(row)
        })),
        TeamInformTargetReadSchema
      ),
      nextCursor
    };
  }

  async countActive({
    searchKey,
    tx,
    useReadReplica
  }: { searchKey?: string } & DbReadOptions = {}): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    let query = executor
      .selectFrom(TeamTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('delete_time', 'is', null);

    if (searchKey !== undefined && searchKey.length > 0) {
      query = query.where(() => sqlCaseInsensitiveContains('name', searchKey));
    }

    const row = await query.executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async countActiveByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return 0;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('owner_id', '=', normalizedOwnerId)
      .where('delete_time', 'is', null)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async listIdsByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('owner_id', '=', normalizedOwnerId)
      .execute();

    return this.parseList(rows, TeamIdReadSchema).map((row) => row._id);
  }

  async listActiveNamesByOwner({
    ownerId,
    tx,
    useReadReplica
  }: { ownerId: string } & DbReadOptions): Promise<TeamNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return [];
    }

    const rows = await executor
      .selectFrom(TeamTableName)
      .select(['_id', 'name'])
      .where('owner_id', '=', normalizedOwnerId)
      .where('delete_time', 'is', null)
      .execute();

    return this.parseList(
      rows.map((row) => ({ _id: row._id, name: row.name ?? undefined })),
      TeamNameReadSchema
    );
  }

  async listByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(TEAM_SELECT_COLUMNS)
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => this.mapFullRow(row)),
          TeamReadSchema
        )
      );
    }
    return results;
  }

  async listNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({ _id: row._id, name: row.name ?? undefined })),
          TeamNameReadSchema
        )
      );
    }
    return results;
  }

  async listActiveNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id', 'name'])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({ _id: row._id, name: row.name ?? undefined })),
          TeamNameReadSchema
        )
      );
    }
    return results;
  }

  async listActiveIdsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: string[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('delete_time', 'is', null)
        .execute();
      for (const row of this.parseList(rows, TeamIdReadSchema)) {
        results.push(row._id);
      }
    }
    return results;
  }

  async listAuditDisplaysByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamAuditDisplayDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamAuditDisplayDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id', 'name', 'avatar'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            name: row.name ?? undefined,
            avatar: row.avatar ?? undefined
          })),
          TeamAuditDisplayReadSchema
        )
      );
    }
    return results;
  }

  async listOwnersByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamOwnerDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamOwnerDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id', 'owner_id'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({ _id: row._id, ownerId: row.owner_id ?? undefined })),
          TeamOwnerReadSchema
        )
      );
    }
    return results;
  }

  async listOwnerNamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<TeamOwnerNameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: TeamOwnerNameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(TeamTableName)
        .select(['_id', 'name', 'owner_id'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            name: row.name ?? undefined,
            ownerId: row.owner_id ?? undefined
          })),
          TeamOwnerNameReadSchema
        )
      );
    }
    return results;
  }

  async findAdminPage({
    teamId,
    teamName,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    teamId?: string;
    teamName?: string;
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: TeamAdminPageItemDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });
    const hasTeamId = teamId !== undefined && teamId.length > 0;
    const normalizedTeamId = hasTeamId ? this.tryNormalizeId(teamId) : null;
    if (hasTeamId && normalizedTeamId === null) {
      return { list: [], total: 0 };
    }

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_TEAM_PAGE_LIMIT,
      maxLimit: MAX_TEAM_PAGE_LIMIT
    });
    const hasTeamName = teamName !== undefined && teamName.length > 0;
    const isUnfiltered = normalizedTeamId === null && !hasTeamName;
    const buildFilteredQuery = () => {
      let query = executor.selectFrom(TeamTableName);
      if (normalizedTeamId !== null) {
        query = query.where('_id', '=', normalizedTeamId);
      }
      if (hasTeamName) {
        query = query.where(() => sqlCaseInsensitiveContains('name', teamName));
      }
      return query;
    };

    const [countRow, rows] = await this.runReadPair({
      tx,
      runFirst: () =>
        buildFilteredQuery()
          .select((eb) => eb.fn.countAll<string>().as('count'))
          .executeTakeFirstOrThrow(),
      runSecond: () =>
        isUnfiltered
          ? // 无过滤分页先扫窄覆盖索引 fg_teams_create_id 定页取主键，再回表读取摘要列，避免二级索引回表全扫。
            executor
              .selectFrom(TeamTableName)
              .innerJoin(
                executor
                  .selectFrom(TeamTableName)
                  .select(['_id'])
                  .orderBy('create_time', 'desc')
                  .orderBy('_id', 'desc')
                  .limit(safeLimit)
                  .offset(safeOffset)
                  .as('page_ids'),
                'page_ids._id',
                `${TeamTableName}._id`
              )
              .select([
                `${TeamTableName}._id`,
                `${TeamTableName}.name`,
                `${TeamTableName}.balance`,
                `${TeamTableName}.create_time`,
                `${TeamTableName}.owner_id`
              ])
              .orderBy(`${TeamTableName}.create_time`, 'desc')
              .orderBy(`${TeamTableName}._id`, 'desc')
              .execute()
          : buildFilteredQuery()
              .select(['_id', 'name', 'balance', 'create_time', 'owner_id'])
              .orderBy('create_time', 'desc')
              .orderBy('_id', 'desc')
              .limit(safeLimit)
              .offset(safeOffset)
              .execute()
    });

    return {
      total: Number(countRow.count),
      list: this.parseList(
        rows.map((row) => ({
          _id: row._id,
          name: row.name ?? undefined,
          balance: toNullableFiniteNumber(row.balance),
          createTime: row.create_time ?? undefined,
          ownerId: row.owner_id ?? undefined
        })),
        TeamAdminPageItemReadSchema
      )
    };
  }

  async updateProfileById({
    id,
    data,
    tx
  }: { id: string; data: UpdateTeamProfileWriteInput } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = UpdateTeamProfileWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const updateValues: UpdateObject<TeamDatabase, typeof TeamTableName> = {};
    if (parsed.name !== undefined) {
      updateValues.name = sqlOceanBaseUtf8Bin(parsed.name);
    }
    if (parsed.avatar !== undefined) {
      updateValues.avatar = sqlOceanBaseUtf8Bin(parsed.avatar);
    }
    if (Object.keys(updateValues).length === 0) {
      return true;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set(updateValues)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateSettingsAndReturnPreviousAvatarById({
    id,
    data,
    tx
  }: { id: string; data: UpdateTeamSettingsWriteInput } & DbWriteOptions): Promise<{
    previousAvatar?: string;
  } | null> {
    const writeTx = this.prepareWriteTx(tx);
    const parsed = UpdateTeamSettingsWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    return writeTx.run(async (executor, activeTx) => {
      const lockedRows = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db
            .selectFrom(TeamTableName)
            .select(['_id', 'avatar', 'external_workflow_variables'])
            .where('_id', '=', normalizedId)
      });
      const existing = lockedRows[0];
      if (existing === undefined) {
        return null;
      }

      const previousAvatar = this.parseRow(
        { _id: existing._id, avatar: existing.avatar ?? undefined },
        TeamAvatarReadSchema
      ).avatar;

      const updateValues: UpdateObject<TeamDatabase, typeof TeamTableName> = {};
      if (parsed.name !== undefined && parsed.name.length > 0) {
        updateValues.name = sqlOceanBaseUtf8Bin(parsed.name);
      }
      if (parsed.avatar !== undefined && parsed.avatar.length > 0) {
        updateValues.avatar = sqlOceanBaseUtf8Bin(parsed.avatar);
      }
      if (parsed.openaiAccount === null) {
        updateValues.openai_account = null;
      } else if (parsed.openaiAccount !== undefined) {
        const baseUrl = parsed.openaiAccount.baseUrl ?? '';
        if (parsed.openaiAccount.key === '') {
          updateValues.openai_account = null;
        } else if (parsed.openaiAccount.key.length > 0 && baseUrl.length > 0) {
          updateValues.openai_account = sqlOceanBaseJsonLiteral(
            JSON.stringify({
              key: parsed.openaiAccount.key,
              baseUrl
            })
          );
        }
      }

      if (parsed.externalWorkflowVariable !== undefined) {
        const currentVarsRaw = parseOceanBaseJsonColumn(existing.external_workflow_variables);
        const { key, value } = parsed.externalWorkflowVariable;
        if (value === null || value === '') {
          // 对齐 Mongo $unset：父对象缺失（NULL/undefined）时为空操作，不物化空对象 {}
          if (isPlainRecord(currentVarsRaw)) {
            const nextVars: Record<string, unknown> = { ...currentVarsRaw };
            delete nextVars[key];
            updateValues.external_workflow_variables = sqlOceanBaseJsonLiteral(
              JSON.stringify(nextVars)
            );
          }
        } else {
          const nextVars: Record<string, unknown> = isPlainRecord(currentVarsRaw)
            ? { ...currentVarsRaw }
            : {};
          nextVars[key] = value;
          updateValues.external_workflow_variables = sqlOceanBaseJsonLiteral(
            JSON.stringify(nextVars)
          );
        }
      }

      if (Object.keys(updateValues).length > 0) {
        await executor
          .updateTable(TeamTableName)
          .set(updateValues)
          .where('_id', '=', normalizedId)
          .execute();
      }

      return omitUndefinedFields({ previousAvatar });
    });
  }

  async updateNotificationAccountById({
    id,
    notificationAccount,
    tx
  }: { id: string; notificationAccount: string } & DbWriteOptions): Promise<TeamOwnerDTO | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db.selectFrom(TeamTableName).select(['_id', 'owner_id']).where('_id', '=', normalizedId)
      });
      const existing = locked[0];
      if (existing === undefined) {
        return null;
      }

      await executor
        .updateTable(TeamTableName)
        .set({
          notification_account: sqlOceanBaseUtf8Bin(notificationAccount),
          notification_account_is_null: 0
        })
        .where('_id', '=', normalizedId)
        .execute();

      return this.parseRow(
        { _id: existing._id, ownerId: existing.owner_id ?? undefined },
        TeamOwnerReadSchema
      );
    });
  }

  async setNotificationAccountIfEmptyByOwner({
    ownerId,
    notificationAccount,
    tx
  }: { ownerId: string; notificationAccount: string } & DbWriteOptions): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedOwnerId = this.tryNormalizeId(ownerId);
    if (normalizedOwnerId === null) {
      return false;
    }

    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        limit: 1,
        buildQuery: (db) =>
          db
            .selectFrom(TeamTableName)
            .select(['_id', 'notification_account'])
            .where('owner_id', '=', normalizedOwnerId)
      });
      const existing = locked[0];
      if (
        existing === undefined ||
        (existing.notification_account !== null && existing.notification_account.length > 0)
      ) {
        return false;
      }

      const res = await executor
        .updateTable(TeamTableName)
        .set({
          notification_account: sqlOceanBaseUtf8Bin(notificationAccount),
          notification_account_is_null: 0
        })
        .where('_id', '=', existing._id)
        .executeTakeFirst();

      return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) > 0;
    });
  }

  async updateOwnerByIdAndOwner({
    id,
    oldOwnerId,
    newOwnerId,
    tx
  }: { id: string; oldOwnerId: string; newOwnerId: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    const normalizedOldOwnerId = this.tryNormalizeId(oldOwnerId);
    const normalizedNewOwnerId = this.tryNormalizeId(newOwnerId);
    if (normalizedId === null || normalizedOldOwnerId === null || normalizedNewOwnerId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ owner_id: normalizedNewOwnerId })
      .where('_id', '=', normalizedId)
      .where('owner_id', '=', normalizedOldOwnerId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async markDeletedById({
    id,
    deleteTime = new Date(),
    tx
  }: { id: string; deleteTime?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDeleteTime = PersistedDateSchema.parse(deleteTime);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ delete_time: validDeleteTime })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async clearSensitiveFieldsById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({
        notification_account: '',
        notification_account_is_null: 0,
        openai_account: null,
        external_workflow_variables: null,
        meta: null,
        wecom_corp_id: null,
        wecom_corp_id_uk: buildWecomCorpIdMissingKey(normalizedId),
        wecom_permanent_code: null,
        wecom_license_capacity: null,
        wecom_license_pending_capacity: null
      })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async deleteById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .deleteFrom(TeamTableName)
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numDeletedRows ?? 0n) > 0;
  }

  async setBalanceById({
    id,
    balance,
    tx
  }: { id: string; balance: number } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ balance })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async claimPositiveBalanceToZero({
    id,
    tx
  }: { id: string } & DbWriteOptions): Promise<number | null> {
    const writeTx = this.prepareWriteTx(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) =>
          db.selectFrom(TeamTableName).select(['_id', 'balance']).where('_id', '=', normalizedId)
      });
      const existing = locked[0];
      if (existing === undefined || existing.balance === null) {
        return null;
      }

      const rawBalance = Number(existing.balance);
      if (!(rawBalance > 0)) {
        return null;
      }

      const claimedBalance = this.parseRow(
        { balance: rawBalance },
        TeamClaimedBalanceReadSchema
      ).balance;

      const res = await executor
        .updateTable(TeamTableName)
        .set({ balance: 0 })
        .where('_id', '=', normalizedId)
        .where('balance', '>', 0)
        .executeTakeFirst();

      return Number(res.numUpdatedRows ?? 0n) > 0 ? claimedBalance : null;
    });
  }

  async incrementBalanceById({
    id,
    amount,
    tx
  }: { id: string; amount: number } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({
        balance: sql<number>`COALESCE(${sql.ref('balance')}, 0) + ${amount}`
      })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async updateWecomPermanentCodeById({
    id,
    permanentCode,
    tx
  }: { id: string; permanentCode: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ wecom_permanent_code: sqlOceanBaseUtf8Bin(permanentCode) })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async reserveWecomLicensePendingCapacityById({
    id,
    delta,
    tx
  }: { id: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDelta = PositiveIntDeltaSchema.parse(delta);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({
        wecom_license_pending_capacity: sql<number>`COALESCE(${sql.ref('wecom_license_pending_capacity')}, 0) + ${validDelta}`
      })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async releaseWecomLicensePendingCapacityById({
    id,
    delta,
    tx
  }: { id: string; delta: number } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validDelta = PositiveIntDeltaSchema.parse(delta);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({
        wecom_license_pending_capacity: sql<number>`GREATEST(0, COALESCE(${sql.ref('wecom_license_pending_capacity')}, 0) - ${validDelta})`
      })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async incrementWecomLicenseCapacityById({
    id,
    delta,
    releasePendingDelta = 0,
    tx
  }: {
    id: string;
    delta: number;
    releasePendingDelta?: number;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validReleaseDelta = NonNegativeIntDeltaSchema.parse(releasePendingDelta);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({
        wecom_license_capacity: sql<number>`COALESCE(${sql.ref('wecom_license_capacity')}, 0) + ${delta}`,
        ...(validReleaseDelta > 0
          ? {
              wecom_license_pending_capacity: sql<number>`GREATEST(0, COALESCE(${sql.ref('wecom_license_pending_capacity')}, 0) - ${validReleaseDelta})`
            }
          : {})
      })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async touchExportDatasetLimitById({
    id,
    now = new Date(),
    tx
  }: { id: string; now?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validNow = PersistedDateSchema.parse(now);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ last_export_dataset_time: validNow })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async isExportDatasetLimitAllowed({
    id,
    cutoff,
    tx,
    useReadReplica
  }: { id: string; cutoff: Date } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoff);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where((eb) =>
        eb.or([
          eb('last_export_dataset_time', 'is', null),
          eb('last_export_dataset_time', '<=', validCutoff)
        ])
      )
      .executeTakeFirst();

    return row !== undefined;
  }

  async touchWebSyncLimitById({
    id,
    now = new Date(),
    tx
  }: { id: string; now?: Date } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validNow = PersistedDateSchema.parse(now);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ last_website_sync_time: validNow })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async clearWebSyncLimitById({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(TeamTableName)
      .set({ last_website_sync_time: null })
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return Number(res.numUpdatedRows ?? 0n) > 0;
  }

  async isWebSyncLimitAllowed({
    id,
    cutoff,
    tx,
    useReadReplica
  }: { id: string; cutoff: Date } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const validCutoff = PersistedDateSchema.parse(cutoff);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(TeamTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where((eb) =>
        eb.or([
          eb('last_website_sync_time', 'is', null),
          eb('last_website_sync_time', '<=', validCutoff)
        ])
      )
      .executeTakeFirst();

    return row !== undefined;
  }
}
