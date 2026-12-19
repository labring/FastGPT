import fs from 'node:fs';
import path from 'node:path';
import { sql, type QueryExecutorProvider } from 'kysely';
import ts from 'typescript';
import type { MongoCollectionDefinition } from '../db/mongo/collection';
import type { DbDatasource } from '../db/types';
import { inspectOceanBaseDdlMigrations } from '../db/oceanbase/migrations/inspect';
import { runOceanBaseDdlMigrations } from '../db/oceanbase/migrations/runner';
import {
  validateOceanBaseDdlMigrations,
  validateOceanBasePhase1BMigrationSlots,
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
  validateOceanBasePhase1BMigrationSlots({ scope, migrations });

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

const CREATE_TABLE_RE =
  /\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/gi;
const CREATE_TABLE_ANY_HEAD_RE =
  /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/gi;
const SQL_COMMENT_OR_QUOTED_RE = /'(?:[^'\\]|\\.|'')*'|`(?:[^`]|``)*`|\/\*[\s\S]*?\*\/|--[^\n]*/g;
const OB_CHARSET_COLLATE_RE = /\bDEFAULT\s+CHARSET\s*=\s*utf8mb4\s+COLLATE\s*=\s*utf8mb4_bin\b/i;
const OB_CI_COLLATE_RE = /\bCOLLATE\s*=?\s*[A-Za-z0-9_]+_ci\b/i;
const OB_NON_MS_DATETIME_RE = /\bDATETIME\b(?!\s*\(\s*3\s*\))/i;
const OB_TIMESTAMP_COL_RE = /(?<!CURRENT_)(?<!UTC_)\bTIMESTAMP\b/i;
const OB_TABLE_EXEMPT_CONSTRAINT_RE =
  /^(?:CONSTRAINT\b(?:\s+(?:`[^`]+`|(?!PRIMARY\b|FOREIGN\b|CHECK\b)[A-Za-z_][A-Za-z0-9_$]*))?\s+)?(?:PRIMARY\s+KEY|FOREIGN\s+KEY|CHECK)\b/i;
const OB_TABLE_INDEX_DECL_RE =
  /^(?:CONSTRAINT\b(?:\s+(?:`([^`]+)`|(?!UNIQUE\b|FULLTEXT\b|SPATIAL\b|KEY\b|INDEX\b)([A-Za-z_][A-Za-z0-9_$]*)))?\s+)?(?:(?:UNIQUE|FULLTEXT|SPATIAL)\b(?:\s+(?:KEY|INDEX)\b)?|(?:KEY|INDEX)\b)\s*(?:(?:`([^`]+)`|(?!USING\b)([A-Za-z_][A-Za-z0-9_$]*))\s*)?(?:USING\s+(?:BTREE|HASH)\s*)?\(/i;
const OB_MANAGED_INDEX_NAME_RE = /^fg_[A-Za-z0-9_]+$/;
const OB_MAX_INDEX_NAME_BYTES = 63;
const OB_DISALLOWED_LIKE_OPS = new Set(['like', 'ilike', 'not like', 'not ilike']);
// 与 Kysely BinaryOperatorExpression / ComparisonOperatorExpression 全部直接三参方法对齐
const OB_KYSELY_DIRECT_PREDICATE_CALLEES = new Set([
  'where',
  'whereRef',
  'orWhere',
  'orWhereRef',
  'having',
  'havingRef',
  'orHaving',
  'orHavingRef',
  'filterWhere',
  'filterWhereRef',
  'on',
  'onRef',
  'orOn',
  'orOnRef',
  'and',
  'or',
  'parens',
  'when',
  'whenRef',
  'whenMatchedAnd',
  'whenMatchedAndRef',
  'whenNotMatchedAnd',
  'whenNotMatchedAndRef',
  'whenNotMatchedBySourceAnd',
  'whenNotMatchedBySourceAndRef'
]);
// 与 Kysely ExpressionBuilder / JoinCallbackExpression 回调入口对齐
const OB_KYSELY_EB_CALLBACK_CALLEES = new Set([
  'where',
  'orWhere',
  'having',
  'orHaving',
  'filterWhere',
  'on',
  'orOn',
  'innerJoin',
  'leftJoin',
  'rightJoin',
  'fullJoin',
  'innerJoinLateral',
  'leftJoinLateral',
  'and',
  'or',
  'select',
  'selectNoFrom',
  'returning',
  'output',
  'orderBy',
  'withinGroupOrderBy',
  'set',
  'values',
  'when',
  'whenMatchedAnd',
  'whenNotMatchedAnd',
  'whenNotMatchedBySourceAnd',
  'expression'
]);
const OB_PARALLEL_UNIQUE_CONFLICT_RE = /^with.*UniqueConflict$/i;
const OB_LIKE_CLAUSE_BOUNDARY_WORDS = new Set([
  'AND',
  'OR',
  'XOR',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'GROUP',
  'ORDER',
  'LIMIT',
  'HAVING',
  'UNION',
  'WHERE',
  'SET',
  'VALUES',
  'LIKE',
  'ILIKE',
  'NOT',
  'ON'
]);

/** 从 SQL 文本（忽略注释）提取所有 `CREATE TABLE IF NOT EXISTS` 的物理表名。 */
export const extractOceanBaseCreateTableNames = (sqlText: string): string[] => {
  const withoutComments = sqlText.replace(SQL_COMMENT_OR_QUOTED_RE, (segment) =>
    segment.startsWith("'") || segment.startsWith('`') ? segment : ' '
  );
  const tableNames: string[] = [];
  for (const match of withoutComments.matchAll(CREATE_TABLE_RE)) {
    const tableName = match[1] ?? match[2];
    if (tableName !== undefined && tableName.length > 0) {
      tableNames.push(tableName);
    }
  }
  return tableNames;
};

/** 将每个 `CREATE TABLE ... ( ... )` 主体按顶层逗号拆分为独立的列定义与表级约束/索引声明。 */
const extractCreateTableEntries = (ddl: string): string[] => {
  const maskedComments = ddl.replace(SQL_COMMENT_OR_QUOTED_RE, (segment) =>
    segment.startsWith("'") || segment.startsWith('`') ? segment : ' '.repeat(segment.length)
  );
  const entries: string[] = [];

  for (const match of maskedComments.matchAll(CREATE_TABLE_ANY_HEAD_RE)) {
    let idx = (match.index ?? 0) + match[0].length;
    while (idx < maskedComments.length && /\s/.test(maskedComments[idx]!)) {
      idx += 1;
    }
    if (maskedComments[idx] !== '(') {
      continue;
    }
    idx += 1;
    let depth = 1;
    let entryStart = idx;
    while (idx < maskedComments.length && depth > 0) {
      const ch = maskedComments[idx]!;
      if (ch === "'" || ch === '`') {
        const quote = ch;
        idx += 1;
        while (idx < maskedComments.length) {
          const inner = maskedComments[idx]!;
          if (quote === "'" && inner === '\\') {
            idx += 2;
            continue;
          }
          if (inner === quote) {
            if (maskedComments[idx + 1] === quote) {
              idx += 2;
              continue;
            }
            idx += 1;
            break;
          }
          idx += 1;
        }
        continue;
      }
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          const tail = maskedComments.slice(entryStart, idx).trim();
          if (tail.length > 0) {
            entries.push(tail);
          }
          break;
        }
      } else if (ch === ',' && depth === 1) {
        const piece = maskedComments.slice(entryStart, idx).trim();
        if (piece.length > 0) {
          entries.push(piece);
        }
        entryStart = idx + 1;
      }
      idx += 1;
    }
  }

  return entries;
};

