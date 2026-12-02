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
 * 解析 `git diff --unified=0 --no-renames` 输出，提取每个目标文件的新增/修改行号集合（1-based）。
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
      const target = rawLine.slice(4).trim();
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
 * 按变更行号过滤 ESLint 结果：
 * - 语法解析致命错误（`fatal`）和文件级无行号错误始终保留；
 * - 其余消息仅保留命中变更行号集合的诊断（避免修改老文件 1 行被未改动旧行阻塞）。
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
      return changedLines?.has(message.line) ?? false;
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
 * 解析命令行参数。
 *
 * @param {string[]} argv
 */
export const parseCliArgs = (argv) => {
  let base = /** @type {string | undefined} */ (undefined);
  let head = /** @type {string | undefined} */ (undefined);
  let staged = false;
  let workingTree = false;
  let includeUntracked = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--staged') {
      staged = true;
    } else if (arg === '--working-tree') {
      workingTree = true;
    } else if (arg === '--no-untracked') {
      includeUntracked = false;
    } else if (arg === '--base') {
      base = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--head') {
      head = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--head=')) {
      head = arg.slice('--head='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { base, head, staged, workingTree, includeUntracked };
};

/**
 * @param {string[]} gitArgs
 * @param {string} cwd
 */
const runGit = (gitArgs, cwd) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...gitArgs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024
  });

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
 * }} options
 * @returns {Map<string, Set<number>>}
 */
const collectChangedLines = ({
  repoRoot,
  base,
  head,
  staged = false,
  workingTree = false,
  includeUntracked = true
}) => {
  const diffCommon = ['diff', '--unified=0', '--no-renames', '--diff-filter=ACMR'];
  let diffText = '';

  if (staged) {
    diffText = runGit([...diffCommon, '--cached'], repoRoot);
  } else if (base) {
    const range = workingTree ? [base] : [`${base}...${head ?? 'HEAD'}`];
    diffText = runGit([...diffCommon, ...range], repoRoot);
  } else {
    diffText = runGit([...diffCommon, 'HEAD'], repoRoot);
  }

  const changedLinesByFile = parseUnifiedDiffAddedLines(diffText);

  if (!staged && !base && includeUntracked) {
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

const main = async () => {
  const repoRoot = process.cwd();
  const options = parseCliArgs(process.argv.slice(2));

  if (!options.staged && !options.base) {
    const envBaseSha = process.env.LINT_DIFF_BASE?.trim();
    if (envBaseSha) {
      options.base = envBaseSha;
    }
  }

  const changedLinesByFile = collectChangedLines({ repoRoot, ...options });
  const eslint = new ESLint({ cwd: repoRoot });

  /** @type {string[]} */
  const filesToLint = [];
  for (const [relPath, lines] of changedLinesByFile.entries()) {
    if (lines.size === 0) continue;
    if (!LINTABLE_EXT_RE.test(relPath)) continue;
    const absPath = path.join(repoRoot, relPath);
    if (!existsSync(absPath)) continue;
    if (await eslint.isPathIgnored(absPath)) continue;
    filesToLint.push(absPath);
  }

  if (filesToLint.length === 0) {
    process.stdout.write('[lint:diff] No changed TypeScript files to lint.\n');
    return;
  }

  const rawResults = await eslint.lintFiles(filesToLint);
  const filteredResults = filterLintResultsByChangedLines({
    results: rawResults,
    changedLinesByFile,
    repoRoot
  });

  const errorCount = filteredResults.reduce((sum, result) => sum + result.errorCount, 0);
  const warningCount = filteredResults.reduce((sum, result) => sum + result.warningCount, 0);

  if (errorCount > 0 || warningCount > 0) {
    const formatter = await eslint.loadFormatter('stylish');
    const output = await formatter.format(filteredResults);
    if (output.trim().length > 0) {
      process.stdout.write(`${output}\n`);
    }
  }

  process.stdout.write(
    `[lint:diff] Checked ${filesToLint.length} changed file(s): ${errorCount} error(s), ${warningCount} warning(s) on changed lines.\n`
  );

  if (errorCount > 0) {
    process.exitCode = 1;
  }
};

const isDirectEntry =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  main().catch((error) => {
    process.stderr.write(
      `[lint:diff] ${error instanceof Error ? error.stack || error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
}
