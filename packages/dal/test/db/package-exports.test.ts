import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { findBlockedPrivateDalImportsInSource } from '../../privateBoundary.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

const PUBLIC_DAL_REPO_SPECIFIERS = [
  '@fastgpt/dal/db/repos/registry',
  '@fastgpt/dal/db/repos/appLogKeys/repo',
  '@fastgpt/dal/db/repos/appLogKeys/repo.type',
  '@fastgpt/dal/db/repos/appRecord/repo',
  '@fastgpt/dal/db/repos/appRecord/repo.type',
  '@fastgpt/dal/db/repos/appRegistration/repo',
  '@fastgpt/dal/db/repos/appRegistration/repo.type',
  '@fastgpt/dal/db/repos/countLimit/repo',
  '@fastgpt/dal/db/repos/countLimit/repo.type',
  '@fastgpt/dal/db/repos/dataset/repo',
  '@fastgpt/dal/db/repos/dataset/repo.type',
  '@fastgpt/dal/db/repos/datasetCollection/repo',
  '@fastgpt/dal/db/repos/datasetCollection/repo.type',
  '@fastgpt/dal/db/repos/datasetCollectionTag/repo',
  '@fastgpt/dal/db/repos/datasetCollectionTag/repo.type',
  '@fastgpt/dal/db/repos/datasetQaTraining/repo',
  '@fastgpt/dal/db/repos/datasetQaTraining/repo.type',
  '@fastgpt/dal/db/repos/user/repo',
  '@fastgpt/dal/db/repos/user/repo.type',
  '@fastgpt/dal/db/repos/teamMember/repo',
  '@fastgpt/dal/db/repos/teamMember/repo.type',
  '@fastgpt/dal/db/repos/memberGroup/repo',
  '@fastgpt/dal/db/repos/memberGroup/repo.type',
  '@fastgpt/dal/db/repos/org/repo',
  '@fastgpt/dal/db/repos/org/repo.type',
  '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo',
  '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type',
  '@fastgpt/dal/db/repos/moderationRecord/repo',
  '@fastgpt/dal/db/repos/moderationRecord/repo.type',
  '@fastgpt/dal/db/repos/openApiTag/repo',
  '@fastgpt/dal/db/repos/openApiTag/repo.type',
  '@fastgpt/dal/db/repos/s3DownloadAlias/repo',
  '@fastgpt/dal/db/repos/s3DownloadAlias/repo.type',
  '@fastgpt/dal/db/repos/timerLock/repo',
  '@fastgpt/dal/db/repos/timerLock/repo.type',
  '@fastgpt/dal/db/repos/ttsBuffer/repo',
  '@fastgpt/dal/db/repos/ttsBuffer/repo.type',
  '@fastgpt/dal/db/repos/teamInstalledPlugin/repo',
  '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type',
  '@fastgpt/dal/db/repos/image/repo',
  '@fastgpt/dal/db/repos/image/repo.type',
  '@fastgpt/dal/db/repos/llmRequestRecord/repo',
  '@fastgpt/dal/db/repos/llmRequestRecord/repo.type'
] as const;

