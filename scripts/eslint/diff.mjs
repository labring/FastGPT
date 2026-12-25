#!/usr/bin/env node
// @ts-check

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import nextTs from 'eslint-config-next/typescript';
import { noObNullSentinelColumnsRule } from './noObNullSentinelColumns.mjs';

const LINTABLE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;
const OB_NULL_SENTINEL_ALLOWLIST_REL_PATH = 'packages/dal/oceanbaseNullSentinelAllowlist.mjs';
const OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME = 'OCEANBASE_NULL_SENTINEL_ALLOWLIST';
const OB_NULL_SENTINEL_RULE_ID = 'fastgpt/no-ob-null-sentinel-columns';

const repoRequire = createRequire(import.meta.url);
const eslintRequire = createRequire(realpathSync(repoRequire.resolve('eslint/package.json')));
const espree = eslintRequire('espree');

/**
 * 将路径统一转换为仓库相对 POSIX 路径。
 *
 * @param {string} filePath
 * @param {string} repoRoot
 * @returns {string}
 */
const toRepoRelativePosix = (filePath, repoRoot) => {
  const relative = path.isAbsolute(filePath) ? path.relative(repoRoot, filePath) : filePath;
  return relative.replaceAll('\\', '/').replace(/^\.\//, '');
};

/**
 * 解析 `git diff --unified=0 --no-renames` 输出，提取每个仍存在目标文件的新增/修改行号集合（1-based）。
 * 纯删除改动的既有文件也会保留空集合，以便仍对其执行语法解析并捕获 fatal Parsing error。
 *
 * @param {string} diffText
 * @returns {Map<string, Set<number>>}
 */
export const parseUnifiedDiffAddedLines = (diffText) => {
  /** @type {Map<string, Set<number>>} */
  const changedLinesByFile = new Map();
  let currentFile = /** @type {string | undefined} */ (undefined);

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).replace(/\t$/, '').trim();
      if (target === '/dev/null') {
        currentFile = undefined;
        continue;
      }
      currentFile = target.startsWith('b/') ? target.slice(2) : target;
      if (!changedLinesByFile.has(currentFile)) {
        changedLinesByFile.set(currentFile, new Set());
      }
      continue;
    }

    if (!currentFile || !rawLine.startsWith('@@ ')) {
      continue;
    }

    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(rawLine);
    if (!match) continue;

    const startLine = Number(match[1]);
    const lineCount = match[2] === undefined ? 1 : Number(match[2]);
    if (lineCount <= 0) continue;

    const lineSet = changedLinesByFile.get(currentFile);
    if (!lineSet) continue;
    for (let line = startLine; line < startLine + lineCount; line += 1) {
      lineSet.add(line);
    }
  }

  return changedLinesByFile;
};

/**
 * 判断一条 ESLint 诊断是否触及本次变更行集合：
 * - 若规则附带离散 `triggerLines`（如跨行双重强转或 `JSON.parse(...) as T` 的调用行 + 断言行），
 *   则只与这些离散行求交集，避免未改动实参行误报或仅改调用行时漏报；
 * - 否则按诊断行范围 `[line, endLine]` 与变更行求交集。
 *
 * @param {import('eslint').Linter.LintMessage & { triggerLines?: number[] }} message
 * @param {Set<number> | undefined} changedLines
 * @returns {boolean}
 */
const messageTouchesChangedLines = (message, changedLines) => {
  if (!changedLines || changedLines.size === 0) return false;
  if (Array.isArray(message.triggerLines) && message.triggerLines.length > 0) {
    return message.triggerLines.some((line) => typeof line === 'number' && changedLines.has(line));
  }
  const startLine = message.line;
  const endLine = Math.max(startLine, message.endLine ?? startLine);
  for (let line = startLine; line <= endLine; line += 1) {
    if (changedLines.has(line)) return true;
  }
  return false;
};

/**
 * 替换某条 LintResult 的消息并重算统计字段。
 *
 * @param {import('eslint').ESLint.LintResult} result
 * @param {import('eslint').Linter.LintMessage[]} messages
 * @returns {import('eslint').ESLint.LintResult}
 */
