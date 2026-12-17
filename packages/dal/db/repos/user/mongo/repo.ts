import type { FilterQuery, PipelineStage } from 'mongoose';
import z from 'zod';
import { replaceRegChars } from '@fastgpt/global/common/string/tools';
import { PaginationPageSizeLimit } from '@fastgpt/global/openapi/api';
import { accountCancellationAnonymizedUsernameReg } from '@fastgpt/global/support/user/account/cancellation/utils';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import {
  AdminUserStatusFilterSchema,
  UserStatusWriteSchema,
  type AdminUserStatusFilterType
} from '@fastgpt/global/support/user/type';
import { ALLOWED_AUTH_USER_STATUSES, hasStoredPassword } from '@fastgpt/global/support/user/utils';
import { DbUniqueConflictError } from '../../../errors';
import { MongoRepositoryBase } from '../../../mongo/base';
import {
  buildEqOrInFilter,
  getDashboardDateExpression,
  normalizeMongoNumericFields
} from '../../../mongo/query';
import { withLocalReplicaReadOpts, type MongoReadOpts } from '../../../mongo/session';
import { dedupeNonEmptyStrings, omitUndefinedFields, PersistedDateSchema } from '../../../parse';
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
  UserDashboardGranularitySchema,
  UserDetailReadSchema,
  UserFastgptSemReadSchema,
  UserIdentityStatusReadSchema,
  UserSessionIdentityReadSchema,
  type UserSessionIdentityDTO,
  UserIdReadSchema,
  UserInformTargetReadSchema,
  UserLanguageReadSchema,
  UserLoginReadSchema,
  UserPasswordCheckReadSchema,
  UserPasswordVerificationReadSchema,
  UserReadSchema,
  UserRunningInfoReadSchema,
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
  type UserStatus,
  type UserStatusDTO,
  type UserTimezoneDTO,
  type UserUsernameDTO
} from '../repo.type';
import { userMongoCollection, type UserMongoDoc } from './schema';

const USER_ID_PROJECTION = { _id: 1 } as const;
const USER_USERNAME_PROJECTION = { _id: 1, username: 1 } as const;
const USER_STATUS_PROJECTION = { _id: 1, status: 1 } as const;
const USER_IDENTITY_STATUS_PROJECTION = { _id: 1, username: 1, status: 1 } as const;
const USER_SESSION_IDENTITY_PROJECTION = {
  ...USER_IDENTITY_STATUS_PROJECTION,
  passwordUpdateTime: 1
} as const;
const USER_CANCELLATION_PROFILE_PROJECTION = {
  _id: 1,
  username: 1,
  status: 1,
  language: 1
} as const;
const USER_CONTACT_PROJECTION = { _id: 1, username: 1, contact: 1 } as const;
const USER_RUNNING_INFO_PROJECTION = { _id: 1, username: 1, contact: 1, timezone: 1 } as const;
const USER_TIMEZONE_PROJECTION = { _id: 1, timezone: 1 } as const;
const USER_LANGUAGE_PROJECTION = { _id: 1, language: 1 } as const;
const USER_INFORM_TARGET_PROJECTION = { _id: 1, username: 1, language: 1, contact: 1 } as const;
const USER_FASTGPT_SEM_PROJECTION = { _id: 1, fastgpt_sem: 1 } as const;
const USER_PASSWORD_CHECK_PROJECTION = {
  _id: 1,
  username: 1,
  passwordUpdateTime: 1,
  password: 1
} as const;
const USER_PASSWORD_VERIFICATION_PROJECTION = {
  _id: 1,
  username: 1,
  status: 1,
  language: 1,
  password: 1
} as const;
const USER_DETAIL_PROJECTION = {
  _id: 1,
  username: 1,
  status: 1,
  timezone: 1,
  contact: 1,
  language: 1,
  tags: 1,
  password: 1
} as const;
const USER_LOGIN_PROJECTION = {
  _id: 1,
  username: 1,
  status: 1,
  lastLoginTmbId: 1,
  language: 1,
  contact: 1,
  fastgpt_sem: 1
} as const;
const USER_ADMIN_LIST_PROJECTION = {
  _id: 1,
  username: 1,
  contact: 1,
  avatar: 1,
  status: 1,
  createTime: 1
} as const;

const USER_ID_CURSOR_BATCH_DEFAULT = 1000;
const USER_ID_CURSOR_BATCH_MAX = 2000;

