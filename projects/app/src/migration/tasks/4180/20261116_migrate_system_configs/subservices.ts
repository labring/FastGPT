import { injectRepo } from '@fastgpt/dal/db/container';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import {
  agentSandboxProxyEnvKeys,
  readMigrationDomainConfig,
  readMigrationConfigValue
} from './validation';
import {
  decryptDomainSecrets,
  encryptDomainSecrets
} from '@fastgpt/service/common/system/systemInstanceConfig/secrets';
import { isDeepStrictEqual } from 'node:util';
import z from 'zod';
import { isValidServiceBaseUrl } from '@fastgpt/global/common/string/url';
import { stripDeprecatedOverrides } from './cleanup';
import { isPlainRecord, toPlainRecord } from '@fastgpt/global/common/system/utils';
import { NumSchema } from '@fastgpt/global/common/zod';

const logger = getLogger(LogCategories.SYSTEM.UPGRADE);

const LegacyConnectionEnvSchema = z.object({
  CODE_SANDBOX_URL: z
    .string()
    .refine((value) => value === '' || isValidServiceBaseUrl(value))
    .optional(),
  CODE_SANDBOX_TOKEN: z.string().optional()
});

/**
 * 将代码沙箱连接一次性搬入实例配置，补齐 MCP SSE 开关。
 * 一条域文档采用全量幂等 CAS：已有值和显式默认标记优先，填空值也持久化，避免重跑复活 ENV。
 * 历史 ENV 仅在缺少对应目标叶子时校验；异常不包含源值，且写入前完成整个域校验。
 */
export const rehomeSubserviceConnections = async ({
  assertActive,
  legacyEnv = process.env
}: {
  assertActive: () => Promise<void>;
  legacyEnv?: Record<string, string | undefined>;
}) => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await instanceConfigRepo.findRawByDomain({
      domain: 'subservice',
      includeStringIdFallback: true
    });
    if (!doc) throw new Error('Subservice instance config is missing');
    // 与统一清理阶段使用同一份废弃声明，单独重试补缺时也不带回旧键。
    const decodedOverrides = decryptDomainSecrets('subservice', doc.overrides ?? {});
    const { overrides } = stripDeprecatedOverrides('subservice', decodedOverrides);
    // 既有地址可能包含凭据，解析失败时不能将原始配置带入迁移错误。
    const config = (() => {
      try {
        return readMigrationDomainConfig({ domain: 'subservice', overrides });
      } catch {
        throw new Error('Invalid existing subservice configuration');
      }
    })();
    const paths = doc.explicitDefaultPaths ?? [];
    if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string')) {
      throw new Error('Invalid subservice explicit-default metadata');
    }
    const hasCodeValue = (key: string) =>
      Object.hasOwn(overrides.codeSandbox ?? {}, key) || paths.includes(`codeSandbox.${key}`);
    const source = readMigrationConfigValue({
      name: 'codeSandbox',
      schema: LegacyConnectionEnvSchema,
      value: {
        ...(!hasCodeValue('url') ? { CODE_SANDBOX_URL: legacyEnv.CODE_SANDBOX_URL?.trim() } : {}),
        ...(!hasCodeValue('token') ? { CODE_SANDBOX_TOKEN: legacyEnv.CODE_SANDBOX_TOKEN } : {})
      }
    });

    // URL 缺省不再默认指向 localhost；Token 缺省仅在实际迁入历史 URL 时沿用旧默认值。
    const url = hasCodeValue('url') ? config.codeSandbox.url : (source.CODE_SANDBOX_URL ?? '');
    const token = hasCodeValue('token')
      ? config.codeSandbox.token
      : (source.CODE_SANDBOX_TOKEN ?? (url ? 'codesandbox' : ''));
    // 旧版 enabled 的默认值是 true；URL 尚未迁入时的默认标记不能被新版 false 重新解释。
    const hasStoredEnabled = Object.hasOwn(overrides.codeSandbox ?? {}, 'enabled');
    const oldEnabledDefault = paths.includes('codeSandbox.enabled') && !hasCodeValue('url');
    const enabled =
      hasStoredEnabled || (hasCodeValue('enabled') && !oldEnabledDefault)
        ? config.codeSandbox.enabled
        : Boolean(url && token);
    const mcpEnabled =
      Object.hasOwn(overrides.mcp ?? {}, 'enabled') || paths.includes('mcp.enabled')
        ? config.mcp.enabled
        : Boolean(config.mcp.sseProxyUrl);
    const target = {
      ...overrides,
      codeSandbox: { ...config.codeSandbox, enabled, url, token },
      mcp: { ...config.mcp, enabled: mcpEnabled }
    };
    readMigrationDomainConfig({ domain: 'subservice', overrides: target });
    if (isDeepStrictEqual(target, decodedOverrides)) return { updatedDocuments: 0 };

    await assertActive();
    const result = await instanceConfigRepo.updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setOverrides: encryptDomainSecrets({
          domain: 'subservice',
          data: target,
          previousStored: doc.overrides
        }),
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
  }
  throw new Error('Subservice connection migration repeatedly conflicted with config updates');
};

