import fs from 'node:fs';
import path from 'node:path';
import { sql, type QueryExecutorProvider } from 'kysely';
import type { MongoCollectionDefinition } from '../db/mongo/collection';
import { inspectOceanBaseDdlMigrations } from '../db/oceanbase/migrations/inspect';
import { runOceanBaseDdlMigrations } from '../db/oceanbase/migrations/runner';
import {
  validateOceanBaseDdlMigrations,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationScope
} from '../db/oceanbase/migrations/types';
import {
  inspectMongoIndexes,
  syncMongoCollectionIndexes,
  type MongoIndexInspectReport,
  type MongoIndexSyncReport
} from '../db/mongo/indexSync';
import { createMongoTestHarness, createOceanBaseTestHarness } from './index';

/** 动态发现 `db/repos/` 下所有仓储域目录（含嵌套子仓储），跳过 `_catalog`/`_shared`/`mongo`/`oceanbase`。 */
export const discoverDalRepoDomains = (reposRoot: string, prefix = ''): string[] => {
  const domains: string[] = [];
  if (!fs.existsSync(reposRoot)) {
    return domains;
  }
  for (const entry of fs.readdirSync(reposRoot, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name === '_catalog' ||
      entry.name === '_shared' ||
      entry.name === 'mongo' ||
      entry.name === 'oceanbase'
    ) {
      continue;
    }
    const domain = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
    const fullDir = path.join(reposRoot, entry.name);
    if (fs.existsSync(path.join(fullDir, 'repo.ts'))) {
      domains.push(domain);
    }
    domains.push(...discoverDalRepoDomains(fullDir, domain));
  }
  return domains.sort();
};

/** 对给定 Mongo 集合注册表执行真实副本集只增索引同步并复检零缺口、零选项漂移、零多余托管索引。 */
export const verifyMongoCollectionsIndexSync = async (
  collections: readonly MongoCollectionDefinition<unknown>[]
): Promise<{
  syncReport: MongoIndexSyncReport;
  inspectReport: MongoIndexInspectReport;
}> => {
  const harness = await createMongoTestHarness({ collections: [] });
  try {
    const syncReport = await syncMongoCollectionIndexes({
      client: harness.client,
      collections
    });
    const inspectReport = await inspectMongoIndexes({
      client: harness.client,
      collections
    });
    return { syncReport, inspectReport };
  } finally {
    await harness.close();
  }
};

/** 对给定 OceanBase DDL 清单执行实库双轮幂等建表校验（当提供 `uri` 或 `required` 为 true 时）。 */
export const verifyOceanBaseDdlsIdempotent = async ({
  ddls,
  uri,
  required = false,
  createHarness = createOceanBaseTestHarness
}: {
  ddls: readonly string[];
  uri?: string;
  required?: boolean;
  createHarness?: (options: {
    uri: string;
    tables: readonly string[];
    ddls: readonly string[];
  }) => Promise<{ db: QueryExecutorProvider; close: () => Promise<void> }>;
}): Promise<void> => {
  const trimmedUri = uri?.trim() ?? '';
  if (required && trimmedUri.length === 0) {
    throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
  }
  if (trimmedUri.length === 0 || ddls.length === 0) {
    return;
  }
  const harness = await createHarness({
    uri: trimmedUri,
    tables: [],
    ddls
  });
  try {
    // 在同一隔离库中按原顺序二次执行全部 DDL，验证幂等性（捕获缺少 IF NOT EXISTS 等二次建表报错）。
    for (const ddl of ddls) {
      await sql.raw(ddl).execute(harness.db);
    }
  } finally {
    await harness.close();
  }
};

/**
 * 校验给定 OceanBase 版本化 DDL 迁移注册表的静态完整性（排序、唯一性、非空 SQL），
 * 并在提供真实 `uri`（或 `required: true`）时于隔离实库中执行双轮幂等迁移与只读巡检校验。
 */
export const verifyOceanBaseDdlMigrationsIdempotent = async ({
  scope,
  migrations,
  uri,
  required = false
}: {
  scope: OceanBaseMigrationScope;
  migrations: readonly OceanBaseDdlMigration[];
  uri?: string;
  required?: boolean;
}): Promise<void> => {
  validateOceanBaseDdlMigrations(migrations);

  const trimmedUri = uri?.trim() ?? '';
  if (required && trimmedUri.length === 0) {
    throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
  }
  if (trimmedUri.length === 0) {
    return;
  }

  const harness = await createOceanBaseTestHarness({
    uri: trimmedUri,
    tables: [],
    ddls: []
  });
  const noopLeaseCache = {
    withLease: async <T>({
      fn
    }: {
      fn: (ctx: { signal: AbortSignal; assertValid: () => void }) => Promise<T>;
    }) => fn({ signal: new AbortController().signal, assertValid: () => undefined })
  };

  try {
    const first = await runOceanBaseDdlMigrations({
      scope,
      migrations,
      leaseCache: noopLeaseCache
    });
    const second = await runOceanBaseDdlMigrations({
      scope,
      migrations,
      leaseCache: noopLeaseCache
    });
    const inspected = await inspectOceanBaseDdlMigrations({
      scope,
      migrations
    });

    const secondAppliedCount = second.datasources.reduce(
      (sum, ds) => sum + ds.applied.length + ds.reapplied.length,
      0
    );
    if (secondAppliedCount !== 0) {
      throw new Error(
        `Second OceanBase DDL migration pass for scope "${scope}" was not idempotent (applied=${secondAppliedCount})`
      );
    }
    if (!inspected.healthy || !inspected.upToDate) {
      throw new Error(
        `OceanBase DDL migration inspect failed after apply for scope "${scope}" (healthy=${inspected.healthy}, upToDate=${inspected.upToDate}, firstApplied=${first.datasources.map((d) => d.applied.join(',')).join(';')})`
      );
    }
  } finally {
    await harness.close();
  }
};

