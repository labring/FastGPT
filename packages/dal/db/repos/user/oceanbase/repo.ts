import { createHash } from 'node:crypto';
import { sql, type InsertObject, type SqlBool, type UpdateObject } from 'kysely';
import z from 'zod';
import { LangEnum } from '@fastgpt/global/common/i18n/type';
import {
  createEntityId,
  normalizeEntityId,
  toUniqueEntityIds
} from '@fastgpt/global/common/string/entityId';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { accountCancellationAnonymizedUsernameReg } from '@fastgpt/global/support/user/account/cancellation/utils';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  AdminUserStatusFilterSchema,
  UserStatusWriteSchema,
  type AdminUserStatusFilterType
} from '@fastgpt/global/support/user/type';
import { ALLOWED_AUTH_USER_STATUSES, hasStoredPassword } from '@fastgpt/global/support/user/utils';
import { DbUniqueConflictError } from '../../../errors';
import {
  chunkOceanBaseByParamBudget,
  compareOceanBaseUtf8,
  DEFAULT_OCEANBASE_MAX_BIND_PARAMS,
  escapeOceanBaseLikePattern,
  OceanBaseRepositoryBase,
  parseOceanBaseJsonColumn,
  sqlLikeWithEscape,
  sqlOceanBaseBinary,
  sqlOceanBaseUtf8Bin
} from '../../../oceanbase/base';
import {
  clampQueryLimit,
  clampQueryOffset,
  dedupeNonEmptyStrings,
  omitUndefinedFields,
  PersistedDateSchema
} from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbReadOptions, DbSession, DbWriteOptions } from '../../../types';
import {
  CreateUserWriteSchema,
  DEFAULT_USER_PAGE_LIMIT,
  hashUserPasswordForStorage,
  MAX_USER_PAGE_LIMIT,
  UpdateUserProfileWriteSchema,
  UserAdminListItemReadSchema,
  UserCancellationProfileReadSchema,
  UserContactReadSchema,
  UserDashboardBucketReadSchema,
  UserDetailReadSchema,
  UserFastgptSemReadSchema,
  UserIdentityStatusReadSchema,
  UserIdReadSchema,
  UserInformTargetReadSchema,
  UserLanguageReadSchema,
  UserLoginReadSchema,
  UserPasswordCheckReadSchema,
  UserPasswordVerificationReadSchema,
  UserReadSchema,
  UserRunningInfoReadSchema,
  UserSessionIdentityReadSchema,
  UserStatusReadSchema,
  UserTimezoneReadSchema,
  UserUsernameReadSchema,
  type CreateUserWriteInput,
  type UpdateUserProfileWriteInput,
  type UserAdminListItemDTO,
  type UserCancellationProfileDTO,
  type UserContactDTO,
  type UserDashboardBucketDTO,
  type UserDashboardGranularity,
  type UserDetailDTO,
  type UserDTO,
  type UserFastgptSemDTO,
  type UserIdentityStatusDTO,
  type UserInformTargetDTO,
  type UserLanguageDTO,
  type UserLoginDTO,
  type UserPasswordCheckDTO,
  type UserPasswordVerificationDTO,
  type UserRepository,
  type UserRunningInfoDTO,
  type UserSessionIdentityDTO,
  type UserStatus,
  type UserStatusDTO,
  type UserTimezoneDTO,
  type UserUsernameDTO
} from '../repo.type';
import { AggregateRegistrationArgsSchema } from '../shared';
import {
  UserTableName,
  type UserDatabase,
  type UserInsertRow,
  type UserOceanBaseRow
} from './table';

const hashUsername = (username: string): string =>
  createHash('sha256').update(username, 'utf8').digest('hex');

// 按 Buffer 十六进制绑定 JSON 文本，避免 NO_BACKSLASH_ESCAPES 会话下引号反斜杠触发 ERROR 3140。
const encodeJsonParam = (jsonText: string) =>
  sql<string>`CAST(CONVERT(${Buffer.from(jsonText, 'utf8')} USING utf8mb4) AS JSON)`;

// 写库时以 Buffer 十六进制绑定 SHA2 生成列源字符串与 JSON 列，保证任意 sql_mode 下无损落库且保留 plain row 供 mapFullRow 复用。
const toUserInsertValues = (
  row: UserInsertRow
): InsertObject<UserDatabase, typeof UserTableName> => ({
  ...row,
  username: sqlOceanBaseUtf8Bin(row.username),
  contact: row.contact !== null ? sqlOceanBaseUtf8Bin(row.contact) : null,
  fastgpt_sem:
    typeof row.fastgpt_sem === 'string' ? encodeJsonParam(row.fastgpt_sem) : row.fastgpt_sem,
  tags: typeof row.tags === 'string' ? encodeJsonParam(row.tags) : row.tags,
  meta: typeof row.meta === 'string' ? encodeJsonParam(row.meta) : row.meta
});

// 先命中 STORED SHA-256 哈希唯一索引，再按 BINARY 字节精确比对，规避 utf8mb4_bin PAD SPACE 尾空格误撞与哈希碰撞。
const exactUsernameEquals = (username: string) =>
  sql<SqlBool>`CAST(${sql.ref('username')} AS BINARY) = ${sqlOceanBaseBinary(username)}`;

const exactUsernameIn = (usernames: readonly string[]) =>
  sql<SqlBool>`CAST(${sql.ref('username')} AS BINARY) IN (${sql.join(
    usernames.map(sqlOceanBaseBinary)
  )})`;

