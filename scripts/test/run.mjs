import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCOPE_CONFIGS } from './affected.mjs';

const workspaceFilters = {
  app: '@fastgpt/app',
  admin: '@fastgpt/admin',
  dal: '@fastgpt/dal',
  global: '@fastgpt/global',
  service: '@fastgpt/service',
  web: '@fastgpt/web',
  'workflow-core': '@fastgpt/workflow-core',
  cli: '@fastgpt/cli',
  sdk: '@fastgpt/sdk',
  'sdk-codegen': '@fastgpt-sdk/openapi-codegen'
};
const workspaceScopes = Object.keys(workspaceFilters);
const optionalWorkspaceScopes = new Set(['workflow-core']);
const supportedModes = ['unit', 'integration', 'sandbox', 'all'];

const scopeRequiresMongo = (scope) => Boolean(SCOPE_CONFIGS[scope]?.needsMongo);

const parseListValue = (raw) =>
  (raw ?? '')
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);

const parseUnitScopes = (scopeValue) => {
  const scopes = scopeValue
    ? scopeValue
        .split(',')
        .map((scope) => scope.trim())
        .filter(Boolean)
    : ['all'];

  if (scopes.length === 0) {
    throw new Error('FASTGPT_TEST_SCOPE must contain at least one scope');
  }

  const invalidScopes = scopes.filter(
    (scope) => !workspaceScopes.includes(scope) && !['all', 'workspace', 'repo'].includes(scope)
  );
  if (invalidScopes.length > 0) {
    throw new Error(
      `Unsupported FASTGPT_TEST_SCOPE: ${invalidScopes.join(', ')}. ` +
        `Expected one or more of: all, workspace, repo, ${workspaceScopes.join(', ')}`
    );
  }
  if (scopes.includes('all') && scopes.length > 1) {
    throw new Error('FASTGPT_TEST_SCOPE=all cannot be combined with other scopes');
  }

  const expandedScopes = scopes.flatMap((scope) => {
    if (scope === 'all') return [...workspaceScopes, 'repo'];
    if (scope === 'workspace') return workspaceScopes;
    return scope;
  });

  return [...new Set(expandedScopes)];
};

const wrapWithMongoIfNeeded = ({ needsMongo, command, args }) => {
  if (!needsMongo) {
    return { command, args };
  }
  return {
    command: 'node',
    args: ['./scripts/test/withMongo.mjs', command, ...args]
  };
};

/**
 * 为单一 workspace 构造差量 Vitest 执行命令：
 * - 有本包变更源码时，通过 `--coverage.include` 只统计本轮变更源码的 Diff 覆盖率；
 * - 无本包变更源码（例如仅上游变动触发回归）时，关闭 coverage 避免产出 0% 误导报告。
 */
const buildIncrementalWorkspaceCommand = ({
  scope,
  selectedTests,
  changedCoverageFiles,
  disableCoverage = false,
  shard,
  needsMongo
}) => {
  const config = SCOPE_CONFIGS[scope];
  if (config === undefined) {
    throw new Error(`Incremental execution is not supported for scope: ${scope}`);
  }

  const coverageArgs =
    !disableCoverage && changedCoverageFiles.length > 0
      ? changedCoverageFiles.map((file) => `--coverage.include=${file}`)
      : ['--coverage.enabled=false'];

  const command = wrapWithMongoIfNeeded({
    needsMongo: needsMongo ?? config.needsMongo,
    command: 'pnpm',
    args: [
      '--dir',
      config.dir,
      'exec',
      'vitest',
      'run',
      '-c',
      config.configFile,
      '--passWithNoTests',
      ...(shard ? [`--shard=${shard}`] : []),
      ...coverageArgs,
      ...selectedTests
    ]
  });
  // DAL globalSetup 在没有外部 URI 时也会启动副本集，零库计划须同时关闭它。
  return scope === 'dal' && needsMongo === false
    ? { ...command, env: { FASTGPT_TEST_NO_SHARED_MONGO: '1' } }
    : command;
};

