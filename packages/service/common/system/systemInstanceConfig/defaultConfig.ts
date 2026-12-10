import fs from 'node:fs/promises';
import path from 'node:path';
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  collectPrunedLeafPaths,
  pruneDefaultOverrides
} from '@fastgpt/global/common/system/config/merge';
import {
  getDomainDefaultConfig,
  parseDomainOverrides,
  resolveDomainEffectiveConfig,
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  SystemInstanceConfigDomainKeySchema,
  systemInstanceConfigDomainOverrideSchemaMap,
  type SystemInstanceConfigDomainKey
} from '@fastgpt/global/common/system/config/schema';
import { decryptDomainSecrets, encryptDomainSecrets } from './secrets';

const DefaultConfigOverridesSchema = z
  .strictObject(systemInstanceConfigDomainOverrideSchemaMap)
  .partial();

const ExplicitDefaultPathsSchema = z.partialRecord(
  SystemInstanceConfigDomainKeySchema,
  z.array(z.string().min(1))
);

const DefaultConfigInitializationSchema = z.strictObject({
  overrides: DefaultConfigOverridesSchema,
  explicitDefaultPaths: ExplicitDefaultPathsSchema.optional()
});

export type DefaultConfigOverrides = z.output<typeof DefaultConfigOverridesSchema>;
export type DefaultConfigInitialization = z.output<typeof DefaultConfigInitializationSchema>;

const isErrorWithCode = (error: unknown): error is { code: unknown } =>
  error !== null && typeof error === 'object' && 'code' in error;

/** 仅输出域路径与错误码，避免异常序列化时把配置中的明文密钥打印到启动日志。 */
const formatDefaultConfigValidationError = ({
  domain,
  error
}: {
  domain?: SystemInstanceConfigDomainKey;
  error: z.ZodError;
}): Error => {
  const details = error.issues
    .map((issue) => {
      const issuePath = [...(domain ? [domain] : []), ...issue.path].join('.') || '<root>';
      return `${issuePath} (${issue.code})`;
    })
    .join('; ');
  return new Error(`Invalid defaultConfig.json: ${details}`);
};

/**
 * 严格校验 `defaultConfig` 顶层结构与各域字段/数组数据类型（含拒绝未知字段与非字符串密钥），
 * 并跳过跨字段/启用态必填一致性检查，避免未配齐关联凭据时阻断冷启动默认值写入。
 */
const parseDefaultConfigOverrides = (raw: unknown): DefaultConfigOverrides => {
  let parsed: DefaultConfigOverrides;
  try {
    parsed = DefaultConfigOverridesSchema.parse(raw);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw formatDefaultConfigValidationError({ error });
    }
    throw error;
  }

  for (const domain of SYSTEM_INSTANCE_CONFIG_DOMAINS) {
    const domainOverrides = parsed[domain];
    if (domainOverrides === undefined) continue;
    try {
      resolveDomainEffectiveConfig({
        domain,
        overrides: domainOverrides,
        options: { skipConsistencyCheck: true }
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw formatDefaultConfigValidationError({ domain, error });
      }
      throw error;
    }
  }

  return parsed;
};

/**
 * 读取 App 工作目录下可选的首次初始化覆盖配置；文件缺失等价于没有自定义默认值。
 * 文件读取、JSON 语法以及字段数据类型或未知键违规均直接抛错拦截，防止脏数据落库。
 */
export const readDefaultInstanceConfig = async (
  filePath = path.join(process.cwd(), 'defaultConfig.json')
): Promise<DefaultConfigOverrides> => {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (isErrorWithCode(error) && error.code === 'ENOENT') return {};
    throw new Error('Unable to read defaultConfig.json');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error('Invalid defaultConfig.json: expected valid JSON');
  }

  return parseDefaultConfigOverrides(raw);
};

/** 剪除与内置默认值一致的字段，并记录 explicitDefaultPaths 保留管理员/部署文件的显式默认值意图。 */
export const buildDefaultInstanceConfigInitialization = (
  defaults: z.input<typeof DefaultConfigOverridesSchema>
): DefaultConfigInitialization => {
  const validatedDefaults = parseDefaultConfigOverrides(defaults);
  const prunedOverrides: Record<string, unknown> = {};
  const explicitDefaultPaths: Record<string, string[]> = {};

  for (const domain of SYSTEM_INSTANCE_CONFIG_DOMAINS) {
    const domainDefaults = validatedDefaults[domain];
    if (domainDefaults === undefined) continue;

    const cloned = structuredClone(domainDefaults);
    const pruned = pruneDefaultOverrides(cloned, getDomainDefaultConfig(domain));
    if (pruned) {
      prunedOverrides[domain] = pruned;
    }
    explicitDefaultPaths[domain] = collectPrunedLeafPaths({
      submitted: cloned,
      pruned
    });
  }

  return DefaultConfigInitializationSchema.parse({
    overrides: prunedOverrides,
    explicitDefaultPaths
  });
};

/**
 * 仅在 11 个业务域全为空时原子创建全部业务域；Pro ENV scope 不参与判空。
 * 回写前再次校验域数据类型、加密与解密回环合法性，避免脏数据类型写入数据库。
 */
export const initializeEmptyInstanceConfig = async (
  input: z.input<typeof DefaultConfigInitializationSchema>
): Promise<SystemInstanceConfigDomainKey[]> => {
  let validatedInput: DefaultConfigInitialization;
  try {
    validatedInput = DefaultConfigInitializationSchema.parse(input);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw formatDefaultConfigValidationError({ error });
    }
    throw error;
  }

  const validatedOverrides = parseDefaultConfigOverrides(validatedInput.overrides);
  const validatedPaths = validatedInput.explicitDefaultPaths ?? {};

  const now = new Date();
  const documents = SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => {
    const domainOverrides = validatedOverrides[domain] ?? {};
    const encryptedOverrides = encryptDomainSecrets({ domain, data: domainOverrides });
    try {
      parseDomainOverrides({
        domain,
        overrides: decryptDomainSecrets(domain, encryptedOverrides)
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw formatDefaultConfigValidationError({ domain, error });
      }
      throw error;
    }

    return {
      domain,
      schemaVersion: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      revision: 1,
      overrides: encryptedOverrides,
      explicitDefaultPaths: validatedPaths[domain] ?? [],
      updatedBy: { actor: 'system' as const },
      createdAt: now,
      updatedAt: now
    };
  });

  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  const { createdDomains } = await runInTransaction(
    (tx) =>
      instanceConfigRepo.initializeAllDomainsIfEmpty({
        documents,
        totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length,
        tx
      }),
    { repos: [SystemInstanceConfigRepoToken] }
  );
  return createdDomains;
};

/** 仅当全部业务域都尚未落库时，确保唯一索引并导入 defaultConfig.json 初始化 11 个业务域。 */
export const ensureDefaultInstanceConfigInitialized = async (
  filePath?: string
): Promise<SystemInstanceConfigDomainKey[]> => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  const existing = await instanceConfigRepo.findOverridesByDomains({
    domains: SYSTEM_INSTANCE_CONFIG_DOMAINS
  });
  if (existing.length > 0) {
    return [];
  }

  await instanceConfigRepo.ensureDomainUniqueIndex();
  const defaults = await readDefaultInstanceConfig(filePath);
  return initializeEmptyInstanceConfig(buildDefaultInstanceConfigInitialization(defaults));
};