const PRIVATE_DAL_REPO_SPECIFIERS = [
  '@fastgpt/dal/db/repos/appLogKeys/mongo/repo',
  '@fastgpt/dal/db/repos/appLogKeys/mongo/schema',
  '@fastgpt/dal/db/repos/appLogKeys/oceanbase/repo',
  '@fastgpt/dal/db/repos/appRecord/mongo/repo',
  '@fastgpt/dal/db/repos/appRecord/mongo/schema',
  '@fastgpt/dal/db/repos/appRecord/oceanbase/repo',
  '@fastgpt/dal/db/repos/appRegistration/mongo/repo',
  '@fastgpt/dal/db/repos/appRegistration/mongo/repo.ts',
  '@fastgpt/dal/db/repos/appRegistration/mongo/schema',
  '@fastgpt/dal/db/repos/appRegistration/mongo',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase/repo',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase/repo.ts',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase/table',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase',
  '@fastgpt/dal/db/repos/countLimit/mongo/repo',
  '@fastgpt/dal/db/repos/countLimit/mongo/schema',
  '@fastgpt/dal/db/repos/countLimit/oceanbase/repo',
  '@fastgpt/dal/db/repos/dataset/mongo/repo',
  '@fastgpt/dal/db/repos/dataset/mongo/schema',
  '@fastgpt/dal/db/repos/datasetCollection/mongo/repo',
  '@fastgpt/dal/db/repos/datasetCollectionTag/mongo/repo',
  '@fastgpt/dal/db/repos/datasetCollectionTag/mongo/schema',
  '@fastgpt/dal/db/repos/datasetCollectionTag/oceanbase/repo',
  '@fastgpt/dal/db/repos/datasetQaTraining/mongo/repo',
  '@fastgpt/dal/db/repos/datasetQaTraining/mongo/schema',
  '@fastgpt/dal/db/repos/user/mongo/repo',
  '@fastgpt/dal/db/repos/teamMember/mongo/repo',
  '@fastgpt/dal/db/repos/memberGroup/mongo/repo',
  '@fastgpt/dal/db/repos/org/mongo/repo',
  '@fastgpt/dal/db/repos/modelStatusProbeRecord/mongo/repo',
  '@fastgpt/dal/db/repos/modelStatusProbeRecord/mongo/schema',
  '@fastgpt/dal/db/repos/modelStatusProbeRecord/oceanbase/repo',
  '@fastgpt/dal/db/repos/moderationRecord/mongo/repo',
  '@fastgpt/dal/db/repos/moderationRecord/mongo/schema',
  '@fastgpt/dal/db/repos/moderationRecord/oceanbase/repo',
  '@fastgpt/dal/db/repos/openApiTag/mongo/repo',
  '@fastgpt/dal/db/repos/openApiTag/mongo/schema',
  '@fastgpt/dal/db/repos/openApiTag/oceanbase/repo',
  '@fastgpt/dal/db/repos/s3DownloadAlias/mongo/repo',
  '@fastgpt/dal/db/repos/s3DownloadAlias/mongo/schema',
  '@fastgpt/dal/db/repos/s3DownloadAlias/oceanbase/repo',
  '@fastgpt/dal/db/repos/timerLock/mongo/repo',
  '@fastgpt/dal/db/repos/timerLock/mongo/schema',
  '@fastgpt/dal/db/repos/timerLock/oceanbase/repo',
  '@fastgpt/dal/db/repos/ttsBuffer/mongo/repo',
  '@fastgpt/dal/db/repos/ttsBuffer/mongo/schema',
  '@fastgpt/dal/db/repos/ttsBuffer/oceanbase/repo',
  '@fastgpt/dal/db/repos/teamInstalledPlugin/mongo/repo',
  '@fastgpt/dal/db/repos/teamInstalledPlugin/mongo/schema',
  '@fastgpt/dal/db/repos/teamInstalledPlugin/oceanbase/repo',
  '@fastgpt/dal/db/repos/image/mongo/repo',
  '@fastgpt/dal/db/repos/image/mongo/schema',
  '@fastgpt/dal/db/repos/image/oceanbase/repo',
  '@fastgpt/dal/db/repos/llmRequestRecord/mongo/repo',
  '@fastgpt/dal/db/repos/llmRequestRecord/mongo/schema',
  '@fastgpt/dal/db/repos/llmRequestRecord/oceanbase/repo'
] as const;

const PRIVATE_PRO_DAL_REPO_SPECIFIERS = [
  '@/dal/db/repos/teamInvoiceTitle/mongo/repo',
  '@/dal/db/repos/teamInvoiceTitle/mongo',
  '@/dal/db/repos/teamInvoiceTitle/oceanbase/table',
  '@/dal/db/repos/wallet/bill/mongo/schema',
  '@/dal/db/repos/wallet/bill/oceanbase/repo.ts'
] as const;

const ALLOWED_PRO_DAL_SPECIFIERS = [
  '@/dal/db/container',
  '@/dal/db/repos/registry',
  '@/dal/db/repos/teamInvoiceTitle/repo',
  '@/dal/db/repos/teamInvoiceTitle/repo.type'
] as const;

const collectTsFiles = (rootDir: string): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.next' ||
        entry.name === 'dist' ||
        entry.name === 'coverage'
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
};

const getErrorCode = (error: unknown): string | undefined => {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
};

type ResolveGuardPlugin = {
  name?: string;
  enforce?: string;
  config?: () => {
    resolve?: {
      alias?: Array<{ find: RegExp | string; replacement: string }>;
    };
  };
  resolveId?: (source: string, importer?: string) => unknown;
};

