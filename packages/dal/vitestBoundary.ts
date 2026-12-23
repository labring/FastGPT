import { fileURLToPath } from 'node:url';
import { isBlockedPrivateDalRepoImport, PRIVATE_DAL_REPO_ALIAS_RE } from './privateBoundary.mjs';

const BLOCKED_PRIVATE_DAL_REPO_PREFIX = '\0blocked-private-dal-repo:';
const DAL_TESTING_ENTRY_PATH = fileURLToPath(new URL('./testing/index.ts', import.meta.url));

/**
 * 共享 Vitest / Vite 插件：阻断通过 `@fastgpt`、`@` 别名或相对路径绕过
 * DAL 仓储边界直接引用私有 `mongo/*` 或 `oceanbase/*` 实现，并保持旧测试入口
 * `@fastgpt/dal/db/testing` 向 `@fastgpt/dal/testing` 的平滑别名兼容。
 *
 * 位于 `packages/dal/` 内以兼容独立 App Docker 构建上下文。
 */
export const blockPrivateDalRepoImports = () => ({
  name: 'fastgpt-block-private-dal-repo-imports',
  enforce: 'pre' as const,
  config: () => ({
    resolve: {
      alias: [
        {
          // Vite 内置 alias 插件早于 prePlugins 执行，需先重映射到私有标记前缀再于 resolveId 报错。
          find: PRIVATE_DAL_REPO_ALIAS_RE,
          replacement: `${BLOCKED_PRIVATE_DAL_REPO_PREFIX}$&`
        },
        {
          // 兼容尚未迁移至 `@fastgpt/dal/testing` 的下游与 Pro 测试文件（优先于工作区 `@fastgpt -> packages/` 映射）。
          find: /^@fastgpt\/dal\/db\/testing$/,
          replacement: DAL_TESTING_ENTRY_PATH
        }
      ]
    }
  }),
  resolveId: (source: string, importer?: string) => {
    // 放行 Vitest / V8 Coverage 通过虚拟入口（undefined 或 <root>/index.html）对仓库内绝对路径文件的重映射解析，
    // 避免 coverage 误报数百条 RollupError 并丢失私有实现文件覆盖率。
    const isSyntheticEntryImporter = importer === undefined || importer.endsWith('/index.html');
    if (
      isSyntheticEntryImporter &&
      !source.startsWith(BLOCKED_PRIVATE_DAL_REPO_PREFIX) &&
      (source.startsWith('/') || source.startsWith('file://'))
    ) {
      return null;
    }

    const blockedSpecifier = source.startsWith(BLOCKED_PRIVATE_DAL_REPO_PREFIX)
      ? source.slice(BLOCKED_PRIVATE_DAL_REPO_PREFIX.length)
      : isBlockedPrivateDalRepoImport({ source, importer })
        ? source
        : undefined;

    if (blockedSpecifier !== undefined) {
      throw new Error(
        `Blocked private DAL repository import "${blockedSpecifier}". ` +
          'Import the public repo token (".../repo") or contract types (".../repo.type") instead.'
      );
    }

    return null;
  }
});