const AggregateRegistrationArgsSchema = z.object({
  startTime: PersistedDateSchema,
  timezone: z.string().trim().min(1),
  granularity: UserDashboardGranularitySchema
});

const toHasPasswordDoc = (doc: { password?: unknown } & Record<string, unknown>) => {
  const { password, ...rest } = doc;
  return {
    ...rest,
    hasPassword: hasStoredPassword(password)
  };
};

/** `users` 领域仓储的 MongoDB 实现（Phase 1A Mongo 先行收口）。 */
export class MongoUserRepository
  extends MongoRepositoryBase<UserMongoDoc, typeof UserReadSchema>
  implements UserRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: userMongoCollection,
      readSchema: UserReadSchema,
      runtime
    });
  }

  protected override readOpts({
    tx,
    useReadReplica,
    forcePrimary = useReadReplica === false
  }: {
    tx?: DbSession;
    useReadReplica?: boolean;
    forcePrimary?: boolean;
  } = {}): MongoReadOpts {
    return withLocalReplicaReadOpts(
      super.readOpts({
        tx,
        useReadReplica,
        forcePrimary
      }),
      useReadReplica
    );
  }

  private mapUsernameConflict(error: unknown): never {
    if (this.isUniqueConflictOnFields({ error, fields: ['username'], strict: true })) {
      throw new DbUniqueConflictError({
        table: this.tableName,
        constraint: 'username',
        cause: error instanceof DbUniqueConflictError ? error.cause : error
      });
    }
    throw error;
  }

  private buildCreateInsertDoc(input: CreateUserWriteInput): Record<string, unknown> {
    const parsed = CreateUserWriteSchema.parse(input);
    return omitUndefinedFields({
      _id: parsed._id !== undefined ? this.oid(parsed._id) : undefined,
      username: parsed.username,
      password:
        parsed.password !== undefined ? hashUserPasswordForStorage(parsed.password) : undefined,
      // 显式对齐 Mongo Schema default: active，确保 create/createMany 写入返回严格合法枚举值。
      status: parsed.status ?? UserStatusEnum.active,
      passwordUpdateTime: parsed.passwordUpdateTime,
      createTime: parsed.createTime,
      timezone: parsed.timezone,
      language: parsed.language,
      lastLoginTmbId:
        parsed.lastLoginTmbId !== undefined ? this.oid(parsed.lastLoginTmbId) : undefined,
      fastgpt_sem:
        parsed.fastgpt_sem !== undefined ? omitUndefinedFields(parsed.fastgpt_sem) : undefined,
      phonePrefix: parsed.phonePrefix,
      contact: parsed.contact,
      tags: parsed.tags,
      meta: parsed.meta !== undefined ? omitUndefinedFields(parsed.meta) : undefined,
      avatar: parsed.avatar
    });
  }

  async findIdByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ username }, USER_ID_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserIdReadSchema)?._id ?? null;
  }

  async findUsernameById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserUsernameDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_USERNAME_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserUsernameReadSchema);
  }

  async findIdentityStatusById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserIdentityStatusDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_IDENTITY_STATUS_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserIdentityStatusReadSchema);
  }

  async findSessionIdentityById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserSessionIdentityDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_SESSION_IDENTITY_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserSessionIdentityReadSchema);
  }

  async findCancellationProfileById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserCancellationProfileDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_CANCELLATION_PROFILE_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserCancellationProfileReadSchema);
  }

  async findDetailById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserDetailDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_DETAIL_PROJECTION, readOpts).lean();
    return this.parseNullable(doc !== null ? toHasPasswordDoc(doc) : null, UserDetailReadSchema);
  }

  async findLoginById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_LOGIN_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserLoginReadSchema);
  }

  async findLoginByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const doc = await this.model.findOne({ username }, USER_LOGIN_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserLoginReadSchema);
  }

  async findLoginByCredentials({
    username,
    password,
    tx,
    useReadReplica
  }: { username: string; password: string } & DbReadOptions): Promise<UserLoginDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (username.length === 0) {
      return null;
    }

    const encodedPassword = hashUserPasswordForStorage(password);
    const doc = await this.model
      .findOne({ username, password: encodedPassword }, USER_LOGIN_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserLoginReadSchema);
  }

  async findPasswordCheckById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserPasswordCheckDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_PASSWORD_CHECK_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(
      doc !== null ? toHasPasswordDoc(doc) : null,
      UserPasswordCheckReadSchema
    );
  }

  async findPasswordVerificationById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserPasswordVerificationDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_PASSWORD_VERIFICATION_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(
      doc !== null ? toHasPasswordDoc(doc) : null,
      UserPasswordVerificationReadSchema
    );
  }

  async findRunningInfoById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserRunningInfoDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_RUNNING_INFO_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserRunningInfoReadSchema);
  }

  async findTimezoneById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserTimezoneDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_TIMEZONE_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserTimezoneReadSchema);
  }

  async findContactById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserContactDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_CONTACT_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserContactReadSchema);
  }

  async findInformTargetById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserInformTargetDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_INFORM_TARGET_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserInformTargetReadSchema);
  }

  async findLanguageById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserLanguageDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model.findOne({ _id: idOid }, USER_LANGUAGE_PROJECTION, readOpts).lean();
    return this.parseNullable(doc, UserLanguageReadSchema);
  }

  async findFastgptSemById({
    id,
    tx,
    useReadReplica
  }: { id: string } & DbReadOptions): Promise<UserFastgptSemDTO | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return null;
    }

    const doc = await this.model
      .findOne({ _id: idOid }, USER_FASTGPT_SEM_PROJECTION, readOpts)
      .lean();
    return this.parseNullable(doc, UserFastgptSemReadSchema);
  }

  async findFirstActivatedWecomLicenseIdByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<string | null> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return null;
    }

    for (const chunk of this.chunkBatch(oids)) {
      const doc = await this.model
        .findOne(
          {
            _id: buildEqOrInFilter(chunk),
            'meta.isActivatedWecomLicense': true
          },
          USER_ID_PROJECTION,
          readOpts
        )
        .lean();
      if (doc !== null) {
        return this.parseRow(doc, UserIdReadSchema)._id;
      }
    }
    return null;
  }

  async existsByUsername({
    username,
    tx,
    useReadReplica
  }: { username: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    if (username.length === 0) {
      return false;
    }

    const doc = await this.model.findOne({ username }, USER_ID_PROJECTION, readOpts).lean();
    return doc !== null;
  }

  async existsByIdAndStatus({
    id,
    status,
    tx,
    useReadReplica
  }: { id: string; status: UserStatus } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validStatus = UserStatusWriteSchema.parse(status);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const doc = await this.model
      .findOne({ _id: idOid, status: validStatus }, USER_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async existsByIdAndPassword({
    id,
    password,
    tx,
    useReadReplica
  }: { id: string; password: string } & DbReadOptions): Promise<boolean> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const encodedPassword = hashUserPasswordForStorage(password);
    const doc = await this.model
      .findOne({ _id: idOid, password: encodedPassword }, USER_ID_PROJECTION, readOpts)
      .lean();
    return doc !== null;
  }

  async countAll(params: DbReadOptions = {}): Promise<number> {
    const readOpts = this.readOpts(params);
    return this.model.countDocuments({}, readOpts);
  }

  async countCreatedBefore({
    before,
    tx,
    useReadReplica
  }: { before: Date } & DbReadOptions): Promise<number> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validBefore = PersistedDateSchema.parse(before);
    return this.model.countDocuments({ createTime: { $lt: validBefore } }, readOpts);
  }

  async findUserIdMapByUsernames({
    usernames,
    tx,
    useReadReplica
  }: { usernames: readonly string[] } & DbReadOptions): Promise<Map<string, string>> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueUsernames = dedupeNonEmptyStrings(usernames);
    if (uniqueUsernames.length === 0) {
      return new Map();
    }

    const parsed = await this.findManyByInChunks({
      values: uniqueUsernames,
      buildFilter: (usernameFilter) => ({ username: usernameFilter }),
      projection: USER_USERNAME_PROJECTION,
      readSchema: UserUsernameReadSchema,
      readOpts
    });
    return new Map(parsed.map((user) => [user._id, user.username]));
  }

  async listUsernamesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserUsernameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: USER_USERNAME_PROJECTION,
      readSchema: UserUsernameReadSchema,
      readOpts
    });
  }

  async listUsernamesByUsernames({
    usernames,
    tx,
    useReadReplica
  }: { usernames: readonly string[] } & DbReadOptions): Promise<UserUsernameDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const uniqueUsernames = dedupeNonEmptyStrings(usernames);
    if (uniqueUsernames.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: uniqueUsernames,
      buildFilter: (usernameFilter) => ({ username: usernameFilter }),
      projection: USER_USERNAME_PROJECTION,
      readSchema: UserUsernameReadSchema,
      readOpts
    });
  }

  async listContactsByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserContactDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: USER_CONTACT_PROJECTION,
      readSchema: UserContactReadSchema,
      readOpts
    });
  }

  async listStatusesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserStatusDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: USER_STATUS_PROJECTION,
      readSchema: UserStatusReadSchema,
      readOpts
    });
  }

  async listLanguagesByIds({
    ids,
    tx,
    useReadReplica
  }: { ids: readonly string[] } & DbReadOptions): Promise<UserLanguageDTO[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({ _id: idFilter }),
      projection: USER_LANGUAGE_PROJECTION,
      readSchema: UserLanguageReadSchema,
      readOpts
    });
  }

  async listAllIds(params: DbReadOptions = {}): Promise<string[]> {
    const readOpts = this.readOpts(params);
    const rows = await this.findAllByIdCursor({
      projection: USER_ID_PROJECTION,
      defaultBatchSize: USER_ID_CURSOR_BATCH_DEFAULT,
      maxBatchSize: USER_ID_CURSOR_BATCH_MAX,
      readSchema: UserIdReadSchema,
      readOpts
    });
    return rows.map((row) => row._id);
  }

  async listIdsByKeyword({
    searchKey,
    ids,
    tx,
    useReadReplica
  }: { searchKey: string; ids?: readonly string[] } & DbReadOptions): Promise<string[]> {
    const readOpts = this.readOpts({ tx, useReadReplica });
    const keywordRegex = new RegExp(replaceRegChars(searchKey), 'i');

    if (ids !== undefined) {
      const oids = this.validUniqueOids(ids);
      if (oids.length === 0) {
        return [];
      }
      const matched = await this.findManyByInChunks({
        values: oids,
        buildFilter: (idFilter) => ({
          _id: idFilter,
          $or: [{ username: keywordRegex }, { contact: keywordRegex }]
        }),
        projection: USER_ID_PROJECTION,
        readSchema: UserIdReadSchema,
        readOpts
      });
      return matched.map((item) => item._id);
    }

    const docs = await this.model
      .find(
        {
          $or: [{ username: keywordRegex }, { contact: keywordRegex }]
        },
        USER_ID_PROJECTION,
        readOpts
      )
      .lean();
    return this.parseList(docs, UserIdReadSchema).map((item) => item._id);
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const includedOids = this.validUniqueOids(includedIds);
    const scopeOids = this.validUniqueOids(scopeIds);
    const keywordRegex = new RegExp(replaceRegChars(searchKey), 'i');

    const unionMap = new Map<string, UserContactDTO>();
    if (includedOids.length > 0) {
      const directRows = await this.findManyByInChunks({
        values: includedOids,
        buildFilter: (idFilter) => ({ _id: idFilter }),
        projection: USER_CONTACT_PROJECTION,
        readSchema: UserContactReadSchema,
        readOpts
      });
      for (const row of directRows) {
        unionMap.set(row._id, row);
      }
    }

    if (scopeOids.length > 0) {
      const matchedRows = await this.findManyByInChunks({
        values: scopeOids,
        buildFilter: (idFilter) => ({
          _id: idFilter,
          $or: [{ username: keywordRegex }, { contact: keywordRegex }]
        }),
        projection: USER_CONTACT_PROJECTION,
        readSchema: UserContactReadSchema,
        readOpts
      });
      for (const row of matchedRows) {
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return [];
    }

    const prefixRegex = new RegExp(`^${replaceRegChars(prefix)}`);
    return this.findManyByInChunks({
      values: oids,
      buildFilter: (idFilter) => ({
        _id: idFilter,
        username: { $regex: prefixRegex }
      }),
      projection: USER_IDENTITY_STATUS_PROJECTION,
      readSchema: UserIdentityStatusReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const validStatuses =
      statuses !== undefined ? z.array(AdminUserStatusFilterSchema).parse(statuses) : undefined;

    let userOid: ReturnType<MongoUserRepository['oid']> | undefined;
    if (userId !== undefined) {
      const parsedOid = this.tryOid(userId);
      if (parsedOid === null) {
        return { list: [], total: 0 };
      }
      userOid = parsedOid;
    }

    const effectiveStatuses =
      validStatuses && validStatuses.length > 0 ? Array.from(new Set(validStatuses)) : undefined;
    const statusMatches = effectiveStatuses?.map((status) =>
      status === 'cancelled' ? { username: accountCancellationAnonymizedUsernameReg } : { status }
    );

    const filter: FilterQuery<UserMongoDoc> = {
      ...(userOid !== undefined ? { _id: userOid } : {}),
      ...(username !== undefined && username.length > 0
        ? { username: new RegExp(replaceRegChars(username), 'i') }
        : {}),
      ...(statusMatches !== undefined ? { $or: statusMatches } : {})
    };

    return this.findOffsetPage({
      filter,
      projection: USER_ADMIN_LIST_PROJECTION,
      sort: { _id: -1 },
      offset,
      limit,
      defaultLimit: DEFAULT_USER_PAGE_LIMIT,
      maxLimit: Math.min(MAX_USER_PAGE_LIMIT, PaginationPageSizeLimit),
      readSchema: UserAdminListItemReadSchema,
      readOpts
    });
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
    const readOpts = this.readOpts({ tx, useReadReplica });
    const parsed = AggregateRegistrationArgsSchema.parse({
      startTime,
      timezone,
      granularity
    });

    const pipeline: PipelineStage[] = [
      { $match: { createTime: { $gte: parsed.startTime } } },
      {
        $addFields: {
          localTime: getDashboardDateExpression({
            date: '$createTime',
            timezone: parsed.timezone,
            granularity: parsed.granularity
          })
        }
      },
      {
        $group: {
          _id: '$localTime',
          count: { $sum: 1 }
        }
      },
      {
        $project: {
          _id: 0,
          date: { $dateFromString: { dateString: '$_id' } },
          count: 1
        }
      },
      { $sort: { date: 1 } }
    ];

    const rows = await this.model
      .aggregate(pipeline, {
        ...readOpts,
        allowDiskUse: true
      })
      .exec();

    return this.parseList(
      rows.map((row) => normalizeMongoNumericFields(row, ['count'])),
      UserDashboardBucketReadSchema
    );
  }

  async create({ data, tx }: { data: CreateUserWriteInput } & DbWriteOptions): Promise<UserDTO> {
    const txOpts = this.txOpts(tx);
    const doc = this.buildCreateInsertDoc(data);

    try {
      return await this.createOne({ doc, txOpts });
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }

  async createMany({
    items,
    tx
  }: { items: readonly CreateUserWriteInput[] } & DbWriteOptions): Promise<UserDTO[]> {
    const txOpts = this.txOpts(tx);
    if (items.length === 0) {
      return [];
    }

    const docs = items.map((item) => this.buildCreateInsertDoc(item));
    try {
      return await this.insertChunked({ docs, txOpts });
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }

  async markInactiveIfStatusMissing({ id, tx }: { id: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid, status: { $exists: false } },
      { $set: { status: UserStatusEnum.inactive } },
      txOpts
    );
    return (res.modifiedCount ?? 0) === 1;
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
    const txOpts = this.txOpts(tx);
    const validPasswordTime = PersistedDateSchema.parse(passwordUpdateTime);
    const validExpectedStatus =
      expectedStatus !== undefined ? UserStatusWriteSchema.parse(expectedStatus) : undefined;
    const validExcludeStatus =
      excludeStatus !== undefined ? UserStatusWriteSchema.parse(excludeStatus) : undefined;
    const validNextStatus =
      nextStatus !== undefined ? UserStatusWriteSchema.parse(nextStatus) : undefined;
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    // 状态守卫统一要求标量字符串精确匹配；排除特定状态时从共享账号资格白名单派生候选状态，
    // 仅在白名单包含默认 active 时兼容历史缺省 status，防止跨版本未知状态或非标量脏值被误覆盖。
    const buildScalarStatusInExpr = (statuses: readonly UserStatus[]) => ({
      $expr: {
        $and: [
          { $eq: [{ $type: '$status' }, 'string'] },
          { $in: ['$status', { $literal: statuses }] }
        ]
      }
    });
    const statusGuardFilter: FilterQuery<UserMongoDoc> = (() => {
      if (validExpectedStatus !== undefined) {
        return buildScalarStatusInExpr([validExpectedStatus]);
      }
      if (validExcludeStatus === undefined) {
        return {};
      }
      const allowedStatuses = ALLOWED_AUTH_USER_STATUSES.filter(
        (status) => status !== validExcludeStatus
      );
      const scalarMatch = buildScalarStatusInExpr(allowedStatuses);
      return allowedStatuses.includes(UserStatusEnum.active)
        ? { $or: [scalarMatch, { status: { $exists: false } }] }
        : scalarMatch;
    })();
    const filter: FilterQuery<UserMongoDoc> = {
      _id: idOid,
      ...(requireUsername !== undefined ? { username: requireUsername } : {}),
      ...statusGuardFilter
    };

    const setFields = omitUndefinedFields({
      password: hashUserPasswordForStorage(password),
      passwordUpdateTime: validPasswordTime,
      status: validNextStatus,
      language
    });

    const res = await this.model.updateOne(filter, { $set: setFields }, txOpts);
    return (res.matchedCount ?? 0) === 1;
  }

  async updateProfileById({
    id,
    data,
    tx
  }: { id: string; data: UpdateUserProfileWriteInput } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const parsed = UpdateUserProfileWriteSchema.parse(data);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const setFields = omitUndefinedFields({
      username: parsed.username,
      password:
        parsed.password !== undefined ? hashUserPasswordForStorage(parsed.password) : undefined,
      passwordUpdateTime: parsed.passwordUpdateTime,
      status: parsed.status,
      timezone: parsed.timezone,
      language: parsed.language,
      lastLoginTmbId:
        parsed.lastLoginTmbId !== undefined ? this.oid(parsed.lastLoginTmbId) : undefined,
      contact: parsed.contact,
      fastgpt_sem:
        parsed.fastgpt_sem !== undefined ? omitUndefinedFields(parsed.fastgpt_sem) : undefined
    });

    if (Object.keys(setFields).length === 0) {
      return false;
    }

    try {
      const res = await this.withUniqueConflict(() =>
        this.model.updateOne({ _id: idOid }, { $set: setFields }, txOpts)
      );
      return (res.matchedCount ?? 0) === 1;
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }

  async updateStatusByIds({
    ids,
    status,
    tx
  }: { ids: readonly string[]; status: UserStatus } & DbWriteOptions): Promise<number> {
    const txOpts = this.txOpts(tx);
    const validStatus = UserStatusWriteSchema.parse(status);
    const oids = this.validUniqueOids(ids);
    if (oids.length === 0) {
      return 0;
    }

    let modified = 0;
    for (const chunk of this.chunkBatch(oids)) {
      const res = await this.model.updateMany(
        { _id: buildEqOrInFilter(chunk) },
        { $set: { status: validStatus } },
        txOpts
      );
      modified += res.modifiedCount ?? 0;
    }
    return modified;
  }

  async updateWecomLicenseByUsername({
    username,
    activated,
    tx
  }: { username: string; activated: boolean } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    if (username.length === 0) {
      return false;
    }

    const res = await this.model.updateOne(
      { username },
      { $set: { 'meta.isActivatedWecomLicense': activated } },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async updateWecomLicenseById({
    id,
    activated,
    tx
  }: { id: string; activated: boolean } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    const res = await this.model.updateOne(
      { _id: idOid },
      { $set: { 'meta.isActivatedWecomLicense': activated } },
      txOpts
    );
    return (res.matchedCount ?? 0) === 1;
  }

  async anonymizeById({
    id,
    username,
    password,
    tx
  }: { id: string; username: string; password: string } & DbWriteOptions): Promise<boolean> {
    const txOpts = this.txOpts(tx);
    const idOid = this.tryOid(id);
    if (idOid === null) {
      return false;
    }

    try {
      const res = await this.withUniqueConflict(() =>
        this.model.updateOne(
          { _id: idOid },
          {
            $set: {
              status: UserStatusEnum.forbidden,
              username,
              password: hashUserPasswordForStorage(password),
              contact: ''
            },
            $unset: {
              phonePrefix: 1,
              avatar: 1,
              meta: 1,
              tags: 1,
              fastgpt_sem: 1,
              inviterId: 1,
              lastLoginTmbId: 1,
              openaiAccount: 1
            }
          },
          // inviterId 已从 UserMongoSchema 移除；显式 strict: false 防止 Mongoose 静默丢弃历史字段的 $unset。
          { ...txOpts, strict: false }
        )
      );
      return (res.matchedCount ?? 0) === 1;
    } catch (error) {
      this.mapUsernameConflict(error);
    }
  }
}
