import fs from 'node:fs';
import path from 'node:path';
import { sql, type QueryExecutorProvider } from 'kysely';
import ts from 'typescript';
import type { MongoCollectionDefinition } from '../db/mongo/collection';
import {
  inspectMongoIndexes,
  syncMongoCollectionIndexes,
  type MongoIndexInspectReport,
  type MongoIndexSyncReport
} from '../db/mongo/indexSync';
import { createMongoTestHarness, createOceanBaseTestHarness } from '../db/testing';
import {
  DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES,
  extractStaticModuleSpecifierNodes
} from '../privateBoundary.mjs';

const FORBIDDEN_CONTRACT_IMPORT_PATTERNS = [
  /(?:^|\/)(?:mongo|oceanbase)(?:\/|$)/,
  /^@fastgpt\/service(?:\/|$)/,
  /^@fastgpt-sdk\/otel(?:\/|$)/
] as const;

const FORBIDDEN_DRIVER_IDENTIFIERS = new Set([
  'ObjectId',
  'ClientSession',
  'FilterQuery',
  'UpdateQuery',
  'ProjectionType',
  'AnyBulkWriteOperation'
]);

const FORBIDDEN_MONGO_OPERATORS = new Set([
  '$set',
  '$unset',
  '$inc',
  '$max',
  '$min',
  '$in',
  '$nin',
  '$ne',
  '$gt',
  '$gte',
  '$lt',
  '$lte',
  '$or',
  '$and',
  '$exists',
  '$regex',
  '$elemMatch',
  '$push',
  '$pull',
  '$addToSet',
  '$setOnInsert',
  '$bit',
  '$bitsAllClear',
  '$literal',
  '$expr',
  '$type'
]);

const isForbiddenDriverImport = (specifier: string): boolean =>
  DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES.some(
    (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`)
  );

const isZodCoerceDateCall = (node: ts.Node): boolean =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  node.expression.name.text === 'date' &&
  ts.isPropertyAccessExpression(node.expression.expression) &&
  node.expression.expression.name.text === 'coerce' &&
  ts.isIdentifier(node.expression.expression.expression) &&
  node.expression.expression.expression.text === 'z';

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

const collectTsFilesInDir = (rootDir: string): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.ts')) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
};

const collectSchemaFiles = (rootDir: string): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === 'test' ||
        entry.name === 'dist' ||
        entry.name === '.git'
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (
        entry.isFile() &&
        /(?:schema|Schema)[A-Za-z0-9_]*\.ts$|^ttl\.ts$/.test(entry.name)
      ) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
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

/** 扫描给定源码目录下所有 Mongo Schema 文件，返回仍含 `deprecated: true` 索引墓碑的相对路径清单。 */
export const findDeprecatedMongoIndexTombstones = ({
  scanRoots,
  baseDir
}: {
  scanRoots: readonly string[];
  baseDir: string;
}): string[] => {
  const offenders: string[] = [];
  for (const root of scanRoots) {
    for (const file of collectSchemaFiles(root)) {
      const content = fs.readFileSync(file, 'utf8');
      if (/\bdeprecated\s*:\s*true\b/.test(content)) {
        offenders.push(path.relative(baseDir, file).replaceAll('\\', '/'));
      }
    }
  }
  return offenders;
};

/** 校验指定 `reposRoot` 下的全部完整仓储、过渡期窄视图、CQRS 只读视图与 OceanBase DDL 是否完整登记到 `registry.ts`。 */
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

/**
 * 基于单一 TypeScript AST 提取器校验单份 DAL 契约文件（`repo.type.ts` / `_shared/*.ts`）的数据库无关纯净度：
 * 覆盖静态/类型/动态 `import`/`require`/`export`、`pg` 等全部禁用驱动包、驱动标识符、Mongo `$` 操作符与 `z.coerce.date()`。
 */
export const inspectRepoContractSourcePurity = ({
  filePath,
  source
}: {
  filePath: string;
  source: string;
}): {
  driverViolations: string[];
  hasCoerceDate: boolean;
} => {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const driverViolations: string[] = [];
  let hasCoerceDate = false;

  for (const literalNode of extractStaticModuleSpecifierNodes({ sourceFile, ts })) {
    const specifier = literalNode.text;
    if (
      isForbiddenDriverImport(specifier) ||
      FORBIDDEN_CONTRACT_IMPORT_PATTERNS.some((pattern) => pattern.test(specifier))
    ) {
      driverViolations.push(`forbidden import "${specifier}"`);
    }
  }

  const visit = (node: ts.Node) => {
    if (isZodCoerceDateCall(node)) {
      hasCoerceDate = true;
    }

    if (ts.isIdentifier(node) && FORBIDDEN_DRIVER_IDENTIFIERS.has(node.text)) {
      driverViolations.push(`forbidden driver identifier "${node.text}"`);
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (FORBIDDEN_MONGO_OPERATORS.has(node.text)) {
        driverViolations.push(`forbidden Mongo operator literal "${node.text}"`);
      }
    }

    if (ts.isPropertyName(node) && ts.isIdentifier(node)) {
      if (FORBIDDEN_MONGO_OPERATORS.has(node.text)) {
        driverViolations.push(`forbidden Mongo operator property "${node.text}"`);
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { driverViolations, hasCoerceDate };
};

/** 扫描指定作用域（Main 或 Pro）的全部 `repo.type.ts` 与 `_shared/*.ts` 契约纯净度与存在性。 */
export const inspectDalContractPurity = ({
  reposRoot,
  baseDir
}: {
  reposRoot: string;
  baseDir: string;
}): {
  missingRepoTypeFiles: string[];
  driverLeakOffenders: string[];
  coerceDateOffenders: string[];
} => {
  const missingRepoTypeFiles: string[] = [];
  const filesToCheck: string[] = [];

  for (const domain of discoverDalRepoDomains(reposRoot)) {
    const repoTypePath = path.join(reposRoot, domain, 'repo.type.ts');
    if (!fs.existsSync(repoTypePath)) {
      missingRepoTypeFiles.push(path.relative(baseDir, repoTypePath).replaceAll('\\', '/'));
    } else {
      filesToCheck.push(repoTypePath);
    }
  }
  filesToCheck.push(...collectTsFilesInDir(path.join(reposRoot, '_shared')));

  const driverLeakOffenders: string[] = [];
  const coerceDateOffenders: string[] = [];

  for (const filePath of filesToCheck) {
    const relPath = path.relative(baseDir, filePath).replaceAll('\\', '/');
    const source = fs.readFileSync(filePath, 'utf8');
    const { driverViolations, hasCoerceDate } = inspectRepoContractSourcePurity({
      filePath,
      source
    });
    for (const violation of driverViolations) {
      driverLeakOffenders.push(`${relPath}: ${violation}`);
    }
    if (hasCoerceDate) {
      coerceDateOffenders.push(relPath);
    }
  }

  return { missingRepoTypeFiles, driverLeakOffenders, coerceDateOffenders };
};
