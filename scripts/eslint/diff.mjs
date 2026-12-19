#!/usr/bin/env node
// @ts-check

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const LINTABLE_EXT_RE = /\.(?:ts|tsx|mts|cts)$/i;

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

    const errorCount = filteredMessages.filter((message) => message.severity === 2).length;
    const fatalErrorCount = filteredMessages.filter((message) => message.fatal).length;
    const warningCount = filteredMessages.filter((message) => message.severity === 1).length;
    const fixableErrorCount = filteredMessages.filter(
      (message) => message.severity === 2 && message.fix !== undefined
    ).length;
    const fixableWarningCount = filteredMessages.filter(
      (message) => message.severity === 1 && message.fix !== undefined
    ).length;

    return {
      ...result,
      messages: filteredMessages,
      errorCount,
      fatalErrorCount,
      warningCount,
      fixableErrorCount,
      fixableWarningCount
    };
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
 * 收集目标 diff 的新增/修改行号表。
 *
 * @param {{
 *   repoRoot: string;
 *   base?: string;
 *   head?: string;
 *   staged?: boolean;
 *   workingTree?: boolean;
 *   includeUntracked?: boolean;
 *   twoDot?: boolean;
 * }} options
 * @returns {Map<string, Set<number>>}
 */
const collectChangedLines = ({
  repoRoot,
  base,
  head,
  staged = false,
  workingTree = false,
  includeUntracked = true,
  twoDot = false
}) => {
  const diffCommon = ['diff', '--unified=0', '--no-renames', '--diff-filter=ACMR'];
  let diffText = '';

  if (staged) {
    diffText = runGit([...diffCommon, '--cached'], repoRoot);
  } else if (base) {
    if (workingTree) {
      diffText = runGit([...diffCommon, base], repoRoot);
    } else {
      const resolvedHead = head ?? 'HEAD';
      if (twoDot) {
        // 子模块两端快照比较（与 affected.mjs 一致）：确保指针回退至祖先或分叉提交时仍检出真实恢复的改动。
        diffText = runGit([...diffCommon, base, resolvedHead], repoRoot);
      } else {
        try {
          diffText = runGit([...diffCommon, `${base}...${resolvedHead}`], repoRoot);
        } catch {
          // 浅克隆缺少共同祖先时回退两点 diff。
          diffText = runGit([...diffCommon, base, resolvedHead], repoRoot);
        }
      }
    }
  } else {
    diffText = runGit([...diffCommon, 'HEAD'], repoRoot);
  }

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
  const changedLinesByFile = collectChangedLines({
    repoRoot,
    base,
    head,
    staged,
    workingTree,
    includeUntracked,
    twoDot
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

  const errorCount = filteredResults.reduce((sum, result) => sum + result.errorCount, 0);
  const warningCount = filteredResults.reduce((sum, result) => sum + result.warningCount, 0);

  return {
    eslint,
    checkedFiles,
    filteredResults,
    errorCount,
    warningCount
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

  const { eslint, checkedFiles, filteredResults, errorCount, warningCount } = await runDiffLint({
    repoRoot,
    eslintCwd,
    ...options
  });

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