const withLintMessages = (result, messages) => ({
  ...result,
  messages,
  errorCount: messages.filter((message) => message.severity === 2).length,
  fatalErrorCount: messages.filter((message) => message.fatal).length,
  warningCount: messages.filter((message) => message.severity === 1).length,
  fixableErrorCount: messages.filter((message) => message.severity === 2 && message.fix !== undefined)
    .length,
  fixableWarningCount: messages.filter(
    (message) => message.severity === 1 && message.fix !== undefined
  ).length
});

/**
 * 按变更行号过滤 ESLint 结果：
 * - 语法解析致命错误（`fatal`）和文件级无行号错误始终保留；
 * - 其余消息仅保留诊断行范围与变更行集合相交的条目（避免修改老文件 1 行被未改动旧行阻塞）。
 *
 * @param {{
 *   results: import('eslint').ESLint.LintResult[];
 *   changedLinesByFile: Map<string, Set<number>>;
 *   repoRoot: string;
 * }} params
 * @returns {import('eslint').ESLint.LintResult[]}
 */
export const filterLintResultsByChangedLines = ({ results, changedLinesByFile, repoRoot }) =>
  results.map((result) => {
    const relPath = toRepoRelativePosix(result.filePath, repoRoot);
    const changedLines = changedLinesByFile.get(relPath);

    const filteredMessages = result.messages.filter((message) => {
      if (message.fatal) return true;
      if (message.line === undefined || message.line <= 0) return true;
      return messageTouchesChangedLines(message, changedLines);
    });

    return withLintMessages(result, filteredMessages);
  });

/**
 * 解析命令行参数并校验互斥组合。
 *
 * @param {string[]} argv
 */
export const parseCliArgs = (argv) => {
  let base = /** @type {string | undefined} */ (undefined);
  let head = /** @type {string | undefined} */ (undefined);
  let gitRoot = /** @type {string | undefined} */ (undefined);
  let staged = false;
  let workingTree = false;
  let includeUntracked = true;
  let redactPaths = false;
  let twoDot = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') {
      staged = true;
    } else if (arg === '--working-tree') {
      workingTree = true;
    } else if (arg === '--no-untracked') {
      includeUntracked = false;
    } else if (arg === '--redact-paths') {
      redactPaths = true;
    } else if (arg === '--two-dot') {
      twoDot = true;
    } else if (arg === '--git-root') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --git-root');
      }
      gitRoot = value;
      i += 1;
    } else if (arg.startsWith('--git-root=')) {
      const value = arg.slice('--git-root='.length);
      if (!value) {
        throw new Error('Missing value for --git-root');
      }
      gitRoot = value;
    } else if (arg === '--base') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --base');
      }
      base = value;
      i += 1;
    } else if (arg.startsWith('--base=')) {
      const value = arg.slice('--base='.length);
      if (!value) {
        throw new Error('Missing value for --base');
      }
      base = value;
    } else if (arg === '--head') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error('Missing value for --head');
      }
      head = value;
      i += 1;
    } else if (arg.startsWith('--head=')) {
      const value = arg.slice('--head='.length);
      if (!value) {
        throw new Error('Missing value for --head');
      }
      head = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (staged && (base !== undefined || head !== undefined || workingTree || twoDot)) {
    throw new Error('--staged cannot be combined with --base, --head, --working-tree, or --two-dot');
  }
  if (head !== undefined && base === undefined) {
    throw new Error('--head requires --base');
  }
  if (twoDot && (base === undefined || workingTree)) {
    throw new Error('--two-dot requires --base and cannot be combined with --working-tree');
  }
  if (workingTree && head !== undefined) {
    throw new Error('--working-tree cannot be combined with --head');
  }

  return { base, head, gitRoot, staged, workingTree, includeUntracked, redactPaths, twoDot };
};

/**
 * @param {string[]} gitArgs
 * @param {string} cwd
 */
const runGit = (gitArgs, cwd) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...gitArgs], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024
  });

/**
 * 确定与 diff 右侧行号一致的文件内容来源，避免部分暂存或显式 `--head` 时误读工作区文件。
 *
 * @param {{
 *   base?: string;
 *   head?: string;
 *   staged?: boolean;
 *   workingTree?: boolean;
 * }} options
 * @returns {{ kind: 'index' } | { kind: 'revision'; ref: string } | { kind: 'working-tree' }}
 */