/**
 * 校验单条 OceanBase `CREATE TABLE IF NOT EXISTS` DDL 的静态硬红线：
 * - 强制 `DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`，禁止任何 `_ci` 排序规则；
 * - 禁止无毫秒精度的 `DATETIME`（必须 `DATETIME(3)`）与 `TIMESTAMP` 列类型；
 * - 除 `PRIMARY KEY` 外，所有托管索引必须显式以 `fg_` 命名且 UTF-8 长度 ≤ 63 字节（拦截匿名表级索引与列级行内 `UNIQUE`）。
 */
export const inspectOceanBaseDdlCompliance = (ddl: string, contextLabel: string): string[] => {
  const violations: string[] = [];
  // 去除所有注释、字符串字面量与反引号标识符，仅保留 SQL 关键字与列类型，避免列名为 `timestamp` 等误报。
  const sqlKeywordsOnly = ddl.replace(SQL_COMMENT_OR_QUOTED_RE, ' ');

  if (!OB_CHARSET_COLLATE_RE.test(sqlKeywordsOnly)) {
    violations.push(`${contextLabel} must declare "DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"`);
  }
  if (OB_CI_COLLATE_RE.test(sqlKeywordsOnly)) {
    violations.push(
      `${contextLabel} must not use case-insensitive (_ci) collation; use COLLATE=utf8mb4_bin`
    );
  }
  if (OB_NON_MS_DATETIME_RE.test(sqlKeywordsOnly)) {
    violations.push(
      `${contextLabel} must use DATETIME(3) millisecond precision instead of DATETIME`
    );
  }
  if (OB_TIMESTAMP_COL_RE.test(sqlKeywordsOnly)) {
    violations.push(`${contextLabel} must use DATETIME(3) instead of TIMESTAMP column type`);
  }

  for (const entry of extractCreateTableEntries(ddl)) {
    if (OB_TABLE_EXEMPT_CONSTRAINT_RE.test(entry)) {
      continue;
    }
    const indexMatch = OB_TABLE_INDEX_DECL_RE.exec(entry);
    if (indexMatch !== null) {
      const keyName = indexMatch[3] ?? indexMatch[4] ?? indexMatch[1] ?? indexMatch[2];
      if (keyName === undefined || keyName.length === 0) {
        const declSnippet = entry.replace(/\s+/g, ' ').trim();
        violations.push(
          `${contextLabel} contains anonymous index declaration "${declSnippet}"; every non-PRIMARY index must explicitly declare "fg_<table_short>_<purpose>[_vN]"`
        );
        continue;
      }
      if (!OB_MANAGED_INDEX_NAME_RE.test(keyName)) {
        violations.push(
          `${contextLabel} index "${keyName}" must follow managed naming "fg_<table_short>_<purpose>[_vN]"`
        );
      } else if (Buffer.byteLength(keyName, 'utf8') > OB_MAX_INDEX_NAME_BYTES) {
        violations.push(
          `${contextLabel} index "${keyName}" exceeds ${OB_MAX_INDEX_NAME_BYTES} ASCII bytes`
        );
      }
      continue;
    }

    // 列定义分支：剥离反引号标识符、单引号字面量与注释，避免 `unique` 列名或注释中出现单词误报
    const colKeywordsOnly = entry.replace(SQL_COMMENT_OR_QUOTED_RE, ' ');
    if (/\bUNIQUE\b/i.test(colKeywordsOnly)) {
      violations.push(
        `${contextLabel} contains inline anonymous UNIQUE column constraint; declare an explicit UNIQUE KEY \`fg_<table_short>_<purpose>\` (...)`
      );
    }
  }

  return violations;
};

type SqlTemplateToken =
  | { kind: 'word'; upper: string }
  | { kind: 'string'; value: string }
  | { kind: 'expr' }
  | { kind: 'ident' }
  | { kind: 'punct'; value: string };

const unquoteSqlSingleString = (quoted: string): string => {
  const inner = quoted.slice(1, -1);
  return inner.replace(/''/g, "'");
};

/** 将 Kysely `sql\`...\`` 骨架切分为词法单元（跳过注释、反引号标识符并区分单引号字符串字面量与 SQL 关键字）。 */
const tokenizeSqlTemplateSkeleton = (skeleton: string): SqlTemplateToken[] => {
  const tokens: SqlTemplateToken[] = [];
  // 显式优先匹配单反斜杠字面量 `'\\'`（例如 JS 模板 `ESCAPE '\\'` 的熟化文本为 `ESCAPE '\'`），防止反斜杠吞掉闭合单引号。
  const tokenRe =
    /\/\*[\s\S]*?\*\/|--[^\n]*|'\\'|'(?:[^'\\]|\\.|'')*'|`(?:[^`]|``)*`|__EXPR__|[A-Za-z_][A-Za-z0-9_]*|[(),;]/g;
  for (const match of skeleton.matchAll(tokenRe)) {
    const text = match[0];
    if (text.startsWith('/*') || text.startsWith('--')) {
      continue;
    }
    if (text.startsWith("'")) {
      tokens.push({ kind: 'string', value: unquoteSqlSingleString(text) });
    } else if (text.startsWith('`')) {
      tokens.push({ kind: 'ident' });
    } else if (text === '__EXPR__') {
      tokens.push({ kind: 'expr' });
    } else if (text.length === 1 && '(),;'.includes(text)) {
      tokens.push({ kind: 'punct', value: text });
    } else {
      tokens.push({ kind: 'word', upper: text.toUpperCase() });
    }
  }
  return tokens;
};

