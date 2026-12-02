import { buildEqOrInFilter, MongoRepositoryBase } from '../../../mongo/base';
import { dedupeNonEmptyStrings } from '../../../parse';
import type { DbRuntime } from '../../../runtime';
import type { DbSession } from '../../../types';
import { UserLookupReadSchema, type UserLookupRepository } from '../repo.type';
import { userLookupMongoCollection, type UserLookupMongoDoc } from './schema';

const USER_LOOKUP_PROJECTION = { _id: 1, username: 1 } as const;

/** users 的 MongoDB 主体解析仓储实现。 */
export class MongoUserLookupRepository
  extends MongoRepositoryBase<UserLookupMongoDoc, typeof UserLookupReadSchema>
  implements UserLookupRepository
{
  constructor(runtime?: DbRuntime) {
    super({
      collection: userLookupMongoCollection,
      readSchema: UserLookupReadSchema,
      runtime
    });
  }

  /** 按 username 批量查询用户 ID 映射（userId -> username）。 */
  async findUserIdMapByUsernames({
    usernames,
    tx
  }: {
    usernames: readonly string[];
    tx?: DbSession;
  }): Promise<Map<string, string>> {
    const readOpts = this.readOpts({ tx });
    const uniqueUsernames = dedupeNonEmptyStrings(usernames);
    if (uniqueUsernames.length === 0) return new Map();

    const users = await this.model
      .find({ username: buildEqOrInFilter(uniqueUsernames) }, USER_LOOKUP_PROJECTION, readOpts)
      .lean();

    const parsed = this.parseList(users);
    return new Map(parsed.map((user) => [user._id, user.username]));
  }
}
