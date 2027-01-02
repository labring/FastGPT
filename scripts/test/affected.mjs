import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLANNER_SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLANNER_REPO_ROOT = path.resolve(PLANNER_SCRIPT_DIR, '../..');
const ADMIN_UNIT_TESTS_FILE = 'pro/admin/vitestUnitTests.json';

/**
 * 按需加载包内 L0 零库分组规则：
 * 完整仓库与包含规则文件的稀疏检出均直接复用单一事实源；
 * 仅检出 `scripts/test` 的历史稀疏工作流（例如旧 PR 的 Pro CI）缺文件时保守退化为空白名单（按需启 Mongo），
 * 避免规划器因 `ERR_MODULE_NOT_FOUND` 启动失败。
 */
const loadZeroDbRuleModule = async ({ relativePath, includesKey, exceptionsKey }) => {
  const fullPath = path.join(PLANNER_REPO_ROOT, relativePath);
  if (!existsSync(fullPath)) {
    return { includes: [], exceptions: [] };
  }
  const mod = await import(pathToFileURL(fullPath).href);
  return {
    includes: Array.isArray(mod[includesKey]) ? mod[includesKey] : [],
    exceptions: Array.isArray(mod[exceptionsKey]) ? mod[exceptionsKey] : []
  };
};

const [SERVICE_ZERO_DB_RULE_LISTS, APP_ZERO_DB_RULE_LISTS] = await Promise.all([
  loadZeroDbRuleModule({
    relativePath: 'packages/service/vitestProjectRules.mjs',
    includesKey: 'SERVICE_UNIT_TEST_INCLUDES',
    exceptionsKey: 'SERVICE_UNIT_TEST_DB_EXCEPTIONS'
  }),
  loadZeroDbRuleModule({
    relativePath: 'projects/app/vitestProjectRules.mjs',
    includesKey: 'APP_UNIT_TEST_INCLUDES',
    exceptionsKey: 'APP_UNIT_TEST_DB_EXCEPTIONS'
  })
]);

export const DEFAULT_FULL_PROBABILITY = 0.05;
// app 单测已超 790 文件，过低的绝对文件阈值（原 200）会使仅命中 26% 的普通 PR 被迫退化为全量回归；
// 提高至 450 并保留 50% 比例上限，避免无效扇出退化。
export const DEFAULT_MAX_INCREMENTAL_FILES = 450;
export const DEFAULT_MAX_INCREMENTAL_RATIO = 0.5;
export const DEFAULT_MIN_TESTS_FOR_RATIO_UPGRADE = 10;

const FULL_CI_SHARD_COUNTS = {
  service: 3,
  app: 3,
  admin: 2
};
const APP_TESTS_PER_SHARD = 150;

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

const compileZeroDbRules = ({ includes, exceptions }) => ({
  includeRegexes: includes.map(globToRegExp),
  exceptionRegexes: exceptions.map(globToRegExp)
});

const ZERO_DB_PROJECT_RULES = {
  app: compileZeroDbRules(APP_ZERO_DB_RULE_LISTS),
  service: compileZeroDbRules(SERVICE_ZERO_DB_RULE_LISTS)
};

/**
 * 判定 App / Service 测试文件（相对 workspace 目录 POSIX 路径）是否属于零数据库 `unit` project。
 * 复用 `projects/app/vitestProjectRules.mjs` 与 `packages/service/vitestProjectRules.mjs` 的分组列表，
 * 先排除 DB 例外（优先级高于 `*.unit.test.ts` 与目录匹配），再命中零库白名单。
 */
export const isZeroDbUnitTest = (scope, relativeTestPath) => {
  const rules = ZERO_DB_PROJECT_RULES[scope];
  if (!rules) return false;
  if (rules.exceptionRegexes.some((regex) => regex.test(relativeTestPath))) {
    return false;
  }
  return rules.includeRegexes.some((regex) => regex.test(relativeTestPath));
};

const IGNORED_DIRS = new Set([
  'node_modules',
  '.next',
  'dist',
  'coverage',
  '.turbo',
  '.git',
  '.tsc-out'
]);

/**
 * 仅按精确仓库相对路径排除 worker 构建产物目录，
 * 避免误剪枝 `packages/service/worker` 与 `packages/service/test/worker` 业务源码与单测。
 */
const IGNORED_REL_PATHS = new Set(['projects/app/worker', 'pro/admin/worker']);

const INDEXED_SOURCE_EXT_RE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx|json)$/;
const PARSEABLE_CODE_EXT_RE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/;
const TEST_FILE_RE = /\.test\.tsx?$/;

/**
 * 仓库内纳入差量测试规划的 Scope 注册表。
 * `coverageDirs` 与各 workspace 的 `vitest.config.ts` 中 `coverage.include` 保持对齐，
 * 确保增量模式只统计原本纳入覆盖率口径的变更源码文件。
 */
export const SCOPE_CONFIGS = {
  global: {
    dir: 'packages/global',
    outputKey: 'global',
    packageName: '@fastgpt/global',
    configFile: 'vitest.config.ts',
    testDir: 'packages/global/test',
    setupEntries: ['test/vitestWorkers.ts'],
    coverageDirs: [
      'packages/global/common',
      'packages/global/core',
      'packages/global/support',
      'packages/global/openapi'
    ],
    needsMongo: false,
    downstream: ['dal', 'service', 'web', 'app', 'workflow-core', 'cli', 'admin']
  },
  dal: {
    dir: 'packages/dal',
    outputKey: 'dal',
    packageName: '@fastgpt/dal',
    configFile: 'vitest.config.ts',
    testDir: 'packages/dal/test',
    setupEntries: ['packages/dal/test/global-setup.ts', 'packages/dal/vitestBoundary.ts', 'test/vitestWorkers.ts'],
    coverageDirs: ['packages/dal/redis', 'packages/dal/db'],
    needsMongo: true,
    downstream: ['service', 'app', 'admin']
  },
  service: {
    dir: 'packages/service',
    outputKey: 'service',
    packageName: '@fastgpt/service',
    configFile: 'vitest.config.ts',
    testDir: 'packages/service/test',
    excludeTestPrefixes: ['packages/service/test/integrations/'],
    setupEntries: [
      'test/setup.ts',
      'test/setup.unit.ts',
      'test/globalSetup.ts',
      'test/vitestWorkers.ts',
      'packages/dal/vitestBoundary.ts',
      'packages/service/vitestProjectRules.mjs'
    ],
    coverageDirs: [
      'packages/service/common',
      'packages/service/core',
      'packages/service/support',
      'packages/service/worker'
    ],
    needsMongo: true,
    downstream: ['app', 'admin']
  },
  web: {
    dir: 'packages/web',
    outputKey: 'web',
    packageName: '@fastgpt/web',
    configFile: 'vitest.config.ts',
    testDir: 'packages/web/test',
    setupEntries: ['test/vitestWorkers.ts'],
    coverageDirs: ['packages/web/i18n'],
    needsMongo: false,
    downstream: ['app', 'admin']
  },
  'workflow-core': {
    dir: 'packages/workflow-core',
    outputKey: 'workflow_core',
    packageName: '@fastgpt/workflow-core',
    configFile: 'vitest.config.ts',
    testDir: 'packages/workflow-core/test',
    setupEntries: ['test/vitestWorkers.ts'],
    coverageDirs: ['packages/workflow-core/src'],
    needsMongo: false,
    downstream: ['app', 'cli', 'admin']
  },
  app: {
    dir: 'projects/app',
    outputKey: 'app',
    packageName: '@fastgpt/app',
    configFile: 'vitest.config.ts',
    testDir: 'projects/app/test',
    setupEntries: [
      'test/setup.ts',
      'test/setup.unit.ts',
      'test/globalSetup.ts',
      'packages/dal/vitestBoundary.ts',
      'projects/app/vitestProjectRules.mjs'
    ],
    coverageDirs: ['projects/app/src'],
    needsMongo: true,
    downstream: []
  },
  cli: {
    dir: 'cli',
    outputKey: 'cli',
    packageName: '@fastgpt/cli',
    configFile: 'vitest.config.ts',
    testDir: 'cli/test',
    setupEntries: ['test/vitestWorkers.ts'],
    coverageDirs: ['cli/src'],
    needsMongo: false,
    downstream: ['app', 'admin']
  },
  admin: {
    dir: 'pro/admin',
    outputKey: 'admin',
    packageName: '@fastgpt/admin',
    configFile: 'vitest.config.ts',
    testDir: 'pro/admin/test',
    setupEntries: [
      'pro/admin/test/support/polyfills.ts',
      'pro/admin/test/support/setup.ts',
      'pro/admin/test/support/globalSetup.ts',
      'test/setup.unit.ts',
      ADMIN_UNIT_TESTS_FILE,
      'packages/dal/vitestBoundary.ts'
    ],
    coverageDirs: ['pro/admin/src'],
    needsMongo: true,
    optional: true,
    downstream: []
  }
};

export const MAIN_CI_SCOPES = ['global', 'dal', 'service', 'web', 'app', 'workflow-core', 'cli'];

const INDEX_ROOTS = [
  'packages/global',
  'packages/dal',
  'packages/service',
  'packages/web',
  'packages/workflow-core',
  'projects/app',
  'cli',
  'sdk',
  'test',
  'scripts/test'
];

const PRO_INDEX_ROOTS = ['pro/admin'];

const toPosixPath = (filePath) => filePath.replaceAll('\\', '/').replace(/^\.\//, '');

const matchesPrefix = (filePath, prefix) =>
  filePath === prefix || filePath.startsWith(`${prefix}/`);

const matchesAnyPrefix = (filePath, prefixes) =>
  prefixes.some((prefix) => matchesPrefix(filePath, prefix));

/**
 * 改动这些仓库级基础设施文件时，安全升级为全仓全量测试。
 */
const GLOBAL_FULL_PREFIXES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'turbo.json',
  'tsconfig.json',
  'vitest.config.mts',
  '.npmrc',
  'scripts/test'
];

const MAIN_WORKFLOW_FULL_FILES = new Set([
  '.forgejo/scripts/setup-test-mongo.sh',
  '.github/workflows/test-fastgpt.yaml',
  '.forgejo/workflows/test-fastgpt.yaml'
]);