/** 逐个核查单条 `sql\`...\`` 模板中的每一个 `LIKE` 谓词，防止后续 `ESCAPE` 掩盖前序裸 `LIKE` 或字符串 `'like'` 误报。 */
const inspectSqlTemplateLikePredicates = (skeleton: string, domain: string): string[] => {
  const tokens = tokenizeSqlTemplateSkeleton(skeleton);
  const violations: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.kind !== 'word' || (token.upper !== 'LIKE' && token.upper !== 'ILIKE')) {
      continue;
    }
    // 扫描当前 LIKE 谓词右操作数直至同层逻辑/子句边界（跳过函数调用括号内的子表达式，如 CONVERT(...)）。
    let depth = 0;
    let escapeTokenIdx = -1;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const cur = tokens[j]!;
      if (cur.kind === 'punct') {
        if (cur.value === '(') {
          depth += 1;
          continue;
        }
        if (cur.value === ')') {
          if (depth === 0) {
            break;
          }
          depth -= 1;
          continue;
        }
        if (depth === 0 && (cur.value === ',' || cur.value === ';')) {
          break;
        }
      }
      if (depth === 0 && cur.kind === 'word') {
        if (cur.upper === 'ESCAPE') {
          escapeTokenIdx = j;
          break;
        }
        if (OB_LIKE_CLAUSE_BOUNDARY_WORDS.has(cur.upper)) {
          break;
        }
      }
    }

    if (escapeTokenIdx === -1) {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts uses SQL ${token.upper} without explicit non-backslash ESCAPE '!'; use sqlLikeWithEscape + escapeOceanBaseLikePattern`
      );
      continue;
    }
    const escapeArg = tokens[escapeTokenIdx + 1];
    if (escapeArg === undefined || escapeArg.kind === 'expr') {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts uses dynamic ESCAPE in SQL ${token.upper} (breaks under NO_BACKSLASH_ESCAPES with errno 1210); use sqlLikeWithEscape / ESCAPE '!'`
      );
    } else if (
      escapeArg.kind !== 'string' ||
      escapeArg.value.length !== 1 ||
      escapeArg.value.includes('\\')
    ) {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts uses backslash or invalid ESCAPE in SQL ${token.upper} (breaks under NO_BACKSLASH_ESCAPES with errno 1210); use sqlLikeWithEscape / ESCAPE '!'`
      );
    }
  }

  return violations;
};

const getSqlTaggedTemplateSkeleton = (node: ts.TaggedTemplateExpression): string | undefined => {
  const isSqlTag =
    (ts.isIdentifier(node.tag) && node.tag.text === 'sql') ||
    (ts.isPropertyAccessExpression(node.tag) && node.tag.name.text === 'sql');
  if (!isSqlTag) {
    return undefined;
  }
  if (ts.isNoSubstitutionTemplateLiteral(node.template)) {
    return node.template.text;
  }
  const parts = [node.template.head.text];
  for (const span of node.template.templateSpans) {
    parts.push('__EXPR__', span.literal.text);
  }
  return parts.join('');
};

const getCallbackExpressionBuilderParamMap = (node: ts.CallExpression): Map<ts.Node, string[]> => {
  const calleeName = ts.isIdentifier(node.expression)
    ? node.expression.text
    : ts.isPropertyAccessExpression(node.expression)
      ? node.expression.name.text
      : undefined;
  const paramMap = new Map<ts.Node, string[]>();
  if (calleeName === undefined || !OB_KYSELY_EB_CALLBACK_CALLEES.has(calleeName)) {
    return paramMap;
  }
  for (const arg of node.arguments) {
    const unwrapped = unwrapTypeAssertions(arg);
    if (
      unwrapped !== undefined &&
      (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) &&
      unwrapped.parameters.length >= 1
    ) {
      const firstParam = unwrapped.parameters[0]!;
      const boundNames: string[] = [];
      if (ts.isIdentifier(firstParam.name)) {
        boundNames.push(firstParam.name.text);
      } else if (ts.isObjectBindingPattern(firstParam.name)) {
        for (const elem of firstParam.name.elements) {
          if (!ts.isIdentifier(elem.name)) {
            continue;
          }
          const propName =
            elem.propertyName === undefined
              ? elem.name.text
              : ts.isIdentifier(elem.propertyName) || ts.isStringLiteral(elem.propertyName)
                ? elem.propertyName.text
                : undefined;
          if (propName === 'eb') {
            boundNames.push(elem.name.text);
          }
        }
      }
      if (boundNames.length > 0) {
        paramMap.set(arg, boundNames);
      }
    }
  }
  return paramMap;
};

/**
 * 静态扫描 `oceanbase/repo.ts` 的 SQL 与防发散红线（AST 解析，忽略注释与字符串字面量）：
 * - 禁止裸 `LIKE`（Kysely 全量三参比较方法 `.where`/`.whereRef`/`.on`/`.onRef`/`.having`/`.and`/`.or`/`.when` 等、任意回调表达式构造器 `e('col', 'like', ...)` / `({ eb: cmp }) => cmp(...)` 或逐谓词缺 `ESCAPE` 的 `sql\`... LIKE ...\``）；
 * - 禁止反斜杠或动态参数 `ESCAPE`（会与 `NO_BACKSLASH_ESCAPES` + `mysql2` 冲突触发 `errno 1210`，统一使用 `sqlLikeWithEscape` / `ESCAPE '!'`）；
 * - 禁止在域内定义平行 `with*UniqueConflict` 包装或覆写 `withUniqueConflict`（覆盖函数、方法、类字段与变量声明）。
 */
export const inspectOceanBaseRepoRedlines = (obRepoPath: string, domain: string): string[] => {
  if (!fs.existsSync(obRepoPath)) {
    return [];
  }
  const sourceFile = parseTsSourceFile(obRepoPath);
  const violations: string[] = [];

  const visit = (node: ts.Node, ebParamNames: ReadonlySet<string>): void => {
    if (ts.isCallExpression(node) && node.arguments.length >= 3) {
      const directMethodName = ts.isPropertyAccessExpression(node.expression)
        ? node.expression.name.text
        : undefined;
      const identCallee = ts.isIdentifier(node.expression) ? node.expression.text : undefined;
      const isKyselyLikeCall =
        (directMethodName !== undefined &&
          (OB_KYSELY_DIRECT_PREDICATE_CALLEES.has(directMethodName) ||
            directMethodName === 'eb')) ||
        (identCallee !== undefined && (identCallee === 'eb' || ebParamNames.has(identCallee)));
      if (isKyselyLikeCall) {
        const opLiteral = extractStaticStringLiteral(node.arguments[1]!)
          ?.trim()
          .replace(/\s+/g, ' ')
          .toLowerCase();
        if (opLiteral !== undefined && OB_DISALLOWED_LIKE_OPS.has(opLiteral)) {
          violations.push(
            `Repo "${domain}" oceanbase/repo.ts uses Kysely "${opLiteral}" without non-backslash ESCAPE; use sqlLikeWithEscape + escapeOceanBaseLikePattern from @fastgpt/dal/db/oceanbase/base`
          );
        }
      }
    }

    if (ts.isTaggedTemplateExpression(node)) {
      const skeleton = getSqlTaggedTemplateSkeleton(node);
      if (skeleton !== undefined) {
        violations.push(...inspectSqlTemplateLikePredicates(skeleton, domain));
      }
    }

    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertyDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      OB_PARALLEL_UNIQUE_CONFLICT_RE.test(node.name.text)
    ) {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts redefines "${node.name.text}"; reuse OceanBaseRepositoryBase.withUniqueConflict(..., { table, constraint })`
      );
    }

    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      OB_PARALLEL_UNIQUE_CONFLICT_RE.test(node.name.text)
    ) {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts redefines "${node.name.text}"; reuse OceanBaseRepositoryBase.withUniqueConflict(..., { table, constraint })`
      );
    }

    const callbackParamMap = ts.isCallExpression(node)
      ? getCallbackExpressionBuilderParamMap(node)
      : undefined;
    ts.forEachChild(node, (child) => {
      const addedParams = callbackParamMap?.get(child);
      const childEbParams =
        addedParams !== undefined ? new Set([...ebParamNames, ...addedParams]) : ebParamNames;
      visit(child, childEbParams);
    });
  };

  visit(sourceFile, new Set<string>());
  return violations;
};

