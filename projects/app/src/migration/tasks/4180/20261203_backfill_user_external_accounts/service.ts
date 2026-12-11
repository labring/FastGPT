import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import type {
  BindUserAccountWriteInput,
  BuiltInExternalAccountType
} from '@fastgpt/dal/db/repos/userAccount/repo.type';
import { isAccountCancellationAnonymizedUsername } from '@fastgpt/global/support/user/account/cancellation/utils';
import { resolveAccountKindByUsername } from '@fastgpt/global/support/user/account/verification/utils';
import { UserCollectionName } from '@fastgpt/global/support/user/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSsoConfigured } from '@fastgpt/service/common/system/sso';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';

const getUsersCollection = () => connectionMongo.connection.collection(UserCollectionName);
export type BackfillEnvironmentFlags = {
  hasSso: boolean;
  hasSaasWecom: boolean;
};

export type LegacyUserBackfillClassification =
  | {
      kind: 'bind';
      type: BuiltInExternalAccountType;
      externalId: string;
      rawUsername: string;
    }
  | { kind: 'skip_ambiguous_wecom' }
  | { kind: 'skip' };

export type UserExternalAccountBackfillBatchResult = {
  backfilledCount: number;
  skippedAmbiguousWecomCount: number;
  failures: Map<string, string>;
};

/**
 * 解析回填所需的实例环境标志（是否开启自建 SSO 与是否配置 SaaS 企微），
 * 用于在首次初始化 checkpoint 时冻结分类口径，确保断点续跑与校验阶段一致。
 */
export const resolveBackfillEnvironmentFlags = async (): Promise<BackfillEnvironmentFlags> => {
  const config = getSystemInstanceConfig();
  const hasSaasWecom = Boolean(config.auth.loginProviders.wecom.suiteId.trim());
  const hasSso = config.proEnv.ssoUrl.trim() ? true : await getSsoConfigured();
  return { hasSso, hasSaasWecom };
};

/**
 * 根据历史 `users.username` 前缀与当前实例配置判定外部身份归属。
 * - 注销匿名账号、`root`、邮箱、手机号和无前缀本地账号均跳过；
 * - `wecom-` 仅在单边配置（仅 SSO 或仅 SaaS 企微）时归类，双边同时配置或均未配置时跳过，
 *   交由下次登录时由实际触发的 Provider 通过 Lazy Backfill 精确落库。
 */
export const classifyLegacyUsernameForBackfill = ({
  username,
  hasSso,
  hasSaasWecom
}: {
  username: unknown;
  hasSso: boolean;
  hasSaasWecom: boolean;
}): LegacyUserBackfillClassification => {
  if (typeof username !== 'string') {
    return { kind: 'skip' };
  }

  const normalized = username.trim();
  if (!normalized || normalized === 'root') {
    return { kind: 'skip' };
  }
  if (isAccountCancellationAnonymizedUsername(normalized)) {
    return { kind: 'skip' };
  }

  const accountKind = resolveAccountKindByUsername({
    username: normalized,
    ssoConfigured: hasSso
  });

  switch (accountKind) {
    case 'wechat': {
      const externalId = normalized.slice('wechat-'.length).trim();
      return externalId
        ? { kind: 'bind', type: 'wechat', externalId, rawUsername: normalized }
        : { kind: 'skip' };
    }
    case 'github': {
      const externalId = normalized.slice('git-'.length).trim();
      return externalId
        ? { kind: 'bind', type: 'github', externalId, rawUsername: normalized }
        : { kind: 'skip' };
    }
    case 'google': {
      const externalId = normalized.slice('google-'.length).trim();
      return externalId
        ? { kind: 'bind', type: 'google', externalId, rawUsername: normalized }
        : { kind: 'skip' };
    }
    case 'microsoft': {
      const externalId = normalized.slice('microsoft-'.length).trim();
      return externalId
        ? { kind: 'bind', type: 'microsoft', externalId, rawUsername: normalized }
        : { kind: 'skip' };
    }
    case 'wecom': {
      if (hasSso && !hasSaasWecom) {
        return { kind: 'bind', type: 'sso', externalId: normalized, rawUsername: normalized };
      }
      if (!hasSso && hasSaasWecom) {
        const externalId = normalized.slice('wecom-'.length).trim();
        return externalId
          ? { kind: 'bind', type: 'wecom', externalId, rawUsername: normalized }
          : { kind: 'skip' };
      }
      return { kind: 'skip_ambiguous_wecom' };
    }
    case 'sso':
      return { kind: 'bind', type: 'sso', externalId: normalized, rawUsername: normalized };
    case 'email':
    case 'phone':
    case 'local':
    case 'invalid':
      return { kind: 'skip' };
  }
};

/** 读取 `users` 集合的固定 `_id` 上界与初始总量，用于初始化断点续跑边界。 */
export const readUserExternalAccountBackfillBounds = async (): Promise<{
  endId: string | null;
  total: number;
}> => {
  const last = await getUsersCollection().findOne(
    {},
    { projection: { _id: 1 }, sort: { _id: -1 } }
  );
  const endId = last ? String(last._id) : null;
  const total = endId
    ? await getUsersCollection().countDocuments({ _id: { $lte: new Types.ObjectId(endId) } })
    : 0;
  return { endId, total };
};

/** 在固定 `_id` 上界内按 `_id` 升序分批读取待扫描用户 ID。 */
export const readUserExternalAccountBackfillBatchIds = async ({
  endId,
  lastId,
  limit
}: {
  endId: string;
  lastId: string | null;
  limit: number;
}): Promise<string[]> => {
  const records = await getUsersCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();
  return records.map((record) => String(record._id));
};