const PRO_WORKFLOW_FULL_FILES = new Set(['.github/workflows/test-fastgpt-pro.yaml', '.gitmodules']);

/**
 * 判断文件是否属于测试基础设施基座（setup / mocks / harness / boundary 插件）。
 * 从各 scope 实际挂载的 `setupEntries` 出发，在测试基座域内递归追踪全部静态传递依赖，
 * 并包含 `setupEntries` 直接调用的 1-hop 引导模块，自动覆盖如 `test/utils/env.ts`、`privateBoundary.mjs` 等依赖。
 */
const isSetupHarnessFile = (filePath) =>
  matchesPrefix(filePath, 'test') ||
  matchesPrefix(filePath, 'pro/admin/test/support') ||
  filePath === 'packages/dal/test/global-setup.ts' ||
  filePath === 'packages/dal/vitestBoundary.ts' ||
  filePath === 'packages/dal/privateBoundary.mjs' ||
  filePath === 'packages/dal/contractPurity.mjs' ||
  filePath === 'packages/dal/db/testing.ts' ||
  matchesPrefix(filePath, 'packages/dal/db/testing') ||
  matchesPrefix(filePath, 'packages/dal/testing');

const PREVIEW_WORKFLOWS = [
  '.github/workflows/preview-fastgpt-build.yml',
  '.github/workflows/preview-fastgpt-push.yml',
  '.github/workflows/preview-pro.yml',
  '.github/workflows/test-fastgpt.yaml',
  '.forgejo/workflows/test-fastgpt.yaml'
];

/**
 * 显式声明通过 `fs.readFile*` / `readdir*` 扫描源码或静态资产的非 import 依赖测试。
 * 与 `test/scripts/affected.test.ts` 的自检联动，避免新增架构守卫测试时静默漏测。
 */
export const IMPLICIT_DEPENDENCY_RULES = [
  {
    id: 'preview-workflows',
    tests: ['test/scripts/preview.test.ts'],
    match: (file) => PREVIEW_WORKFLOWS.includes(file)
  },
  {
    id: 'dal-schema-drift-guard',
    tests: ['packages/dal/test/db/schema-drift-guard.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/dal/db/repos')
  },
  {
    id: 'pro-dal-schema-drift-guard',
    tests: ['pro/admin/test/dal/db/schema-drift-guard.test.ts'],
    match: (file) => matchesPrefix(file, 'pro/admin/src')
  },
  {
    id: 'dal-package-exports',
    tests: ['packages/dal/test/db/package-exports.test.ts'],
    match: (file) =>
      file === 'packages/dal/package.json' ||
      file === 'packages/service/package.json' ||
      file === 'packages/dal/vitestBoundary.ts' ||
      file === 'packages/dal/privateBoundary.mjs' ||
      file === 'packages/dal/contractPurity.mjs' ||
      file === 'eslint.config.mjs' ||
      matchesPrefix(file, 'scripts/eslint') ||
      /(?:^|\/)vitest(?:\.[^/]+)?\.config\.[cm]?ts$/.test(file) ||
      (/\.tsx?$/.test(file) &&
        matchesAnyPrefix(file, [
          'packages/dal/db',
          'packages/service',
          'projects/app/src',
          'pro/admin/src'
        ]))
  },
  {
    id: 'global-i18n-boundary',
    tests: ['packages/global/test/common/i18n/boundary.test.ts'],
    match: (file) =>
      matchesPrefix(file, 'packages/global') &&
      !matchesPrefix(file, 'packages/global/test') &&
      /\.tsx?$/.test(file)
  },
  {
    id: 'global-openapi-sdk-contract',
    tests: ['packages/global/test/openapi/sdkContract.test.ts'],
    match: (file) =>
      matchesPrefix(file, 'packages/global/openapi') ||
      matchesPrefix(file, 'projects/app/src/pages/api')
  },
  {
    id: 'service-sandbox-architecture',
    tests: ['packages/service/test/core/ai/sandbox/architecture.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/service/core/ai/sandbox')
  },
  {
    id: 'service-agent-loop-boundary',
    tests: ['packages/service/test/core/ai/llm/agentLoop/boundary.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/service/core/ai/llm/agentLoop')
  },
  {
    id: 'service-workflow-agent-loop-core-boundary',
    tests: ['packages/service/test/core/workflow/dispatch/ai/agentLoopCore/boundary.test.ts'],
    match: (file) =>
      matchesPrefix(file, 'packages/service/core/workflow/dispatch/ai/agentLoopCore') ||
      matchesPrefix(file, 'packages/service/core/workflow/dispatch/ai/agent') ||
      matchesPrefix(file, 'packages/service/core/workflow/dispatch/ai/toolcall') ||
      matchesPrefix(file, 'packages/service/core/ai/llm/agentLoop/interface')
  },
  {
    id: 'service-axios-fixtures',
    tests: ['packages/service/test/common/api/axios.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/service/test/common/api/fixtures')
  },
  {
    id: 'service-readfile-fixtures',
    tests: ['packages/service/test/worker/readFile/integration.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/service/test/worker/readFile/fixtures')
  },
  {
    id: 'web-i18n-assets',
    testPrefixes: ['packages/web/test/i18n'],
    match: (file) =>
      matchesPrefix(file, 'packages/web/i18n') ||
      file === 'scripts/check-i18n-resource-loaders.mjs' ||
      file === 'scripts/generate-i18n-resource-loaders.mjs'
  },
  {
    id: 'app-admin-settings-field-metadata',
    tests: ['projects/app/test/pageComponents/admin/settings/fieldMetadata.test.ts'],
    match: (file) => matchesPrefix(file, 'projects/app/src/pageComponents/admin/settings')
  },
  {
    id: 'app-chat-name-overflow-hover',
    tests: ['projects/app/test/pageComponents/chat/appNameOverflowHover.test.ts'],
    match: (file) =>
      file === 'projects/app/src/pageComponents/chat/slider/index.tsx' ||
      file === 'projects/app/src/pageComponents/chat/slider/ChatSliderHeader.tsx' ||
      file === 'projects/app/src/pages/chat/share.tsx' ||
      matchesPrefix(file, 'packages/web/components/common/MyTooltip')
  },
  {
    id: 'app-chat-completions-history-fields',
    tests: ['projects/app/test/api/chat/completionsHistoryFields.test.ts'],
    match: (file) =>
      file === 'projects/app/src/pages/api/v1/chat/completions.ts' ||
      file === 'projects/app/src/pages/api/v2/chat/completions.ts'
  },
  {
    id: 'app-workflow-issue-view-i18n',
    tests: ['projects/app/test/web/core/workflow/issueView.test.ts'],
    match: (file) => matchesPrefix(file, 'packages/web/i18n')
  },
  {
    id: 'app-public-iframe',
    tests: ['projects/app/test/public/iframe.test.ts'],
    match: (file) => file === 'projects/app/public/js/iframe.js'
  },
  {
    id: 'cli-architecture-layering',
    tests: ['cli/test/architecture/layering.test.ts'],
    match: (file) => matchesPrefix(file, 'cli/src')
  },
  {
    id: 'pro-admin-workflow-builder-schema-runtime',
    tests: ['pro/admin/test/core/ai/workflowBuilder/schema-runtime.test.ts'],
    match: (file) => matchesPrefix(file, 'pro/admin/src/service/core/ai/workflowBuilder')
  },
  {
    id: 'pro-admin-workflow-builder-preview-tool',
    tests: ['pro/admin/test/core/ai/workflowBuilder/previewTool.test.ts'],
    match: (file) => file === 'pro/admin/src/service/core/ai/workflowBuilder/previewTool.ts'
  },
  {
    id: 'pro-admin-crawler-fixtures',
    tests: ['pro/admin/test/service/common/crawler/index.proxy.test.ts'],
    match: (file) => matchesPrefix(file, 'pro/admin/test/service/common/crawler/fixtures')
  },
  {
    id: 'scripts-test-typecheck',
    tests: ['test/scripts/typecheck.test.ts'],
    match: (file) => file === 'scripts/test/typecheck.mjs' || file === '.husky/pre-push'
  }
];

/**
 * 这些测试虽然引入了 `fs` 模块，但仅操作 `os.tmpdir()` 临时目录、spy/mock `fs`
 * 或通过常规静态 import 访问被测源码，不存在未声明的仓库源码隐式读取。
 */
export const KNOWN_SAFE_FS_TESTS = new Set([
  'cli/test/cli/auth-commands.test.ts',
  'cli/test/cli/chat-commands.test.ts',
  'cli/test/cli/dataset-commands.test.ts',
  'cli/test/cli/model-commands.test.ts',
  'cli/test/cli/workflow-commands.test.ts',
  'cli/test/domain/auth-resolver.test.ts',
  'cli/test/domain/session-client.test.ts',
  'cli/test/domain/workflow-local.test.ts',
  'cli/test/domain/workflow-sync.test.ts',
  'cli/test/infra/config-repository.test.ts',
  'cli/test/infra/http-and-renderer.test.ts',
  'cli/test/infra/json-input.test.ts',
  'cli/test/infra/secret-store.test.ts',
  'packages/service/test/common/file/multer.test.ts',
  'packages/service/test/common/file/utils.test.ts',
  'packages/service/test/common/geo/index.test.ts',
  'packages/service/test/common/string/textSplitter.test.ts',
  'packages/service/test/core/ai/model/test.test.ts',
  'packages/service/test/core/ai/sandbox/application/toolCall/shell.tool.test.ts',
  'packages/service/test/worker/utils.test.ts',
  'pro/admin/test/core/ai/workflowBuilder/handler.test.ts',
  'pro/admin/test/core/ai/workflowBuilder/plan.test.ts',
  'pro/admin/test/core/ai/workflowBuilder/task/storage.test.ts',
  'projects/app/test/api/core/dataset/synonym/fileMutation.multipart.unit.test.ts',
  'projects/app/test/api/core/plugin/admin/pkg/upload.test.ts',
  'projects/app/test/integration/resourceHierarchy.local.integration.test.ts',
  'packages/service/test/common/system/systemInstanceConfig/defaultConfig.test.ts',
  'test/eslint/noRawZodEnum.test.ts',
  'test/testRunner.test.ts',
  'test/scripts/affected.test.ts'
]);

