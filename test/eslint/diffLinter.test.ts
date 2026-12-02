import path from 'node:path';
import type { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import {
  filterLintResultsByChangedLines,
  parseCliArgs,
  parseUnifiedDiffAddedLines
} from '../../scripts/eslint/diff.mjs';

describe('scripts/eslint/diff', () => {
  it('parses added/modified line numbers across hunks and ignores deletions', () => {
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
      'diff --git a/packages/global/removed.ts b/packages/global/removed.ts',
      '--- a/packages/global/removed.ts',
      '+++ /dev/null',
      '@@ -1,5 +0,0 @@'
    ].join('\n');

    const map = parseUnifiedDiffAddedLines(diffText);
    expect([...map.keys()]).toEqual(['packages/global/a.ts']);
    expect([...(map.get('packages/global/a.ts') ?? [])]).toEqual([4, 11, 12, 13]);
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
          }
        ],
        suppressedMessages: [],
        errorCount: 4,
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
      'file-level'
    ]);
    expect(filtered[0]?.errorCount).toBe(3);
    expect(filtered[0]?.fatalErrorCount).toBe(1);
    expect(filtered[0]?.warningCount).toBe(1);
  });

  it('parses CLI flags cleanly', () => {
    expect(parseCliArgs(['--base', 'origin/main', '--head=HEAD'])).toEqual({
      base: 'origin/main',
      head: 'HEAD',
      staged: false,
      workingTree: false,
      includeUntracked: true
    });
    expect(parseCliArgs(['--staged', '--no-untracked'])).toEqual({
      base: undefined,
      head: undefined,
      staged: true,
      workingTree: false,
      includeUntracked: false
    });
    expect(() => parseCliArgs(['--bogus'])).toThrow(/Unknown argument/);
  });
});