const buildShardedWorkspaceCommand = ({ scope, shard, disableCoverage = false }) => {
  const config = SCOPE_CONFIGS[scope];
  if (config === undefined) {
    throw new Error(`Sharded execution is not supported for scope: ${scope}`);
  }
  const coverageArgs = disableCoverage ? ['--coverage.enabled=false'] : [];
  return wrapWithMongoIfNeeded({
    needsMongo: config.needsMongo,
    command: 'pnpm',
    args: [
      '--dir',
      config.dir,
      'exec',
      'vitest',
      'run',
      '-c',
      config.configFile,
      `--shard=${shard}`,
      ...coverageArgs
    ]
  });
};

const readScopePlanFromFile = ({ planFileValue, scope }) => {
  const planPath = resolve(process.cwd(), planFileValue);
  const parsed = JSON.parse(readFileSync(planPath, 'utf8'));
  const scopePlan = parsed?.scopes?.[scope];
  if (scopePlan === undefined) {
    throw new Error(`Test plan file ${planFileValue} does not contain scope "${scope}"`);
  }
  return scopePlan;
};

/**
 * Resolve the root test mode and scope into an ordered execution plan.
 * @param {{
 *   args?: string[];
 *   modeValue?: string;
 *   scopeValue?: string;
 *   planFileValue?: string;
 *   testFilesValue?: string;
 *   coverageFilesValue?: string;
 *   noCoverageValue?: string;
 *   shardValue?: string;
 * }} [options]
 */