/**
 * 规律化安全模式：主仓与 Pro 全部 `repo.contract.test.ts` 已清除 `fs.readFileSync` 正则守卫（由统一 ESLint AST 守卫接管）。
 */
export const KNOWN_SAFE_FS_TEST_PATTERNS = [];

const MAIN_FS_GUARD_SCAN_ROOTS = [
  'packages/global/test',
  'packages/dal/test',
  'packages/service/test',
  'packages/web/test',
  'packages/workflow-core/test',
  'projects/app/test',
  'cli/test',
  'test'
];

const PRO_FS_GUARD_SCAN_ROOTS = ['pro/admin/test'];

/**
 * 扫描测试目录中引入 `fs` 且读取文件/目录但尚未登记在 `IMPLICIT_DEPENDENCY_RULES`
 * 或 `KNOWN_SAFE_FS_TESTS` 的单测文件，防止差量规划静默漏测。
 *
 * @param {{
 *   repoRoot: string;
 *   includePro?: boolean;
 *   requirePro?: boolean;
 *   scanRoots?: string[];
 * }} params
 * @returns {string[]}
 */
export const findUnregisteredFsTests = ({
  repoRoot,
  includePro = false,
  requirePro = false,
  scanRoots
}) => {
  const registeredTests = new Set();
  /** @type {string[]} */
  const registeredPrefixes = [];

  for (const rule of IMPLICIT_DEPENDENCY_RULES) {
    for (const testFile of rule.tests ?? []) registeredTests.add(testFile);
    for (const prefix of rule.testPrefixes ?? []) registeredPrefixes.push(prefix);
  }

  const effectiveRoots = scanRoots ?? [
    ...MAIN_FS_GUARD_SCAN_ROOTS,
    ...(includePro || requirePro ? PRO_FS_GUARD_SCAN_ROOTS : [])
  ];

  if (requirePro) {
    for (const proRoot of PRO_FS_GUARD_SCAN_ROOTS) {
      if (!existsSync(path.join(repoRoot, proRoot))) {
        throw new Error(`Required Pro test directory not found: ${proRoot}`);
      }
    }
  }

  /** @type {string[]} */
  const unregistered = [];
  const walk = (absDir) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'fixtures') continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!TEST_FILE_RE.test(entry.name)) continue;

      const rel = toPosixPath(path.relative(repoRoot, full));
      if (
        KNOWN_SAFE_FS_TESTS.has(rel) ||
        KNOWN_SAFE_FS_TEST_PATTERNS.some((pattern) => pattern.test(rel)) ||
        registeredTests.has(rel) ||
        registeredPrefixes.some((prefix) => matchesPrefix(rel, prefix))
      ) {
        continue;
      }

      const content = readFileSync(full, 'utf8');
      const importsFs =
        /from\s+['"](?:node:)?fs(?:\/promises)?['"]|require\(\s*['"](?:node:)?fs/.test(content);
      const readsFiles = /\b(?:readFileSync|readFile|readdirSync|readdir)\s*\(/.test(content);

      if (importsFs && readsFiles) {
        unregistered.push(rel);
      }
    }
  };

  for (const rootRel of effectiveRoots) {
    walk(path.join(repoRoot, rootRel));
  }

  return unregistered.sort();
};

/**
 * 格式化未登记 `fs` 扫描单测的错误输出；当开启 `redactProPaths` 时仅汇报脱敏数量与本地排查命令，
 * 避免公开 CI 日志暴露私有 Pro 测试文件路径。
 *
 * @param {{ unregistered: string[]; redactProPaths?: boolean }} params
 * @returns {string}
 */
export const formatUnregisteredFsGuardError = ({ unregistered, redactProPaths = false }) => {
  const header =
    'Unregistered fs-reading test files found (register in IMPLICIT_DEPENDENCY_RULES or KNOWN_SAFE_FS_TESTS in scripts/test/affected.mjs):';

  if (!redactProPaths) {
    return `${header}\n${unregistered.map((file) => `- ${file}`).join('\n')}`;
  }

  const publicFiles = unregistered.filter((file) => !matchesPrefix(file, 'pro'));
  const proCount = unregistered.length - publicFiles.length;
  const lines = publicFiles.map((file) => `- ${file}`);
  if (proCount > 0) {
    lines.push(
      `- pro/** (${proCount} redacted Pro test file(s); run \`node ./scripts/test/affected.mjs --check-fs-guard --include-pro --require-pro\` locally to list paths)`
    );
  }

  return `${header}\n${lines.join('\n')}`;
};

const LINT_DIFF_CONFIG_PREFIXES = [
  'eslint.config.mjs',
  'lint-staged.config.mjs',
  'vitest.eslint.config.mts',
  'scripts/eslint',
  'packages/dal/privateBoundary.mjs',
  'packages/dal/contractPurity.mjs',
  'packages/dal/oceanbaseNullSentinelAllowlist.mjs',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  '.github/workflows/test-fastgpt.yaml',
  '.forgejo/workflows/test-fastgpt.yaml'
];

const TYPECHECK_APP_PREFIXES = [
  'projects/app',
  'packages',
  'sdk',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  '.npmrc',
  'turbo.json',
  '.github/workflows/test-fastgpt.yaml',
  '.forgejo/workflows/test-fastgpt.yaml'
];

/**
 * 与 `test-light` 中的差异检查对齐：判断文件是否纳入 PR Diff ESLint 检查范围。
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export const isLintableTsFile = (filePath) =>
  /\.(?:ts|tsx|mts|cts)$/i.test(filePath) && !matchesAnyPrefix(filePath, ['deploy', 'document']);

/**
 * 各 scope 独立于单测之外的静态门禁触发规则（typecheck / lint / build / smoke / schema-guard）。
 * 即使单测命中 0 个（如仅改动纯类型定义或 ESLint 配置），对应门禁仍会照常执行。
 */
const SCOPE_EXTRA_CHECK_RULES = {
  dal: (files) =>
    files.some((file) =>
      matchesAnyPrefix(file, [
        'packages/dal',
        'packages/global',
        'sdk/otel',
        'sdk/storage',
        'tsconfig.json'
      ])
    ),
  web: (files) =>
    files.some(
      (file) =>
        matchesAnyPrefix(file, ['packages/web/i18n', 'packages/global/common/i18n']) ||
        file === 'scripts/check-i18n-resource-loaders.mjs' ||
        file === 'scripts/generate-i18n-resource-loaders.mjs'
    ),
  'workflow-core': (files) =>
    files.some((file) =>
      matchesAnyPrefix(file, ['packages/workflow-core', 'packages/global', 'tsconfig.json'])
    ),
  cli: (files) =>
    files.some((file) =>
      matchesAnyPrefix(file, [
        'cli',
        'packages/workflow-core',
        'packages/global',
        'eslint.config.mjs',
        'tsconfig.json'
      ])
    ),
  admin: (files) =>
    files.some(
      (file) =>
        matchesAnyPrefix(file, ['packages/dal', 'pro/admin/src', 'scripts/eslint']) ||
        file === 'eslint.config.mjs' ||
        file === 'packages/service/package.json' ||
        (/\.tsx?$/.test(file) &&
          matchesAnyPrefix(file, ['packages/service', 'projects/app/src'])) ||
        /(?:^|\/)vitest(?:\.[^/]+)?\.config\.[cm]?ts$/.test(file)
    )
};

const PLANNER_GUARD_PREFIXES = [
  ...PREVIEW_WORKFLOWS,
  'scripts/test',
  'test/scripts',
  'test/testRunner.test.ts',
  'test/vitestWorkers.ts',
  'test/vitestWorkers.test.ts',
  'vitest.scripts.config.mts'
];

/**
 * 任何新增/修改单测或测试规划脚本的 PR 均须执行根脚本防漂移自检（`pnpm test:scripts`），
 * 防止新加入的 `fs` 扫描型守卫测试遗漏登记。
 *
 * @param {string[]} changedFiles
 * @returns {boolean}
 */
export const shouldRunPlannerGuard = (changedFiles) =>
  changedFiles.some(
    (file) => TEST_FILE_RE.test(file) || matchesAnyPrefix(file, PLANNER_GUARD_PREFIXES)
  );

/**
 * 轻量级 JS/TS 词法扫描器：跳过单行/多行注释及字符串字面量内部文本，
 * 避免测试 fixture 中的代码块字符串（如 markdown 示例里的 import）被误识别为真实依赖。
 *
 * @param {string} source
 * @returns {Array<{ type: 'id' | 'str' | 'punct'; value: string }>}
 */
const tokenizeCode = (source) => {
  const tokens = [];
  const length = source.length;
  let i = 0;

  const isIdentStart = (code) =>
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
  const isIdentPart = (code) => isIdentStart(code) || (code >= 48 && code <= 57);

  while (i < length) {
    const ch = source[i];
    const next = source[i + 1];

    // 跳过空白
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }

    // 跳过单行注释
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < length && source[i] !== '\n') i += 1;
      continue;
    }

    // 跳过多行注释
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    // 普通字符串字面量
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let value = '';
      i += 1;
      while (i < length && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < length) {
          value += source[i + 1];
          i += 2;
        } else {
          value += source[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ type: 'str', value });
      continue;
    }

    // 模板字符串：仅收集静态无插值模板为 str，含插值模板安全跳过（不把内容当作代码 token）
    if (ch === '`') {
      let value = '';
      let hasExpr = false;
      i += 1;
      while (i < length && source[i] !== '`') {
        if (source[i] === '\\' && i + 1 < length) {
          value += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          hasExpr = true;
          i += 2;
          let depth = 1;
          while (i < length && depth > 0) {
            if (source[i] === '\\') {
              i += 2;
              continue;
            }
            if (source[i] === '{') depth += 1;
            else if (source[i] === '}') depth -= 1;
            i += 1;
          }
          continue;
        }
        value += source[i];
        i += 1;
      }
      i += 1;
      if (!hasExpr) {
        tokens.push({ type: 'str', value });
      } else {
        tokens.push({ type: 'punct', value: '`' });
      }
      continue;
    }

    // 标识符 / 关键字
    const code = source.charCodeAt(i);
    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < length && isIdentPart(source.charCodeAt(i))) i += 1;
      tokens.push({ type: 'id', value: source.slice(start, i) });
      continue;
    }

    // 标点
    tokens.push({ type: 'punct', value: ch });
    i += 1;
  }

  return tokens;
};

