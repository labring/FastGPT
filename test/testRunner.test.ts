import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveTestPlan } from '../scripts/test/run.mjs';

describe('resolveTestPlan', () => {
  it('runs all workspace unit tests sequentially and then repo tests by default', () => {
    const plan = resolveTestPlan();

    expect(plan).toHaveLength(2);
    expect(plan[0]?.args).toEqual(
      expect.arrayContaining([
        '--concurrency=1',
        '--filter=@fastgpt/app',
        '--filter=@fastgpt/dal',
        '--filter=@fastgpt/web',
        '--filter=@fastgpt/workflow-core',
        '--filter=@fastgpt/cli'
      ])
    );
    expect(plan[1]?.args).toContain('vitest.config.mts');
  });

  it.each([
    {
      scopeValue: 'dal',
      filters: ['--filter=@fastgpt/dal']
    },
    {
      scopeValue: 'global,service',
      filters: ['--filter=@fastgpt/global', '--filter=@fastgpt/service']
    },
    {
      scopeValue: 'workflow-core,cli',
      filters: ['--filter=@fastgpt/workflow-core', '--filter=@fastgpt/cli']
    },
    {
      scopeValue: 'sdk,sdk-codegen',
      filters: ['--filter=@fastgpt/sdk', '--filter=@fastgpt-sdk/openapi-codegen']
    }
  ])('filters unit tests to the requested $scopeValue scopes', ({ scopeValue, filters }) => {
    const plan = resolveTestPlan({ scopeValue });

    expect(plan).toHaveLength(1);
    expect(plan[0]?.args.filter((argument: string) => argument.startsWith('--filter='))).toEqual(
      filters
    );
  });

  it('passes the CI coverage opt-out through Turbo to full workspace tests', () => {
    const [command] = resolveTestPlan({ scopeValue: 'web', noCoverageValue: '1' });
    expect(command.args.slice(-3)).toEqual([
      '--filter=@fastgpt/web',
      '--',
      '--coverage.enabled=false'
    ]);
  });

  it('supports optional workflow package scopes used by the CI workflows', () => {
    const workflowScopes = ['workflow-core'];
    const availableScopes = workflowScopes.filter((scope) =>
      existsSync(resolve(process.cwd(), 'packages', scope, 'package.json'))
    );
    const plan = resolveTestPlan({ scopeValue: workflowScopes.join(',') });

    expect(plan).toHaveLength(availableScopes.length > 0 ? 1 : 0);
    availableScopes.forEach((scope) => {
      expect(plan[0]?.args).toContain(`--filter=@fastgpt/${scope}`);
    });
  });

  it('supports repo-only and workspace-only unit tests', () => {
    const repoPlan = resolveTestPlan({ scopeValue: 'repo' });
    expect(repoPlan[0]?.args).toContain('vitest.config.mts');
    expect(repoPlan[0]?.args).not.toContain('--coverage');

    const workspacePlan = resolveTestPlan({ scopeValue: 'workspace' });
    expect(workspacePlan).toHaveLength(1);
    expect(workspacePlan[0]?.args).toContain('--filter=@fastgpt/admin');
  });

  it('routes integration modes to their service commands', () => {
    expect(resolveTestPlan({ modeValue: 'integration' })[0]?.args).toContain('test:integration');
    expect(resolveTestPlan({ modeValue: 'sandbox' })[0]?.args).toContain(
      'test:integration:sandbox'
    );
  });

  it('preserves the former test:all behavior', () => {
    const plan = resolveTestPlan({ modeValue: 'all' });

    expect(plan).toHaveLength(2);
    expect(plan[0]?.args).toContain('--concurrency=1');
    expect(plan[1]?.args).toContain('test:integration');
  });

  it('routes positional paths through the lightweight runner', () => {
    expect(resolveTestPlan({ args: ['test/example.test.ts', '--', '-u'] })).toEqual([
      {
        command: 'node',
        args: ['./scripts/test/light.mjs', 'test/example.test.ts', '--', '-u']
      }
    ]);
  });

  it('rejects unsupported or ambiguous combinations', () => {
    expect(() => resolveTestPlan({ scopeValue: 'unknown' })).toThrow(
      'Unsupported FASTGPT_TEST_SCOPE'
    );
    expect(() => resolveTestPlan({ scopeValue: ' ' })).toThrow('must contain at least one scope');
    expect(() => resolveTestPlan({ modeValue: 'unknown' })).toThrow(
      'Unsupported FASTGPT_TEST_MODE'
    );
    expect(() => resolveTestPlan({ args: ['test'], scopeValue: 'app' })).toThrow(
      'cannot be combined'
    );
    expect(() =>
      resolveTestPlan({ scopeValue: 'global,service', testFilesValue: 'test/a.test.ts' })
    ).toThrow('requires a single unit workspace');
  });

  it('starts MongoMemoryReplSet only for workspaces that require MongoDB', () => {
    const globalPlan = resolveTestPlan({ scopeValue: 'global' });
    expect(globalPlan).toHaveLength(1);
    expect(globalPlan[0]?.command).toBe('pnpm');
    expect(globalPlan[0]?.args).not.toContain('./scripts/test/withMongo.mjs');

    const sdkPlan = resolveTestPlan({ scopeValue: 'sdk,sdk-codegen' });
    expect(sdkPlan).toHaveLength(1);
    expect(sdkPlan[0]?.command).toBe('pnpm');
    expect(sdkPlan[0]?.args).not.toContain('./scripts/test/withMongo.mjs');

    const dalPlan = resolveTestPlan({ scopeValue: 'dal' });
    expect(dalPlan).toHaveLength(1);
    expect(dalPlan[0]?.command).toBe('node');
    expect(dalPlan[0]?.args[0]).toBe('./scripts/test/withMongo.mjs');
  });

  it('routes skip, incremental and full modes from FASTGPT_TEST_PLAN_FILE', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'fastgpt-test-runner-'));
    try {
      const planPath = join(tempDir, 'test-plan.json');
      writeFileSync(
        planPath,
        JSON.stringify({
          scopes: {
            global: {
              mode: 'incremental',
              selectedTests: ['test/common/string/entityId.test.ts'],
              changedCoverageFiles: ['common/string/entityId.ts'],
              needsMongo: false
            },
            service: {
              mode: 'incremental',
              selectedTests: ['test/common/middle/reqFrequencyLimit.test.ts'],
              changedCoverageFiles: [],
              needsMongo: true
            },
            web: {
              mode: 'skip',
              selectedTests: [],
              changedCoverageFiles: [],
              needsMongo: false
            },
            dal: {
              mode: 'full',
              selectedTests: [],
              changedCoverageFiles: [],
              needsMongo: true
            }
          }
        })
      );

      // 1. 无 DB 包增量且有变更源码 → 直跑 vitest + --coverage.include
      const globalPlan = resolveTestPlan({ scopeValue: 'global', planFileValue: planPath });
      expect(globalPlan).toEqual([
        {
          command: 'pnpm',
          args: [
            '--dir',
            'packages/global',
            'exec',
            'vitest',
            'run',
            '-c',
            'vitest.config.ts',
            '--passWithNoTests',
            '--coverage.include=common/string/entityId.ts',
            'test/common/string/entityId.test.ts'
          ]
        }
      ]);

      // 2. DB 包增量且无本包源码变更 → 包 withMongo + 关闭 coverage
      const servicePlan = resolveTestPlan({ scopeValue: 'service', planFileValue: planPath });
      expect(servicePlan[0]?.command).toBe('node');
      expect(servicePlan[0]?.args).toEqual(
        expect.arrayContaining([
          './scripts/test/withMongo.mjs',
          'pnpm',
          '--dir',
          'packages/service',
          '--coverage.enabled=false',
          'test/common/middle/reqFrequencyLimit.test.ts'
        ])
      );

      // 3. skip 模式返回空执行计划
      expect(resolveTestPlan({ scopeValue: 'web', planFileValue: planPath })).toEqual([]);

      // 4. full 模式回退到原有 turbo 全量命令
      const dalPlan = resolveTestPlan({ scopeValue: 'dal', planFileValue: planPath });
      expect(dalPlan[0]?.args).toEqual(
        expect.arrayContaining([
          './scripts/test/withMongo.mjs',
          'turbo',
          'run',
          'test',
          '--filter=@fastgpt/dal'
        ])
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips MongoMemoryReplSet when incremental scope plan marks needsMongo=false', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'fastgpt-test-runner-nodb-'));
    try {
      const planPath = join(tempDir, 'test-plan.json');
      writeFileSync(
        planPath,
        JSON.stringify({
          scopes: {
            app: {
              mode: 'incremental',
              selectedTests: ['test/pageComponents/app/detail/Edit/useDebugFullscreen.test.ts'],
              changedCoverageFiles: ['src/pageComponents/app/detail/Edit/useDebugFullscreen.ts'],
              needsMongo: false
            }
          }
        })
      );

      const appPlan = resolveTestPlan({ scopeValue: 'app', planFileValue: planPath });
      expect(appPlan).toHaveLength(1);
      expect(appPlan[0]?.command).toBe('pnpm');
      expect(appPlan[0]?.args).not.toContain('./scripts/test/withMongo.mjs');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('passes the same incremental filters to Vitest on every shard', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'fastgpt-test-runner-shard-'));
    try {
      const planFileValue = join(tempDir, 'test-plan.json');
      const selectedTests = ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'];
      const app = { mode: 'incremental', selectedTests, needsMongo: true };
      writeFileSync(planFileValue, JSON.stringify({ scopes: { app } }));

      for (const shardValue of ['1/2', '2/2']) {
        const [command] = resolveTestPlan({ scopeValue: 'app', planFileValue, shardValue });
        expect(command.args[0]).toBe('./scripts/test/withMongo.mjs');
        expect(command.args).toContain(`--shard=${shardValue}`);
        expect(command.args).not.toContain('--passWithNoTests');
        expect(command.args.slice(-selectedTests.length)).toEqual(selectedTests);
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('supports FASTGPT_TEST_SHARD for single-workspace sharded full runs and drops --concurrency=1 for Mongo-free workspaces', () => {
    const shardedPlan = resolveTestPlan({ scopeValue: 'service', shardValue: '2/3' });
    expect(shardedPlan).toEqual([
      {
        command: 'node',
        args: [
          './scripts/test/withMongo.mjs',
          'pnpm',
          '--dir',
          'packages/service',
          'exec',
          'vitest',
          'run',
          '-c',
          'vitest.config.ts',
          '--shard=2/3'
        ]
      }
    ]);

    expect(() => resolveTestPlan({ scopeValue: 'global,service', shardValue: '1/2' })).toThrow(
      'FASTGPT_TEST_SHARD requires a single unit workspace'
    );
    const [admin] = resolveTestPlan({
      scopeValue: 'admin',
      shardValue: '2/2',
      noCoverageValue: '1'
    });
    expect(admin.args).toContain('./scripts/test/withMongo.mjs');
    expect(admin.args).toContain('pro/admin');
    expect(admin.args.slice(-2)).toEqual(['--shard=2/2', '--coverage.enabled=false']);

    const mongoFreeMulti = resolveTestPlan({ scopeValue: 'global,web,cli' });
    expect(mongoFreeMulti[0]?.command).toBe('pnpm');
    expect(mongoFreeMulti[0]?.args).not.toContain('--concurrency=1');
  });
});