export const resolveTestPlan = ({
  args = [],
  modeValue,
  scopeValue,
  planFileValue,
  testFilesValue,
  coverageFilesValue,
  noCoverageValue,
  shardValue
} = {}) => {
  if (args.length > 0) {
    if (modeValue || scopeValue || planFileValue || testFilesValue) {
      throw new Error(
        'Test paths cannot be combined with FASTGPT_TEST_MODE, FASTGPT_TEST_SCOPE, FASTGPT_TEST_PLAN_FILE, or FASTGPT_TEST_FILES'
      );
    }
    return [{ command: 'node', args: ['./scripts/test/light.mjs', ...args] }];
  }

  const mode = modeValue?.trim() || 'unit';
  if (!supportedModes.includes(mode)) {
    throw new Error(
      `Unsupported FASTGPT_TEST_MODE: ${mode}. Expected one of: ${supportedModes.join(', ')}`
    );
  }

  if (mode === 'integration') {
    if (scopeValue && scopeValue.trim() !== 'service') {
      throw new Error(
        'FASTGPT_TEST_MODE=integration currently supports only FASTGPT_TEST_SCOPE=service'
      );
    }
    return [
      {
        command: 'pnpm',
        args: ['exec', 'turbo', 'run', 'test:integration', '--filter=@fastgpt/service']
      }
    ];
  }

  if (mode === 'sandbox') {
    if (scopeValue) {
      throw new Error('FASTGPT_TEST_MODE=sandbox does not accept FASTGPT_TEST_SCOPE');
    }
    return [
      {
        command: 'pnpm',
        args: ['--dir', 'packages/service', 'test:integration:sandbox']
      }
    ];
  }

  if (mode === 'all' && scopeValue) {
    throw new Error('FASTGPT_TEST_MODE=all does not accept FASTGPT_TEST_SCOPE');
  }

  const unitScopes = parseUnitScopes(mode === 'all' ? 'workspace' : scopeValue);
  const selectedWorkspaces = unitScopes.filter(
    (scope) =>
      scope in workspaceFilters &&
      (!optionalWorkspaceScopes.has(scope) ||
        existsSync(resolve(process.cwd(), 'packages', scope, 'package.json')))
  );

  const disableCoverage = ['1', 'true', 'yes'].includes(
    (noCoverageValue ?? '').trim().toLowerCase()
  );

  // 1. 若通过测试计划文件或显式测试文件清单进入差量模式，仅针对单个 workspace 精确执行。
  const trimmedPlanFile = planFileValue?.trim();
  const explicitTestFiles = parseListValue(testFilesValue);

  if (trimmedPlanFile || explicitTestFiles.length > 0) {
    if (selectedWorkspaces.length !== 1 || unitScopes.includes('repo') || mode !== 'unit') {
      throw new Error(
        'FASTGPT_TEST_PLAN_FILE / FASTGPT_TEST_FILES requires a single unit workspace FASTGPT_TEST_SCOPE'
      );
    }
    const targetScope = selectedWorkspaces[0];

    if (trimmedPlanFile) {
      const scopePlan = readScopePlanFromFile({
        planFileValue: trimmedPlanFile,
        scope: targetScope
      });
      if (scopePlan.mode === 'skip') {
        return [];
      }
      if (scopePlan.mode === 'incremental') {
        if (!Array.isArray(scopePlan.selectedTests) || scopePlan.selectedTests.length === 0) {
          return [];
        }
        return [
          buildIncrementalWorkspaceCommand({
            scope: targetScope,
            selectedTests: scopePlan.selectedTests,
            changedCoverageFiles: scopePlan.changedCoverageFiles ?? [],
            disableCoverage,
            shard: shardValue?.trim(),
            needsMongo: scopePlan.needsMongo
          })
        ];
      }
      // scopePlan.mode === 'full' 时继续沿下方全量分支执行。
    } else {
      return [
        buildIncrementalWorkspaceCommand({
          scope: targetScope,
          selectedTests: explicitTestFiles,
          changedCoverageFiles: parseListValue(coverageFilesValue),
          disableCoverage
        })
      ];
    }
  }

  const trimmedShard = shardValue?.trim();
  if (trimmedShard) {
    if (selectedWorkspaces.length !== 1 || unitScopes.includes('repo') || mode !== 'unit') {
      throw new Error('FASTGPT_TEST_SHARD requires a single unit workspace FASTGPT_TEST_SCOPE');
    }
    return [
      buildShardedWorkspaceCommand({
        scope: selectedWorkspaces[0],
        shard: trimmedShard,
        disableCoverage
      })
    ];
  }

  const plan = [];

  // 2. 全量 workspace 测试仅在包含 Mongo 依赖包时启动共享 MongoMemoryReplSet；
  //    纯无库多包并发执行以充分利用多核，含 Mongo 包维持 --concurrency=1 防止争抢单一测试库。
  if (selectedWorkspaces.length > 0) {
    const needsMongo = selectedWorkspaces.some(scopeRequiresMongo);
    plan.push(
      wrapWithMongoIfNeeded({
        needsMongo,
        command: 'pnpm',
        args: [
          'exec',
          'turbo',
          'run',
          'test',
          ...(needsMongo ? ['--concurrency=1'] : []),
          ...selectedWorkspaces.map((scope) => `--filter=${workspaceFilters[scope]}`)
        ]
      })
    );
  }

  if (unitScopes.includes('repo')) {
    plan.push({
      command: 'pnpm',
      args: ['exec', 'vitest', 'run', '--config', 'vitest.config.mts', '--passWithNoTests']
    });
  }

  if (mode === 'all') {
    plan.push({
      command: 'pnpm',
      args: ['exec', 'turbo', 'run', 'test:integration', '--filter=@fastgpt/service']
    });
  }

  return plan;
};

export const runCommand = ({ command, args, env }) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: 'inherit'
    });

    child.once('error', rejectPromise);
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolvePromise();
        return;
      }
      rejectPromise(
        new Error(
          signal
            ? `${command} terminated by signal ${signal}`
            : `${command} exited with code ${code ?? 1}`
        )
      );
    });
  });

const run = async () => {
  const plan = resolveTestPlan({
    args: process.argv.slice(2),
    modeValue: process.env.FASTGPT_TEST_MODE,
    scopeValue: process.env.FASTGPT_TEST_SCOPE,
    planFileValue: process.env.FASTGPT_TEST_PLAN_FILE,
    testFilesValue: process.env.FASTGPT_TEST_FILES,
    coverageFilesValue: process.env.FASTGPT_TEST_COVERAGE_FILES,
    noCoverageValue: process.env.FASTGPT_TEST_NO_COVERAGE,
    shardValue: process.env.FASTGPT_TEST_SHARD
  });

  if (plan.length === 0) {
    console.log(
      `[fastgpt-test] No test commands to run for scope="${process.env.FASTGPT_TEST_SCOPE ?? 'all'}".`
    );
    return;
  }

  for (const command of plan) {
    await runCommand(command);
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