/**
 * 校验指定 `reposRoot` 下的目录结构与 `registry.ts` 注册完整性（ESLint 无法覆盖的跨文件结构守卫）：
 * - 每个仓储域均存在 `repo.type.ts`；
 * - 完整仓储的 `mongo/schema.ts` 与 `oceanbase/table.ts` 均登记到 `registry.ts` 且计数精确一致；
 * - 过渡期窄视图 / CQRS 只读视图遵守隔离约定且冻结白名单单调收缩。
 */
export const inspectDalRegistryCompleteness = ({
  reposRoot,
  registryFilePath,
  registeredMongoCount,
  registeredOceanBaseCount,
  frozenPartialRepos = new Set<string>(),
  cqrsReadViewRepos = new Set<string>()
}: {
  reposRoot: string;
  registryFilePath: string;
  registeredMongoCount: number;
  registeredOceanBaseCount: number;
  frozenPartialRepos?: ReadonlySet<string>;
  cqrsReadViewRepos?: ReadonlySet<string>;
}): string[] => {
  const violations: string[] = [];
  const repoDomains = discoverDalRepoDomains(reposRoot);
  const registrySource = fs.readFileSync(registryFilePath, 'utf8');

  const fullMongoDomains: string[] = [];
  const oceanBaseDdlDomains: string[] = [];

  for (const domain of repoDomains) {
    if (!fs.existsSync(path.join(reposRoot, domain, 'repo.type.ts'))) {
      violations.push(`Repo "${domain}" is missing repo.type.ts`);
    }

    const mongoSchemaPath = path.join(reposRoot, domain, 'mongo/schema.ts');
    if (fs.existsSync(mongoSchemaPath)) {
      const schemaSource = fs.readFileSync(mongoSchemaPath, 'utf8');
      const isFrozenPartial = frozenPartialRepos.has(domain);
      const isCqrsReadView = cqrsReadViewRepos.has(domain);

      if (isFrozenPartial || isCqrsReadView) {
        if (!/modelName\s*:\s*['"]dal_/.test(schemaSource)) {
          violations.push(`${domain}/mongo/schema.ts must declare isolated dal_* modelName`);
        }
        if (/\bindexes\s*:/.test(schemaSource)) {
          violations.push(`${domain}/mongo/schema.ts must not own physical indexes`);
        }
        if (!/\bstrict\s*:\s*false\b/.test(schemaSource)) {
          violations.push(`${domain}/mongo/schema.ts must keep strict: false`);
        }
        if (registrySource.includes(`./${domain}/mongo/schema`)) {
          violations.push(
            `${domain} partial/read-view schema must not be registered into mongoCollections`
          );
        }
      } else {
        fullMongoDomains.push(domain);
        if (!registrySource.includes(`./${domain}/mongo/schema`)) {
          violations.push(
            `Full repo "${domain}" mongo/schema.ts must be registered in ${path.basename(registryFilePath)}`
          );
        }
      }
    }

    const oceanBaseTablePath = path.join(reposRoot, domain, 'oceanbase/table.ts');
    if (fs.existsSync(oceanBaseTablePath)) {
      oceanBaseDdlDomains.push(domain);
      if (!registrySource.includes(`./${domain}/oceanbase/table`)) {
        violations.push(
          `Repo "${domain}" oceanbase/table.ts DDL must be registered in ${path.basename(registryFilePath)}`
        );
      }
    }
  }

  for (const frozenDomain of frozenPartialRepos) {
    if (!repoDomains.includes(frozenDomain)) {
      violations.push(
        `Remove migrated domain "${frozenDomain}" from FROZEN_TRANSITIONAL_PARTIAL_REPOS`
      );
    }
  }

  if (registeredMongoCount !== fullMongoDomains.length) {
    violations.push(
      `Registered mongoCollections count (${registeredMongoCount}) !== fullMongoDomains count (${fullMongoDomains.length})`
    );
  }
  if (registeredOceanBaseCount !== oceanBaseDdlDomains.length) {
    violations.push(
      `Registered oceanBaseDdls count (${registeredOceanBaseCount}) !== oceanBaseDdlDomains count (${oceanBaseDdlDomains.length})`
    );
  }

  return violations;
};
