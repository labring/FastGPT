// @ts-check

/**
 * ESLint 规则：禁止在 OceanBase `oceanbase/table.ts` 的 `CREATE TABLE` DDL 或行类型中新增三态哨兵列。
 *
 * 完整判定表：
 * 1. 命中列名正则（精确锚定，避免误伤 `offset` / `charset` / `reset_at` / `asset_id` / `is_set_member_name` 等合法列）：
 *    - `/_is_null$/`
 *    - `/^explicit_null_mask$/`
 *    - `/^null_fields$/`
 *    - `/_set$/`
 *    - `/^indexes_state$/`
 * 2. 检查范围：
 *    - TypeScript `TSPropertySignature` 静态属性键（标识符或字符串字面量，覆盖 `*OceanBaseRow` 等行类型定义）；
 *    - 含 `CREATE TABLE` 的字符串字面量 / 模板字符串（包括含 `${tableName}` 插值的模板字面量，保留 1:1 源码行列位置）：
 *      仅提取顶层逗号分隔子句的首个标识符（跳过 SQL 行/块注释、引号字面量及其转义引号，以及未加引号的表级约束/索引关键字
 *      `PRIMARY` / `UNIQUE` / `KEY` / `INDEX` / `FULLTEXT` / `SPATIAL` / `CONSTRAINT` / `FOREIGN` / `CHECK`），
 *      不误报 `COMMENT '...'`、`DEFAULT CHARSET=...` 或索引名。
 * 3. 白名单棘轮：存量 13 个文件通过 `eslint.config.mjs` 的 `ignores` 引用
 *    `packages/dal/oceanbaseNullSentinelAllowlist.mjs`（只缩不扩）；新文件或移出白名单的文件立即报错。
 *    `scripts/eslint/diff.mjs` 进一步对比基线与当前白名单：拒绝任何新增/回加（含重复与非静态写法），
 *    并对从白名单移出的文件按整文件执行本规则（不受 changed-lines 过滤影响）。
 *
 * 明确不支持：
 * - 文件级白名单生效期间，若在已列入白名单的存量文件中追加新哨兵列，需由 PR 审查与后续 CS-1~CS-7 清理兜底；
 * - 共享聚合文件 `oceanbase/migrations/registry.ts`（无法按域逐个收缩白名单），须与 `table.ts` 同步精简
 *   （`schema-drift-guard` 保障表名/DDL 合规与建表幂等，列级一致性当前由 PR 审查与实库对账保障）；
 * - 动态拼接或运行时插值生成的 DDL 列名（`oceanbase.md` §3.4 本已要求 `table.ts` 使用静态字面量 DDL）。
 */

const OB_NULL_SENTINEL_COLUMN_PATTERNS = Object.freeze([
  /_is_null$/,
  /^explicit_null_mask$/,
  /^null_fields$/,
  /_set$/,
  /^indexes_state$/
]);

const SQL_TABLE_CONSTRAINT_KEYWORDS = new Set([
  'PRIMARY',
  'UNIQUE',
  'KEY',
  'INDEX',
  'FULLTEXT',
  'SPATIAL',
  'CONSTRAINT',
  'FOREIGN',
  'CHECK'
]);

const SQL_ESCAPED_WS_CHARS = 'nrt';
const SQL_WS_SOURCE = `(?:\\s|\\\\[${SQL_ESCAPED_WS_CHARS}])`;
// 与列扫描共用空白判定（含单/双引号 JS 字符串中的转义空白 `\n` / `\r` / `\t`）。
const CREATE_TABLE_RE = new RegExp(
  `(?:\\b|(?<=\\\\[${SQL_ESCAPED_WS_CHARS}]))CREATE${SQL_WS_SOURCE}+(?:TEMPORARY${SQL_WS_SOURCE}+)?TABLE\\b`,
  'gi'
);
const RAW_WS_RE = /\s/;
const IDENT_CHAR_RE = /[A-Za-z0-9_]/;
const IDENT_START_RE = /[A-Za-z_]/;

/**
 * @param {string} columnName
 * @returns {RegExp | null}
 */
