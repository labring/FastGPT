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
  discoverDalRepoDomains,
  extractStaticStringLiteral,
  extractTokenMetadata,
  getPropertyNameText,
  parseTsSourceFile,
  unwrapTypeAssertions
} from './dalAstUtils';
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
  kind: 'skipIf' | 'runIf' | 'conditional_skip';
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
  /** TTL 缺口: Mongo `schema.ts` 声明了 `expireAfterSeconds` 但 OceanBase TTL 注册表未覆盖的物理集合名（或无法静态判定的待核对项）。 */
  missingTtlCollections: string[];
  /** 测试缺口: 域测试目录下独立 `*.mongo.test.ts` 文件名。 */
  mongoOnlyTestFiles: string[];
  /** 测试缺口: 契约测试中显式使用 `skipIf` / `runIf` / 条件 `.skip` 跳过 OceanBase 的用例。 */
  skippedObContractTests: OceanBaseSkippedTestEntry[];
};

export type OceanBaseGapScopeReport = {
  scope: OceanBaseMigrationScope;
  gapIds: string[];
  unresolved: { domain: string; reason: string }[];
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
  requestedScopes: readonly OceanBaseMigrationScope[];
  skippedScopes: { scope: OceanBaseMigrationScope; reason: 'missing-repos' | 'empty-repos' }[];
  complete: boolean;
  hasGaps: boolean;
  scopes: OceanBaseGapScopeReport[];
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

/**
 * 仅规范化 SQL 表达式中引号之外的空白（保留单引号、双引号与反引号字面量内的全部原始空白与转义字符），
 * 防止压缩 `COALESCE(\`col\`, '  ')` 等字符串字面量内的有效空格。
 */
const normalizeSqlExpressionOutsideLiterals = (value: string | null): string | null => {
  if (value === null) {
    return null;
  }
  const parts: string[] = [];
  let i = 0;
  let pendingSpace = false;

  while (i < value.length) {
    const ch = value[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      if (pendingSpace && parts.length > 0) {
        parts.push(' ');
      }
      pendingSpace = false;
      const quote = ch;
      const start = i;
      i += 1;
      while (i < value.length) {
        const inner = value[i]!;
        if (quote !== '`' && inner === '\\' && i + 1 < value.length) {
          i += 2;
          continue;
        }
        if (inner === quote) {
          if (value[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      parts.push(value.slice(start, i));
      continue;
    }

    if (/\s/.test(ch)) {
      pendingSpace = true;
      i += 1;
      continue;
    }

    if (pendingSpace && parts.length > 0) {
      parts.push(' ');
    }
    pendingSpace = false;
    parts.push(ch);
    i += 1;
  }

  return parts.join('');
};

/**
 * 对比两份 OceanBase `information_schema` 表结构快照（`expected` 为 `table.ts` 直建结果，
 * `actual` 为执行全部版本化迁移后的终态结果），用于 GA 后存在增量 `ALTER TABLE` 迁移时机械锁死终态列与索引一致。
 *
 * - `columnDefault` 严格原样逐字节比对（保留 `''`、`' '`、前后空格等有效默认值空白）；
 * - `generationExpression` 仅规范化引号之外的空白，引号内字符串字面量原样保留。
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
          columnDefault: row.columnDefault,
          extra: row.extra.trim().toLowerCase(),
          generationExpression: normalizeSqlExpressionOutsideLiterals(row.generationExpression),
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

const extractContractMembers = ({
  repoTypePath,
  repoPath,
  interfaceNames,
  unresolved
}: {
  repoTypePath: string;
  repoPath: string;
  interfaceNames: readonly string[];
  unresolved: Set<string>;
}): Map<string, { optional: boolean }> => {
  const members = new Map<string, { optional: boolean }>();
  // 支持本域契约和 Token 文件中的能力绑定。遇外部类型或不支持的组合只报告待核对，不猜测其成员。
  const localTypes = new Map<string, ts.TypeAliasDeclaration | ts.InterfaceDeclaration>();
  for (const file of [repoPath, repoTypePath]) {
    if (!fs.existsSync(file)) {
      unresolved.add(path.basename(file));
      continue;
    }
    for (const stmt of parseTsSourceFile(file).statements) {
      if (ts.isTypeAliasDeclaration(stmt) || ts.isInterfaceDeclaration(stmt)) {
        localTypes.set(stmt.name.text, stmt);
      }
    }
  }

  const collectMembers = (elements: readonly ts.TypeElement[]) => {
    for (const member of elements) {
      const name = getPropertyNameText(member.name);
      if (name !== undefined && (ts.isPropertySignature(member) || ts.isMethodSignature(member))) {
        members.set(name, { optional: member.questionToken !== undefined });
      } else {
        unresolved.add('contract:unsupported-member');
      }
    }
  };
  const visitedTypes = new Set<string>();
  const collectTypeNode = (node: ts.TypeNode): void => {
    if (ts.isTypeLiteralNode(node)) {
      collectMembers(node.members);
    } else if (ts.isIntersectionTypeNode(node)) {
      node.types.forEach(collectTypeNode);
    } else if (ts.isParenthesizedTypeNode(node)) {
      collectTypeNode(node.type);
    } else if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
      collectNamedType(node.typeName.text);
    } else {
      unresolved.add('contract:unsupported-type');
    }
  };
  const collectNamedType = (name: string): void => {
    if (visitedTypes.has(name)) return;
    visitedTypes.add(name);
    const decl = localTypes.get(name);
    if (!decl) {
      unresolved.add(`contract:${name}`);
      return;
    }
    if (ts.isTypeAliasDeclaration(decl)) {
      collectTypeNode(decl.type);
      return;
    }
    for (const clause of decl.heritageClauses ?? []) {
      for (const base of clause.types) collectNamedType(base.expression.getText());
    }
    collectMembers(decl.members);
  };

  interfaceNames.forEach(collectNamedType);
  return members;
};

const classHeritageMatches = ({
  cls,
  clauseKind,
  targetNames
}: {
  cls: ts.ClassDeclaration;
  clauseKind: ts.SyntaxKind.ImplementsKeyword | ts.SyntaxKind.ExtendsKeyword;
  targetNames: readonly string[];
}): boolean =>
  cls.heritageClauses?.some(
    (clause) =>
      clause.token === clauseKind &&
      clause.types.some((typeExpr) => {
        const expr = unwrapTypeAssertions(typeExpr.expression);
        if (expr === undefined) {
          return false;
        }
        if (ts.isIdentifier(expr)) {
          return targetNames.includes(expr.text);
        }
        return ts.isPropertyAccessExpression(expr) && targetNames.includes(expr.name.text);
      })
  ) ?? false;

const extractClassPublicInfo = ({
  repoImplPath,
  interfaceNames,
  fallbackBaseClassName
}: {
  repoImplPath: string;
  interfaceNames: readonly string[];
  fallbackBaseClassName?: 'MongoRepositoryBase' | 'OceanBaseRepositoryBase';
}): { publicMembers: Set<string>; implementedNames: string[] } | undefined => {
  if (!fs.existsSync(repoImplPath)) {
    return undefined;
  }
  const sf = parseTsSourceFile(repoImplPath);
  const classDecls = sf.statements.filter(ts.isClassDeclaration);
  const matchedByImplements =
    interfaceNames.length > 0
      ? classDecls.filter((cls) =>
          classHeritageMatches({
            cls,
            clauseKind: ts.SyntaxKind.ImplementsKeyword,
            targetNames: interfaceNames
          })
        )
      : [];
  const matchedClasses =
    matchedByImplements.length > 0
      ? matchedByImplements
      : fallbackBaseClassName !== undefined
        ? classDecls.filter((cls) =>
            classHeritageMatches({
              cls,
              clauseKind: ts.SyntaxKind.ExtendsKeyword,
              targetNames: [fallbackBaseClassName]
            })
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
        const expr = unwrapTypeAssertions(typeExpr.expression);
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

/**
 * 基于解析后的语法树（`SourceFile` + 全部语法子节点）提取真实注释区间并去重，
 * 避免裸词法扫描器在模板字面量插值（`` `${X}` ``）后丢失上下文导致后续 `@ob-pending` 漏报，
 * 同时绝不误匹配字符串或模板字面量内部的文本。
 */
const extractObPendingAnnotations = ({
  filePath,
  displayPath
}: {
  filePath: string;
  displayPath: string;
}): OceanBasePendingAnnotation[] => {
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
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const seenRanges = new Map<string, ts.CommentRange>();

  const recordRanges = (ranges: readonly ts.CommentRange[] | undefined): void => {
    if (ranges === undefined) {
      return;
    }
    for (const range of ranges) {
      const key = `${range.pos}:${range.end}`;
      if (!seenRanges.has(key)) {
        seenRanges.set(key, range);
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      return;
    }
    recordRanges(ts.getLeadingCommentRanges(content, node.pos));
    recordRanges(ts.getTrailingCommentRanges(content, node.end));
    for (const child of node.getChildren(sf)) {
      visit(child);
    }
  };
  visit(sf);

  const sortedRanges = Array.from(seenRanges.values()).sort((a, b) => a.pos - b.pos);
  const annotations: OceanBasePendingAnnotation[] = [];

  for (const range of sortedRanges) {
    const commentText = content.slice(range.pos, range.end);
    if (!commentText.toLowerCase().includes('@ob-pending')) {
      continue;
    }
    const baseLine = sf.getLineAndCharacterOfPosition(range.pos).line;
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
  const sf = parseTsSourceFile(catalogPath);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyNameText(node.name);
      const val = extractStaticStringLiteral(node.initializer);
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
  const sf = parseTsSourceFile(ttlRegistryPath);
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && getPropertyNameText(node.name) === 'table') {
      const value = extractStaticStringLiteral(node.initializer);
      if (value !== undefined) {
        tables.add(value);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tables;
};

type StaticTtlResolution = 'has_ttl' | 'no_ttl' | 'unresolved';

const combineTtlStates = (states: readonly StaticTtlResolution[]): StaticTtlResolution => {
  if (states.includes('has_ttl')) {
    return 'has_ttl';
  }
  if (states.includes('unresolved')) {
    return 'unresolved';
  }
  return 'no_ttl';
};

const unwrapStaticContainerExpression = (
  expr: ts.Expression | undefined
): ts.Expression | undefined => {
  let current = unwrapTypeAssertions(expr);
  while (
    current !== undefined &&
    ts.isCallExpression(current) &&
    current.arguments.length === 1 &&
    ts.isPropertyAccessExpression(current.expression) &&
    ts.isIdentifier(current.expression.expression) &&
    current.expression.expression.text === 'Object' &&
    current.expression.name.text === 'freeze'
  ) {
    current = unwrapTypeAssertions(current.arguments[0]);
  }
  return current;
};

const ARRAY_MUTATOR_METHODS = new Set([
  'push',
  'unshift',
  'splice',
  'pop',
  'shift',
  'fill',
  'copyWithin',
  'reverse',
  'sort'
]);

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken
]);

type LocalDeclEntry =
  | { kind: 'expr'; expr: ts.Expression }
  | { kind: 'func'; node: ts.FunctionDeclaration }
  | { kind: 'ambiguous' };

const collectLocalVariableDecls = (sf: ts.SourceFile): Map<string, LocalDeclEntry> => {
  const decls = new Map<string, LocalDeclEntry>();
  const mutatedNames = new Set<string>();

  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const name = node.name.text;
      const isConst =
        ts.isVariableDeclarationList(node.parent) && (node.parent.flags & ts.NodeFlags.Const) !== 0;
      if (!isConst || decls.has(name) || node.initializer === undefined) {
        decls.set(name, { kind: 'ambiguous' });
      } else {
        decls.set(name, { kind: 'expr', expr: node.initializer });
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      const name = node.name.text;
      if (decls.has(name)) {
        decls.set(name, { kind: 'ambiguous' });
      } else {
        decls.set(name, { kind: 'func', node });
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = unwrapTypeAssertions(node.expression.expression);
      const methodName = node.expression.name.text;
      if (receiver !== undefined && ts.isIdentifier(receiver)) {
        if (ARRAY_MUTATOR_METHODS.has(methodName)) {
          mutatedNames.add(receiver.text);
        } else if (receiver.text === 'Object' && methodName === 'assign') {
          const target = unwrapTypeAssertions(node.arguments[0]);
          if (target !== undefined && ts.isIdentifier(target)) {
            mutatedNames.add(target.text);
          }
        }
      }
    } else if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
      const lhs = unwrapTypeAssertions(node.left);
      if (lhs !== undefined) {
        if (ts.isIdentifier(lhs)) {
          mutatedNames.add(lhs.text);
        } else if (ts.isElementAccessExpression(lhs) || ts.isPropertyAccessExpression(lhs)) {
          const base = unwrapTypeAssertions(lhs.expression);
          if (base !== undefined && ts.isIdentifier(base)) {
            mutatedNames.add(base.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const name of mutatedNames) {
    if (decls.has(name)) {
      decls.set(name, { kind: 'ambiguous' });
    }
  }
  return decls;
};

const resolveLocalIdentifier = ({
  name,
  localDecls,
  visited
}: {
  name: string;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): { resolved: ts.Expression | undefined; nextVisited: Set<string> } => {
  if (visited.has(name)) {
    return { resolved: undefined, nextVisited: new Set(visited) };
  }
  const entry = localDecls.get(name);
  if (entry === undefined || entry.kind !== 'expr') {
    return { resolved: undefined, nextVisited: new Set(visited) };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(name);
  return { resolved: entry.expr, nextVisited };
};

const inspectOptionsObject = ({
  expr,
  localDecls,
  visited
}: {
  expr: ts.Expression | undefined;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): StaticTtlResolution => {
  const unwrapped = unwrapStaticContainerExpression(expr);
  if (unwrapped === undefined) {
    return 'no_ttl';
  }
  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === 'undefined') {
      return 'no_ttl';
    }
    const { resolved, nextVisited } = resolveLocalIdentifier({
      name: unwrapped.text,
      localDecls,
      visited
    });
    if (resolved === undefined) {
      return 'unresolved';
    }
    return inspectOptionsObject({ expr: resolved, localDecls, visited: nextVisited });
  }
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return 'unresolved';
  }

  const states: StaticTtlResolution[] = [];
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) {
      states.push(inspectOptionsObject({ expr: prop.expression, localDecls, visited }));
      continue;
    }
    const propName = getPropertyNameText(prop.name);
    if (propName === 'expireAfterSeconds') {
      if (ts.isShorthandPropertyAssignment(prop)) {
        states.push('has_ttl');
      } else if (ts.isPropertyAssignment(prop)) {
        const val = unwrapTypeAssertions(prop.initializer);
        if (val !== undefined && ts.isIdentifier(val) && val.text === 'undefined') {
          states.push('no_ttl');
        } else {
          states.push('has_ttl');
        }
      }
    }
  }
  return combineTtlStates(states);
};

const inspectSingleIndexObject = ({
  expr,
  localDecls,
  visited
}: {
  expr: ts.Expression | undefined;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): StaticTtlResolution => {
  const unwrapped = unwrapStaticContainerExpression(expr);
  if (unwrapped === undefined) {
    return 'unresolved';
  }
  if (ts.isIdentifier(unwrapped)) {
    const { resolved, nextVisited } = resolveLocalIdentifier({
      name: unwrapped.text,
      localDecls,
      visited
    });
    if (resolved === undefined) {
      return 'unresolved';
    }
    return inspectSingleIndexObject({ expr: resolved, localDecls, visited: nextVisited });
  }
  if (!ts.isObjectLiteralExpression(unwrapped)) {
    return 'unresolved';
  }

  const states: StaticTtlResolution[] = [];
  for (const prop of unwrapped.properties) {
    if (ts.isSpreadAssignment(prop)) {
      states.push(inspectSingleIndexObject({ expr: prop.expression, localDecls, visited }));
      continue;
    }
    const propName = getPropertyNameText(prop.name);
    if (propName !== 'options') {
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      states.push(inspectOptionsObject({ expr: prop.name, localDecls, visited }));
    } else if (ts.isPropertyAssignment(prop)) {
      states.push(inspectOptionsObject({ expr: prop.initializer, localDecls, visited }));
    }
  }
  return combineTtlStates(states);
};

type DynamicIndexFunctionNode =
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.MethodDeclaration
  | ts.FunctionDeclaration;

/**
 * 静态判定 `defineMongoCollection({ indexes })` 或 `resolveDynamicIndexes` 返回表达式中的 TTL 声明：
 * - 支持内联数组、本地常量引用、简写属性 `{ indexes }`、展开元素 `[...BASE, ...TTL]`、`Object.freeze(...)`、
 *   三元条件分支 `cond ? a : b`、`a ?? b`、本地纯辅助函数调用及 `options` 常量引用；
 * - 遇到外部导入、原地变更数组（如 `.push`）或动态表达式无法静态判定时返回 `'unresolved'`，由调用方显式标为 `<unresolved-ttl:...>` 防止漏报。
 */
const inspectIndexesTtlExpression = ({
  expr,
  localDecls,
  visited
}: {
  expr: ts.Expression | undefined;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): StaticTtlResolution => {
  const unwrapped = unwrapStaticContainerExpression(expr);
  if (unwrapped === undefined) {
    return 'no_ttl';
  }
  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === 'undefined') {
      return 'no_ttl';
    }
    const { resolved, nextVisited } = resolveLocalIdentifier({
      name: unwrapped.text,
      localDecls,
      visited
    });
    if (resolved === undefined) {
      return 'unresolved';
    }
    return inspectIndexesTtlExpression({ expr: resolved, localDecls, visited: nextVisited });
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return combineTtlStates([
      inspectIndexesTtlExpression({ expr: unwrapped.whenTrue, localDecls, visited }),
      inspectIndexesTtlExpression({ expr: unwrapped.whenFalse, localDecls, visited })
    ]);
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
  ) {
    return combineTtlStates([
      inspectIndexesTtlExpression({ expr: unwrapped.left, localDecls, visited }),
      inspectIndexesTtlExpression({ expr: unwrapped.right, localDecls, visited })
    ]);
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapTypeAssertions(unwrapped.expression);
    if (callee !== undefined && ts.isIdentifier(callee)) {
      return inspectDynamicIndexesResolver({ node: callee, localDecls, visited });
    }
    return 'unresolved';
  }
  if (!ts.isArrayLiteralExpression(unwrapped)) {
    return 'unresolved';
  }

  const states: StaticTtlResolution[] = [];
  for (const elem of unwrapped.elements) {
    if (ts.isSpreadElement(elem)) {
      states.push(inspectIndexesTtlExpression({ expr: elem.expression, localDecls, visited }));
    } else {
      states.push(inspectSingleIndexObject({ expr: elem, localDecls, visited }));
    }
  }
  return combineTtlStates(states);
};

const inspectFunctionReturnTtl = ({
  fnNode,
  localDecls,
  visited
}: {
  fnNode: DynamicIndexFunctionNode;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): StaticTtlResolution => {
  if (fnNode.body === undefined) {
    return 'unresolved';
  }
  let bodyVisited = visited;
  if (fnNode.parameters.length > 0) {
    const withParams = new Set(visited);
    for (const param of fnNode.parameters) {
      if (ts.isIdentifier(param.name)) {
        withParams.add(param.name.text);
      }
    }
    bodyVisited = withParams;
  }
  if (!ts.isBlock(fnNode.body)) {
    return inspectIndexesTtlExpression({ expr: fnNode.body, localDecls, visited: bodyVisited });
  }

  const returnExprs: Array<ts.Expression | undefined> = [];
  const collectReturns = (sub: ts.Node): void => {
    if (
      ts.isArrowFunction(sub) ||
      ts.isFunctionExpression(sub) ||
      ts.isFunctionDeclaration(sub) ||
      ts.isMethodDeclaration(sub) ||
      ts.isClassLike(sub)
    ) {
      return;
    }
    if (ts.isReturnStatement(sub)) {
      returnExprs.push(sub.expression);
      return;
    }
    ts.forEachChild(sub, collectReturns);
  };
  for (const stmt of fnNode.body.statements) {
    collectReturns(stmt);
  }

  if (returnExprs.length === 0) {
    return 'no_ttl';
  }
  return combineTtlStates(
    returnExprs.map((retExpr) =>
      retExpr === undefined
        ? 'no_ttl'
        : inspectIndexesTtlExpression({ expr: retExpr, localDecls, visited: bodyVisited })
    )
  );
};

const inspectDynamicIndexesResolver = ({
  node,
  localDecls,
  visited
}: {
  node: ts.Expression | ts.MethodDeclaration | undefined;
  localDecls: ReadonlyMap<string, LocalDeclEntry>;
  visited: ReadonlySet<string>;
}): StaticTtlResolution => {
  if (node === undefined) {
    return 'no_ttl';
  }
  if (ts.isMethodDeclaration(node)) {
    return inspectFunctionReturnTtl({ fnNode: node, localDecls, visited });
  }
  const unwrapped = unwrapStaticContainerExpression(node);
  if (unwrapped === undefined) {
    return 'no_ttl';
  }
  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
    return inspectFunctionReturnTtl({ fnNode: unwrapped, localDecls, visited });
  }
  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === 'undefined') {
      return 'no_ttl';
    }
    if (visited.has(unwrapped.text)) {
      return 'unresolved';
    }
    const entry = localDecls.get(unwrapped.text);
    if (entry === undefined || entry.kind === 'ambiguous') {
      return 'unresolved';
    }
    const nextVisited = new Set(visited);
    nextVisited.add(unwrapped.text);
    if (entry.kind === 'func') {
      return inspectFunctionReturnTtl({ fnNode: entry.node, localDecls, visited: nextVisited });
    }
    return inspectDynamicIndexesResolver({
      node: entry.expr,
      localDecls,
      visited: nextVisited
    });
  }
  return 'unresolved';
};

const extractMongoTtlCollections = ({
  schemaPath,
  catalogNames,
  domain
}: {
  schemaPath: string;
  catalogNames: ReadonlyMap<string, string>;
  domain: string;
}): string[] => {
  if (!fs.existsSync(schemaPath)) {
    return [];
  }
  const sf = parseTsSourceFile(schemaPath);
  const localDecls = collectLocalVariableDecls(sf);

  const resolveCollectionName = (
    expr: ts.Expression | undefined,
    visited: ReadonlySet<string> = new Set()
  ): string | undefined => {
    const unwrapped = unwrapTypeAssertions(expr);
    if (unwrapped === undefined) {
      return undefined;
    }
    const literal = extractStaticStringLiteral(unwrapped);
    if (literal !== undefined) {
      return literal;
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      return catalogNames.get(unwrapped.name.text);
    }
    if (ts.isIdentifier(unwrapped)) {
      const { resolved, nextVisited } = resolveLocalIdentifier({
        name: unwrapped.text,
        localDecls,
        visited
      });
      if (resolved !== undefined) {
        return resolveCollectionName(resolved, nextVisited);
      }
    }
    return undefined;
  };

  const ttlCollections: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineMongoCollection'
    ) {
      let arg =
        node.arguments.length >= 1 ? unwrapStaticContainerExpression(node.arguments[0]) : undefined;
      const visitedArgs = new Set<string>();
      while (arg !== undefined && ts.isIdentifier(arg)) {
        const { resolved, nextVisited } = resolveLocalIdentifier({
          name: arg.text,
          localDecls,
          visited: visitedArgs
        });
        if (resolved === undefined) {
          arg = undefined;
          break;
        }
        visitedArgs.clear();
        for (const v of nextVisited) {
          visitedArgs.add(v);
        }
        arg = unwrapStaticContainerExpression(resolved);
      }
      if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
        ttlCollections.push(`<unresolved-ttl:${domain}>`);
      } else {
        let collectionName: string | undefined;
        let ttlState: StaticTtlResolution = 'no_ttl';

        for (const prop of arg.properties) {
          if (ts.isSpreadAssignment(prop)) {
            ttlState = combineTtlStates([ttlState, 'unresolved']);
            continue;
          }
          const propName = getPropertyNameText(prop.name);
          if (propName === 'name') {
            const nameExpr = ts.isShorthandPropertyAssignment(prop)
              ? prop.name
              : ts.isPropertyAssignment(prop)
                ? prop.initializer
                : undefined;
            collectionName = resolveCollectionName(nameExpr);
          } else if (propName === 'indexes') {
            const indexesExpr = ts.isShorthandPropertyAssignment(prop)
              ? prop.name
              : ts.isPropertyAssignment(prop)
                ? prop.initializer
                : undefined;
            ttlState = combineTtlStates([
              ttlState,
              inspectIndexesTtlExpression({
                expr: indexesExpr,
                localDecls,
                visited: new Set()
              })
            ]);
          } else if (propName === 'resolveDynamicIndexes') {
            const dynamicNode = ts.isMethodDeclaration(prop)
              ? prop
              : ts.isShorthandPropertyAssignment(prop)
                ? prop.name
                : ts.isPropertyAssignment(prop)
                  ? prop.initializer
                  : undefined;
            ttlState = combineTtlStates([
              ttlState,
              inspectDynamicIndexesResolver({
                node: dynamicNode,
                localDecls,
                visited: new Set()
              })
            ]);
          }
        }

        if (ttlState === 'has_ttl') {
          ttlCollections.push(collectionName ?? `<unresolved:${domain}>`);
        } else if (ttlState === 'unresolved') {
          ttlCollections.push(`<unresolved-ttl:${collectionName ?? domain}>`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return ttlCollections;
};

const isDialectRefExpression = (expr: ts.Expression): boolean => {
  const unwrapped = unwrapTypeAssertions(expr);
  if (unwrapped === undefined) {
    return false;
  }
  if (ts.isIdentifier(unwrapped)) {
    return unwrapped.text === 'dialect';
  }
  return ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === 'dialect';
};

/**
 * 静态三值求值：当运行方言为 `'oceanbase'` 时，判定条件表达式的布尔真假。
 * 仅对显式比较 `*.dialect` 与 `'mongo' | 'oceanbase'` 的布尔/逻辑组合返回确定 `true | false`；
 * 无法静态确定方向的未知表达式返回 `undefined`（绝不误判为跳过 OB）。
 */
const evaluateDialectConditionForOceanBase = (expr: ts.Expression): boolean | undefined => {
  const unwrapped = unwrapTypeAssertions(expr);
  if (unwrapped === undefined) {
    return undefined;
  }
  if (
    ts.isPrefixUnaryExpression(unwrapped) &&
    unwrapped.operator === ts.SyntaxKind.ExclamationToken
  ) {
    const inner = evaluateDialectConditionForOceanBase(unwrapped.operand);
    return inner === undefined ? undefined : !inner;
  }
  if (ts.isBinaryExpression(unwrapped)) {
    const op = unwrapped.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = evaluateDialectConditionForOceanBase(unwrapped.left);
      const right = evaluateDialectConditionForOceanBase(unwrapped.right);
      if (left === false || right === false) {
        return false;
      }
      if (left === true && right === true) {
        return true;
      }
      return undefined;
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = evaluateDialectConditionForOceanBase(unwrapped.left);
      const right = evaluateDialectConditionForOceanBase(unwrapped.right);
      if (left === true || right === true) {
        return true;
      }
      if (left === false && right === false) {
        return false;
      }
      return undefined;
    }
    const isEquality =
      op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken;
    const isInequality =
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken;
    if (isEquality || isInequality) {
      let literal: string | undefined;
      if (isDialectRefExpression(unwrapped.left)) {
        literal = extractStaticStringLiteral(unwrapped.right);
      } else if (isDialectRefExpression(unwrapped.right)) {
        literal = extractStaticStringLiteral(unwrapped.left);
      }
      if (literal === 'mongo' || literal === 'oceanbase') {
        const equalsOceanBase = literal === 'oceanbase';
        return isEquality ? equalsOceanBase : !equalsOceanBase;
      }
    }
  }
  return undefined;
};

const isSkipTestRunnerExpr = (expr: ts.Expression): boolean => {
  const unwrapped = unwrapTypeAssertions(expr);
  if (
    unwrapped === undefined ||
    !ts.isPropertyAccessExpression(unwrapped) ||
    unwrapped.name.text !== 'skip'
  ) {
    return false;
  }
  let root: ts.Expression | undefined = unwrapTypeAssertions(unwrapped.expression);
  while (root !== undefined && ts.isPropertyAccessExpression(root)) {
    root = unwrapTypeAssertions(root.expression);
  }
  return (
    root !== undefined &&
    ts.isIdentifier(root) &&
    (root.text === 'it' || root.text === 'test' || root.text === 'describe')
  );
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

    testAnnotations.push(...extractObPendingAnnotations({ filePath: fullPath, displayPath }));

    const sf = parseTsSourceFile(fullPath);
    const visit = (node: ts.Node): void => {
      // 1. describe/it/test.skipIf(cond)(...) 与 .runIf(cond)(...) 按 OB 方言求值判定方向
      if (
        ts.isCallExpression(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression)
      ) {
        const methodName = node.expression.expression.name.text;
        const condExpr = node.expression.arguments[0];
        if (condExpr !== undefined && (methodName === 'skipIf' || methodName === 'runIf')) {
          const evalOnOb = evaluateDialectConditionForOceanBase(condExpr);
          const skipsOb = methodName === 'skipIf' ? evalOnOb === true : evalOnOb === false;
          if (skipsOb) {
            const title = extractStaticStringLiteral(node.arguments[0]) ?? '<unnamed>';
            const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            skippedObContractTests.push({
              file: displayPath,
              line: pos.line + 1,
              kind: methodName,
              title
            });
          }
        }
      }

      // 2. (cond ? whenTrue : whenFalse)(...) 仅当 OB 实际选中的分支为 *.skip 时才计入 OB 跳过项
      if (ts.isCallExpression(node)) {
        const callee = unwrapTypeAssertions(node.expression);
        if (callee !== undefined && ts.isConditionalExpression(callee)) {
          const condOnOb = evaluateDialectConditionForOceanBase(callee.condition);
          if (condOnOb !== undefined) {
            const branchOnOb = condOnOb ? callee.whenTrue : callee.whenFalse;
            if (isSkipTestRunnerExpr(branchOnOb)) {
              const title = extractStaticStringLiteral(node.arguments[0]) ?? '<unnamed>';
              const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
              skippedObContractTests.push({
                file: displayPath,
                line: pos.line + 1,
                kind: 'conditional_skip',
                title
              });
            }
          }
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
 * - Type 3：代码与测试中的极简 `@ob-pending` 注释标注（含 `_shared/*.ts` 与 `oceanbase/*`）；
 * - Type 4：OceanBase 暂留待退役的过渡回退方法（OB 有 / Mongo 无）与已脱离契约的公开死方法；
 * - TTL 缺口：Mongo 声明了 `expireAfterSeconds` 但 OceanBase TTL 注册表尚未登记的集合；
 * - 测试缺口：独立 `*.mongo.test.ts` 与显式在 OB 后端跳过的 `skipIf` / `runIf` / 条件 `.skip` 契约测试。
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
  const allDomains = discoverDalRepoDomains(reposRoot);
  const catalogNames = extractCatalogCollectionNames(
    path.join(reposRoot, '_catalog/mongoCollectionNames.ts')
  );
  const registeredTtlTables = extractRegisteredTtlTables(ttlRegistryPath);

  let coveredTableRepos = 0;
  let coveredViewRepos = 0;
  const pendingTableRepos: string[] = [];
  const pendingViewRepos: string[] = [];
  const domainsWithGaps: OceanBaseDomainGap[] = [];
  const unresolved: OceanBaseGapScopeReport['unresolved'] = [];
  const gapIds = new Set<string>();
  const addGap = (domain: string, [type, member]: [string, string]) => {
    gapIds.add([scope, domain, type, member].map(encodeURIComponent).join(':'));
  };
  const addPending = (domain: string, annotation: OceanBasePendingAnnotation) => {
    // 显式键不随行号、文件位置和说明变化。兼容旧自由文本标记，按文件与说明合并。
    const key = /^\[([\w.-]+)\]/.exec(annotation.summary)?.[1];
    addGap(domain, ['pending', key ?? JSON.stringify([annotation.file, annotation.summary])]);
  };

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

    const { interfaceNames, hasOceanBaseProvider, unsupportedToken } =
      extractTokenMetadata(repoPath);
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

    const unknown = new Set<string>();
    if (unsupportedToken || !interfaceNames.length) unknown.add('contract:token');
    if (hasObImpl) {
      const contract = { repoPath, repoTypePath, interfaceNames, unresolved: unknown };
      const primaryContractMembers = extractContractMembers(contract);
      const mongoInfo = extractClassPublicInfo({
        repoImplPath: mongoRepoPath,
        interfaceNames,
        fallbackBaseClassName: 'MongoRepositoryBase'
      });
      const obInfo = extractClassPublicInfo({
        repoImplPath: obRepoPath,
        interfaceNames,
        fallbackBaseClassName: 'OceanBaseRepositoryBase'
      });

      if (!mongoInfo) unknown.add('mongo/repo.ts');
      if (!obInfo) unknown.add('oceanbase/repo.ts');
      if (obInfo && mongoInfo) {
        const extraContracts = obInfo.implementedNames.filter(
          (name) => !interfaceNames.includes(name)
        );
        const allDeclaredObContractMembers = extraContracts.length
          ? extractContractMembers({
              ...contract,
              interfaceNames: [...interfaceNames, ...extraContracts]
            })
          : primaryContractMembers;
        for (const [memberName, meta] of primaryContractMembers) {
          if (!meta.optional) {
            continue;
          }
          const inMongo = mongoInfo.publicMembers.has(memberName);
          const inOb = obInfo.publicMembers.has(memberName);
          if (inMongo && !inOb) {
            missingObOptionalMethods.push(memberName);
          } else if (!inMongo && inOb && unknown.size === 0) {
            obTransitionalFallbackMethods.push(memberName);
          }
        }
        for (const memberName of obInfo.publicMembers) {
          if (unknown.size === 0 && !allDeclaredObContractMembers.has(memberName)) {
            obOrphanPublicMethods.push(memberName);
          }
        }
      }
    }

    const missingTtlCollections = isView
      ? []
      : extractMongoTtlCollections({
          schemaPath: mongoSchemaPath,
          catalogNames,
          domain
        }).filter((collectionName) => !registeredTtlTables.has(collectionName));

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
      obPendingAnnotations.push(
        ...extractObPendingAnnotations({ filePath: sourceFile, displayPath })
      );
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

    const initialGapCount = gapIds.size;
    if (!hasObImpl) addGap(domain, ['implementation', isView ? 'view' : 'table']);
    for (const name of missingObOptionalMethods) addGap(domain, ['method', name]);
    for (const name of obTransitionalFallbackMethods) addGap(domain, ['fallback', name]);
    for (const name of obOrphanPublicMethods) addGap(domain, ['orphan', name]);
    for (const table of missingTtlCollections) {
      if (table.startsWith('<unresolved')) unknown.add(table);
      else addGap(domain, ['ttl', table]);
    }
    for (const annotation of obPendingAnnotations) addPending(domain, annotation);
    for (const file of mongoOnlyTestFiles) addGap(domain, ['mongo-test', file]);
    for (const { file, title } of skippedObContractTests) {
      addGap(domain, ['skipped-test', JSON.stringify([file, title])]);
    }
    for (const reason of unknown) unresolved.push({ domain, reason });

    // 保留旧版 TTL 占位项供展示，但不把无法解析的表名作为可认领的任务。
    if (gapIds.size > initialGapCount || missingTtlCollections.length > 0) {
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
      sharedObPendingAnnotations.push(
        ...extractObPendingAnnotations({ filePath: fullPath, displayPath })
      );
    }
  }
  if (testsRoot !== undefined && fs.existsSync(testsRoot)) {
    for (const entry of fs.readdirSync(testsRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.test.ts')) {
        continue;
      }
      const fullPath = path.join(testsRoot, entry.name);
      const displayPath = path.relative(repoRoot, fullPath).replaceAll('\\', '/');
      sharedObPendingAnnotations.push(
        ...extractObPendingAnnotations({ filePath: fullPath, displayPath })
      );
    }
  }

  for (const annotation of sharedObPendingAnnotations) addPending('_shared', annotation);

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
    gapIds: [...gapIds].sort(),
    unresolved,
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
  const skippedScopes: OceanBaseGapReport['skippedScopes'] = [];
  const requestedScopes = [...new Set(scopes)];
  for (const scope of requestedScopes) {
    const core = scope === 'core';
    const dbRoot = path.join(repoRoot, core ? 'packages/dal/db' : 'pro/admin/src/dal/db');
    const reposRoot = path.join(dbRoot, 'repos');
    if (!fs.existsSync(reposRoot)) {
      skippedScopes.push({ scope, reason: 'missing-repos' });
      continue;
    }
    const report = inspectOceanBaseScopeGaps({
      scope,
      repoRoot,
      reposRoot,
      testsRoot: path.join(
        repoRoot,
        core ? 'packages/dal/test/db/repos' : 'pro/admin/test/dal/db/repos'
      ),
      ttlRegistryPath: path.join(dbRoot, 'oceanbase/ttl/registry.ts'),
      legacyMongoOnlyRepos: core ? CORE_LEGACY_MONGO_ONLY_REPOS : new Set<string>(),
      cqrsReadViewRepos: core ? CORE_CQRS_READ_VIEW_REPOS : PRO_CQRS_READ_VIEW_REPOS
    });
    if (!report.totalRepos) skippedScopes.push({ scope, reason: 'empty-repos' });
    else reports.push(report);
  }

  return {
    requestedScopes,
    skippedScopes,
    complete:
      reports.length > 0 &&
      skippedScopes.length === 0 &&
      reports.every((r) => r.unresolved.length === 0),
    hasGaps: reports.some((r) => r.domains.length > 0 || r.sharedObPendingAnnotations.length > 0),
    scopes: reports
  };
};

/** 将 OceanBase 适配缺口报告格式化为面向开发与 Agent 领单的可读清单。 */
export const formatOceanBaseGapReport = (report: OceanBaseGapReport): string => {
  const lines: string[] = ['OceanBase Adaptation Gap Report (Static AST Inspection)'];

  lines.push(`Requested: ${report.requestedScopes.join(', ')} | complete=${report.complete}`);
  for (const skipped of report.skippedScopes) {
    lines.push(`  [skipped] ${skipped.scope}: ${skipped.reason}`);
  }
  for (const scopeReport of report.scopes) {
    const s = scopeReport.summary;
    lines.push('');
    lines.push(
      `Scope: ${scopeReport.scope} | coveredTables=${scopeReport.coveredTableRepos} coveredViews=${scopeReport.coveredViewRepos} pendingRepos=${s.pendingRepos} domainsWithGaps=${s.domainsWithGaps}`
    );
    lines.push(
      `  totals: missingMethods=${s.missingObOptionalMethods} fallbackToRetire=${s.obTransitionalFallbackMethods} orphanObMethods=${s.obOrphanPublicMethods} pendingAnnotations=${s.obPendingAnnotations} missingTtl=${s.missingTtlCollections} mongoOnlyTests=${s.mongoOnlyTestFiles} skippedObTests=${s.skippedObContractTests}`
    );

    for (const { domain, reason } of scopeReport.unresolved) {
      lines.push(`  [unresolved] ${domain}: ${reason}`);
    }
    if (
      !scopeReport.unresolved.length &&
      !scopeReport.domains.length &&
      !scopeReport.sharedObPendingAnnotations.length
    ) {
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