const resolveContentSource = ({ base, head, staged = false, workingTree = false }) => {
  if (staged) {
    return { kind: 'index' };
  }
  if (base !== undefined && !workingTree) {
    return { kind: 'revision', ref: head ?? 'HEAD' };
  }
  return { kind: 'working-tree' };
};

/**
 * 按与 diff 右侧一致的内容源读取目标文件文本。
 *
 * @param {{
 *   relPath: string;
 *   absPath: string;
 *   repoRoot: string;
 *   contentSource: ReturnType<typeof resolveContentSource>;
 * }} params
 * @returns {string | undefined}
 */
const readTargetFileContent = ({ relPath, absPath, repoRoot, contentSource }) => {
  if (contentSource.kind === 'index') {
    return runGit(['show', `:${relPath}`], repoRoot);
  }
  if (contentSource.kind === 'revision') {
    return runGit(['show', `${contentSource.ref}:${relPath}`], repoRoot);
  }
  if (!existsSync(absPath)) {
    return undefined;
  }
  return readFileSync(absPath, 'utf8');
};

/**
 * 解析目标 diff 对应的基线 ref 与 `git diff` 参数，保证变更行与白名单棘轮比较同一基线。
 *
 * @param {{
 *   repoRoot: string;
 *   base?: string;
 *   head?: string;
 *   staged?: boolean;
 *   workingTree?: boolean;
 *   twoDot?: boolean;
 * }} options
 * @returns {{ baseRef: string; diffArgs: string[] }}
 */
const resolveDiffTarget = ({
  repoRoot,
  base,
  head,
  staged = false,
  workingTree = false,
  twoDot = false
}) => {
  const diffCommon = ['diff', '--unified=0', '--no-renames', '--diff-filter=ACMR'];
  if (staged) {
    return { baseRef: 'HEAD', diffArgs: [...diffCommon, '--cached'] };
  }
  if (!base) {
    return { baseRef: 'HEAD', diffArgs: [...diffCommon, 'HEAD'] };
  }
  if (workingTree) {
    return { baseRef: base, diffArgs: [...diffCommon, base] };
  }
  const resolvedHead = head ?? 'HEAD';
  if (twoDot) {
    // 子模块两端快照比较（与 affected.mjs 一致）：确保指针回退至祖先或分叉提交时仍检出真实恢复的改动。
    return { baseRef: base, diffArgs: [...diffCommon, base, resolvedHead] };
  }
  try {
    const mergeBase = runGit(['merge-base', base, resolvedHead], repoRoot).trim();
    return { baseRef: mergeBase, diffArgs: [...diffCommon, mergeBase, resolvedHead] };
  } catch {
    // 浅克隆缺少共同祖先时回退两点 diff。
    return { baseRef: base, diffArgs: [...diffCommon, base, resolvedHead] };
  }
};

/**
 * 若 Git 对象存在则读取其文本内容，缺失则返回 `undefined`。
 *
 * @param {{ spec: string; repoRoot: string }} params
 * @returns {string | undefined}
 */
const tryReadGitObject = ({ spec, repoRoot }) => {
  try {
    runGit(['cat-file', '-e', spec], repoRoot);
  } catch {
    return undefined;
  }
  return runGit(['show', spec], repoRoot);
};

/**
 * 按当前 `contentSource` 安全读取目标文件，缺失返回 `undefined`。
 *
 * @param {{
 *   relPath: string;
 *   repoRoot: string;
 *   contentSource: ReturnType<typeof resolveContentSource>;
 * }} params
 * @returns {string | undefined}
 */
const tryReadTargetFileContent = ({ relPath, repoRoot, contentSource }) => {
  if (contentSource.kind === 'index') {
    const indexed = runGit(['ls-files', '--stage', '--', relPath], repoRoot).trim();
    if (!indexed || indexed.startsWith('160000 ')) return undefined;
    return runGit(['show', `:${relPath}`], repoRoot);
  }
  if (contentSource.kind === 'revision') {
    return tryReadGitObject({ spec: `${contentSource.ref}:${relPath}`, repoRoot });
  }
  const absPath = path.join(repoRoot, relPath);
  return existsSync(absPath) ? readFileSync(absPath, 'utf8') : undefined;
};

