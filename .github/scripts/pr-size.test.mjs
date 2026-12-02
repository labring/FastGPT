import test from 'node:test';
import assert from 'node:assert/strict';
import { calculatePrSize, isExcludedFile, run, sizeLabelForLines } from './pr-size.mjs';

test('isExcludedFile excludes test files, test directories, and test configs', () => {
  const excluded = [
    'test/cases/service/dataset.test.ts',
    'projects/app/test/api/core/chat/init.test.ts',
    'pro/deploy/tests/smoke.ts',
    'packages/service/__tests__/helper.ts',
    'packages/web/__mocks__/svg.ts',
    'e2e/login.spec.ts',
    'packages/global/common/string/tools.test.tsx',
    'packages/service/core/dataset/controller.spec.mts',
    'vitest.config.mts',
    'packages/service/unit.vitest.config.ts',
    'jest.config.js',
    'tsconfig.test.json',
    '.env.test.local'
  ];

  for (const file of excluded) {
    assert.equal(isExcludedFile(file), true, `Expected test file to be excluded: ${file}`);
  }
});

test('isExcludedFile excludes docs directories and markdown files', () => {
  const excluded = [
    'README.md',
    'CHANGELOG.mdx',
    'document/content/docs/intro.mdx',
    'pro/docs/architecture.txt',
    'pro/browser-sandbox/docs/api.yaml',
    'packages/service/docs/notes.txt',
    'documentation/setup.txt'
  ];

  for (const file of excluded) {
    assert.equal(isExcludedFile(file), true, `Expected doc file to be excluded: ${file}`);
  }
});

test('isExcludedFile retains production code, workflows, and non-test configs', () => {
  const included = [
    'projects/app/src/pages/api/core/dataset/create.ts',
    'packages/service/core/dataset/training/utils.ts',
    'packages/global/common/string/latest.ts',
    'packages/web/components/ContestBanner.tsx',
    'packages/service/core/attestation/verify.ts',
    '.github/workflows/pr-size.yml',
    'tsconfig.json',
    'package.json'
  ];

  for (const file of included) {
    assert.equal(isExcludedFile(file), false, `Expected source file to be counted: ${file}`);
  }
});

test('sizeLabelForLines maps exact threshold boundaries', () => {
  const cases = [
    [0, 'size/XS'],
    [29, 'size/XS'],
    [30, 'size/S'],
    [99, 'size/S'],
    [100, 'size/M'],
    [499, 'size/M'],
    [500, 'size/L'],
    [999, 'size/L'],
    [1000, 'size/XL'],
    [1999, 'size/XL'],
    [2000, 'size/XXL'],
    [2656, 'size/XXL']
  ];

  for (const [lines, expected] of cases) {
    assert.equal(sizeLabelForLines(lines), expected, `lines=${lines}`);
  }
});

test('calculatePrSize ignores test and doc changes when sizing', () => {
  const result = calculatePrSize([
    { filename: 'packages/service/core/dataset/search.ts', additions: 60, deletions: 32 },
    { filename: 'projects/app/test/api/dataset/search.test.ts', additions: 74, deletions: 0 },
    { filename: 'document/content/docs/search.mdx', additions: 120, deletions: 10 }
  ]);

  assert.equal(result.countedLines, 92);
  assert.equal(result.excludedLines, 204);
  assert.equal(result.totalLines, 296);
  assert.equal(result.targetLabel, 'size/S');
});

test('run reconciles existing size labels and preserves non-size labels', async () => {
  const removed = [];
  const added = [];
  const infos = [];
  let summaryWritten = false;

  const github = {
    paginate: async (fn, params) => {
      const res = await fn(params);
      return res.data;
    },
    rest: {
      pulls: {
        listFiles: async () => ({
          data: [
            { filename: 'packages/service/core/a.ts', additions: 50, deletions: 10 },
            { filename: 'test/a.test.ts', additions: 400, deletions: 0 },
            { filename: 'README.md', additions: 80, deletions: 0 }
          ]
        })
      },
      issues: {
        listLabelsOnIssue: async () => ({
          data: [{ name: 'PASS' }, { name: 'size/L' }, { name: 'size/XL' }]
        }),
        removeLabel: async (params) => {
          removed.push(params.name);
        },
        addLabels: async (params) => {
          added.push(...params.labels);
        }
      }
    }
  };

  const summary = {
    addHeading() {
      return summary;
    },
    addTable() {
      return summary;
    },
    addDetails() {
      return summary;
    },
    async write() {
      summaryWritten = true;
    }
  };

  const result = await run({
    github,
    context: { repo: { owner: 'labring', repo: 'FastGPT' }, payload: {} },
    core: { info: (msg) => infos.push(msg), summary },
    pullNumber: 8649
  });

  assert.equal(result.targetLabel, 'size/S');
  assert.deepEqual(removed, ['size/L', 'size/XL']);
  assert.deepEqual(added, ['size/S']);
  assert.equal(summaryWritten, true);
  assert.equal(infos.length, 1);
});

test('run skips label mutations when target size label already matches', async () => {
  const removed = [];
  const added = [];

  const github = {
    rest: {
      pulls: {
        listFiles: async () => ({
          data: [{ filename: 'README.md', additions: 250, deletions: 0 }]
        })
      },
      issues: {
        listLabelsOnIssue: async () => ({
          data: [{ name: 'size/XS' }, { name: 'Reviewing' }]
        }),
        removeLabel: async (params) => {
          removed.push(params.name);
        },
        addLabels: async (params) => {
          added.push(...params.labels);
        }
      }
    }
  };

  const result = await run({
    github,
    context: {
      repo: { owner: 'labring', repo: 'FastGPT' },
      payload: { pull_request: { number: 8650 } }
    },
    core: {}
  });

  assert.equal(result.targetLabel, 'size/XS');
  assert.deepEqual(removed, []);
  assert.deepEqual(added, []);
});