/**
 * 批量将一批存量 `users` 回填至 `user_external_accounts`。
 * - 已有任意绑定记录的用户视为已迁移（含运行期 Lazy Backfill 精确落库），直接跳过避免覆盖或误增；
 * - 优先批量写入，遇跨用户唯一索引冲突时降级逐条写入并精准记录冲突 userId 供人工排查与重试。
 */
export const backfillUserExternalAccountsBatch = async ({
  ids,
  hasSso,
  hasSaasWecom
}: {
  ids: string[];
  hasSso: boolean;
  hasSaasWecom: boolean;
}): Promise<UserExternalAccountBackfillBatchResult> => {
  const failures = new Map<string, string>();
  if (ids.length === 0) {
    return { backfilledCount: 0, skippedAmbiguousWecomCount: 0, failures };
  }

  const users = await getUsersCollection()
    .find(
      { _id: { $in: ids.map((id) => new Types.ObjectId(id)) } },
      { projection: { _id: 1, username: 1 } }
    )
    .toArray();

  const ambiguousWecomUserIds: string[] = [];
  const candidates: BindUserAccountWriteInput[] = [];
  for (const user of users) {
    const classification = classifyLegacyUsernameForBackfill({
      username: user.username,
      hasSso,
      hasSaasWecom
    });
    if (classification.kind === 'skip_ambiguous_wecom') {
      ambiguousWecomUserIds.push(String(user._id));
      continue;
    }
    if (classification.kind === 'bind') {
      candidates.push({
        userId: String(user._id),
        type: classification.type,
        externalId: classification.externalId,
        rawUsername: classification.rawUsername
      });
    }
  }

  if (candidates.length === 0 && ambiguousWecomUserIds.length === 0) {
    return { backfilledCount: 0, skippedAmbiguousWecomCount: 0, failures };
  }

  const userAccountRepo = injectRepo(UserAccountRepoToken);
  const existingBindings = await userAccountRepo.listByUserIds({
    userIds: [...candidates.map((item) => item.userId), ...ambiguousWecomUserIds]
  });
  const boundUserIds = new Set(existingBindings.map((binding) => binding.userId));
  // 仅统计尚未存在绑定记录的歧义 wecom- 用户，避免已通过 Lazy Backfill 精确归类的账号被重复计入。
  const skippedAmbiguousWecomCount = ambiguousWecomUserIds.filter(
    (userId) => !boundUserIds.has(userId)
  ).length;
  const pendingItems = candidates.filter((item) => !boundUserIds.has(item.userId));

  if (pendingItems.length === 0) {
    return { backfilledCount: 0, skippedAmbiguousWecomCount, failures };
  }

  try {
    const { boundCount } = await userAccountRepo.bulkBind({ items: pendingItems });
    return { backfilledCount: boundCount, skippedAmbiguousWecomCount, failures };
  } catch (error) {
    // 仅对跨用户唯一键冲突降级逐条隔离坏数据；网络抖动或数据库瞬态故障向上抛出以终止当前批次、避免错记为坏数据。
    if (!isDbUniqueConflictError(error)) {
      throw error;
    }

    let backfilledCount = 0;
    for (const item of pendingItems) {
      try {
        const existing = await userAccountRepo.findByIdentity({
          type: item.type,
          externalId: item.externalId
        });
        if (existing) {
          if (existing.userId !== item.userId) {
            failures.set(
              item.userId,
              `External account identity conflict for type "${item.type}"; inspect duplicate users before retrying`
            );
          }
          continue;
        }
        await userAccountRepo.bind({ data: item });
        backfilledCount += 1;
      } catch (itemError) {
        if (!isDbUniqueConflictError(itemError)) {
          throw itemError;
        }
        failures.set(
          item.userId,
          `External account identity conflict for type "${item.type}"; inspect duplicate users before retrying`
        );
      }
    }
    return { backfilledCount, skippedAmbiguousWecomCount, failures };
  }
};

/**
 * 在固定 `_id` 上界内分批校验所有应归类的存量用户均已在 `user_external_accounts` 中拥有绑定记录。
 */
export const readUserExternalAccountsValidationBatch = async ({
  endId,
  lastId,
  limit,
  hasSso,
  hasSaasWecom
}: {
  endId: string;
  lastId: string | null;
  limit: number;
  hasSso: boolean;
  hasSaasWecom: boolean;
}) => {
  const records = await getUsersCollection()
    .find(
      {
        _id: {
          $lte: new Types.ObjectId(endId),
          ...(lastId ? { $gt: new Types.ObjectId(lastId) } : {})
        }
      },
      { projection: { _id: 1, username: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();

  const expectedUserIds: string[] = [];
  for (const record of records) {
    const classification = classifyLegacyUsernameForBackfill({
      username: record.username,
      hasSso,
      hasSaasWecom
    });
    if (classification.kind === 'bind') {
      expectedUserIds.push(String(record._id));
    }
  }

  let missingIds: string[] = [];
  if (expectedUserIds.length > 0) {
    const bindings = await injectRepo(UserAccountRepoToken).listByUserIds({
      userIds: expectedUserIds
    });
    const boundUserIds = new Set(bindings.map((binding) => binding.userId));
    missingIds = expectedUserIds.filter((userId) => !boundUserIds.has(userId));
  }

  return {
    lastId: records.length > 0 ? String(records.at(-1)!._id) : null,
    scanned: records.length,
    missingIds
  };
};
