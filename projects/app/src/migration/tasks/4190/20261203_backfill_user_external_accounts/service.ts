import { injectRepo } from '@fastgpt/dal/db/container';
import { isDbUniqueConflictError } from '@fastgpt/dal/db/errors';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import type {
  BindUserAccountWriteInput,
  BuiltInExternalAccountType
} from '@fastgpt/dal/db/repos/userAccount/repo.type';
import { WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE } from '@fastgpt/global/support/user/account/externalAccount';
import { isAccountCancellationAnonymizedUsername } from '@fastgpt/global/support/user/account/cancellation/utils';
import {
  AccountEmailUsernameSchema,
  AccountPhoneUsernameSchema
} from '@fastgpt/global/support/user/account/verification/type';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSsoConfigured } from '@fastgpt/service/common/system/sso';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';
import { withUserLock } from '@fastgpt/service/support/user/lock';
const getUsersCollection = () => connectionMongo.connection.collection('users');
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
 * 历史版本存量用户名分类规则（仅限 4190 离线回填迁移内部使用，避免运行时继续耦合 username 前缀解析）。
 */
const resolveLegacyAccountKindByUsername = (normalizedUsername: string) => {
  if (AccountEmailUsernameSchema.safeParse(normalizedUsername).success) return 'email';
  if (AccountPhoneUsernameSchema.safeParse(normalizedUsername).success) return 'phone';

  const firstSeparatorIndex = normalizedUsername.indexOf('-');
  const prefix =
    firstSeparatorIndex > 0 && firstSeparatorIndex < normalizedUsername.length - 1
      ? normalizedUsername.slice(0, firstSeparatorIndex)
      : undefined;

  if (prefix === 'wechat') return 'wechat';
  if (prefix === 'git') return 'github';
  if (prefix === 'google') return 'google';
  if (prefix === 'microsoft') return 'microsoft';
  if (prefix === 'wecom') return 'wecom';
  return 'local';
};

/**
 * 根据历史 `users.username` 前缀与当前实例配置判定外部身份归属。
 * - 注销匿名账号、`root`、邮箱、手机号和无前缀本地账号均跳过；
 * - 通用带连字符用户名无法可靠区分本地账号与历史 SSO 账号，一律跳过；
 * - `wecom-` 仅在具有 `wecom` 标签或单边 SaaS 企微配置时归类，其余跳过交由登录或同步处理。
 */
export const classifyLegacyUsernameForBackfill = ({
  username,
  tags,
  hasSso,
  hasSaasWecom
}: {
  username: unknown;
  tags?: unknown;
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

  const hasWecomTag = Array.isArray(tags) && tags.includes('wecom');
  const accountKind = resolveLegacyAccountKindByUsername(normalized);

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
      const externalId = normalized.slice('wecom-'.length).trim();
      // 历史 Pro SaaS 企微建号会写入 tags: ['wecom']，属于权威来源信号，不受当前是否开启 SSO 影响，统一归类为 wecom-saas。
      if (hasWecomTag || (!hasSso && hasSaasWecom)) {
        return externalId
          ? {
              kind: 'bind',
              type: WECOM_SAAS_EXTERNAL_ACCOUNT_TYPE,
              externalId,
              rawUsername: normalized
            }
          : { kind: 'skip' };
      }
      // 仅凭 wecom- 前缀且无权威标签时无法区分自建企微 SSO 与历史 SaaS 企微，交由后续登录或同步自动补绑确认。
      return { kind: 'skip_ambiguous_wecom' };
    }
    // 通用带连字符用户名无法可靠区分本地账号（如 other-local-member）与历史 SSO 账号，一律跳过。
    case 'email':
    case 'phone':
    case 'local':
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
      { projection: { _id: 1, username: 1, tags: 1 } }
    )
    .toArray();

  const ambiguousWecomUserIds: string[] = [];
  const candidateUserIds: string[] = [];
  for (const user of users) {
    const classification = classifyLegacyUsernameForBackfill({
      username: user.username,
      tags: user.tags,
      hasSso,
      hasSaasWecom
    });
    if (classification.kind === 'skip_ambiguous_wecom') {
      ambiguousWecomUserIds.push(String(user._id));
      continue;
    }
    if (classification.kind === 'bind') {
      candidateUserIds.push(String(user._id));
    }
  }

  if (candidateUserIds.length === 0 && ambiguousWecomUserIds.length === 0) {
    return { backfilledCount: 0, skippedAmbiguousWecomCount: 0, failures };
  }

  const userAccountRepo = injectRepo(UserAccountRepoToken);
  const existingBindings = await userAccountRepo.listByUserIds({
    userIds: [...candidateUserIds, ...ambiguousWecomUserIds]
  });
  const boundUserIds = new Set(existingBindings.map((binding) => binding.userId));
  // 仅统计尚未存在绑定记录的歧义 wecom- 用户，避免已通过 Lazy Backfill 精确归类的账号被重复计入。
  const skippedAmbiguousWecomCount = ambiguousWecomUserIds.filter(
    (userId) => !boundUserIds.has(userId)
  ).length;
  const pendingUserIds = candidateUserIds.filter((userId) => !boundUserIds.has(userId));

  if (pendingUserIds.length === 0) {
    return { backfilledCount: 0, skippedAmbiguousWecomCount, failures };
  }

  // 与注销匿名化、管理员改名和登录补绑共用 withUserLock 互斥，锁内重读最新用户快照与绑定，
  // 防止将已注销/已改名用户的旧身份重新绑定到匿名账号或冲突主体上。
  let backfilledCount = 0;
  for (const userId of pendingUserIds) {
    try {
      const didBind = await withUserLock(userId, async () => {
        const freshUser = await getUsersCollection().findOne(
          { _id: new Types.ObjectId(userId) },
          { projection: { _id: 1, username: 1, tags: 1 } }
        );
        if (!freshUser) return false;

        const freshClassification = classifyLegacyUsernameForBackfill({
          username: freshUser.username,
          tags: freshUser.tags,
          hasSso,
          hasSaasWecom
        });
        if (freshClassification.kind !== 'bind') return false;

        const currentBindings = await userAccountRepo.listByUserId({ userId });
        if (currentBindings.length > 0) return false;

        const existing = await userAccountRepo.findByIdentity({
          type: freshClassification.type,
          externalId: freshClassification.externalId
        });
        if (existing) {
          if (existing.userId !== userId) {
            failures.set(
              userId,
              `External account identity conflict for type "${freshClassification.type}"; inspect duplicate users before retrying`
            );
          }
          return false;
        }

        await userAccountRepo.bind({
          data: {
            userId,
            type: freshClassification.type,
            externalId: freshClassification.externalId,
            rawUsername: freshClassification.rawUsername
          }
        });
        return true;
      });
      if (didBind) {
        backfilledCount += 1;
      }
    } catch (itemError) {
      if (!isDbUniqueConflictError(itemError)) {
        throw itemError;
      }
      failures.set(
        userId,
        'External account identity conflict during concurrent backfill; inspect duplicate users before retrying'
      );
    }
  }

  return { backfilledCount, skippedAmbiguousWecomCount, failures };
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
      { projection: { _id: 1, username: 1, tags: 1 } }
    )
    .sort({ _id: 1 })
    .hint({ _id: 1 })
    .limit(limit)
    .toArray();

  const expectedUserIds: string[] = [];
  for (const record of records) {
    const classification = classifyLegacyUsernameForBackfill({
      username: record.username,
      tags: record.tags,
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
