import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  hasDamagedSecurityOverrides,
  LegacyBooleanSchema,
  readMigrationDomainConfig,
  readMigrationConfigValue
} from './validation';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
import { hasOverridePath } from '@fastgpt/global/common/system/config/merge';
import { SystemConfigsTypeEnum } from '@fastgpt/global/common/system/config/constants';
import { hasLegacyMongoSource } from '@fastgpt/service/common/db/dialect';
import { MongoSystemConfigs } from '@fastgpt/service/common/system/config/schema';
import { toPlainRecord } from '@fastgpt/global/common/system/utils';
import { StorageConfigSchema } from '@fastgpt/global/common/system/config/schemas/storage';
import { IntSchema } from '@fastgpt/global/common/zod';

const logger = getLogger(LogCategories.SYSTEM.UPGRADE);

/** 兼容早期字符串 _id 域文档，统一经由 DAL 主库读取保留真实主键身份。 */
const readSecurityConfig = () =>
  injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
    domain: 'security',
    includeStringIdFallback: true
  });

/** 检查显式默认值标记，避免把损坏的元数据误判为用户已关闭开关。 */
const hasExplicitFileCheckDefault = (paths: unknown): boolean => {
  if (paths === null || paths === undefined) return false;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
    throw new Error('Invalid security instance config explicitDefaultPaths');
  }
  return paths.includes('checkExternalFile');
};

/**
 * 补齐外部文件检查开关，按 revision 重试且只写缺失字段。
 * 旧非空名单原本就在生效，升级后应继续开启；空名单保持关闭。
 * 显式保存为默认 false 的字段可能已被剪枝，必须同时尊重 explicitDefaultPaths。
 */
export const backfillExternalFileCheck = async ({
  assertActive
}: {
  assertActive: () => Promise<void>;
}) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await readSecurityConfig();
    if (!doc) throw new Error('Security instance config is missing');
    if (hasDamagedSecurityOverrides(doc.overrides)) return { updatedDocuments: 0 };

    const overrides = decryptDomainSecrets('security', toPlainRecord(doc.overrides));
    const security = readMigrationDomainConfig({ domain: 'security', overrides });
    if (
      Object.hasOwn(overrides, 'checkExternalFile') ||
      hasExplicitFileCheckDefault(doc.explicitDefaultPaths)
    ) {
      return { updatedDocuments: 0 };
    }

    // 历史名单可能是数组，也可能在宽容读取下保留为 null/字符串/对象；非空即继续开启检查。
    const rawWhitelist: unknown = security?.fileUrlWhitelist;
    const hasLegacyFileWhitelist = Array.isArray(rawWhitelist)
      ? rawWhitelist.length > 0
      : rawWhitelist !== undefined && rawWhitelist !== null && rawWhitelist !== '';

    await assertActive();
    const result = await injectRepo(SystemInstanceConfigRepoToken).updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setPatchEntries: { checkExternalFile: hasLegacyFileWhitelist },
        updatedBy: { actor: 'migration' },
        updatedAt: new Date()
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
    // 配置可能由另一个节点更新；重新读取名单和显式默认标记，不能基于旧值覆盖。
  }

  throw new Error('External file check backfill repeatedly conflicted with config updates');
};

/** 校验回填完成，既接受持久化的布尔值，也接受管理员明确保存的默认 false。 */
export const verifyExternalFileCheck = async () => {
  const doc = await readSecurityConfig();
  if (!doc) throw new Error('Security instance config is missing');
  // 保留坏根域的状态即为该分支的完成条件，等待管理端显式修复。
  if (hasDamagedSecurityOverrides(doc.overrides)) return;
  const overrides = decryptDomainSecrets('security', doc.overrides ?? {});
  readMigrationDomainConfig({ domain: 'security', overrides });
  if (
    !Object.hasOwn(overrides, 'checkExternalFile') &&
    !hasExplicitFileCheckDefault(doc.explicitDefaultPaths)
  ) {
    throw new Error('External file check backfill is incomplete');
  }
};