const VI_MOCK_METHODS = new Set(['mock', 'doMock', 'unmock', 'importActual', 'importMock']);

/**
 * 从源码中提取所有静态/动态模块依赖与同目录静态资源引用。
 * 覆盖：import/export from、side-effect import、dynamic import()、require()、
 * require.resolve()、vi.mock/doMock/unmock/importActual/importMock() 及 new URL('./...', import.meta.url)。
 *
 * @param {string} source
 * @param {{ includeMocks?: boolean }} [options]
 * @returns {string[]}
 */
export const extractModuleSpecifiers = (source, { includeMocks = true } = {}) => {
  const tokens = tokenizeCode(source);
  const specifiers = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    // 1. import / export 语句
    if (
      tok.type === 'id' &&
      (tok.value === 'import' || tok.value === 'export') &&
      prev?.value !== '.'
    ) {
      // side-effect: import 'pkg'
      if (tok.value === 'import' && next?.type === 'str') {
        specifiers.add(next.value);
        continue;
      }

      // dynamic import('pkg')
      if (tok.value === 'import' && next?.value === '(' && tokens[i + 2]?.type === 'str') {
        specifiers.add(tokens[i + 2].value);
        continue;
      }

      // import ... from 'pkg' / export ... from 'pkg'
      if (next?.value !== '.') {
        let braceDepth = 0;
        for (let j = i + 1; j < Math.min(tokens.length, i + 200); j += 1) {
          const cur = tokens[j];
          if (cur.value === '{') {
            braceDepth += 1;
          } else if (cur.value === '}') {
            braceDepth = Math.max(0, braceDepth - 1);
          } else if (cur.value === ';' && braceDepth === 0) {
            break;
          } else if (
            braceDepth === 0 &&
            cur.type === 'id' &&
            cur.value === 'from' &&
            tokens[j + 1]?.type === 'str'
          ) {
            specifiers.add(tokens[j + 1].value);
            break;
          } else if (
            braceDepth === 0 &&
            cur.type === 'id' &&
            (cur.value === 'const' ||
              cur.value === 'let' ||
              cur.value === 'var' ||
              cur.value === 'function' ||
              cur.value === 'class' ||
              cur.value === 'interface' ||
              cur.value === 'enum')
          ) {
            // export const/function/class 等非 re-export 声明，立即终止扫描
            break;
          }
        }
      }
      continue;
    }

    // 2. require('pkg') / require.resolve('pkg') / nodeRequire.resolve('pkg')
    if (tok.type === 'id' && tok.value === 'require' && prev?.value !== '.') {
      if (next?.value === '(' && tokens[i + 2]?.type === 'str') {
        specifiers.add(tokens[i + 2].value);
      } else if (
        next?.value === '.' &&
        tokens[i + 2]?.value === 'resolve' &&
        tokens[i + 3]?.value === '(' &&
        tokens[i + 4]?.type === 'str'
      ) {
        specifiers.add(tokens[i + 4].value);
      }
      continue;
    }

    // 3. vi.mock / vi.doMock / vi.unmock / vi.importActual / vi.importMock
    if (
      includeMocks &&
      tok.type === 'id' &&
      tok.value === 'vi' &&
      prev?.value !== '.' &&
      next?.value === '.' &&
      tokens[i + 2]?.type === 'id' &&
      VI_MOCK_METHODS.has(tokens[i + 2].value)
    ) {
      // 允许泛型参数如 vi.importActual<typeof import('...')>('...')
      let parenIdx = i + 3;
      if (tokens[parenIdx]?.value === '<') {
        let angleDepth = 1;
        parenIdx += 1;
        while (parenIdx < tokens.length && angleDepth > 0) {
          if (tokens[parenIdx].value === '<') angleDepth += 1;
          else if (tokens[parenIdx].value === '>') angleDepth -= 1;
          parenIdx += 1;
        }
      }
      if (tokens[parenIdx]?.value === '(' && tokens[parenIdx + 1]?.type === 'str') {
        specifiers.add(tokens[parenIdx + 1].value);
      }
      continue;
    }

    // 4. new URL('./fixtures/...', import.meta.url)
    if (
      tok.type === 'id' &&
      tok.value === 'URL' &&
      prev?.value === 'new' &&
      next?.value === '(' &&
      tokens[i + 2]?.type === 'str' &&
      tokens[i + 2].value.startsWith('.') &&
      tokens[i + 3]?.value === ',' &&
      tokens[i + 4]?.value === 'import' &&
      tokens[i + 5]?.value === '.' &&
      tokens[i + 6]?.value === 'meta'
    ) {
      specifiers.add(tokens[i + 2].value);
    }
  }

  return [...specifiers];
};

const EXT_CANDIDATES = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.mjs',
  '.cjs',
  '.js',
  '.jsx',
  '.json',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.mjs',
  '/index.js'
];

const resolveCandidateInSet = (basePath, fileSet) => {
  const normalized = toPosixPath(basePath);
  if (fileSet.has(normalized)) return normalized;

  // 处理 TS ESM 中 import './foo.js' 实际指向 './foo.ts' 的情况
  const jsExtMatch = normalized.match(/^(.*)\.(m|c)?jsx?$/);
  if (jsExtMatch !== null) {
    const stem = jsExtMatch[1];
    const prefix = jsExtMatch[2] ?? '';
    for (const tsExt of [`.${prefix}ts`, `.${prefix}tsx`, '.ts', '.tsx']) {
      if (fileSet.has(`${stem}${tsExt}`)) return `${stem}${tsExt}`;
    }
  }

  for (const ext of EXT_CANDIDATES) {
    if (fileSet.has(`${normalized}${ext}`)) return `${normalized}${ext}`;
  }
  return undefined;
};

/**
 * 按仓库各 workspace 的 Vitest alias 与包路径规范解析模块说明符。
 *
 * @param {{ fromFile: string; specifier: string; fileSet: Set<string> }} params
 * @returns {string | undefined}
 */
