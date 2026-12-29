import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import {
  computeOceanBaseMigrationChecksum,
  normalizeOceanBaseMigrationSql,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationScope
} from '../db/oceanbase/migrations/types';
import {
  parseOceanBaseCreateTableNames,
  stripOceanBaseSqlCommentsAndStrings
} from './oceanbaseSql';

const ALTER_TABLE_RE =
  /\bALTER\s+TABLE\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/gi;
const PRE_GA_DISALLOWED_DDL_RE =
  /\b(?:ALTER\s+TABLE|DROP\s+(?:TEMPORARY\s+)?TABLE|RENAME\s+TABLE|TRUNCATE\b|(?:CREATE(?:\s+(?:UNIQUE|FULLTEXT|SPATIAL))?|DROP)\s+INDEX)\b/i;
const OB_PENDING_TAG_RE = /@ob-pending\b(?:\s*[:：-]?\s*(.*))?/i;

export type OceanBaseLiveColumnMeta = {
  tableName: string;
  columnName: string;
  columnType: string;
  isNullable: string;
  columnDefault: string | null;
  extra: string;
  generationExpression: string | null;
  characterSetName: string | null;
  collationName: string | null;
};

export type OceanBaseLiveIndexMeta = {
  tableName: string;
  indexName: string;
  nonUnique: number;
  seqInIndex: number;
  columnName: string | null;
  subPart: number | null;
  collation: string | null;
  indexType: string;
};

export type OceanBaseLiveSchemaSnapshot = {
  columns: readonly OceanBaseLiveColumnMeta[];
  indexes: readonly OceanBaseLiveIndexMeta[];
};

/** 开源主仓跨集合只读 CQRS 视图白名单（唯一事实源，供 `schema-drift-guard` 与 `--gaps` 共享）。 */
export const CORE_CQRS_READ_VIEW_REPOS: ReadonlySet<string> = new Set([
  'adminTeamSelector',
  'datasetTrainingError',
  'evaluationRecovery'
]);

/** 开源主仓跳过 OceanBase 建表的历史 Mongo-only 遗留表白名单（唯一事实源）。 */
export const CORE_LEGACY_MONGO_ONLY_REPOS: ReadonlySet<string> = new Set(['datasetCollectionTag']);

/** 商业版 Pro 跨集合只读 CQRS 视图白名单（与 `pro/admin/test/dal/db/schema-drift-guard.test.ts` 对齐）。 */
export const PRO_CQRS_READ_VIEW_REPOS: ReadonlySet<string> = new Set([
  'adminTeamSearch',
  'adminUserSearch'
]);

export type OceanBasePendingAnnotation = {
  file: string;
  line: number;
  summary: string;
};

export type OceanBaseSkippedTestEntry = {
  file: string;
  line: number;
  kind: 'skipIf' | 'conditional_skip';
  title: string;
};

export type OceanBaseDomainGap = {
  domain: string;
  kind: 'table' | 'view';
  /** Type 1: 尚未挂载 OceanBase 实现的新增物理表或 CQRS 只读视图。 */
  missingOceanBaseImpl: boolean;
  /** Type 2: `repo.type.ts` 声明为可选、Mongo 已实现但 OceanBase 尚未实现的方法。 */
  missingObOptionalMethods: string[];
  /** Type 4a: `repo.type.ts` 声明为可选、Mongo 已删除而仅 OceanBase 暂留的过渡回退方法（适配完须删除）。 */
  obTransitionalFallbackMethods: string[];
  /** Type 4b: `oceanbase/repo.ts` 残留但已不在 `repo.type.ts` 契约中的公开死方法。 */
  obOrphanPublicMethods: string[];
  /** Type 3 / 显式标注: 代码或测试中的 `@ob-pending` 注释条目。 */
  obPendingAnnotations: OceanBasePendingAnnotation[];
  /** TTL 缺口: Mongo `schema.ts` 声明了 `expireAfterSeconds` 但 OceanBase TTL 注册表未覆盖的物理集合名。 */
  missingTtlCollections: string[];
  /** 测试缺口: 域测试目录下独立 `*.mongo.test.ts` 文件名。 */
  mongoOnlyTestFiles: string[];
  /** 测试缺口: 契约测试中显式使用 `skipIf` / 条件 `it.skip` 跳过 OceanBase 的用例。 */
  skippedObContractTests: OceanBaseSkippedTestEntry[];
};

export type OceanBaseGapScopeReport = {
  scope: OceanBaseMigrationScope;
  totalRepos: number;
  coveredTableRepos: number;
  coveredViewRepos: number;
  pendingTableRepos: string[];
  pendingViewRepos: string[];
  domains: OceanBaseDomainGap[];
  /** 共享契约目录（`_shared/*.ts`）及域外顶层测试文件中的 `@ob-pending` 标注。 */
  sharedObPendingAnnotations: OceanBasePendingAnnotation[];
  summary: {
    domainsWithGaps: number;
    pendingRepos: number;
    missingObOptionalMethods: number;
    obTransitionalFallbackMethods: number;
    obOrphanPublicMethods: number;
    obPendingAnnotations: number;
    missingTtlCollections: number;
    mongoOnlyTestFiles: number;
    skippedObContractTests: number;
  };
};

export type OceanBaseGapReport = {
  hasGaps: boolean;
  scopes: OceanBaseGapScopeReport[];
};

const parseTsFile = (filePath: string): ts.SourceFile =>
  ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