const templatePath = 'loginProviders.sms.modelDeprecation.zh';

/** 校验显式清空标记，避免损坏元数据导致旧模板覆盖管理员意图。 */
const hasExplicitSmsDefault = (paths: unknown): boolean => {
  if (paths === null || paths === undefined) return false;
  if (!Array.isArray(paths) || !paths.every((path) => typeof path === 'string')) {
    throw new Error('Invalid auth instance config explicitDefaultPaths');
  }
  return paths.includes(templatePath);
};

/** 获取旧中文模板；仅当中文缺失时沿用旧迁移的英文回退规则。无历史 Mongo 来源时跳过旧集合读取。 */
const readLegacyTemplate = async (): Promise<string | undefined> => {
  if (!hasLegacyMongoSource()) {
    logger.info(
      'Skipping legacy Mongo systemConfigs SMS template read without legacy Mongo source'
    );
    return undefined;
  }
  const legacy = await MongoSystemConfigs.findOne({ type: SystemConfigsTypeEnum.fastgptPro })
    .sort({ type: 1, _id: -1 })
    .lean();
  const sms = legacy?.value?.auth?.sms;
  for (const value of [sms?.MODEL_DEPRECATION, sms?.MODEL_DEPRECATION_EN]) {
    if (typeof value === 'string' && value.trim().length > 0) return value;
  }
};

/**
 * 从旧 Pro 配置一次性补齐模型下架通知模板。
 * 仅目标叶子缺失时写入；保留管理员设置、显式清空和其他 auth 字段。
 */
export const backfillModelDeprecationSms = async ({
  assertActive
}: {
  assertActive: () => Promise<void>;
}) => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  const legacyTemplate = await readLegacyTemplate();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await instanceConfigRepo.findRawByDomain({
      domain: 'auth',
      includeStringIdFallback: true
    });
    if (!doc) throw new Error('Auth instance config is missing');

    const overrides = decryptDomainSecrets('auth', toPlainRecord(doc.overrides));
    readMigrationDomainConfig({ domain: 'auth', overrides });
    if (
      hasOverridePath(overrides, templatePath) ||
      hasExplicitSmsDefault(doc.explicitDefaultPaths)
    ) {
      return { updatedDocuments: 0 };
    }
    if (legacyTemplate === undefined) return { updatedDocuments: 0 };

    const loginProviders = toPlainRecord(overrides.loginProviders);
    const sms = toPlainRecord(loginProviders.sms);
    const modelDeprecation = toPlainRecord(sms.modelDeprecation);
    const target: Record<string, unknown> = {
      ...overrides,
      loginProviders: {
        ...loginProviders,
        sms: {
          ...sms,
          modelDeprecation: {
            ...modelDeprecation,
            zh: legacyTemplate
          }
        }
      }
    };
    // 迁移失败信息不包含短信模板原值。
    try {
      readMigrationDomainConfig({ domain: 'auth', overrides: target });
    } catch {
      throw new Error('Invalid legacy model deprecation SMS template');
    }
    await assertActive();
    const result = await instanceConfigRepo.updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setOverrides: encryptDomainSecrets({
          domain: 'auth',
          data: target,
          previousStored: doc.overrides
        }),
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
  }
  throw new Error('Model deprecation SMS backfill repeatedly conflicted with config updates');
};

/** 有旧模板时必须存在持久值或管理员显式清空标记；无旧模板时无需写入。 */
export const verifyModelDeprecationSms = async () => {
  const [legacyTemplate, doc] = await Promise.all([
    readLegacyTemplate(),
    injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
      domain: 'auth',
      includeStringIdFallback: true
    })
  ]);
  if (!doc) throw new Error('Auth instance config is missing');
  const overrides = decryptDomainSecrets('auth', doc.overrides ?? {});
  readMigrationDomainConfig({ domain: 'auth', overrides });
  const present =
    hasOverridePath(overrides, templatePath) || hasExplicitSmsDefault(doc.explicitDefaultPaths);
  if (legacyTemplate !== undefined && !present) {
    throw new Error('Model deprecation SMS backfill is incomplete');
  }
};

