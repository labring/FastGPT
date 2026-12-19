import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ESLint } from 'eslint';
import { afterEach, describe, expect, it } from 'vitest';
import {
  filterLintResultsByChangedLines,
  formatRedactedDiffLintSummary,
  parseCliArgs,
  parseUnifiedDiffAddedLines,
  runDiffLint
} from '../../scripts/eslint/diff.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const ROOT_ESLINT_CONFIG = path.join(REPO_ROOT, 'eslint.config.mjs');

const runGit = (args: string[], cwd: string) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    }
  }).trim();

const writeRepoFile = (repoDir: string, relPath: string, content: string) => {
  const fullPath = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
};

describe('scripts/eslint/diff', () => {
  const tempDirs: string[] = [];

  const createTempGitRepo = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-eslint-diff-'));
    tempDirs.push(dir);
    runGit(['init', '-q'], dir);
    runGit(['config', 'user.name', 'Test'], dir);
    runGit(['config', 'user.email', 'test@example.com'], dir);
    runGit(['config', 'commit.gpgSign', 'false'], dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses added/modified line numbers across hunks and keeps pure-deletion files with empty sets', () => {
    const diffText = [
      'diff --git a/packages/global/a.ts b/packages/global/a.ts',
      '--- a/packages/global/a.ts',
      '+++ b/packages/global/a.ts',
      '@@ -3,0 +4 @@',
      '+export const a = 1;',
      '@@ -10,2 +11,3 @@',
      '+export const b = 2;',
      '+export const c = 3;',
      '+export const d = 4;',
      '@@ -20,2 +22,0 @@',
      'diff --git a/packages/global/deletedLinesOnly.ts b/packages/global/deletedLinesOnly.ts',
      '--- a/packages/global/deletedLinesOnly.ts',
      '+++ b/packages/global/deletedLinesOnly.ts',
      '@@ -5,1 +4,0 @@',
      '-};',
      'diff --git a/packages/global/removed.ts b/packages/global/removed.ts',
      '--- a/packages/global/removed.ts',
      '+++ /dev/null',
      '@@ -1,5 +0,0 @@'
    ].join('\n');

    const map = parseUnifiedDiffAddedLines(diffText);
    expect([...map.keys()]).toEqual([
      'packages/global/a.ts',
      'packages/global/deletedLinesOnly.ts'
    ]);
    expect([...(map.get('packages/global/a.ts') ?? [])]).toEqual([4, 11, 12, 13]);
    expect([...(map.get('packages/global/deletedLinesOnly.ts') ?? [])]).toEqual([]);
  });

  it('filters ESLint messages to changed lines while retaining fatal and file-level errors', () => {
    const repoRoot = '/repo';
    const changedLinesByFile = new Map([['packages/global/a.ts', new Set([10, 12])]]);
    const rawResults: ESLint.LintResult[] = [
      {
        filePath: path.join(repoRoot, 'packages/global/a.ts'),
        messages: [
          {
            ruleId: 'no-console',
            severity: 2,
            message: 'legacy error',
            line: 3,
            column: 1
          },
          {
            ruleId: 'no-console',
            severity: 2,
            message: 'new error',
            line: 10,
            column: 1
          },
          {
            ruleId: '@typescript-eslint/no-unused-vars',
            severity: 1,
            message: 'new warn',
            line: 12,
            column: 1
          },
          {
            ruleId: null,
            fatal: true,
            severity: 2,
            message: 'Parsing error',
            line: 99,
            column: 1
          },
          {
            ruleId: 'custom/file-level',
            severity: 2,
            message: 'file-level',
            line: 0,
            column: 0
          },
          {
            ruleId: '@typescript-eslint/no-non-null-asserted-optional-chain',
            severity: 2,
            message: 'multiline overlap',
            line: 8,
            endLine: 10,
            column: 1
          },
          {
            ruleId: '@typescript-eslint/no-non-null-asserted-optional-chain',
            severity: 2,
            message: 'multiline untouched',
            line: 20,
            endLine: 22,
            column: 1
          }
        ],
        suppressedMessages: [],
        errorCount: 6,
        fatalErrorCount: 1,
        warningCount: 1,
        fixableErrorCount: 0,
        fixableWarningCount: 0,
        usedDeprecatedRules: []
      }
    ];

    const filtered = filterLintResultsByChangedLines({
      results: rawResults,
      changedLinesByFile,
      repoRoot
    });

    expect(filtered[0]?.messages.map((m) => m.message)).toEqual([
      'new error',
      'new warn',
      'Parsing error',
      'file-level',
      'multiline overlap'
    ]);
    expect(filtered[0]?.errorCount).toBe(4);
    expect(filtered[0]?.fatalErrorCount).toBe(1);
    expect(filtered[0]?.warningCount).toBe(1);
  });

  it('parses CLI flags cleanly and rejects invalid combinations', () => {
    expect(parseCliArgs(['--base', 'origin/main', '--head=HEAD'])).toEqual({
      base: 'origin/main',
      head: 'HEAD',
      gitRoot: undefined,
      staged: false,
      workingTree: false,
      includeUntracked: true,
      redactPaths: false,
      twoDot: false
    });
    expect(
      parseCliArgs([
        '--git-root',
        'pro',
        '--two-dot',
        '--base=old',
        '--head',
        'new',
        '--redact-paths'
      ])
    ).toEqual({
      base: 'old',
      head: 'new',
      gitRoot: 'pro',
      staged: false,
      workingTree: false,
      includeUntracked: true,
      redactPaths: true,
      twoDot: true
    });
    expect(parseCliArgs(['--staged', '--no-untracked'])).toEqual({
      base: undefined,
      head: undefined,
      gitRoot: undefined,
      staged: true,
      workingTree: false,
      includeUntracked: false,
      redactPaths: false,
      twoDot: false
    });
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseCliArgs(['--git-root'])).toThrow(/Missing value for --git-root/);
    expect(() => parseCliArgs(['--staged', '--base', 'main'])).toThrow(
      /--staged cannot be combined/
    );
    expect(() => parseCliArgs(['--staged', '--two-dot'])).toThrow(/--staged cannot be combined/);
    expect(() => parseCliArgs(['--head', 'HEAD'])).toThrow(/--head requires --base/);
    expect(() => parseCliArgs(['--two-dot'])).toThrow(/--two-dot requires --base/);
    expect(() => parseCliArgs(['--base', 'main', '--working-tree', '--two-dot'])).toThrow(
      /--two-dot requires --base/
    );
    expect(() => parseCliArgs(['--base', 'main', '--working-tree', '--head', 'HEAD'])).toThrow(
      /--working-tree cannot be combined/
    );
    expect(() => parseCliArgs(['--base'])).toThrow(/Missing value for --base/);
  });

  it('catches multi-line $lookup conflict regardless of whether pipeline or localField is added in diff', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/lookup.ts';

    // 顺序 1：已有 localField/foreignField，增量仅新增 pipeline 行
    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const stage = {',
        '  $lookup: {',
        "    from: 'users',",
        "    localField: 'uid',",
        "    foreignField: '_id',",
        "    as: 'u'",
        '  }',
        '};',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init lookup with localField'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const stage = {',
        '  $lookup: {',
        "    from: 'users',",
        "    localField: 'uid',",
        "    foreignField: '_id',",
        '    pipeline: [],',
        "    as: 'u'",
        '  }',
        '};',
        ''
      ].join('\n')
    );

    const addPipelineResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(addPipelineResult.errorCount).toBe(1);
    expect(addPipelineResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-mongo-lookup-mixed',
        line: 6
      })
    ]);

    // 顺序 2：已有 pipeline，增量仅新增 localField 行
    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const stage = {',
        '  $lookup: {',
        "    from: 'users',",
        '    pipeline: [],',
        "    as: 'u'",
        '  }',
        '};',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init lookup with pipeline'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const stage = {',
        '  $lookup: {',
        "    from: 'users',",
        "    localField: 'uid',",
        '    pipeline: [],',
        "    as: 'u'",
        '  }',
        '};',
        ''
      ].join('\n')
    );

    const addLocalFieldResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(addLocalFieldResult.errorCount).toBe(1);
    expect(addLocalFieldResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-mongo-lookup-mixed',
        line: 4
      })
    ]);
  });

  it('still parses pure-deletion files to catch fatal syntax errors while ignoring untouched legacy warnings', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/global/core/demo/sample.ts';

    writeRepoFile(
      repoDir,
      relPath,
      ['export var legacyVar = 1;', 'export const ok = () => {', '  return 42;', '};', ''].join(
        '\n'
      )
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init'], repoDir);

    // 纯删除末尾闭合行，制造致命 Parsing error
    writeRepoFile(
      repoDir,
      relPath,
      ['export var legacyVar = 1;', 'export const ok = () => {', '  return 42;', ''].join('\n')
    );

    const brokenResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(brokenResult.checkedFiles).toHaveLength(1);
    expect(brokenResult.errorCount).toBe(1);
    expect(brokenResult.filteredResults[0]?.messages[0]?.fatal).toBe(true);

    // 纯删除有效行后语法仍合法：未改动的 legacyVar 不应阻塞
    writeRepoFile(
      repoDir,
      relPath,
      ['export var legacyVar = 1;', 'export const ok = () => {', '};', ''].join('\n')
    );

    const validDeletionResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(validDeletionResult.checkedFiles).toHaveLength(1);
    expect(validDeletionResult.errorCount).toBe(0);
  });

  it('lints staged index blobs for --staged and target commit blobs for explicit --head', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/global/core/demo/probe.ts';

    writeRepoFile(repoDir, relPath, 'export const probe = 1;\n');
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'base clean'], repoDir);
    const baseSha = runGit(['rev-parse', 'HEAD'], repoDir);

    // 部分暂存：索引里暂存违规 var，但工作区改回合法 const
    writeRepoFile(repoDir, relPath, 'export var stagedProbe = 42;\n');
    runGit(['add', relPath], repoDir);
    writeRepoFile(repoDir, relPath, 'export const stagedProbe = 42;\n');

    const stagedViolation = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      staged: true
    });
    expect(stagedViolation.errorCount).toBe(1);
    expect(stagedViolation.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'no-var',
        line: 1
      })
    ]);

    // 反向场景：索引合法、工作区违规，--staged 必须只看索引并通过
    runGit(['add', relPath], repoDir);
    writeRepoFile(repoDir, relPath, 'export var dirtyWorkingTree = 99;\n');

    const stagedClean = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      staged: true
    });
    expect(stagedClean.errorCount).toBe(0);

    // 显式 --base + --head：提交 B 有违规，随后提交 C 修复且工作区干净，检查 base..B 必须检出 B 的违规
    writeRepoFile(repoDir, relPath, 'export var revProbe = 7;\n');
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'bad commit B'], repoDir);
    const badHeadSha = runGit(['rev-parse', 'HEAD'], repoDir);

    writeRepoFile(repoDir, relPath, 'export const revProbe = 7;\n');
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'fixed commit C'], repoDir);

    const revisionResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: badHeadSha
    });
    expect(revisionResult.errorCount).toBe(1);
    expect(revisionResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'no-var',
        line: 1
      })
    ]);
  });

  it('catches non-null assertion added only on the final line of a multi-line optional chain', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'projects/app/src/service/demo/chain.ts';

    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const pick = (getHandle: () => { getItems: () => { ok: boolean }[] } | undefined) => {',
        '  const item = getHandle()',
        '    ?.getItems()',
        '    .find((entry) => entry.ok);',
        '  return item;',
        '};',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init multiline optional chain'], repoDir);

    // 仅在第 4 行末尾新增 `!`（第 2–3 行未改动），增量门禁必须命中跨行诊断
    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const pick = (getHandle: () => { getItems: () => { ok: boolean }[] } | undefined) => {',
        '  const item = getHandle()',
        '    ?.getItems()',
        '    .find((entry) => entry.ok)!;',
        '  return item;',
        '};',
        ''
      ].join('\n')
    );

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: '@typescript-eslint/no-non-null-asserted-optional-chain',
        line: 2,
        endLine: 4
      })
    ]);
  });

  it('catches newly added blanket eslint-disable and @ts-ignore in diff while ignoring untouched legacy ones', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/directives.ts';

    writeRepoFile(
      repoDir,
      relPath,
      [
        '// @ts-ignore',
        'export const legacyIgnored = 1;',
        '// eslint-disable-next-line no-var',
        'export const legacyDisable = () => {',
        '  var a = 1;',
        '  return a;',
        '};',
        'export const ok = 2;',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init legacy suppressions'], repoDir);

    // 增量仅新增一行 /* eslint-disable */ 与一行 // @ts-ignore，旧行保持不动
    writeRepoFile(
      repoDir,
      relPath,
      [
        '// @ts-ignore',
        'export const legacyIgnored = 1;',
        '// eslint-disable-next-line no-var',
        'export const legacyDisable = () => {',
        '  var a = 1;',
        '  return a;',
        '};',
        '// @ts-ignore',
        '/* eslint-disable */',
        'export const ok = 2;',
        ''
      ].join('\n')
    );

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(result.errorCount).toBe(2);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: '@typescript-eslint/ban-ts-comment',
        line: 8
      }),
      expect.objectContaining({
        ruleId: 'fastgpt/require-eslint-disable-reason',
        line: 9
      })
    ]);
  });

  it('catches adding export on first line of a cross-line >2-param function while ignoring body-only edits to legacy multi-param exports', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/exportedMaxParams.ts';

    const baseLines = [
      'export function legacyMultiParam(',
      '  a: string,',
      '  b: number,',
      '  c: boolean',
      ') {',
      '  const prefix = `${a}:${b}`;',
      '  return c ? prefix : a;',
      '}',
      'const format =',
      '  (a: string, b: number, c: boolean) => {',
      '    return `${a}-${b}-${String(c)}`;',
      '  };',
      'export const useFormat = () => format("x", 1, true);',
      ''
    ];
    writeRepoFile(repoDir, relPath, baseLines.join('\n'));
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init legacy multi-param functions'], repoDir);

    // 1. 仅修改存量多参导出函数内部实现行，不应被未改动的旧签名阻塞
    const bodyOnlyLines = [...baseLines];
    bodyOnlyLines[5] = '  const prefix = `${a}-${b}`;';
    writeRepoFile(repoDir, relPath, bodyOnlyLines.join('\n'));

    const bodyEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(bodyEditResult.errorCount).toBe(0);

    // 2. 仅给跨行 `const format =\n  (a, b, c) => ...` 第一行加 `export`，必须命中 lint:diff
    const exportedCrossLine = [...bodyOnlyLines];
    exportedCrossLine[8] = 'export const format =';
    writeRepoFile(repoDir, relPath, exportedCrossLine.join('\n'));

    const crossLineResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(crossLineResult.errorCount).toBe(1);
    expect(crossLineResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/exported-max-params',
        line: 9,
        endLine: 10
      })
    ]);
  });

  it('catches indirect export { fn } of a legacy 3-param internal function in diff', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/exportedMaxParamsIndirect.ts';

    writeRepoFile(
      repoDir,
      relPath,
      [
        'function internalHelper(a: number, b: number, c: number) {',
        '  return a + b + c;',
        '}',
        'export const useHelper = () => internalHelper(1, 2, 3);',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init internal helper'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'function internalHelper(a: number, b: number, c: number) {',
        '  return a + b + c;',
        '}',
        'export const useHelper = () => internalHelper(1, 2, 3);',
        'export { internalHelper };',
        ''
      ].join('\n')
    );

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/exported-max-params',
        line: 5
      })
    ]);
  });

  it('catches adding variable alias export (export const normalize = format) in diff while ignoring body-only edits', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/exportedMaxParamsAlias.ts';

    const baseLines = [
      'const format = (a: string, b: number, c: boolean) => {',
      '  const sep = "-";',
      '  return `${a}${sep}${b}${sep}${String(c)}`;',
      '};',
      'export const useFormat = () => format("x", 1, true);',
      ''
    ];
    writeRepoFile(repoDir, relPath, baseLines.join('\n'));
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init internal multi-param arrow'], repoDir);

    // 1. 仅新增别名导出行 `export const normalize = format;`，必须命中 lint:diff
    const withAliasLines = [...baseLines.slice(0, -1), 'export const normalize = format;', ''];
    writeRepoFile(repoDir, relPath, withAliasLines.join('\n'));

    const addAliasResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(addAliasResult.errorCount).toBe(1);
    expect(addAliasResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/exported-max-params',
        line: 6
      })
    ]);

    // 2. 将别名导出纳入基线后，仅修改原函数体内部行，不应误报
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'add alias export'], repoDir);
    const bodyEditedLines = [...withAliasLines];
    bodyEditedLines[1] = '  const sep = ":";';
    writeRepoFile(repoDir, relPath, bodyEditedLines.join('\n'));

    const bodyEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(bodyEditResult.errorCount).toBe(0);
  });

  it('catches retargeting a local exported alias from a 2-param fn to a 3-param fn in diff', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/exportedMaxParamsRetargetAlias.ts';

    const baseLines = [
      'const pair = (a: string, b: number) => `${a}-${b}`;',
      'const format = (a: string, b: number, c: boolean) => `${a}-${b}-${String(c)}`;',
      'const normalize = pair;',
      'export const useFormat = () => format("x", 1, true);',
      'export { normalize };',
      ''
    ];
    writeRepoFile(repoDir, relPath, baseLines.join('\n'));
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init exported alias pointing to 2-param fn'], repoDir);

    // 仅将 `const normalize = pair;` 改为 `const normalize = format;`，函数定义行与 `export { normalize };` 均未改
    const retargetedLines = [...baseLines];
    retargetedLines[2] = 'const normalize = format;';
    writeRepoFile(repoDir, relPath, retargetedLines.join('\n'));

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/exported-max-params',
        line: 3
      })
    ]);
  });

  it('decouples multi-line t(getKey(arg) as any) from inner arg edits while catching newly added or modified cast lines', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'projects/app/src/pageComponents/demo/i18nCast.tsx';

    const baseLines = [
      'export const renderLabel = (',
      '  t: (k: string) => string,',
      '  getKey: (v: string) => string,',
      '  arg: string',
      ') =>',
      '  t(',
      '    getKey(',
      '      arg',
      '    ) as any',
      '  );',
      ''
    ];
    writeRepoFile(repoDir, relPath, baseLines.join('\n'));
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init legacy multiline t as any'], repoDir);

    // 仅修改 getKey 内部参数行（第 8 行），未触碰第 9 行 `as any`，不应被误报
    const innerArgEditedLines = [...baseLines];
    innerArgEditedLines[7] = '      arg.trim()';
    writeRepoFile(repoDir, relPath, innerArgEditedLines.join('\n'));

    const innerEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(innerEditResult.errorCount).toBe(0);

    // 修改 `as any` 所在行（第 9 行）或新增一行带 `as any` 的调用，必须精准命中
    const castLineEditedLines = [...innerArgEditedLines];
    castLineEditedLines[8] = '    ) as ParseKeys';
    writeRepoFile(repoDir, relPath, castLineEditedLines.join('\n'));

    const castEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(castEditResult.errorCount).toBe(1);
    expect(castEditResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-t-as-any',
        line: 9,
        endLine: 9
      })
    ]);
  });

  it('catches newly added inner as any on a multi-line chained cast even when outer <ParseKeys> is untouched', async () => {
    const repoDir = createTempGitRepo();
    const chainedRelPath = 'packages/web/components/demo/chainedI18nCast.ts';
    writeRepoFile(
      repoDir,
      chainedRelPath,
      [
        'export const renderChained = (t: (k: ParseKeys) => string, key: string) =>',
        '  t(<ParseKeys>(',
        '    key',
        '  ));',
        ''
      ].join('\n')
    );
    runGit(['add', chainedRelPath], repoDir);
    runGit(['commit', '-q', '-m', 'init legacy multiline angle cast'], repoDir);

    writeRepoFile(
      repoDir,
      chainedRelPath,
      [
        'export const renderChained = (t: (k: ParseKeys) => string, key: string) =>',
        '  t(<ParseKeys>(',
        '    key as any',
        '  ));',
        ''
      ].join('\n')
    );

    const chainedDiffResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    const noTAsAnyMessages =
      chainedDiffResult.filteredResults[0]?.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-t-as-any'
      ) ?? [];
    expect(noTAsAnyMessages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-t-as-any',
        line: 3,
        endLine: 3
      })
    ]);
  });

  it('narrows JSON.parse(...) as T location to the assertion span so editing inner argument lines does not trigger legacy casts', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/jsonParseSpan.ts';

    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'export const parsePayload = (raw: string) =>',
        '  JSON.parse(',
        '    raw.trim()',
        '  ) as Payload;',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init legacy multiline JSON.parse cast'], repoDir);

    // 仅修改多行 JSON.parse 内部入参行，不触碰 as Payload 行 -> 0 error
    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'export const parsePayload = (raw: string) =>',
        '  JSON.parse(',
        '    raw',
        '  ) as Payload;',
        ''
      ].join('\n')
    );

    const innerArgEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(innerArgEditResult.errorCount).toBe(0);

    // 新增或修改 `as T` 所在行 -> 精确命中报错
    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'type NextPayload = { id: string; name?: string };',
        'export const parsePayload = (raw: string) =>',
        '  JSON.parse(',
        '    raw',
        '  ) as NextPayload;',
        ''
      ].join('\n')
    );

    const castLineEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(castLineEditResult.errorCount).toBe(1);
    expect(castLineEditResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-unsafe-type-assertion',
        line: 6,
        endLine: 6
      })
    ]);
  });

  it('catches newly inserted intermediate as unknown cast in multi-line double cast diff', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/doubleCastSpan.ts';

    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const castValue = (v: string | number) =>',
        '  (',
        '    v',
        '  ) as number;',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init valid single cast'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'export const castValue = (v: string | number) =>',
        '  (',
        '    v as unknown',
        '  ) as number;',
        ''
      ].join('\n')
    );

    const result = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-unsafe-type-assertion',
        line: 4,
        endLine: 4
      })
    ]);
  });

  it('attributes multi-line unsafe casts by discrete trigger lines without false positives on middle args or false negatives on callee edits', async () => {
    const repoDir = createTempGitRepo();
    const relPath = 'packages/service/core/demo/discreteTrigger.ts';

    // 方向 ①：(<unknown>\n  JSON.parse(\n    raw\n  )\n) as Payload 仅改中间实参行 -> 0 error
    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'export const parsePayload = (raw: string) =>',
        '  (<unknown>',
        '    JSON.parse(',
        '      raw',
        '    )',
        '  ) as Payload;',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init multiline angle+as double cast'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'export const parsePayload = (raw: string) =>',
        '  (<unknown>',
        '    JSON.parse(',
        '      raw.trim()',
        '    )',
        '  ) as Payload;',
        ''
      ].join('\n')
    );

    const middleArgEditResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(middleArgEditResult.errorCount).toBe(0);

    // 方向 ②：decode(\n  raw\n) as Payload 仅把第 1 行 decode( 改成 JSON.parse( -> 精确命中 1 次报错
    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'declare function decode(input: string): unknown;',
        'export const parsePayload = (raw: string) =>',
        '  decode(',
        '    raw',
        '  ) as Payload;',
        ''
      ].join('\n')
    );
    runGit(['add', relPath], repoDir);
    runGit(['commit', '-q', '-m', 'init valid decode cast'], repoDir);

    writeRepoFile(
      repoDir,
      relPath,
      [
        'type Payload = { id: string };',
        'declare function decode(input: string): unknown;',
        'export const parsePayload = (raw: string) =>',
        '  JSON.parse(',
        '    raw',
        '  ) as Payload;',
        ''
      ].join('\n')
    );

    const calleeSwapResult = await runDiffLint({
      repoRoot: repoDir,
      overrideConfigFile: ROOT_ESLINT_CONFIG
    });
    expect(calleeSwapResult.errorCount).toBe(1);
    expect(calleeSwapResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-unsafe-type-assertion',
        line: 6,
        endLine: 6
      })
    ]);
  });

  it('lints a nested pro sub-repository against root ESLint config and formats redacted summaries without leaking paths', async () => {
    const outerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-eslint-subrepo-'));
    tempDirs.push(outerRoot);
    const proDir = path.join(outerRoot, 'pro');
    fs.mkdirSync(proDir, { recursive: true });
    runGit(['init', '-q'], proDir);
    runGit(['config', 'user.name', 'Test'], proDir);
    runGit(['config', 'user.email', 'test@example.com'], proDir);
    runGit(['config', 'commit.gpgSign', 'false'], proDir);

    const subRelPath = 'browser-sandbox/src/tools/secretTool.ts';
    writeRepoFile(
      proDir,
      subRelPath,
      ['export var legacyUntouched = 1;', 'export const ok = 2;', ''].join('\n')
    );
    runGit(['add', subRelPath], proDir);
    runGit(['commit', '-q', '-m', 'base'], proDir);
    const baseSha = runGit(['rev-parse', 'HEAD'], proDir);

    writeRepoFile(
      proDir,
      subRelPath,
      [
        "import z from 'zod';",
        'export var legacyUntouched = 1;',
        "export const badMode = z.enum(['a', 'b']);",
        ''
      ].join('\n')
    );
    runGit(['add', subRelPath], proDir);
    runGit(['commit', '-q', '-m', 'add raw enum in pro subpackage'], proDir);
    const headSha = runGit(['rev-parse', 'HEAD'], proDir);

    const result = await runDiffLint({
      repoRoot: proDir,
      eslintCwd: outerRoot,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: baseSha,
      head: headSha
    });

    expect(result.checkedFiles).toHaveLength(1);
    expect(result.errorCount).toBe(1);
    expect(result.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-raw-zod-enum',
        line: 3
      })
    ]);

    // 指针回退场景：将干净的新提交回退到含裸 z.enum 的祖先提交，twoDot 模式必须检出恢复的违规（三点 diff 会漏检）。
    writeRepoFile(
      proDir,
      subRelPath,
      [
        "import { strictEnum } from '@fastgpt/global/common/zod/enum';",
        'export var legacyUntouched = 1;',
        "export const cleanMode = strictEnum(['a', 'b'], { reason: '子包模式强校验' });",
        ''
      ].join('\n')
    );
    runGit(['add', subRelPath], proDir);
    runGit(['commit', '-q', '-m', 'migrate enum in pro subpackage'], proDir);
    const cleanHeadSha = runGit(['rev-parse', 'HEAD'], proDir);

    const rollbackTwoDotResult = await runDiffLint({
      repoRoot: proDir,
      eslintCwd: outerRoot,
      overrideConfigFile: ROOT_ESLINT_CONFIG,
      base: cleanHeadSha,
      head: headSha,
      twoDot: true
    });
    expect(rollbackTwoDotResult.checkedFiles).toHaveLength(1);
    expect(rollbackTwoDotResult.errorCount).toBe(1);
    expect(rollbackTwoDotResult.filteredResults[0]?.messages).toEqual([
      expect.objectContaining({
        ruleId: 'fastgpt/no-raw-zod-enum',
        line: 3
      })
    ]);

    const redacted = formatRedactedDiffLintSummary({
      checkedCount: result.checkedFiles.length,
      filteredResults: result.filteredResults,
      errorCount: result.errorCount,
      warningCount: result.warningCount
    });
    expect(redacted).toContain('Checked 1 changed file(s): 1 error(s) (0 fatal), 0 warning(s)');
    expect(redacted).toContain('fastgpt/no-raw-zod-enum=1');
    expect(redacted).not.toContain('secretTool.ts');
    expect(redacted).not.toContain('browser-sandbox');
  });

  it('redacts stdout and stderr on ESLint rule crashes and git errors when --redact-paths is enabled', () => {
    const outerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-eslint-redact-crash-'));
    tempDirs.push(outerRoot);
    const proDir = path.join(outerRoot, 'pro');
    fs.mkdirSync(proDir, { recursive: true });
    runGit(['init', '-q'], proDir);
    runGit(['config', 'user.name', 'Test'], proDir);
    runGit(['config', 'user.email', 'test@example.com'], proDir);
    runGit(['config', 'commit.gpgSign', 'false'], proDir);

    // 构造一个必定抛异常的自定义 flat config，验证 ESLint 附带文件路径的错误堆栈不会泄露到公开 stdout/stderr。
    writeRepoFile(
      outerRoot,
      'eslint.config.mjs',
      [
        'export default [{',
        "  files: ['**/*.ts'],",
        '  plugins: {',
        '    crash: {',
        '      rules: {',
        "        boom: { create: () => ({ Program() { throw new Error('synthetic rule crash'); } }) }",
        '      }',
        '    }',
        '  },',
        "  rules: { 'crash/boom': 'error' }",
        '}];',
        ''
      ].join('\n')
    );

    const secretPath = 'private-subpkg/src/secretFile.ts';
    writeRepoFile(proDir, secretPath, 'export const a = 1;\n');
    runGit(['add', secretPath], proDir);
    runGit(['commit', '-q', '-m', 'base'], proDir);
    const baseSha = runGit(['rev-parse', 'HEAD'], proDir);

    writeRepoFile(proDir, secretPath, 'export const a = 2;\n');
    runGit(['add', secretPath], proDir);
    runGit(['commit', '-q', '-m', 'head'], proDir);
    const headSha = runGit(['rev-parse', 'HEAD'], proDir);

    const diffScript = path.join(REPO_ROOT, 'scripts/eslint/diff.mjs');
    const crashRun = spawnSync(
      process.execPath,
      [
        diffScript,
        '--git-root',
        'pro',
        '--two-dot',
        '--base',
        baseSha,
        '--head',
        headSha,
        '--redact-paths'
      ],
      { cwd: outerRoot, encoding: 'utf8' }
    );
    expect(crashRun.status).toBe(1);
    expect(`${crashRun.stdout}\n${crashRun.stderr}`).not.toContain('private-subpkg');
    expect(`${crashRun.stdout}\n${crashRun.stderr}`).not.toContain('secretFile.ts');
    expect(crashRun.stderr).toContain('redacted mode');

    // Git 失败（不存在的 ref）同样不得向公开 stderr 透传 git 子进程报错路径。
    const gitFailRun = spawnSync(
      process.execPath,
      [
        diffScript,
        '--git-root',
        'pro',
        '--two-dot',
        '--base',
        '0000000000000000000000000000000000000000',
        '--head',
        headSha,
        '--redact-paths'
      ],
      { cwd: outerRoot, encoding: 'utf8' }
    );
    expect(gitFailRun.status).toBe(1);
    expect(`${gitFailRun.stdout}\n${gitFailRun.stderr}`).not.toContain('fatal:');
    expect(`${gitFailRun.stdout}\n${gitFailRun.stderr}`).not.toContain('private-subpkg');
    expect(gitFailRun.stderr).toContain('redacted mode');
  });
});
