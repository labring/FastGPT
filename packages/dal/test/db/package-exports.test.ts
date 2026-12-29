import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  findBlockedLegacyCommonMongoImportsInSource,
  findBlockedPrivateDalImportsInSource
} from '../../privateBoundary.mjs';
import { discoverDalRepoDomains } from '../../testing/dalAstUtils';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const DAL_REPOS_ROOT = path.join(REPO_ROOT, 'packages/dal/db/repos');

const DISCOVERED_DAL_REPO_DOMAINS = discoverDalRepoDomains(DAL_REPOS_ROOT);

const PUBLIC_DAL_REPO_SPECIFIERS = [
  '@fastgpt/dal/db/repos/registry',
  ...DISCOVERED_DAL_REPO_DOMAINS.flatMap((domain) => [
    `@fastgpt/dal/db/repos/${domain}/repo`,
    `@fastgpt/dal/db/repos/${domain}/repo.type`
  ])
];

const PRIVATE_DAL_REPO_SPECIFIERS = [
  '@fastgpt/dal/db/repos/_catalog/mongoCollectionNames',
  '@fastgpt/dal/db/repos/_shared/opsPerf',
  '@fastgpt/dal/db/repos/appRegistration/mongo/repo.ts',
  '@fastgpt/dal/db/repos/appRegistration/mongo',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase/repo.ts',
  '@fastgpt/dal/db/repos/appRegistration/oceanbase',
  ...DISCOVERED_DAL_REPO_DOMAINS.flatMap((domain) => {
    const specs: string[] = [
      `@fastgpt/dal/db/repos/${domain}/mongo/repo`,
      `@fastgpt/dal/db/repos/${domain}/mongo/schema`,
      `@fastgpt/dal/db/repos/${domain}/oceanbase/repo`
    ];
    if (fs.existsSync(path.join(DAL_REPOS_ROOT, domain, 'oceanbase/table.ts'))) {
      specs.push(`@fastgpt/dal/db/repos/${domain}/oceanbase/table`);
    }
    return specs;
  })
];

const PUBLIC_DAL_CORE_SPECIFIERS = [
  '@fastgpt/dal/db/base',
  '@fastgpt/dal/db/types',
  '@fastgpt/dal/db/errors',
  '@fastgpt/dal/db/runtime',
  '@fastgpt/dal/db/parse',
  '@fastgpt/dal/db/timezone',
  '@fastgpt/dal/db/transaction',
  '@fastgpt/dal/db/container',
  '@fastgpt/dal/db/oceanbase/migrations/types',
  '@fastgpt/dal/db/oceanbase/migrations/inspect',
  '@fastgpt/dal/db/oceanbase/migrations/runner',
  '@fastgpt/dal/db/oceanbase/migrations/registry',
  '@fastgpt/dal/db/oceanbase/migrations/inspectCli',
  '@fastgpt/dal/db/oceanbase/ttl/types',
  '@fastgpt/dal/db/oceanbase/ttl/executor',
  '@fastgpt/dal/db/oceanbase/ttl/runner',
  '@fastgpt/dal/db/oceanbase/ttl/registry',
  '@fastgpt/dal/redis',
  '@fastgpt/dal/redis/runtime',
  '@fastgpt/dal/redis/runtime/errors',
  '@fastgpt/dal/redis/bullmq',
  '@fastgpt/dal/redis/caches/lease',
  '@fastgpt/dal/redis/caches/verificationSendCooldown',
  '@fastgpt/dal/redis/lease/memberWriteBarrier',
  '@fastgpt/dal/redis/session/account/schema',
  '@fastgpt/dal/redis/session/account/sessionToken'
] as const;