const unwrapExpression = (expr: ts.Expression | undefined): ts.Expression | undefined => {
  let current = expr;
  while (current !== undefined) {
    if (
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isParenthesizedExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    break;
  }
  return current;
};

const extractStaticString = (expr: ts.Expression | undefined): string | undefined => {
  const unwrapped = unwrapExpression(expr);
  if (unwrapped === undefined) {
    return undefined;
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
};

const getPropertyNameText = (name: ts.PropertyName | undefined): string | undefined => {
  if (name === undefined) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
};

const discoverRepoDomains = (reposRoot: string, prefix = ''): string[] => {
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
    domains.push(...discoverRepoDomains(fullDir, domain));
  }
  return domains.sort();
};

const parseAlterTableNames = (sqlText: string): string[] => {
  const sanitized = stripOceanBaseSqlCommentsAndStrings(sqlText);
  const tables: string[] = [];
  for (const match of sanitized.matchAll(ALTER_TABLE_RE)) {
    const tableName = match[1] ?? match[2];
    if (tableName !== undefined && tableName.length > 0) {
      tables.push(tableName);
    }
  }
  return tables;
};

/**
 * 校验 `oceanbase/table.ts` 声明与 `oceanbase/migrations/registry.ts` 版本化迁移的列/索引级一致性及发布后不可变棘轮：
 * - 无增量 `ALTER TABLE` 的表：强制 `table.ts` 建表 SQL 与对应迁移 `CREATE TABLE` SQL 经归一化后逐字一致，杜绝改 `table.ts` 漏改迁移；
 * - 跨迁移重复 `CREATE TABLE` 同名表一律阻断；
 * - `forbidAlterMigrations` 默认在 `frozenMigrationChecksums` 为空（GA 前）时自动开启：要求每条 `migration.up` 仅声明单条 `CREATE TABLE IF NOT EXISTS`，禁止 `ALTER/DROP/RENAME/TRUNCATE` 及独立 `CREATE/DROP INDEX` 迁移；
 * - `frozenMigrationChecksums` 非空（OceanBase GA 后）：冻结清单内的已发布迁移禁止删除或篡改 `up` SQL（按 SHA-256 校验和立即阻断），增量改表须追加新 `ALTER TABLE` 迁移，并由实库 `diffOceanBaseSchemaSnapshots` 保障终态与 `table.ts` 一致。
 */
export const inspectOceanBaseDdlMigrationParity = ({
  tableDdlsByTable,
  migrations,
  frozenMigrationChecksums = {},
  forbidAlterMigrations
}: {
  tableDdlsByTable: ReadonlyMap<string, string>;
  migrations: readonly OceanBaseDdlMigration[];
  frozenMigrationChecksums?: Readonly<Record<string, string>>;
  forbidAlterMigrations?: boolean;
}): string[] => {
  const violations: string[] = [];
  const migrationsById = new Map<string, OceanBaseDdlMigration>();
  for (const migration of migrations) {
    migrationsById.set(migration.id, migration);
  }

  const frozenEntries = Object.entries(frozenMigrationChecksums);
  const effectiveForbidAlter = forbidAlterMigrations ?? frozenEntries.length === 0;

  for (const [migrationId, expectedChecksum] of frozenEntries) {
    const found = migrationsById.get(migrationId);
    if (found === undefined) {
      violations.push(
        `Frozen published OceanBase migration "${migrationId}" was removed from migrations registry`
      );
      continue;
    }
    const actualChecksum = computeOceanBaseMigrationChecksum(found);
    if (actualChecksum !== expectedChecksum) {
      violations.push(
        `Frozen published OceanBase migration "${migrationId}" checksum mismatch (expected ${expectedChecksum}, actual ${actualChecksum}); published migrations are immutable — append a new incremental ALTER migration instead`
      );
    }
  }

  const migrationCreateByTable = new Map<string, { id: string; sql: string }>();
  const alteredTables = new Set<string>();

  for (const migration of migrations) {
    for (const statement of migration.up) {
      const sanitized = stripOceanBaseSqlCommentsAndStrings(statement);
      const createdTables = parseOceanBaseCreateTableNames(statement);
      const altered = parseAlterTableNames(statement);

      for (const tableName of createdTables) {
        const previous = migrationCreateByTable.get(tableName);
        if (previous !== undefined) {
          violations.push(
            `Duplicate OceanBase migration CREATE TABLE for "${tableName}" (in "${previous.id}" and "${migration.id}")`
          );
          continue;
        }
        migrationCreateByTable.set(tableName, {
          id: migration.id,
          sql: normalizeOceanBaseMigrationSql(statement)
        });
      }

      for (const tableName of altered) {
        alteredTables.add(tableName);
      }

      if (effectiveForbidAlter) {
        const disallowedMatch = PRE_GA_DISALLOWED_DDL_RE.exec(sanitized);
        if (disallowedMatch !== null) {
          const targetHint = altered.length > 0 ? ` on "${altered.join(', ')}"` : '';
          violations.push(
            `Pre-GA OceanBase migration "${migration.id}" uses disallowed DDL "${disallowedMatch[0].replace(/\s+/g, ' ').toUpperCase()}"${targetHint}; before GA, update table.ts and the initial CREATE TABLE migration in place instead of adding ALTER/DROP/INDEX migrations`
          );
        } else if (createdTables.length !== 1) {
          violations.push(
            `Pre-GA OceanBase migration "${migration.id}" statement must declare exactly one CREATE TABLE IF NOT EXISTS statement (found ${createdTables.length})`
          );
        }
      }
    }
  }

  for (const [tableName, tableDdl] of tableDdlsByTable) {
    const migCreate = migrationCreateByTable.get(tableName);
    if (migCreate === undefined || alteredTables.has(tableName)) {
      continue;
    }
    const normalizedTableDdl = normalizeOceanBaseMigrationSql(tableDdl);
    if (normalizedTableDdl !== migCreate.sql) {
      violations.push(
        `Table "${tableName}" oceanbase/table.ts DDL differs from OceanBase migration "${migCreate.id}" CREATE TABLE SQL; keep table.ts and initial migration SQL aligned`
      );
    }
  }

  return violations;
};

const normalizeOptionalMetaString = (value: string | null): string | null =>
  value === null ? null : value.trim().replace(/\s+/g, ' ');

/**
 * 对比两份 OceanBase `information_schema` 表结构快照（`expected` 为 `table.ts` 直建结果，
 * `actual` 为执行全部版本化迁移后的终态结果），用于 GA 后存在增量 `ALTER TABLE` 迁移时机械锁死终态列与索引一致。
 */
export const diffOceanBaseSchemaSnapshots = ({
  expected,
  actual,
  excludedTables = new Set(['_fg_migrations'])
}: {
  expected: OceanBaseLiveSchemaSnapshot;
  actual: OceanBaseLiveSchemaSnapshot;
  excludedTables?: ReadonlySet<string>;
}): string[] => {
  const diffs: string[] = [];

  const groupColumns = (rows: readonly OceanBaseLiveColumnMeta[]) => {
    const byTable = new Map<string, Map<string, string>>();
    for (const row of rows) {
      if (excludedTables.has(row.tableName)) {
        continue;
      }
      let cols = byTable.get(row.tableName);
      if (cols === undefined) {
        cols = new Map();
        byTable.set(row.tableName, cols);
      }
      cols.set(
        row.columnName,
        JSON.stringify({
          columnType: row.columnType.toLowerCase(),
          isNullable: row.isNullable.toUpperCase(),
          columnDefault: normalizeOptionalMetaString(row.columnDefault),
          extra: row.extra.trim().toLowerCase(),
          generationExpression: normalizeOptionalMetaString(row.generationExpression),
          characterSetName: row.characterSetName?.toLowerCase() ?? null,
          collationName: row.collationName?.toLowerCase() ?? null
        })
      );
    }
    return byTable;
  };

  const groupIndexes = (rows: readonly OceanBaseLiveIndexMeta[]) => {
    const byTable = new Map<string, Map<string, OceanBaseLiveIndexMeta[]>>();
    for (const row of rows) {
      if (excludedTables.has(row.tableName)) {
        continue;
      }
      let idxMap = byTable.get(row.tableName);
      if (idxMap === undefined) {
        idxMap = new Map();
        byTable.set(row.tableName, idxMap);
      }
      let entries = idxMap.get(row.indexName);
      if (entries === undefined) {
        entries = [];
        idxMap.set(row.indexName, entries);
      }
      entries.push(row);
    }

    const serialized = new Map<string, Map<string, string>>();
    for (const [tableName, idxMap] of byTable) {
      const tableSerialized = new Map<string, string>();
      for (const [indexName, entries] of idxMap) {
        const sorted = [...entries].sort((a, b) => a.seqInIndex - b.seqInIndex);
        tableSerialized.set(
          indexName,
          JSON.stringify(
            sorted.map((entry) => ({
              nonUnique: Number(entry.nonUnique),
              seqInIndex: Number(entry.seqInIndex),
              columnName: entry.columnName,
              subPart: entry.subPart === null ? null : Number(entry.subPart),
              collation: entry.collation,
              indexType: entry.indexType.toUpperCase()
            }))
          )
        );
      }
      serialized.set(tableName, tableSerialized);
    }
    return serialized;
  };

  const expectedCols = groupColumns(expected.columns);
  const actualCols = groupColumns(actual.columns);
  const expectedIdx = groupIndexes(expected.indexes);
  const actualIdx = groupIndexes(actual.indexes);

  const allTables = Array.from(new Set([...expectedCols.keys(), ...actualCols.keys()])).sort();
  for (const tableName of allTables) {
    const expTableCols = expectedCols.get(tableName);
    const actTableCols = actualCols.get(tableName);
    if (expTableCols === undefined) {
      diffs.push(`Migrations created unexpected table "${tableName}" not present in table.ts DDLs`);
      continue;
    }
    if (actTableCols === undefined) {
      diffs.push(`Migrations did not create expected table "${tableName}" from table.ts DDLs`);
      continue;
    }

    const allColNames = Array.from(
      new Set([...expTableCols.keys(), ...actTableCols.keys()])
    ).sort();
    for (const colName of allColNames) {
      const expDef = expTableCols.get(colName);
      const actDef = actTableCols.get(colName);
      if (expDef === undefined) {
        diffs.push(
          `Table "${tableName}" column "${colName}" exists in migrations but missing from table.ts`
        );
      } else if (actDef === undefined) {
        diffs.push(
          `Table "${tableName}" column "${colName}" exists in table.ts but missing from migrations`
        );
      } else if (expDef !== actDef) {
        diffs.push(
          `Table "${tableName}" column "${colName}" differs between table.ts (${expDef}) and migrations (${actDef})`
        );
      }
    }

    const expTableIdx = expectedIdx.get(tableName) ?? new Map<string, string>();
    const actTableIdx = actualIdx.get(tableName) ?? new Map<string, string>();
    const allIdxNames = Array.from(new Set([...expTableIdx.keys(), ...actTableIdx.keys()])).sort();
    for (const indexName of allIdxNames) {
      const expDef = expTableIdx.get(indexName);
      const actDef = actTableIdx.get(indexName);
      if (expDef === undefined) {
        diffs.push(
          `Table "${tableName}" index "${indexName}" exists in migrations but missing from table.ts`
        );
      } else if (actDef === undefined) {
        diffs.push(
          `Table "${tableName}" index "${indexName}" exists in table.ts but missing from migrations`
        );
      } else if (expDef !== actDef) {
        diffs.push(
          `Table "${tableName}" index "${indexName}" differs between table.ts (${expDef}) and migrations (${actDef})`
        );
      }
    }
  }

  return diffs;
};

const extractTokenMetadata = (
  repoFilePath: string
): { interfaceNames: string[]; hasOceanBaseProvider: boolean } => {
  if (!fs.existsSync(repoFilePath)) {
    return { interfaceNames: [], hasOceanBaseProvider: false };
  }
  const sf = parseTsFile(repoFilePath);
  const interfaceNames: string[] = [];
  let hasOceanBaseProvider = false;

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'defineRepoToken' || node.expression.text === 'defineProRepoToken')
    ) {
      const typeArg = node.typeArguments?.[0];
      if (
        typeArg !== undefined &&
        ts.isTypeReferenceNode(typeArg) &&
        ts.isIdentifier(typeArg.typeName)
      ) {
        if (!interfaceNames.includes(typeArg.typeName.text)) {
          interfaceNames.push(typeArg.typeName.text);
        }
      }
      const providersArg =
        node.arguments.length >= 2 ? unwrapExpression(node.arguments[1]) : undefined;
      if (providersArg !== undefined && ts.isObjectLiteralExpression(providersArg)) {
        for (const prop of providersArg.properties) {
          if (getPropertyNameText(prop.name) !== 'oceanbase') {
            continue;
          }
          if (ts.isMethodDeclaration(prop) || ts.isShorthandPropertyAssignment(prop)) {
            hasOceanBaseProvider = true;
          } else if (ts.isPropertyAssignment(prop)) {
            const init = unwrapExpression(prop.initializer);
            if (init !== undefined && !(ts.isIdentifier(init) && init.text === 'undefined')) {
              hasOceanBaseProvider = true;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { interfaceNames, hasOceanBaseProvider };
};

const extractContractMembers = (
  repoTypePath: string,
  interfaceNames: readonly string[]
): Map<string, { optional: boolean }> => {
  const members = new Map<string, { optional: boolean }>();
  if (interfaceNames.length === 0 || !fs.existsSync(repoTypePath)) {
    return members;
  }
  const sf = parseTsFile(repoTypePath);
  const localTypes = new Map<string, ts.TypeAliasDeclaration | ts.InterfaceDeclaration>();
  for (const stmt of sf.statements) {
    if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
      localTypes.set(stmt.name.text, stmt);
    }
  }

  const visitedTypes = new Set<string>();
  const collectTypeNode = (node: ts.TypeNode): void => {
    if (ts.isTypeLiteralNode(node)) {
      for (const member of node.members) {
        if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
          const name = getPropertyNameText(member.name);
          if (name !== undefined) {
            members.set(name, { optional: member.questionToken !== undefined });
          }
        }
      }
    } else if (ts.isIntersectionTypeNode(node)) {
      for (const part of node.types) {
        collectTypeNode(part);
      }
    } else if (ts.isParenthesizedTypeNode(node)) {
      collectTypeNode(node.type);
    } else if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      collectNamedType(node.typeName.text);
    }
  };

  const collectNamedType = (typeName: string): void => {
    if (visitedTypes.has(typeName)) {
      return;
    }
    visitedTypes.add(typeName);
    const decl = localTypes.get(typeName);
    if (decl === undefined) {
      return;
    }
    if (ts.isTypeAliasDeclaration(decl)) {
      collectTypeNode(decl.type);
      return;
    }
    for (const clause of decl.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
        continue;
      }
      for (const expr of clause.types) {
        if (ts.isIdentifier(expr.expression)) {
          collectNamedType(expr.expression.text);
        }
      }
    }
    for (const member of decl.members) {
      if (ts.isPropertySignature(member) || ts.isMethodSignature(member)) {
        const name = getPropertyNameText(member.name);
        if (name !== undefined) {
          members.set(name, { optional: member.questionToken !== undefined });
        }
      }
    }
  };

  for (const name of interfaceNames) {
    collectNamedType(name);
  }
  return members;
};