export const resolveModuleSpecifier = ({ fromFile, specifier, fileSet }) => {
  // 保留 Node subpath imports 的前导 `#`（如 `#fastgpt/app/test/...`），仅剥离尾部 query/hash。
  const cleanSpec = specifier.startsWith('#')
    ? `#${specifier.slice(1).replace(/[?#].*$/, '')}`
    : specifier.replace(/[?#].*$/, '');
  if (cleanSpec.length === 0) return undefined;

  if (cleanSpec.startsWith('.')) {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), cleanSpec));
    return resolveCandidateInSet(joined, fileSet);
  }

  if (cleanSpec.startsWith('@/')) {
    const rest = cleanSpec.slice(2);
    if (matchesPrefix(fromFile, 'packages/global')) {
      return (
        resolveCandidateInSet(`packages/${rest}`, fileSet) ??
        resolveCandidateInSet(`projects/app/src/${rest}`, fileSet)
      );
    }
    if (matchesPrefix(fromFile, 'pro/admin')) {
      return resolveCandidateInSet(`pro/admin/src/${rest}`, fileSet);
    }
    return resolveCandidateInSet(`projects/app/src/${rest}`, fileSet);
  }

  if (cleanSpec.startsWith('#fastgpt/app/test/')) {
    return resolveCandidateInSet(
      `projects/app/test/${cleanSpec.slice('#fastgpt/app/test/'.length)}`,
      fileSet
    );
  }

  if (cleanSpec.startsWith('#fastgpt/admin/test/')) {
    return resolveCandidateInSet(
      `pro/admin/test/${cleanSpec.slice('#fastgpt/admin/test/'.length)}`,
      fileSet
    );
  }

  if (
    cleanSpec === '@fastgpt/workflow-core/test' ||
    cleanSpec.startsWith('@fastgpt/workflow-core/test/')
  ) {
    const rest = cleanSpec.slice('@fastgpt/workflow-core/test'.length).replace(/^\//, '');
    return resolveCandidateInSet(
      rest ? `packages/workflow-core/test/${rest}` : 'packages/workflow-core/test/index',
      fileSet
    );
  }

  if (cleanSpec === '@fastgpt/workflow-core' || cleanSpec.startsWith('@fastgpt/workflow-core/')) {
    const rest = cleanSpec.slice('@fastgpt/workflow-core'.length).replace(/^\//, '');
    return (
      resolveCandidateInSet(
        rest ? `packages/workflow-core/src/${rest}` : 'packages/workflow-core/src/index',
        fileSet
      ) ?? resolveCandidateInSet(`packages/workflow-core/${rest}`, fileSet)
    );
  }

  if (cleanSpec === '@fastgpt/cli' || cleanSpec.startsWith('@fastgpt/cli/')) {
    const rest = cleanSpec.slice('@fastgpt/cli'.length).replace(/^\//, '');
    return resolveCandidateInSet(rest ? `cli/src/${rest}` : 'cli/src/index', fileSet);
  }

  if (cleanSpec === '@fastgpt/sdk' || cleanSpec.startsWith('@fastgpt/sdk/')) {
    const rest = cleanSpec.slice('@fastgpt/sdk'.length).replace(/^\//, '');
    return resolveCandidateInSet(rest ? `sdk/client/src/${rest}` : 'sdk/client/src/index', fileSet);
  }

  if (cleanSpec === '@fastgpt-sdk/storage/access-link') {
    return resolveCandidateInSet('sdk/storage/src/access-link/index', fileSet);
  }

  if (cleanSpec === '@fastgpt-sdk/storage' || cleanSpec.startsWith('@fastgpt-sdk/storage/')) {
    const rest = cleanSpec.slice('@fastgpt-sdk/storage'.length).replace(/^\//, '');
    return resolveCandidateInSet(
      rest ? `sdk/storage/src/${rest}` : 'sdk/storage/src/index',
      fileSet
    );
  }

  if (cleanSpec === '@fastgpt/dal/db/testing') {
    return resolveCandidateInSet('packages/dal/testing/index', fileSet);
  }

  if (cleanSpec === '@fastgpt-sdk/otel/logger') {
    return resolveCandidateInSet('sdk/otel/src/logger-entry', fileSet);
  }
  if (cleanSpec === '@fastgpt-sdk/otel/metrics') {
    return resolveCandidateInSet('sdk/otel/src/metrics-entry', fileSet);
  }
  if (cleanSpec === '@fastgpt-sdk/otel/tracing') {
    return resolveCandidateInSet('sdk/otel/src/tracing-entry', fileSet);
  }
  if (cleanSpec === '@fastgpt-sdk/otel' || cleanSpec.startsWith('@fastgpt-sdk/otel/')) {
    const rest = cleanSpec.slice('@fastgpt-sdk/otel'.length).replace(/^\//, '');
    return resolveCandidateInSet(rest ? `sdk/otel/src/${rest}` : 'sdk/otel/src/index', fileSet);
  }

  if (
    cleanSpec === '@fastgpt-sdk/sandbox-adapter' ||
    cleanSpec.startsWith('@fastgpt-sdk/sandbox-adapter/')
  ) {
    const rest = cleanSpec.slice('@fastgpt-sdk/sandbox-adapter'.length).replace(/^\//, '');
    return resolveCandidateInSet(
      rest ? `sdk/sandbox-adapter/src/${rest}` : 'sdk/sandbox-adapter/src/index',
      fileSet
    );
  }

  if (cleanSpec.startsWith('@fastgpt/')) {
    return resolveCandidateInSet(`packages/${cleanSpec.slice('@fastgpt/'.length)}`, fileSet);
  }

  if (cleanSpec.startsWith('@test/')) {
    return resolveCandidateInSet(`test/${cleanSpec.slice('@test/'.length)}`, fileSet);
  }

  return undefined;
};

/**
 * 归属判定：把测试文件路径映射到所属 scope。
 *
 * @param {string} filePath
 * @returns {string | undefined}
 */
export const getScopeForTestFile = (filePath) => {
  if (!TEST_FILE_RE.test(filePath)) return undefined;

  for (const [scopeName, config] of Object.entries(SCOPE_CONFIGS)) {
    if (!matchesPrefix(filePath, config.testDir)) continue;
    if (config.excludeTestPrefixes?.some((prefix) => filePath.startsWith(prefix))) {
      return undefined;
    }
    return scopeName;
  }

  return undefined;
};

const collectRepoFiles = ({ repoRoot, includePro }) => {
  const roots = includePro ? [...INDEX_ROOTS, ...PRO_INDEX_ROOTS] : INDEX_ROOTS;
  const collected = [];

  const walk = (absDir) => {
    if (!existsSync(absDir)) return;
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const absPath = path.join(absDir, entry.name);
      const rel = toPosixPath(path.relative(repoRoot, absPath));
      if (IGNORED_REL_PATHS.has(rel)) continue;
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile() && !entry.name.endsWith('.d.ts')) {
        // 源码/测试/JSON 以及测试 fixtures（如 .pem.txt/.base64）都纳入节点集
        if (INDEXED_SOURCE_EXT_RE.test(entry.name) || rel.includes('/fixtures/')) {
          collected.push(rel);
        }
      }
    }
  };

  for (const rootRel of roots) {
    walk(path.join(repoRoot, rootRel));
  }

  return collected;
};

/**
 * 判定本次运行是否命中随机全量回归抽样（默认 5% 概率）。
 * 支持通过 `random` 注入随机数源以保证单测确定性。
 *
 * @param {{ fullProbability?: number; random?: () => number }} [params]
 * @returns {boolean}
 */
export const shouldRunRandomFull = ({
  fullProbability = DEFAULT_FULL_PROBABILITY,
  random = Math.random
} = {}) => {
  if (
    typeof fullProbability !== 'number' ||
    !Number.isFinite(fullProbability) ||
    fullProbability <= 0
  ) {
    return false;
  }
  if (fullProbability >= 1) {
    return true;
  }
  return random() < fullProbability;
};

const formatProbabilityPct = (probability) => `${Number((probability * 100).toFixed(2))}%`;

/**
 * 解析 `git diff --name-status -M` 输出，同时保留删除和重命名的旧路径，
 * 使静态反向依赖图能够命中残留死引用的测试文件。
 *
 * @param {string} stdout
 * @param {string} [prefix]
 * @returns {{ changedPaths: string[]; existingChangedPaths: string[]; deletedPaths: string[] }}
 */
export const parseGitNameStatus = (stdout, prefix = '') => {
  const changed = new Set();
  const existing = new Set();
  const deleted = new Set();
  const normalizedPrefix = prefix ? `${toPosixPath(prefix).replace(/\/$/, '')}/` : '';

  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const status = parts[0] ?? '';

    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = parts[1] ? `${normalizedPrefix}${toPosixPath(parts[1])}` : undefined;
      const newPath = parts[2] ? `${normalizedPrefix}${toPosixPath(parts[2])}` : undefined;
      if (oldPath !== undefined) {
        changed.add(oldPath);
        if (status.startsWith('R')) deleted.add(oldPath);
      }
      if (newPath !== undefined) {
        changed.add(newPath);
        existing.add(newPath);
      }
      continue;
    }

    const filePath = parts[1] ? `${normalizedPrefix}${toPosixPath(parts[1])}` : undefined;
    if (filePath === undefined) continue;
    changed.add(filePath);
    if (status === 'D') {
      deleted.add(filePath);
    } else {
      existing.add(filePath);
    }
  }

  return {
    changedPaths: [...changed].sort(),
    existingChangedPaths: [...existing].sort(),
    deletedPaths: [...deleted].sort()
  };
};

const runGit = (cwd, args) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });

const tryGit = (cwd, args) => {
  try {
    return { ok: true, stdout: runGit(cwd, args) };
  } catch (error) {
    return {
      ok: false,
      stderr: error instanceof Error ? error.message : String(error)
    };
  }
};

/**
 * 采集主仓及（可选）`pro` 子模块的变更文件清单。
 * 优先复用 PR 合并提交 `HEAD^1..HEAD`（浅克隆 `fetch-depth: 2` 即可零网络请求完成），
 * 回退使用 `base...head` 三点 diff，并在失败时明确返回降级标记由上层安全升级全量。
 *
 * @param {{ repoRoot: string; baseRef?: string; headRef?: string; includePro?: boolean }} params
 */
export const collectGitDiffFiles = ({
  repoRoot,
  baseRef,
  headRef = 'HEAD',
  includePro = false
}) => {
  // 1. 若 HEAD 是 CI 生成的 PR merge commit（2 个 parent 且第一父提交与 baseRef 一致），
  //    直接对比 HEAD^1..HEAD，避免 PR 分支内部自带 merge commit 时误用第一父提交漏算历史改动。
  const parentsResult =
    headRef === 'HEAD'
      ? tryGit(repoRoot, ['rev-list', '--parents', '-n', '1', 'HEAD'])
      : { ok: false, stdout: '' };
  const parentTokens = parentsResult.ok ? parentsResult.stdout.trim().split(/\s+/) : [];
  const firstParentSha = parentTokens[1];
  const resolvedBaseSha = baseRef
    ? tryGit(repoRoot, ['rev-parse', baseRef])
    : { ok: false, stdout: '' };
  const isPrMergeCommit =
    parentTokens.length >= 3 &&
    (!baseRef || (resolvedBaseSha.ok && firstParentSha === resolvedBaseSha.stdout.trim()));

  let diffRange;
  let diffStdout;
  let baseCommitForSubmodule;

  if (isPrMergeCommit) {
    const mergeDiff = tryGit(repoRoot, ['diff', '--name-status', '-M', 'HEAD^1', 'HEAD']);
    if (mergeDiff.ok) {
      diffRange = 'HEAD^1..HEAD';
      diffStdout = mergeDiff.stdout;
      baseCommitForSubmodule = 'HEAD^1';
    }
  }

  // 2. 非 merge commit 场景，通过 baseRef...headRef（必要时回退两点 diff）提取变更。
  if (diffStdout === undefined && baseRef) {
    const threeDot = tryGit(repoRoot, ['diff', '--name-status', '-M', `${baseRef}...${headRef}`]);
    if (threeDot.ok) {
      diffRange = `${baseRef}...${headRef}`;
      diffStdout = threeDot.stdout;
      const mb = tryGit(repoRoot, ['merge-base', baseRef, headRef]);
      baseCommitForSubmodule = mb.ok ? mb.stdout.trim() : baseRef;
    } else {
      const twoDot = tryGit(repoRoot, ['diff', '--name-status', '-M', baseRef, headRef]);
      if (twoDot.ok) {
        diffRange = `${baseRef}..${headRef}`;
        diffStdout = twoDot.stdout;
        baseCommitForSubmodule = baseRef;
      }
    }
  }

  if (diffStdout === undefined) {
    return {
      ok: false,
      error: 'git-diff-unavailable',
      changedPaths: [],
      existingChangedPaths: [],
      deletedPaths: [],
      proDiffFailed: false
    };
  }

  const parsed = parseGitNameStatus(diffStdout);
  const changedSet = new Set(parsed.changedPaths);
  const existingSet = new Set(parsed.existingChangedPaths);
  const deletedSet = new Set(parsed.deletedPaths);
  let proDiffFailed = false;

  // 3. 若需要分析 Pro 子模块且主仓 `pro` gitlink 指针发生移动，进一步提取子模块内部精确 diff。
  if (
    includePro &&
    existsSync(path.join(repoRoot, 'pro/admin/package.json')) &&
    changedSet.has('pro')
  ) {
    const oldProRes = baseCommitForSubmodule
      ? tryGit(repoRoot, ['rev-parse', `${baseCommitForSubmodule}:pro`])
      : { ok: false, stdout: '' };
    const newProRes = tryGit(repoRoot, ['rev-parse', `${headRef}:pro`]);

    if (oldProRes.ok && newProRes.ok) {
      const oldProSha = oldProRes.stdout.trim();
      const newProSha = newProRes.stdout.trim();
      if (oldProSha !== newProSha) {
        let proDiff = tryGit(path.join(repoRoot, 'pro'), [
          'diff',
          '--name-status',
          '-M',
          oldProSha,
          newProSha
        ]);
        if (!proDiff.ok) {
          // 浅克隆子模块时尝试按需拉取基线提交
          tryGit(path.join(repoRoot, 'pro'), [
            'fetch',
            '--no-tags',
            '--depth=1',
            'origin',
            oldProSha
          ]);
          proDiff = tryGit(path.join(repoRoot, 'pro'), [
            'diff',
            '--name-status',
            '-M',
            oldProSha,
            newProSha
          ]);
        }

        if (proDiff.ok) {
          const parsedPro = parseGitNameStatus(proDiff.stdout, 'pro');
          for (const f of parsedPro.changedPaths) changedSet.add(f);
          for (const f of parsedPro.existingChangedPaths) existingSet.add(f);
          for (const f of parsedPro.deletedPaths) deletedSet.add(f);
        } else {
          proDiffFailed = true;
        }
      }
    } else {
      proDiffFailed = true;
    }
  }

  return {
    ok: true,
    diffRange,
    changedPaths: [...changedSet].sort(),
    existingChangedPaths: [...existingSet].sort(),
    deletedPaths: [...deletedSet].sort(),
    proDiffFailed
  };
};