/**
 * 读取从哨兵列白名单移出的文件；若 `pro/` 子模块未初始化或缺少对应提交，标记 `unavailable` 避免公开 CI 崩溃。
 *
 * @param {{
 *   relPath: string;
 *   repoRoot: string;
 *   contentSource: ReturnType<typeof resolveContentSource>;
 * }} params
 * @returns {{ status: 'ok'; code: string } | { status: 'missing' } | { status: 'unavailable' }}
 */
const readRemovedAllowlistFile = ({ relPath, repoRoot, contentSource }) => {
  const direct = tryReadTargetFileContent({ relPath, repoRoot, contentSource });
  if (direct !== undefined) {
    return { status: 'ok', code: direct };
  }
  if (!relPath.startsWith('pro/')) {
    return { status: 'missing' };
  }

  const proDir = path.join(repoRoot, 'pro');
  if (!existsSync(path.join(proDir, '.git'))) {
    return { status: 'unavailable' };
  }
  if (contentSource.kind === 'working-tree') {
    // working-tree 模式已在 tryReadTargetFileContent 中检查过磁盘文件，走到此处说明文件不存在。
    return { status: 'missing' };
  }

  // index（--staged）与 revision 模式统一按主仓 gitlink 指向的 Pro 提交读取，避免误读未暂存的 Pro 工作区。
  const gitlinkSpec = contentSource.kind === 'index' ? ':pro' : `${contentSource.ref}:pro`;
  let proSha = '';
  try {
    proSha = runGit(['rev-parse', '--verify', '--quiet', gitlinkSpec], repoRoot).trim();
  } catch {
    return { status: 'unavailable' };
  }
  if (!proSha) return { status: 'unavailable' };
  try {
    runGit(['cat-file', '-e', `${proSha}^{commit}`], proDir);
  } catch {
    return { status: 'unavailable' };
  }

  const inPro = tryReadGitObject({
    spec: `${proSha}:${relPath.slice('pro/'.length)}`,
    repoRoot: proDir
  });
  return inPro !== undefined ? { status: 'ok', code: inPro } : { status: 'missing' };
};

/**
 * 使用 `espree` 静态解析 `oceanbaseNullSentinelAllowlist.mjs`，拒绝动态表达式与非法导出以防绕过棘轮。
 *
 * @param {string} sourceText
 * @returns {{
 *   ok: true;
 *   entries: Array<{ path: string; line: number; column: number; endLine: number; endColumn: number }>;
 * } | { ok: false; error: string }}
 */
const parseOceanBaseNullSentinelAllowlist = (sourceText) => {
  let ast;
  try {
    ast = espree.parse(sourceText, { ecmaVersion: 'latest', sourceType: 'module', loc: true });
  } catch (error) {
    return {
      ok: false,
      error: `无法解析 ${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH}：${error instanceof Error ? error.message : String(error)}`
    };
  }

  if (ast.body.length !== 1) {
    return {
      ok: false,
      error: `${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH} 只允许包含唯一的 export const ${OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME} 静态声明。`
    };
  }

  const stmt = ast.body[0];
  if (
    stmt.type !== 'ExportNamedDeclaration' ||
    stmt.specifiers.length > 0 ||
    stmt.declaration?.type !== 'VariableDeclaration' ||
    stmt.declaration.declarations.length !== 1 ||
    stmt.declaration.declarations[0].id.type !== 'Identifier' ||
    stmt.declaration.declarations[0].id.name !== OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME ||
    !stmt.declaration.declarations[0].init
  ) {
    return {
      ok: false,
      error: `${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH} 必须且只能直接导出一个 ${OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME} 静态数组。`
    };
  }

  const targetInit = stmt.declaration.declarations[0].init;

  const arrayNode =
    targetInit.type === 'CallExpression' &&
    targetInit.callee.type === 'MemberExpression' &&
    !targetInit.callee.computed &&
    targetInit.callee.object.type === 'Identifier' &&
    targetInit.callee.object.name === 'Object' &&
    targetInit.callee.property.type === 'Identifier' &&
    targetInit.callee.property.name === 'freeze' &&
    targetInit.arguments.length === 1 &&
    targetInit.arguments[0]?.type === 'ArrayExpression'
      ? targetInit.arguments[0]
      : targetInit.type === 'ArrayExpression'
        ? targetInit
        : undefined;

  if (!arrayNode) {
    return {
      ok: false,
      error: `${OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME} 必须为静态字符串数组字面量（或 Object.freeze([...])）。`
    };
  }

  /** @type {Array<{ path: string; line: number; column: number; endLine: number; endColumn: number }>} */
  const entries = [];
  for (const element of arrayNode.elements) {
    if (!element || element.type !== 'Literal' || typeof element.value !== 'string') {
      return {
        ok: false,
        error: `${OB_NULL_SENTINEL_ALLOWLIST_EXPORT_NAME} 仅允许静态字符串字面量元素，禁止展开运算符或动态表达式。`
      };
    }
    entries.push({
      path: element.value,
      line: element.loc.start.line,
      column: element.loc.start.column + 1,
      endLine: element.loc.end.line,
      endColumn: element.loc.end.column + 1
    });
  }

  return { ok: true, entries };
};