const classHeritageMatches = (
  cls: ts.ClassDeclaration,
  clauseKind: ts.SyntaxKind.ImplementsKeyword | ts.SyntaxKind.ExtendsKeyword,
  targetNames: readonly string[]
): boolean =>
  cls.heritageClauses?.some(
    (clause) =>
      clause.token === clauseKind &&
      clause.types.some((typeExpr) => {
        const expr = unwrapExpression(typeExpr.expression);
        if (expr === undefined) {
          return false;
        }
        if (ts.isIdentifier(expr)) {
          return targetNames.includes(expr.text);
        }
        return ts.isPropertyAccessExpression(expr) && targetNames.includes(expr.name.text);
      })
  ) ?? false;

const extractClassPublicInfo = (
  repoImplPath: string,
  interfaceNames: readonly string[],
  fallbackBaseClassName?: 'MongoRepositoryBase' | 'OceanBaseRepositoryBase'
): { publicMembers: Set<string>; implementedNames: string[] } | undefined => {
  if (!fs.existsSync(repoImplPath)) {
    return undefined;
  }
  const sf = parseTsFile(repoImplPath);
  const classDecls = sf.statements.filter(ts.isClassDeclaration);
  const matchedByImplements =
    interfaceNames.length > 0
      ? classDecls.filter((cls) =>
          classHeritageMatches(cls, ts.SyntaxKind.ImplementsKeyword, interfaceNames)
        )
      : [];
  const matchedClasses =
    matchedByImplements.length > 0
      ? matchedByImplements
      : fallbackBaseClassName !== undefined
        ? classDecls.filter((cls) =>
            classHeritageMatches(cls, ts.SyntaxKind.ExtendsKeyword, [fallbackBaseClassName])
          )
        : [];

  if (matchedClasses.length === 0) {
    return undefined;
  }

  const publicMembers = new Set<string>();
  const implementedNames: string[] = [];
  for (const stmt of matchedClasses) {
    for (const clause of stmt.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ImplementsKeyword) {
        continue;
      }
      for (const typeExpr of clause.types) {
        const expr = unwrapExpression(typeExpr.expression);
        if (expr !== undefined && ts.isIdentifier(expr) && !implementedNames.includes(expr.text)) {
          implementedNames.push(expr.text);
        }
      }
    }
    for (const member of stmt.members) {
      if (ts.isConstructorDeclaration(member)) {
        continue;
      }
      if (
        !ts.isMethodDeclaration(member) &&
        !ts.isPropertyDeclaration(member) &&
        !ts.isGetAccessorDeclaration(member)
      ) {
        continue;
      }
      const modifiers = ts.canHaveModifiers(member) ? ts.getModifiers(member) : undefined;
      if (
        modifiers?.some(
          (mod) =>
            mod.kind === ts.SyntaxKind.PrivateKeyword ||
            mod.kind === ts.SyntaxKind.ProtectedKeyword ||
            mod.kind === ts.SyntaxKind.StaticKeyword
        )
      ) {
        continue;
      }
      if (ts.isPrivateIdentifier(member.name)) {
        continue;
      }
      const name = getPropertyNameText(member.name);
      if (name !== undefined) {
        publicMembers.add(name);
      }
    }
  }

  return { publicMembers, implementedNames };
};

