import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  evaluatePackageCoverage,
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

      const total = summarizePackageCoverage(dirs, { expectedShards: 2 });
      expect(total).toEqual({
        statements: { total: 3, covered: 2, pct: 66.67 },
        branches: { total: 2, covered: 2, pct: 100 },
        functions: { total: 2, covered: 1, pct: 50 },
        lines: { total: 3, covered: 2, pct: 66.67 }
      });

      const evaluated = evaluatePackageCoverage({
        coverageRoot: root,
        baseName: 'coverage-service',
        expectedShards: 2
      });
      expect(evaluated).toEqual({
        status: 'complete',
        total,
        expectedShards: 2,
        presentShards: [1, 2],
        missingShards: []
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('marks sharded coverage incomplete and hides percentages when any expected shard final is missing', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'fastgpt-merge-cov-missing-'));
    try {
      const shard1 = path.join(root, 'coverage-service-1');
      mkdirSync(shard1, { recursive: true });
      writeFileSync(
        path.join(shard1, 'coverage-final.json'),
        JSON.stringify({
          '/repo/a.ts': {
            statementMap: { '0': { start: { line: 1 } } },
            s: { '0': 1 },
            f: { '0': 1 },
            b: {}
          }
        })
      );
      writeFileSync(
        path.join(shard1, 'coverage-summary.json'),
        JSON.stringify({
          total: {
            statements: { pct: 100 },
            branches: { pct: 100 },
            functions: { pct: 100 },
            lines: { pct: 100 }
          }
        })
      );

      expect(summarizePackageCoverage([shard1], { expectedShards: 2 })).toBeNull();
      expect(
        evaluatePackageCoverage({
          coverageRoot: root,
          baseName: 'coverage-service',
          expectedShards: 3
        })
      ).toEqual({
        status: 'incomplete',
        total: null,
        expectedShards: 3,
        presentShards: [1],
        missingShards: [2, 3]
      });

      // 计划多分片但全部产物目录均缺失（0/3）时同样必须标记为 incomplete，不得退回 Full。
      expect(
        evaluatePackageCoverage({
          coverageRoot: root,
          baseName: 'coverage-app',
          expectedShards: 3
        })
      ).toEqual({
        status: 'incomplete',
        total: null,
        expectedShards: 3,
        presentShards: [],
        missingShards: [1, 2, 3]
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

      const evaluated = evaluatePackageCoverage({
        coverageRoot: root,
        baseName: 'coverage-cli',
        expectedShards: 1
      });
      expect(evaluated.status).toBe('complete');
      expect(evaluated.total?.statements?.pct).toBe(80.5);
      expect(evaluated.total?.lines?.pct).toBe(81.25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
