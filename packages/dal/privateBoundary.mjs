import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PRIVATE_DAL_REPO_ALIAS_RE =
  /^(?:@fastgpt|@)\/dal\/db\/repos\/(?:(?:_catalog|_shared)(?:\/|[?#]|$)|.+\/(?:mongo|oceanbase)(?:\/|[?#]|$))/;

const NORMALIZED_PRIVATE_DAL_REPO_ALIAS_RE =
  /^(?:@fastgpt|@)\/dal\/db\/repos\/(?:(?:_catalog|_shared)(?:\/|$)|.+\/(?:mongo|oceanbase)(?:\/|$))/;
const RESOLVED_PRIVATE_DAL_REPO_PATH_RE =
  /(?:^|\/)(packages\/dal|pro\/admin\/src\/dal)\/db\/repos\/(?:(_catalog|_shared)(?:\/|$)|(.+?)\/(?:mongo|oceanbase)(?:\/|$))/;
const DAL_KERNEL_BACKEND_ALIAS_RE = /^@fastgpt\/dal\/db\/(?:mongo|oceanbase)(?:\/|$)/;
const DAL_TESTING_ALIAS_RE = /^@fastgpt\/dal\/(?:db\/)?testing(?:\/|\.[cm]?[jt]sx?$|$)/;
const RESOLVED_DAL_TESTING_PATH_RE = /(?:^|\/)packages\/dal\/(?:db\/)?testing(?:\/|\.[cm]?[jt]sx?$|$)/;
const AUTHORIZED_DAL_KERNEL_IMPORTER_RE =
  /^(?:packages\/dal\/|pro\/admin\/(?:src\/dal\/|test\/)|packages\/service\/common\/(?:db|mongo|vectorDB\/mongo)\/|projects\/app\/src\/migration\/)|(?:^|\/)(?:test\/|[^/]+\.test\.tsx?$)/;
const AUTHORIZED_DAL_TESTING_IMPORTER_RE =
  /^(?:packages\/dal\/testing\/|scripts\/test\/)|(?:^|\/)(?:(?:test|tests)\/|[^/]+\.(?:test|spec|typecheck)\.[cm]?[jt]sx?$)/;
const DAL_REPO_IMPORTER_RE = /^(packages\/dal|pro\/admin\/src\/dal)\/db\/repos\/(.+)$/;
const CORE_CONTRACT_TEST_RE = /^packages\/dal\/test\/db\/repos\//;
const PRO_CONTRACT_TEST_RE = /^pro\/admin\/test\/dal\/db\/repos\//;
const SUBPATH_IN_BACKEND_DIR_RE = /^(.+?)\/(?:mongo|oceanbase)(?:\/|$)/;
const WINDOWS_ABS_PATH_RE = /^[a-zA-Z]:\//;
const LEGACY_COMMON_MONGO_ALIAS_RE = /^@fastgpt\/service\/common\/mongo(?:\/|\.[cm]?[jt]sx?$|$)/;
const RESOLVED_LEGACY_COMMON_MONGO_PATH_RE =
  /(?:^|\/)packages\/service\/common\/mongo(?:\/|\.[cm]?[jt]sx?$|$)/;
const AUTHORIZED_LEGACY_COMMON_MONGO_IMPORTER_RE =
  /^(?:packages\/service\/common\/mongo\/|packages\/service\/common\/db\/dalRuntime\.ts$|projects\/app\/src\/instrumentation-node\.ts$|pro\/admin\/src\/instrumentation-node\.ts$|projects\/app\/src\/migration\/mongoIndexCleanup\.ts$|projects\/app\/src\/migration\/tasks\/4190\/(?:20261203_backfill_user_external_accounts|20261210_migrate_chat_interactive_checkpoints|20261213_reconcile_dataset_storage|20261225_backfill_scheduled_task_versions)\/|packages\/service\/core\/dataset\/image\/(?:schema|controller)\.ts$|projects\/app\/src\/pages\/api\/core\/dataset\/data\/v2\/list\.ts$)|(?:^|\/)(?:(?:test|tests|__tests__)\/|[^/]+\.(?:test|spec|typecheck)\.[cm]?[jt]sx?$)/;
const LEGACY_COMMON_MONGO_ESCAPED_LITERAL_RE = /\\(?:u|x|[\r\n\u2028\u2029])/;
// 仅在源码包含相关路径关键字或字符串转义序列时再构建完整 TS AST，避免对数千个无关文件做无谓语法解析。
const PRIVATE_DAL_IMPORT_PREFILTER_RE =
  /dal|mongo|oceanbase|_catalog|_shared|testing|\\(?:u|x|[\r\n\u2028\u2029])/i;

const stripQueryAndHash = (value) => value.replace(/[?#].*$/, '').replaceAll('\\', '/');
const trimTrailingSlash = (value) => (value.length > 1 ? value.replace(/\/+$/, '') : value);
const isAbsolutePosixOrWinPath = (value) => value.startsWith('/') || WINDOWS_ABS_PATH_RE.test(value);

const REPO_ROOT_FROM_MODULE = trimTrailingSlash(
  stripQueryAndHash(path.posix.normalize(fileURLToPath(new URL('../..', import.meta.url)).replaceAll('\\', '/')))
);
const REAL_REPO_ROOT_FROM_MODULE = (() => {
  try {
    return trimTrailingSlash(
      stripQueryAndHash(
        path.posix.normalize(fs.realpathSync(fileURLToPath(new URL('../..', import.meta.url))).replaceAll('\\', '/'))
      )
    );
  } catch {
    return REPO_ROOT_FROM_MODULE;
  }
})();
const DEFAULT_REPO_ROOTS = Array.from(
  new Set([REPO_ROOT_FROM_MODULE, REAL_REPO_ROOT_FROM_MODULE])
);

const normalizeRepoRoot = (repoRoot) => {
  if (repoRoot === undefined) {
    return undefined;
  }
  const cleanRoot = stripQueryAndHash(repoRoot);
  const absRoot = isAbsolutePosixOrWinPath(cleanRoot)
    ? cleanRoot
    : stripQueryAndHash(path.resolve(cleanRoot));
  return trimTrailingSlash(path.posix.normalize(absRoot));
};

const isWithinRoot = (candidate, root) =>
  candidate === root || candidate.startsWith(`${root}/`);

const relativeWithinRoot = (candidate, root) => {
  if (!isWithinRoot(candidate, root)) {
    return undefined;
  }
  const rel = candidate.slice(root.length).replace(/^\/+/, '');
  return rel.length === 0 ? undefined : rel;
};

/**
 * 将调用方文件路径统一归一化为仓库相对 POSIX 路径，防止仓外上级目录（如 `/work/tests/FastGPT`）
 * 误命中 `test/`/`tests/` 或包路径白名单；仓根之外且无法归属给定 `repoRoot` 的路径按未知路径 fail-closed 处理。
 *
 * @param {string | undefined} filePath
 * @param {string | undefined} repoRoot
 * @returns {string | undefined}
 */
const toRepoRelativePath = (filePath, repoRoot) => {
  if (filePath === undefined) {
    return undefined;
  }
  const cleanPath = stripQueryAndHash(filePath);
  if (cleanPath.length === 0) {
    return undefined;
  }
  if (!isAbsolutePosixOrWinPath(cleanPath)) {
    const normalizedRel = path.posix.normalize(cleanPath).replace(/^\.\//, '');
    if (
      normalizedRel.length === 0 ||
      normalizedRel === '.' ||
      normalizedRel === '..' ||
      normalizedRel.startsWith('../')
    ) {
      return undefined;
    }
    return normalizedRel;
  }

  const normalizedPath = trimTrailingSlash(path.posix.normalize(cleanPath));
  const normalizedRepoRoot = normalizeRepoRoot(repoRoot);

  if (normalizedRepoRoot === undefined) {
    for (const defaultRoot of DEFAULT_REPO_ROOTS) {
      const rel = relativeWithinRoot(normalizedPath, defaultRoot);
      if (rel !== undefined) {
        return rel;
      }
    }
    return undefined;
  }

  // 当 ESLint 从子包目录（如 `projects/app`、`pro/admin`）启动时，`context.cwd` 位于仓根之内；
  // 此时仍须以真实仓根计算相对路径，避免截掉 `projects/app/` 等前缀使白名单失效。
  for (const defaultRoot of DEFAULT_REPO_ROOTS) {
    if (isWithinRoot(normalizedRepoRoot, defaultRoot)) {
      const rel = relativeWithinRoot(normalizedPath, defaultRoot);
      if (rel !== undefined) {
        return rel;
      }
    }
  }

  return relativeWithinRoot(normalizedPath, normalizedRepoRoot);
};

const isAuthorizedLegacyCommonMongoImporter = (repoRelativeImporter) =>
  repoRelativeImporter !== undefined &&
  AUTHORIZED_LEGACY_COMMON_MONGO_IMPORTER_RE.test(repoRelativeImporter);

/**
 * 将相对路径或绝对路径说明符按调用方路径归一化，用于跨边界路径判定。
 *
 * @param {{ cleanSource: string; cleanImporter: string | undefined }} params
 * @returns {string | undefined}
 */
const resolveSourceTargetPath = ({ cleanSource, cleanImporter }) => {
  if (cleanSource.startsWith('./') || cleanSource.startsWith('../')) {
    if (cleanImporter === undefined) {
      return undefined;
    }
    return path.posix.normalize(path.posix.join(path.posix.dirname(cleanImporter), cleanSource));
  }
  if (cleanSource.startsWith('/') || WINDOWS_ABS_PATH_RE.test(cleanSource)) {
    return path.posix.normalize(cleanSource);
  }
  return undefined;
};

/**
 * 从 `db/repos/<domain>/...` 子路径中提取精确的仓储根路径（如 `app` 或 `app/version`）。
 * 禁止使用 `startsWith` 前缀匹配，避免父仓储（`app`）与独立子仓储（`app/version`）互相越界。
 *
 * @param {string} subpath
 * @returns {string | undefined}
 */
const getRepoRootFromSubpath = (subpath) => {
  const backendMatch = subpath.match(SUBPATH_IN_BACKEND_DIR_RE);
  if (backendMatch !== null) {
    return backendMatch[1];
  }

  const dir = path.posix.dirname(subpath);
  return dir === '.' ? undefined : dir;
};

/**
 * 判定给定仓库相对路径 `repoRelativeImporter` 是否有权导入目标作用域下的私有仓储实现。
 *
 * @param {{ repoRelativeImporter: string | undefined; targetScope: string; targetDomain: string }} params
 * @returns {boolean}
 */
const isAuthorizedPrivateDalRepoImporter = ({
  repoRelativeImporter,
  targetScope,
  targetDomain
}) => {
  if (repoRelativeImporter === undefined) {
    return false;
  }

  if (targetScope === 'packages/dal' && CORE_CONTRACT_TEST_RE.test(repoRelativeImporter)) {
    return true;
  }

  if (targetScope === 'pro/admin/src/dal' && PRO_CONTRACT_TEST_RE.test(repoRelativeImporter)) {
    return true;
  }

  const importerMatch = repoRelativeImporter.match(DAL_REPO_IMPORTER_RE);
  if (importerMatch === null) {
    return false;
  }

  const importerScope = importerMatch[1];
  const importerSubpath = importerMatch[2];
  if (importerScope !== targetScope) {
    return false;
  }

  if (importerSubpath === 'registry.ts' || targetDomain === '_catalog' || targetDomain === '_shared') {
    return true;
  }

  const importerDomain = getRepoRootFromSubpath(importerSubpath);
  return importerDomain !== undefined && importerDomain === targetDomain;
};

/**
 * 统一判定模块说明符是否构成越界导入 DAL 仓储私有 `mongo/*` 或 `oceanbase/*` 实现。
 * 供 Vitest Resolver 插件、根 `eslint.config.mjs` 与 CI 静态 AST 门禁共享同一规则。
 *
 * @param {{ source: string; importer?: string; repoRoot?: string }} params
 * @returns {boolean}
 */
export const isBlockedPrivateDalRepoImport = ({ source, importer, repoRoot }) => {
  const cleanSource = stripQueryAndHash(source);

  // 1. `@fastgpt/*` 与 `@/*` 别名路径一律不允许访问私有 `mongo`/`oceanbase`/`_catalog` 实现（含路径回溯逃逸），
  //    且禁止业务层直接导入 `@fastgpt/dal/db/{mongo,oceanbase}/*` 内核引擎子路径。
  const cleanImporter = importer !== undefined ? stripQueryAndHash(importer) : undefined;
  const repoRelativeImporter = toRepoRelativePath(cleanImporter, repoRoot);
  if (cleanSource.startsWith('@fastgpt/') || cleanSource.startsWith('@/')) {
    const normalizedAlias = path.posix.normalize(cleanSource);
    if (normalizedAlias.startsWith('@fastgpt/') || normalizedAlias.startsWith('@/')) {
      if (NORMALIZED_PRIVATE_DAL_REPO_ALIAS_RE.test(normalizedAlias)) {
        return true;
      }
      if (
        DAL_TESTING_ALIAS_RE.test(normalizedAlias) &&
        cleanImporter !== undefined &&
        (repoRelativeImporter === undefined ||
          !AUTHORIZED_DAL_TESTING_IMPORTER_RE.test(repoRelativeImporter))
      ) {
        return true;
      }
      if (
        DAL_KERNEL_BACKEND_ALIAS_RE.test(normalizedAlias) &&
        cleanImporter !== undefined &&
        (repoRelativeImporter === undefined ||
          !AUTHORIZED_DAL_KERNEL_IMPORTER_RE.test(repoRelativeImporter))
      ) {
        return true;
      }
      return false;
    }
    if (
      RESOLVED_DAL_TESTING_PATH_RE.test(normalizedAlias) &&
      cleanImporter !== undefined &&
      (repoRelativeImporter === undefined ||
        !AUTHORIZED_DAL_TESTING_IMPORTER_RE.test(repoRelativeImporter))
    ) {
      return true;
    }
    return RESOLVED_PRIVATE_DAL_REPO_PATH_RE.test(normalizedAlias);
  }

  // 2. 相对路径与绝对路径按调用方文件归一化到真实路径后再校验同域根与作用域隔离。
  const resolvedTarget = resolveSourceTargetPath({ cleanSource, cleanImporter });

  if (resolvedTarget === undefined) {
    return false;
  }

  if (
    RESOLVED_DAL_TESTING_PATH_RE.test(resolvedTarget) &&
    cleanImporter !== undefined &&
    (repoRelativeImporter === undefined ||
      !AUTHORIZED_DAL_TESTING_IMPORTER_RE.test(repoRelativeImporter))
  ) {
    return true;
  }

  const targetMatch = resolvedTarget.match(RESOLVED_PRIVATE_DAL_REPO_PATH_RE);
  if (targetMatch === null) {
    return false;
  }

  const targetScope = targetMatch[1];
  const targetDomain = targetMatch[2] ?? targetMatch[3];
  return !isAuthorizedPrivateDalRepoImporter({
    repoRelativeImporter,
    targetScope,
    targetDomain
  });
};

/**
 * 判定模块说明符是否属于生产源码违规回流导入存量 `@fastgpt/service/common/mongo` 兼容层。
 * 仅允许测试文件、`common/mongo` 内部、DAL runtime/instrumentation 启动入口、
 * 历史冻结迁移任务及冻结未迁出模块导入。
 *
 * @param {{ source: string; importer?: string; repoRoot?: string }} params
 * @returns {boolean}
 */
export const isBlockedLegacyCommonMongoImport = ({ source, importer, repoRoot }) => {
  const cleanSource = stripQueryAndHash(source);
  const cleanImporter = importer !== undefined ? stripQueryAndHash(importer) : undefined;
  const repoRelativeImporter = toRepoRelativePath(cleanImporter, repoRoot);

  const targetsLegacyCommonMongo = (() => {
    if (cleanSource.startsWith('@fastgpt/') || cleanSource.startsWith('@/')) {
      const normalizedAlias = path.posix.normalize(cleanSource);
      return (
        LEGACY_COMMON_MONGO_ALIAS_RE.test(normalizedAlias) ||
        RESOLVED_LEGACY_COMMON_MONGO_PATH_RE.test(normalizedAlias)
      );
    }

    const resolvedTarget = resolveSourceTargetPath({ cleanSource, cleanImporter });
    return (
      resolvedTarget !== undefined && RESOLVED_LEGACY_COMMON_MONGO_PATH_RE.test(resolvedTarget)
    );
  })();

  if (!targetsLegacyCommonMongo) {
    return false;
  }

  return !isAuthorizedLegacyCommonMongoImporter(repoRelativeImporter);
};

/**
 * 提取单份 TypeScript 源码中全部静态模块说明符 AST 节点（覆盖 `import`/`export`/`import = require`/
 * `import('...')` 类型节点、动态 `import()` 与 `require()`）。
 *
 * @param {{ sourceFile: import('typescript').SourceFile; ts: typeof import('typescript') }} params
 * @returns {Array<import('typescript').StringLiteral | import('typescript').NoSubstitutionTemplateLiteral>}
 */
export const extractStaticModuleSpecifierNodes = ({ sourceFile, ts }) => {
  /** @type {Array<import('typescript').StringLiteral | import('typescript').NoSubstitutionTemplateLiteral>} */
  const literalNodes = [];

  /** @param {import('typescript').Node | undefined} node */
  const extractStaticLiteralNode = (node) => {
    if (node === undefined) {
      return undefined;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      return node;
    }
    return undefined;
  };

  /** @param {import('typescript').Node} node */
  const visit = (node) => {
    let candidate;

    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      candidate = extractStaticLiteralNode(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      candidate = extractStaticLiteralNode(node.moduleReference.expression);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      candidate = extractStaticLiteralNode(node.argument.literal);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length >= 1;
      const isRequireCall =
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length === 1;
      if (isDynamicImport || isRequireCall) {
        candidate = extractStaticLiteralNode(node.arguments[0]);
      }
    }

    if (candidate !== undefined) {
      literalNodes.push(candidate);
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return literalNodes;
};

const findBlockedSpecifiersInSource = ({ filePath, content, ts, repoRoot, isBlocked }) => {
  const scriptKind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    false,
    scriptKind
  );
  const literalNodes = extractStaticModuleSpecifierNodes({ sourceFile, ts });

  const violations = [];
  for (const literalNode of literalNodes) {
    if (!isBlocked({ source: literalNode.text, importer: filePath, repoRoot })) {
      continue;
    }
    const startPos = sourceFile.getLineAndCharacterOfPosition(literalNode.getStart(sourceFile));
    const endPos = sourceFile.getLineAndCharacterOfPosition(literalNode.getEnd());
    violations.push({
      specifier: literalNode.text,
      loc: {
        start: { line: startPos.line + 1, column: startPos.character },
        end: { line: endPos.line + 1, column: endPos.character }
      }
    });
  }

  return violations;
};

/**
 * 使用 TypeScript AST 统一扫描单份源码中的越界私有 DAL 仓储导入，返回违规说明符及 1-based 行列范围。
 * 供根 `eslint.config.mjs` 自定义规则与 CI 静态门禁共享同一套语法提取与边界判定。
 *
 * @param {{ filePath: string; content: string; ts: typeof import('typescript'); repoRoot?: string }} params
 * @returns {Array<{ specifier: string; loc: { start: { line: number; column: number }; end: { line: number; column: number } } }>}
 */
export const findBlockedPrivateDalImportsInSource = ({ filePath, content, ts, repoRoot }) => {
  if (!PRIVATE_DAL_IMPORT_PREFILTER_RE.test(content)) {
    return [];
  }
  return findBlockedSpecifiersInSource({
    filePath,
    content,
    ts,
    repoRoot,
    isBlocked: isBlockedPrivateDalRepoImport
  });
};

/**
 * 使用 TypeScript AST 扫描单份源码中违规回流导入存量 `@fastgpt/service/common/mongo` 的语句，
 * 返回违规说明符及 1-based 行列范围，供根 `eslint.config.mjs` 与 CI 门禁共享。
 *
 * @param {{ filePath: string; content: string; ts: typeof import('typescript'); repoRoot?: string }} params
 * @returns {Array<{ specifier: string; loc: { start: { line: number; column: number }; end: { line: number; column: number } } }>}
 */
export const findBlockedLegacyCommonMongoImportsInSource = ({
  filePath,
  content,
  ts,
  repoRoot
}) => {
  if (isAuthorizedLegacyCommonMongoImporter(toRepoRelativePath(filePath, repoRoot))) {
    return [];
  }
  if (!content.includes('mongo') && !LEGACY_COMMON_MONGO_ESCAPED_LITERAL_RE.test(content)) {
    return [];
  }
  return findBlockedSpecifiersInSource({
    filePath,
    content,
    ts,
    repoRoot,
    isBlocked: isBlockedLegacyCommonMongoImport
  });
};

/**
 * `repo.type.ts` 与 `_shared/*.ts` 严禁引入的底层数据库驱动包清单（唯一事实源）。
 * 供 `packages/dal/contractPurity.mjs`、根 `eslint.config.mjs` 与 CI 契约纯净度守卫共享复用。
 */
export const DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES = Object.freeze([
  'mongoose',
  'mongodb',
  'bson',
  'kysely',
  'mysql2',
  'pg'
]);

/** 供 ESLint `no-restricted-imports` 消费的驱动包及其子路径匹配组。 */
export const DAL_REPO_TYPE_FORBIDDEN_DRIVER_IMPORT_GROUPS = Object.freeze(
  DAL_REPO_TYPE_FORBIDDEN_DRIVER_PACKAGES.flatMap((pkg) => [pkg, `${pkg}/*`])
);