/**
 * 创建只包含 `fastgpt/no-ob-null-sentinel-columns` 的最小 Lint 实例，
 * 确保移出白名单的文件不依赖磁盘上 `eslint.config.mjs` 的旧豁免状态，也不受内联 disable 屏蔽。
 *
 * @param {string} cwd
 */
const createStandaloneSentinelEslint = (cwd) => {
  const tsParser = nextTs.find((config) => config.languageOptions?.parser)?.languageOptions?.parser;
  return new ESLint({
    cwd,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ['**/*.{ts,tsx,mts,cts}'],
        linterOptions: { noInlineConfig: true },
        languageOptions: {
          ...(tsParser ? { parser: tsParser } : {}),
          ecmaVersion: 'latest',
          sourceType: 'module'
        },
        plugins: {
          fastgpt: {
            rules: {
              'no-ob-null-sentinel-columns': noObNullSentinelColumnsRule
            }
          }
        },
        rules: {
          [OB_NULL_SENTINEL_RULE_ID]: 'error'
        }
      }
    ]
  });
};

/**
 * @param {string} message
 * @param {{ line?: number; column?: number; endLine?: number; endColumn?: number }} [loc]
 * @returns {import('eslint').Linter.LintMessage}
 */
const createSentinelRatchetError = (message, loc = {}) => ({
  ruleId: OB_NULL_SENTINEL_RULE_ID,
  severity: 2,
  message,
  line: loc.line ?? 0,
  column: loc.column ?? 0,
  ...(loc.endLine !== undefined ? { endLine: loc.endLine } : {}),
  ...(loc.endColumn !== undefined ? { endColumn: loc.endColumn } : {})
});

/**
 * 对比基线与当前哨兵列白名单：
 * - 基线尚不存在该文件（如首次引入 CS-0）时直接跳过；
 * - 拒绝任何新增、回加、重复条目或非静态改写；
 * - 返回相对基线被移出的路径集合，交由调用方按整文件执行本规则。
 *
 * @param {{
 *   repoRoot: string;
 *   eslintCwd: string;
 *   baseRef: string;
 *   contentSource: ReturnType<typeof resolveContentSource>;
 * }} params
 * @returns {{ allowlistErrors: import('eslint').Linter.LintMessage[]; removedEntries: string[] }}
 */
