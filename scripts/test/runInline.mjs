import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatActionOutputs, SCOPE_CONFIGS } from './affected.mjs';
import { evaluatePackageCoverage } from './mergeCoverage.mjs';
import { resolveTestPlan, runCommand } from './run.mjs';

// 和独立 job 使用同一份计划、Vitest 命令及覆盖率参数，只合并调度和依赖安装。
const planFileValue = resolve('test-plan.json');
const plan = JSON.parse(readFileSync(planFileValue, 'utf8'));
if (formatActionOutputs(plan).run_inline !== 'true') {
  throw new Error('Expected a small incremental test plan');
}

const tasks = [];
const oceanbaseUri = process.env.FASTGPT_TEST_OCEANBASE_URI;
delete process.env.FASTGPT_TEST_OCEANBASE_URI;
for (const [scope, scopePlan] of Object.entries(plan.scopes)) {
  if (scopePlan.mode === 'skip') continue;
  const [command] = resolveTestPlan({ scopeValue: scope, planFileValue });
  if (!command) throw new Error(`Empty incremental test plan for ${scope}`);
  if (scope === 'dal' && oceanbaseUri?.trim()) {
    command.env = {
      ...command.env,
      FASTGPT_TEST_OCEANBASE_URI: oceanbaseUri,
      FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
    };
  }
  tasks.push({ name: scope, ...command });
}

// 某个检查失败时仍等待其他包结束并收集已生成的报告。
const results = await Promise.allSettled(tasks.map(runCommand));
for (const [index, result] of results.entries()) {
  if (result.status === 'rejected') {
    console.error(`::error::${tasks[index].name}: ${result.reason.message}`);
    process.exitCode = 1;
  }
}

const coverageRoot = join(process.env.RUNNER_TEMP, 'inline-coverage');
for (const [scope, scopePlan] of Object.entries(plan.scopes)) {
  if (!scopePlan.changedCoverageFiles.length) continue;
  const source = join(SCOPE_CONFIGS[scope].dir, 'coverage');
  const target = join(coverageRoot, `coverage-${scope}`);
  for (const file of ['coverage-summary.json', 'coverage-final.json']) {
    if (!existsSync(join(source, file))) continue;
    mkdirSync(target, { recursive: true });
    copyFileSync(join(source, file), join(target, file));
  }
}

// 只传汇总值给报告 job，免去它再次检出仓库和下载文件。保留原始制品供排查和回退。
if (process.env.GITHUB_OUTPUT) {
  const scopes = {};
  const coverage = {};
  for (const [scope, { mode, selectedTests, totalTests }] of Object.entries(plan.scopes)) {
    scopes[scope] = { mode, selectedCount: selectedTests.length, totalTests };
    coverage[scope] = evaluatePackageCoverage({ coverageRoot, baseName: `coverage-${scope}` });
  }
  const summary = { plan: { fullProbability: plan.fullProbability, scopes }, coverage };
  appendFileSync(process.env.GITHUB_OUTPUT, `summary=${JSON.stringify(summary)}\n`);
}