const parseTsSourceFile = (filePath: string): ts.SourceFile =>
  ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

const unwrapTypeAssertions = (expr: ts.Expression | undefined): ts.Expression | undefined => {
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

const extractStaticStringLiteral = (expr: ts.Expression): string | undefined => {
  const unwrapped = unwrapTypeAssertions(expr);
  if (unwrapped === undefined) {
    return undefined;
  }
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text;
  }
  return undefined;
};

const getObjectLiteralProperty = (
  obj: ts.ObjectLiteralExpression,
  propName: string
): ts.ObjectLiteralElementLike | undefined =>
  obj.properties.find((prop) => {
    const name =
      prop.name !== undefined && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
        ? prop.name.text
        : undefined;
    return name === propName;
  });

type StaticDatasourceResolution =
  | { kind: 'resolved'; datasource: DbDatasource }
  | { kind: 'invalid'; detail: string }
  | { kind: 'unresolvable'; detail: string };

/**
 * 静态守卫支持的 `datasource` 声明形态判定表（fail-closed）：
 * - 支持：内联对象字面量中省略 `datasource`（确定默认为 `'main'`），或显式静态字面量
 *   `datasource: 'main' | 'log'`（含无插值模板字面量与位于展开项之后的显式静态覆盖）；
 * - 明确判无效：显式静态字符串字面量但取值非 `'main' | 'log'`（`kind: 'invalid'`）；
 * - 明确拒绝（`kind: 'unresolvable'`）：配置提取为变量/函数（`super(cfg)` / `defineMongoCollection(cfg)`）、
 *   展开对象后未再显式声明静态 `datasource`（`{ ...cfg, tableName }` / `{ datasource: 'main', ...cfg }`）、
 *   计算属性名、插值模板字面量、简写属性 `{ datasource }`、getter，或缺失对应 `defineMongoCollection({ ... })` / `OceanBaseRepositoryBase` 子类构造 `super({ tableName, ... })` 调用。
 */
const readDatasourceFromObjectLiteral = (
  obj: ts.ObjectLiteralExpression,
  sourceFile: ts.SourceFile
): StaticDatasourceResolution => {
  let state:
    | { kind: 'omitted' }
    | { kind: 'explicit'; prop: ts.ObjectLiteralElementLike }
    | { kind: 'unresolvable'; detail: string } = { kind: 'omitted' };

  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) {
      state = { kind: 'unresolvable', detail: prop.getText(sourceFile) };
      continue;
    }
    if (prop.name !== undefined && ts.isComputedPropertyName(prop.name)) {
      state = { kind: 'unresolvable', detail: prop.getText(sourceFile) };
      continue;
    }
    const propName =
      prop.name !== undefined && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
        ? prop.name.text
        : undefined;
    if (propName === 'datasource') {
      state = { kind: 'explicit', prop };
    }
  }

  if (state.kind === 'omitted') {
    return { kind: 'resolved', datasource: 'main' };
  }
  if (state.kind === 'unresolvable') {
    return state;
  }

  const { prop } = state;
  if (ts.isPropertyAssignment(prop)) {
    const literal = extractStaticStringLiteral(prop.initializer);
    if (literal === 'main' || literal === 'log') {
      return { kind: 'resolved', datasource: literal };
    }
    if (literal !== undefined) {
      return { kind: 'invalid', detail: literal };
    }
  }
  return { kind: 'unresolvable', detail: prop.getText(sourceFile) };
};

const combineStaticDatasourceResolutions = (
  resolutions: readonly StaticDatasourceResolution[],
  conflictDetail: string
): StaticDatasourceResolution => {
  let resolved: DbDatasource | undefined;
  for (const item of resolutions) {
    if (item.kind !== 'resolved') {
      return item;
    }
    if (resolved !== undefined && resolved !== item.datasource) {
      return { kind: 'unresolvable', detail: conflictDetail };
    }
    resolved = item.datasource;
  }
  return resolved !== undefined
    ? { kind: 'resolved', datasource: resolved }
    : { kind: 'unresolvable', detail: conflictDetail };
};

const extractDomainMongoDatasource = (mongoSchemaPath: string): StaticDatasourceResolution => {
  if (!fs.existsSync(mongoSchemaPath)) {
    return { kind: 'unresolvable', detail: 'missing mongo/schema.ts' };
  }
  const sourceFile = parseTsSourceFile(mongoSchemaPath);
  const defineCalls: ts.CallExpression[] = [];

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'defineMongoCollection'
    ) {
      defineCalls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (defineCalls.length === 0) {
    return {
      kind: 'unresolvable',
      detail: 'missing statically analyzable defineMongoCollection({ ... }) call'
    };
  }

  const resolutions = defineCalls.map((call): StaticDatasourceResolution => {
    const arg = call.arguments.length >= 1 ? unwrapTypeAssertions(call.arguments[0]) : undefined;
    if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
      return { kind: 'unresolvable', detail: call.getText(sourceFile) };
    }
    return readDatasourceFromObjectLiteral(arg, sourceFile);
  });
  return combineStaticDatasourceResolutions(
    resolutions,
    'conflicting datasource declarations across defineMongoCollection(...) calls'
  );
};

const collectClassesExtending = (
  sourceFile: ts.SourceFile,
  baseClassName: string
): ts.ClassLikeDeclaration[] => {
  const classes: ts.ClassLikeDeclaration[] = [];
  const isTargetBase = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapTypeAssertions(expr);
    if (unwrapped === undefined) {
      return false;
    }
    if (ts.isIdentifier(unwrapped)) {
      return unwrapped.text === baseClassName;
    }
    return ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === baseClassName;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isClassLike(node)) {
      const hasExtends = node.heritageClauses?.some(
        (clause) =>
          clause.token === ts.SyntaxKind.ExtendsKeyword &&
          clause.types.some((typeNode) => isTargetBase(typeNode.expression))
      );
      if (hasExtends) {
        classes.push(node);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return classes;
};

const collectConstructorSuperCalls = (cls: ts.ClassLikeDeclaration): ts.CallExpression[] => {
  const calls: ts.CallExpression[] = [];
  for (const member of cls.members) {
    if (!ts.isConstructorDeclaration(member) || member.body === undefined) {
      continue;
    }
    const visit = (node: ts.Node): void => {
      if (ts.isClassLike(node)) {
        return;
      }
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) {
        calls.push(node);
      }
      ts.forEachChild(node, visit);
    };
    visit(member.body);
  }
  return calls;
};

