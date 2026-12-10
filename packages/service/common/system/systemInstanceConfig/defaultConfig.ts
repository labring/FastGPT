import fs from 'node:fs/promises';
import path from 'node:path';
import z from 'zod';
import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  resolveDomainEffectiveConfig,
  systemInstanceConfigDomainOverrideSchemaMap,
  type SystemInstanceConfigDomainKey
} from '@fastgpt/global/common/system/config/schema';
import { getLogger, LogCategories } from '../../logger';
import { encryptDomainSecrets } from './secrets';

const logger = getLogger(LogCategories.SYSTEM);

export type DefaultConfigOverrides = Partial<
  Record<SystemInstanceConfigDomainKey, Record<string, unknown>>
>;

/** 校验默认配置值，异常仅按字段路径和错误码告警并保留原值，避免泄露凭据。 */
const parseDefaultConfigWithWarning = <T extends z.ZodType>({
  scope,
  schema,
  value
}: {
  scope: string;
  schema: T;
  value: unknown;
}): z.output<T> => {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  logger.warn('Invalid defaultConfig.json field retained for administrator repair', {
    scope,
    issues: result.error.issues.map(({ path: issuePath, code }) => ({
      path: issuePath.join('.'),
      code
    }))
  });
  return value as z.output<T>;
};

/** 校验单域默认配置约束，异常仅记录脱敏路径告警。 */
const warnInvalidDomainDefaultConfig = ({
  domain,
  overrides
}: {
  domain: SystemInstanceConfigDomainKey;
  overrides?: unknown;
}) => {
  try {
    resolveDomainEffectiveConfig({ domain, overrides });
  } catch (error) {
    if (error instanceof z.ZodError) {
      logger.warn('Invalid defaultConfig.json domain value retained for administrator repair', {
        scope: `defaultConfig.${domain}`,
        issues: error.issues.map(({ path: issuePath, code }) => ({
          path: issuePath.join('.'),
          code
        }))
      });
      return;
    }
    throw error;
  }
};

/**
 * 读取 App 工作目录下可选的首次初始化增量；文件缺失等价于没有自定义默认值。
 * 文件读取或 JSON 语法错误直接抛出；字段约束异常保留原值并记录脱敏告警。
 */
export const readDefaultInstanceConfig = async (
  filePath = path.join(process.cwd(), 'defaultConfig.json')
): Promise<DefaultConfigOverrides> => {
  let content: string;
  try {
    content = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error('Unable to read defaultConfig.json');
  }

  let raw: unknown;
  try {
    raw = JSON.parse(content);
  } catch {
    throw new Error('Invalid defaultConfig.json: expected valid JSON');
  }

  const schema = z.strictObject(
    Object.fromEntries(
      SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => [
        domain,
        systemInstanceConfigDomainOverrideSchemaMap[domain].optional()
      ])
    )
  );
  const overrides = parseDefaultConfigWithWarning({
    scope: 'defaultConfig',
    schema,
    value: raw
  }) as DefaultConfigOverrides;

  for (const domain of SYSTEM_INSTANCE_CONFIG_DOMAINS) {
    if (overrides[domain] === undefined) continue;
    warnInvalidDomainDefaultConfig({ domain, overrides: overrides[domain] });
  }

  return overrides;
};

/**
 * 仅在业务域为空时原子创建全部业务域；Pro ENV 独立发布，不参与初始化判断。
 * 事务中再次判空，确保并发启动只有一个初始化结果且失败不会留下半套域文档。
 */
export const initializeEmptyInstanceConfig = async ({
  overrides
}: {
  overrides: DefaultConfigOverrides;
}): Promise<SystemInstanceConfigDomainKey[]> => {
  const now = new Date();
  const documents = SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => {
    const domainOverrides = overrides[domain] ?? {};
    warnInvalidDomainDefaultConfig({ domain, overrides: domainOverrides });
    return {
      domain,
      schemaVersion: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      revision: 1,
      overrides: encryptDomainSecrets({ domain, data: domainOverrides }),
      explicitDefaultPaths: [],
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

/** 仅当全部业务域均为空时导入工作目录下的 defaultConfig.json 并原子初始化。 */
export const initializeInstanceConfigFromDefaultFile = async (
  filePath?: string
): Promise<SystemInstanceConfigDomainKey[]> => {
  const existingScopes = await injectRepo(SystemInstanceConfigRepoToken).findScopeVersions({
    domains: SYSTEM_INSTANCE_CONFIG_DOMAINS
  });
  if (existingScopes.length > 0) {
    return [];
  }

  const overrides = await readDefaultInstanceConfig(filePath);
  return initializeEmptyInstanceConfig({ overrides });
};