/** 验证迁移叶子已持久化或被管理员明确保存为默认值，不能仅依赖默认快照判断完成。 */
export const verifyRehomedSubserviceConnections = async () => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
    domain: 'subservice',
    includeStringIdFallback: true
  });
  if (!doc) throw new Error('Subservice instance config is missing');
  readMigrationDomainConfig({
    domain: 'subservice',
    overrides: decryptDomainSecrets('subservice', doc.overrides)
  });
  const storedOverrides = toPlainRecord(doc.overrides);
  const explicitPaths = Array.isArray(doc.explicitDefaultPaths) ? doc.explicitDefaultPaths : [];
  for (const [group, key] of [
    ['codeSandbox', 'url'],
    ['codeSandbox', 'token'],
    ['codeSandbox', 'enabled'],
    ['mcp', 'enabled']
  ] as const) {
    if (
      !Object.hasOwn(toPlainRecord(storedOverrides[group]), key) &&
      !explicitPaths.includes(`${group}.${key}`)
    ) {
      throw new Error('Subservice connection migration is incomplete');
    }
  }
};

/**
 * 单域文档采用幂等全量重跑和 revision CAS，一次性迁入主服务的代理连接配置。
 * 已有叶子与显式默认标记优先；持久化空值防止重跑复活已清空的旧 ENV，不删除旧来源。
 */
export const rehomeAgentSandboxProxy = async ({
  assertActive,
  legacyEnv = process.env
}: {
  assertActive: () => Promise<void>;
  legacyEnv?: Record<string, string | undefined>;
}) => {
  const instanceConfigRepo = injectRepo(SystemInstanceConfigRepoToken);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await instanceConfigRepo.findRawByDomain({ domain: 'subservice' });
    if (!doc) throw new Error('Subservice instance config is missing');

    const overrides = decryptDomainSecrets('subservice', toPlainRecord(doc.overrides));
    const paths = doc.explicitDefaultPaths ?? [];
    if (!Array.isArray(paths) || !paths.every((path): path is string => typeof path === 'string')) {
      throw new Error('Invalid subservice explicit-default metadata');
    }
    try {
      readMigrationDomainConfig({ domain: 'subservice', overrides });
    } catch {
      throw new Error('Invalid existing subservice configuration');
    }
    const agentSandbox = toPlainRecord(overrides.agentSandbox);
    const storedProxy = agentSandbox.proxy;
    if (storedProxy !== undefined && !isPlainRecord(storedProxy)) {
      logger.warn('Invalid migrated proxy retained', { path: 'agentSandbox.proxy' });
      return { updatedDocuments: 0 };
    }
    const previous = toPlainRecord(storedProxy);
    const proxy = Object.fromEntries(
      Object.entries(agentSandboxProxyEnvKeys).map(([key, envKey]) => [
        key,
        Object.hasOwn(previous, key)
          ? previous[key]
          : paths.includes(`agentSandbox.proxy.${key}`)
            ? ''
            : (legacyEnv[envKey] ?? '')
      ])
    );
    const target: Record<string, unknown> = {
      ...overrides,
      agentSandbox: { ...agentSandbox, proxy }
    };

    // 诊断整域保存约束后保留历史值；告警不携带可能含凭据的源值或 Zod 原始 issue。
    try {
      readMigrationDomainConfig({ domain: 'subservice', overrides: target });
    } catch {
      throw new Error('Invalid Agent Sandbox proxy configuration during migration');
    }
    if (isDeepStrictEqual(target, overrides)) return { updatedDocuments: 0 };

    await assertActive();
    const result = await instanceConfigRepo.updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setOverrides: encryptDomainSecrets({
          domain: 'subservice',
          data: target,
          previousStored: doc.overrides
        }),
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
  }
  throw new Error('Agent Sandbox proxy migration repeatedly conflicted with config updates');
};

/** 验证三个目标叶子均已落库或显式清空，不能把 Schema 默认值当作迁移已完成。 */
export const verifyAgentSandboxProxyMigration = async () => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
    domain: 'subservice'
  });
  if (!doc) throw new Error('Subservice instance config is missing');
  try {
    readMigrationDomainConfig({
      domain: 'subservice',
      overrides: decryptDomainSecrets('subservice', doc.overrides)
    });
  } catch {
    throw new Error('Invalid Agent Sandbox proxy configuration after migration');
  }
  const storedOverrides = toPlainRecord(doc.overrides);
  const storedAgentSandbox = toPlainRecord(storedOverrides.agentSandbox);
  if (Object.hasOwn(storedAgentSandbox, 'proxy') && !isPlainRecord(storedAgentSandbox.proxy))
    return;
  const storedProxy = toPlainRecord(storedAgentSandbox.proxy);
  const explicitPaths = Array.isArray(doc.explicitDefaultPaths) ? doc.explicitDefaultPaths : [];
  for (const key of Object.keys(agentSandboxProxyEnvKeys)) {
    if (!Object.hasOwn(storedProxy, key) && !explicitPaths.includes(`agentSandbox.proxy.${key}`)) {
      throw new Error('Agent Sandbox proxy migration is incomplete');
    }
  }
};