const extractOceanBaseRepoDatasource = (obRepoPath: string): StaticDatasourceResolution => {
  if (!fs.existsSync(obRepoPath)) {
    return { kind: 'unresolvable', detail: 'missing oceanbase/repo.ts' };
  }
  const sourceFile = parseTsSourceFile(obRepoPath);
  const obSubclasses = collectClassesExtending(sourceFile, 'OceanBaseRepositoryBase');
  const superCalls: ts.CallExpression[] = [];

  if (obSubclasses.length === 0) {
    return {
      kind: 'unresolvable',
      detail: 'missing class extending OceanBaseRepositoryBase'
    };
  }

  for (const cls of obSubclasses) {
    const clsCalls = collectConstructorSuperCalls(cls);
    if (clsCalls.length === 0) {
      return {
        kind: 'unresolvable',
        detail:
          'class extending OceanBaseRepositoryBase is missing constructor super({ tableName, ... }) call'
      };
    }
    superCalls.push(...clsCalls);
  }

  const resolutions = superCalls.map((call): StaticDatasourceResolution => {
    const arg = call.arguments.length >= 1 ? unwrapTypeAssertions(call.arguments[0]) : undefined;
    if (arg === undefined || !ts.isObjectLiteralExpression(arg)) {
      return { kind: 'unresolvable', detail: call.getText(sourceFile) };
    }
    const dsResult = readDatasourceFromObjectLiteral(arg, sourceFile);
    if (dsResult.kind !== 'resolved') {
      return dsResult;
    }
    if (getObjectLiteralProperty(arg, 'tableName') === undefined) {
      return { kind: 'unresolvable', detail: call.getText(sourceFile) };
    }
    return dsResult;
  });

  return combineStaticDatasourceResolutions(
    resolutions,
    'conflicting datasource declarations across super(...) calls'
  );
};

const collectOceanBaseDdlInfo = (
  tableFilePath: string
): {
  ddlConstants: string[];
  unsupportedDdlConstants: string[];
  tableNames: string[];
  duplicateTableNames: string[];
  createTableCount: number;
} => {
  const sourceFile = parseTsSourceFile(tableFilePath);
  const ddlConstants: string[] = [];
  const unsupportedDdlConstants: string[] = [];
  const tableNames: string[] = [];
  const seenTables = new Set<string>();
  const duplicateTableNames: string[] = [];
  let createTableCount = 0;

  for (const stmt of sourceFile.statements) {
    if (!ts.isVariableStatement(stmt)) {
      continue;
    }
    const isExported = stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
    if (!isExported) {
      continue;
    }
    for (const decl of stmt.declarationList.declarations) {
      const unwrapped = unwrapTypeAssertions(decl.initializer);
      if (unwrapped === undefined) {
        continue;
      }
      const text = extractStaticStringLiteral(unwrapped);
      if (text === undefined) {
        if (/\bCREATE\s+TABLE\b/i.test(unwrapped.getText(sourceFile))) {
          unsupportedDdlConstants.push(ts.isIdentifier(decl.name) ? decl.name.text : '<anonymous>');
        }
        continue;
      }
      const createdTables = extractOceanBaseCreateTableNames(text);
      if (createdTables.length > 0) {
        createTableCount += createdTables.length;
        if (ts.isIdentifier(decl.name)) {
          ddlConstants.push(decl.name.text);
        }
        for (const tableName of createdTables) {
          if (seenTables.has(tableName)) {
            duplicateTableNames.push(tableName);
          } else {
            seenTables.add(tableName);
            tableNames.push(tableName);
          }
        }
      }
    }
  }

  return {
    ddlConstants,
    unsupportedDdlConstants,
    tableNames,
    duplicateTableNames,
    createTableCount
  };
};

const collectRegistryImportsAndUsage = (
  filePath: string
): { importsBySpecifier: Map<string, Set<string>>; referencedIdentifiers: Set<string> } => {
  const sourceFile = parseTsSourceFile(filePath);
  const importsBySpecifier = new Map<string, Set<string>>();
  const referencedIdentifiers = new Set<string>();

  const collectIdentifiers = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      referencedIdentifiers.add(node.text);
    }
    ts.forEachChild(node, collectIdentifiers);
  };

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) {
        continue;
      }
      const specifier = stmt.moduleSpecifier.text;
      let names = importsBySpecifier.get(specifier);
      if (names === undefined) {
        names = new Set<string>();
        importsBySpecifier.set(specifier, names);
      }
      const namedBindings = stmt.importClause?.namedBindings;
      if (namedBindings !== undefined && ts.isNamedImports(namedBindings)) {
        for (const element of namedBindings.elements) {
          names.add(element.name.text);
        }
      }
      continue;
    }
    collectIdentifiers(stmt);
  }

  return { importsBySpecifier, referencedIdentifiers };
};

