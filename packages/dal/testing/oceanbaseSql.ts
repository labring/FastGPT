const CREATE_TABLE_IF_NOT_EXISTS_RE =
  /\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:(?:`[^`]+`|[A-Za-z_][A-Za-z0-9_$]*)\s*\.\s*)?(?:`([^`]+)`|([A-Za-z_][A-Za-z0-9_$]*))/gi;
const SQL_COMMENT_OR_QUOTED_RE =
  /'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`(?:[^`]|``)*`|\/\*[\s\S]*?\*\/|--[^\n]*/g;

/**
 * 剥离 SQL 注释与单/双引号字符串字面量（保留反引号标识符），
 * 避免注释或字面量中的关键字干扰 DDL/DML 表名识别。
 */
export const stripOceanBaseSqlCommentsAndStrings = (sqlText: string): string =>
  sqlText.replace(SQL_COMMENT_OR_QUOTED_RE, (segment) => (segment.startsWith('`') ? segment : ' '));

/**
 * 从 SQL 文本（忽略注释与字符串字面量）提取所有 `CREATE TABLE IF NOT EXISTS` 的物理表名。
 * 供 `schemaGuard` 注册表守卫与 `createOceanBaseTestSuite` 惰性建表共用，确保表名集合完全一致。
 */
export const parseOceanBaseCreateTableNames = (sqlText: string): string[] => {
  const sanitized = stripOceanBaseSqlCommentsAndStrings(sqlText);
  const tableNames: string[] = [];
  for (const match of sanitized.matchAll(CREATE_TABLE_IF_NOT_EXISTS_RE)) {
    const tableName = match[1] ?? match[2];
    if (tableName !== undefined && tableName.length > 0) {
      tableNames.push(tableName);
    }
  }
  return tableNames;
};
