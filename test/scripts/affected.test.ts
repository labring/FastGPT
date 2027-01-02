import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRepoDependencyIndex,
  computeAffectedTestPlan,
  extractModuleSpecifiers,
  findUnregisteredFsTests,
  formatActionOutputs,
  formatUnregisteredFsGuardError,
  isZeroDbUnitTest,
  parseGitNameStatus,
  resolveModuleSpecifier,
  shouldRunRandomFull
} from '../../scripts/test/affected.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

describe('affected test planner', () => {
  it('extracts static, dynamic, mock and asset specifiers while ignoring strings and comments', () => {
    const sample = `
      // import { ignored1 } from './ignored-line-comment';
      /* export * from './ignored-block-comment'; */
      import './side-effect';
      import {
        alpha,
        type Beta
      } from '@fastgpt/global/core/app/type';
      export { gamma } from './gamma';
      const dyn = await import('@fastgpt/service/common/mongo');
      const req = require('./legacy');
      const resolved = require.resolve('@fastgpt/dal/db/runtime');
      vi.mock('@fastgpt/service/core/chat/controller', () => ({}));
      const actual = await vi.importActual<typeof import('./actual')>('./actual');
      const certUrl = new URL('./fixtures/cert.pem', import.meta.url);
      const fakeMarkdown = "~~~js\\nimport { fake } from './fake-in-string';\\n~~~";
      const fakeTpl = \`import { fake2 } from './fake-in-template'; \${dyn}\`;
    `;

    const specifiers = extractModuleSpecifiers(sample);

    expect(specifiers).toEqual(
      expect.arrayContaining([
        './side-effect',
        '@fastgpt/global/core/app/type',
        './gamma',
        '@fastgpt/service/common/mongo',
        './legacy',
        '@fastgpt/dal/db/runtime',
        '@fastgpt/service/core/chat/controller',
        './actual',
        './fixtures/cert.pem'
      ])
    );
    expect(specifiers).not.toContain('./ignored-line-comment');
    expect(specifiers).not.toContain('./ignored-block-comment');
    expect(specifiers).not.toContain('./fake-in-string');
    expect(specifiers).not.toContain('./fake-in-template');
  });

  it('resolves workspace aliases, package exports and ts-esm .js imports accurately', () => {
    const fileSet = new Set([
      'packages/global/common/string/entityId.ts',
      'packages/service/core/app/controller.ts',
      'packages/workflow-core/src/index.ts',
      'projects/app/src/pages/api/core/app/detail.ts',
      'projects/app/test/helpers/auth.ts',
      'pro/admin/src/service/init.ts',
      'sdk/storage/src/access-link/index.ts',
      'sdk/otel/src/logger-entry.ts',
      'test/utils/env.ts'
    ]);

    expect(
      resolveModuleSpecifier({
        fromFile: 'packages/global/test/a.test.ts',
        specifier: '@/global/common/string/entityId',
        fileSet
      })
    ).toBe('packages/global/common/string/entityId.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'projects/app/test/a.test.ts',
        specifier: '@/pages/api/core/app/detail',
        fileSet
      })
    ).toBe('projects/app/src/pages/api/core/app/detail.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'pro/admin/test/a.test.ts',
        specifier: '@/service/init',
        fileSet
      })
    ).toBe('pro/admin/src/service/init.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'projects/app/test/a.test.ts',
        specifier: '#fastgpt/app/test/helpers/auth.js',
        fileSet
      })
    ).toBe('projects/app/test/helpers/auth.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'cli/test/a.test.ts',
        specifier: '@fastgpt/workflow-core',
        fileSet
      })
    ).toBe('packages/workflow-core/src/index.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'packages/service/test/a.test.ts',
        specifier: '@fastgpt-sdk/storage/access-link',
        fileSet
      })
    ).toBe('sdk/storage/src/access-link/index.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'packages/service/test/a.test.ts',
        specifier: '@fastgpt-sdk/otel/logger',
        fileSet
      })
    ).toBe('sdk/otel/src/logger-entry.ts');

    expect(
      resolveModuleSpecifier({
        fromFile: 'projects/app/test/a.test.ts',
        specifier: '@test/utils/env',
        fileSet
      })
    ).toBe('test/utils/env.ts');
  });

  it('triggers random full regression according to probability threshold (default 5%)', () => {
    expect(shouldRunRandomFull({ fullProbability: 0.05, random: () => 0.0499 })).toBe(true);
    expect(shouldRunRandomFull({ fullProbability: 0.05, random: () => 0.05 })).toBe(false);
    expect(shouldRunRandomFull({ fullProbability: 0.05, random: () => 0.9 })).toBe(false);
    expect(shouldRunRandomFull({ fullProbability: 0, random: () => 0 })).toBe(false);
    expect(shouldRunRandomFull({ fullProbability: 1, random: () => 0.9999 })).toBe(true);
    expect(shouldRunRandomFull({ fullProbability: Number.NaN, random: () => 0 })).toBe(false);
  });

  it('parses git name-status keeping deleted and renamed old paths for dead-import detection', () => {
    const parsed = parseGitNameStatus(
      [
        'M\tpackages/service/a.ts',
        'A\tpackages/service/b.ts',
        'D\tpackages/service/removed.ts',
        'R100\tpackages/service/old.ts\tpackages/service/new.ts'
      ].join('\n')
    );

    expect(parsed.changedPaths).toEqual([
      'packages/service/a.ts',
      'packages/service/b.ts',
      'packages/service/new.ts',
      'packages/service/old.ts',
      'packages/service/removed.ts'
    ]);
    expect(parsed.deletedPaths).toEqual(['packages/service/old.ts', 'packages/service/removed.ts']);
  });

  it('computes precise incremental scope plan, random full, scoped setup full and implicit guards', () => {
    const repoIndex = buildRepoDependencyIndex({ repoRoot: REPO_ROOT });

    // 1. 5% 随机概率命中时触发全局全量
    const randomFull = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/service/common/middle/reqFrequencyLimit.ts'],
      fullProbability: 0.05,
      random: () => 0.02
    });
    expect(randomFull.globalFull).toBe(true);
    expect(randomFull.globalFullReason).toBe('random-full (5% sampling)');
    expect(randomFull.scopes.service.mode).toBe('full');

    // 2. 单文件业务改动精准裁剪：命中对应 service 测试与 DAL AST 守卫，无关 scope 自动 skip
    const narrow = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/service/common/middle/reqFrequencyLimit.ts'],
      fullProbability: 0.05,
      random: () => 0.5
    });
    expect(narrow.globalFull).toBe(false);
    expect(narrow.scopes.service.mode).toBe('incremental');
    expect(narrow.scopes.service.selectedTests).toContain(
      'test/common/middle/reqFrequencyLimit.test.ts'
    );
    expect(narrow.scopes.service.changedCoverageFiles).toEqual([
      'common/middle/reqFrequencyLimit.ts'
    ]);
    expect(narrow.scopes.dal.mode).toBe('incremental');
    expect(narrow.scopes.dal.selectedTests).toEqual(['test/db/package-exports.test.ts']);
    expect(narrow.scopes.global.mode).toBe('skip');
    expect(narrow.scopes.web.mode).toBe('skip');
    expect(narrow.scopes.cli.mode).toBe('skip');
    expect(narrow.runPlannerGuard).toBe(false);

    // 2b. Worker 源码与单测不能被误剪枝，且产物目录 projects/app/worker 仍被排除
    const workerSrcChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/service/worker/readFile/extension/xlsxPreflight.ts']
    });
    expect(workerSrcChange.scopes.service.mode).toBe('incremental');
    expect(workerSrcChange.scopes.service.selectedTests).toContain(
      'test/worker/readFile/extension/xlsxPreflight.test.ts'
    );

    const workerTestChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/service/test/worker/utils.test.ts']
    });
    expect(workerTestChange.scopes.service.mode).toBe('incremental');
    expect(workerTestChange.scopes.service.selectedTests).toContain('test/worker/utils.test.ts');
    expect(workerTestChange.runPlannerGuard).toBe(true);

    expect(repoIndex.existingFileSet.has('packages/service/test/worker/utils.test.ts')).toBe(true);
    expect(
      [...repoIndex.existingFileSet].some((file) => file.startsWith('projects/app/worker/'))
    ).toBe(false);

    // 3. 公共 setup 及其传递依赖（test/mocks 与 test/utils/env.ts）触发挂载该 setup 的 service/app 全量
    const mockChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['test/mocks/common/redis.ts']
    });
    expect(mockChange.globalFull).toBe(false);
    expect(mockChange.scopes.service.mode).toBe('full');
    expect(mockChange.scopes.app.mode).toBe('full');
    expect(mockChange.scopes.global.mode).toBe('skip');
    expect(mockChange.scopes.dal.mode).toBe('skip');
    expect(mockChange.scopes.web.mode).toBe('skip');

    const setupHelperChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['test/utils/env.ts']
    });
    expect(setupHelperChange.globalFull).toBe(false);
    expect(setupHelperChange.scopes.service.mode).toBe('full');
    expect(setupHelperChange.scopes.service.reason).toContain('setup-dependency-changed');
    expect(setupHelperChange.scopes.app.mode).toBe('full');
    expect(setupHelperChange.scopes.global.mode).toBe('skip');
    expect(setupHelperChange.scopes.dal.mode).toBe('skip');

    // 4. eslint.config.mjs 触发 lint-diff、cli 静态检查与 DAL ESLint 规则守卫，不触发全量单测
    const eslintChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['eslint.config.mjs']
    });
    expect(eslintChange.globalFull).toBe(false);
    expect(eslintChange.scopes.cli.mode).toBe('skip');
    expect(eslintChange.scopes.cli.runChecks).toBe(true);
    expect(eslintChange.scopes.dal.mode).toBe('incremental');
    expect(eslintChange.scopes.dal.selectedTests).toEqual(['test/db/package-exports.test.ts']);
    const outputs = formatActionOutputs(eslintChange);
    expect(outputs.run_lint_diff).toBe('true');
    expect(outputs.run_light).toBe('true');
    expect(outputs.run_cli).toBe('true');
    expect(outputs.checks_cli).toBe('true');
    expect(outputs.mode_cli).toBe('skip');
    expect(outputs.run_service).toBe('false');

    // 4b. 仅改动非 scope TS 文件（projects/mcp_server 与 projects/marketplace）→ 仅触发 lint-diff，不触发单测和计划下载
    for (const filePath of [
      'projects/mcp_server/src/index.ts',
      'projects/marketplace/src/pages/api/demo/newRoute.ts'
    ]) {
      const nonScopeChange = computeAffectedTestPlan({
        repoRoot: REPO_ROOT,
        repoIndex,
        changedFiles: [filePath]
      });
      const nonScopeOutputs = formatActionOutputs(nonScopeChange);
      expect(nonScopeChange.globalFull).toBe(false);
      expect(nonScopeOutputs.run_lint_diff).toBe('true');
      expect(nonScopeOutputs.run_light).toBe('true');
      expect(nonScopeOutputs.light_needs_plan).toBe('false');
      expect(nonScopeOutputs.run_app).toBe('false');
      expect(nonScopeOutputs.run_typecheck_app).toBe('false');
      expect(nonScopeOutputs.run_global).toBe('false');
    }

    // 4b-2. App / SDK / packages 变更触发独立 typecheck-app；仅改动 CLI 不触发 typecheck-app
    const sdkTypecheckOutputs = formatActionOutputs(
      computeAffectedTestPlan({
        repoRoot: REPO_ROOT,
        repoIndex,
        changedFiles: ['sdk/storage/src/types.ts']
      })
    );
    expect(sdkTypecheckOutputs.run_typecheck_app).toBe('true');

    const cliOnlyOutputs = formatActionOutputs(
      computeAffectedTestPlan({
        repoRoot: REPO_ROOT,
        repoIndex,
        changedFiles: ['cli/src/index.ts']
      })
    );
    expect(cliOnlyOutputs.run_typecheck_app).toBe('false');

    // 4c. redactProPaths 模式隐藏私有 pro 路径且保持计数与脱敏 reason
    const redacted = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['pro/admin/src/service/secret.ts'],
      redactProPaths: true,
      forceFull: true,
      forceFullReason: 'pro-file-changed (pro/admin/src/service/secret.ts)'
    });
    expect(formatActionOutputs(redacted)).toMatchObject({
      run_light: 'true',
      light_needs_plan: 'false',
      run_typecheck_app: 'true'
    });
    expect(redacted.changedFiles).toEqual([]);
    expect(redacted.changedFileCount).toBe(1);
    expect(redacted.globalFullReason).toBe('pro-file-changed (pro/**)');

    // 4d. Pro 子包（非 admin）TS 变更仍触发 run_pro_lint_diff，且不依赖宿主机是否检出 Pro 目录
    const withAdminFixture = mkdtempSync(path.join(tmpdir(), 'fastgpt-pro-lint-with-admin-'));
    const withoutProFixture = mkdtempSync(path.join(tmpdir(), 'fastgpt-pro-lint-without-pro-'));
    try {
      mkdirSync(path.join(withAdminFixture, 'pro/admin/test'), { recursive: true });
      writeFileSync(path.join(withAdminFixture, 'pro/admin/package.json'), '{"name":"@fastgpt/admin"}\n');

      for (const proSubpackageFile of [
        'pro/browser-sandbox/src/tools/schemas.ts',
        'pro/license-server/src/env.ts',
        'pro/volume-manager/src/env.ts',
        'pro/sso/src/index.ts'
      ]) {
        const withAdminOutputs = formatActionOutputs(
          computeAffectedTestPlan({
            repoRoot: withAdminFixture,
            scopes: ['admin'],
            includePro: true,
            changedFiles: [proSubpackageFile]
          })
        );
        expect(withAdminOutputs.run_pro_lint_diff).toBe('true');
        expect(withAdminOutputs.run_admin).toBe('false');

        const withoutProOutputs = formatActionOutputs(
          computeAffectedTestPlan({
            repoRoot: withoutProFixture,
            scopes: ['admin'],
            includePro: true,
            changedFiles: [proSubpackageFile]
          })
        );
        expect(withoutProOutputs.run_pro_lint_diff).toBe('true');
        expect(withoutProOutputs.run_admin).toBeUndefined();
      }

      const appOnlyProOutputs = formatActionOutputs(
        computeAffectedTestPlan({
          repoRoot: withAdminFixture,
          scopes: ['admin'],
          includePro: true,
          changedFiles: ['projects/app/src/web/common/api/fetch.ts']
        })
      );
      expect(appOnlyProOutputs.run_pro_lint_diff).toBe('false');

      const cliOnlyProOutputs = formatActionOutputs(
        computeAffectedTestPlan({
          repoRoot: withAdminFixture,
          scopes: ['admin'],
          includePro: true,
          changedFiles: ['cli/src/index.ts']
        })
      );
      expect(cliOnlyProOutputs.run_pro_lint_diff).toBe('false');
      expect(cliOnlyProOutputs.run_admin).toBe('false');
    } finally {
      rmSync(withAdminFixture, { recursive: true, force: true });
      rmSync(withoutProFixture, { recursive: true, force: true });
    }

    // 5. 隐式依赖规则：修改 API 路由文件自动命中 OpenAPI contract 守卫与直读测试
    const apiChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['projects/app/src/pages/api/v1/chat/completions.ts']
    });
    expect(apiChange.scopes.global.mode).toBe('incremental');
    expect(apiChange.scopes.global.selectedTests).toContain('test/openapi/sdkContract.test.ts');
    expect(apiChange.scopes.app.selectedTests).toContain(
      'test/api/chat/completionsHistoryFields.test.ts'
    );

    // 6. 隐式依赖规则：修改 i18n JSON 命中 web i18n 测试、静态 loader 校验及 app issueView 测试；
    //    显式放宽比例上限（maxIncrementalRatio: 1）避免真实仓库测试总数漂移导致假失败，
    //    默认 50% 比例升级边界由下方固定 20 测试样本精确验证，并在超单包阈值时升级 full 与分片。
    const i18nChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/web/i18n/zh-CN/app.json'],
      maxIncrementalRatio: 1
    });
    expect(i18nChange.scopes.web.runChecks).toBe(true);
    expect(
      i18nChange.scopes.web.selectedTests.some((f: string) => f.startsWith('test/i18n/'))
    ).toBe(true);
    expect(i18nChange.scopes.app.mode).toBe('incremental');
    expect(i18nChange.scopes.app.selectedTests).toContain(
      'test/web/core/workflow/issueView.test.ts'
    );
    const i18nIncrementalOutputs = formatActionOutputs(i18nChange);
    expect(i18nIncrementalOutputs.run_light).toBe('true');
    expect(i18nIncrementalOutputs.light_needs_plan).toBe('true');

    // 固定 20 测试样本验证默认 50% 扇出比例阈值（10/20 保持 incremental、11/20 升级 full）。
    const ratioTests = Array.from({ length: 20 }, (_, i) => `packages/global/test/t${i}.test.ts`);
    const ratioSrc = 'packages/global/common/ratioSample.ts';
    const ratioFiles = [ratioSrc, ...ratioTests];
    const ratioPlan = (hits: number) =>
      computeAffectedTestPlan({
        repoRoot: REPO_ROOT,
        scopes: ['global'],
        changedFiles: [ratioSrc],
        repoIndex: {
          indexedFiles: ratioFiles,
          existingFileSet: new Set(ratioFiles),
          reverseGraph: new Map([[ratioSrc, new Set(ratioTests.slice(0, hits))]]),
          setupDepsByScope: new Map()
        }
      }).scopes.global;
    expect(ratioPlan(10)).toMatchObject({ mode: 'incremental' });
    expect(ratioPlan(10).selectedTests).toHaveLength(10);
    expect(ratioPlan(11)).toMatchObject({ mode: 'full', reason: expect.stringContaining('fanout-threshold') });

    // 固定边界样本，避免测试总数或 i18n 依赖图变化影响分片断言。
    for (const [count, shards] of [
      [150, 1],
      [151, 2],
      [300, 2],
      [301, 3],
      [450, 3]
    ]) {
      const selectedTests = Array.from({ length: count }, (_, index) => `test/${index}.test.ts`);
      const incremental = { ...i18nChange.scopes.app, selectedTests };
      const outputs = formatActionOutputs({
        ...i18nChange,
        scopes: { app: incremental, service: incremental }
      });
      expect(outputs.shard_count_app).toBe(String(shards));
      expect(JSON.parse(outputs.shards_app)).toEqual([1, 2, 3].slice(0, shards));
      expect(outputs.shards_service).toBe('[1]');
    }

    const i18nChangeUpgrade = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: ['packages/web/i18n/zh-CN/app.json'],
      maxIncrementalFiles: 100
    });
    expect(i18nChangeUpgrade.scopes.app.mode).toBe('full');
    expect(i18nChangeUpgrade.scopes.app.reason).toContain('fanout-threshold');
    const i18nFullOutputs = formatActionOutputs(i18nChangeUpgrade);
    expect(i18nFullOutputs.shard_count_app).toBe('3');
    expect(i18nFullOutputs.shards_app).toBe('[1,2,3]');

    // 7. 仅命中 L0 零数据库单测时增量计划设置 needsMongo=false，跳过 MongoMemoryReplSet 冷启动
    expect(
      isZeroDbUnitTest('app', 'test/pageComponents/app/detail/Edit/hooks/useDebugFullscreen.test.ts')
    ).toBe(true);
    expect(
      isZeroDbUnitTest('app', 'test/pageComponents/admin/settings/subPlansPreservation.test.ts')
    ).toBe(false);
    expect(isZeroDbUnitTest('service', 'test/worker/readFile/parseOffice.test.ts')).toBe(true);
    expect(isZeroDbUnitTest('service', 'test/core/workflow/dispatch/checkpoint.test.ts')).toBe(
      false
    );
    // DB 例外优先级高于 *.unit.test.ts，与 Vitest project exclude 语义严格一致
    expect(isZeroDbUnitTest('service', 'test/core/workflow/dispatch/sample.unit.test.ts')).toBe(
      false
    );

    const pureUiChange = computeAffectedTestPlan({
      repoRoot: REPO_ROOT,
      repoIndex,
      changedFiles: [
        'projects/app/test/pageComponents/app/detail/Edit/hooks/useDebugFullscreen.test.ts'
      ]
    });
    expect(pureUiChange.scopes.app.mode).toBe('incremental');
    expect(pureUiChange.scopes.app.needsMongo).toBe(false);
  });

  it('detects tests referencing deleted source files and skips deleted test files themselves', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'fastgpt-affected-test-'));
    try {
      mkdirSync(path.join(tempRoot, 'packages/global/common'), { recursive: true });
      mkdirSync(path.join(tempRoot, 'packages/global/test'), { recursive: true });
      writeFileSync(
        path.join(tempRoot, 'packages/global/test/consumer.test.ts'),
        "import { gone } from '../common/removed';\nexport const x = gone;\n"
      );

      const plan = computeAffectedTestPlan({
        repoRoot: tempRoot,
        scopes: ['global'],
        changedFiles: ['packages/global/common/removed.ts', 'packages/global/test/deleted.test.ts'],
        deletedFiles: ['packages/global/common/removed.ts', 'packages/global/test/deleted.test.ts']
      });

      expect(plan.scopes.global.mode).toBe('incremental');
      expect(plan.scopes.global.selectedTests).toEqual(['test/consumer.test.ts']);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('guards against unregistered filesystem-scanning tests across main and pro (when present)', () => {
    const hasProAdminTest = existsSync(path.join(REPO_ROOT, 'pro/admin/test'));
    const unregistered = findUnregisteredFsTests({
      repoRoot: REPO_ROOT,
      includePro: hasProAdminTest
    });

    expect(
      unregistered,
      'New fs-reading test files must be registered in IMPLICIT_DEPENDENCY_RULES or KNOWN_SAFE_FS_TESTS in scripts/test/affected.mjs'
    ).toEqual([]);
  });

  it('detects unregistered fs-reading tests in pro/admin/test and enforces requirePro', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'fastgpt-fs-guard-test-'));
    try {
      expect(() =>
        findUnregisteredFsTests({ repoRoot: tempRoot, includePro: true, requirePro: true })
      ).toThrow('Required Pro test directory not found: pro/admin/test');

      mkdirSync(path.join(tempRoot, 'pro/admin/test/custom'), { recursive: true });
      writeFileSync(
        path.join(tempRoot, 'pro/admin/test/custom/unregisteredGuard.test.ts'),
        "import { readFileSync } from 'node:fs';\nexport const content = readFileSync('a.ts', 'utf8');\n"
      );

      expect(findUnregisteredFsTests({ repoRoot: tempRoot, includePro: false })).toEqual([]);
      expect(
        findUnregisteredFsTests({ repoRoot: tempRoot, includePro: true, requirePro: true })
      ).toEqual(['pro/admin/test/custom/unregisteredGuard.test.ts']);

      // 公开 CI 日志脱敏模式：不泄露私有 Pro 路径，保留数量、本地排查命令与公仓路径
      const redactedMsg = formatUnregisteredFsGuardError({
        unregistered: [
          'packages/service/test/custom.test.ts',
          'pro/admin/test/custom/unregisteredGuard.test.ts'
        ],
        redactProPaths: true
      });
      expect(redactedMsg).toContain('packages/service/test/custom.test.ts');
      expect(redactedMsg).toContain('1 redacted Pro test file(s)');
      expect(redactedMsg).toContain(
        'node ./scripts/test/affected.mjs --check-fs-guard --include-pro --require-pro'
      );
      expect(redactedMsg).not.toContain('unregisteredGuard.test.ts');

      const cliRes = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, 'scripts/test/affected.mjs'),
          '--repo-root',
          tempRoot,
          '--check-fs-guard',
          '--include-pro',
          '--require-pro',
          '--redact-pro-paths'
        ],
        { encoding: 'utf8' }
      );
      expect(cliRes.status).toBe(1);
      expect(cliRes.stderr).toContain('1 redacted Pro test file(s)');
      expect(cliRes.stderr).not.toContain('unregisteredGuard.test.ts');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('shards only full Pro runs and skips Mongo only for exact Pro unit tests', () => {
    const repoRoot = mkdtempSync(path.join(tmpdir(), 'fastgpt-admin-units-'));
    try {
      const admin = path.join(repoRoot, 'pro/admin');
      const manifest = 'pro/admin/vitestUnitTests.json';
      const unit = 'pro/admin/test/sample.test.ts';
      const db = 'pro/admin/test/other.test.ts';
      mkdirSync(path.join(admin, 'test'), { recursive: true });
      writeFileSync(path.join(admin, 'package.json'), '{}');
      for (const file of [unit, db]) writeFileSync(path.join(repoRoot, file), '');
      const adminPlan = (...changedFiles: string[]) =>
        computeAffectedTestPlan({ repoRoot, changedFiles, scopes: ['admin'], includePro: true });
      const plan = (...changedFiles: string[]) => adminPlan(...changedFiles).scopes.admin;

      // 旧子模块没有清单，损坏的清单也不能让数据库用例跳过初始化。
      expect(plan(unit).needsMongo).toBe(true);
      writeFileSync(path.join(repoRoot, manifest), 'invalid');
      expect(plan(unit).needsMongo).toBe(true);
      writeFileSync(path.join(repoRoot, manifest), '["test/sample.test.ts"]');
      expect(plan(unit)).toMatchObject({ mode: 'incremental', needsMongo: false });
      expect(plan(unit, db)).toMatchObject({ mode: 'incremental', needsMongo: true });
      expect(plan(manifest).mode).toBe('full');
      expect(plan('test/setup.unit.ts').mode).toBe('full');
      expect(formatActionOutputs(adminPlan(manifest)).shards_admin).toBe('[1,2]');
      expect(formatActionOutputs(adminPlan(unit)).shards_admin).toBe('[1]');
      expect(formatActionOutputs(adminPlan()).shards_admin).toBe('[1]');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('runs cleanly from a sparse scripts/test-only checkout without sibling vitestProjectRules files', () => {
    const sparseRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'fastgpt-sparse-planner-')));
    const targetRepo = realpathSync(mkdtempSync(path.join(tmpdir(), 'fastgpt-sparse-target-')));
    try {
      const sparseScript = path.join(sparseRoot, 'scripts/test/affected.mjs');
      mkdirSync(path.dirname(sparseScript), { recursive: true });
      copyFileSync(path.join(REPO_ROOT, 'scripts/test/affected.mjs'), sparseScript);

      mkdirSync(path.join(targetRepo, 'pro/admin/test'), { recursive: true });
      writeFileSync(
        path.join(targetRepo, 'pro/admin/package.json'),
        '{"name":"@fastgpt/admin"}\n'
      );
      writeFileSync(
        path.join(targetRepo, 'pro/admin/test/sample.test.ts'),
        'export const ok = true;\n'
      );

      const res = spawnSync(
        process.execPath,
        [
          sparseScript,
          '--repo-root',
          targetRepo,
          '--scopes',
          'admin',
          '--include-pro',
          '--force-full',
          '--json'
        ],
        { encoding: 'utf8' }
      );
      expect(res.status, res.stderr).toBe(0);
      const plan = JSON.parse(res.stdout);
      expect(plan.scopes.admin.mode).toBe('full');
      expect(plan.scopes.admin.totalTests).toBe(1);
    } finally {
      rmSync(sparseRoot, { recursive: true, force: true });
      rmSync(targetRepo, { recursive: true, force: true });
    }
  });
});