const hasOceanBaseProviderInRepoFile = (repoFilePath: string): boolean => {
  if (!fs.existsSync(repoFilePath)) {
    return false;
  }
  const sourceFile = parseTsSourceFile(repoFilePath);
  let found = false;

  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (node.expression.text === 'defineRepoToken' ||
        node.expression.text === 'defineProRepoToken') &&
      node.arguments.length >= 2
    ) {
      const providersArg = unwrapTypeAssertions(node.arguments[1]);
      if (providersArg !== undefined && ts.isObjectLiteralExpression(providersArg)) {
        for (const prop of providersArg.properties) {
          const propName =
            prop.name !== undefined && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name))
              ? prop.name.text
              : undefined;
          if (propName !== 'oceanbase') {
            continue;
          }
          if (ts.isMethodDeclaration(prop) || ts.isShorthandPropertyAssignment(prop)) {
            found = true;
            return;
          }
          if (ts.isPropertyAssignment(prop)) {
            const init = unwrapTypeAssertions(prop.initializer);
            if (init !== undefined && !(ts.isIdentifier(init) && init.text === 'undefined')) {
              found = true;
              return;
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return found;
};

/**
 * 校验指定 `reposRoot` 下的目录结构与 `registry.ts` 注册完整性（ESLint 无法覆盖的跨文件结构守卫）：
 * - 每个仓储域均存在 `repo.type.ts`；
 * - 完整仓储的 `mongo/schema.ts` 与 `oceanbase/table.ts` 均登记到 `registry.ts` 且计数精确一致（支持 ER 多子表 DDL）；
 * - 过渡期窄视图 / CQRS 只读视图遵守隔离约定且冻结白名单单调收缩。
 */
export const inspectDalRegistryCompleteness = ({
  reposRoot,
  registryFilePath,
  registeredMongoCount,
  registeredOceanBaseCount,
  registeredOceanBaseDdls,
  frozenPartialRepos = new Set<string>(),
  cqrsReadViewRepos = new Set<string>()
}: {
  reposRoot: string;
  registryFilePath: string;
  registeredMongoCount: number;
  registeredOceanBaseCount: number;
  registeredOceanBaseDdls?: readonly string[];
  frozenPartialRepos?: ReadonlySet<string>;
  cqrsReadViewRepos?: ReadonlySet<string>;
}): string[] => {
  const violations: string[] = [];
  const repoDomains = discoverDalRepoDomains(reposRoot);
  const { importsBySpecifier, referencedIdentifiers } =
    collectRegistryImportsAndUsage(registryFilePath);

  const fullMongoDomains: string[] = [];
  const declaredOceanBaseTables: string[] = [];
  let declaredOceanBaseTableCount = 0;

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
        if (importsBySpecifier.has(`./${domain}/mongo/schema`)) {
          violations.push(
            `${domain} partial/read-view schema must not be registered into mongoCollections`
          );
        }
      } else {
        fullMongoDomains.push(domain);
        if (!importsBySpecifier.has(`./${domain}/mongo/schema`)) {
          violations.push(
            `Full repo "${domain}" mongo/schema.ts must be registered in ${path.basename(registryFilePath)}`
          );
        }
      }
    }

    const oceanBaseTablePath = path.join(reposRoot, domain, 'oceanbase/table.ts');
    if (fs.existsSync(oceanBaseTablePath)) {
      const ddlInfo = collectOceanBaseDdlInfo(oceanBaseTablePath);
      if (ddlInfo.unsupportedDdlConstants.length > 0) {
        for (const constName of ddlInfo.unsupportedDdlConstants) {
          violations.push(
            `Repo "${domain}" oceanbase/table.ts DDL "${constName}" uses template interpolation or dynamic expression unsupported by static DDL guard; declare CREATE TABLE IF NOT EXISTS using a static string or no-substitution template literal`
          );
        }
      } else if (ddlInfo.createTableCount === 0 || ddlInfo.ddlConstants.length === 0) {
        violations.push(
          `Repo "${domain}" oceanbase/table.ts must export at least one CREATE TABLE IF NOT EXISTS DDL constant`
        );
      }
      if (ddlInfo.createTableCount > 0 && ddlInfo.ddlConstants.length > 0) {
        declaredOceanBaseTableCount += ddlInfo.createTableCount;
        declaredOceanBaseTables.push(...ddlInfo.tableNames);
      }
      if (ddlInfo.duplicateTableNames.length > 0) {
        violations.push(
          `Repo "${domain}" oceanbase/table.ts declares duplicate table(s): ${ddlInfo.duplicateTableNames.join(', ')}`
        );
      }

      const importedNames = importsBySpecifier.get(`./${domain}/oceanbase/table`);
      if (importedNames === undefined) {
        violations.push(
          `Repo "${domain}" oceanbase/table.ts DDL must be registered in ${path.basename(registryFilePath)}`
        );
      } else {
        for (const ddlConst of ddlInfo.ddlConstants) {
          if (!importedNames.has(ddlConst) || !referencedIdentifiers.has(ddlConst)) {
            violations.push(
              `Repo "${domain}" oceanbase/table.ts DDL "${ddlConst}" must be imported and registered in ${path.basename(registryFilePath)}`
            );
          }
        }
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
  if (registeredOceanBaseCount !== declaredOceanBaseTableCount) {
    violations.push(
      `Registered oceanBaseDdls count (${registeredOceanBaseCount}) !== declared OceanBase CREATE TABLE count (${declaredOceanBaseTableCount})`
    );
  }

  if (registeredOceanBaseDdls !== undefined) {
    if (registeredOceanBaseDdls.length !== registeredOceanBaseCount) {
      violations.push(
        `Provided registeredOceanBaseDdls length (${registeredOceanBaseDdls.length}) !== registeredOceanBaseCount (${registeredOceanBaseCount})`
      );
    }
    const registeredTableSet = new Set<string>();
    for (const ddl of registeredOceanBaseDdls) {
      const tableNames = extractOceanBaseCreateTableNames(ddl);
      if (tableNames.length === 0) {
        violations.push(
          'Registered oceanBaseDdls entry does not contain a CREATE TABLE IF NOT EXISTS statement'
        );
        continue;
      }
      for (const tableName of tableNames) {
        if (registeredTableSet.has(tableName)) {
          violations.push(
            `Duplicate OceanBase DDL table "${tableName}" in registeredOceanBaseDdls`
          );
        } else {
          registeredTableSet.add(tableName);
        }
      }
    }
    for (const tableName of declaredOceanBaseTables) {
      if (!registeredTableSet.has(tableName)) {
        violations.push(
          `Declared OceanBase table "${tableName}" is missing from registered oceanBaseDdls`
        );
      }
    }
  }

  return violations;
};

export type OceanBaseCoverageReport = {
  totalRepos: number;
  legacyMongoOnlyRepos: string[];
  coveredTableRepos: string[];
  coveredViewRepos: string[];
  pendingTableRepos: string[];
  pendingViewRepos: string[];
  violations: string[];
};

/**
 * 全仓 OceanBase 覆盖静态+运行时守卫：
 * - 显式排除跳过 OceanBase 的历史 Mongo-only 遗留表白名单（严禁挂载 `oceanbase/`）；
 * - 直接解析导出的 `oceanBaseDdls` 与 `oceanBaseMigrations[*].up` 中实际 `CREATE TABLE IF NOT EXISTS` 的物理表名与 `datasource`
 *   （忽略 `down` 与任意无关标识符引用），核验与各域 `mongo/schema.ts`、`oceanbase/table.ts`、`oceanbase/repo.ts` 及 `Token` 五位一体严格对齐；
 * - 强制 `PENDING_OCEANBASE_REPOS` 单调收缩，阻断新增未实现 OB 的表、漏建表迁移及跨库错挂（`main`/`log`）。
 */
export const inspectOceanBaseCoverage = ({
  reposRoot,
  oceanBaseDdls,
  oceanBaseMigrations,
  legacyMongoOnlyRepos = new Set<string>(),
  cqrsReadViewRepos = new Set<string>(),
  pendingOceanBaseRepos = new Set<string>(),
  allowedOceanBaseRootEntries
}: {
  reposRoot: string;
  oceanBaseDdls: readonly string[];
  oceanBaseMigrations: readonly OceanBaseDdlMigration[];
  legacyMongoOnlyRepos?: ReadonlySet<string>;
  cqrsReadViewRepos?: ReadonlySet<string>;
  pendingOceanBaseRepos?: ReadonlySet<string>;
  allowedOceanBaseRootEntries?: ReadonlySet<string>;
}): OceanBaseCoverageReport => {
  const violations: string[] = [];
  const repoDomains = discoverDalRepoDomains(reposRoot);
  const domainSet = new Set(repoDomains);

  // 架构纯净度守卫：禁止在 `../oceanbase/` 根目录新建平行 `helpers.ts` / `utils.ts`（Pro 仅允许 `migrations`）。
  const oceanBaseRootDir = path.resolve(reposRoot, '../oceanbase');
  if (fs.existsSync(oceanBaseRootDir)) {
    const isProReposRoot = path.normalize(reposRoot).includes(`${path.sep}pro${path.sep}`);
    const allowedRootEntries =
      allowedOceanBaseRootEntries ??
      (isProReposRoot ? new Set(['migrations']) : new Set(['base.ts', 'runtime.ts', 'migrations']));
    for (const entry of fs.readdirSync(oceanBaseRootDir, { withFileTypes: true })) {
      if (!allowedRootEntries.has(entry.name)) {
        violations.push(
          `Disallowed entry "${entry.name}" in "${path.relative(path.resolve(reposRoot, '../..'), oceanBaseRootDir)}"; promote shared OceanBase primitives to packages/dal/db/oceanbase/base.ts`
        );
      }
    }
  }

  const registeredDdlTables = new Set<string>();
  for (const ddl of oceanBaseDdls) {
    const tables = extractOceanBaseCreateTableNames(ddl);
    if (tables.length === 0) {
      violations.push(
        'Exported oceanBaseDdls entry does not contain a CREATE TABLE IF NOT EXISTS statement'
      );
      continue;
    }
    violations.push(
      ...inspectOceanBaseDdlCompliance(ddl, `Exported oceanBaseDdls (${tables.join(', ')})`)
    );
    for (const tableName of tables) {
      if (registeredDdlTables.has(tableName)) {
        violations.push(`Duplicate OceanBase DDL table "${tableName}" in exported oceanBaseDdls`);
      } else {
        registeredDdlTables.add(tableName);
      }
    }
  }

  // 仅从版本化迁移的 `up` 提取实际建表物理表名及其声明 `datasource`，彻底忽略 `down` 回滚脚本。
  const migrationDatasourcesByTable = new Map<string, Set<DbDatasource>>();
  const migrationIdsByTable = new Map<string, string[]>();
  for (const migration of oceanBaseMigrations) {
    for (const statement of migration.up) {
      const createdTables = extractOceanBaseCreateTableNames(statement);
      if (createdTables.length > 0) {
        violations.push(
          ...inspectOceanBaseDdlCompliance(
            statement,
            `OceanBase migration "${migration.id}" (${createdTables.join(', ')})`
          )
        );
      }
      for (const tableName of createdTables) {
        let dsSet = migrationDatasourcesByTable.get(tableName);
        if (dsSet === undefined) {
          dsSet = new Set<DbDatasource>();
          migrationDatasourcesByTable.set(tableName, dsSet);
        }
        dsSet.add(migration.datasource);

        let idList = migrationIdsByTable.get(tableName);
        if (idList === undefined) {
          idList = [];
          migrationIdsByTable.set(tableName, idList);
        }
        idList.push(migration.id);
      }
    }
  }

  for (const legacyDomain of legacyMongoOnlyRepos) {
    if (!domainSet.has(legacyDomain)) {
      violations.push(`Stale legacy Mongo-only domain "${legacyDomain}" not found in reposRoot`);
    }
    if (cqrsReadViewRepos.has(legacyDomain)) {
      violations.push(
        `Domain "${legacyDomain}" cannot be in both LEGACY_MONGO_ONLY_REPOS and CQRS_READ_VIEW_REPOS`
      );
    }
    if (pendingOceanBaseRepos.has(legacyDomain)) {
      violations.push(
        `Legacy Mongo-only domain "${legacyDomain}" must not be listed in PENDING_OCEANBASE_REPOS`
      );
    }
  }

  for (const viewDomain of cqrsReadViewRepos) {
    if (!domainSet.has(viewDomain)) {
      violations.push(`Stale CQRS read-view domain "${viewDomain}" not found in reposRoot`);
    }
  }

  for (const pendingDomain of pendingOceanBaseRepos) {
    if (!domainSet.has(pendingDomain)) {
      violations.push(`Remove non-existent domain "${pendingDomain}" from PENDING_OCEANBASE_REPOS`);
    }
  }

  const coveredTableRepos: string[] = [];
  const coveredViewRepos: string[] = [];
  const pendingTableRepos: string[] = [];
  const pendingViewRepos: string[] = [];
  const matchedLegacyRepos: string[] = [];
  const declaredTablesAcrossDomains = new Set<string>();

  for (const domain of repoDomains) {
    const repoPath = path.join(reposRoot, domain, 'repo.ts');
    const mongoSchemaPath = path.join(reposRoot, domain, 'mongo/schema.ts');
    const obDirPath = path.join(reposRoot, domain, 'oceanbase');
    const obTablePath = path.join(obDirPath, 'table.ts');
    const obRepoPath = path.join(obDirPath, 'repo.ts');

    const hasObTableFile = fs.existsSync(obTablePath);
    const hasObRepoFile = fs.existsSync(obRepoPath);
    const hasObProvider = hasOceanBaseProviderInRepoFile(repoPath);

    // 域目录纯净度守卫：物理表域仅允许 `table.ts` + `repo.ts`，CQRS 只读视图仅允许 `repo.ts`，禁止域内平行 `helpers.ts`/`utils.ts`。
    if (fs.existsSync(obDirPath) && !legacyMongoOnlyRepos.has(domain)) {
      const allowedDomainFiles = cqrsReadViewRepos.has(domain)
        ? new Set(['repo.ts'])
        : new Set(['table.ts', 'repo.ts']);
      for (const entry of fs.readdirSync(obDirPath, { withFileTypes: true })) {
        if (!entry.isFile() || !allowedDomainFiles.has(entry.name)) {
          violations.push(
            `Repo "${domain}" oceanbase/ contains disallowed entry "${entry.name}"; only ${[...allowedDomainFiles].join(' / ')} permitted (promote shared helpers to packages/dal/db/oceanbase/base.ts)`
          );
        }
      }
    }

    if (hasObRepoFile && !legacyMongoOnlyRepos.has(domain)) {
      violations.push(...inspectOceanBaseRepoRedlines(obRepoPath, domain));
    }

    if (legacyMongoOnlyRepos.has(domain)) {
      matchedLegacyRepos.push(domain);
      if (hasObTableFile || hasObRepoFile || hasObProvider) {
        violations.push(
          `Legacy Mongo-only repo "${domain}" must not implement OceanBase files or provider`
        );
      }
      continue;
    }

    if (cqrsReadViewRepos.has(domain)) {
      if (hasObTableFile) {
        violations.push(`CQRS read-view "${domain}" must not declare oceanbase/table.ts`);
      }
      if (hasObRepoFile !== hasObProvider) {
        violations.push(
          `CQRS read-view "${domain}" has partial OceanBase wiring (oceanbase/repo.ts=${hasObRepoFile}, repo.ts provider=${hasObProvider})`
        );
      } else if (hasObRepoFile && hasObProvider) {
        coveredViewRepos.push(domain);
        if (pendingOceanBaseRepos.has(domain)) {
          violations.push(
            `Remove OB-implemented CQRS read-view "${domain}" from PENDING_OCEANBASE_REPOS`
          );
        }
      } else {
        pendingViewRepos.push(domain);
        if (!pendingOceanBaseRepos.has(domain)) {
          violations.push(
            `CQRS read-view "${domain}" is missing OceanBase implementation (new read-views must implement OceanBase)`
          );
        }
      }
      continue;
    }

    const mongoDatasourceInfo = extractDomainMongoDatasource(mongoSchemaPath);
    let hasValidMongoDatasource = false;
    let expectedDatasource: DbDatasource | undefined;
    if (mongoDatasourceInfo.kind === 'resolved') {
      hasValidMongoDatasource = true;
      expectedDatasource = mongoDatasourceInfo.datasource;
    } else if (mongoDatasourceInfo.kind === 'invalid') {
      violations.push(
        `Repo "${domain}" mongo/schema.ts declares invalid datasource "${mongoDatasourceInfo.detail}"`
      );
    } else {
      violations.push(
        `Repo "${domain}" mongo/schema.ts datasource cannot be statically determined (${mongoDatasourceInfo.detail}); pass an inline object literal with literal datasource ('main' | 'log') or omit datasource for 'main'`
      );
    }

    const ddlInfo = hasObTableFile
      ? collectOceanBaseDdlInfo(obTablePath)
      : {
          ddlConstants: [],
          unsupportedDdlConstants: [],
          tableNames: [],
          duplicateTableNames: [],
          createTableCount: 0
        };
    for (const constName of ddlInfo.unsupportedDdlConstants) {
      violations.push(
        `Repo "${domain}" oceanbase/table.ts DDL "${constName}" uses template interpolation or dynamic expression unsupported by static DDL guard; declare CREATE TABLE IF NOT EXISTS using a static string or no-substitution template literal`
      );
    }
    for (const tableName of ddlInfo.tableNames) {
      declaredTablesAcrossDomains.add(tableName);
    }
    if (ddlInfo.duplicateTableNames.length > 0) {
      violations.push(
        `Repo "${domain}" oceanbase/table.ts declares duplicate table(s): ${ddlInfo.duplicateTableNames.join(', ')}`
      );
    }

    const hasValidTableFile =
      hasObTableFile &&
      ddlInfo.unsupportedDdlConstants.length === 0 &&
      ddlInfo.createTableCount > 0 &&
      ddlInfo.tableNames.length > 0 &&
      ddlInfo.duplicateTableNames.length === 0;

    const hasReposRegistryWiring =
      hasValidTableFile &&
      ddlInfo.tableNames.every((tableName) => registeredDdlTables.has(tableName));

    let hasMigrationsUpWiring = hasValidTableFile;
    let hasMigrationDatasourceMismatch = false;
    if (hasValidTableFile) {
      for (const tableName of ddlInfo.tableNames) {
        const migrationDatasources = migrationDatasourcesByTable.get(tableName);
        if (migrationDatasources === undefined || migrationDatasources.size === 0) {
          hasMigrationsUpWiring = false;
          continue;
        }
        if (
          expectedDatasource !== undefined &&
          (!migrationDatasources.has(expectedDatasource) || migrationDatasources.size !== 1)
        ) {
          hasMigrationDatasourceMismatch = true;
          const migrationIds = migrationIdsByTable.get(tableName)?.join(', ') ?? '';
          violations.push(
            `Repo "${domain}" table "${tableName}" requires datasource "${expectedDatasource}" (per mongo/schema.ts), but OceanBase migration up (${migrationIds}) creates it on "${[...migrationDatasources].sort().join(', ')}"`
          );
        }
      }
    }

    let hasRepoDatasourceMismatch = false;
    if (hasObRepoFile) {
      const obRepoDatasourceInfo = extractOceanBaseRepoDatasource(obRepoPath);
      if (obRepoDatasourceInfo.kind === 'invalid') {
        hasRepoDatasourceMismatch = true;
        violations.push(
          `Repo "${domain}" oceanbase/repo.ts declares invalid datasource "${obRepoDatasourceInfo.detail}"`
        );
      } else if (obRepoDatasourceInfo.kind === 'unresolvable') {
        hasRepoDatasourceMismatch = true;
        violations.push(
          `Repo "${domain}" oceanbase/repo.ts datasource cannot be statically determined (${obRepoDatasourceInfo.detail}); pass an inline object literal to super({ tableName, ... }) with literal datasource ('main' | 'log') or omit datasource for 'main'`
        );
      } else if (
        expectedDatasource !== undefined &&
        obRepoDatasourceInfo.datasource !== expectedDatasource
      ) {
        hasRepoDatasourceMismatch = true;
        violations.push(
          `Repo "${domain}" oceanbase/repo.ts declares datasource "${obRepoDatasourceInfo.datasource}" which mismatches mongo/schema.ts datasource "${expectedDatasource}"`
        );
      }
    }

    const allCovered =
      hasValidMongoDatasource &&
      hasValidTableFile &&
      hasObRepoFile &&
      hasObProvider &&
      hasReposRegistryWiring &&
      hasMigrationsUpWiring &&
      !hasMigrationDatasourceMismatch &&
      !hasRepoDatasourceMismatch;

    if (allCovered) {
      coveredTableRepos.push(domain);
      if (pendingOceanBaseRepos.has(domain)) {
        violations.push(`Remove OB-implemented repo "${domain}" from PENDING_OCEANBASE_REPOS`);
      }
    } else if (!hasObTableFile && !hasObRepoFile && !hasObProvider) {
      pendingTableRepos.push(domain);
      if (!pendingOceanBaseRepos.has(domain)) {
        violations.push(
          `Repo "${domain}" is missing OceanBase implementation (new tables added during Phase 1B must implement OceanBase)`
        );
      }
    } else {
      violations.push(
        `Repo "${domain}" has incomplete or mismatched OceanBase wiring (mongoDatasource=${hasValidMongoDatasource}, table=${hasValidTableFile}, repo=${hasObRepoFile}, provider=${hasObProvider}, reposRegistry=${hasReposRegistryWiring}, migrationsUp=${hasMigrationsUpWiring}, datasourceMatch=${!hasMigrationDatasourceMismatch && !hasRepoDatasourceMismatch})`
      );
    }
  }

  for (const registeredTable of registeredDdlTables) {
    if (!declaredTablesAcrossDomains.has(registeredTable)) {
      violations.push(
        `Exported oceanBaseDdls creates table "${registeredTable}" which is not declared by any repo oceanbase/table.ts`
      );
    }
  }

  return {
    totalRepos: repoDomains.length,
    legacyMongoOnlyRepos: matchedLegacyRepos,
    coveredTableRepos,
    coveredViewRepos,
    pendingTableRepos,
    pendingViewRepos,
    violations
  };
};
