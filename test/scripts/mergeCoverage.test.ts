import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findPackageCoverageDirs,
  summarizePackageCoverage
} from '../../scripts/test/mergeCoverage.mjs';

describe('mergeCoverage', () => {
  it('merges Istanbul coverage-final.json files across sharded artifact directories', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fastgpt-merge-cov-'));
    try {
      const shard1 = path.join(root, 'coverage-service-1');
      const shard2 = path.join(root, 'coverage-service-2');
      mkdirSync(shard1, { recursive: true });
      mkdirSync(shard2, { recursive: true });

      writeFileSync(
        path.join(shard1, 'coverage-final.json'),
        JSON.stringify({
          '/repo/a.ts': {
            statementMap: { '0': { start: { line: 1 } }, '1': { start: { line: 2 } } },
            s: { '0': 1, '1': 0 },
            f: { '0': 1 },
            b: { '0': [1, 0] }
          }
        })
      );
      writeFileSync(
        path.join(shard2, 'coverage-final.json'),
        JSON.stringify({
          '/repo/a.ts': {
            statementMap: { '0': { start: { line: 1 } }, '1': { start: { line: 2 } } },
            s: { '0': 0, '1': 2 },
            f: { '0': 0 },
            b: { '0': [0, 3] }
          },
          '/repo/b.ts': {
            statementMap: { '0': { start: { line: 10 } } },
            s: { '0': 0 },
            f: { '0': 0 },
            b: {}
          }
        })
      );

      const dirs = findPackageCoverageDirs(root, 'coverage-service');
      expect(dirs).toEqual([shard1, shard2]);

      const total = summarizePackageCoverage(dirs);
      expect(total).toEqual({
        statements: { total: 3, covered: 2, pct: 66.67 },
        branches: { total: 2, covered: 2, pct: 100 },
        functions: { total: 2, covered: 1, pct: 50 },
        lines: { total: 3, covered: 2, pct: 66.67 }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads coverage-summary.json directly for single-artifact packages without coverage-final.json', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fastgpt-merge-cov-single-'));
    try {
      const cliDir = path.join(root, 'coverage-cli');
      mkdirSync(cliDir, { recursive: true });
      writeFileSync(
        path.join(cliDir, 'coverage-summary.json'),
        JSON.stringify({
          total: {
            statements: { pct: 80.5 },
            branches: { pct: 70.0 },
            functions: { pct: 90.0 },
            lines: { pct: 81.25 }
          }
        })
      );

      const total = summarizePackageCoverage(findPackageCoverageDirs(root, 'coverage-cli'));
      expect(total?.statements?.pct).toBe(80.5);
      expect(total?.lines?.pct).toBe(81.25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