const isExcludedCoverageFile = (scopeName, repoRelativePath) => {
  if (repoRelativePath.includes('/test/') || /\.(?:spec|test|d)\.tsx?$/.test(repoRelativePath)) {
    return true;
  }

  if (scopeName === 'dal') {
    return (
      repoRelativePath.endsWith('/index.ts') ||
      repoRelativePath === 'packages/dal/db/testing.ts' ||
      matchesPrefix(repoRelativePath, 'packages/dal/db/testing')
    );
  }

  if (scopeName === 'workflow-core') {
    return (
      /(?:^|\/)(?:type|schema)\.ts$/.test(repoRelativePath) ||
      repoRelativePath === 'packages/workflow-core/src/index.ts'
    );
  }

  if (scopeName === 'cli') {
    return /(?:^|\/)types\.ts$/.test(repoRelativePath) || repoRelativePath === 'cli/src/cli/cli.ts';
  }

  if (scopeName === 'web') {
    return /(?:^|\/)(?:constants|type|types)\.ts$/.test(repoRelativePath);
  }

  // global / service / app / admin
  if (
    /(?:^|\/)(?:constants|type|types|schema)\.ts$/.test(repoRelativePath) ||
    /\.(?:const|schema)\.ts$/.test(repoRelativePath) ||
    repoRelativePath.includes('/type/')
  ) {
    return true;
  }

  if (scopeName === 'global') {
    return (
      matchesPrefix(repoRelativePath, 'packages/global/openapi') ||
      matchesPrefix(repoRelativePath, 'packages/global/core/workflow/template')
    );
  }

  return false;
};

/**
 * @typedef {{
 *   mode: 'skip' | 'incremental' | 'full';
 *   reason: string;
 *   runChecks: boolean;
 *   totalTests: number;
 *   selectedTests: string[];
 *   changedCoverageFiles: string[];
 *   needsMongo: boolean;
 * }} ScopeExecutionPlan
 *
 * @typedef {{
 *   fullProbability: number;
 *   globalFull: boolean;
 *   globalFullReason: string | null;
 *   runLintDiff: boolean;
 *   runTypecheckApp: boolean;
 *   runProLintDiff: boolean;
 *   runPlannerGuard: boolean;
 *   changedFileCount: number;
 *   changedFiles: string[];
 *   scopes: Record<string, ScopeExecutionPlan>;
 * }} AffectedTestPlan
 */

const redactProPathInText = (text) =>
  typeof text === 'string' ? text.replace(/\bpro\/[^\s),]+/g, 'pro/**') : text;

/**
 * 收集单个 scope 挂载的 `setupEntries` 的测试基座依赖集合：
 * - 沿测试基座域（`test/**`、`pro/admin/test/support/**`、`vitestBoundary` 等）递归追踪所有真实 import（跳过 `vi.mock`）；
 * - 同时纳入 `setupEntries` 直接调用的 1-hop 引导模块（如 `connectMongo`、`initGlobalVariables`、`loadVectorDBEnv`）。
 *
 * @param {{ repoRoot: string; entries: string[]; graphNodeSet: Set<string>; existingFileSet: Set<string> }} params
 * @returns {Set<string>}
 */
const collectSetupDependencies = ({ repoRoot, entries, graphNodeSet, existingFileSet }) => {
  const deps = new Set();
  const queue = [];
  const entrySet = new Set(entries);

  for (const entry of entries) {
    deps.add(entry);
    queue.push(entry);
  }

  for (let i = 0; i < queue.length; i += 1) {
    const current = queue[i];
    if (!existingFileSet.has(current) || !PARSEABLE_CODE_EXT_RE.test(current)) continue;
    const content = readFileSync(path.join(repoRoot, current), 'utf8');
    // 跳过 vi.mock(...) 目标：被 mock 替换掉的业务模块不会在 setup 阶段执行。
    const specifiers = extractModuleSpecifiers(content, { includeMocks: false });
    for (const specifier of specifiers) {
      const target = resolveModuleSpecifier({
        fromFile: current,
        specifier,
        fileSet: graphNodeSet
      });
      if (target === undefined || deps.has(target)) continue;
      if (isSetupHarnessFile(target)) {
        deps.add(target);
        queue.push(target);
      } else if (entrySet.has(current)) {
        deps.add(target);
      }
    }
  }

  return deps;
};

/**
 * 预构建全仓源码索引与静态反向依赖图，供同仓库多次规划查询复用。
 *
 * @param {{ repoRoot: string; includePro?: boolean; extraNodes?: string[] }} params
 */
export const buildRepoDependencyIndex = ({ repoRoot, includePro = false, extraNodes = [] }) => {
  const indexedFiles = collectRepoFiles({ repoRoot, includePro });
  const existingFileSet = new Set(indexedFiles);
  const graphNodeSet = new Set([...indexedFiles, ...extraNodes]);

  const reverseGraph = new Map();
  for (const file of indexedFiles) {
    if (!PARSEABLE_CODE_EXT_RE.test(file)) continue;
    const content = readFileSync(path.join(repoRoot, file), 'utf8');
    const specifiers = extractModuleSpecifiers(content);
    for (const specifier of specifiers) {
      const resolved = resolveModuleSpecifier({
        fromFile: file,
        specifier,
        fileSet: graphNodeSet
      });
      if (resolved === undefined) continue;
      let importers = reverseGraph.get(resolved);
      if (importers === undefined) {
        importers = new Set();
        reverseGraph.set(resolved, importers);
      }
      importers.add(file);
    }
  }

  const setupDepsByScope = new Map();
  for (const [scopeName, config] of Object.entries(SCOPE_CONFIGS)) {
    if (config.optional && !includePro) continue;
    setupDepsByScope.set(
      scopeName,
      collectSetupDependencies({
        repoRoot,
        entries: config.setupEntries ?? [],
        graphNodeSet,
        existingFileSet
      })
    );
  }

  return { indexedFiles, existingFileSet, reverseGraph, setupDepsByScope };
};

/**
 * 构建全仓静态反向依赖图并计算各 scope 的精确测试执行计划。
 *
 * @param {{
 *   repoRoot: string;
 *   changedFiles: string[];
 *   deletedFiles?: string[];
 *   scopes?: string[];
 *   includePro?: boolean;
 *   forceFull?: boolean;
 *   forceFullReason?: string;
 *   fullProbability?: number;
 *   random?: () => number;
 *   maxIncrementalFiles?: number;
 *   maxIncrementalRatio?: number;
 *   proDiffFailed?: boolean;
 *   redactProPaths?: boolean;
 *   repoIndex?: ReturnType<typeof buildRepoDependencyIndex>;
 * }} options
 * @returns {AffectedTestPlan}
 */