const legacyKeys = {
  cpuOvercommitFactor: 'AGENT_SANDBOX_CPU_OVERCOMMIT_FACTOR',
  memoryOvercommitFactor: 'AGENT_SANDBOX_MEMORY_OVERCOMMIT_FACTOR'
} as const;

/** 迁移和完成校验共用的读取边界；错误仅报告配置位置，不复制原配置或源值。 */
const readOvercommitDocument = async () => {
  const doc = await injectRepo(SystemInstanceConfigRepoToken).findRawByDomain({
    domain: 'subservice'
  });
  if (!doc) throw new Error('Subservice instance config is missing');
  const overrides = decryptDomainSecrets('subservice', toPlainRecord(doc.overrides));
  const explicitPaths = doc.explicitDefaultPaths ?? [];
  if (
    !Array.isArray(explicitPaths) ||
    !explicitPaths.every((path): path is string => typeof path === 'string')
  ) {
    throw new Error('Invalid subservice explicit-default metadata');
  }
  readMigrationDomainConfig({ domain: 'subservice', overrides });
  return { doc, overrides, explicitPaths: new Set<string>(explicitPaths) };
};

/**
 * 单文档采用幂等全量重跑与 revision CAS，一次性导入 App 进程的旧超卖 ENV。
 * 已有字段及显式默认值优先；缺少旧值时持久化 1，防止后续重跑重新读取变化后的 ENV。
 */
export const rehomeSandboxOvercommit = async ({
  assertActive,
  legacyEnv = process.env
}: {
  assertActive: () => Promise<void>;
  legacyEnv?: Record<string, string | undefined>;
}) => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { doc, overrides, explicitPaths } = await readOvercommitDocument();
    const agentSandbox = toPlainRecord(overrides.agentSandbox);
    const previous = toPlainRecord(agentSandbox.opensandbox);
    const missingKeys = (Object.keys(legacyKeys) as (keyof typeof legacyKeys)[]).filter(
      (key) =>
        !Object.hasOwn(previous, key) && !explicitPaths.has(`agentSandbox.opensandbox.${key}`)
    );
    if (missingKeys.length === 0) return { updatedDocuments: 0 };

    const imported = Object.fromEntries(
      missingKeys.map((key) => {
        const raw = legacyEnv[legacyKeys[key]];
        const value = readMigrationConfigValue({
          name: legacyKeys[key],
          schema: NumSchema.min(1),
          value: raw?.trim() ? raw : 1
        });
        return [key, value];
      })
    );
    const target: Record<string, unknown> = {
      ...overrides,
      agentSandbox: {
        ...agentSandbox,
        opensandbox: { ...previous, ...imported }
      }
    };
    try {
      readMigrationDomainConfig({ domain: 'subservice', overrides: target });
    } catch {
      throw new Error('Invalid sandbox overcommit configuration during migration');
    }

    await assertActive();
    const result = await injectRepo(SystemInstanceConfigRepoToken).updateRawByCas({
      data: {
        id: doc._id,
        expectedRevision: doc.revision,
        matchMissingRevision: doc.revision === undefined,
        setOverrides: encryptDomainSecrets({
          domain: 'subservice',
          data: target,
          previousStored: doc.overrides
        }),
        updatedAt: new Date(),
        updatedBy: { actor: 'migration' }
      }
    });
    if (result.modifiedCount === 1) return { updatedDocuments: 1 };
    // 管理员可能并发保存了其中一个字段；重读后只迁移仍缺失的字段。
  }
  throw new Error('Sandbox overcommit migration repeatedly conflicted with config updates');
};

/** 两项均需有持久化依据；Schema 默认值本身不能证明迁移已完成。 */
export const verifySandboxOvercommitMigration = async () => {
  const { overrides, explicitPaths } = await readOvercommitDocument();
  const config = toPlainRecord(toPlainRecord(overrides.agentSandbox).opensandbox);
  for (const key of Object.keys(legacyKeys)) {
    if (!Object.hasOwn(config, key) && !explicitPaths.has(`agentSandbox.opensandbox.${key}`)) {
      throw new Error(`Sandbox overcommit migration is incomplete: ${key}`);
    }
  }
};