const evaluateOceanBaseNullSentinelRatchet = ({ repoRoot, eslintCwd, baseRef, contentSource }) => {
  // 仅主仓检查读取 `packages/dal/oceanbaseNullSentinelAllowlist.mjs`；`--git-root pro` 不传主仓基线 SHA，
  // Pro 移出项在主仓检查（pro 已初始化时）及 Pro CI 全量 `eslint pro/admin/src/dal` 中兜底。
  if (path.resolve(repoRoot) !== path.resolve(eslintCwd)) {
    return { allowlistErrors: [], removedEntries: [] };
  }

  const baseSource = tryReadGitObject({
    spec: `${baseRef}:${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH}`,
    repoRoot
  });
  if (baseSource === undefined) {
    return { allowlistErrors: [], removedEntries: [] };
  }

  const headSource = tryReadTargetFileContent({
    relPath: OB_NULL_SENTINEL_ALLOWLIST_REL_PATH,
    repoRoot,
    contentSource
  });
  if (headSource === baseSource) {
    return { allowlistErrors: [], removedEntries: [] };
  }

  const baseParsed = parseOceanBaseNullSentinelAllowlist(baseSource);
  if (!baseParsed.ok) {
    return {
      allowlistErrors: [createSentinelRatchetError(`基线校验失败：${baseParsed.error}`)],
      removedEntries: []
    };
  }

  const basePaths = [...new Set(baseParsed.entries.map((entry) => entry.path))];
  if (headSource === undefined) {
    return { allowlistErrors: [], removedEntries: basePaths };
  }

  const headParsed = parseOceanBaseNullSentinelAllowlist(headSource);
  if (!headParsed.ok) {
    return {
      allowlistErrors: [createSentinelRatchetError(headParsed.error)],
      removedEntries: basePaths
    };
  }

  const baseSet = new Set(basePaths);
  const seenHeadPaths = new Set();
  /** @type {import('eslint').Linter.LintMessage[]} */
  const allowlistErrors = [];

  for (const entry of headParsed.entries) {
    if (seenHeadPaths.has(entry.path)) {
      allowlistErrors.push(
        createSentinelRatchetError(
          `${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH} 存在重复条目 "${entry.path}"。`,
          entry
        )
      );
      continue;
    }
    seenHeadPaths.add(entry.path);
    if (!baseSet.has(entry.path)) {
      allowlistErrors.push(
        createSentinelRatchetError(
          `禁止向 ${OB_NULL_SENTINEL_ALLOWLIST_REL_PATH} 新增或回加条目 "${entry.path}"（白名单相对基线只缩不扩）。`,
          entry
        )
      );
    }
  }

  const removedEntries = basePaths.filter((entryPath) => !seenHeadPaths.has(entryPath));
  return { allowlistErrors, removedEntries };
};

/**
 * 收集目标 diff 的新增/修改行号表。
 *
 * @param {{
 *   repoRoot: string;
 *   diffArgs: string[];
 *   staged?: boolean;
 *   base?: string;
 *   workingTree?: boolean;
 *   includeUntracked?: boolean;
 * }} options
 * @returns {Map<string, Set<number>>}
 */
const collectChangedLines = ({
  repoRoot,
  diffArgs,
  staged = false,
  base,
  workingTree = false,
  includeUntracked = true
}) => {
  const diffText = runGit(diffArgs, repoRoot);

  const changedLinesByFile = parseUnifiedDiffAddedLines(diffText);

  if (!staged && (!base || workingTree) && includeUntracked) {
    const untrackedOut = runGit(['ls-files', '--others', '--exclude-standard'], repoRoot);
    for (const rawFile of untrackedOut.split(/\r?\n/)) {
      const relFile = rawFile.trim();
      if (!relFile || !LINTABLE_EXT_RE.test(relFile)) continue;
      const absPath = path.join(repoRoot, relFile);
      if (!existsSync(absPath)) continue;
      const totalLines = readFileSync(absPath, 'utf8').split(/\r?\n/).length;
      const lines = new Set();
      for (let line = 1; line <= totalLines; line += 1) {
        lines.add(line);
      }
      changedLinesByFile.set(relFile, lines);
    }
  }

  return changedLinesByFile;
};

/**
 * 执行 Diff 行级 ESLint 校验并返回结构化结果。
 *
 * @param {{
 *   repoRoot: string;
 *   eslintCwd?: string;
 *   overrideConfigFile?: string;
 *   base?: string;
 *   head?: string;
 *   staged?: boolean;
 *   workingTree?: boolean;
 *   includeUntracked?: boolean;
 *   twoDot?: boolean;
 * }} options
 */