/** 单文档全量幂等回填；已有值和显式清空优先，CAS 冲突时重读管理员最新配置。 */
export const rehomeFileDomain = async ({
  assertActive,
  legacyEnv = process.env
}: {
  assertActive: () => Promise<void>;
  legacyEnv?: Record<string, string | undefined>;
}) => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await instanceConfigRepo.findRawByDomain({ domain: 'storage' });
    if (!doc) throw new Error('Storage instance config is missing');
    const overrides = decryptDomainSecrets('storage', toPlainRecord(doc.overrides));
    const paths = doc.explicitDefaultPaths ?? [];
    if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string')) {
      throw new Error('Invalid storage explicit-default metadata');
    }
    try {
      readMigrationDomainConfig({ domain: 'storage', overrides });
    } catch {
      throw new Error('Invalid existing storage configuration');
    }
    if (Object.hasOwn(overrides, 'fileDomain')) return { updatedDocuments: 0 };

    let fileDomain: string;
    try {
      fileDomain = readMigrationConfigValue({
        name: 'storage.fileDomain',
        schema: StorageConfigSchema.shape.fileDomain,
        value: paths.includes('fileDomain') ? '' : (legacyEnv.FILE_DOMAIN ?? '')
      });
    } catch {
      throw new Error('Invalid legacy file service domain');
    }

    await assertActive();
    const result = await instanceConfigRepo.updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setPatchEntries: { fileDomain },
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
  }
  throw new Error('File service domain migration repeatedly conflicted with config updates');
};

/** 要求地址真实落库或有显式默认标记，不能仅凭 Schema 默认值判定回填完成。 */
export const verifyFileDomainMigration = async () => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
    domain: 'storage'
  });
  if (!doc) throw new Error('Storage instance config is missing');
  try {
    readMigrationDomainConfig({
      domain: 'storage',
      overrides: decryptDomainSecrets('storage', doc.overrides)
    });
  } catch {
    throw new Error('Invalid storage configuration after file domain migration');
  }
  const storedOverrides = toPlainRecord(doc.overrides);
  const explicitPaths = Array.isArray(doc.explicitDefaultPaths) ? doc.explicitDefaultPaths : [];
  if (!Object.hasOwn(storedOverrides, 'fileDomain') && !explicitPaths.includes('fileDomain')) {
    throw new Error('File service domain migration is incomplete');
  }
};

const policies = [
  { domain: 'security', field: 'authCookieSecure', env: 'AUTH_COOKIE_SECURE' },
  {
    domain: 'resource',
    field: 'serviceAxiosMaxContentLength',
    env: 'SERVICE_AXIOS_MAX_CONTENT_LENGTH'
  }
] as const;

/** 读取并校验两个目标域；默认值标记与已有字段同样代表管理员的持久化意图。 */
const readPolicyDocuments = async () => {
  const docs = await injectRepo(SystemInstanceConfigRepoToken).listRawDocuments({
    domains: policies.map((policy) => policy.domain)
  });

  return policies.map((policy) => {
    const doc = docs.find((item) => item.domain === policy.domain);
    if (!doc) throw new Error(`Missing HTTP policy configuration domain: ${policy.domain}`);
    const overrides = decryptDomainSecrets(policy.domain, toPlainRecord(doc.overrides));
    const paths: unknown = doc.explicitDefaultPaths ?? [];
    if (!Array.isArray(paths) || !paths.every((item): item is string => typeof item === 'string')) {
      throw new Error(`Invalid HTTP policy explicit-default metadata: ${policy.domain}`);
    }
    try {
      readMigrationDomainConfig({ domain: policy.domain, overrides });
    } catch {
      throw new Error(`Invalid existing HTTP policy configuration: ${policy.domain}`);
    }
    return {
      policy,
      doc,
      overrides,
      explicitPaths: new Set<string>(paths),
      damagedSecurityOverrides:
        policy.domain === 'security' && hasDamagedSecurityOverrides(doc.overrides)
    };
  });
};