describe('@fastgpt/dal repository export & Vitest alias boundary', () => {
  it('enforces package.json exports in Node resolution for both self-references and workspace consumers', () => {
    const dalPkgPath = path.join(REPO_ROOT, 'packages/dal/package.json');
    const servicePkgPath = path.join(REPO_ROOT, 'packages/service/package.json');
    const dalPkg = JSON.parse(fs.readFileSync(dalPkgPath, 'utf8')) as {
      exports: Record<string, string | null>;
    };

    expect(dalPkg.exports['./db/repos/*/repo']).toBeUndefined();
    expect(dalPkg.exports['./db/repos/*/repo.type']).toBeUndefined();
    expect(dalPkg.exports['./db/repos/*/mongo/*']).toBeNull();
    expect(dalPkg.exports['./db/repos/*/oceanbase/*']).toBeNull();

    for (const pkgPath of [dalPkgPath, servicePkgPath]) {
      const nodeRequire = createRequire(pkgPath);

      for (const specifier of PUBLIC_DAL_REPO_SPECIFIERS) {
        const resolved = nodeRequire.resolve(specifier);
        expect(resolved.endsWith('.ts')).toBe(true);
      }

      for (const specifier of [
        ...PRIVATE_DAL_REPO_SPECIFIERS,
        '@fastgpt/dal/db/mongo/datasetQaTrainingCollectionName'
      ]) {
        let caught: unknown;
        try {
          nodeRequire.resolve(specifier);
        } catch (error) {
          caught = error;
        }
        expect(getErrorCode(caught)).toBe('ERR_PACKAGE_PATH_NOT_EXPORTED');
      }
    }
  });

  it('allows public DAL repo imports and rejects private mongo/oceanbase imports in Vitest runtime', async () => {
    const repoMod = await import('@fastgpt/dal/db/repos/appRegistration/repo');
    const repoTypeMod = await import('@fastgpt/dal/db/repos/appRegistration/repo.type');
    const registryMod = await import('@fastgpt/dal/db/repos/registry');

    expect(repoMod.AppRegistrationRepoToken).toBeDefined();
    expect(repoTypeMod.AppRegistrationDomainReadSchema).toBeDefined();
    expect(registryMod.coreMongoCollections.length).toBeGreaterThan(0);

    for (const specifier of PRIVATE_DAL_REPO_SPECIFIERS) {
      await expect(import(specifier)).rejects.toThrow(
        new RegExp(
          `Blocked private DAL repository import "${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`
        )
      );
    }
  });

  it('wires the private DAL repo guard plugin into every workspace Vitest config using exact repo-root boundaries', async () => {
    const proAdminVitestPath = path.join(REPO_ROOT, 'pro/admin/vitest.config.ts');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';
    const configPaths = [
      path.join(REPO_ROOT, 'packages/dal/vitest.config.ts'),
      path.join(REPO_ROOT, 'vitest.config.mts'),
      path.join(REPO_ROOT, 'packages/service/vitest.config.ts'),
      path.join(REPO_ROOT, 'packages/service/vitest.unit.config.ts'),
      path.join(REPO_ROOT, 'packages/service/vitest.integration.config.ts'),
      path.join(REPO_ROOT, 'packages/service/vitest.sandbox.integration.config.ts'),
      path.join(REPO_ROOT, 'projects/app/vitest.config.ts')
    ];

    if (requirePro) {
      expect(
        fs.existsSync(proAdminVitestPath),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proAdminVitestPath}`
      ).toBe(true);
    }
    if (fs.existsSync(proAdminVitestPath)) {
      configPaths.push(proAdminVitestPath);
    }

    for (const configPath of configPaths) {
      const loaded = (await import(configPath)) as {
        default?: { plugins?: ResolveGuardPlugin[] };
      };
      const plugins = loaded.default?.plugins ?? [];
      const guard = plugins.find(
        (plugin) => plugin.name === 'fastgpt-block-private-dal-repo-imports'
      );

      expect(
        guard,
        `Missing DAL guard plugin in ${path.relative(REPO_ROOT, configPath)}`
      ).toBeDefined();
      expect(guard?.enforce).toBe('pre');

      const aliasEntries = guard?.config?.().resolve?.alias ?? [];
      expect(aliasEntries.length).toBeGreaterThan(0);

      for (const specifier of [
        ...PRIVATE_DAL_REPO_SPECIFIERS,
        ...PRIVATE_PRO_DAL_REPO_SPECIFIERS,
        '@fastgpt/dal/db/repos/app/version/mongo/repo',
        '@fastgpt/dal/db/repos/app/version/oceanbase/table'
      ]) {
        const entry = aliasEntries[0];
        expect(entry.find instanceof RegExp && entry.find.test(specifier)).toBe(true);
        const rewritten = specifier.replace(entry.find, entry.replacement);
        expect(() => guard?.resolveId?.(rewritten)).toThrow(
          /Blocked private DAL repository import/
        );
      }

      for (const blockedAliasTraversal of [
        '@/service/../dal/db/repos/teamInvoiceTitle/mongo/repo',
        '@fastgpt/dal/db/../db/repos/appRegistration/oceanbase/table'
      ]) {
        expect(() => guard?.resolveId?.(blockedAliasTraversal)).toThrow(
          /Blocked private DAL repository import/
        );
      }

      for (const allowedSpecifier of [
        ...PUBLIC_DAL_REPO_SPECIFIERS,
        ...ALLOWED_PRO_DAL_SPECIFIERS,
        '@fastgpt/dal/db/mongo/base',
        '@fastgpt/dal/db/oceanbase/base',
        './mongo/repo'
      ]) {
        expect(guard?.resolveId?.(allowedSpecifier)).toBeNull();
      }

      // 1. 外部业务与容器层相对路径越界（含短相对路径）均须阻断
      expect(() =>
        guard?.resolveId?.(
          '../../dal/db/repos/teamInvoiceTitle/mongo/repo',
          path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          './repos/teamInvoiceTitle/mongo/schema',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/container.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          './repos/appRegistration/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/container.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          '../teamInvoiceTitle/mongo/repo',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/other/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);

      // 2. 父子嵌套独立仓储（如 app 与 app/version、wallet 与 wallet/bill）双向互引均须阻断
      expect(() =>
        guard?.resolveId?.(
          '../mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          '../../mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/mongo/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          './version/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          '../version/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/mongo/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          '../mongo/schema',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/wallet/bill/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          './bill/mongo/schema',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/wallet/repo.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);

      // 3. 跨作用域 registry 与契约测试越界均须阻断
      expect(() =>
        guard?.resolveId?.(
          '../../../../pro/admin/src/dal/db/repos/teamInvoiceTitle/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/registry.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);
      expect(() =>
        guard?.resolveId?.(
          '../../../../../pro/admin/src/dal/db/repos/teamInvoiceTitle/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/test/db/repos/app/repo.contract.test.ts')
        )
      ).toThrow(/Blocked private DAL repository import/);

      // 4. 合法同域内部（含嵌套子仓储内部、公开 repo.type、本域 registry 与契约测试）放行
      expect(
        guard?.resolveId?.(
          './mongo/repo',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/teamInvoiceTitle/repo.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          './mongo/repo',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/repo.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          './schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/mongo/repo.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          '../repo.type',
          path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/repo.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          './app/version/mongo/schema',
          path.join(REPO_ROOT, 'packages/dal/db/repos/registry.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          './teamInvoiceTitle/mongo/schema',
          path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/registry.ts')
        )
      ).toBeNull();
      expect(
        guard?.resolveId?.(
          '../../../../../src/dal/db/repos/teamInvoiceTitle/mongo/schema',
          path.join(REPO_ROOT, 'pro/admin/test/dal/db/repos/teamInvoiceTitle/repo.contract.test.ts')
        )
      ).toBeNull();
    }
  });

  it('verifies Pro DAL skeleton exports and zero AST private DAL imports across DAL, service, app, and Pro', () => {
    const proAdminSrc = path.join(REPO_ROOT, 'pro/admin/src');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';

    if (requirePro) {
      expect(
        fs.existsSync(proAdminSrc),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proAdminSrc}`
      ).toBe(true);
    }

    const scanRoots = [
      path.join(REPO_ROOT, 'packages/dal/db'),
      path.join(REPO_ROOT, 'packages/service'),
      path.join(REPO_ROOT, 'projects/app/src')
    ];

    if (fs.existsSync(proAdminSrc)) {
      expect(fs.existsSync(path.join(proAdminSrc, 'dal/db/container.ts'))).toBe(true);
      expect(fs.existsSync(path.join(proAdminSrc, 'dal/db/repos/registry.ts'))).toBe(true);
      scanRoots.push(proAdminSrc);
    }

    const offenders: Array<{ file: string; specifiers: string[] }> = [];
    for (const root of scanRoots) {
      for (const filePath of collectTsFiles(root)) {
        const content = fs.readFileSync(filePath, 'utf8');
        const blocked = findBlockedPrivateDalImportsInSource({ filePath, content, ts }).map(
          (violation) => violation.specifier
        );
        if (blocked.length > 0) {
          offenders.push({
            file: path.relative(REPO_ROOT, filePath),
            specifiers: blocked
          });
        }
      }
    }

    expect(offenders).toEqual([]);
  }, 30_000);

  it('keeps CI AST scanner and ESLint rule aligned on type imports, multiline imports, dynamic imports, and nested repo boundaries', async () => {
    const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    const { ESLint } = rootRequire('eslint') as typeof import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });

    const blockedCases = [
      {
        name: 'short relative import type from container.ts',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/container.ts'),
        code: "import type { Foo } from './repos/teamInvoiceTitle/mongo/schema';\nexport type { Foo };\n"
      },
      {
        name: 'multiline named import via alias',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts'),
        code: "import {\n  Foo,\n  Bar\n} from '@/dal/db/repos/teamInvoiceTitle/mongo/repo';\nexport { Foo, Bar };\n"
      },
      {
        name: 'multiline export type re-export via relative path',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts'),
        code: "export type {\n  Foo\n} from '../../dal/db/repos/teamInvoiceTitle/oceanbase/table';\n"
      },
      {
        name: 'inline TypeScript import() type node',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/container.ts'),
        code: "export type Schema = import('./repos/teamInvoiceTitle/mongo/schema').Foo;\n"
      },
      {
        name: 'dynamic import with no-substitution template literal',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts'),
        code: 'export const load = () => import(`@/dal/db/repos/teamInvoiceTitle/mongo/repo`);\n'
      },
      {
        name: 'dynamic import with options second argument',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts'),
        code: "export const load = () => import('@/dal/db/repos/teamInvoiceTitle/mongo/repo', { with: { type: 'json' } });\n"
      },
      {
        name: 'dynamic import with template literal and options from container.ts',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/container.ts'),
        code: 'export const load = () => import(`./repos/teamInvoiceTitle/mongo/schema`, { with: {} });\n'
      },
      {
        name: 'require with no-substitution template literal',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/wallet/invoice.ts'),
        code: 'export const mod = require(`@/dal/db/repos/teamInvoiceTitle/mongo/repo`);\n'
      },
      {
        name: 'nested child repo importing parent private mongo schema',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/repo.ts'),
        code: "import { x } from '../mongo/schema';\nexport { x };\n"
      },
      {
        name: 'parent repo importing child private mongo schema',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/app/repo.ts'),
        code: "import { x } from './version/mongo/schema';\nexport { x };\n"
      }
    ];

    for (const testCase of blockedCases) {
      const astViolations = findBlockedPrivateDalImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts
      });
      expect(astViolations.length, `AST missed case: ${testCase.name}`).toBeGreaterThan(0);

      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-private-dal-repo-imports'
      );
      expect(ruleMessages.length, `ESLint missed case: ${testCase.name}`).toBeGreaterThan(0);
      expect(ruleMessages[0]?.line).toBe(astViolations[0]?.loc.start.line);
    }

    const allowedCases = [
      {
        name: 'nested child repo importing its own mongo repo',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/app/version/repo.ts'),
        code: "import { x } from './mongo/repo';\nexport { x };\n"
      },
      {
        name: 'core registry importing nested child repo schema',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/registry.ts'),
        code: "import { x } from './app/version/mongo/schema';\nexport { x };\n"
      },
      {
        name: 'pro contract test importing pro repo schema',
        filePath: path.join(
          REPO_ROOT,
          'pro/admin/test/dal/db/repos/teamInvoiceTitle/repo.contract.test.ts'
        ),
        code: "import { x } from '../../../../../src/dal/db/repos/teamInvoiceTitle/mongo/schema';\nexport { x };\n"
      }
    ];

    for (const testCase of allowedCases) {
      const astViolations = findBlockedPrivateDalImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts
      });
      expect(astViolations, `AST false positive: ${testCase.name}`).toEqual([]);

      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-private-dal-repo-imports'
      );
      expect(ruleMessages, `ESLint false positive: ${testCase.name}`).toEqual([]);
    }
  }, 30_000);
});