/** 仅扫描词法注释 token 中的 `@ob-pending` 标注，避免匹配字符串字面量或测试文本。 */
const extractObPendingAnnotations = (
  filePath: string,
  displayPath: string
): OceanBasePendingAnnotation[] => {
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const content = fs.readFileSync(filePath, 'utf8');
  if (!content.toLowerCase().includes('@ob-pending')) {
    return [];
  }

  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.TS
  );
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    content
  );
  const annotations: OceanBasePendingAnnotation[] = [];

  while (scanner.scan() !== ts.SyntaxKind.EndOfFileToken) {
    const token = scanner.getToken();
    if (
      token !== ts.SyntaxKind.SingleLineCommentTrivia &&
      token !== ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue;
    }
    const commentStart = scanner.getTokenPos();
    const baseLine = sf.getLineAndCharacterOfPosition(commentStart).line;
    const commentText = scanner.getTokenText();
    const lines = commentText.split(/\r?\n/);

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const rawLine = lines[lineIdx]!;
      const cleaned = rawLine
        .replace(/^\s*\/\*\*?/, '')
        .replace(/\*\/\s*$/, '')
        .replace(/^\s*\/\/\s?/, '')
        .replace(/^\s*\*\s?/, '')
        .trim();
      const match = OB_PENDING_TAG_RE.exec(cleaned);
      if (match !== null) {
        annotations.push({
          file: displayPath,
          line: baseLine + lineIdx + 1,
          summary: (match[1] ?? '').trim() || '(no summary)'
        });
      }
    }
  }

  return annotations;
};