/**
 * 启动前一次性导入 Cookie 与共享 HTTP 响应上限，采用幂等全量重跑。
 * 两域先完成输入校验，再通过同一事务和 revision CAS 发布；已有字段或显式默认值优先。
 * 无旧 ENV 时也持久化默认值，确保重跑不会重新接受之后改动的 ENV。
 */
export const rehomeHttpRuntimePolicies = async ({
  assertActive,
  legacyEnv = process.env
}: {
  assertActive: () => Promise<void>;
  legacyEnv?: Record<string, string | undefined>;
}) => {
  class PolicyRevisionConflict extends Error {}

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const documents = await readPolicyDocuments();
    const plans = documents
      .filter(
        ({ policy, overrides, explicitPaths, damagedSecurityOverrides }) =>
          !damagedSecurityOverrides &&
          !Object.hasOwn(overrides, policy.field) &&
          !explicitPaths.has(policy.field)
      )
      .map(({ policy, doc, overrides }) => {
        const raw = legacyEnv[policy.env];
        // 保持旧 ENV 的布尔及非负整数语义，0 仍代表仅允许空响应，不解释为不限量。
        const value = readMigrationConfigValue({
          name: policy.env,
          schema: policy.domain === 'security' ? LegacyBooleanSchema : IntSchema,
          value: raw?.trim() ? raw : policy.domain === 'security' ? false : 20
        });
        const target = { ...overrides, [policy.field]: value };
        try {
          readMigrationDomainConfig({ domain: policy.domain, overrides: target });
        } catch {
          throw new Error(`Invalid HTTP policy migration target: ${policy.domain}`);
        }
        return { doc, target, domain: policy.domain };
      });
    if (plans.length === 0) return { updatedDocuments: 0 };

    await assertActive();
    const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
    try {
      await runInTransaction(
        async (tx) => {
          // driver 重试事务回调时也检查 lease，避免旧 runId 再发起写入。
          await assertActive();
          for (const { doc, target, domain } of plans) {
            const result = await instanceConfigRepo.updateRawByCas({
              data: {
                id: doc._id,
                expectedRevision: doc.revision,
                matchMissingRevision: doc.revision === undefined,
                setOverrides: encryptDomainSecrets({
                  domain,
                  data: target,
                  previousStored: doc.overrides
                }),
                updatedAt: new Date(),
                updatedBy: { actor: 'migration' }
              },
              tx
            });
            if (result.modifiedCount !== 1) throw new PolicyRevisionConflict();
          }
        },
        { repos: [SystemInstanceConfigRepoToken] }
      );
      return { updatedDocuments: plans.length };
    } catch (error) {
      if (!(error instanceof PolicyRevisionConflict)) throw error;
      // 与管理员保存冲突时重读两个域，只为仍缺失的字段导入旧值。
    }
  }
  throw new Error('HTTP policy migration repeatedly conflicted with configuration updates');
};

/** 完成条件要求两个字段均有持久化依据，不能以 Schema 默认值证明已迁移。 */
export const verifyHttpRuntimePolicyMigration = async () => {
  for (const {
    policy,
    overrides,
    explicitPaths,
    damagedSecurityOverrides
  } of await readPolicyDocuments()) {
    if (damagedSecurityOverrides) continue;
    if (!Object.hasOwn(overrides, policy.field) && !explicitPaths.has(policy.field)) {
      throw new Error(`HTTP policy migration is incomplete: ${policy.domain}.${policy.field}`);
    }
  }
};

const groups = ['kc', 'issuerServiceName', 'nginxServiceName'] as const;
const providers = ['aliyun', 'tencent', 'volcengine'] as const;

