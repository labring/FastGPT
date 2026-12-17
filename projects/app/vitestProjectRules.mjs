export const APP_UNIT_TEST_INCLUDES = [
  'test/**/*.unit.test.ts',
  'test/components/**/*.test.ts',
  'test/pageComponents/**/*.test.ts',
  'test/web/**/*.test.ts',
  'test/global/**/*.test.ts',
  'test/middleware/**/*.test.ts',
  'test/public/**/*.test.ts',
  'test/scripts/**/*.test.ts',
  'test/env.test.ts'
];

export const APP_UNIT_TEST_DB_EXCEPTIONS = [
  'test/pageComponents/admin/settings/subPlansPreservation.test.ts',
  'test/web/common/system/useSystemStore.test.ts'
];

const globToRegExp = (pattern) => {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '@@GLOBSTAR_DIR@@')
    .replace(/\*\*/g, '@@GLOBSTAR@@')
    .replace(/\*/g, '[^/]*')
    .replace(/@@GLOBSTAR_DIR@@/g, '(?:.*/)?')
    .replace(/@@GLOBSTAR@@/g, '.*');
  return new RegExp(`^${escaped}$`);
};

const includeRegexes = APP_UNIT_TEST_INCLUDES.map(globToRegExp);
const exceptionRegexes = APP_UNIT_TEST_DB_EXCEPTIONS.map(globToRegExp);

/**
 * 与 `projects/app/vitest.config.ts` 的 `unit` project 判定完全一致（保留在 `projects/app/` 内兼容独立 Docker 构建上下文）：
 * 先排除 DB 例外（优先级高于 `*.unit.test.ts` 与目录匹配），再命中零库白名单。
 *
 * @param {string} relativeTestPath
 * @returns {boolean}
 */
export const isAppZeroDbUnitTest = (relativeTestPath) => {
  if (exceptionRegexes.some((regex) => regex.test(relativeTestPath))) {
    return false;
  }
  return includeRegexes.some((regex) => regex.test(relativeTestPath));
};