const extractCatalogCollectionNames = (catalogPath: string): Map<string, string> => {
  const map = new Map<string, string>();
  if (!fs.existsSync(catalogPath)) {
    return map;
  }
  const sf = parseTsFile(catalogPath);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyNameText(node.name);
      const val = extractStaticString(node.initializer);
      if (key !== undefined && val !== undefined) {
        map.set(key, val);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return map;
};

const extractRegisteredTtlTables = (ttlRegistryPath: string | undefined): Set<string> => {
  const tables = new Set<string>();
  if (ttlRegistryPath === undefined || !fs.existsSync(ttlRegistryPath)) {
    return tables;
  }
  const sf = parseTsFile(ttlRegistryPath);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && getPropertyNameText(node.name) === 'table') {
      const value = extractStaticString(node.initializer);
      if (value !== undefined) {
        tables.add(value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tables;
};

const extractMongoTtlCollections = (
  schemaPath: string,
  catalogNames: ReadonlyMap<string, string>,
  domain: string
): string[] => {
  if (!fs.existsSync(schemaPath)) {
    return [];
  }
  const sf = parseTsFile(schemaPath);
  const localStringConsts = new Map<string, string>();

  const collectConsts = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined
    ) {
      const unwrappedInit = unwrapExpression(node.initializer);
      const literal = extractStaticString(unwrappedInit);
      if (literal !== undefined) {
        localStringConsts.set(node.name.text, literal);
      } else if (unwrappedInit !== undefined && ts.isPropertyAccessExpression(unwrappedInit)) {
        const mapped = catalogNames.get(unwrappedInit.name.text);
        if (mapped !== undefined) {
          localStringConsts.set(node.name.text, mapped);
        }
      }
    }
    ts.forEachChild(node, collectConsts);
  };
  collectConsts(sf);

  const ttlCollections: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineMongoCollection'
    ) {
      const arg = node.arguments.length >= 1 ? unwrapExpression(node.arguments[0]) : undefined;
      if (arg !== undefined && ts.isObjectLiteralExpression(arg)) {
        let collectionName: string | undefined;
        let hasTtlIndex = false;

        for (const prop of arg.properties) {
          if (!ts.isPropertyAssignment(prop)) {
            continue;
          }
          const propName = getPropertyNameText(prop.name);
          if (propName === 'name') {
            const unwrappedName = unwrapExpression(prop.initializer);
            collectionName = extractStaticString(unwrappedName);
            if (collectionName === undefined && unwrappedName !== undefined) {
              if (ts.isIdentifier(unwrappedName)) {
                collectionName = localStringConsts.get(unwrappedName.text);
              } else if (ts.isPropertyAccessExpression(unwrappedName)) {
                collectionName = catalogNames.get(unwrappedName.name.text);
              }
            }
          } else if (propName === 'indexes') {
            const scanIndexes = (sub: ts.Node): void => {
              if (
                ts.isPropertyAssignment(sub) &&
                getPropertyNameText(sub.name) === 'expireAfterSeconds'
              ) {
                hasTtlIndex = true;
              }
              ts.forEachChild(sub, scanIndexes);
            };
            scanIndexes(prop.initializer);
          }
        }

        if (hasTtlIndex) {
          ttlCollections.push(collectionName ?? `<unresolved:${domain}>`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return ttlCollections;
};

const scanDomainTests = ({
  testsRoot,
  domain,
  repoRoot
}: {
  testsRoot: string | undefined;
  domain: string;
  repoRoot: string;
}): {
  mongoOnlyTestFiles: string[];
  skippedObContractTests: OceanBaseSkippedTestEntry[];
  testAnnotations: OceanBasePendingAnnotation[];
} => {
  const mongoOnlyTestFiles: string[] = [];
  const skippedObContractTests: OceanBaseSkippedTestEntry[] = [];
  const testAnnotations: OceanBasePendingAnnotation[] = [];

  if (testsRoot === undefined) {
    return { mongoOnlyTestFiles, skippedObContractTests, testAnnotations };
  }
  const domainTestDir = path.join(testsRoot, domain);
  if (!fs.existsSync(domainTestDir)) {
    return { mongoOnlyTestFiles, skippedObContractTests, testAnnotations };
  }

  for (const entry of fs.readdirSync(domainTestDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.test.ts')) {
      continue;
    }
    const fullPath = path.join(domainTestDir, entry.name);
    const displayPath = path.relative(repoRoot, fullPath).replaceAll('\\', '/');

    if (entry.name.endsWith('.mongo.test.ts')) {
      mongoOnlyTestFiles.push(displayPath);
    }

    testAnnotations.push(...extractObPendingAnnotations(fullPath, displayPath));

    const sf = parseTsFile(fullPath);
    const visit = (node: ts.Node): void => {
      // 1. describe.skipIf(...) / it.skipIf(...) 显式跳过 OceanBase 的测试块
      if (
        ts.isCallExpression(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'skipIf'
      ) {
        const condText = node.expression.arguments[0]?.getText(sf) ?? '';
        if (
          condText.includes('dialect') &&
          (condText.includes('mongo') || condText.includes('oceanbase'))
        ) {
          const title = extractStaticString(node.arguments[0]) ?? '<unnamed>';
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          skippedObContractTests.push({
            file: displayPath,
            line: pos.line + 1,
            kind: 'skipIf',
            title
          });
        }
      }

      // 2. (backend.dialect === 'mongo' ? it : it.skip)(...) 条件跳过
      if (
        ts.isCallExpression(node) &&
        ts.isParenthesizedExpression(node.expression) &&
        ts.isConditionalExpression(node.expression.expression)
      ) {
        const cond = node.expression.expression;
        const condText = cond.condition.getText(sf);
        const branchText = `${cond.whenTrue.getText(sf)} ${cond.whenFalse.getText(sf)}`;
        if (
          condText.includes('dialect') &&
          (condText.includes('mongo') || condText.includes('oceanbase')) &&
          branchText.includes('.skip')
        ) {
          const title = extractStaticString(node.arguments[0]) ?? '<unnamed>';
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          skippedObContractTests.push({
            file: displayPath,
            line: pos.line + 1,
            kind: 'conditional_skip',
            title
          });
        }
      }

      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { mongoOnlyTestFiles, skippedObContractTests, testAnnotations };
};

/**
 * 基于 TypeScript AST 静态扫描指定作用域（`core` / `pro`）的 OceanBase 适配缺口，零运行时副作用：
 * - Type 1：未挂载 OceanBase 实现的新增物理表仓储或 CQRS 只读视图；
 * - Type 2：`repo.type.ts` 临时可选、Mongo 已实现而 OceanBase 未实现的方法；
 * - Type 3：代码与测试中的极简 `@ob-pending` 注释标注；
 * - Type 4：OceanBase 暂留待退役的过渡回退方法（OB 有 / Mongo 无）与已脱离契约的公开死方法；
 * - TTL 缺口：Mongo 声明了 `expireAfterSeconds` 但 OceanBase TTL 注册表尚未登记的集合；
 * - 测试缺口：独立 `*.mongo.test.ts` 与显式 `skipIf` 跳过 OceanBase 的契约测试。
 */
export const inspectOceanBaseScopeGaps = ({
  scope,
  repoRoot,
  reposRoot,
  testsRoot,
  ttlRegistryPath,
  legacyMongoOnlyRepos = new Set<string>(),
  cqrsReadViewRepos = new Set<string>()
}: {
  scope: OceanBaseMigrationScope;
  repoRoot: string;
  reposRoot: string;
  testsRoot?: string;
  ttlRegistryPath?: string;
  legacyMongoOnlyRepos?: ReadonlySet<string>;
  cqrsReadViewRepos?: ReadonlySet<string>;
}): OceanBaseGapScopeReport => {
  const allDomains = discoverRepoDomains(reposRoot);
  const catalogNames = extractCatalogCollectionNames(
    path.join(reposRoot, '_catalog/mongoCollectionNames.ts')
  );
  const registeredTtlTables = extractRegisteredTtlTables(ttlRegistryPath);

  let coveredTableRepos = 0;
  let coveredViewRepos = 0;
  const pendingTableRepos: string[] = [];
  const pendingViewRepos: string[] = [];
  const domainsWithGaps: OceanBaseDomainGap[] = [];

  for (const domain of allDomains) {
    if (legacyMongoOnlyRepos.has(domain)) {
      continue;
    }

    const isView = cqrsReadViewRepos.has(domain);
    const domainDir = path.join(reposRoot, domain);
    const repoPath = path.join(domainDir, 'repo.ts');
    const repoTypePath = path.join(domainDir, 'repo.type.ts');
    const mongoSchemaPath = path.join(domainDir, 'mongo/schema.ts');
    const mongoRepoPath = path.join(domainDir, 'mongo/repo.ts');
    const obTablePath = path.join(domainDir, 'oceanbase/table.ts');
    const obRepoPath = path.join(domainDir, 'oceanbase/repo.ts');

    const { interfaceNames, hasOceanBaseProvider } = extractTokenMetadata(repoPath);
    const hasObImpl = isView
      ? fs.existsSync(obRepoPath) && hasOceanBaseProvider
      : fs.existsSync(obTablePath) && fs.existsSync(obRepoPath) && hasOceanBaseProvider;

    if (hasObImpl) {
      if (isView) {
        coveredViewRepos += 1;
      } else {
        coveredTableRepos += 1;
      }
    } else if (isView) {
      pendingViewRepos.push(domain);
    } else {
      pendingTableRepos.push(domain);
    }

    const missingObOptionalMethods: string[] = [];
    const obTransitionalFallbackMethods: string[] = [];
    const obOrphanPublicMethods: string[] = [];

    if (hasObImpl) {
      const primaryContractMembers = extractContractMembers(repoTypePath, interfaceNames);
      const mongoInfo = extractClassPublicInfo(
        mongoRepoPath,
        interfaceNames,
        'MongoRepositoryBase'
      );
      const obInfo = extractClassPublicInfo(obRepoPath, interfaceNames, 'OceanBaseRepositoryBase');

      if (obInfo !== undefined) {
        const allObContractNames = Array.from(
          new Set([...interfaceNames, ...obInfo.implementedNames])
        );
        const allDeclaredObContractMembers = extractContractMembers(
          repoTypePath,
          allObContractNames
        );
        for (const [memberName, meta] of primaryContractMembers) {
          if (!meta.optional) {
            continue;
          }
          const inMongo = mongoInfo?.publicMembers.has(memberName) ?? false;
          const inOb = obInfo.publicMembers.has(memberName);
          if (inMongo && !inOb) {
            missingObOptionalMethods.push(memberName);
          } else if (!inMongo && inOb) {
            obTransitionalFallbackMethods.push(memberName);
          }
        }
        for (const memberName of obInfo.publicMembers) {
          if (!allDeclaredObContractMembers.has(memberName)) {
            obOrphanPublicMethods.push(memberName);
          }
        }
      }
    }

    const missingTtlCollections = isView
      ? []
      : extractMongoTtlCollections(mongoSchemaPath, catalogNames, domain).filter(
          (collectionName) => !registeredTtlTables.has(collectionName)
        );

    const obPendingAnnotations: OceanBasePendingAnnotation[] = [];
    for (const sourceFile of [
      repoPath,
      repoTypePath,
      mongoSchemaPath,
      mongoRepoPath,
      obTablePath,
      obRepoPath
    ]) {
      const displayPath = path.relative(repoRoot, sourceFile).replaceAll('\\', '/');
      obPendingAnnotations.push(...extractObPendingAnnotations(sourceFile, displayPath));
    }

    const { mongoOnlyTestFiles, skippedObContractTests, testAnnotations } = scanDomainTests({
      testsRoot,
      domain,
      repoRoot
    });
    obPendingAnnotations.push(...testAnnotations);

    missingObOptionalMethods.sort();
    obTransitionalFallbackMethods.sort();
    obOrphanPublicMethods.sort();
    missingTtlCollections.sort();
    mongoOnlyTestFiles.sort();

    const hasDomainGap =
      !hasObImpl ||
      missingObOptionalMethods.length > 0 ||
      obTransitionalFallbackMethods.length > 0 ||
      obOrphanPublicMethods.length > 0 ||
      obPendingAnnotations.length > 0 ||
      missingTtlCollections.length > 0 ||
      mongoOnlyTestFiles.length > 0 ||
      skippedObContractTests.length > 0;

    if (hasDomainGap) {
      domainsWithGaps.push({
        domain,
        kind: isView ? 'view' : 'table',
        missingOceanBaseImpl: !hasObImpl,
        missingObOptionalMethods,
        obTransitionalFallbackMethods,
        obOrphanPublicMethods,
        obPendingAnnotations,
        missingTtlCollections,
        mongoOnlyTestFiles,
        skippedObContractTests
      });
    }
  }

  const sharedObPendingAnnotations: OceanBasePendingAnnotation[] = [];
  const sharedDir = path.join(reposRoot, '_shared');
  if (fs.existsSync(sharedDir)) {
    for (const entry of fs.readdirSync(sharedDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) {
        continue;
      }
      const fullPath = path.join(sharedDir, entry.name);
      const displayPath = path.relative(repoRoot, fullPath).replaceAll('\\', '/');
      sharedObPendingAnnotations.push(...extractObPendingAnnotations(fullPath, displayPath));
    }
  }
  if (testsRoot !== undefined && fs.existsSync(testsRoot)) {
    for (const entry of fs.readdirSync(testsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.test.ts')) {
        continue;
      }
      const fullPath = path.join(testsRoot, entry.name);
      const displayPath = path.relative(repoRoot, fullPath).replaceAll('\\', '/');
      sharedObPendingAnnotations.push(...extractObPendingAnnotations(fullPath, displayPath));
    }
  }

  const summary = {
    domainsWithGaps: domainsWithGaps.length,
    pendingRepos: pendingTableRepos.length + pendingViewRepos.length,
    missingObOptionalMethods: domainsWithGaps.reduce(
      (sum, d) => sum + d.missingObOptionalMethods.length,
      0
    ),
    obTransitionalFallbackMethods: domainsWithGaps.reduce(
      (sum, d) => sum + d.obTransitionalFallbackMethods.length,
      0
    ),
    obOrphanPublicMethods: domainsWithGaps.reduce(
      (sum, d) => sum + d.obOrphanPublicMethods.length,
      0
    ),
    obPendingAnnotations:
      domainsWithGaps.reduce((sum, d) => sum + d.obPendingAnnotations.length, 0) +
      sharedObPendingAnnotations.length,
    missingTtlCollections: domainsWithGaps.reduce(
      (sum, d) => sum + d.missingTtlCollections.length,
      0
    ),
    mongoOnlyTestFiles: domainsWithGaps.reduce((sum, d) => sum + d.mongoOnlyTestFiles.length, 0),
    skippedObContractTests: domainsWithGaps.reduce(
      (sum, d) => sum + d.skippedObContractTests.length,
      0
    )
  };

  return {
    scope,
    totalRepos: allDomains.length,
    coveredTableRepos,
    coveredViewRepos,
    pendingTableRepos,
    pendingViewRepos,
    domains: domainsWithGaps,
    sharedObPendingAnnotations,
    summary
  };
};

/** 扫描当前工作区 `core` / `pro` 的 OceanBase 增量适配缺口汇总报告（供 `pnpm db:ob:inspect -- --gaps` 使用）。 */
export const inspectWorkspaceOceanBaseGaps = ({
  repoRoot,
  scopes
}: {
  repoRoot: string;
  scopes: readonly OceanBaseMigrationScope[];
}): OceanBaseGapReport => {
  const reports: OceanBaseGapScopeReport[] = [];

  for (const scope of scopes) {
    if (scope === 'core') {
      reports.push(
        inspectOceanBaseScopeGaps({
          scope: 'core',
          repoRoot,
          reposRoot: path.join(repoRoot, 'packages/dal/db/repos'),
          testsRoot: path.join(repoRoot, 'packages/dal/test/db/repos'),
          ttlRegistryPath: path.join(repoRoot, 'packages/dal/db/oceanbase/ttl/registry.ts'),
          legacyMongoOnlyRepos: CORE_LEGACY_MONGO_ONLY_REPOS,
          cqrsReadViewRepos: CORE_CQRS_READ_VIEW_REPOS
        })
      );
      continue;
    }

    const proReposRoot = path.join(repoRoot, 'pro/admin/src/dal/db/repos');
    if (!fs.existsSync(proReposRoot)) {
      continue;
    }
    reports.push(
      inspectOceanBaseScopeGaps({
        scope: 'pro',
        repoRoot,
        reposRoot: proReposRoot,
        testsRoot: path.join(repoRoot, 'pro/admin/test/dal/db/repos'),
        ttlRegistryPath: path.join(repoRoot, 'pro/admin/src/dal/db/oceanbase/ttl/registry.ts'),
        legacyMongoOnlyRepos: new Set<string>(),
        cqrsReadViewRepos: PRO_CQRS_READ_VIEW_REPOS
      })
    );
  }

  return {
    hasGaps: reports.some((r) => r.domains.length > 0 || r.sharedObPendingAnnotations.length > 0),
    scopes: reports
  };
};

/** 将 OceanBase 适配缺口报告格式化为面向开发与 Agent 领单的可读清单。 */
export const formatOceanBaseGapReport = (report: OceanBaseGapReport): string => {
  const lines: string[] = ['OceanBase Adaptation Gap Report (Static AST Inspection)'];

  for (const scopeReport of report.scopes) {
    const s = scopeReport.summary;
    lines.push('');
    lines.push(
      `Scope: ${scopeReport.scope} | coveredTables=${scopeReport.coveredTableRepos} coveredViews=${scopeReport.coveredViewRepos} pendingRepos=${s.pendingRepos} domainsWithGaps=${s.domainsWithGaps}`
    );
    lines.push(
      `  totals: missingMethods=${s.missingObOptionalMethods} fallbackToRetire=${s.obTransitionalFallbackMethods} orphanObMethods=${s.obOrphanPublicMethods} pendingAnnotations=${s.obPendingAnnotations} missingTtl=${s.missingTtlCollections} mongoOnlyTests=${s.mongoOnlyTestFiles} skippedObTests=${s.skippedObContractTests}`
    );

    if (scopeReport.domains.length === 0 && scopeReport.sharedObPendingAnnotations.length === 0) {
      lines.push('  (no detected OceanBase gaps)');
      continue;
    }

    if (scopeReport.sharedObPendingAnnotations.length > 0) {
      lines.push('  [_shared / top-level tests]');
      for (const ann of scopeReport.sharedObPendingAnnotations) {
        lines.push(`    - [Type 3 / @ob-pending] ${ann.file}:${ann.line} — ${ann.summary}`);
      }
    }

    for (const domain of scopeReport.domains) {
      lines.push(`  [${domain.domain}] (${domain.kind})`);
      if (domain.missingOceanBaseImpl) {
        lines.push('    - [Type 1] missing oceanbase implementation (table/repo/token)');
      }
      if (domain.missingObOptionalMethods.length > 0) {
        lines.push(
          `    - [Type 2] missing OB optional methods (${domain.missingObOptionalMethods.length}): ${domain.missingObOptionalMethods.join(', ')}`
        );
      }
      if (domain.obTransitionalFallbackMethods.length > 0) {
        lines.push(
          `    - [Type 4] transitional OB fallback methods to retire (${domain.obTransitionalFallbackMethods.length}): ${domain.obTransitionalFallbackMethods.join(', ')}`
        );
      }
      if (domain.obOrphanPublicMethods.length > 0) {
        lines.push(
          `    - [Type 4] orphan OB public methods not in repo.type.ts (${domain.obOrphanPublicMethods.length}): ${domain.obOrphanPublicMethods.join(', ')}`
        );
      }
      if (domain.missingTtlCollections.length > 0) {
        lines.push(
          `    - [TTL] missing OceanBase TTL registry entries: ${domain.missingTtlCollections.join(', ')}`
        );
      }
      for (const ann of domain.obPendingAnnotations) {
        lines.push(`    - [Type 3 / @ob-pending] ${ann.file}:${ann.line} — ${ann.summary}`);
      }
      for (const file of domain.mongoOnlyTestFiles) {
        lines.push(`    - [Test] standalone Mongo-only test file: ${file}`);
      }
      for (const skipped of domain.skippedObContractTests) {
        lines.push(
          `    - [Test] OB skipped (${skipped.kind}) ${skipped.file}:${skipped.line} — ${skipped.title}`
        );
      }
    }
  }

  return `${lines.join('\n')}\n`;
};