const USER_ID_CURSOR_BATCH_DEFAULT = 1000;

type ParsedTimezoneMode =
  | { kind: 'fixed'; offsetMinutes: number }
  | { kind: 'iana'; timezone: string };

const parseTimezoneMode = (timezone: string): ParsedTimezoneMode => {
  if (timezone === 'UTC' || timezone === 'GMT') {
    return { kind: 'fixed', offsetMinutes: 0 };
  }
  const match = timezone.match(/^([+-])(\d{2}):(\d{2})$/);
  if (match !== null) {
    const sign = match[1] === '-' ? -1 : 1;
    const hours = Number(match[2]);
    const minutes = Number(match[3]);
    if (hours > 23 || minutes > 59) {
      throw new RangeError(`Invalid timezone offset: ${timezone}`);
    }
    return { kind: 'fixed', offsetMinutes: sign * (hours * 60 + minutes) };
  }
  // 提前校验 IANA 时区合法性，保持与 Mongo $dateToString 非法时区报错一致。
  new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(new Date(0));
  return { kind: 'iana', timezone };
};

const buildBucketSqlExpr = ({
  tzMode,
  granularity
}: {
  tzMode: ParsedTimezoneMode;
  granularity: UserDashboardGranularity;
}) => {
  const timeRef = sql.ref('create_time');
  const localTimeExpr =
    tzMode.kind === 'fixed'
      ? tzMode.offsetMinutes === 0
        ? timeRef
        : sql`TIMESTAMPADD(MINUTE, ${tzMode.offsetMinutes}, ${timeRef})`
      : sql`CONVERT_TZ(${timeRef}, '+00:00', ${tzMode.timezone})`;

  if (granularity === 'quarter') {
    return sql<
      string | null
    >`CONCAT(LPAD(YEAR(${localTimeExpr}), 4, '0'), '-', LPAD((QUARTER(${localTimeExpr}) - 1) * 3 + 1, 2, '0'), '-01')`;
  }
  if (granularity === 'month') {
    return sql<string | null>`DATE_FORMAT(${localTimeExpr}, '%Y-%m-01')`;
  }
  return sql<string | null>`DATE_FORMAT(${localTimeExpr}, '%Y-%m-%d')`;
};

const formatBucketInTimezone = ({
  utcDate,
  timezone,
  granularity
}: {
  utcDate: Date;
  timezone: string;
  granularity: UserDashboardGranularity;
}): string => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(utcDate);

  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  if (granularity === 'quarter') {
    const quarterMonth = String(Math.floor((Number(month) - 1) / 3) * 3 + 1).padStart(2, '0');
    return `${year}-${quarterMonth}-01`;
  }
  if (granularity === 'month') {
    return `${year}-${month}-01`;
  }
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
};