export const runDiffLint = async ({
  repoRoot,
  eslintCwd = repoRoot,
  overrideConfigFile,
  base,
  head,
  staged = false,
  workingTree = false,
  includeUntracked = true,
  twoDot = false
}) => {
  const { baseRef, diffArgs } = resolveDiffTarget({
    repoRoot,
    base,
    head,
    staged,
    workingTree,
    twoDot
  });
  const changedLinesByFile = collectChangedLines({
    repoRoot,
    diffArgs,
    staged,
    base,
    workingTree,
    includeUntracked
  });
  const contentSource = resolveContentSource({ base, head, staged, workingTree });
  const eslint = new ESLint({
    cwd: eslintCwd,
    ...(overrideConfigFile ? { overrideConfigFile } : {})
  });

  /** @type {string[]} */
  const checkedFiles = [];
  /** @type {import('eslint').ESLint.LintResult[]} */
  const rawResults = [];

  for (const relPath of changedLinesByFile.keys()) {
    if (!LINTABLE_EXT_RE.test(relPath)) continue;
    const absPath = path.join(repoRoot, relPath);
    if (await eslint.isPathIgnored(absPath)) continue;

    const code = readTargetFileContent({ relPath, absPath, repoRoot, contentSource });
    if (code === undefined) continue;

    checkedFiles.push(absPath);
    const [result] = await eslint.lintText(code, {
      filePath: absPath,
      warnIgnored: false
    });
    if (result) {
      rawResults.push(result);
    }
  }

  const filteredResults = filterLintResultsByChangedLines({
    results: rawResults,
    changedLinesByFile,
    repoRoot
  });

  const { allowlistErrors, removedEntries } = evaluateOceanBaseNullSentinelRatchet({
    repoRoot,
    eslintCwd,
    baseRef,
    contentSource
  });

  /** @type {string[]} */
  const skippedSubmoduleFiles = [];

  if (removedEntries.length > 0) {
    const sentinelEslint = createStandaloneSentinelEslint(repoRoot);
    const resultIndexByRelPath = new Map(
      filteredResults.map((result, idx) => [toRepoRelativePosix(result.filePath, repoRoot), idx])
    );

    for (const relPath of removedEntries) {
      if (!LINTABLE_EXT_RE.test(relPath)) continue;
      const loaded = readRemovedAllowlistFile({ relPath, repoRoot, contentSource });
      if (loaded.status === 'unavailable') {
        skippedSubmoduleFiles.push(relPath);
        continue;
      }
      if (loaded.status === 'missing') continue;

      const absPath = path.join(repoRoot, relPath);
      const [sentinelResult] = await sentinelEslint.lintText(loaded.code, {
        filePath: absPath
      });
      const sentinelMessages = sentinelResult?.messages ?? [];
      const existingIdx = resultIndexByRelPath.get(relPath);

      if (existingIdx !== undefined) {
        const currentResult = filteredResults[existingIdx];
        const nonSentinelMessages = currentResult.messages.filter(
          (message) => message.ruleId !== OB_NULL_SENTINEL_RULE_ID
        );
        filteredResults[existingIdx] = withLintMessages(currentResult, [
          ...nonSentinelMessages,
          ...sentinelMessages
        ]);
      } else {
        checkedFiles.push(absPath);
        const baseResult =
          sentinelResult ??
          /** @type {import('eslint').ESLint.LintResult} */ ({
            filePath: absPath,
            messages: [],
            suppressedMessages: [],
            errorCount: 0,
            fatalErrorCount: 0,
            warningCount: 0,
            fixableErrorCount: 0,
            fixableWarningCount: 0,
            usedDeprecatedRules: []
          });
        filteredResults.push(withLintMessages(baseResult, sentinelMessages));
        resultIndexByRelPath.set(relPath, filteredResults.length - 1);
      }
    }
  }

  if (allowlistErrors.length > 0) {
    const allowlistAbsPath = path.join(repoRoot, OB_NULL_SENTINEL_ALLOWLIST_REL_PATH);
    if (!checkedFiles.includes(allowlistAbsPath)) {
      checkedFiles.push(allowlistAbsPath);
    }
    filteredResults.push(
      withLintMessages(
        {
          filePath: allowlistAbsPath,
          messages: [],
          suppressedMessages: [],
          errorCount: 0,
          fatalErrorCount: 0,
          warningCount: 0,
          fixableErrorCount: 0,
          fixableWarningCount: 0,
          usedDeprecatedRules: []
        },
        allowlistErrors
      )
    );
  }

  const errorCount = filteredResults.reduce((sum, result) => sum + result.errorCount, 0);
  const warningCount = filteredResults.reduce((sum, result) => sum + result.warningCount, 0);

  return {
    eslint,
    checkedFiles,
    filteredResults,
    errorCount,
    warningCount,
    skippedSubmoduleFiles
  };
};