const matchSentinelPattern = (columnName) => {
  for (const pattern of OB_NULL_SENTINEL_COLUMN_PATTERNS) {
    if (pattern.test(columnName)) return pattern;
  }
  return null;
};

/**
 * 为单份 DDL 文本创建共享扫描器，避免在各 helper 间重复透传 `text` 与边界参数。
 *
 * @param {string} text
 */
const createSqlScanner = (text) => {
  /**
   * 跳过 SQL 空白、JS 转义空白（如单引号字符串中的 `\n` / `\r` / `\t`）及 SQL 注释（`-- ...`、`# ...`、`/* ... *\/`）。
   *
   * @param {number} index
   * @param {number} [end]
   * @returns {number}
   */
  const skipTrivia = (index, end = text.length) => {
    let i = index;
    while (i < end) {
      const ch = text[i];
      if (RAW_WS_RE.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < end && SQL_ESCAPED_WS_CHARS.includes(text[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === '-' && i + 1 < end && text[i + 1] === '-') {
        i += 2;
        while (i < end && text[i] !== '\n') {
          if (text[i] === '\\' && i + 1 < end && text[i + 1] === 'n') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '#') {
        i += 1;
        while (i < end && text[i] !== '\n') {
          if (text[i] === '\\' && i + 1 < end && text[i + 1] === 'n') {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch === '/' && i + 1 < end && text[i + 1] === '*') {
        const closeIdx = text.indexOf('*/', i + 2);
        i = closeIdx === -1 ? end : closeIdx + 2;
        continue;
      }
      break;
    }
    return i;
  };

  /**
   * 跳过引号包裹的 SQL 字面量或标识符，严格按开头界定符是否带 JS 反斜杠转义配对闭合，
   * 避免模板字面量中的 MySQL `COMMENT 'it\'s ok'` 被提前闭合导致整表漏检。
   *
   * @param {{ start: number; end: number; quote: string }} params
   * @returns {number}
   */
  const skipQuotedSegment = ({ start, end, quote }) => {
    const isEscapedDelim = text[start] === '\\' && start + 1 < end && text[start + 1] === quote;
    let i = start + (isEscapedDelim ? 2 : 1);
    while (i < end) {
      if (text[i] === '\\' && i + 1 < end) {
        if (isEscapedDelim && text[i + 1] === quote) {
          // 单/双引号 JS 字符串中 SQL 双写转义引号呈 `\'it\'\'s\'`，不可误判为结束符。
          if (quote !== '`' && i + 3 < end && text[i + 2] === '\\' && text[i + 3] === quote) {
            i += 4;
            continue;
          }
          return i + 2;
        }
        i += 2;
        continue;
      }
      if (text[i] === quote) {
        if (quote !== '`' && i + 1 < end && text[i + 1] === quote) {
          i += 2;
          continue;
        }
        return i + 1;
      }
      i += 1;
    }
    return end;
  };

  /**
   * 若当前位置为引号或 JS 转义引号开头，则跳过整个引号段；否则原样返回 `index`。
   *
   * @param {number} index
   * @param {number} [end]
   * @returns {number}
   */
  const trySkipQuoted = (index, end = text.length) => {
    const ch = text[index];
    if (ch === "'" || ch === '"' || ch === '`') {
      return skipQuotedSegment({ start: index, end, quote: ch });
    }
    if (
      ch === '\\' &&
      index + 1 < end &&
      (text[index + 1] === '`' || text[index + 1] === "'" || text[index + 1] === '"')
    ) {
      return skipQuotedSegment({ start: index, end, quote: text[index + 1] });
    }
    return index;
  };

  /**
   * 从当前偏移量起读取首个 SQL 标识符（支持 `` `col` ``、`` \`col\` `` 与未加引号形式）。
   *
   * @param {number} start
   * @param {number} [end]
   * @returns {{ name: string; start: number; end: number; quoted: boolean } | null}
   */
  const readLeadingIdentifier = (start, end = text.length) => {
    const i = skipTrivia(start, end);
    if (i >= end) return null;

    const isEscapedBacktick = text[i] === '\\' && i + 1 < end && text[i + 1] === '`';
    const isRawBacktick = text[i] === '`';
    if (isEscapedBacktick || isRawBacktick) {
      const nameStart = i + (isEscapedBacktick ? 2 : 1);
      let cursor = nameStart;
      while (cursor < end) {
        if (text[cursor] === '\\' && cursor + 1 < end && text[cursor + 1] === '`') {
          const name = text.slice(nameStart, cursor);
          return name.length > 0 ? { name, start: nameStart, end: cursor, quoted: true } : null;
        }
        if (text[cursor] === '`') {
          const name = text.slice(nameStart, cursor);
          return name.length > 0 ? { name, start: nameStart, end: cursor, quoted: true } : null;
        }
        cursor += 1;
      }
      return null;
    }

    if (!IDENT_START_RE.test(text[i])) return null;
    let cursor = i + 1;
    while (cursor < end && IDENT_CHAR_RE.test(text[cursor])) {
      cursor += 1;
    }
    return { name: text.slice(i, cursor), start: i, end: cursor, quoted: false };
  };

  /**
   * 查找自 `openParenIdx` 起的配对 `)` 索引（忽略注释及引号内容）。
   *
   * @param {number} openParenIdx
   * @returns {number}
   */
  const findMatchingCloseParen = (openParenIdx) => {
    let depth = 0;
    let i = openParenIdx;
    while (i < text.length) {
      const nextTrivia = skipTrivia(i);
      if (nextTrivia !== i) {
        i = nextTrivia;
        continue;
      }
      const nextQuote = trySkipQuoted(i);
      if (nextQuote !== i) {
        i = nextQuote;
        continue;
      }
      const ch = text[i];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) return i;
      }
      i += 1;
    }
    return -1;
  };

  return { skipTrivia, trySkipQuoted, readLeadingIdentifier, findMatchingCloseParen };
};

/**
 * 解析 DDL 字符串中所有 `CREATE TABLE (...)` 顶层列定义及其在 `text` 内的起止偏移量。
 *
 * @param {string} text
 * @returns {Array<{ name: string; start: number; end: number }>}
 */
const extractCreateTableColumns = (text) => {
  /** @type {Array<{ name: string; start: number; end: number }>} */
  const columns = [];
  const scanner = createSqlScanner(text);
  CREATE_TABLE_RE.lastIndex = 0;

  let match;
  while ((match = CREATE_TABLE_RE.exec(text)) !== null) {
    let cursor = match.index + match[0].length;
    let openParenIdx = -1;
    while (cursor < text.length) {
      const nextTrivia = scanner.skipTrivia(cursor);
      if (nextTrivia !== cursor) {
        cursor = nextTrivia;
        continue;
      }
      const nextQuote = scanner.trySkipQuoted(cursor);
      if (nextQuote !== cursor) {
        cursor = nextQuote;
        continue;
      }
      const ch = text[cursor];
      if (ch === ';') {
        break;
      }
      if (ch === '(') {
        openParenIdx = cursor;
        break;
      }
      cursor += 1;
    }

    if (openParenIdx === -1) continue;
    const closeParenIdx = scanner.findMatchingCloseParen(openParenIdx);
    if (closeParenIdx === -1) continue;

    // 按括号深度 0 的逗号切分表体子句，仅取每段首部列名。
    let clauseStart = openParenIdx + 1;
    let depth = 0;
    let i = openParenIdx + 1;

    const flushClause = (clauseEnd) => {
      const ident = scanner.readLeadingIdentifier(clauseStart, clauseEnd);
      if (!ident) return;
      if (!ident.quoted && SQL_TABLE_CONSTRAINT_KEYWORDS.has(ident.name.toUpperCase())) return;
      columns.push({ name: ident.name, start: ident.start, end: ident.end });
    };

    while (i < closeParenIdx) {
      const nextTrivia = scanner.skipTrivia(i, closeParenIdx);
      if (nextTrivia !== i) {
        i = nextTrivia;
        continue;
      }
      const nextQuote = scanner.trySkipQuoted(i, closeParenIdx);
      if (nextQuote !== i) {
        i = nextQuote;
        continue;
      }
      const ch = text[i];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')' && depth > 0) {
        depth -= 1;
      } else if (ch === ',' && depth === 0) {
        flushClause(i);
        clauseStart = i + 1;
      }
      i += 1;
    }
    flushClause(closeParenIdx);
    CREATE_TABLE_RE.lastIndex = closeParenIdx + 1;
  }

  return columns;
};

/**
 * 构造与 `sourceCode.text` 1:1 字符偏移对齐的 DDL 待扫描文本；
 * 模板插值 `${...}` 会被等长占位符屏蔽，避免 JS 表达式内的括号/逗号干扰 SQL 深度跟踪。
 *
 * @param {any} node
 * @param {string} sourceText
 * @returns {{ rawText: string; baseIndex: number } | null}
 */
const buildAlignedDdlText = (node, sourceText) => {
  if (!node?.range) return null;
  const baseIndex = node.range[0] + 1;
  const endIndex = node.range[1] - 1;
  if (endIndex <= baseIndex) return null;

  let rawText = sourceText.slice(baseIndex, endIndex);
  if (!CREATE_TABLE_RE.test(rawText)) return null;
  CREATE_TABLE_RE.lastIndex = 0;

  if (node.type === 'TemplateLiteral' && node.expressions.length > 0) {
    const chars = rawText.split('');
    for (let i = 0; i < node.expressions.length; i += 1) {
      const exprStart = node.quasis[i].range[1] - baseIndex - 2;
      const exprEnd = node.quasis[i + 1].range[0] - baseIndex + 1;
      for (let pos = Math.max(0, exprStart); pos < Math.min(chars.length, exprEnd); pos += 1) {
        chars[pos] = chars[pos] === '\n' ? '\n' : 'x';
      }
    }
    rawText = chars.join('');
  }

  return { rawText, baseIndex };
};

/** @type {import('eslint').Rule.RuleModule} */
export const noObNullSentinelColumnsRule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow adding three-state null sentinel columns in OceanBase oceanbase/table.ts DDL and row types'
    },
    schema: [],
    messages: {
      forbiddenSentinelColumn:
        '禁止在 OceanBase table.ts 中新增三态哨兵列 "{{name}}"（命中 {{pattern}}）。全新私有化部署采用方案 A 存储/读侧两态（SQL NULL 统一表示缺失与空值），请勿引入哨兵列或扩大 packages/dal/oceanbaseNullSentinelAllowlist.mjs。'
    }
  },
  create(context) {
    const sourceCode = context.sourceCode ?? context.getSourceCode();

    /**
     * @param {string} name
     * @param {any} loc
     */
    const reportIfSentinel = (name, loc) => {
      const matched = matchSentinelPattern(name);
      if (!matched) return;
      context.report({
        loc,
        messageId: 'forbiddenSentinelColumn',
        data: { name, pattern: matched.toString() }
      });
    };

    /** @param {any} node */
    const checkDdlNode = (node) => {
      const aligned = buildAlignedDdlText(node, sourceCode.text);
      if (!aligned) return;

      const columns = extractCreateTableColumns(aligned.rawText);
      for (const col of columns) {
        const matched = matchSentinelPattern(col.name);
        if (!matched) continue;
        context.report({
          loc: {
            start: sourceCode.getLocFromIndex(aligned.baseIndex + col.start),
            end: sourceCode.getLocFromIndex(aligned.baseIndex + col.end)
          },
          messageId: 'forbiddenSentinelColumn',
          data: { name: col.name, pattern: matched.toString() }
        });
      }
    };

    return {
      TSPropertySignature(node) {
        if (node.computed) return;
        const key = node.key;
        if (key?.type === 'Identifier') {
          reportIfSentinel(key.name, key.loc);
        } else if (key?.type === 'Literal' && typeof key.value === 'string') {
          reportIfSentinel(key.value, key.loc);
        }
      },
      Literal(node) {
        if (typeof node.value === 'string') {
          checkDdlNode(node);
        }
      },
      TemplateLiteral(node) {
        checkDdlNode(node);
      }
    };
  }
};