/** `users` 领域仓储的 OceanBase（Kysely + mysql2）实现。 */
export class OceanBaseUserRepository
  extends OceanBaseRepositoryBase<UserDatabase, typeof UserTableName, typeof UserReadSchema>
  implements UserRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      tableName: UserTableName,
      readSchema: UserReadSchema,
      runtime
    });
  }

  private mapUsernameConflict(error: unknown): never {
    if (
      this.isUniqueConflictOnKey({
        error,
        table: UserTableName,
        keyNames: ['fg_users_username']
      })
    ) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: 'username',
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  private mapStatusValue(row: Pick<UserOceanBaseRow, 'status' | 'status_is_null'>) {
    if (row.status !== null) {
      return row.status;
    }
    return row.status_is_null === 1 ? null : undefined;
  }

  private mapContactValue(row: Pick<UserOceanBaseRow, 'contact' | 'contact_is_null'>) {
    if (row.contact !== null) {
      return row.contact;
    }
    return row.contact_is_null === 1 ? null : undefined;
  }

  private mapFullRow(row: UserInsertRow) {
    const parsedMeta = parseOceanBaseJsonColumn(row.meta);
    const normalizedMeta = isPlainRecord(parsedMeta)
      ? {
          ...parsedMeta,
          ...(row.wecom_license_activated !== null
            ? { isActivatedWecomLicense: row.wecom_license_activated === 1 }
            : {})
        }
      : row.wecom_license_activated !== null
        ? { isActivatedWecomLicense: row.wecom_license_activated === 1 }
        : parsedMeta;

    return {
      _id: row._id,
      username: row.username,
      status: this.mapStatusValue(row),
      createTime: row.create_time ?? undefined,
      passwordUpdateTime: row.password_update_time ?? undefined,
      openaiAccount: parseOceanBaseJsonColumn(row.openai_account),
      timezone: row.timezone ?? undefined,
      language: row.language ?? undefined,
      lastLoginTmbId: row.last_login_tmb_id ?? undefined,
      fastgpt_sem: parseOceanBaseJsonColumn(row.fastgpt_sem),
      phonePrefix: row.phone_prefix ?? undefined,
      contact: this.mapContactValue(row),
      tags: parseOceanBaseJsonColumn(row.tags),
      meta: normalizedMeta,
      avatar: row.avatar ?? undefined
    };
  }

  private buildCreateRow(input: CreateUserWriteInput): UserInsertRow {
    const parsed = CreateUserWriteSchema.parse(input);
    const id = parsed._id !== undefined ? normalizeEntityId(parsed._id) : createEntityId();
    const cleanedFastgptSem =
      parsed.fastgpt_sem !== undefined ? omitUndefinedFields(parsed.fastgpt_sem) : undefined;
    const cleanedMeta = parsed.meta !== undefined ? omitUndefinedFields(parsed.meta) : undefined;

    return {
      _id: id,
      status: parsed.status ?? UserStatusEnum.active,
      status_is_null: 0,
      username: parsed.username,
      password: parsed.password !== undefined ? hashUserPasswordForStorage(parsed.password) : null,
      password_update_time: parsed.passwordUpdateTime ?? null,
      create_time: parsed.createTime ?? new Date(),
      openai_account: null,
      timezone: parsed.timezone ?? 'Asia/Shanghai',
      language: parsed.language ?? LangEnum.zh_CN,
      last_login_tmb_id:
        parsed.lastLoginTmbId !== undefined ? normalizeEntityId(parsed.lastLoginTmbId) : null,
      fastgpt_sem: cleanedFastgptSem !== undefined ? JSON.stringify(cleanedFastgptSem) : null,
      phone_prefix: parsed.phonePrefix ?? null,
      contact: parsed.contact ?? null,
      contact_is_null: parsed.contact === null ? 1 : 0,
      // 对齐 Mongoose 数组字段默认初始化：省略 tags 时创建返回 []（注销匿名化置 NULL 后回读仍为 undefined）
      tags: JSON.stringify(parsed.tags ?? []),
      meta: cleanedMeta !== undefined ? JSON.stringify(cleanedMeta) : null,
      wecom_license_activated:
        parsed.meta?.isActivatedWecomLicense !== undefined
          ? parsed.meta.isActivatedWecomLicense
            ? 1
            : 0
          : null,
      avatar: parsed.avatar ?? null
    };
  }

  async findIdByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id'])
      .where('username_hash', '=', hashUsername(username))
      .where(() => exactUsernameEquals(username))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(row, UserIdReadSchema)?._id ?? null;
  }

  async findUsernameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserUsernameDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(row, UserUsernameReadSchema);
  }

  async findIdentityStatusById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserIdentityStatusDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'status', 'status_is_null'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row)
          }
        : undefined,
      UserIdentityStatusReadSchema
    );
  }

  async findSessionIdentityById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserSessionIdentityDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'status', 'status_is_null', 'password_update_time'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            passwordUpdateTime: row.password_update_time ?? undefined
          }
        : undefined,
      UserSessionIdentityReadSchema
    );
  }

  async findCancellationProfileById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserCancellationProfileDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'status', 'status_is_null', 'language'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            language: row.language ?? undefined
          }
        : undefined,
      UserCancellationProfileReadSchema
    );
  }

  async findDetailById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserDetailDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select([
        '_id',
        'username',
        'status',
        'status_is_null',
        'timezone',
        'contact',
        'contact_is_null',
        'language',
        'tags',
        'password'
      ])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            timezone: row.timezone ?? undefined,
            contact: this.mapContactValue(row),
            language: row.language ?? undefined,
            tags: parseOceanBaseJsonColumn(row.tags),
            hasPassword: hasStoredPassword(row.password)
          }
        : undefined,
      UserDetailReadSchema
    );
  }

  async findLoginById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select([
        '_id',
        'username',
        'status',
        'status_is_null',
        'last_login_tmb_id',
        'language',
        'contact',
        'contact_is_null',
        'fastgpt_sem'
      ])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            lastLoginTmbId: row.last_login_tmb_id ?? undefined,
            language: row.language ?? undefined,
            contact: this.mapContactValue(row),
            fastgpt_sem: parseOceanBaseJsonColumn(row.fastgpt_sem)
          }
        : undefined,
      UserLoginReadSchema
    );
  }

  async findLoginByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select([
        '_id',
        'username',
        'status',
        'status_is_null',
        'last_login_tmb_id',
        'language',
        'contact',
        'contact_is_null',
        'fastgpt_sem'
      ])
      .where('username_hash', '=', hashUsername(username))
      .where(() => exactUsernameEquals(username))
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            lastLoginTmbId: row.last_login_tmb_id ?? undefined,
            language: row.language ?? undefined,
            contact: this.mapContactValue(row),
            fastgpt_sem: parseOceanBaseJsonColumn(row.fastgpt_sem)
          }
        : undefined,
      UserLoginReadSchema
    );
  }

  async findLoginByCredentials({
    username,
    password,
    tx,
    useReadReplica
  }: { username: string; password: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const encodedPassword = hashUserPasswordForStorage(password);
    const row = await executor
      .selectFrom(UserTableName)
      .select([
        '_id',
        'username',
        'status',
        'status_is_null',
        'last_login_tmb_id',
        'language',
        'contact',
        'contact_is_null',
        'fastgpt_sem'
      ])
      .where('username_hash', '=', hashUsername(username))
      .where(() => exactUsernameEquals(username))
      .where('password', '=', encodedPassword)
      .limit(1)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            lastLoginTmbId: row.last_login_tmb_id ?? undefined,
            language: row.language ?? undefined,
            contact: this.mapContactValue(row),
            fastgpt_sem: parseOceanBaseJsonColumn(row.fastgpt_sem)
          }
        : undefined,
      UserLoginReadSchema
    );
  }

  async findPasswordCheckById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserPasswordCheckDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'password_update_time', 'password'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            passwordUpdateTime: row.password_update_time ?? undefined,
            hasPassword: hasStoredPassword(row.password)
          }
        : undefined,
      UserPasswordCheckReadSchema
    );
  }

  async findPasswordVerificationById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserPasswordVerificationDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'status', 'status_is_null', 'language', 'password'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row),
            language: row.language ?? undefined,
            hasPassword: hasStoredPassword(row.password)
          }
        : undefined,
      UserPasswordVerificationReadSchema
    );
  }

  async findRunningInfoById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserRunningInfoDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'contact', 'contact_is_null', 'timezone'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            contact: this.mapContactValue(row),
            timezone: row.timezone ?? undefined
          }
        : undefined,
      UserRunningInfoReadSchema
    );
  }

  async findTimezoneById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserTimezoneDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'timezone'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, timezone: row.timezone ?? undefined } : undefined,
      UserTimezoneReadSchema
    );
  }

  async findContactById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserContactDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'contact', 'contact_is_null'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            contact: this.mapContactValue(row)
          }
        : undefined,
      UserContactReadSchema
    );
  }

  async findInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserInformTargetDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'username', 'language', 'contact', 'contact_is_null'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? {
            _id: row._id,
            username: row.username,
            language: row.language ?? undefined,
            contact: this.mapContactValue(row)
          }
        : undefined,
      UserInformTargetReadSchema
    );
  }

  async findLanguageById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserLanguageDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'language'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined ? { _id: row._id, language: row.language ?? undefined } : undefined,
      UserLanguageReadSchema
    );
  }

  async findFastgptSemById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserFastgptSemDTO | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return null;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id', 'fastgpt_sem'])
      .where('_id', '=', normalizedId)
      .executeTakeFirst();

    return this.parseNullable(
      row !== undefined
        ? { _id: row._id, fastgpt_sem: parseOceanBaseJsonColumn(row.fastgpt_sem) }
        : undefined,
      UserFastgptSemReadSchema
    );
  }

  async findFirstActivatedWecomLicenseIdByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<string | null> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return null;
    }

    for (const chunk of this.chunkBatch(uniqueIds)) {
      const row = await executor
        .selectFrom(UserTableName)
        .select(['_id'])
        .where('_id', 'in', chunk)
        .where('wecom_license_activated', '=', 1)
        .limit(1)
        .executeTakeFirst();

      if (row !== undefined) {
        return this.parseRow(row, UserIdReadSchema)._id;
      }
    }

    return null;
  }

  async existsByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    if (username.length === 0) {
      return false;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id'])
      .where('username_hash', '=', hashUsername(username))
      .where(() => exactUsernameEquals(username))
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async existsByIdAndStatus({
    id,
    status,
    tx,
    useReadReplica
  }: { id: string; status: UserStatus } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const validStatus = UserStatusWriteSchema.parse(status);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('status', '=', validStatus)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async existsByIdAndPassword({
    id,
    password,
    tx,
    useReadReplica
  }: { id: string; password: string } & DbReadOptions): Promise<boolean> {
    const executor = this.readDb({ tx, useReadReplica });
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const encodedPassword = hashUserPasswordForStorage(password);
    const row = await executor
      .selectFrom(UserTableName)
      .select(['_id'])
      .where('_id', '=', normalizedId)
      .where('password', '=', encodedPassword)
      .limit(1)
      .executeTakeFirst();

    return row !== undefined;
  }

  async countAll(params: DbReadOptions = {}): Promise<number> {
    const executor = this.readDb(params);
    const row = await executor
      .selectFrom(UserTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async countCreatedBefore({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<number> {
    const executor = this.readDb({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(before);
    const row = await executor
      .selectFrom(UserTableName)
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('create_time', '<', validBefore)
      .executeTakeFirstOrThrow();

    return Number(row.count);
  }

  async findUserIdMapByUsernames({
    usernames,
    tx,
    useReadReplica
  }: { usernames: readonly string[] } & DbReadOptions): Promise<Map<string, string>> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUsernames = dedupeNonEmptyStrings(usernames);
    if (uniqueUsernames.length === 0) {
      return new Map();
    }

    const rows: UserUsernameDTO[] = [];
    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueUsernames,
      estimateParams: () => 2,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    })) {
      const chunkRows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username'])
        .where('username_hash', 'in', chunk.map(hashUsername))
        .where(() => exactUsernameIn(chunk))
        .execute();
      rows.push(...this.parseList(chunkRows, UserUsernameReadSchema));
    }

    return new Map(rows.map((user) => [user._id, user.username]));
  }

  async listUsernamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserUsernameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: UserUsernameDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(...this.parseList(rows, UserUsernameReadSchema));
    }

    return results;
  }

  async listUsernamesByUsernames({
    usernames,
    tx,
    useReadReplica
  }: { usernames: readonly string[] } & DbReadOptions): Promise<UserUsernameDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueUsernames = dedupeNonEmptyStrings(usernames);
    if (uniqueUsernames.length === 0) {
      return [];
    }

    const results: UserUsernameDTO[] = [];
    for (const chunk of chunkOceanBaseByParamBudget({
      items: uniqueUsernames,
      estimateParams: () => 2,
      maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
    })) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username'])
        .where('username_hash', 'in', chunk.map(hashUsername))
        .where(() => exactUsernameIn(chunk))
        .execute();
      results.push(...this.parseList(rows, UserUsernameReadSchema));
    }

    return results;
  }

  async listContactsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserContactDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: UserContactDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username', 'contact', 'contact_is_null'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            username: row.username,
            contact: this.mapContactValue(row)
          })),
          UserContactReadSchema
        )
      );
    }

    return results;
  }

  async listStatusesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserStatusDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: UserStatusDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'status', 'status_is_null'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            status: this.mapStatusValue(row)
          })),
          UserStatusReadSchema
        )
      );
    }

    return results;
  }

  async listLanguagesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserLanguageDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const results: UserLanguageDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'language'])
        .where('_id', 'in', chunk)
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            language: row.language ?? undefined
          })),
          UserLanguageReadSchema
        )
      );
    }

    return results;
  }

  async listAllIds(params: DbReadOptions = {}): Promise<string[]> {
    const executor = this.readDb(params);
    const ids: string[] = [];
    let cursor: string | undefined;

    while (true) {
      let query = executor
        .selectFrom(UserTableName)
        .select(['_id'])
        .orderBy('_id', 'asc')
        .limit(USER_ID_CURSOR_BATCH_DEFAULT);

      if (cursor !== undefined) {
        query = query.where('_id', '>', cursor);
      }

      const rows = await query.execute();
      if (rows.length === 0) {
        break;
      }

      for (const row of this.parseList(rows, UserIdReadSchema)) {
        ids.push(row._id);
      }

      const tail = rows[rows.length - 1];
      if (rows.length < USER_ID_CURSOR_BATCH_DEFAULT || tail === undefined) {
        break;
      }
      cursor = tail._id;
    }

    return ids;
  }

  async listIdsByKeyword({
    searchKey,
    ids,
    tx,
    useReadReplica
  }: { searchKey: string; ids?: readonly string[] } & DbReadOptions): Promise<string[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const likePattern = `%${escapeOceanBaseLikePattern(searchKey.toLowerCase())}%`;

    if (ids !== undefined) {
      const uniqueIds = toUniqueEntityIds(ids);
      if (uniqueIds.length === 0) {
        return [];
      }

      const matched: string[] = [];
      for (const chunk of this.chunkBatch(uniqueIds)) {
        const rows = await executor
          .selectFrom(UserTableName)
          .select(['_id'])
          .where('_id', 'in', chunk)
          .where((eb) =>
            eb.or([
              sqlLikeWithEscape(sql`LOWER(${sql.ref('username')})`, likePattern),
              sqlLikeWithEscape(sql`LOWER(${sql.ref('contact')})`, likePattern)
            ])
          )
          .execute();
        for (const item of this.parseList(rows, UserIdReadSchema)) {
          matched.push(item._id);
        }
      }
      return matched;
    }

    const rows = await executor
      .selectFrom(UserTableName)
      .select(['_id'])
      .where((eb) =>
        eb.or([
          sqlLikeWithEscape(sql`LOWER(${sql.ref('username')})`, likePattern),
          sqlLikeWithEscape(sql`LOWER(${sql.ref('contact')})`, likePattern)
        ])
      )
      .execute();

    return this.parseList(rows, UserIdReadSchema).map((item) => item._id);
  }

  async listContactsByIdsOrKeyword({
    includedIds,
    scopeIds,
    searchKey,
    tx,
    useReadReplica
  }: {
    includedIds: readonly string[];
    scopeIds: readonly string[];
    searchKey: string;
  } & DbReadOptions): Promise<UserContactDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIncludedIds = toUniqueEntityIds(includedIds);
    const uniqueScopeIds = toUniqueEntityIds(scopeIds);
    const likePattern = `%${escapeOceanBaseLikePattern(searchKey.toLowerCase())}%`;

    const unionMap = new Map<string, UserContactDTO>();

    for (const chunk of this.chunkBatch(uniqueIncludedIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username', 'contact', 'contact_is_null'])
        .where('_id', 'in', chunk)
        .execute();
      for (const row of this.parseList(
        rows.map((r) => ({
          _id: r._id,
          username: r.username,
          contact: this.mapContactValue(r)
        })),
        UserContactReadSchema
      )) {
        unionMap.set(row._id, row);
      }
    }

    for (const chunk of this.chunkBatch(uniqueScopeIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username', 'contact', 'contact_is_null'])
        .where('_id', 'in', chunk)
        .where((eb) =>
          eb.or([
            sqlLikeWithEscape(sql`LOWER(${sql.ref('username')})`, likePattern),
            sqlLikeWithEscape(sql`LOWER(${sql.ref('contact')})`, likePattern)
          ])
        )
        .execute();
      for (const row of this.parseList(
        rows.map((r) => ({
          _id: r._id,
          username: r.username,
          contact: this.mapContactValue(r)
        })),
        UserContactReadSchema
      )) {
        unionMap.set(row._id, row);
      }
    }

    return Array.from(unionMap.values());
  }

  async listSyncCandidatesByIdsAndPrefix({
    ids,
    prefix,
    tx,
    useReadReplica
  }: { ids: readonly string[]; prefix: string } & DbReadOptions): Promise<UserIdentityStatusDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return [];
    }

    const prefixPattern = `${escapeOceanBaseLikePattern(prefix)}%`;
    const results: UserIdentityStatusDTO[] = [];
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const rows = await executor
        .selectFrom(UserTableName)
        .select(['_id', 'username', 'status', 'status_is_null'])
        .where('_id', 'in', chunk)
        .where(() => sqlLikeWithEscape('username', prefixPattern))
        .execute();
      results.push(
        ...this.parseList(
          rows.map((row) => ({
            _id: row._id,
            username: row.username,
            status: this.mapStatusValue(row)
          })),
          UserIdentityStatusReadSchema
        )
      );
    }

    return results;
  }

  async findAdminPage({
    userId,
    username,
    statuses,
    offset,
    limit,
    tx,
    useReadReplica
  }: {
    userId?: string;
    username?: string;
    statuses?: readonly AdminUserStatusFilterType[];
    offset: number;
    limit: number;
  } & DbReadOptions): Promise<{ list: UserAdminListItemDTO[]; total: number }> {
    const executor = this.readDb({ tx, useReadReplica });
    const validStatuses =
      statuses !== undefined ? z.array(AdminUserStatusFilterSchema).parse(statuses) : undefined;

    let normalizedUserId: string | undefined;
    if (userId !== undefined) {
      const parsedId = this.tryNormalizeId(userId);
      if (parsedId === null) {
        return { list: [], total: 0 };
      }
      normalizedUserId = parsedId;
    }

    const effectiveStatuses =
      validStatuses && validStatuses.length > 0 ? Array.from(new Set(validStatuses)) : undefined;

    const safeOffset = clampQueryOffset(offset);
    const safeLimit = clampQueryLimit(limit, {
      defaultLimit: DEFAULT_USER_PAGE_LIMIT,
      maxLimit: MAX_USER_PAGE_LIMIT
    });
    const usernameLikePattern =
      username !== undefined && username.length > 0
        ? `%${escapeOceanBaseLikePattern(username.toLowerCase())}%`
        : undefined;

    const buildFilteredQuery = () => {
      let query = executor.selectFrom(UserTableName);
      if (normalizedUserId !== undefined) {
        query = query.where('_id', '=', normalizedUserId);
      }
      if (usernameLikePattern !== undefined) {
        query = query.where(() =>
          sqlLikeWithEscape(sql`LOWER(${sql.ref('username')})`, usernameLikePattern)
        );
      }
      if (effectiveStatuses !== undefined) {
        query = query.where((eb) =>
          eb.or(
            effectiveStatuses.map((statusItem) =>
              statusItem === 'cancelled'
                ? sql<SqlBool>`REGEXP_LIKE(${sql.ref('username')}, ${sqlOceanBaseUtf8Bin(accountCancellationAnonymizedUsernameReg.source)}, 'c')`
                : eb('status', '=', statusItem)
            )
          )
        );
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
        buildFilteredQuery()
          .select([
            '_id',
            'username',
            'contact',
            'contact_is_null',
            'avatar',
            'status',
            'status_is_null',
            'create_time'
          ])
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
          username: row.username,
          contact: this.mapContactValue(row),
          avatar: row.avatar ?? undefined,
          status: this.mapStatusValue(row),
          createTime: row.create_time ?? undefined
        })),
        UserAdminListItemReadSchema
      )
    };
  }

  async aggregateRegistrationBuckets({
    startTime,
    timezone,
    granularity,
    tx,
    useReadReplica
  }: {
    startTime: Date;
    timezone: string;
    granularity: UserDashboardGranularity;
  } & DbReadOptions): Promise<UserDashboardBucketDTO[]> {
    const executor = this.readDb({ tx, useReadReplica });
    const parsed = AggregateRegistrationArgsSchema.parse({
      startTime,
      timezone,
      granularity
    });
    const tzMode = parseTimezoneMode(parsed.timezone);
    const bucketExpr = buildBucketSqlExpr({
      tzMode,
      granularity: parsed.granularity
    });

    const rows = await executor
      .selectFrom(UserTableName)
      .select([bucketExpr.as('bucket_key'), (eb) => eb.fn.countAll<string>().as('count')])
      .where('create_time', '>=', parsed.startTime)
      .groupBy('bucket_key')
      .orderBy('bucket_key', 'asc')
      .execute();

    // 当目标 OceanBase 实例未装载 IANA 时区表时 CONVERT_TZ 返回 NULL，回落 15 分钟 UTC 切片并在应用侧按 Intl 重分桶。
    if (tzMode.kind === 'iana' && rows.some((row) => row.bucket_key === null)) {
      const utcHourExpr = sql<string>`DATE_FORMAT(${sql.ref('create_time')}, '%Y-%m-%d %H')`;
      const quarterSlotExpr = sql<number>`FLOOR(MINUTE(${sql.ref('create_time')}) / 15)`;
      const sliceRows = await executor
        .selectFrom(UserTableName)
        .select([
          utcHourExpr.as('utc_hour'),
          quarterSlotExpr.as('quarter_slot'),
          (eb) => eb.fn.countAll<string>().as('count')
        ])
        .where('create_time', '>=', parsed.startTime)
        .groupBy(['utc_hour', 'quarter_slot'])
        .orderBy('utc_hour', 'asc')
        .orderBy('quarter_slot', 'asc')
        .execute();

      const bucketTotals = new Map<string, number>();
      for (const slice of sliceRows) {
        const minute = String(Number(slice.quarter_slot) * 15).padStart(2, '0');
        const utcDate = new Date(`${slice.utc_hour.replace(' ', 'T')}:${minute}:00.000Z`);
        const bucketKey = formatBucketInTimezone({
          utcDate,
          timezone: tzMode.timezone,
          granularity: parsed.granularity
        });
        bucketTotals.set(bucketKey, (bucketTotals.get(bucketKey) ?? 0) + Number(slice.count));
      }

      const sortedEntries = Array.from(bucketTotals.entries()).sort(([a], [b]) =>
        compareOceanBaseUtf8(a, b)
      );
      return this.parseList(
        sortedEntries.map(([bucketKey, count]) => ({
          date: new Date(`${bucketKey}T00:00:00.000Z`),
          count
        })),
        UserDashboardBucketReadSchema
      );
    }

    return this.parseList(
      rows
        .filter((row): row is { bucket_key: string; count: string } => row.bucket_key !== null)
        .map((row) => ({
          date: new Date(`${row.bucket_key}T00:00:00.000Z`),
          count: Number(row.count)
        })),
      UserDashboardBucketReadSchema
    );
  }

  async create({ data, tx }: { data: CreateUserWriteInput } & DbWriteOptions): Promise<UserDTO> {
    const executor = this.db(tx);
    const row = this.buildCreateRow(data);

    try {
      await this.withUniqueConflict(
        () => executor.insertInto(UserTableName).values(toUserInsertValues(row)).execute(),
        { table: UserTableName }
      );
    } catch (error) {
      this.mapUsernameConflict(error);
    }

    return this.parseRow(this.mapFullRow(row));
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUserWriteInput[] } & DbWriteOptions): Promise<UserDTO[]> {
    const executor = this.db(tx);
    if (items.length === 0) {
      return [];
    }
    void executor;

    const rows = items.map((item) => this.buildCreateRow(item));
    try {
      for (const chunk of chunkOceanBaseByParamBudget({
        items: rows,
        estimateParams: (row) => Object.keys(row).length,
        maxParams: DEFAULT_OCEANBASE_MAX_BIND_PARAMS
      })) {
        await this.withUniqueConflict(
          () => executor.insertInto(UserTableName).values(chunk.map(toUserInsertValues)).execute(),
          { table: UserTableName }
        );
      }
    } catch (error) {
      this.mapUsernameConflict(error);
    }

    return this.parseList(rows.map((row) => this.mapFullRow(row)));
  }

  async markInactiveIfStatusMissing({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const res = await executor
      .updateTable(UserTableName)
      .set({ status: UserStatusEnum.inactive, status_is_null: 0 })
      .where('_id', '=', normalizedId)
      .where('status', 'is', null)
      .where('status_is_null', '=', 0)
      .executeTakeFirst();

    return Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n) === 1;
  }

  async updatePasswordWithStatusGuard({
    id,
    password,
    passwordUpdateTime,
    expectedStatus,
    excludeStatus,
    requireUsername,
    nextStatus,
    language,
    tx
  }: {
    id: string;
    password: string;
    passwordUpdateTime: Date;
    expectedStatus?: UserStatus;
    excludeStatus?: UserStatus;
    requireUsername?: string;
    nextStatus?: UserStatus;
    language?: string;
  } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const validPasswordTime = PersistedDateSchema.parse(passwordUpdateTime);
    const validExpectedStatus =
      expectedStatus !== undefined ? UserStatusWriteSchema.parse(expectedStatus) : undefined;
    const validExcludeStatus =
      excludeStatus !== undefined ? UserStatusWriteSchema.parse(excludeStatus) : undefined;
    const validNextStatus =
      nextStatus !== undefined ? UserStatusWriteSchema.parse(nextStatus) : undefined;
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    let query = executor
      .updateTable(UserTableName)
      .set({
        password: hashUserPasswordForStorage(password),
        password_update_time: validPasswordTime,
        ...(validNextStatus !== undefined ? { status: validNextStatus, status_is_null: 0 } : {}),
        ...(language !== undefined ? { language } : {})
      })
      .where('_id', '=', normalizedId);

    if (requireUsername !== undefined) {
      query = query
        .where('username_hash', '=', hashUsername(requireUsername))
        .where(() => exactUsernameEquals(requireUsername));
    }

    if (validExpectedStatus !== undefined) {
      query = query.where('status', '=', validExpectedStatus);
    } else if (validExcludeStatus !== undefined) {
      const allowedStatuses = ALLOWED_AUTH_USER_STATUSES.filter(
        (status) => status !== validExcludeStatus
      );
      if (allowedStatuses.includes(UserStatusEnum.active)) {
        // 仅兼容字段缺失（status IS NULL 且 status_is_null = 0），显式 null 在读模型中为 'unknown' 不能走缺省放行
        query = query.where((eb) =>
          eb.or([
            eb('status', 'in', allowedStatuses),
            eb.and([eb('status', 'is', null), eb('status_is_null', '=', 0)])
          ])
        );
      } else if (allowedStatuses.length > 0) {
        query = query.where('status', 'in', allowedStatuses);
      } else {
        return false;
      }
    }

    const res = await query.executeTakeFirst();
    return Number(res.numUpdatedRows ?? 0n) === 1;
  }

  async updateProfileById({
    id,
    data,
    tx
  }: { id: string; data: UpdateUserProfileWriteInput } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const parsed = UpdateUserProfileWriteSchema.parse(data);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    const updateValues: UpdateObject<UserDatabase, typeof UserTableName> = {};
    if (parsed.username !== undefined) {
      updateValues.username = sqlOceanBaseUtf8Bin(parsed.username);
    }
    if (parsed.password !== undefined) {
      updateValues.password = hashUserPasswordForStorage(parsed.password);
    }
    if (parsed.passwordUpdateTime !== undefined) {
      updateValues.password_update_time = parsed.passwordUpdateTime;
    }
    if (parsed.status !== undefined) {
      updateValues.status = parsed.status;
      updateValues.status_is_null = 0;
    }
    if (parsed.timezone !== undefined) {
      updateValues.timezone = parsed.timezone;
    }
    if (parsed.language !== undefined) {
      updateValues.language = parsed.language;
    }
    if (parsed.lastLoginTmbId !== undefined) {
      updateValues.last_login_tmb_id = normalizeEntityId(parsed.lastLoginTmbId);
    }
    if (parsed.contact !== undefined) {
      updateValues.contact = parsed.contact !== null ? sqlOceanBaseUtf8Bin(parsed.contact) : null;
      updateValues.contact_is_null = parsed.contact === null ? 1 : 0;
    }
    if (parsed.fastgpt_sem !== undefined) {
      updateValues.fastgpt_sem = encodeJsonParam(
        JSON.stringify(omitUndefinedFields(parsed.fastgpt_sem))
      );
    }

    if (Object.keys(updateValues).length === 0) {
      return false;
    }

    try {
      const res = await this.withUniqueConflict(
        () =>
          executor
            .updateTable(UserTableName)
            .set(updateValues)
            .where('_id', '=', normalizedId)
            .executeTakeFirst(),
        { table: UserTableName }
      );
      return Number(res.numUpdatedRows ?? 0n) === 1;
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }

  async updateStatusByIds({
    ids,
    status,
    tx
  }: { ids: readonly string[]; status: UserStatus } & DbWriteOptions): Promise<number> {
    const executor = this.db(tx);
    const validStatus = UserStatusWriteSchema.parse(status);
    const uniqueIds = toUniqueEntityIds(ids);
    if (uniqueIds.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(uniqueIds)) {
      const res = await executor
        .updateTable(UserTableName)
        .set({ status: validStatus, status_is_null: 0 })
        .where('_id', 'in', chunk)
        .executeTakeFirst();
      modified += Number(res.numChangedRows ?? res.numUpdatedRows ?? 0n);
    }
    return modified;
  }

  private async updateWecomLicenseWithLock({
    whereField,
    whereValue,
    activated,
    tx
  }: {
    whereField: '_id' | 'username';
    whereValue: string;
    activated: boolean;
    tx?: DbSession;
  }): Promise<boolean> {
    const writeTx = this.prepareWriteTx(tx);
    return writeTx.run(async (executor, activeTx) => {
      const locked = await this.selectForUpdate({
        tx: activeTx,
        skipLocked: false,
        buildQuery: (db) => {
          const base = db.selectFrom(UserTableName).select(['_id', 'meta']);
          return whereField === 'username'
            ? base
                .where('username_hash', '=', hashUsername(whereValue))
                .where(() => exactUsernameEquals(whereValue))
            : base.where('_id', '=', whereValue);
        }
      });
      const existing = locked[0];
      if (existing === undefined) {
        return false;
      }

      const rawMeta = parseOceanBaseJsonColumn(existing.meta);
      const nextMeta = isPlainRecord(rawMeta)
        ? { ...rawMeta, isActivatedWecomLicense: activated }
        : { isActivatedWecomLicense: activated };

      await executor
        .updateTable(UserTableName)
        .set({
          wecom_license_activated: activated ? 1 : 0,
          meta: encodeJsonParam(JSON.stringify(nextMeta))
        })
        .where('_id', '=', existing._id)
        .execute();

      return true;
    });
  }

  async updateWecomLicenseByUsername({
    username,
    activated,
    tx
  }: { username: string; activated: boolean } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    void executor;
    if (username.length === 0) {
      return false;
    }

    return this.updateWecomLicenseWithLock({
      whereField: 'username',
      whereValue: username,
      activated,
      tx
    });
  }

  async updateWecomLicenseById({
    id,
    activated,
    tx
  }: { id: string; activated: boolean } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    void executor;
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    return this.updateWecomLicenseWithLock({
      whereField: '_id',
      whereValue: normalizedId,
      activated,
      tx
    });
  }

  async anonymizeById({
    id,
    username,
    password,
    tx
  }: { id: string; username: string; password: string } & DbWriteOptions): Promise<boolean> {
    const executor = this.db(tx);
    const normalizedId = this.tryNormalizeId(id);
    if (normalizedId === null) {
      return false;
    }

    try {
      const res = await this.withUniqueConflict(
        () =>
          executor
            .updateTable(UserTableName)
            .set({
              status: UserStatusEnum.forbidden,
              status_is_null: 0,
              username: sqlOceanBaseUtf8Bin(username),
              password: hashUserPasswordForStorage(password),
              contact: '',
              contact_is_null: 0,
              phone_prefix: null,
              avatar: null,
              meta: null,
              wecom_license_activated: null,
              tags: null,
              fastgpt_sem: null,
              last_login_tmb_id: null,
              openai_account: null
            })
            .where('_id', '=', normalizedId)
            .executeTakeFirst(),
        { table: UserTableName }
      );
      return Number(res.numUpdatedRows ?? 0n) === 1;
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }
}
