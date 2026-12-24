import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const CREATE_TABLE_ANY_HEAD_RE =
  /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)/gi;
const SQL_COMMENT_OR_QUOTED_RE =
  /'\\'|'(?:[^'\\]|\\.|'')*'|`(?:[^`]|``)*`|\/\*[\s\S]*?\*\/|--[^\n]*/g;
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
// 只检查静态 SQL，排除类型转换、字符集、排序规则和带表名前缀的列名。
const OB_NON_UNARY_BINARY_RE =
  /(?:\b(?:AS|USING|COLLATE|CHARACTER\s+SET)\s+|\.\s*)BINARY\b|,\s*BINARY\b(?=\s*(?:\(\s*\d+\s*\))?\s*\))/gi;
const OB_PARALLEL_UNIQUE_CONFLICT_RE = /^with.*UniqueConflict$/i;

/**
 * 校验 `../oceanbase/` 根目录纯净度，禁止新建平行 `helpers.ts` / `utils.ts`（Pro 仅允许 `migrations`、`ttl`）。
 */
export const inspectOceanBaseRootDirectoryPurity = ({
  reposRoot,
  allowedOceanBaseRootEntries
}: {
  reposRoot: string;
  allowedOceanBaseRootEntries?: ReadonlySet<string>;
}): string[] => {
  const oceanBaseRootDir = path.resolve(reposRoot, '../oceanbase');
  if (!fs.existsSync(oceanBaseRootDir)) {
    return [];
  }
  const isProReposRoot = path.normalize(reposRoot).includes(`${path.sep}pro${path.sep}`);
  const allowedRootEntries =
    allowedOceanBaseRootEntries ??
    (isProReposRoot
      ? new Set(['migrations', 'ttl'])
      : new Set(['base.ts', 'runtime.ts', 'migrations', 'ttl']));
  const violations: string[] = [];
  for (const entry of fs.readdirSync(oceanBaseRootDir, { withFileTypes: true })) {
    if (!allowedRootEntries.has(entry.name)) {
      violations.push(
        `Disallowed entry "${entry.name}" in "${path.relative(path.resolve(reposRoot, '../..'), oceanBaseRootDir)}"; promote shared OceanBase primitives to packages/dal/db/oceanbase/base.ts`
      );
    }
  }
  return violations;
};

/**
 * 校验单域 `oceanbase/` 目录纯净度：物理表域仅允许 `table.ts` + `repo.ts`，CQRS 只读视图仅允许 `repo.ts`。
 */
export const inspectOceanBaseDomainDirectoryPurity = ({
  obDirPath,
  domain,
  isCqrsReadView
}: {
  obDirPath: string;
  domain: string;
  isCqrsReadView: boolean;
}): string[] => {
  if (!fs.existsSync(obDirPath)) {
    return [];
  }
  const allowedDomainFiles = isCqrsReadView
    ? new Set(['repo.ts'])
    : new Set(['table.ts', 'repo.ts']);
  const violations: string[] = [];
  for (const entry of fs.readdirSync(obDirPath, { withFileTypes: true })) {
    if (!entry.isFile() || !allowedDomainFiles.has(entry.name)) {
      violations.push(
        `Repo "${domain}" oceanbase/ contains disallowed entry "${entry.name}"; only ${[...allowedDomainFiles].join(' / ')} permitted (promote shared helpers to packages/dal/db/oceanbase/base.ts)`
      );
    }
  }
  return violations;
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

/**
 * 静态扫描单域 `oceanbase/repo.ts` 的 SQL 与防发散红线（AST 解析，忽略注释与字符串字面量）：
 * - 禁止任何三参 Kysely 裸 `LIKE`/`ILIKE` 调用（统一走 `sqlLikeWithEscape`）；
 * - 禁止在域仓储 `sql\`...\`` 模板中手写 `LIKE`/`ILIKE`（统一收口至 `sqlLikeWithEscape` 避免 `NO_BACKSLASH_ESCAPES` 协议翻倍或遗漏 `ESCAPE '!'`）；
 * - 禁止在域内定义平行 `with*UniqueConflict` 包装或覆写 `withUniqueConflict`（覆盖函数、方法、类字段与变量声明）。
 */
export const inspectOceanBaseRepoRedlines = (obRepoPath: string, domain: string): string[] => {
  if (!fs.existsSync(obRepoPath)) {
    return [];
  }
  const sourceFile = ts.createSourceFile(
    obRepoPath,
    fs.readFileSync(obRepoPath, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    obRepoPath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const violations: string[] = [];

  const visit = (node: ts.Node): void => {
    // 任意三参 Kysely 比较调用（.where/.whereRef/.on/.onRef/.having/.and/.or/.parens/.when/eb(...) 等）若第 2 参为 like/ilike 字面量均阻断
    if (ts.isCallExpression(node) && node.arguments.length === 3) {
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

    if (ts.isTaggedTemplateExpression(node)) {
      const skeleton = getSqlTaggedTemplateSkeleton(node);
      if (skeleton !== undefined) {
        // 注释等价于空白，带引号的操作数需占位，避免将 COALESCE(x, BINARY `y`) 误认成类型转换。
        const sqlKeywordsOnly = skeleton.replace(SQL_COMMENT_OR_QUOTED_RE, (segment) =>
          segment.startsWith("'") || segment.startsWith('`') ? '?' : ' '
        );
        if (/\bI?LIKE\b/i.test(sqlKeywordsOnly)) {
          violations.push(
            `Repo "${domain}" oceanbase/repo.ts hand-writes SQL LIKE/ILIKE in sql\`...\`; use sqlLikeWithEscape + escapeOceanBaseLikePattern from @fastgpt/dal/db/oceanbase/base`
          );
        }
        if (/\bBINARY\b/i.test(sqlKeywordsOnly.replace(OB_NON_UNARY_BINARY_RE, ' '))) {
          violations.push(
            `Repo "${domain}" oceanbase/repo.ts uses deprecated unary BINARY. Use CAST(column AS BINARY)`
          );
        }
      }
    }

    if (
      (ts.isFunctionDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isVariableDeclaration(node)) &&
      node.name !== undefined &&
      ts.isIdentifier(node.name) &&
      OB_PARALLEL_UNIQUE_CONFLICT_RE.test(node.name.text)
    ) {
      violations.push(
        `Repo "${domain}" oceanbase/repo.ts redefines "${node.name.text}"; reuse OceanBaseRepositoryBase.withUniqueConflict(..., { table, constraint })`
      );
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
};