/**
 * 单文档幂等回填旧表单部署配置，只补缺失字段，不覆盖管理员值或显式清空。
 * 空值记录为显式默认路径，非空值保持稀疏存储；CAS 冲突后重读，不记录凭据。
 */
export const restoreCustomDomainConfig = async ({
  assertActive
}: {
  assertActive: () => Promise<void>;
}) => {
  const skipLegacySystemConfigs = !hasLegacyMongoSource();
  if (skipLegacySystemConfigs) {
    logger.info(
      'Skipping legacy Mongo systemConfigs customDomain read without legacy Mongo source'
    );
  }
  const legacy = skipLegacySystemConfigs
    ? null
    : await MongoSystemConfigs.findOne({ type: SystemConfigsTypeEnum.fastgpt })
        .sort({ type: 1, _id: -1 })
        .read('primary')
        .lean();
  const source = legacy?.value?.systemEnv?.customDomain ?? {};

  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await instanceConfigRepo.findRawByDomain({ domain: 'site' });
    if (!doc) throw new Error('Site instance config is missing');
    const overrides = decryptDomainSecrets('site', toPlainRecord(doc.overrides));
    const paths = doc.explicitDefaultPaths ?? [];
    if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string')) {
      throw new Error('Invalid site explicit-default metadata');
    }
    try {
      readMigrationDomainConfig({ domain: 'site', overrides });
    } catch {
      throw new Error('Invalid existing site configuration');
    }

    const merged: Record<string, unknown> = structuredClone(overrides);
    const explicit = new Set<string>(paths);
    let updatedFields = 0;
    for (const group of groups) {
      for (const provider of providers) {
        const field = `customDomain.${group}.${provider}`;
        if (hasOverridePath(overrides, field) || explicit.has(field)) continue;
        const value = source[group]?.[provider] ?? '';

        if (typeof value !== 'string') {
          logger.warn('Invalid migrated custom domain field retained', {
            path: `${group}.${provider}`
          });
        }
        if (value === '') {
          explicit.add(field);
        } else {
          const customDomain = toPlainRecord(merged.customDomain);
          const groupConfig = toPlainRecord(customDomain[group]);
          groupConfig[provider] = value;
          customDomain[group] = groupConfig;
          merged.customDomain = customDomain;
        }
        updatedFields += 1;
      }
    }
    if (updatedFields === 0) return { updatedFields: 0 };

    try {
      readMigrationDomainConfig({ domain: 'site', overrides: merged });
    } catch {
      throw new Error('Invalid restored custom domain configuration');
    }
    await assertActive();
    const result = await instanceConfigRepo.updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setOverrides: encryptDomainSecrets({
          domain: 'site',
          data: merged,
          previousStored: doc.overrides
        }),
        explicitDefaultPaths: [...explicit],
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedFields };
  }
  throw new Error('Custom domain configuration repeatedly conflicted with config updates');
};

/** 九个字段均须有值或显式默认标记，不能只按 Schema 自动补出的空字符串验收。 */
export const verifyCustomDomainConfig = async () => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({ domain: 'site' });
  if (!doc) throw new Error('Site instance config is missing');
  const paths = doc.explicitDefaultPaths ?? [];
  if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string')) {
    throw new Error('Invalid site explicit-default metadata');
  }
  try {
    readMigrationDomainConfig({
      domain: 'site',
      overrides: decryptDomainSecrets('site', doc.overrides)
    });
  } catch {
    throw new Error('Invalid restored site configuration');
  }
  const storedOverrides = toPlainRecord(doc.overrides);
  for (const group of groups) {
    for (const provider of providers) {
      const field = `customDomain.${group}.${provider}`;
      if (!hasOverridePath(storedOverrides, field) && !paths.includes(field)) {
        throw new Error(`Custom domain configuration is incomplete: ${field}`);
      }
    }
  }
};