const PRIVATE_PRO_DAL_REPO_SPECIFIERS = [
  '@/dal/db/repos/_shared/helpers',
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

const collectTsFiles = (
  rootDir: string,
  {
    excludeScripts = false,
    includeModuleExtensions = false
  }: { excludeScripts?: boolean; includeModuleExtensions?: boolean } = {}
): string[] => {
  const results: string[] = [];
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  const filePattern = includeModuleExtensions ? /\.(?:[cm]?ts|tsx)$/ : /\.(?:ts|tsx)$/;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.next' ||
        entry.name === '.tsc-out' ||
        entry.name === 'dist' ||
        entry.name === 'coverage' ||
        (excludeScripts && entry.name === 'scripts')
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && filePattern.test(entry.name)) {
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
    const dalPkg = z
      .object({ exports: z.record(z.string(), z.string().nullable()) })
      .parse(JSON.parse(fs.readFileSync(dalPkgPath, 'utf8')) as unknown);

    expect(DISCOVERED_DAL_REPO_DOMAINS.length).toBeGreaterThanOrEqual(20);
    expect(dalPkg.exports['./db/repos/*/repo']).toBeUndefined();
    expect(dalPkg.exports['./db/repos/*/repo.type']).toBeUndefined();
    expect(dalPkg.exports['./db/repos/*/mongo/*']).toBeUndefined();
    expect(dalPkg.exports['./db/repos/*/oceanbase/*']).toBeUndefined();

    for (const pkgPath of [dalPkgPath, servicePkgPath]) {
      const nodeRequire = createRequire(pkgPath);

      for (const specifier of [...PUBLIC_DAL_CORE_SPECIFIERS, ...PUBLIC_DAL_REPO_SPECIFIERS]) {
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
    const migrationsRegistryMod = await import('@fastgpt/dal/db/oceanbase/migrations/registry');

    expect(repoMod.AppRegistrationRepoToken).toBeDefined();
    expect(repoTypeMod.AppRegistrationDomainReadSchema).toBeDefined();
    expect(registryMod.coreMongoCollections.length).toBeGreaterThan(0);
    expect(migrationsRegistryMod.coreOceanBaseDdlMigrations.length).toBeGreaterThan(0);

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
        const blocked = findBlockedPrivateDalImportsInSource({
          filePath,
          content,
          ts,
          repoRoot: REPO_ROOT
        }).map((violation) => violation.specifier);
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

  it('blocks production imports of legacy common/mongo across workspace and Pro outside frozen allowlist', () => {
    const proDir = path.join(REPO_ROOT, 'pro');
    const requirePro = process.env.FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD === '1';

    if (requirePro) {
      expect(
        fs.existsSync(proDir),
        `FASTGPT_TEST_REQUIRE_PRO_SCHEMA_GUARD=1 requires ${proDir}`
      ).toBe(true);
    }

    const scanRoots = [
      path.join(REPO_ROOT, 'packages'),
      path.join(REPO_ROOT, 'projects'),
      path.join(REPO_ROOT, 'cli'),
      path.join(REPO_ROOT, 'sdk')
    ];
    if (fs.existsSync(proDir)) {
      scanRoots.push(proDir);
    }

    const offenders: Array<{ file: string; specifiers: string[] }> = [];
    for (const root of scanRoots) {
      for (const filePath of collectTsFiles(root, {
        excludeScripts: true,
        includeModuleExtensions: true
      })) {
        const content = fs.readFileSync(filePath, 'utf8');
        const blocked = findBlockedLegacyCommonMongoImportsInSource({
          filePath,
          content,
          ts,
          repoRoot: REPO_ROOT
        }).map((violation) => violation.specifier);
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
      },
      {
        name: 'service business file importing @fastgpt/dal/db/mongo/base',
        filePath: path.join(REPO_ROOT, 'packages/service/core/dataset/apiDataset/service.ts'),
        code: "import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/base';\nexport { unwrapMongoSession };\n"
      },
      {
        name: 'app API route importing @fastgpt/dal/db/oceanbase/base',
        filePath: path.join(REPO_ROOT, 'projects/app/src/pages/api/core/app/list.ts'),
        code: "import { OceanBaseRepositoryBase } from '@fastgpt/dal/db/oceanbase/base';\nexport { OceanBaseRepositoryBase };\n"
      },
      {
        name: 'app instrumentation directly importing @fastgpt/dal/db/oceanbase/migrations/runner',
        filePath: path.join(REPO_ROOT, 'projects/app/src/instrumentation-node.ts'),
        code: "import { runOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/runner';\nexport { runOceanBaseDdlMigrations };\n"
      },
      {
        name: 'app cron directly importing @fastgpt/dal/db/oceanbase/ttl/runner',
        filePath: path.join(REPO_ROOT, 'projects/app/src/service/common/system/cron.ts'),
        code: "import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';\nexport { runOceanBaseTtlCleanup };\n"
      },
      {
        name: 'pro service cron directly importing @fastgpt/dal/db/oceanbase/ttl/runner',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/common/system/cron.ts'),
        code: "import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';\nexport { runOceanBaseTtlCleanup };\n"
      },
      {
        name: 'service importing private DAL _catalog',
        filePath: path.join(REPO_ROOT, 'packages/service/core/dataset/training/errorQuery.ts'),
        code: "import { DAL_MONGO_COLLECTION_NAMES } from '@fastgpt/dal/db/repos/_catalog/mongoCollectionNames';\nexport { DAL_MONGO_COLLECTION_NAMES };\n"
      },
      {
        name: 'core OceanBase migrations registry importing oceanbase/repo',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/registry.ts'),
        code: "import { OceanBaseAppRegistrationRepository } from '../../repos/appRegistration/oceanbase/repo';\nexport { OceanBaseAppRegistrationRepository };\n"
      },
      {
        name: 'core OceanBase migrations registry importing mongo/schema',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/registry.ts'),
        code: "import { appRegistrationMongoCollection } from '../../repos/appRegistration/mongo/schema';\nexport { appRegistrationMongoCollection };\n"
      },
      {
        name: 'core OceanBase migrations registry importing pro oceanbase/table across scope',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/registry.ts'),
        code: "import { x } from '../../../../pro/admin/src/dal/db/repos/teamInvoiceTitle/oceanbase/table';\nexport { x };\n"
      },
      {
        name: 'core OceanBase migrations registry importing mutable same-scope oceanbase/table DDL constants',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/oceanbase/migrations/registry.ts'),
        code: "import { APP_REGISTRATION_OCEANBASE_DDL } from '../../repos/appRegistration/oceanbase/table';\nexport const ddls = [APP_REGISTRATION_OCEANBASE_DDL];\n"
      },
      {
        name: 'pro OceanBase migrations registry importing mutable same-scope oceanbase/table DDL constants',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/oceanbase/migrations/registry.ts'),
        code: "import { TEAM_INVOICE_TITLE_OCEANBASE_DDL } from '../../repos/teamInvoiceTitle/oceanbase/table';\nexport const ddls = [TEAM_INVOICE_TITLE_OCEANBASE_DDL];\n"
      }
    ];

    for (const testCase of blockedCases) {
      const astViolations = findBlockedPrivateDalImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: REPO_ROOT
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
      },
      {
        name: 'DAL repo importing shared _catalog collection names',
        filePath: path.join(
          REPO_ROOT,
          'packages/dal/db/repos/datasetTrainingError/mongo/schema.ts'
        ),
        code: "import { DAL_MONGO_COLLECTION_NAMES } from '../../_catalog/mongoCollectionNames';\nexport { DAL_MONGO_COLLECTION_NAMES };\n"
      },
      {
        name: 'service common/db infra importing @fastgpt/dal/db/mongo/runtime',
        filePath: path.join(REPO_ROOT, 'packages/service/common/db/dalRuntime.ts'),
        code: "import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';\nexport { createMongoRuntimeDeps };\n"
      },
      {
        name: 'service common/db infra importing @fastgpt/dal/db/oceanbase/migrations/runner',
        filePath: path.join(REPO_ROOT, 'packages/service/common/db/oceanbaseMigrations.ts'),
        code: "import { runOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/runner';\nexport { runOceanBaseDdlMigrations };\n"
      },
      {
        name: 'pro DAL importing @fastgpt/dal/db/oceanbase/migrations/runner',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/oceanbase/migrations/runner.ts'),
        code: "import { runOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/runner';\nexport { runOceanBaseDdlMigrations };\n"
      },
      {
        name: 'service common/db infra importing @fastgpt/dal/db/oceanbase/ttl/runner',
        filePath: path.join(REPO_ROOT, 'packages/service/common/db/oceanbaseTtl.ts'),
        code: "import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';\nexport { runOceanBaseTtlCleanup };\n"
      },
      {
        name: 'pro DAL importing @fastgpt/dal/db/oceanbase/ttl/runner',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/oceanbase/ttl/runner.ts'),
        code: "import { runOceanBaseTtlCleanup } from '@fastgpt/dal/db/oceanbase/ttl/runner';\nexport { runOceanBaseTtlCleanup };\n"
      },
      {
        name: 'app migration importing @fastgpt/dal/db/mongo/indexSync',
        filePath: path.join(REPO_ROOT, 'projects/app/src/migration/mongoIndexCleanup.ts'),
        code: "import { dropManagedMongoIndexIfExists } from '@fastgpt/dal/db/mongo/indexSync';\nexport { dropManagedMongoIndexIfExists };\n"
      },
      {
        name: 'service vectorDB mongo layer importing @fastgpt/dal/db/mongo/collection and indexSync',
        filePath: path.join(REPO_ROOT, 'packages/service/common/vectorDB/mongo/controller.ts'),
        code: "import { defineMongoCollection } from '@fastgpt/dal/db/mongo/collection';\nimport { syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';\nexport { defineMongoCollection, syncMongoCollectionIndexes };\n"
      }
    ];

    for (const testCase of allowedCases) {
      const astViolations = findBlockedPrivateDalImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: REPO_ROOT
      });
      expect(astViolations, `AST false positive: ${testCase.name}`).toEqual([]);

      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-private-dal-repo-imports'
      );
      expect(ruleMessages, `ESLint false positive: ${testCase.name}`).toEqual([]);
    }
  }, 30_000);

  it('keeps CI AST scanner and ESLint rule aligned for legacy common/mongo import boundary', async () => {
    const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    const { ESLint } = rootRequire('eslint') as typeof import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });

    const blockedCases = [
      {
        name: 'Pro production service importing @fastgpt/service/common/mongo',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/service/support/demo.ts'),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nexport { connectionMongo };\n"
      },
      {
        name: 'Pro production API importing @fastgpt/service/common/mongo/sessionRun',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/pages/api/support/demo.ts'),
        code: "import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';\nexport { mongoSessionRun };\n"
      },
      {
        name: 'service module importing relative ../../common/mongo/sessionRun',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/service.ts'),
        code: "import { mongoSessionRun } from '../../common/mongo/sessionRun';\nexport { mongoSessionRun };\n"
      },
      {
        name: 'future app migration task 4200 importing @fastgpt/service/common/mongo',
        filePath: path.join(
          REPO_ROOT,
          'projects/app/src/migration/tasks/4200/20261220_demo/index.ts'
        ),
        code: "import { Types } from '@fastgpt/service/common/mongo';\nexport { Types };\n"
      },
      {
        name: 'app API route dynamically importing @fastgpt/service/common/mongo/utils',
        filePath: path.join(REPO_ROOT, 'projects/app/src/pages/api/core/app/demo.ts'),
        code: "export const load = () => import('@fastgpt/service/common/mongo/utils');\n"
      },
      {
        name: 'production service importing unicode-escaped @fastgpt/service/common/mongo',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/escaped.ts'),
        code: "import { connectionMongo } from '@fastgpt/service/common/\\u006dongo';\nexport { connectionMongo };\n"
      }
    ];

    for (const testCase of blockedCases) {
      const astViolations = findBlockedLegacyCommonMongoImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: REPO_ROOT
      });
      expect(astViolations.length, `AST missed case: ${testCase.name}`).toBeGreaterThan(0);

      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-legacy-common-mongo-imports'
      );
      expect(ruleMessages.length, `ESLint missed case: ${testCase.name}`).toBeGreaterThan(0);
      expect(ruleMessages[0]?.line).toBe(astViolations[0]?.loc.start.line);
    }

    const allowedCases = [
      {
        name: 'test file importing @fastgpt/service/common/mongo',
        filePath: path.join(REPO_ROOT, 'pro/admin/test/service/demo.test.ts'),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nexport { connectionMongo };\n"
      },
      {
        name: 'service common/mongo internal relative import',
        filePath: path.join(REPO_ROOT, 'packages/service/common/mongo/sessionRun.ts'),
        code: "import { connectionMongo } from './index';\nexport { connectionMongo };\n"
      },
      {
        name: 'service common/db/dalRuntime importing ../mongo/index',
        filePath: path.join(REPO_ROOT, 'packages/service/common/db/dalRuntime.ts'),
        code: "import { connectionMongo } from '../mongo/index';\nexport { connectionMongo };\n"
      },
      {
        name: 'app instrumentation-node importing @fastgpt/service/common/mongo/init',
        filePath: path.join(REPO_ROOT, 'projects/app/src/instrumentation-node.ts'),
        code: "export const load = () => import('@fastgpt/service/common/mongo/init');\n"
      },
      {
        name: 'Pro instrumentation-node importing @fastgpt/service/common/mongo/index',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/instrumentation-node.ts'),
        code: "import type { Mongoose } from '@fastgpt/service/common/mongo/index';\nexport type { Mongoose };\n"
      },
      {
        name: 'frozen 4190 checkpoint migration importing @fastgpt/service/common/mongo',
        filePath: path.join(
          REPO_ROOT,
          'projects/app/src/migration/tasks/4190/20261210_migrate_chat_interactive_checkpoints/service.ts'
        ),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nexport { connectionMongo };\n"
      },
      {
        name: 'frozen 4190 dataset storage reconcile migration importing @fastgpt/service/common/mongo',
        filePath: path.join(
          REPO_ROOT,
          'projects/app/src/migration/tasks/4190/20261213_reconcile_dataset_storage/service.ts'
        ),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nimport { bridgeDbSessionToClientSession } from '@fastgpt/service/common/mongo/sessionRun';\nexport { connectionMongo, bridgeDbSessionToClientSession };\n"
      },
      {
        name: 'frozen dataset image controller importing ../../../common/mongo',
        filePath: path.join(REPO_ROOT, 'packages/service/core/dataset/image/controller.ts'),
        code: "import { connectionMongo } from '../../../common/mongo';\nexport { connectionMongo };\n"
      },
      {
        name: 'frozen dataset data v2 list API importing @fastgpt/service/common/mongo/utils',
        filePath: path.join(REPO_ROOT, 'projects/app/src/pages/api/core/dataset/data/v2/list.ts'),
        code: "import { readFromSecondary } from '@fastgpt/service/common/mongo/utils';\nexport { readFromSecondary };\n"
      },
      {
        name: 'domain local ./mongo helper import inside packages/service',
        filePath: path.join(REPO_ROOT, 'packages/service/core/dataset/delete/processor.ts'),
        code: "import { markDatasetsForDeletion } from './mongo/mark';\nexport { markDatasetsForDeletion };\n"
      }
    ];

    for (const testCase of allowedCases) {
      const astViolations = findBlockedLegacyCommonMongoImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: REPO_ROOT
      });
      expect(astViolations, `AST false positive: ${testCase.name}`).toEqual([]);

      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-legacy-common-mongo-imports'
      );
      expect(ruleMessages, `ESLint false positive: ${testCase.name}`).toEqual([]);
    }
  }, 30_000);

  it('normalizes importer paths relative to repoRoot even when checked out under a tests/ ancestor directory', async () => {
    const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    const { ESLint } = rootRequire('eslint') as typeof import('eslint');
    const fakeRepoRoot = '/work/tests/FastGPT';
    const fakeRootEslint = new ESLint({
      cwd: fakeRepoRoot,
      overrideConfigFile: path.join(REPO_ROOT, 'eslint.config.mjs')
    });
    const appSubdirEslint = new ESLint({ cwd: path.join(REPO_ROOT, 'projects/app') });

    const legacyProdCases = [
      {
        name: 'alias import inside /work/tests/FastGPT production service',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/core/demo/service.ts'),
        code: "import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';\nexport { mongoSessionRun };\n"
      },
      {
        name: 'relative import inside /work/tests/FastGPT production service',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/core/demo/service.ts'),
        code: "import { mongoSessionRun } from '../../common/mongo/sessionRun';\nexport { mongoSessionRun };\n"
      }
    ];

    for (const testCase of legacyProdCases) {
      const withRepoRoot = findBlockedLegacyCommonMongoImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: fakeRepoRoot
      });
      expect(withRepoRoot, `AST missed (${testCase.name})`).toHaveLength(1);

      const withoutRepoRoot = findBlockedLegacyCommonMongoImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts
      });
      expect(withoutRepoRoot, `fail-closed AST missed (${testCase.name})`).toHaveLength(1);

      const [lintResult] = await fakeRootEslint.lintText(testCase.code, {
        filePath: testCase.filePath
      });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-legacy-common-mongo-imports'
      );
      expect(ruleMessages, `ESLint missed (${testCase.name})`).toHaveLength(1);
      expect(ruleMessages[0]?.line).toBe(withRepoRoot[0]?.loc.start.line);
    }

    const privateDalProdCases = [
      {
        name: 'DAL kernel import inside /work/tests/FastGPT production service',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/core/demo/service.ts'),
        code: "import { unwrapMongoSession } from '@fastgpt/dal/db/mongo/base';\nexport { unwrapMongoSession };\n"
      },
      {
        name: 'DAL testing import inside /work/tests/FastGPT production service',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/core/demo/service.ts'),
        code: "import { createDalTestRuntime } from '@fastgpt/dal/testing';\nexport { createDalTestRuntime };\n"
      }
    ];

    for (const testCase of privateDalProdCases) {
      const astViolations = findBlockedPrivateDalImportsInSource({
        filePath: testCase.filePath,
        content: testCase.code,
        ts,
        repoRoot: fakeRepoRoot
      });
      expect(astViolations, `AST missed (${testCase.name})`).toHaveLength(1);

      const [lintResult] = await fakeRootEslint.lintText(testCase.code, {
        filePath: testCase.filePath
      });
      const ruleMessages = lintResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-private-dal-repo-imports'
      );
      expect(ruleMessages, `ESLint missed (${testCase.name})`).toHaveLength(1);
      expect(ruleMessages[0]?.line).toBe(astViolations[0]?.loc.start.line);
    }

    const fakeRepoAllowedCases = [
      {
        name: 'package test file inside /work/tests/FastGPT',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/test/demo.ts'),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nimport { createDalTestRuntime } from '@fastgpt/dal/testing';\nexport { connectionMongo, createDalTestRuntime };\n"
      },
      {
        name: 'root test file inside /work/tests/FastGPT',
        filePath: path.posix.join(fakeRepoRoot, 'test/demo.ts'),
        code: "import { connectionMongo } from '@fastgpt/service/common/mongo';\nimport { createDalTestRuntime } from '@fastgpt/dal/testing';\nexport { connectionMongo, createDalTestRuntime };\n"
      },
      {
        name: 'allowlisted dalRuntime inside /work/tests/FastGPT',
        filePath: path.posix.join(fakeRepoRoot, 'packages/service/common/db/dalRuntime.ts'),
        code: "import { connectionMongo } from '../mongo/index';\nexport { connectionMongo };\n"
      }
    ];

    for (const testCase of fakeRepoAllowedCases) {
      expect(
        findBlockedLegacyCommonMongoImportsInSource({
          filePath: testCase.filePath,
          content: testCase.code,
          ts,
          repoRoot: fakeRepoRoot
        }),
        `AST legacy false positive: ${testCase.name}`
      ).toEqual([]);
      expect(
        findBlockedPrivateDalImportsInSource({
          filePath: testCase.filePath,
          content: testCase.code,
          ts,
          repoRoot: fakeRepoRoot
        }),
        `AST private DAL false positive: ${testCase.name}`
      ).toEqual([]);

      const [lintResult] = await fakeRootEslint.lintText(testCase.code, {
        filePath: testCase.filePath
      });
      const boundaryMessages = lintResult.messages.filter(
        (message) =>
          message.ruleId === 'fastgpt/no-legacy-common-mongo-imports' ||
          message.ruleId === 'fastgpt/no-private-dal-repo-imports'
      );
      expect(boundaryMessages, `ESLint false positive: ${testCase.name}`).toEqual([]);
    }

    // 子包目录作为 ESLint cwd 时仍以仓根计算相对路径：放行白名单入口并拦截同子包业务文件
    const [appAllowResult] = await appSubdirEslint.lintText(
      "import { initMongo } from '@fastgpt/service/common/mongo/init';\nexport { initMongo };\n",
      { filePath: path.join(REPO_ROOT, 'projects/app/src/instrumentation-node.ts') }
    );
    expect(
      appAllowResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-legacy-common-mongo-imports'
      )
    ).toEqual([]);

    const [appBlockResult] = await appSubdirEslint.lintText(
      "import { mongoSessionRun } from '@fastgpt/service/common/mongo/sessionRun';\nexport { mongoSessionRun };\n",
      { filePath: path.join(REPO_ROOT, 'projects/app/src/pages/api/core/app/demo.ts') }
    );
    expect(
      appBlockResult.messages.filter(
        (message) => message.ruleId === 'fastgpt/no-legacy-common-mongo-imports'
      )
    ).toHaveLength(1);
  }, 30_000);

  it('enforces DAL purity, syntax redlines, and testing guardrails via root ESLint config', async () => {
    const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    const { ESLint } = rootRequire('eslint') as typeof import('eslint');
    const eslint = new ESLint({ cwd: REPO_ROOT });

    const forbiddenCases = [
      ...['year', '99', '10000', '2026.5'].map((value) => ({
        name: `DAL Date.UTC with year ${value}`,
        filePath: path.join(REPO_ROOT, 'packages/dal/db/timezone.ts'),
        code: `export const startOfYear = (year: number) => Date.UTC(${value}, 0, 1);\n`,
        ruleId: 'no-restricted-syntax'
      })),
      {
        name: 'DAL importing @fastgpt-sdk/otel',
        filePath: path.join(REPO_ROOT, 'packages/dal/redis/caches/demo.ts'),
        code: "import { getLogger } from '@fastgpt-sdk/otel/logger';\nexport const fn = () => getLogger();\n",
        ruleId: 'no-restricted-imports'
      },
      {
        name: 'DAL calling console.log',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "export const fn = () => {\n  console.log('bad');\n};\n",
        ruleId: 'no-console'
      },
      {
        name: 'DAL importing i18nT',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "import { i18nT } from '@fastgpt/global/common/i18n/utils';\nexport const fn = () => i18nT('common:ok');\n",
        ruleId: 'no-restricted-imports'
      },
      {
        name: 'repo.type.ts importing mongoose',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: "import type { Types } from 'mongoose';\nexport type Id = Types.ObjectId;\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo.type.ts importing pg driver',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: "import type { Pool } from 'pg';\nexport type P = Pool;\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo.type.ts dynamically importing mongodb',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: "export const load = () => import('mongodb');\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo.type.ts leaking ObjectId identifier',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: 'export type DemoRow = { id: ObjectId };\n',
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo.type.ts leaking Mongo $set operator key',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: 'export const patch = { $set: { name: "x" } };\n',
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo _shared helper importing mongoose',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/_shared/demo.ts'),
        code: "import type { Types } from 'mongoose';\nexport type Id = Types.ObjectId;\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'Pro _shared contract importing pg driver',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "import type { Pool } from 'pg';\nexport type P = Pool;\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'Pro _shared contract importing pg subpath',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "import type { ClientConfig } from 'pg/lib/client';\nexport type C = ClientConfig;\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'Pro _shared contract dynamically importing mongodb',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "export const load = () => import('mongodb');\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'Pro _shared contract leaking Mongo $set operator literal',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "export const op = '$set';\n",
        ruleId: 'fastgpt/dal-contract-purity'
      },
      {
        name: 'repo.type.ts using z.coerce.date() reports single no-restricted-syntax diagnostic',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: "import z from 'zod';\nexport const S = z.object({ at: z.coerce.date() });\n",
        ruleId: 'no-restricted-syntax',
        exactErrorRuleIds: ['no-restricted-syntax']
      },
      {
        name: 'Pro _shared contract using z.coerce.date() reports single no-restricted-syntax diagnostic',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "import z from 'zod';\nexport const S = z.object({ at: z.coerce.date() });\n",
        ruleId: 'no-restricted-syntax',
        exactErrorRuleIds: ['no-restricted-syntax']
      },
      {
        name: 'service production file importing @fastgpt/dal/testing',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: "import { createDalTestRuntime } from '@fastgpt/dal/testing';\nexport { createDalTestRuntime };\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'service production file traversing alias to @fastgpt/dal/db/../testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: "import { discoverDalRepoDomains } from '@fastgpt/dal/db/../testing/schemaGuard';\nexport { discoverDalRepoDomains };\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL production repo importing @fastgpt/dal/testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "import { discoverDalRepoDomains } from '@fastgpt/dal/testing/schemaGuard';\nexport { discoverDalRepoDomains };\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL db module importing relative ../../testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.ts'),
        code: "import { discoverDalRepoDomains } from '../../../testing/schemaGuard';\nexport { discoverDalRepoDomains };\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL production repo importing relative testing directory',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "import { createDalTestRuntime } from '../../../../testing';\nexport { createDalTestRuntime };\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'repo re-exporting from another module',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.ts'),
        code: "export { Foo } from './repo.type';\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts calling schema.index()',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: 'declare const schema: { index: (k: object) => void };\nschema.index({ teamId: 1 });\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field index: true',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ teamId: { type: String, index: true } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field index: { unique: true }',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ code: { type: String, index: { unique: true } } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field index: { type: "hashed" }',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ field: { type: String, index: { type: 'hashed' } } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field index: { partialFilterExpression: { type: "a" } }',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ field: { type: String, index: { partialFilterExpression: { type: 'a' } } } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field unique: true',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ code: { type: String, unique: true } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field sparse: true',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ code: { type: String, sparse: true } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field text: true',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ body: { type: String, text: true } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring inline field expires TTL',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ createTime: { type: Date, expires: 3600 } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'legacy service schema.ts declaring inline unique: true',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nexport const s = new Schema({ code: { type: String, unique: true } });\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/schema.ts declaring deprecated: true',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: 'export const idx = { key: { a: 1 }, options: { deprecated: true } };\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/repo.ts using findOneAndUpdate with { new: true }',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: 'declare const model: { findOneAndUpdate: (f: object, u: object, o: object) => unknown };\nexport const run = () => model.findOneAndUpdate({}, {}, { new: true });\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/repo.ts using string projection on this.model.find',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "export class Demo {\n  model!: { find: (f: object, p: string) => unknown };\n  run() { return this.model.find({}, '_id name'); }\n}\n",
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/repo.ts widening unknown via as Record<string, unknown>',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: 'export const fn = (x: unknown) => (x as Record<string, unknown>).a;\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'mongo/repo.ts running Promise.all with local readOpts({ tx }) alias',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: 'export class Demo {\n  readOpts!: (o: object) => object;\n  model!: { find: (f: object, p: object, o: object) => Promise<unknown>; countDocuments: (f: object, o: object) => Promise<number> };\n  run(tx?: unknown) {\n    const readOpts = this.readOpts({ tx });\n    return Promise.all([this.model.find({}, {}, readOpts), this.model.countDocuments({}, readOpts)]);\n  }\n}\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all writes with local executor = this.db(tx)',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: 'export class Demo {\n  db!: (tx?: unknown) => { insertInto: (t: string) => Promise<void>; updateTable: (t: string) => Promise<void> };\n  run(tx?: unknown) {\n    const executor = this.db(tx);\n    return Promise.all([executor.insertInto("a"), executor.updateTable("b")]);\n  }\n}\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service running Promise.all with ctx wrapping session',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const op: (ctx: { teamId: string; session?: unknown }) => Promise<unknown>;\nexport const run = (teamId: string, session?: unknown) => {\n  const ctx = { teamId, session };\n  return Promise.all([op(ctx), op(ctx)]);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overlapping un-awaited tx reads/writes (start two before awaiting)',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const writeA: (o: { session?: unknown }) => Promise<void>;\ndeclare const readB: (o: { session?: unknown }) => Promise<number>;\nexport const run = async (session?: unknown) => {\n  const p1 = writeA({ session });\n  const p2 = readB({ session });\n  await p1;\n  return await p2;\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service running batchRun / map / closure inside mongoSessionRun(async (s) => ...)',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const mongoSessionRun: <T>(fn: (s: unknown) => Promise<T>) => Promise<T>;\ndeclare const batchRun: <T>(items: T[], fn: (item: T) => Promise<void>) => Promise<void>;\ndeclare const updateOne: (id: string, s: unknown) => Promise<void>;\nexport const run = (ids: string[]) => mongoSessionRun(async (s) => {\n  await batchRun(ids, async (id) => { await updateOne(id, s); });\n});\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'app service running Promise.all with deferred query.session(session) and tx closure',
        filePath: path.join(REPO_ROOT, 'projects/app/src/service/core/demo/move.ts'),
        code: 'declare const model: { findOne: () => { session: (s: unknown) => void; lean: () => Promise<unknown> } };\nexport const run = async (session?: unknown) => {\n  const findChild = async () => {\n    const q = model.findOne();\n    if (session) q.session(session);\n    return q.lean();\n  };\n  const rootQuery = model.findOne();\n  if (session) rootQuery.session(session);\n  return Promise.all([rootQuery.lean(), findChild()]);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overlapping un-awaited tx writes across conditional branch',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const writeA: (o: { session?: unknown }) => Promise<void>;\ndeclare const writeB: (o: { session?: unknown }) => Promise<void>;\nexport const run = async (flag: boolean, session?: unknown) => {\n  const p = writeA({ session });\n  if (flag) {\n    await writeB({ session });\n  }\n  await p;\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overlapping native Collection.findOne Promise with updateOne on same session',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const col: { findOne: (f: object, o: { session?: unknown }) => Promise<unknown>; updateOne: (f: object, u: object, o: { session?: unknown }) => Promise<unknown> };\nexport const run = async (session?: unknown) => {\n  const p = col.findOne({}, { session });\n  await col.updateOne({}, {}, { session });\n  return await p;\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service passing named tx closure identifier to batchRun and map',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const batchRun: <T>(items: T[], fn: (item: T) => Promise<void>) => Promise<void>;\ndeclare const write: (o: { id: string; session?: unknown }) => Promise<void>;\nexport const run = async (ids: string[], session?: unknown) => {\n  const update = async (id: string) => write({ id, session });\n  await batchRun(ids, update);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service typed ClientSession alias sharing origin in Promise.all',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'type ClientSession = object;\ndeclare const write: (o: { session?: ClientSession }) => Promise<void>;\nexport const run = async (session: ClientSession) => {\n  const alias: ClientSession = session;\n  await Promise.all([write({ session }), write({ session: alias })]);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overlapping un-awaited Promise.all([txWrite, external]) with subsequent txWrite',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const writeA: (o: { session?: unknown }) => Promise<void>;\ndeclare const writeB: (o: { session?: unknown }) => Promise<void>;\ndeclare const fetchMetadata: () => Promise<string>;\nexport const run = async (session?: unknown) => {\n  const p = Promise.all([writeA({ session }), fetchMetadata()]);\n  await writeB({ session });\n  await p;\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overlapping subsequent txWrite after Promise.race with losing tx branch',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const writeA: (o: { session?: unknown }) => Promise<void>;\ndeclare const writeB: (o: { session?: unknown }) => Promise<void>;\ndeclare const delay: (ms: number) => Promise<void>;\nexport const run = async (session?: unknown) => {\n  await Promise.race([writeA({ session }), delay(100)]);\n  await writeB({ session });\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service passing named eager tx closure to array.map',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const write: (o: { id: string; session?: unknown }) => Promise<void>;\nexport const run = async (ids: string[], session?: unknown) => {\n  const update = async (id: string) => write({ id, session });\n  return Promise.all(ids.map(update));\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service passing named async callback returning Mongoose Query.session(session) to batchRun',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const batchRun: <T>(items: T[], fn: (item: T) => Promise<unknown>) => Promise<unknown>;\ndeclare const Model: { findById: (id: string) => { session: (s: unknown) => Promise<unknown> } };\nexport const run = async (ids: string[], session?: unknown) => {\n  const act = async (id: string) => Model.findById(id).session(session);\n  await batchRun(ids, act);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service passing named async callback returning conditional Mongoose Query.session(session) to batchRun',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const batchRun: <T>(items: T[], fn: (item: T) => Promise<unknown>) => Promise<unknown>;\ndeclare const Model: { findById: (id: string) => { session: (s: unknown) => Promise<unknown> } };\nexport const run = async (ids: string[], session?: unknown) => {\n  const act = async (id: string) => (id ? Model.findById(id).session(session) : null);\n  await batchRun(ids, act);\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service overwriting op with Promise.race([op, delay]) losing original awaitable handle',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const write: (o: { session?: unknown }) => Promise<void>;\ndeclare const delay: (ms: number) => Promise<void>;\nexport const run = async (session?: unknown) => {\n  let op: Promise<unknown> = write({ session });\n  op = Promise.race([op, delay(10)]);\n  await op;\n  await write({ session });\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service skipping await op after Promise.race([op, delay]) before next tx write',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const write: (o: { session?: unknown }) => Promise<void>;\ndeclare const delay: (ms: number) => Promise<void>;\nexport const run = async (session?: unknown) => {\n  const op = write({ session });\n  await Promise.race([op, delay(10)]);\n  await write({ session });\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'service fire-and-forget un-awaited tx write statement',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const updateOne: (o: { session?: unknown }) => Promise<void>;\nexport const run = async (session?: unknown) => {\n  updateOne({ session });\n};\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts discarding this.prepareWriteTx(tx) return value',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: 'export class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: unknown) => Promise<T>) => Promise<T> };\n  run(tx?: unknown) {\n    this.prepareWriteTx(tx);\n  }\n}\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all with writeTx.executor from this.prepareWriteTx(tx)',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: 'declare const write: (exec: unknown) => Promise<void>;\nexport class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: unknown) => Promise<T>) => Promise<T> };\n  run(tx?: unknown) {\n    const writeTx = this.prepareWriteTx(tx);\n    return Promise.all([write(writeTx.executor), write(writeTx.executor)]);\n  }\n}\n',
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all on exec inside writeTx.run callback with external tx',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }, activeTx: unknown) => Promise<T>) => Promise<T> };\n  run(tx?: unknown) {\n    const writeTx = this.prepareWriteTx(tx);\n    return writeTx.run(async (exec) => Promise.all([exec.deleteFrom('a').execute(), exec.deleteFrom('b').execute()]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all mixing exec and activeTx inside writeTx.run callback with external tx',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }, activeTx: unknown) => Promise<T>) => Promise<T> };\n  insertChunked!: (o: { tx?: unknown }) => Promise<void>;\n  run(tx?: unknown) {\n    const writeTx = this.prepareWriteTx(tx);\n    return writeTx.run(async (exec, activeTx) => Promise.all([exec.deleteFrom('a').execute(), this.insertChunked({ tx: activeTx })]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all inside implicit writeTx.run callback without tx arg',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: () => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }, activeTx: unknown) => Promise<T>) => Promise<T> };\n  insertChunked!: (o: { tx?: unknown }) => Promise<void>;\n  run() {\n    const handle = this.prepareWriteTx();\n    return handle.run(async (exec, activeTx) => Promise.all([exec.deleteFrom('a').execute(), this.insertChunked({ tx: activeTx })]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all inside destructured run callback from prepareWriteTx',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }) => Promise<T>) => Promise<T> };\n  run(tx?: unknown) {\n    const { run } = this.prepareWriteTx(tx);\n    return run(async (exec) => Promise.all([exec.deleteFrom('a').execute(), exec.deleteFrom('b').execute()]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all after two-step destructuring run from saved writeTx handle',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }) => Promise<T>) => Promise<T> };\n  run(tx?: unknown) {\n    const writeTx = this.prepareWriteTx(tx);\n    const { run } = writeTx;\n    return run(async (exec) => Promise.all([exec.deleteFrom('a').execute(), exec.deleteFrom('b').execute()]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts running Promise.all via aliased writeTx handle',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  prepareWriteTx!: () => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { execute: () => Promise<void> } }, activeTx: unknown) => Promise<T>) => Promise<T> };\n  insertChunked!: (o: { tx?: unknown }) => Promise<void>;\n  run() {\n    const writeTx = this.prepareWriteTx();\n    const alias = writeTx;\n    return alias.run(async (exec, activeTx) => Promise.all([exec.deleteFrom('a').execute(), this.insertChunked({ tx: activeTx })]));\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts overlapping Kysely execute().then() before awaiting next query in same tx',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  db!: (tx?: unknown) => { deleteFrom: (t: string) => { where: (c: string, op: string, v: number) => { execute: () => Promise<unknown[]> }; execute: () => Promise<unknown[]> } };\n  async run(tx?: unknown) {\n    const exec = this.db(tx);\n    const p = exec.deleteFrom('a').where('id', '=', 1).execute().then((rows) => rows.length);\n    await exec.deleteFrom('b').execute();\n    return p;\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'oceanbase/repo.ts fire-and-forget Kysely execute().catch() statement in tx',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "export class Demo {\n  db!: (tx?: unknown) => { deleteFrom: (t: string) => { execute: () => Promise<unknown[]> } };\n  async run(tx?: unknown) {\n    const exec = this.db(tx);\n    exec.deleteFrom('a').execute().catch(() => null);\n  }\n}\n",
        ruleId: 'fastgpt/no-parallel-tx-session'
      },
      {
        name: 'test swallowing createIndexes() error',
        filePath: path.join(REPO_ROOT, 'packages/dal/test/db/demo.test.ts'),
        code: 'declare const model: { createIndexes: () => Promise<void> };\nexport const run = () => model.createIndexes().catch(() => undefined);\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'test faking {} as ClientSession',
        filePath: path.join(REPO_ROOT, 'packages/dal/test/db/demo.test.ts'),
        code: 'type ClientSession = object;\nexport const fake = {} as ClientSession;\n',
        ruleId: 'no-restricted-syntax'
      },
      {
        name: 'app instrumentation statically importing @fastgpt/dal/testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'projects/app/src/instrumentation-node.ts'),
        code: "import { verifyMongoCollectionsIndexSync } from '@fastgpt/dal/testing/schemaGuard';\nexport const run = () => verifyMongoCollectionsIndexSync;\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'app instrumentation dynamically importing @fastgpt/dal/testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'projects/app/src/instrumentation-node.ts'),
        code: "export const run = async () => import('@fastgpt/dal/testing/schemaGuard');\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'service dynamically requiring @fastgpt/dal/db/testing',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: "export const run = () => require('@fastgpt/dal/db/testing');\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL db production file importing ../testing/schemaGuard via relative path',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/runtime.ts'),
        code: "import { discoverDalRepoDomains } from '../testing/schemaGuard';\nexport const run = () => discoverDalRepoDomains;\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL db production file importing ./testing via relative path',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/runtime.ts'),
        code: "export const run = async () => import('./testing');\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      },
      {
        name: 'DAL repo implementation importing ../../../../testing/schemaGuard via deep relative path',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "import { discoverDalRepoDomains } from '../../../../testing/schemaGuard';\nexport const run = () => discoverDalRepoDomains;\n",
        ruleId: 'fastgpt/no-private-dal-repo-imports'
      }
    ];

    for (const testCase of forbiddenCases) {
      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const hits = lintResult.messages.filter((message) => message.ruleId === testCase.ruleId);
      expect(hits.length, `ESLint missed DAL redline: ${testCase.name}`).toBeGreaterThan(0);
      if ('exactErrorRuleIds' in testCase && testCase.exactErrorRuleIds !== undefined) {
        const errorRuleIds = lintResult.messages
          .filter((message) => message.severity === 2)
          .map((message) => message.ruleId);
        expect(errorRuleIds, `Unexpected ESLint diagnostics for ${testCase.name}`).toEqual(
          testCase.exactErrorRuleIds
        );
      }
    }

    const allowedCases = [
      {
        name: 'DAL Date.UTC with a four-digit year literal',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: 'export const startOfYear = Date.UTC(2026, 0, 1);\n'
      },
      {
        name: 'repo.type.ts importing L0 parse & types cleanly',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/repo.type.ts'),
        code: "import { z } from 'zod';\nimport { PersistedDateSchema } from '../../parse';\nimport type { DbReadOptions, DbWriteOptions } from '../../types';\nexport const DemoSchema = z.object({ at: PersistedDateSchema });\nexport type DemoReadOpts = DbReadOptions;\nexport type DemoWriteOpts = DbWriteOptions;\n"
      },
      {
        name: 'DAL testing helper importing sibling testing index cleanly',
        filePath: path.join(REPO_ROOT, 'packages/dal/testing/schemaGuard.ts'),
        code: "import { createMongoTestHarness } from './index';\nexport const run = () => createMongoTestHarness;\n"
      },
      {
        name: 'test file importing @fastgpt/dal/testing helpers',
        filePath: path.join(REPO_ROOT, 'packages/dal/test/db/demo.test.ts'),
        code: "import { createDalTestRuntime } from '@fastgpt/dal/testing';\nexport const run = () => createDalTestRuntime;\n"
      },
      {
        name: 'mongo/repo.ts using object projection and returnDocument: after',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: "export class Demo {\n  model!: { find: (f: object, p: object) => unknown; findOneAndUpdate: (f: object, u: object, o: object) => unknown };\n  run() {\n    this.model.find({}, { _id: 1, name: 1 });\n    return this.model.findOneAndUpdate({}, {}, { returnDocument: 'after' });\n  }\n}\n"
      },
      {
        name: 'mongo/schema.ts with fields named type/text/index and explicit defineMongoCollection indexes unique/sparse',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/schema.ts'),
        code: "import { Schema } from 'mongoose';\nimport { defineMongoCollection } from '../../../mongo/collection';\nconst DemoSchema = new Schema({ type: String, text: { type: String, required: true }, index: { type: Number }, expires: { type: Date } }, { versionKey: false });\nexport const demoCol = defineMongoCollection({ name: 'demo', schema: DemoSchema, indexes: [{ key: { text: 1 }, options: { name: 'fg_demo_text', unique: true, sparse: true } }] });\n"
      },
      {
        name: 'service using runMongoSessionTasks, sequential query.session, non-tx readOpts, and independent parallel mongoSessionRun',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'declare const runMongoSessionTasks: <T>(s: unknown, tasks: readonly (() => Promise<T>)[]) => Promise<T[]>;\ndeclare const mongoSessionRun: <T>(fn: (s: unknown) => Promise<T>) => Promise<T>;\ndeclare const model: { findOne: () => { session: (s: unknown) => void; lean: () => Promise<number> } };\ndeclare const query: (o: { session?: unknown }) => Promise<number>;\ndeclare const fetchExternal: () => Promise<string>;\nexport const run = async (session?: unknown) => {\n  const q = model.findOne();\n  if (session) q.session(session);\n  await q.lean();\n  await runMongoSessionTasks(session, [() => query({ session }), () => query({ session })]);\n  await Promise.all([mongoSessionRun((s1) => query({ session: s1 })), mongoSessionRun((s2) => query({ session: s2 }))]);\n  return Promise.all([fetchExternal(), fetchExternal()]);\n};\n'
      },
      {
        name: 'mongo/repo.ts running Promise.all with non-tx this.readOpts({ useReadReplica })',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/mongo/repo.ts'),
        code: 'export class Demo {\n  readOpts!: (o: object) => object;\n  model!: { find: (f: object, p: object, o: object) => Promise<unknown>; countDocuments: (f: object, o: object) => Promise<number> };\n  run(useReadReplica?: boolean) {\n    const readOpts = this.readOpts({ useReadReplica });\n    return Promise.all([this.model.find({}, { _id: 1 }, readOpts), this.model.countDocuments({}, readOpts)]);\n  }\n}\n'
      },
      {
        name: 'service combining single tx write with external fetch, chained Model.findOne().session() without tainting Model, lazy Mongoose Query, named thunk factory in map, distinct typed sessions, and race followed by explicit await op',
        filePath: path.join(REPO_ROOT, 'packages/service/core/demo/controller.ts'),
        code: 'type ClientSession = object;\ndeclare const getOtherSession: () => ClientSession;\ndeclare const delay: (ms: number) => Promise<void>;\ndeclare const runMongoSessionTasks: <T>(s: ClientSession | undefined, tasks: readonly (() => Promise<T>)[]) => Promise<T[]>;\ndeclare const Model: { findOne: (f?: object) => { session: (s: unknown) => { lean: () => Promise<unknown> }; lean: () => Promise<unknown> } };\ndeclare const write: (o: { id?: string; session?: ClientSession }) => Promise<void>;\ndeclare const fetchMetadata: () => Promise<string>;\nexport const run = async ({ flag, ids, session }: { flag: boolean; ids: string[]; session?: ClientSession }) => {\n  await Model.findOne().session(session).lean();\n  await Promise.all([Model.findOne({ a: 1 }).lean(), Model.findOne({ b: 2 }).lean()]);\n  const combo = Promise.all([write({ session }), fetchMetadata()]);\n  await combo;\n  await write({ session });\n  const racedOp = write({ session });\n  const racedSeparate = Promise.race([racedOp, delay(10)]);\n  await racedSeparate;\n  await racedOp;\n  await write({ session });\n  const otherSession: ClientSession = getOtherSession();\n  await Promise.all([write({ session }), write({ session: otherSession })]);\n  const makeTask = (id: string) => (id ? () => write({ id, session }) : () => Promise.resolve());\n  const namedTasks = ids.map(makeTask);\n  const inlineTasks = ids.map((id) => () => write({ id, session }));\n  await runMongoSessionTasks(session, namedTasks);\n  await runMongoSessionTasks(session, inlineTasks);\n  const lazyQuery = Model.findOne({ c: 3 }).session(session);\n  await write({ session });\n  await lazyQuery.lean();\n  const p = write({ session });\n  if (flag) {\n    await p;\n  } else {\n    await p;\n  }\n  await write({ session });\n};\n'
      },
      {
        name: 'DAL testing helper importing ../db/testing',
        filePath: path.join(REPO_ROOT, 'packages/dal/testing/schemaGuard.ts'),
        code: "import { createMongoTestHarness } from '../db/testing';\nexport const run = () => createMongoTestHarness;\n"
      },
      {
        name: 'Pro schema guard test importing @fastgpt/dal/testing/schemaGuard',
        filePath: path.join(REPO_ROOT, 'pro/admin/test/dal/db/schema-drift-guard.test.ts'),
        code: "import { verifyMongoCollectionsIndexSync } from '@fastgpt/dal/testing/schemaGuard';\nexport const run = () => verifyMongoCollectionsIndexSync;\n"
      },
      {
        name: 'oceanbase/repo.ts using this.prepareWriteTx(tx) with early return, sequential execute().then(), lazy Kysely mutator, and unrelated destructured .run',
        filePath: path.join(REPO_ROOT, 'packages/dal/db/repos/demo/oceanbase/repo.ts'),
        code: "declare const runner: { run: <T>(fn: (worker: { fetch: (k: string) => Promise<void> }) => Promise<T>) => Promise<T> };\nexport class Demo {\n  prepareWriteTx!: (tx?: unknown) => { executor: unknown; run: <T>(fn: (e: { deleteFrom: (t: string) => { where: (c: string, op: string, v: string) => { where: (c: string, op: string, v: string) => { execute: () => Promise<unknown[]> }; execute: () => Promise<unknown[]> }; execute: () => Promise<unknown[]> } }, activeTx: unknown) => Promise<T>) => Promise<T> };\n  insertChunked!: (o: { tx?: unknown }) => Promise<void>;\n  async run(id: string | null, teamId: string | null, tx?: unknown) {\n    const writeTx = this.prepareWriteTx(tx);\n    if (!id) return 0;\n    await writeTx.run(async (exec, activeTx) => {\n      let q = exec.deleteFrom('a').where('_id', '=', id);\n      if (teamId) q = q.where('team_id', '=', teamId);\n      await q.execute().then((rows) => rows.length);\n      await this.insertChunked({ tx: activeTx });\n    });\n    const { run: runExternal } = runner;\n    await runExternal(async (worker) => Promise.all([worker.fetch('a'), worker.fetch('b')]));\n    return 1;\n  }\n}\n"
      },
      {
        name: 'clean Pro _shared contract with Zod and PersistedDateSchema',
        filePath: path.join(REPO_ROOT, 'pro/admin/src/dal/db/repos/_shared/demo.ts'),
        code: "import z from 'zod';\nimport { PersistedDateSchema } from '@fastgpt/dal/db/parse';\nexport const DemoSchema = z.object({ at: PersistedDateSchema });\n"
      }
    ];

    for (const testCase of allowedCases) {
      const [lintResult] = await eslint.lintText(testCase.code, { filePath: testCase.filePath });
      const errors = lintResult.messages.filter((message) => message.severity === 2);
      expect(errors, `ESLint false positive: ${testCase.name}`).toEqual([]);
    }
  }, 30_000);
});