/**
 * 生成脱敏摘要文本（用于公开 CI 对私有子模块执行增量 ESLint），仅输出文件数、错误计数与公开规则 ID，
 * 不包含任何文件路径或源码片段。
 *
 * @param {{
 *   checkedCount: number;
 *   filteredResults: import('eslint').ESLint.LintResult[];
 *   errorCount: number;
 *   warningCount: number;
 * }} params
 * @returns {string}
 */
export const formatRedactedDiffLintSummary = ({
  checkedCount,
  filteredResults,
  errorCount,
  warningCount
}) => {
  const fatalErrorCount = filteredResults.reduce((sum, result) => sum + result.fatalErrorCount, 0);
  /** @type {Map<string, number>} */
  const errorCountByRule = new Map();
  for (const result of filteredResults) {
    for (const message of result.messages) {
      if (message.severity !== 2) continue;
      const ruleKey = message.ruleId ?? (message.fatal ? 'parsing-error' : 'unknown-rule');
      errorCountByRule.set(ruleKey, (errorCountByRule.get(ruleKey) ?? 0) + 1);
    }
  }

  const lines = [
    `[lint:diff] Checked ${checkedCount} changed file(s): ${errorCount} error(s) (${fatalErrorCount} fatal), ${warningCount} warning(s) on changed lines.`
  ];
  if (errorCountByRule.size > 0) {
    const breakdown = [...errorCountByRule.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([ruleId, count]) => `${ruleId}=${count}`)
      .join(', ');
    lines.push(`[lint:diff] Violated rules (redacted): ${breakdown}`);
  }
  return `${lines.join('\n')}\n`;
};

const main = async () => {
  const eslintCwd = process.cwd();
  const options = parseCliArgs(process.argv.slice(2));
  const repoRoot = options.gitRoot ? path.resolve(eslintCwd, options.gitRoot) : eslintCwd;

  if (!options.staged && !options.base) {
    const envBaseSha = process.env.LINT_DIFF_BASE?.trim();
    if (envBaseSha) {
      options.base = envBaseSha;
    }
  }

  const { eslint, checkedFiles, filteredResults, errorCount, warningCount, skippedSubmoduleFiles } =
    await runDiffLint({
      repoRoot,
      eslintCwd,
      ...options
    });

  if (!options.redactPaths && skippedSubmoduleFiles.length > 0) {
    process.stdout.write(
      `[lint:diff] Skipped full-file sentinel check for unavailable submodule file(s): ${skippedSubmoduleFiles.join(', ')}\n`
    );
  }

  if (checkedFiles.length === 0) {
    process.stdout.write('[lint:diff] No changed TypeScript files to lint.\n');
    return;
  }

  if (options.redactPaths) {
    process.stdout.write(
      formatRedactedDiffLintSummary({
        checkedCount: checkedFiles.length,
        filteredResults,
        errorCount,
        warningCount
      })
    );
    if (errorCount > 0) {
      process.stderr.write(
        '[lint:diff] Diff ESLint failed in redacted mode. Run `pnpm lint:diff --git-root pro --two-dot --base <old> --head <new>` locally to inspect details.\n'
      );
      process.exitCode = 1;
    }
    return;
  }

  if (errorCount > 0 || warningCount > 0) {
    const formatter = await eslint.loadFormatter('stylish');
    const output = await formatter.format(filteredResults);
    if (output.trim().length > 0) {
      process.stdout.write(`${output}\n`);
    }
  }

  process.stdout.write(
    `[lint:diff] Checked ${checkedFiles.length} changed file(s): ${errorCount} error(s), ${warningCount} warning(s) on changed lines.\n`
  );

  if (errorCount > 0) {
    process.exitCode = 1;
  }
};

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const isRedactedCli = process.argv.slice(2).includes('--redact-paths');
  main().catch((error) => {
    if (isRedactedCli) {
      // 脱敏模式下严禁打印原始异常文案或堆栈（ESLint 规则异常与 Git 错误会携带私有源码绝对路径）。
      process.stderr.write(
        '[lint:diff] Diff ESLint aborted with an error in redacted mode. Run `pnpm lint:diff --git-root pro --two-dot --base <old> --head <new>` locally to inspect details.\n'
      );
    } else {
      process.stderr.write(
        `[lint:diff] ${error instanceof Error ? error.stack || error.message : String(error)}\n`
      );
    }
    process.exitCode = 1;
  });
}