export const computeAffectedTestPlan = ({
  repoRoot,
  changedFiles,
  deletedFiles = [],
  scopes = MAIN_CI_SCOPES,
  includePro = false,
  forceFull = false,
  forceFullReason,
  fullProbability = 0,
  random = Math.random,
  maxIncrementalFiles = DEFAULT_MAX_INCREMENTAL_FILES,
  maxIncrementalRatio = DEFAULT_MAX_INCREMENTAL_RATIO,
  proDiffFailed = false,
  redactProPaths = false,
  repoIndex
}) => {
  const formatReason = (reason) => (redactProPaths ? redactProPathInText(reason) : reason);
  const normalizedChanged = [...new Set(changedFiles.map(toPosixPath).filter(Boolean))].sort();
  const deletedSet = new Set(deletedFiles.map(toPosixPath).filter(Boolean));
  const activeScopes = scopes.filter((scope) => {
    const config = SCOPE_CONFIGS[scope];
    if (!config) {
      throw new Error(`Unsupported test scope: ${scope}`);
    }
    if (config.optional && !existsSync(path.join(repoRoot, config.dir, 'package.json'))) {
      return false;
    }
    return true;
  });

  // 1. 扫描全仓文件并收集各 scope 下的全部测试文件（若已传入预构建索引则直接复用）。
  const indexedFiles = repoIndex?.indexedFiles ?? collectRepoFiles({ repoRoot, includePro });
  const existingFileSet = repoIndex?.existingFileSet ?? new Set(indexedFiles);

  /** Pro 规划器从可信基线稀疏检出，只读取目标子模块中已索引的静态路径清单，不加载其可执行配置。 */
  const isUnitOnly = (scope, tests) => {
    if (scope !== 'admin') return tests.every((file) => isZeroDbUnitTest(scope, file));
    if (!existingFileSet.has(ADMIN_UNIT_TESTS_FILE)) return false;
    try {
      const files = JSON.parse(readFileSync(path.join(repoRoot, ADMIN_UNIT_TESTS_FILE), 'utf8'));
      return Array.isArray(files) && tests.every((file) => files.includes(file));
    } catch {
      // 旧版本或清单不可读时保留 Mongo，避免输出包含私有路径的解析错误。
      return false;
    }
  };

  const allTestsByScope = new Map(activeScopes.map((scope) => [scope, []]));
  for (const file of indexedFiles) {
    const scope = getScopeForTestFile(file);
    if (scope !== undefined && allTestsByScope.has(scope)) {
      allTestsByScope.get(scope).push(file);
    }
  }
  for (const list of allTestsByScope.values()) {
    list.sort();
  }

  // 2. 检查全局全量触发条件：强制开关 > 随机全量抽样 > 仓库级基础设施文件变更。
  let globalFullReason = null;
  if (forceFull) {
    globalFullReason = formatReason(forceFullReason ?? 'force-full');
  } else if (shouldRunRandomFull({ fullProbability, random })) {
    globalFullReason = `random-full (${formatProbabilityPct(fullProbability)} sampling)`;
  } else {
    const isMainMode = activeScopes.some((scope) => scope !== 'admin');
    const hitGlobalTrigger = normalizedChanged.find(
      (file) =>
        matchesAnyPrefix(file, GLOBAL_FULL_PREFIXES) ||
        (isMainMode && MAIN_WORKFLOW_FULL_FILES.has(file))
    );
    if (hitGlobalTrigger !== undefined) {
      globalFullReason = formatReason(`global-config-changed (${hitGlobalTrigger})`);
    }
  }

  if (globalFullReason !== null) {
    /** @type {Record<string, ScopeExecutionPlan>} */
    const scopePlans = {};
    for (const scope of activeScopes) {
      const config = SCOPE_CONFIGS[scope];
      const totalTests = allTestsByScope.get(scope)?.length ?? 0;
      scopePlans[scope] = {
        mode: 'full',
        reason: globalFullReason,
        runChecks: Boolean(SCOPE_EXTRA_CHECK_RULES[scope]),
        totalTests,
        selectedTests: [],
        changedCoverageFiles: [],
        needsMongo: config.needsMongo
      };
    }

    return {
      fullProbability,
      globalFull: true,
      globalFullReason,
      runLintDiff: true,
      runTypecheckApp: activeScopes.includes('app'),
      runProLintDiff: includePro,
      runPlannerGuard: true,
      changedFileCount: normalizedChanged.length,
      changedFiles: redactProPaths ? [] : normalizedChanged,
      scopes: scopePlans
    };
  }

  // 3. 构建或复用全仓静态反向依赖图与各 scope 的 setup 依赖集合。
  const hasMissingNodes = normalizedChanged.some((file) => !existingFileSet.has(file));
  const resolvedIndex =
    repoIndex !== undefined && !hasMissingNodes
      ? repoIndex
      : buildRepoDependencyIndex({
          repoRoot,
          includePro,
          extraNodes: normalizedChanged
        });
  const { reverseGraph, setupDepsByScope } = resolvedIndex;

  // 4. 计算局部全量升级规则（setup 及其传递依赖、workspace 配置、Pro workflow/子模块 diff 失败）。
  const scopedFullReasons = new Map();
  const markScopeFull = (scope, reason) => {
    if (allTestsByScope.has(scope) && !scopedFullReasons.has(scope)) {
      scopedFullReasons.set(scope, formatReason(reason));
    }
  };

  if (proDiffFailed) {
    markScopeFull('admin', 'pro-submodule-diff-unavailable');
  }

  for (const file of normalizedChanged) {
    if (PRO_WORKFLOW_FULL_FILES.has(file)) {
      markScopeFull('admin', `pro-workflow-config-changed (${file})`);
    }

    for (const scope of activeScopes) {
      const setupDeps = setupDepsByScope.get(scope);
      if (setupDeps?.has(file)) {
        markScopeFull(scope, `setup-dependency-changed (${file})`);
      }
    }

    for (const [scopeName, config] of Object.entries(SCOPE_CONFIGS)) {
      if (
        file === `${config.dir}/vitest.config.ts` ||
        file === `${config.dir}/test/global-setup.ts`
      ) {
        markScopeFull(scopeName, `workspace-vitest-config-changed (${file})`);
      }
      if (file === `${config.dir}/package.json` || file === `${config.dir}/tsconfig.json`) {
        markScopeFull(scopeName, `workspace-package-config-changed (${file})`);
        for (const downstreamScope of config.downstream) {
          markScopeFull(downstreamScope, `upstream-package-config-changed (${file})`);
        }
      }
    }
  }

  // 5. 从所有变更节点出发做反向 BFS，收集直接与传递受影响的测试文件。
  const visited = new Set(normalizedChanged);
  const queue = [...normalizedChanged];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    const importers = reverseGraph.get(current);
    if (importers === undefined) continue;
    for (const importer of importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  const affectedTestsByScope = new Map(activeScopes.map((scope) => [scope, new Set()]));
  const addAffectedTest = (testFile) => {
    if (deletedSet.has(testFile) || !existingFileSet.has(testFile)) return;
    const scope = getScopeForTestFile(testFile);
    if (scope !== undefined && affectedTestsByScope.has(scope)) {
      affectedTestsByScope.get(scope).add(testFile);
    }
  };

  for (const node of visited) {
    if (TEST_FILE_RE.test(node)) {
      addAffectedTest(node);
    }
  }

  // 6. 叠加显式隐式依赖规则与通配 fixtures 规则，兜底非 static import 扫描测试。
  for (const rule of IMPLICIT_DEPENDENCY_RULES) {
    if (!normalizedChanged.some((file) => rule.match(file))) continue;
    for (const testFile of rule.tests ?? []) {
      addAffectedTest(testFile);
    }
    for (const prefix of rule.testPrefixes ?? []) {
      for (const file of indexedFiles) {
        if (matchesPrefix(file, prefix) && TEST_FILE_RE.test(file)) {
          addAffectedTest(file);
        }
      }
    }
  }

  // 任意 `*/test/**/fixtures/**` 变更时，命中其同级与上一级目录下的测试文件。
  for (const file of normalizedChanged) {
    const fixtureIdx = file.indexOf('/fixtures/');
    if (fixtureIdx === -1 || !file.includes('/test/')) continue;
    const fixtureParentDir = file.slice(0, fixtureIdx);
    for (const candidate of indexedFiles) {
      if (TEST_FILE_RE.test(candidate) && matchesPrefix(candidate, fixtureParentDir)) {
        addAffectedTest(candidate);
      }
    }
  }

  // 7. 汇总各 scope 的最终模式（skip / incremental / full）、门禁开关与 Diff Coverage 源码列表。
  /** @type {Record<string, ScopeExecutionPlan>} */
  const scopePlans = {};
  for (const scope of activeScopes) {
    const config = SCOPE_CONFIGS[scope];
    const totalTests = allTestsByScope.get(scope)?.length ?? 0;
    const checkRule = SCOPE_EXTRA_CHECK_RULES[scope];
    const runChecks = checkRule ? checkRule(normalizedChanged) : false;

    const scopedFullReason = scopedFullReasons.get(scope);
    if (scopedFullReason !== undefined) {
      scopePlans[scope] = {
        mode: 'full',
        reason: scopedFullReason,
        runChecks: runChecks || Boolean(checkRule),
        totalTests,
        selectedTests: [],
        changedCoverageFiles: [],
        needsMongo: config.needsMongo
      };
      continue;
    }

    const affectedSet = affectedTestsByScope.get(scope) ?? new Set();
    const selectedRepoPaths = [...affectedSet].sort();

    if (selectedRepoPaths.length === 0) {
      scopePlans[scope] = {
        mode: 'skip',
        reason: runChecks ? 'checks-only' : 'no-affected-tests',
        runChecks,
        totalTests,
        selectedTests: [],
        changedCoverageFiles: [],
        needsMongo: config.needsMongo
      };
      continue;
    }

    const ratio = totalTests > 0 ? selectedRepoPaths.length / totalTests : 0;
    const exceedsFileLimit = selectedRepoPaths.length > maxIncrementalFiles;
    const exceedsRatioLimit =
      totalTests > DEFAULT_MIN_TESTS_FOR_RATIO_UPGRADE && ratio > maxIncrementalRatio;

    if (exceedsFileLimit || exceedsRatioLimit) {
      scopePlans[scope] = {
        mode: 'full',
        reason: `fanout-threshold (${selectedRepoPaths.length}/${totalTests} tests)`,
        runChecks: runChecks || Boolean(checkRule),
        totalTests,
        selectedTests: [],
        changedCoverageFiles: [],
        needsMongo: config.needsMongo
      };
      continue;
    }

    const changedCoverageFiles = normalizedChanged
      .filter(
        (file) =>
          !deletedSet.has(file) &&
          existingFileSet.has(file) &&
          /\.tsx?$/.test(file) &&
          matchesAnyPrefix(file, config.coverageDirs) &&
          !isExcludedCoverageFile(scope, file)
      )
      .map((file) => toPosixPath(path.relative(config.dir, file)))
      .sort();

    const selectedRelativeTests = selectedRepoPaths.map((file) =>
      toPosixPath(path.relative(config.dir, file))
    );
    const incrementalNeedsMongo = config.needsMongo && !isUnitOnly(scope, selectedRelativeTests);

    scopePlans[scope] = {
      mode: 'incremental',
      reason: 'affected-graph',
      runChecks,
      totalTests,
      selectedTests: selectedRelativeTests,
      changedCoverageFiles,
      needsMongo: incrementalNeedsMongo
    };
  }

  const runLintDiff = normalizedChanged.some(
    (file) => isLintableTsFile(file) || matchesAnyPrefix(file, LINT_DIFF_CONFIG_PREFIXES)
  );
  const runTypecheckApp =
    activeScopes.includes('app') &&
    normalizedChanged.some((file) => matchesAnyPrefix(file, TYPECHECK_APP_PREFIXES));
  // 任何 pro 子包（admin/browser-sandbox/license-server/volume-manager/sso 等）TS 变更或子模块 diff 不可用时，
  // 均触发 Pro CI 增量 ESLint 门禁，补齐非 admin 子包与非 DAL/Schema 文件的静态规则覆盖。
  const runProLintDiff =
    includePro &&
    (proDiffFailed ||
      normalizedChanged.some((file) => isLintableTsFile(file) && matchesPrefix(file, 'pro')));
  const runPlannerGuard = shouldRunPlannerGuard(normalizedChanged);

  return {
    fullProbability,
    globalFull: false,
    globalFullReason: null,
    runLintDiff,
    runTypecheckApp,
    runProLintDiff,
    runPlannerGuard,
    changedFileCount: normalizedChanged.length,
    changedFiles: redactProPaths ? [] : normalizedChanged,
    scopes: scopePlans
  };
};

/**
 * 将执行计划序列化为 GitHub / Forgejo Actions 的 `$GITHUB_OUTPUT` 键值对。
 *
 * @param {ReturnType<typeof computeAffectedTestPlan>} plan
 * @returns {Record<string, string>}
 */
export const formatActionOutputs = (plan) => {
  const lightScopes = ['global', 'web', 'workflow-core', 'cli'];
  const outputs = {
    run_light: String(plan.runLintDiff || plan.runPlannerGuard),
    light_needs_plan: 'false',
    run_lint_diff: plan.runLintDiff ? 'true' : 'false',
    run_typecheck_app: plan.runTypecheckApp ? 'true' : 'false',
    run_pro_lint_diff: plan.runProLintDiff ? 'true' : 'false',
    run_planner_guard: plan.runPlannerGuard ? 'true' : 'false'
  };

  for (const [scopeName, scopePlan] of Object.entries(plan.scopes)) {
    const key = SCOPE_CONFIGS[scopeName].outputKey;
    const shouldRunJob = scopePlan.mode !== 'skip' || scopePlan.runChecks;

    outputs[`run_${key}`] = shouldRunJob ? 'true' : 'false';
    outputs[`mode_${key}`] = scopePlan.mode;
    outputs[`checks_${key}`] = scopePlan.runChecks ? 'true' : 'false';

    // 轻量任务共用一次安装，只有选中增量测试时才需要下载计划。
    if (lightScopes.includes(scopeName)) {
      if (shouldRunJob) outputs.run_light = 'true';
      if (scopePlan.mode === 'incremental') outputs.light_needs_plan = 'true';
    }

    if (scopeName in FULL_CI_SHARD_COUNTS) {
      // 大批量 App 增量复用全量的并发上限，小增量与其他包只安装一次依赖。
      const shardCount = (() => {
        if (scopePlan.mode === 'full') return FULL_CI_SHARD_COUNTS[scopeName];
        if (scopeName !== 'app' || scopePlan.mode !== 'incremental') return 1;
        return Math.min(
          FULL_CI_SHARD_COUNTS.app,
          Math.ceil(scopePlan.selectedTests.length / APP_TESTS_PER_SHARD)
        );
      })();
      outputs[`shard_count_${key}`] = String(shardCount);
      outputs[`shards_${key}`] = JSON.stringify(
        Array.from({ length: shardCount }, (_, idx) => idx + 1)
      );
    }
  }

  return outputs;
};

/**
 * 生成写入 `$GITHUB_STEP_SUMMARY` 的可视化调度摘要。
 *
 * @param {ReturnType<typeof computeAffectedTestPlan>} plan
 * @returns {string}
 */
export const formatPlanMarkdownSummary = (plan) => {
  const changedCount = plan.changedFileCount ?? plan.changedFiles.length;
  const headerNote = plan.globalFull
    ? `**Mode:** Full (${plan.globalFullReason})`
    : `**Mode:** Incremental (changed files: ${changedCount}${
        plan.fullProbability > 0
          ? `, ${formatProbabilityPct(plan.fullProbability)} random full sampling`
          : ''
      })`;

  const rows = Object.entries(plan.scopes).map(([scopeName, scopePlan]) => {
    const testsLabel =
      scopePlan.mode === 'full'
        ? `all (${scopePlan.totalTests})`
        : scopePlan.mode === 'incremental'
          ? `${scopePlan.selectedTests.length} / ${scopePlan.totalTests}`
          : `0 / ${scopePlan.totalTests}`;
    return `| ${scopeName} | ${scopePlan.mode} | ${testsLabel} | ${scopePlan.runChecks ? 'yes' : 'no'} | ${scopePlan.reason} |`;
  });

  return [
    '### Test Execution Plan',
    '',
    headerNote,
    '',
    '| Scope | Mode | Tests | Static Checks | Reason |',
    '| --- | --- | ---: | :---: | --- |',
    ...rows,
    ''
  ].join('\n');
};

const parseCliArgs = (argv) => {
  const args = {
    repoRoot: undefined,
    scopes: MAIN_CI_SCOPES,
    includePro: false,
    requirePro: false,
    checkFsGuard: false,
    redactProPaths: false,
    forceFull: false,
    forceFullReason: undefined,
    baseRef: undefined,
    headRef: 'HEAD',
    fullProbability: undefined,
    maxIncrementalFiles: DEFAULT_MAX_INCREMENTAL_FILES,
    maxIncrementalRatio: DEFAULT_MAX_INCREMENTAL_RATIO,
    planOut: undefined,
    githubOutput: undefined,
    summaryFile: undefined,
    changedFilesFile: undefined,
    json: false
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    switch (flag) {
      case '--repo-root':
        args.repoRoot = next;
        i += 1;
        break;
      case '--scopes':
        args.scopes = next
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        i += 1;
        break;
      case '--include-pro':
        args.includePro = true;
        break;
      case '--require-pro':
        args.requirePro = true;
        break;
      case '--check-fs-guard':
        args.checkFsGuard = true;
        break;
      case '--redact-pro-paths':
        args.redactProPaths = true;
        break;
      case '--force-full':
        args.forceFull = true;
        break;
      case '--force-full-reason':
        args.forceFullReason = next;
        i += 1;
        break;
      case '--base':
        args.baseRef = next;
        i += 1;
        break;
      case '--head':
        args.headRef = next;
        i += 1;
        break;
      case '--full-probability':
        args.fullProbability = Number(next);
        i += 1;
        break;
      case '--max-files':
        args.maxIncrementalFiles = Number(next);
        i += 1;
        break;
      case '--max-ratio':
        args.maxIncrementalRatio = Number(next);
        i += 1;
        break;
      case '--plan-out':
        args.planOut = next;
        i += 1;
        break;
      case '--github-output':
        args.githubOutput = next;
        i += 1;
        break;
      case '--summary-file':
        args.summaryFile = next;
        i += 1;
        break;
      case '--changed-files-file':
        args.changedFilesFile = next;
        i += 1;
        break;
      case '--json':
        args.json = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  return args;
};

const runCli = () => {
  const cli = parseCliArgs(process.argv.slice(2));
  const repoRoot = cli.repoRoot
    ? path.resolve(process.cwd(), cli.repoRoot)
    : path.resolve(import.meta.dirname, '../..');

  if (cli.checkFsGuard) {
    const unregistered = findUnregisteredFsTests({
      repoRoot,
      includePro: cli.includePro,
      requirePro: cli.requirePro
    });
    if (unregistered.length > 0) {
      throw new Error(
        formatUnregisteredFsGuardError({
          unregistered,
          redactProPaths: cli.redactProPaths
        })
      );
    }
    process.stdout.write(
      `[affected-fs-guard] OK (includePro=${cli.includePro || cli.requirePro})\n`
    );
    return;
  }

  const envFullProbability = process.env.FASTGPT_TEST_FULL_PROBABILITY
    ? Number(process.env.FASTGPT_TEST_FULL_PROBABILITY)
    : undefined;
  const fullProbability =
    typeof cli.fullProbability === 'number' && Number.isFinite(cli.fullProbability)
      ? cli.fullProbability
      : typeof envFullProbability === 'number' && Number.isFinite(envFullProbability)
        ? envFullProbability
        : DEFAULT_FULL_PROBABILITY;

  const envForceFull = ['1', 'true', 'yes'].includes(
    (process.env.FASTGPT_TEST_FORCE_FULL ?? '').trim().toLowerCase()
  );

  let forceFull = cli.forceFull || envForceFull;
  let forceFullReason = cli.forceFullReason ?? (envForceFull ? 'env-force-full' : undefined);
  let changedFiles = [];
  let deletedFiles = [];
  let proDiffFailed = false;

  // 在 CLI 层先做一次随机抽样判定，命中全量时直接跳过 git diff 与全仓依赖图扫描。
  if (!forceFull && shouldRunRandomFull({ fullProbability })) {
    forceFull = true;
    forceFullReason = `random-full (${formatProbabilityPct(fullProbability)} sampling)`;
  }

  if (!forceFull) {
    if (cli.changedFilesFile) {
      changedFiles = readFileSync(cli.changedFilesFile, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    } else {
      const diffResult = collectGitDiffFiles({
        repoRoot,
        baseRef: cli.baseRef,
        headRef: cli.headRef,
        includePro: cli.includePro
      });
      if (!diffResult.ok) {
        forceFull = true;
        forceFullReason = diffResult.error;
      } else {
        changedFiles = diffResult.changedPaths;
        deletedFiles = diffResult.deletedPaths;
        proDiffFailed = diffResult.proDiffFailed;
      }
    }
  }

  const plan = computeAffectedTestPlan({
    repoRoot,
    changedFiles,
    deletedFiles,
    scopes: cli.scopes,
    includePro: cli.includePro,
    forceFull,
    forceFullReason,
    fullProbability,
    // CLI 已在上方完成随机抽样判定，固定返回 1 避免在 computeAffectedTestPlan 内二次抽样。
    random: () => 1,
    maxIncrementalFiles: cli.maxIncrementalFiles,
    maxIncrementalRatio: cli.maxIncrementalRatio,
    proDiffFailed,
    redactProPaths: cli.redactProPaths
  });

  if (cli.planOut) {
    const outPath = path.resolve(process.cwd(), cli.planOut);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
  }

  if (cli.githubOutput) {
    const outputs = formatActionOutputs(plan);
    const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value}`);
    writeFileSync(cli.githubOutput, `${lines.join('\n')}\n`, { flag: 'a' });
  }

  if (cli.summaryFile) {
    writeFileSync(cli.summaryFile, `${formatPlanMarkdownSummary(plan)}\n`, { flag: 'a' });
  }

  if (cli.json) {
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatPlanMarkdownSummary(plan)}\n`);
  }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
