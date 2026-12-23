import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { sql, type CompiledQuery, type QueryResult } from 'kysely';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { DbConfigurationError, DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import { inspectOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/inspect';
import {
  formatOceanBaseMigrationInspectReport,
  parseOceanBaseInspectCliArgs,
  runOceanBaseMigrationInspectCli,
  sanitizeOceanBaseUriForDisplay
} from '@fastgpt/dal/db/oceanbase/migrations/inspectCli';
import { coreOceanBaseDdlMigrations } from '@fastgpt/dal/db/oceanbase/migrations/registry';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import {
  rollbackOceanBaseDdlMigrations,
  runOceanBaseDdlMigrations,
  type OceanBaseMigrationLeaseRunner
} from '@fastgpt/dal/db/oceanbase/migrations/runner';
import {
  buildOceanBaseDdlMigrationLeaseKey,
  computeOceanBaseMigrationChecksum,
  OCEANBASE_MIGRATIONS_LEDGER_DDL,
  OCEANBASE_MIGRATIONS_TABLE_NAME,
  OceanBaseMigrationError,
  OceanBaseMigrationScopeSchema,
  PHASE1B_OCEANBASE_MIGRATION_SLOTS,
  validateOceanBaseDdlMigrations,
  validateOceanBasePhase1BMigrationSlots,
  type OceanBaseDdlMigration,
  type OceanBaseMigrationLedgerRow
} from '@fastgpt/dal/db/oceanbase/migrations/types';
import { closeDbRuntime, configureDbRuntime, DbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbDatasource } from '@fastgpt/dal/db/types';
import {
  RedisLeaseAcquireError,
  RedisLeaseLostError,
  RedisLeaseUnavailableError
} from '@fastgpt/dal/redis/caches/lease';
import { createMockOceanBaseKysely, createOceanBaseTestHarness } from '@fastgpt/dal/testing';
import {
  extractOceanBaseCreateTableNames,
  inspectDalRegistryCompleteness,
  inspectOceanBaseCoverage
} from '@fastgpt/dal/testing/schemaGuard';
import {
  inspectOceanBaseDdlCompliance,
  inspectOceanBaseRepoRedlines
} from '../../testing/oceanbaseGuard';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const PNPM_BIN = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

/** 通过对外正式静默入口 `pnpm --silent db:ob:inspect` 运行子进程并收集退出码与输出。 */
const runFormalInspectCliSubprocess = ({
  args,
  env
}: {
  args: readonly string[];
  env?: Record<string, string | undefined>;
}) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.OCEANBASE_DB_URI;
    delete childEnv.OCEANBASE_LOG_DB_URI;
    delete childEnv.OCEANBASE_URL;
    delete childEnv.SEEKDB_URL;
    if (env !== undefined) {
      for (const [key, value] of Object.entries(env)) {
        if (value === undefined) {
          delete childEnv[key];
        } else {
          childEnv[key] = value;
        }
      }
    }

    const child = spawn(PNPM_BIN, ['--silent', 'db:ob:inspect', '--', ...args], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });

/** 基于内存表模拟单个物理 OceanBase 库的 `_fg_migrations` 账本与 DDL 执行日志，供无 Docker L0 单测使用。 */
const createInMemoryOceanBaseLedgerDb = ({
  initialLedgerExists = false,
  initialRows = [],
  onExecute
}: {
  initialLedgerExists?: boolean;
  initialRows?: readonly OceanBaseMigrationLedgerRow[];
  onExecute?: (
    query: CompiledQuery,
    state: { ledgerExists: boolean; rows: OceanBaseMigrationLedgerRow[] }
  ) => QueryResult<any> | void;
} = {}) => {
  const rows: OceanBaseMigrationLedgerRow[] = initialRows.map((row) => ({ ...row }));
  const state = { ledgerExists: initialLedgerExists, rows };
  const executedSql: string[] = [];

  const { db, queries } = createMockOceanBaseKysely((compiled): QueryResult<any> => {
    executedSql.push(compiled.sql);
    const customResult = onExecute?.(compiled, state);
    if (customResult !== undefined) {
      return customResult;
    }

    const normalized = compiled.sql.trim();
    if (
      normalized.startsWith(`CREATE TABLE IF NOT EXISTS \`${OCEANBASE_MIGRATIONS_TABLE_NAME}\``)
    ) {
      state.ledgerExists = true;
      return { rows: [] };
    }

    if (
      normalized.startsWith('select') &&
      normalized.includes(`\`${OCEANBASE_MIGRATIONS_TABLE_NAME}\``)
    ) {
      if (!state.ledgerExists) {
        throw Object.assign(new Error("Table 'test._fg_migrations' doesn't exist"), {
          code: 'ER_NO_SUCH_TABLE',
          errno: 1146
        });
      }
      const scope = String(compiled.parameters[0]);
      if (compiled.parameters.length === 2) {
        const id = String(compiled.parameters[1]);
        return {
          rows: rows
            .filter((row) => row.scope === scope && row.id === id)
            .map((row) => ({ ...row }))
        };
      }
      return {
        rows: rows
          .filter((row) => row.scope === scope)
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((row) => ({ ...row }))
      };
    }

    if (
      normalized.startsWith('insert into') &&
      normalized.includes(`\`${OCEANBASE_MIGRATIONS_TABLE_NAME}\``)
    ) {
      const [scope, id, checksum, appliedAt, rolledBackAt] = compiled.parameters as [
        string,
        string,
        string,
        Date,
        Date | null
      ];
      if (rows.some((row) => row.scope === scope && row.id === id)) {
        throw Object.assign(new Error('Duplicate entry for key PRIMARY'), {
          code: 'ER_DUP_ENTRY',
          errno: 1062
        });
      }
      rows.push({
        scope,
        id,
        checksum,
        applied_at: appliedAt,
        rolled_back_at: rolledBackAt
      });
      return { rows: [], numAffectedRows: 1n };
    }

    if (
      normalized.startsWith('update') &&
      normalized.includes(`\`${OCEANBASE_MIGRATIONS_TABLE_NAME}\``)
    ) {
      if (normalized.includes('set `rolled_back_at` = ?')) {
        const [rolledBackAt, scope, id] = compiled.parameters as [Date, string, string];
        const target = rows.find(
          (row) => row.scope === scope && row.id === id && row.rolled_back_at === null
        );
        if (!target) {
          return { rows: [], numChangedRows: 0n, numAffectedRows: 0n };
        }
        target.rolled_back_at = rolledBackAt;
        return { rows: [], numChangedRows: 1n, numAffectedRows: 1n };
      }

      const [appliedAt, rolledBackAt, scope, id, expectedChecksum] = compiled.parameters as [
        Date,
        Date | null,
        string,
        string,
        string
      ];
      const target = rows.find(
        (row) =>
          row.scope === scope &&
          row.id === id &&
          row.checksum === expectedChecksum &&
          row.rolled_back_at !== null
      );
      if (!target) {
        return { rows: [], numChangedRows: 0n, numAffectedRows: 0n };
      }
      target.applied_at = appliedAt;
      target.rolled_back_at = rolledBackAt;
      return { rows: [], numChangedRows: 1n, numAffectedRows: 1n };
    }

    return { rows: [] };
  });

  return { db, queries, executedSql, rows, state };
};

const createTrackedLeaseRunner = ({
  onAssertValid
}: {
  onAssertValid?: (callIndex: number, key: string) => void;
} = {}) => {
  const leaseCalls: Array<{ key: string; label: string; ttlMs: number; renewIntervalMs?: number }> =
    [];
  let assertValidCount = 0;

  const leaseCache: OceanBaseMigrationLeaseRunner = {
    withLease: async ({ key, label, ttlMs, renewIntervalMs, fn }) => {
      leaseCalls.push({ key, label, ttlMs, renewIntervalMs });
      const controller = new AbortController();
      return fn({
        signal: controller.signal,
        assertValid: () => {
          assertValidCount += 1;
          onAssertValid?.(assertValidCount, key);
        }
      });
    }
  };

  return {
    leaseCache,
    leaseCalls,
    getAssertValidCount: () => assertValidCount
  };
};

describe('@fastgpt/dal OceanBase versioned DDL migrator (L0)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('validates migration ordering, uniqueness, SQL non-emptiness, and deterministic SHA-256 checksums', () => {
    expect(OCEANBASE_MIGRATIONS_LEDGER_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `_fg_migrations`'
    );
    expect(OCEANBASE_MIGRATIONS_LEDGER_DDL).toContain('PRIMARY KEY (`scope`, `id`)');
    expect(OCEANBASE_MIGRATIONS_LEDGER_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
    expect(() => validateOceanBaseDdlMigrations(coreOceanBaseDdlMigrations)).not.toThrow();
    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: coreOceanBaseDdlMigrations
      })
    ).not.toThrow();
    const initialAppRegMigration = coreOceanBaseDdlMigrations.find(
      (migration) => migration.id === '20261208_0001_app_registrations'
    );
    expect(initialAppRegMigration).toBeDefined();
    expect(initialAppRegMigration?.datasource).toBe('main');
    expect(computeOceanBaseMigrationChecksum(initialAppRegMigration!)).toBe(
      '6d2ae99001d2d09c7f6112bf987d5fe7aeabe345e7da6dcd5aa1be431430e7e9'
    );
    expect(coreOceanBaseDdls.flatMap((ddl) => extractOceanBaseCreateTableNames(ddl))).toContain(
      'app_registrations'
    );
    const appCoreMigration = coreOceanBaseDdlMigrations.find(
      (migration) => migration.id === '20261215_1700_app_core'
    );
    expect(appCoreMigration).toBeDefined();
    expect(appCoreMigration?.datasource).toBe('main');
    expect(appCoreMigration?.up.flatMap((ddl) => extractOceanBaseCreateTableNames(ddl))).toEqual([
      'app_versions',
      'app_version_resources',
      'apps',
      'app_ancestors',
      'app_model_issues'
    ]);
    const allRegisteredTables = coreOceanBaseDdls.flatMap((ddl) =>
      extractOceanBaseCreateTableNames(ddl)
    );
    for (const table of [
      'app_versions',
      'app_version_resources',
      'apps',
      'app_ancestors',
      'app_model_issues'
    ]) {
      expect(allRegisteredTables).toContain(table);
    }

    // 校验和忽略 CRLF 与首尾空白，且不受 description 或 down 变动影响；up 变更立即改变校验和
    const baseMigration: OceanBaseDdlMigration = {
      id: '20261208_0001_demo',
      datasource: 'main',
      description: 'v1',
      up: ['CREATE TABLE IF NOT EXISTS `demo` (`_id` VARCHAR(24))']
    };
    const crlfMigration: OceanBaseDdlMigration = {
      id: '20261208_0001_demo',
      datasource: 'main',
      description: 'edited description',
      up: ['  CREATE TABLE IF NOT EXISTS `demo` (`_id` VARCHAR(24))\r\n'],
      down: ['DROP TABLE IF EXISTS `demo`']
    };
    const mutatedMigration: OceanBaseDdlMigration = {
      ...baseMigration,
      up: ['CREATE TABLE IF NOT EXISTS `demo` (`_id` VARCHAR(32))']
    };
    expect(computeOceanBaseMigrationChecksum(baseMigration)).toBe(
      computeOceanBaseMigrationChecksum(crlfMigration)
    );
    expect(computeOceanBaseMigrationChecksum(baseMigration)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeOceanBaseMigrationChecksum(mutatedMigration)).not.toBe(
      computeOceanBaseMigrationChecksum(baseMigration)
    );

    // 重复 id（即使跨 main/log）必须拒绝，避免 shared 模式主键冲突
    expect(() =>
      validateOceanBaseDdlMigrations([
        { id: '20261208_0001_a', datasource: 'main', description: 'a', up: ['SELECT 1'] },
        { id: '20261208_0001_a', datasource: 'log', description: 'b', up: ['SELECT 1'] }
      ])
    ).toThrow(OceanBaseMigrationError);

    // 非严格递增排序拒绝
    expect(() =>
      validateOceanBaseDdlMigrations([
        { id: '20261208_0002_b', datasource: 'main', description: 'b', up: ['SELECT 1'] },
        { id: '20261208_0001_a', datasource: 'main', description: 'a', up: ['SELECT 1'] }
      ])
    ).toThrow(OceanBaseMigrationError);

    // 空 up / 空白 SQL 拒绝
    expect(() =>
      validateOceanBaseDdlMigrations([
        { id: '20261208_0001_a', datasource: 'main', description: 'a', up: [] }
      ])
    ).toThrow(OceanBaseMigrationError);
    expect(() =>
      validateOceanBaseDdlMigrations([
        { id: '20261208_0001_a', datasource: 'main', description: 'a', up: ['   '] }
      ])
    ).toThrow(OceanBaseMigrationError);
    expect(() =>
      validateOceanBaseDdlMigrations([
        {
          id: '20261208_0001_a',
          datasource: 'main',
          description: 'a',
          up: ['SELECT 1'],
          down: ['  ']
        }
      ])
    ).toThrow(OceanBaseMigrationError);
  });

  it('locks OB-1..OB-20 Phase 1B migration ID slots per scope/datasource and detects schemaGuard coverage gaps', async () => {
    const coreSlots = PHASE1B_OCEANBASE_MIGRATION_SLOTS.filter((s) => s.scope === 'core');
    const proSlots = PHASE1B_OCEANBASE_MIGRATION_SLOTS.filter((s) => s.scope === 'pro');
    expect(coreSlots).toHaveLength(19);
    expect(proSlots).toHaveLength(2);

    expect(() =>
      validateOceanBaseDdlMigrations(
        coreSlots.map((slot) => ({
          id: slot.id,
          datasource: slot.datasource,
          description: slot.pr,
          up: ['SELECT 1']
        }))
      )
    ).not.toThrow();
    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: [
          ...coreOceanBaseDdlMigrations,
          ...coreSlots.map((slot) => ({
            id: slot.id,
            datasource: slot.datasource,
            description: slot.pr,
            up: ['SELECT 1']
          })),
          {
            id: '20261220_0001_post_phase1b',
            datasource: 'main',
            description: 'post phase 1b',
            up: ['SELECT 1']
          }
        ]
      })
    ).not.toThrow();

    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: [
          {
            id: '20261215_0999_unallocated',
            datasource: 'main',
            description: 'invalid',
            up: ['SELECT 1']
          }
        ]
      })
    ).toThrow(OceanBaseMigrationError);
    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: [
          {
            id: '20261215_0701_tracks_main',
            datasource: 'log',
            description: 'wrong datasource',
            up: ['SELECT 1']
          }
        ]
      })
    ).toThrow(OceanBaseMigrationError);
    expect(() =>
      validateOceanBasePhase1BMigrationSlots({
        scope: 'core',
        migrations: [
          {
            id: '20261215_0100_pro_domains_informs',
            datasource: 'main',
            description: 'wrong scope',
            up: ['SELECT 1']
          }
        ]
      })
    ).toThrow(OceanBaseMigrationError);

    // 验证 schemaGuard 对 ER 多子表 DDL 计数与全仓 OB 覆盖静态守卫的失败判定
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-ob0-guard-'));
    try {
      const reposRoot = path.join(tmpRoot, 'packages/dal/db/repos');
      const erDomain = path.join(reposRoot, 'multiTableDomain');
      fs.mkdirSync(path.join(erDomain, 'mongo'), { recursive: true });
      fs.mkdirSync(path.join(erDomain, 'oceanbase'), { recursive: true });
      fs.writeFileSync(path.join(erDomain, 'repo.type.ts'), 'export type X = {};\n');
      fs.writeFileSync(
        path.join(erDomain, 'repo.ts'),
        "import { defineRepoToken } from '../../container';\nexport const MultiRepoToken = defineRepoToken('Multi', { mongo: () => ({}), oceanbase: () => ({}) });\n"
      );
      fs.writeFileSync(
        path.join(erDomain, 'mongo/schema.ts'),
        "export const multiMongoCollection = defineMongoCollection({ name: 'multi' });\n"
      );
      const PARENT_DDL =
        'CREATE TABLE IF NOT EXISTS `parent` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;';
      const CHILD_DDL =
        'CREATE TABLE IF NOT EXISTS `child` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;';
      fs.writeFileSync(
        path.join(erDomain, 'oceanbase/table.ts'),
        [
          `export const PARENT_DDL = ${JSON.stringify(PARENT_DDL)};`,
          `export const CHILD_DDL = ${JSON.stringify(CHILD_DDL)};`
        ].join('\n')
      );
      fs.writeFileSync(
        path.join(erDomain, 'oceanbase/repo.ts'),
        "export class ObRepo extends OceanBaseRepositoryBase { constructor() { super({ tableName: 'parent' }); } }\n"
      );

      const newUncoveredDomain = path.join(reposRoot, 'newTableWithoutOb');
      fs.mkdirSync(path.join(newUncoveredDomain, 'mongo'), { recursive: true });
      fs.writeFileSync(path.join(newUncoveredDomain, 'repo.type.ts'), 'export type Y = {};\n');
      fs.writeFileSync(
        path.join(newUncoveredDomain, 'repo.ts'),
        "import { defineRepoToken } from '../../container';\nexport const NewRepoToken = defineRepoToken('New', { mongo: () => ({}) });\n"
      );
      fs.writeFileSync(
        path.join(newUncoveredDomain, 'mongo/schema.ts'),
        "export const newMongoCollection = defineMongoCollection({ name: 'new' });\n"
      );

      const reposRegistryPath = path.join(reposRoot, 'registry.ts');
      fs.writeFileSync(
        reposRegistryPath,
        [
          "import { multiMongoCollection } from './multiTableDomain/mongo/schema';",
          "import { newMongoCollection } from './newTableWithoutOb/mongo/schema';",
          "import { PARENT_DDL, CHILD_DDL } from './multiTableDomain/oceanbase/table';",
          'export const coreMongoCollections = [multiMongoCollection, newMongoCollection];',
          'export const coreOceanBaseDdls = [PARENT_DDL, CHILD_DDL];'
        ].join('\n')
      );

      // 2 个 CREATE TABLE 且 registry 计数为 2 时应通过完整性校验，缺少 1 个或 DDL 内容缺失均报错
      expect(
        inspectDalRegistryCompleteness({
          reposRoot,
          registryFilePath: reposRegistryPath,
          registeredMongoCount: 2,
          registeredOceanBaseCount: 2,
          registeredOceanBaseDdls: [PARENT_DDL, CHILD_DDL]
        })
      ).toEqual([]);
      expect(
        inspectDalRegistryCompleteness({
          reposRoot,
          registryFilePath: reposRegistryPath,
          registeredMongoCount: 2,
          registeredOceanBaseCount: 1
        })
      ).toContain(
        'Registered oceanBaseDdls count (1) !== declared OceanBase CREATE TABLE count (2)'
      );

      const validMigrations: OceanBaseDdlMigration[] = [
        {
          id: '20261215_0100_infra_locks',
          datasource: 'main',
          description: 'multi table initial DDL',
          up: [PARENT_DDL, CHILD_DDL]
        }
      ];

      // 过渡期默认（requireNewReposOceanBase=false）：纯 Mongo-only 新增物理表/CQRS 视图允许不入白名单，
      // 但仍会归入 pendingTableRepos / pendingViewRepos 持续追踪，且已实现 OB 的域仍强制从白名单收缩。
      const newViewWithoutOb = path.join(reposRoot, 'newViewWithoutOb');
      fs.mkdirSync(path.join(newViewWithoutOb, 'mongo'), { recursive: true });
      fs.writeFileSync(path.join(newViewWithoutOb, 'repo.type.ts'), 'export type V = {};\n');
      fs.writeFileSync(
        path.join(newViewWithoutOb, 'repo.ts'),
        "import { defineRepoToken } from '../../container';\nexport const NewViewToken = defineRepoToken('NewView', { mongo: () => ({}) });\n"
      );
      try {
        const relaxedCoverage = inspectOceanBaseCoverage({
          reposRoot,
          oceanBaseDdls: [PARENT_DDL, CHILD_DDL],
          oceanBaseMigrations: validMigrations,
          cqrsReadViewRepos: new Set(['newViewWithoutOb']),
          pendingOceanBaseRepos: new Set(['multiTableDomain'])
        });
        expect(relaxedCoverage.coveredTableRepos).toEqual(['multiTableDomain']);
        expect(relaxedCoverage.pendingTableRepos).toEqual(['newTableWithoutOb']);
        expect(relaxedCoverage.pendingViewRepos).toEqual(['newViewWithoutOb']);
        expect(relaxedCoverage.violations).toEqual([
          'Remove OB-implemented repo "multiTableDomain" from PENDING_OCEANBASE_REPOS'
        ]);

        // 严格模式（requireNewReposOceanBase=true）：未列入白名单的缺失 OB 新表与新视图都会阻断
        const strictCoverage = inspectOceanBaseCoverage({
          reposRoot,
          oceanBaseDdls: [PARENT_DDL, CHILD_DDL],
          oceanBaseMigrations: validMigrations,
          cqrsReadViewRepos: new Set(['newViewWithoutOb']),
          pendingOceanBaseRepos: new Set(['multiTableDomain']),
          requireNewReposOceanBase: true
        });
        expect(strictCoverage.coveredTableRepos).toEqual(['multiTableDomain']);
        expect(strictCoverage.pendingTableRepos).toEqual(['newTableWithoutOb']);
        expect(strictCoverage.pendingViewRepos).toEqual(['newViewWithoutOb']);
        expect(strictCoverage.violations).toEqual([
          'Remove OB-implemented repo "multiTableDomain" from PENDING_OCEANBASE_REPOS',
          'Repo "newTableWithoutOb" is missing OceanBase implementation (new tables added during Phase 1B must implement OceanBase)',
          'CQRS read-view "newViewWithoutOb" is missing OceanBase implementation (new read-views must implement OceanBase)'
        ]);

        // 过渡期放宽不豁免半套 OB 挂载：新表只写了 oceanbase/table.ts 或视图只写了 oceanbase/repo.ts 仍强制阻断
        const partialObDomain = path.join(reposRoot, 'partialObDomain');
        fs.mkdirSync(path.join(partialObDomain, 'mongo'), { recursive: true });
        fs.mkdirSync(path.join(partialObDomain, 'oceanbase'), { recursive: true });
        fs.writeFileSync(path.join(partialObDomain, 'repo.type.ts'), 'export type P = {};\n');
        fs.writeFileSync(
          path.join(partialObDomain, 'repo.ts'),
          "import { defineRepoToken } from '../../container';\nexport const PartialRepoToken = defineRepoToken('Partial', { mongo: () => ({}) });\n"
        );
        fs.writeFileSync(
          path.join(partialObDomain, 'mongo/schema.ts'),
          "export const partialMongoCollection = defineMongoCollection({ name: 'partial' });\n"
        );
        fs.writeFileSync(
          path.join(partialObDomain, 'oceanbase/table.ts'),
          'export const PARTIAL_DDL = "CREATE TABLE IF NOT EXISTS `partial` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;";\n'
        );
        fs.mkdirSync(path.join(newViewWithoutOb, 'oceanbase'), { recursive: true });
        fs.writeFileSync(
          path.join(newViewWithoutOb, 'oceanbase/repo.ts'),
          'export class ObNewViewRepo {}\n'
        );
        try {
          const partialCoverage = inspectOceanBaseCoverage({
            reposRoot,
            oceanBaseDdls: [PARENT_DDL, CHILD_DDL],
            oceanBaseMigrations: validMigrations,
            cqrsReadViewRepos: new Set(['newViewWithoutOb'])
          });
          expect(partialCoverage.violations).toEqual([
            'CQRS read-view "newViewWithoutOb" has partial OceanBase wiring (oceanbase/repo.ts=true, repo.ts provider=false)',
            expect.stringContaining(
              'Repo "partialObDomain" has incomplete or mismatched OceanBase wiring'
            )
          ]);
        } finally {
          fs.rmSync(partialObDomain, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(newViewWithoutOb, { recursive: true, force: true });
      }

      // 仅在 down 引用建表 DDL、up 仅 SELECT 1 时必须判未覆盖
      const downOnlyCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [PARENT_DDL, CHILD_DDL],
        oceanBaseMigrations: [
          {
            id: '20261215_0100_infra_locks',
            datasource: 'main',
            description: 'down-only fixture',
            up: ['SELECT 1'],
            down: [PARENT_DDL, CHILD_DDL]
          }
        ],
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(downOnlyCoverage.coveredTableRepos).toEqual([]);
      expect(downOnlyCoverage.violations).toEqual([expect.stringContaining('migrationsUp=false')]);

      // 历史迁移冻结后，table.ts 扩列、DDL 数组调整顺序并追加 ALTER 迁移时，旧账本不触发 checksum_mismatch 且守卫通过
      const expandedParentDdl =
        'CREATE TABLE IF NOT EXISTS `parent` (`_id` VARCHAR(24) NOT NULL, `extra` VARCHAR(32) NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;';
      fs.writeFileSync(
        path.join(erDomain, 'oceanbase/table.ts'),
        [
          `export const PARENT_DDL = ${JSON.stringify(expandedParentDdl)};`,
          `export const CHILD_DDL = ${JSON.stringify(CHILD_DDL)};`
        ].join('\n')
      );
      const evolvedLedgerDb = createInMemoryOceanBaseLedgerDb({
        initialLedgerExists: true,
        initialRows: [
          {
            scope: 'core',
            id: validMigrations[0]!.id,
            checksum: computeOceanBaseMigrationChecksum(validMigrations[0]!),
            applied_at: new Date('2026-12-15T00:00:00Z'),
            rolled_back_at: null
          }
        ]
      });
      const evolvedRuntime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => evolvedLedgerDb.db
      });
      const evolvedMigrations: OceanBaseDdlMigration[] = [
        ...validMigrations,
        {
          id: '20261220_0001_parent_expand',
          datasource: 'main',
          description: 'expand parent column',
          up: ['ALTER TABLE `parent` ADD COLUMN `extra` VARCHAR(32) NULL']
        }
      ];
      const evolvedReport = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: evolvedMigrations,
        runtime: evolvedRuntime,
        leaseCache: createTrackedLeaseRunner().leaseCache
      });
      expect(evolvedReport.datasources[0]?.applied).toEqual(['20261220_0001_parent_expand']);
      expect(evolvedReport.datasources[0]?.skippedApplied).toEqual(['20261215_0100_infra_locks']);
      const reorderedCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [CHILD_DDL, expandedParentDdl],
        oceanBaseMigrations: evolvedMigrations,
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(reorderedCoverage.coveredTableRepos).toEqual(['multiTableDomain']);
      expect(reorderedCoverage.violations).toEqual([]);

      // 跨数据源错挂负例：tracks (main) 与 telemetry_logs (log) 互换放到 0701(main)/0702(log) 槽位，槽位本身合法但守卫必须报错
      const trackDomain = path.join(reposRoot, 'track');
      fs.mkdirSync(path.join(trackDomain, 'mongo'), { recursive: true });
      fs.mkdirSync(path.join(trackDomain, 'oceanbase'), { recursive: true });
      fs.writeFileSync(path.join(trackDomain, 'repo.type.ts'), 'export type T = {};\n');
      fs.writeFileSync(
        path.join(trackDomain, 'repo.ts'),
        "import { defineRepoToken } from '../../container';\nexport const TrackRepoToken = defineRepoToken('Track', { mongo: () => ({}), oceanbase: () => ({}) });\n"
      );
      fs.writeFileSync(
        path.join(trackDomain, 'mongo/schema.ts'),
        "export const trackMongoCollection = defineMongoCollection({ name: 'tracks', datasource: 'main' });\n"
      );
      const TRACK_DDL =
        'CREATE TABLE IF NOT EXISTS `tracks` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;';
      fs.writeFileSync(
        path.join(trackDomain, 'oceanbase/table.ts'),
        `export const TRACK_DDL = ${JSON.stringify(TRACK_DDL)};\n`
      );
      fs.writeFileSync(
        path.join(trackDomain, 'oceanbase/repo.ts'),
        "export class ObTrackRepo extends OceanBaseRepositoryBase { constructor() { super({ tableName: 'tracks' }); } }\n"
      );

      const telemetryDomain = path.join(reposRoot, 'telemetryLog');
      fs.mkdirSync(path.join(telemetryDomain, 'mongo'), { recursive: true });
      fs.mkdirSync(path.join(telemetryDomain, 'oceanbase'), { recursive: true });
      fs.writeFileSync(path.join(telemetryDomain, 'repo.type.ts'), 'export type L = {};\n');
      fs.writeFileSync(
        path.join(telemetryDomain, 'repo.ts'),
        "import { defineRepoToken } from '../../container';\nexport const TelemetryRepoToken = defineRepoToken('Telemetry', { mongo: () => ({}), oceanbase: () => ({}) });\n"
      );
      fs.writeFileSync(
        path.join(telemetryDomain, 'mongo/schema.ts'),
        "export const telemetryMongoCollection = defineMongoCollection({ name: 'telemetry_logs', datasource: 'log' });\n"
      );
      const TELEMETRY_DDL =
        'CREATE TABLE IF NOT EXISTS `telemetry_logs` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;';
      fs.writeFileSync(
        path.join(telemetryDomain, 'oceanbase/table.ts'),
        `export const TELEMETRY_DDL = ${JSON.stringify(TELEMETRY_DDL)};\n`
      );
      fs.writeFileSync(
        path.join(telemetryDomain, 'oceanbase/repo.ts'),
        "export class ObTelemetryRepo extends OceanBaseRepositoryBase { constructor() { super({ tableName: 'telemetry_logs', datasource: 'log' }); } }\n"
      );

      const swappedMigrations: OceanBaseDdlMigration[] = [
        ...evolvedMigrations,
        {
          id: '20261215_0701_tracks_main',
          datasource: 'main',
          description: 'miswired log table into main slot',
          up: [TELEMETRY_DDL]
        },
        {
          id: '20261215_0702_telemetry_log',
          datasource: 'log',
          description: 'miswired track table into log slot',
          up: [TRACK_DDL]
        }
      ];
      expect(() =>
        validateOceanBasePhase1BMigrationSlots({ scope: 'core', migrations: swappedMigrations })
      ).not.toThrow();
      const swappedCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
        oceanBaseMigrations: swappedMigrations,
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(swappedCoverage.coveredTableRepos).toEqual(['multiTableDomain']);
      expect(swappedCoverage.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining('table "telemetry_logs" requires datasource "log"'),
          expect.stringContaining('table "tracks" requires datasource "main"')
        ])
      );

      // oceanbase/repo.ts 遗漏 datasource: 'log' 同样被守卫拦截
      const validMatchedMigrations: OceanBaseDdlMigration[] = [
        ...evolvedMigrations,
        {
          id: '20261215_0701_tracks_main',
          datasource: 'main',
          description: 'tracks on main',
          up: [TRACK_DDL]
        },
        {
          id: '20261215_0702_telemetry_log',
          datasource: 'log',
          description: 'telemetry on log',
          up: [TELEMETRY_DDL]
        }
      ];
      fs.writeFileSync(
        path.join(telemetryDomain, 'oceanbase/repo.ts'),
        "export class ObTelemetryRepo extends OceanBaseRepositoryBase { constructor() { super({ tableName: 'telemetry_logs' }); } }\n"
      );
      const repoMismatchCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
        oceanBaseMigrations: validMatchedMigrations,
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(repoMismatchCoverage.coveredTableRepos).toEqual(['multiTableDomain', 'track']);
      expect(repoMismatchCoverage.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining('oceanbase/repo.ts declares datasource "main" which mismatches')
        ])
      );

      // 恢复 telemetryDomain 后验证无法静态确定 datasource 的多种写法均 fail-closed
      fs.writeFileSync(
        path.join(telemetryDomain, 'oceanbase/repo.ts'),
        "export class ObTelemetryRepo extends OceanBaseRepositoryBase { constructor() { super({ tableName: 'telemetry_logs', datasource: 'log' }); } }\n"
      );
      const unresolvableRepoSources = [
        // 1) 提取到 const cfg 后 super(cfg)
        "const cfg = { tableName: 'tracks', readSchema: {}, datasource: 'log' } as const;\nexport class ObTrackRepo extends OceanBaseRepositoryBase { constructor() { super(cfg); } }\n",
        // 2) super({ ...cfg, tableName: 'tracks' }) 未在展开后显式写 datasource
        "const cfg = { datasource: 'log' } as const;\nexport class ObTrackRepo extends OceanBaseRepositoryBase { constructor() { super({ ...cfg, tableName: 'tracks' }); } }\n",
        // 3) super({ datasource: 'main', ...cfg, tableName: 'tracks' }) 展开在后可能覆盖前值
        "const cfg = { datasource: 'log' } as const;\nexport class ObTrackRepo extends OceanBaseRepositoryBase { constructor() { super({ datasource: 'main', ...cfg, tableName: 'tracks' }); } }\n",
        // 4) 别名继承 OceanBaseRepositoryBase（未识别出目标子类时禁止被降级扫描）
        "import { OceanBaseRepositoryBase as ObBase } from '../../../oceanbase/base';\nexport class ObTrackRepo extends ObBase { constructor() { super({ tableName: 'tracks', datasource: 'log' }); } }\n",
        // 5) 别名继承 + 无关辅助类调用 super({ tableName: 'tracks' }) 不可误触发默认 'main'
        "import { OceanBaseRepositoryBase as ObBase } from '../../../oceanbase/base';\nclass HelperBase { constructor(_cfg: unknown) {} }\nexport class UnrelatedHelper extends HelperBase { constructor() { super({ tableName: 'tracks' }); } }\nexport class ObTrackRepo extends ObBase { constructor() { super({ tableName: 'tracks', datasource: 'log' }); } }\n"
      ];
      for (const repoSource of unresolvableRepoSources) {
        fs.writeFileSync(path.join(trackDomain, 'oceanbase/repo.ts'), repoSource);
        const unresolvableCoverage = inspectOceanBaseCoverage({
          reposRoot,
          oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
          oceanBaseMigrations: validMatchedMigrations,
          pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
        });
        expect(unresolvableCoverage.coveredTableRepos).toEqual([
          'multiTableDomain',
          'telemetryLog'
        ]);
        expect(unresolvableCoverage.violations).toEqual(
          expect.arrayContaining([
            expect.stringContaining('oceanbase/repo.ts datasource cannot be statically determined')
          ])
        );
      }

      // 展开之后显式提供静态字面量 datasource: 'main' 可确定覆盖关系，正常通过
      fs.writeFileSync(
        path.join(trackDomain, 'oceanbase/repo.ts'),
        "const cfg = { datasource: 'log' } as const;\nexport class ObTrackRepo extends OceanBaseRepositoryBase { constructor() { super({ ...cfg, tableName: 'tracks', datasource: 'main' }); } }\n"
      );
      const explicitAfterSpreadCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
        oceanBaseMigrations: validMatchedMigrations,
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(explicitAfterSpreadCoverage.coveredTableRepos).toEqual([
        'multiTableDomain',
        'telemetryLog',
        'track'
      ]);
      expect(explicitAfterSpreadCoverage.violations).toEqual([]);

      // 对称校验 mongo/schema.ts：提取到 const、对象展开未显式覆盖，或别名导入叠加无关导出对象时同样 fail-closed
      const unresolvableMongoSources = [
        "const cfg = { name: 'tracks', datasource: 'log' } as const;\nexport const trackMongoCollection = defineMongoCollection(cfg);\n",
        "const cfg = { datasource: 'log' } as const;\nexport const trackMongoCollection = defineMongoCollection({ ...cfg, name: 'tracks' });\n",
        "import { defineMongoCollection as define } from '../../../mongo/collection';\nexport const TrackKind = { click: 'click' } as const;\nexport const trackMongoCollection = define({ name: 'tracks', datasource: 'log' });\n"
      ];
      for (const mongoSource of unresolvableMongoSources) {
        fs.writeFileSync(path.join(trackDomain, 'mongo/schema.ts'), mongoSource);
        const mongoUnresolvableCoverage = inspectOceanBaseCoverage({
          reposRoot,
          oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
          oceanBaseMigrations: validMatchedMigrations,
          pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
        });
        expect(mongoUnresolvableCoverage.coveredTableRepos).toEqual([
          'multiTableDomain',
          'telemetryLog'
        ]);
        expect(mongoUnresolvableCoverage.violations).toEqual(
          expect.arrayContaining([
            expect.stringContaining('mongo/schema.ts datasource cannot be statically determined')
          ])
        );
      }

      // 恢复 track mongo/schema.ts，验证 DDL 模板字符串插值触发针对性报错提示
      fs.writeFileSync(
        path.join(trackDomain, 'mongo/schema.ts'),
        "export const trackMongoCollection = defineMongoCollection({ name: 'tracks', datasource: 'main' });\n"
      );
      fs.writeFileSync(
        path.join(trackDomain, 'oceanbase/table.ts'),
        [
          "export const TrackTableName = 'tracks';",
          'export const TRACK_DDL = `CREATE TABLE IF NOT EXISTS \\`${TrackTableName}\\` (\\`_id\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\`_id\\`));`;'
        ].join('\n') + '\n'
      );
      const interpolatedDdlCompleteness = inspectDalRegistryCompleteness({
        reposRoot,
        registryFilePath: reposRegistryPath,
        registeredMongoCount: 2,
        registeredOceanBaseCount: 2
      });
      expect(interpolatedDdlCompleteness).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'template interpolation or dynamic expression unsupported by static DDL guard'
          )
        ])
      );
      const interpolatedDdlCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [expandedParentDdl, CHILD_DDL, TRACK_DDL, TELEMETRY_DDL],
        oceanBaseMigrations: validMatchedMigrations,
        pendingOceanBaseRepos: new Set(['newTableWithoutOb'])
      });
      expect(interpolatedDdlCoverage.coveredTableRepos).toEqual([
        'multiTableDomain',
        'telemetryLog'
      ]);
      expect(interpolatedDdlCoverage.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining(
            'template interpolation or dynamic expression unsupported by static DDL guard'
          )
        ])
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('enforces OceanBase static architecture purity, DDL compliance, and SQL redlines', () => {
    // 1. DDL 合规守卫：字符集、DATETIME(3)/TIMESTAMP、fg_ 索引名、63B 长度限制及关键字同名列（`unique`/`key`/`timestamp`）不误报
    const validDdl = `CREATE TABLE IF NOT EXISTS \`sample_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`timestamp\` DATETIME(3) NULL DEFAULT CURRENT_TIMESTAMP(3),
  \`key\` VARCHAR(64) NOT NULL COMMENT 'unique key description',
  \`unique\` INT NOT NULL DEFAULT 0,
  PRIMARY KEY (\`_id\`),
  UNIQUE KEY \`fg_sample_events_key\` (\`key\`),
  CONSTRAINT \`fg_sample_events_u2\` UNIQUE(\`unique\`),
  KEY \`fg_sample_events_ts\` (\`timestamp\`, \`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
    expect(inspectOceanBaseDdlCompliance(validDdl, 'valid')).toEqual([]);

    const longIndexName = `fg_${'a'.repeat(62)}`;
    const badDdl = `CREATE TABLE IF NOT EXISTS \`bad_events\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`created_at\` DATETIME NULL,
  \`updated_at\` TIMESTAMP NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`idx_non_fg\` (\`created_at\`),
  KEY \`${longIndexName}\` (\`updated_at\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;`;
    const ddlViolations = inspectOceanBaseDdlCompliance(badDdl, 'bad');
    expect(ddlViolations).toEqual(
      expect.arrayContaining([
        expect.stringContaining('COLLATE=utf8mb4_bin'),
        expect.stringContaining('_ci'),
        expect.stringContaining('DATETIME(3)'),
        expect.stringContaining('TIMESTAMP'),
        expect.stringContaining('idx_non_fg'),
        expect.stringContaining('63 ASCII bytes')
      ])
    );

    // 匿名普通索引、无空格/带空格匿名唯一索引、FULLTEXT/CONSTRAINT 匿名索引与列级行内 UNIQUE 均必须被拦截（保留 PRIMARY KEY 例外）
    for (const anonClause of [
      'KEY (`code`)',
      'KEY(`code`)',
      'INDEX (`code`)',
      'INDEX(`code`)',
      'UNIQUE KEY (`code`)',
      'UNIQUE KEY(`code`)',
      'UNIQUE INDEX(`code`)',
      'UNIQUE (`code`)',
      'UNIQUE(`code`)',
      'UNIQUE(code)',
      'FULLTEXT(`code`)',
      'KEY USING BTREE (`code`)',
      'CONSTRAINT UNIQUE(`code`)'
    ]) {
      const anonDdl = `CREATE TABLE IF NOT EXISTS \`anon_idx\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`code\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`_id\`),
  ${anonClause}
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
      expect(inspectOceanBaseDdlCompliance(anonDdl, 'anon')).toEqual([
        expect.stringContaining('anonymous index declaration')
      ]);
    }
    const badConstraintUniqueDdl = `CREATE TABLE IF NOT EXISTS \`bad_constraint_u\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`code\` VARCHAR(64) NOT NULL,
  PRIMARY KEY (\`_id\`),
  CONSTRAINT \`bad_u\` UNIQUE(\`code\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
    expect(inspectOceanBaseDdlCompliance(badConstraintUniqueDdl, 'bad-constraint')).toEqual([
      expect.stringContaining('bad_u')
    ]);
    for (const inlineConstraint of ['UNIQUE', 'UNIQUE KEY']) {
      const inlineUniqueDdl = `CREATE TABLE IF NOT EXISTS \`anon_inline\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`code\` VARCHAR(64) NOT NULL ${inlineConstraint},
  PRIMARY KEY (\`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
      expect(inspectOceanBaseDdlCompliance(inlineUniqueDdl, 'inline-unique')).toEqual([
        expect.stringContaining('inline anonymous UNIQUE')
      ]);
    }

    // 2. 目录纯净度（禁域内/Pro 平行 helpers.ts）与 repo.ts AST 红线（逐谓词 LIKE / 回调表达式构造器 / 覆写 withUniqueConflict）
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-ob-redlines-'));
    try {
      const reposRoot = path.join(tmpRoot, 'pro/admin/src/dal/db/repos');
      const obRoot = path.join(tmpRoot, 'pro/admin/src/dal/db/oceanbase');
      const domainDir = path.join(reposRoot, 'sampleDomain');
      fs.mkdirSync(path.join(obRoot, 'migrations'), { recursive: true });
      fs.mkdirSync(path.join(domainDir, 'mongo'), { recursive: true });
      fs.mkdirSync(path.join(domainDir, 'oceanbase'), { recursive: true });

      const SAMPLE_DDL = `CREATE TABLE IF NOT EXISTS \`sample_domains\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`),
  KEY \`fg_sd_name\` (\`name\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;
      fs.writeFileSync(path.join(domainDir, 'repo.type.ts'), 'export type Sample = {};\n');
      fs.writeFileSync(
        path.join(domainDir, 'repo.ts'),
        "export const SampleToken = defineRepoToken('Sample', { mongo: () => ({}), oceanbase: () => ({}) });\n"
      );
      fs.writeFileSync(
        path.join(domainDir, 'mongo/schema.ts'),
        "export const sampleCol = defineMongoCollection({ name: 'sample_domains' });\n"
      );
      fs.writeFileSync(
        path.join(domainDir, 'oceanbase/table.ts'),
        `export const SAMPLE_DDL = ${JSON.stringify(SAMPLE_DDL)};\n`
      );
      // 合法 repo.ts（通过 sqlLikeWithEscape 构造 LIKE、保留字符串 'like' 与反引号 `like` 及正常调用 this.withUniqueConflict）
      const cleanRepoPath = path.join(domainDir, 'oceanbase/repo.ts');
      const cleanRepoSource = [
        "import { sql } from 'kysely';",
        "import { escapeOceanBaseLikePattern, sqlLikeWithEscape } from '@fastgpt/dal/db/oceanbase/base';",
        'export class SampleObRepo extends OceanBaseRepositoryBase {',
        "  constructor() { super({ tableName: 'sample_domains' }); }",
        "  search(p: string) { return [sqlLikeWithEscape('name', `${escapeOceanBaseLikePattern(p)}%`), sql`kind = 'like' AND \\`like\\` = 1 /* LIKE */ -- ILIKE`]; }",
        '  insertSafe(fn: () => Promise<void>) { return this.withUniqueConflict(fn); }',
        '}'
      ].join('\n');
      const transpileCheck = ts.transpileModule(cleanRepoSource, {
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }
      });
      expect(transpileCheck.diagnostics ?? []).toEqual([]);
      fs.writeFileSync(cleanRepoPath, cleanRepoSource);
      expect(inspectOceanBaseRepoRedlines(cleanRepoPath, 'sampleDomain')).toEqual([]);

      // 逐条验证每一类独立反例（避免相互掩盖）
      const writeTempRepo = (body: string): string[] => {
        fs.writeFileSync(cleanRepoPath, body);
        return inspectOceanBaseRepoRedlines(cleanRepoPath, 'sampleDomain');
      };
      for (const badRawSqlLike of [
        "import { sql } from 'kysely';\nexport const q = (p: string) => sql`name LIKE ${p}`;\n",
        "import { sql } from 'kysely';\nexport const q = (p: string) => sql`name LIKE ${p} ESCAPE '!'`;\n",
        "import { sql } from 'kysely';\nexport const q = (p: string) => sql`name LIKE ${p} ESCAPE '\\\\'`;\n",
        "import { sql } from 'kysely';\nexport const q = (p: string) => sql`a = '\\\\' AND name LIKE ${p} AND b = 'x'`;\n",
        "import { sql } from 'kysely';\nexport const q = (p: string) => sql`name ILIKE ${p}`;\n"
      ]) {
        expect(writeTempRepo(badRawSqlLike)).toEqual([
          expect.stringContaining('hand-writes SQL LIKE/ILIKE')
        ]);
      }
      for (const badKyselyLike of [
        "export const q = (db: any, p: string) => db.selectFrom('t').where((e: any) => e('name', 'like', p));\n",
        "export const q = (db: any) => db.selectFrom('t').innerJoin('rules', (j: any) => j.on('t.name', 'like', 'abc%'));\n",
        "export const q = (db: any) => db.selectFrom('t').innerJoin('rules', (j: any) => j.onRef('t.name', 'like', 'r.pattern'));\n",
        "export const q = (db: any) => db.selectFrom('t').whereRef('name', 'like', 'pattern');\n",
        "export const q = (db: any) => db.selectFrom('t').havingRef('name', 'not like', 'pattern');\n",
        "export const q = (db: any, p: string) => db.selectFrom('t').where(({ eb: cmp }: any) => cmp('name', 'like', p));\n",
        "export const q = (db: any, p: string) => db.selectFrom('t').select((e: any) => e('name', 'like', p).as('m'));\n",
        "export const q = (eb: any, p: string) => eb.parens('name', 'like', p);\n",
        "export const q = (eb: any, p: string) => eb.case().when('name', 'like', p).then(1).end();\n"
      ]) {
        expect(writeTempRepo(badKyselyLike)).toEqual([
          expect.stringContaining('without non-backslash ESCAPE')
        ]);
      }
      expect(
        writeTempRepo(
          'export class R { private withChildUniqueConflict = async <T>(fn: () => Promise<T>) => fn(); }\n'
        )
      ).toEqual([expect.stringContaining('redefines "withChildUniqueConflict"')]);
      expect(
        writeTempRepo(
          'export class R { protected override withUniqueConflict<T>(fn: () => Promise<T>) { return fn(); } }\n'
        )
      ).toEqual([expect.stringContaining('redefines "withUniqueConflict"')]);

      // 注入平行 helpers.ts（Pro 根 + 域内）及组合违禁场景经 inspectOceanBaseCoverage 统一上报
      fs.writeFileSync(path.join(obRoot, 'helpers.ts'), 'export const bad = 1;\n');
      fs.writeFileSync(path.join(domainDir, 'oceanbase/helpers.ts'), 'export const bad = 2;\n');
      fs.writeFileSync(
        cleanRepoPath,
        [
          "import { sql } from 'kysely';",
          'const withSampleUniqueConflict = async <T>(fn: () => Promise<T>) => fn();',
          'export class SampleObRepo extends OceanBaseRepositoryBase {',
          "  constructor() { super({ tableName: 'sample_domains' }); }",
          "  bad1(db: any) { return db.selectFrom('t').where('name', 'like', '%a%'); }",
          '  bad2(p: string) { return sql`name LIKE ${p}`; }',
          '}'
        ].join('\n')
      );

      const badCoverage = inspectOceanBaseCoverage({
        reposRoot,
        oceanBaseDdls: [SAMPLE_DDL],
        oceanBaseMigrations: [
          {
            id: '20261215_0100_pro_sample',
            datasource: 'main',
            description: 'sample',
            up: [SAMPLE_DDL]
          }
        ]
      });
      expect(badCoverage.violations).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Disallowed entry "helpers.ts"'),
          expect.stringContaining('oceanbase/ contains disallowed entry "helpers.ts"'),
          expect.stringContaining('uses Kysely "like" without non-backslash ESCAPE'),
          expect.stringContaining('hand-writes SQL LIKE/ILIKE'),
          expect.stringContaining('redefines "withSampleUniqueConflict"')
        ])
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('applies migrations once in shared mode with per-statement lease assertValid and skips on idempotent rerun', async () => {
    const events: string[] = [];
    const mainDb = createInMemoryOceanBaseLedgerDb({
      onExecute: (q) => {
        if (q.sql.includes('CREATE TABLE')) events.push(`ddl:${q.sql.slice(0, 42)}`);
        if (q.sql.startsWith('insert into')) events.push('ledger:insert');
      }
    });

    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mainDb.db
    });

    const migrations: OceanBaseDdlMigration[] = [
      {
        id: '20261208_0001_main_table',
        datasource: 'main',
        description: 'create main table',
        up: [
          'CREATE TABLE IF NOT EXISTS `t_main_1` (`_id` VARCHAR(24))',
          'CREATE TABLE IF NOT EXISTS `t_main_2` (`_id` VARCHAR(24))'
        ]
      },
      {
        id: '20261208_0002_log_table',
        datasource: 'log',
        description: 'create log table (shared into main)',
        up: ['CREATE TABLE IF NOT EXISTS `t_log_1` (`_id` VARCHAR(24))']
      }
    ];

    const tracked = createTrackedLeaseRunner({
      onAssertValid: () => events.push('assertValid')
    });

    const first = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations,
      runtime,
      leaseCache: tracked.leaseCache
    });

    expect(first).toEqual({
      scope: 'core',
      logMode: 'shared',
      datasources: [
        {
          datasource: 'main',
          applied: ['20261208_0001_main_table', '20261208_0002_log_table'],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]
    });
    expect(tracked.leaseCalls).toEqual([
      expect.objectContaining({
        key: buildOceanBaseDdlMigrationLeaseKey({ scope: 'core', datasource: 'main' })
      })
    ]);
    // 顺序严格满足：每条 DDL 与每次写账本前均先 assertValid
    expect(events).toEqual([
      'assertValid',
      'ddl:CREATE TABLE IF NOT EXISTS `_fg_migrations',
      'assertValid',
      'assertValid',
      'ddl:CREATE TABLE IF NOT EXISTS `t_main_1` (`_i',
      'assertValid',
      'ddl:CREATE TABLE IF NOT EXISTS `t_main_2` (`_i',
      'assertValid',
      'ledger:insert',
      'assertValid',
      'ddl:CREATE TABLE IF NOT EXISTS `t_log_1` (`_id',
      'assertValid',
      'ledger:insert'
    ]);

    // 二次运行 100% 幂等：零新 DDL
    const sqlCountBeforeRerun = mainDb.executedSql.length;
    const second = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations,
      runtime,
      leaseCache: tracked.leaseCache
    });
    expect(second.datasources[0]).toEqual({
      datasource: 'main',
      applied: [],
      reapplied: [],
      skippedApplied: ['20261208_0001_main_table', '20261208_0002_log_table'],
      skippedUnknownFutureIds: []
    });
    const rerunSqls = mainDb.executedSql.slice(sqlCountBeforeRerun);
    expect(rerunSqls.some((s) => s.includes('t_main_1') || s.includes('t_log_1'))).toBe(false);
  });

  it('maintains separate _fg_migrations ledgers and leases for main and log databases in separate logMode', async () => {
    const mainDb = createInMemoryOceanBaseLedgerDb();
    const logDb = createInMemoryOceanBaseLedgerDb();
    const resolvedDatasources: DbDatasource[] = [];

    const runtime = configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_main',
      logWriteUrl: 'mysql://root@127.0.0.1:2882/fastgpt_log',
      oceanBaseExecutorResolver: ({ datasource }) => {
        resolvedDatasources.push(datasource);
        return datasource === 'log' ? logDb.db : mainDb.db;
      }
    });

    const migrations: OceanBaseDdlMigration[] = [
      {
        id: '20261208_0001_main_only',
        datasource: 'main',
        description: 'main table',
        up: ['CREATE TABLE IF NOT EXISTS `t_main` (`_id` VARCHAR(24))']
      },
      {
        id: '20261208_0002_log_only',
        datasource: 'log',
        description: 'log table',
        up: ['CREATE TABLE IF NOT EXISTS `t_log` (`_id` VARCHAR(24))']
      }
    ];

    const tracked = createTrackedLeaseRunner();
    const report = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations,
      runtime,
      leaseCache: tracked.leaseCache
    });

    expect(report.logMode).toBe('separate');
    expect(report.datasources).toEqual([
      {
        datasource: 'main',
        applied: ['20261208_0001_main_only'],
        reapplied: [],
        skippedApplied: [],
        skippedUnknownFutureIds: []
      },
      {
        datasource: 'log',
        applied: ['20261208_0002_log_only'],
        reapplied: [],
        skippedApplied: [],
        skippedUnknownFutureIds: []
      }
    ]);
    expect(tracked.leaseCalls.map((call) => call.key)).toEqual([
      'ob-ddl-migration:core:main',
      'ob-ddl-migration:core:log'
    ]);
    expect(mainDb.rows.map((r) => r.id)).toEqual(['20261208_0001_main_only']);
    expect(logDb.rows.map((r) => r.id)).toEqual(['20261208_0002_log_only']);
    // 独立日志库模式下先预检全部目标库（main -> log），再按库持租约执行（main -> log）
    expect(resolvedDatasources).toEqual(['main', 'log', 'main', 'log']);
  });

  it('blocks main DDL execution in separate logMode when log database has a historical checksum mismatch', async () => {
    const mMain1: OceanBaseDdlMigration = {
      id: '20261208_0001_main_base',
      datasource: 'main',
      description: 'existing main migration',
      up: ['CREATE TABLE IF NOT EXISTS `t_main_base` (`_id` VARCHAR(24))']
    };
    const mLog2: OceanBaseDdlMigration = {
      id: '20261208_0002_log_base',
      datasource: 'log',
      description: 'existing log migration',
      up: ['CREATE TABLE IF NOT EXISTS `t_log_base` (`_id` VARCHAR(24))']
    };
    const mMain3: OceanBaseDdlMigration = {
      id: '20261208_0003_main_new',
      datasource: 'main',
      description: 'pending main migration that must not run on log drift',
      up: ['CREATE TABLE IF NOT EXISTS `t_main_new` (`_id` VARCHAR(24))']
    };

    const mainDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: mMain1.id,
          checksum: computeOceanBaseMigrationChecksum(mMain1),
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        }
      ]
    });
    const logDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: mLog2.id,
          checksum: '9'.repeat(64),
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        }
      ]
    });

    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt_main',
      logWriteUrl: 'mysql://root@127.0.0.1:2882/fastgpt_log',
      oceanBaseExecutorResolver: ({ datasource }) => (datasource === 'log' ? logDb.db : mainDb.db)
    });
    const tracked = createTrackedLeaseRunner();

    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [mMain1, mLog2, mMain3],
        runtime,
        leaseCache: tracked.leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      datasource: 'log',
      migrationId: mLog2.id
    });

    // 主库未执行 mMain3 建表且账本零新增行，且未进入任何租约临界区
    expect(tracked.leaseCalls).toEqual([]);
    expect(mainDb.executedSql.some((s) => s.includes('t_main_new'))).toBe(false);
    expect(mainDb.rows.map((r) => r.id)).toEqual([mMain1.id]);
  });

  it('aborts immediately before mutating DB on SHA-256 checksum mismatch and skips unknown future migration IDs', async () => {
    const m1: OceanBaseDdlMigration = {
      id: '20261208_0001_init',
      datasource: 'main',
      description: 'init',
      up: ['CREATE TABLE IF NOT EXISTS `t_init` (`_id` VARCHAR(24))']
    };
    const m2: OceanBaseDdlMigration = {
      id: '20261208_0002_next',
      datasource: 'main',
      description: 'next',
      up: ['CREATE TABLE IF NOT EXISTS `t_next` (`_id` VARCHAR(24))']
    };

    // 1. 校验和漂移：必须在执行 m2 之前 fail-fast
    const driftedDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: '0'.repeat(64),
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        }
      ]
    });
    const runtime1 = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => driftedDb.db
    });
    const tracked1 = createTrackedLeaseRunner();

    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1, m2],
        runtime: runtime1,
        leaseCache: tracked1.leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      migrationId: m1.id
    });
    expect(driftedDb.executedSql.some((s) => s.includes('t_next'))).toBe(false);

    // 2. 向前/向下兼容二进制回滚：账本存在未知未来版本 ID 时告警跳过且保留原记录
    const warn = vi.fn();
    const futureRow: OceanBaseMigrationLedgerRow = {
      scope: 'core',
      id: '20261299_0009_future_feature',
      checksum: 'f'.repeat(64),
      applied_at: new Date('2026-12-09T00:00:00Z'),
      rolled_back_at: null
    };
    const downgradeDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: computeOceanBaseMigrationChecksum(m1),
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        },
        futureRow
      ]
    });
    const runtime2 = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      logger: { info: vi.fn(), warn, error: vi.fn() },
      oceanBaseExecutorResolver: () => downgradeDb.db
    });

    const report = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1],
      runtime: runtime2,
      leaseCache: tracked1.leaseCache
    });
    expect(report.datasources[0]).toEqual({
      datasource: 'main',
      applied: [],
      reapplied: [],
      skippedApplied: [m1.id],
      skippedUnknownFutureIds: [futureRow.id]
    });
    expect(warn).toHaveBeenCalledWith(
      'Skipping unknown future OceanBase DDL migration recorded in ledger (forward-compatible downgrade)',
      expect.objectContaining({ scope: 'core', datasource: 'main', migrationId: futureRow.id })
    );
    expect(downgradeDb.rows.find((row) => row.id === futureRow.id)).toEqual(futureRow);
  });

  it('halts immediately when Redis lease is lost mid-migration and supports contention retry, timeout, and fast-fail on Redis errors', async () => {
    const multiStmtMigration: OceanBaseDdlMigration = {
      id: '20261208_0001_multi',
      datasource: 'main',
      description: 'two statements',
      up: [
        'CREATE TABLE IF NOT EXISTS `t_step_1` (`_id` VARCHAR(24))',
        'CREATE TABLE IF NOT EXISTS `t_step_2` (`_id` VARCHAR(24))'
      ]
    };

    // 1. 第 2 条 DDL 前租约失效 -> 立即中止，绝不执行第 2 条 DDL 或写账本
    const db1 = createInMemoryOceanBaseLedgerDb();
    const runtime1 = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db1.db
    });
    const losingLease = createTrackedLeaseRunner({
      onAssertValid: (callIndex, key) => {
        // call 1=ensure ledger, 2=read ledger, 3=stmt1, 4=stmt2 -> fail on 4!
        if (callIndex === 4) {
          throw new RedisLeaseLostError({ key, label: 'test' });
        }
      }
    });

    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [multiStmtMigration],
        runtime: runtime1,
        leaseCache: losingLease.leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_lost'
    });
    expect(db1.executedSql.some((s) => s.includes('t_step_1'))).toBe(true);
    expect(db1.executedSql.some((s) => s.includes('t_step_2'))).toBe(false);
    expect(db1.rows).toHaveLength(0);

    // 重试恢复：安全补完并记账
    const recovered = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [multiStmtMigration],
      runtime: runtime1,
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(recovered.datasources[0]?.applied).toEqual([multiStmtMigration.id]);
    expect(db1.rows).toHaveLength(1);

    // 2. 多副本抢锁重试：前 2 次被占用，第 3 次成功抢锁并直接确认已就绪（用假时钟推进重试窗口，禁真实 sleep）
    let attempts = 0;
    const retryingLease: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ key, label, fn }) => {
        attempts += 1;
        if (attempts <= 2) {
          throw new RedisLeaseUnavailableError({ key, label });
        }
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      }
    };
    vi.useFakeTimers();
    try {
      const contenderPromise = runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [multiStmtMigration],
        runtime: runtime1,
        leaseCache: retryingLease,
        lockRetryIntervalMs: 5,
        lockWaitTimeoutMs: 500
      });
      await vi.advanceTimersByTimeAsync(500);
      const contenderReport = await contenderPromise;
      expect(attempts).toBe(3);
      expect(contenderReport.datasources[0]?.skippedApplied).toEqual([multiStmtMigration.id]);

      // 3. 持续占锁超时 -> OceanBaseMigrationError(lease_unavailable)
      const alwaysBusyLease: OceanBaseMigrationLeaseRunner = {
        withLease: async ({ key, label }) => {
          throw new RedisLeaseUnavailableError({ key, label });
        }
      };
      const alwaysBusyAssertion = expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: [multiStmtMigration],
          runtime: runtime1,
          leaseCache: alwaysBusyLease,
          lockRetryIntervalMs: 5,
          lockWaitTimeoutMs: 25
        })
      ).rejects.toMatchObject({
        name: 'OceanBaseMigrationError',
        reason: 'lease_unavailable'
      });
      await vi.advanceTimersByTimeAsync(30);
      await alwaysBusyAssertion;
    } finally {
      vi.useRealTimers();
    }

    // 4. Redis 基础设施故障（RedisLeaseAcquireError）立即 fail-fast 不重试
    let infraAttempts = 0;
    const failingRedisLease: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ key, label }) => {
        infraAttempts += 1;
        throw new RedisLeaseAcquireError({ key, label, cause: new Error('ECONNREFUSED') });
      }
    };
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [multiStmtMigration],
        runtime: runtime1,
        leaseCache: failingRedisLease,
        lockRetryIntervalMs: 5,
        lockWaitTimeoutMs: 500
      })
    ).rejects.toBeInstanceOf(RedisLeaseAcquireError);
    expect(infraAttempts).toBe(1);

    // 5. 自定义短 leaseTtlMs 未显式传 leaseRenewIntervalMs 时自动按 floor(ttlMs / 6) 推导，满足 < ttlMs / 3
    const shortTtlTracker = createTrackedLeaseRunner();
    await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [multiStmtMigration],
      runtime: runtime1,
      leaseCache: shortTtlTracker.leaseCache,
      leaseTtlMs: 3_000
    });
    expect(shortTtlTracker.leaseCalls).toEqual([
      expect.objectContaining({
        ttlMs: 3_000,
        renewIntervalMs: 500
      })
    ]);

    // 6. 多副本重试日志降噪：首次等待走 info，后续轮询降为 debug
    let quietAttempts = 0;
    const quietLogger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn()
    };
    const quietRetryingLease: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ key, label, fn }) => {
        quietAttempts += 1;
        if (quietAttempts <= 3) {
          throw new RedisLeaseUnavailableError({ key, label });
        }
        return fn({ signal: new AbortController().signal, assertValid: () => undefined });
      }
    };
    vi.useFakeTimers();
    try {
      const quietPromise = runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [multiStmtMigration],
        runtime: runtime1,
        logger: quietLogger,
        leaseCache: quietRetryingLease,
        lockRetryIntervalMs: 5,
        lockWaitTimeoutMs: 500
      });
      await vi.advanceTimersByTimeAsync(500);
      await quietPromise;
    } finally {
      vi.useRealTimers();
    }
    expect(quietLogger.info).toHaveBeenCalledTimes(1);
    expect(quietLogger.debug).toHaveBeenCalledTimes(2);

    // 7. 租约续约间隔必须严格小于 leaseTtlMs / 3（遵循工程租约规范）
    for (const [leaseTtlMs, leaseRenewIntervalMs] of [
      [30_000, 25_000],
      [30_000, 10_000],
      [3, undefined]
    ] as const) {
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: [multiStmtMigration],
          runtime: runtime1,
          leaseCache: createTrackedLeaseRunner().leaseCache,
          leaseTtlMs,
          ...(leaseRenewIntervalMs !== undefined ? { leaseRenewIntervalMs } : {})
        })
      ).rejects.toMatchObject({
        name: 'OceanBaseMigrationError',
        reason: 'invalid_migration'
      });
    }
    const maxValidRenewTracker = createTrackedLeaseRunner();
    await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [multiStmtMigration],
      runtime: runtime1,
      leaseCache: maxValidRenewTracker.leaseCache,
      leaseTtlMs: 30_000,
      leaseRenewIntervalMs: 9_999
    });
    expect(maxValidRenewTracker.leaseCalls[0]?.renewIntervalMs).toBe(9_999);

    // 8. 延迟返回的成功租约若在进入回调前已触发外部取消信号或超过 lockWaitTimeoutMs，绝不执行 DDL 或写账本且释放租约
    const lateAbortDb = createInMemoryOceanBaseLedgerDb();
    const lateAbortRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => lateAbortDb.db
    });
    const abortController = new AbortController();
    let abortLeaseReleased = false;
    const delayedAbortLease: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ fn }) => {
        // 模拟获取租约往返期间调用方触发取消，随后 Redis 返回成功租约
        abortController.abort(new Error('shutdown requested'));
        try {
          return await fn({
            signal: new AbortController().signal,
            assertValid: () => undefined
          });
        } finally {
          abortLeaseReleased = true;
        }
      }
    };
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [multiStmtMigration],
        runtime: lateAbortRuntime,
        leaseCache: delayedAbortLease,
        signal: abortController.signal
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'lease_unavailable'
    });
    expect(abortLeaseReleased).toBe(true);
    expect(lateAbortDb.executedSql).toEqual([]);
    expect(lateAbortDb.rows).toEqual([]);

    const lateDeadlineDb = createInMemoryOceanBaseLedgerDb();
    const lateDeadlineRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => lateDeadlineDb.db
    });
    let deadlineLeaseReleased = false;
    let controlledNow = Date.now();
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => controlledNow);
    const delayedDeadlineLease: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ fn }) => {
        // 推进受控时钟跨过 lockWaitTimeoutMs，避免真实墙钟 sleep。
        controlledNow += 25;
        try {
          return await fn({
            signal: new AbortController().signal,
            assertValid: () => undefined
          });
        } finally {
          deadlineLeaseReleased = true;
        }
      }
    };
    try {
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: [multiStmtMigration],
          runtime: lateDeadlineRuntime,
          leaseCache: delayedDeadlineLease,
          lockWaitTimeoutMs: 5
        })
      ).rejects.toMatchObject({
        name: 'OceanBaseMigrationError',
        reason: 'lease_unavailable'
      });
    } finally {
      dateNowSpy.mockRestore();
    }
    expect(deadlineLeaseReleased).toBe(true);
    expect(lateDeadlineDb.executedSql).toEqual([]);
    expect(lateDeadlineDb.rows).toEqual([]);
  });

  it('handles concurrent ledger races (ER_DUP_ENTRY / zero-row reapply & rollback) and wraps ledger DDL errors cleanly', async () => {
    const m1: OceanBaseDdlMigration = {
      id: '20261208_0001_race',
      datasource: 'main',
      description: 'concurrent race migration',
      up: ['CREATE TABLE IF NOT EXISTS `t_race` (`_id` VARCHAR(24))'],
      down: ['DROP TABLE IF EXISTS `t_race`']
    };
    const expectedChecksum = computeOceanBaseMigrationChecksum(m1);

    // 1. 首次 insert 撞主键（ER_DUP_ENTRY），回读发现同校验和已生效 -> 归入 skippedApplied 且不打印 Applied 日志
    const dupMatchInfoLogs: string[] = [];
    const dupMatchDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      onExecute: (compiled, state) => {
        if (compiled.sql.trim().startsWith('insert into')) {
          state.rows.push({
            scope: 'core',
            id: m1.id,
            checksum: expectedChecksum,
            applied_at: new Date('2026-12-08T00:00:00Z'),
            rolled_back_at: null
          });
        }
      }
    });
    const dupMatchReport = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1],
      runtime: new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => dupMatchDb.db
      }),
      logger: {
        info: (msg) => dupMatchInfoLogs.push(msg),
        warn: vi.fn(),
        error: vi.fn()
      },
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(dupMatchReport.datasources[0]?.applied).toEqual([]);
    expect(dupMatchReport.datasources[0]?.skippedApplied).toEqual([m1.id]);
    expect(dupMatchInfoLogs).not.toContain('Applied OceanBase DDL migration');

    // 2. 首次 insert 撞主键但并发记录校验和不一致 -> OceanBaseMigrationError(checksum_mismatch)
    const dupMismatchDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      onExecute: (compiled, state) => {
        if (compiled.sql.trim().startsWith('insert into')) {
          state.rows.push({
            scope: 'core',
            id: m1.id,
            checksum: 'f'.repeat(64),
            applied_at: new Date('2026-12-08T00:00:00Z'),
            rolled_back_at: null
          });
        }
      }
    });
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1],
        runtime: new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => dupMismatchDb.db
        }),
        leaseCache: createTrackedLeaseRunner().leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      migrationId: m1.id
    });

    // 3. reapply 更新命中 0 行但并发已生效且校验和匹配 -> 归入 skippedApplied 且不误打 Applied 日志
    const reapplyRaceInfoLogs: string[] = [];
    const reapplyRaceDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: expectedChecksum,
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: new Date('2026-12-08T01:00:00Z')
        }
      ],
      onExecute: (compiled, state) => {
        if (compiled.sql.trim().startsWith('update')) {
          state.rows[0]!.rolled_back_at = null;
        }
      }
    });
    const reapplyRaceReport = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1],
      runtime: new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => reapplyRaceDb.db
      }),
      logger: {
        info: (msg) => reapplyRaceInfoLogs.push(msg),
        warn: vi.fn(),
        error: vi.fn()
      },
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(reapplyRaceReport.datasources[0]?.reapplied).toEqual([]);
    expect(reapplyRaceReport.datasources[0]?.skippedApplied).toEqual([m1.id]);
    expect(reapplyRaceInfoLogs).not.toContain('Applied OceanBase DDL migration');

    // 4. rollback 更新命中 0 行但并发已回滚 -> 静默跳过不重复计入 rolledBack
    const rollbackRaceInfoLogs: string[] = [];
    const rollbackRaceDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: expectedChecksum,
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        }
      ],
      onExecute: (compiled, state) => {
        if (compiled.sql.trim().startsWith('update')) {
          state.rows[0]!.rolled_back_at = new Date('2026-12-08T02:00:00Z');
        }
      }
    });
    const rollbackRaceReport = await rollbackOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1],
      steps: 1,
      runtime: new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => rollbackRaceDb.db
      }),
      logger: {
        info: (msg) => rollbackRaceInfoLogs.push(msg),
        warn: vi.fn(),
        error: vi.fn()
      },
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(rollbackRaceReport.rolledBack).toEqual([]);
    expect(rollbackRaceInfoLogs).not.toContain('Rolled back OceanBase DDL migration');

    // 5. 账本建表失败封装为结构化 OceanBaseMigrationError(execution_failed)
    const failingLedgerDb = createInMemoryOceanBaseLedgerDb({
      onExecute: (compiled) => {
        if (compiled.sql.trim().startsWith('CREATE TABLE IF NOT EXISTS `_fg_migrations`')) {
          throw new Error('CREATE TABLE denied');
        }
      }
    });
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1],
        runtime: new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
          oceanBaseExecutorResolver: () => failingLedgerDb.db
        }),
        leaseCache: createTrackedLeaseRunner().leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'execution_failed'
    });
  });

  it('supports forward-compatible rollback, refuses missing down statements pre-flight, and reapplies cleanly', async () => {
    const m1: OceanBaseDdlMigration = {
      id: '20261208_0001_base',
      datasource: 'main',
      description: 'base (irreversible)',
      up: ['CREATE TABLE IF NOT EXISTS `t_base` (`_id` VARCHAR(24))']
    };
    const m2: OceanBaseDdlMigration = {
      id: '20261208_0002_idx',
      datasource: 'main',
      description: 'add optional table',
      up: ['CREATE TABLE IF NOT EXISTS `t_opt_2` (`_id` VARCHAR(24))'],
      down: ['DROP TABLE IF EXISTS `t_opt_2`']
    };
    const m3: OceanBaseDdlMigration = {
      id: '20261208_0003_idx',
      datasource: 'main',
      description: 'add optional table 3',
      up: ['CREATE TABLE IF NOT EXISTS `t_opt_3` (`_id` VARCHAR(24))'],
      down: ['DROP TABLE IF EXISTS `t_opt_3`']
    };

    const db = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: '20261299_0001_unknown_future',
          checksum: 'a'.repeat(64),
          applied_at: new Date('2026-12-09T00:00:00Z'),
          rolled_back_at: null
        }
      ]
    });
    const runtime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db.db
    });
    const leaseCache = createTrackedLeaseRunner().leaseCache;

    await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1, m2, m3],
      runtime,
      leaseCache
    });

    // 尝试回滚 3 步会命中无 down 的 m1 -> 预检直接拒绝，不执行任何 DROP TABLE
    await expect(
      rollbackOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1, m2, m3],
        steps: 3,
        runtime,
        leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'rollback_unavailable',
      migrationId: m1.id
    });
    expect(db.executedSql.some((s) => s.includes('DROP TABLE'))).toBe(false);

    // 按 toMigrationId 回滚至 m1（逆序回滚 m3 -> m2），并跳过未知未来版本 ID
    const rollbackReport = await rollbackOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1, m2, m3],
      toMigrationId: m1.id,
      runtime,
      leaseCache
    });
    expect(rollbackReport).toEqual({
      scope: 'core',
      datasource: 'main',
      physicalDatasource: 'main',
      rolledBack: [m3.id, m2.id],
      skippedUnknownFutureIds: ['20261299_0001_unknown_future']
    });
    const dropStatements = db.executedSql.filter((s) => s.startsWith('DROP TABLE'));
    expect(dropStatements).toEqual([
      'DROP TABLE IF EXISTS `t_opt_3`',
      'DROP TABLE IF EXISTS `t_opt_2`'
    ]);
    expect(db.rows.find((r) => r.id === m2.id)?.rolled_back_at).toBeInstanceOf(Date);
    expect(db.rows.find((r) => r.id === m3.id)?.rolled_back_at).toBeInstanceOf(Date);
    expect(db.rows.find((r) => r.id === '20261299_0001_unknown_future')?.rolled_back_at).toBeNull();

    // 回滚只改变生效态：若篡改已回滚 ID 的 up SQL，inspect、run 与 rollback 均必须报 checksum_mismatch 且不得覆盖原校验和
    const originalM2Checksum = computeOceanBaseMigrationChecksum(m2);
    const mutatedM2: OceanBaseDdlMigration = {
      ...m2,
      up: ['CREATE TABLE IF NOT EXISTS `t_opt_2` (`_id` VARCHAR(64))']
    };
    const mutatedInspect = await inspectOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1, mutatedM2, m3],
      runtime
    });
    expect(mutatedInspect.healthy).toBe(false);
    expect(mutatedInspect.upToDate).toBe(false);
    expect(mutatedInspect.datasources[0]?.checksumMismatches.map((item) => item.id)).toEqual([
      m2.id
    ]);
    expect(mutatedInspect.datasources[0]?.rolledBack.map((item) => item.id)).toEqual([m3.id]);

    const sqlCountBeforeMutatedRun = db.executedSql.length;
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1, mutatedM2, m3],
        runtime,
        leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      migrationId: m2.id
    });
    expect(
      db.executedSql.slice(sqlCountBeforeMutatedRun).some((s) => s.includes('VARCHAR(64)'))
    ).toBe(false);
    expect(db.rows.find((r) => r.id === m2.id)?.checksum).toBe(originalM2Checksum);
    expect(db.rows.find((r) => r.id === m2.id)?.rolled_back_at).toBeInstanceOf(Date);

    await expect(
      rollbackOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1, mutatedM2, m3],
        steps: 1,
        runtime,
        leaseCache
      })
    ).rejects.toMatchObject({
      name: 'OceanBaseMigrationError',
      reason: 'checksum_mismatch',
      migrationId: m2.id
    });

    // 恢复原 up 后再次执行 up：自动重新应用被回滚的 m2、m3，清空 rolled_back_at 且保持原 checksum 不变
    const reappliedReport = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1, m2, m3],
      runtime,
      leaseCache
    });
    expect(reappliedReport.datasources[0]).toEqual({
      datasource: 'main',
      applied: [],
      reapplied: [m2.id, m3.id],
      skippedApplied: [m1.id],
      skippedUnknownFutureIds: ['20261299_0001_unknown_future']
    });
    expect(db.rows.find((r) => r.id === m2.id)?.checksum).toBe(originalM2Checksum);
    expect(db.rows.find((r) => r.id === m2.id)?.rolled_back_at).toBeNull();
    expect(db.rows.find((r) => r.id === m3.id)?.rolled_back_at).toBeNull();
  });

  it('performs strictly read-only inspect including missing ledger, corrupted ledger fail-fast, and CLI formatting/sanitization', async () => {
    const m1: OceanBaseDdlMigration = {
      id: '20261208_0001_a',
      datasource: 'main',
      description: 'migration a',
      up: ['CREATE TABLE IF NOT EXISTS `t_a` (`_id` VARCHAR(24))']
    };
    const m2: OceanBaseDdlMigration = {
      id: '20261208_0002_b',
      datasource: 'main',
      description: 'migration b',
      up: ['CREATE TABLE IF NOT EXISTS `t_b` (`_id` VARCHAR(24))']
    };

    // 1. 全新空库（_fg_migrations 尚未建立）：只读返回 ledgerExists: false，零写 SQL
    const freshDb = createInMemoryOceanBaseLedgerDb({ initialLedgerExists: false });
    const freshRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => freshDb.db
    });
    const freshReport = await inspectOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [m1, m2],
      runtime: freshRuntime
    });
    expect(freshReport.healthy).toBe(true);
    expect(freshReport.upToDate).toBe(false);
    expect(freshReport.datasources[0]?.ledgerExists).toBe(false);
    expect(freshReport.datasources[0]?.pending.map((item) => item.id)).toEqual([m1.id, m2.id]);
    expect(
      freshDb.executedSql.every((sqlText) => sqlText.trim().toLowerCase().startsWith('select'))
    ).toBe(true);

    // 1b. 空注册表（如当前 Pro）在空库尚未建账本时 ledgerExists=false 且 upToDate=false，启动建账本后转为 upToDate=true
    const emptyFreshReport = await inspectOceanBaseDdlMigrations({
      scope: 'pro',
      migrations: [],
      runtime: freshRuntime
    });
    expect(emptyFreshReport.healthy).toBe(true);
    expect(emptyFreshReport.upToDate).toBe(false);
    expect(emptyFreshReport.datasources[0]?.ledgerExists).toBe(false);

    await runOceanBaseDdlMigrations({
      scope: 'pro',
      migrations: [],
      runtime: freshRuntime,
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    const emptyInitializedReport = await inspectOceanBaseDdlMigrations({
      scope: 'pro',
      migrations: [],
      runtime: freshRuntime
    });
    expect(emptyInitializedReport.healthy).toBe(true);
    expect(emptyInitializedReport.upToDate).toBe(true);
    expect(emptyInitializedReport.datasources[0]?.ledgerExists).toBe(true);

    // 2. 账本单行损坏必须 Fail-Fast（绝不静默丢行）
    const corruptDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: 'not-a-valid-sha256',
          applied_at: new Date(),
          rolled_back_at: null
        }
      ]
    });
    const corruptRuntime = new DbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => corruptDb.db
    });
    await expect(
      inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [m1],
        runtime: corruptRuntime
      })
    ).rejects.toBeInstanceOf(DbRecordCorruptedError);

    // 3. CLI 参数解析（含 --flag=value 与 pnpm -- 透传，仅允许环境变量传 URI）、URI 凭据脱敏、数据库错误仅输出白名单字段
    expect(
      sanitizeOceanBaseUriForDisplay('mysql://admin:super_secret_pw@10.0.0.5:2881/fastgpt?ssl=1')
    ).toBe('mysql://10.0.0.5:2881/fastgpt');
    expect(parseOceanBaseInspectCliArgs(['--scope', 'all', '--json'])).toEqual({
      help: false,
      json: true,
      scope: 'all'
    });
    expect(parseOceanBaseInspectCliArgs(['--', '--scope=pro', '--json'])).toEqual({
      help: false,
      json: true,
      scope: 'pro'
    });
    expect(parseOceanBaseInspectCliArgs(['--', '--help'])).toEqual({
      help: true,
      json: false,
      scope: 'core'
    });
    expect(() =>
      parseOceanBaseInspectCliArgs(['--main-uri=mysql://root:LEAK_SECRET@127.0.0.1:2881/db'])
    ).toThrow(/^Unknown option: --main-uri$/);
    expect(() =>
      parseOceanBaseInspectCliArgs(['--unknown-flag=mysql://root:LEAK_SECRET@127.0.0.1:2881/db'])
    ).toThrow(/^Unknown option: --unknown-flag$/);
    expect(() =>
      parseOceanBaseInspectCliArgs(['--mysql://root:LEAK_SECRET@127.0.0.1:2881/db'])
    ).toThrow(/^Unknown option$/);
    expect(() =>
      parseOceanBaseInspectCliArgs(['mysql://root:LEAK_SECRET@127.0.0.1:2881/db'])
    ).toThrow('Unexpected positional argument');
    expect(() => parseOceanBaseInspectCliArgs(['--json=LEAK_SECRET'])).toThrow(
      'Option --json does not accept a value'
    );
    expect(() => parseOceanBaseInspectCliArgs(['--scope=LEAK_SECRET'])).toThrow(
      'Invalid --scope value (expected core, pro, or all)'
    );

    const captureWriter = () => {
      let buf = '';
      return {
        writer: {
          write: (chunk: string) => {
            buf += chunk;
          }
        },
        text: () => buf
      };
    };

    // 非法选项带密码时 stderr 严禁泄露任何密码明文
    const outLeak = captureWriter();
    const errLeak = captureWriter();
    const codeLeak = await runOceanBaseMigrationInspectCli({
      argv: ['--bogus=mysql://root:MY_SECRET_PASS@127.0.0.1:2881/fastgpt'],
      env: {},
      stdout: outLeak.writer,
      stderr: errLeak.writer
    });
    expect(codeLeak).toBe(1);
    expect(errLeak.text()).toContain('Unknown option: --bogus');
    expect(errLeak.text()).not.toContain('MY_SECRET_PASS');

    // loadScopeMigrations / createRuntime / 认证失败抛错时统一收口为退出码 1 且仅输出白名单字段（零账号/密码/IP 泄露）
    const outErrLoad = captureWriter();
    const errErrLoad = captureWriter();
    const codeErrLoad = await runOceanBaseMigrationInspectCli({
      argv: ['--scope=pro'],
      env: { OCEANBASE_DB_URI: 'mysql://root:secret@127.0.0.1:2881/fastgpt' },
      stdout: outErrLoad.writer,
      stderr: errErrLoad.writer,
      loadScopeMigrations: async () => {
        throw Object.assign(new Error('broken pro registry mysql://root:secret@host/db'), {
          code: 'ERR_MODULE_NOT_FOUND'
        });
      }
    });
    expect(codeErrLoad).toBe(1);
    expect(errErrLoad.text()).toContain(
      'Failed to load OceanBase migration registry for scope "pro" (code=ERR_MODULE_NOT_FOUND)'
    );
    expect(errErrLoad.text()).not.toContain('secret');

    const outAuthErr = captureWriter();
    const errAuthErr = captureWriter();
    const codeAuthErr = await runOceanBaseMigrationInspectCli({
      argv: ['--scope=core', '--json'],
      env: { OCEANBASE_DB_URI: 'mysql://secret_audit_user:secret_audit_pw@10.0.0.5:2881/fastgpt' },
      stdout: outAuthErr.writer,
      stderr: errAuthErr.writer,
      loadScopeMigrations: async () => [m1],
      createRuntime: () =>
        new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: 'mysql://secret_audit_user:secret_audit_pw@10.0.0.5:2881/fastgpt',
          oceanBaseExecutorResolver: () =>
            createMockOceanBaseKysely(() => {
              throw Object.assign(
                new Error(
                  "Access denied for user 'secret_audit_user'@'10.0.0.99' (using password: YES)"
                ),
                {
                  code: 'ER_ACCESS_DENIED_ERROR',
                  errno: 1045,
                  sqlState: '28000'
                }
              );
            }).db
        })
    });
    expect(codeAuthErr).toBe(1);
    expect(outAuthErr.text()).toBe('');
    expect(errAuthErr.text()).toContain('code=ER_ACCESS_DENIED_ERROR, errno=1045, sqlState=28000');
    expect(errAuthErr.text()).not.toContain('secret_audit_user');
    expect(errAuthErr.text()).not.toContain('secret_audit_pw');
    expect(errAuthErr.text()).not.toContain('10.0.0.99');

    const outGenericErr = captureWriter();
    const errGenericErr = captureWriter();
    const codeGenericErr = await runOceanBaseMigrationInspectCli({
      argv: ['--scope=core'],
      env: { OCEANBASE_DB_URI: 'mysql://root:pw@127.0.0.1:2881/fastgpt' },
      stdout: outGenericErr.writer,
      stderr: errGenericErr.writer,
      loadScopeMigrations: async () => [m1],
      createRuntime: () => {
        throw new Error('raw message with mysql://admin:RAW_SECRET@10.0.0.1/db');
      }
    });
    expect(codeGenericErr).toBe(1);
    expect(errGenericErr.text()).toContain('(unexpected error)');
    expect(errGenericErr.text()).not.toContain('RAW_SECRET');
    expect(errGenericErr.text()).not.toContain('10.0.0.1');

    // 仅配置向量库 OCEANBASE_URL / SEEKDB_URL 时拒绝回退
    const out1 = captureWriter();
    const err1 = captureWriter();
    const code1 = await runOceanBaseMigrationInspectCli({
      argv: [],
      env: {
        OCEANBASE_URL: 'mysql://root:pw@127.0.0.1:2881/vector',
        SEEKDB_URL: 'mysql://root:pw@127.0.0.1:2881/seekdb'
      },
      stdout: out1.writer,
      stderr: err1.writer
    });
    expect(code1).toBe(1);
    expect(err1.text()).toContain('OCEANBASE_DB_URI');

    // 校验和漂移时返回退出码 1 且不泄露密码
    const driftedDb = createInMemoryOceanBaseLedgerDb({
      initialLedgerExists: true,
      initialRows: [
        {
          scope: 'core',
          id: m1.id,
          checksum: 'b'.repeat(64),
          applied_at: new Date('2026-12-08T00:00:00Z'),
          rolled_back_at: null
        }
      ]
    });
    const out2 = captureWriter();
    const err2 = captureWriter();
    const closeSpy = vi.fn(async () => undefined);
    const l0UniqueUser = 'wp21_l0_unique_user';
    const l0UniquePass = 'wp21_l0_unique_pass';
    const l0UniqueQuerySecret = 'wp21_l0_unique_query_secret';
    const l0RedactedUri = `mysql://${l0UniqueUser}:${l0UniquePass}@127.0.0.1:2881/fastgpt?token=${l0UniqueQuerySecret}`;
    const code2 = await runOceanBaseMigrationInspectCli({
      argv: ['--scope', 'core', '--json'],
      env: {
        OCEANBASE_DB_URI: l0RedactedUri
      },
      stdout: out2.writer,
      stderr: err2.writer,
      loadScopeMigrations: async () => [m1],
      createRuntime: () =>
        new DbRuntime({
          dialect: 'oceanbase',
          mainWriteUrl: l0RedactedUri,
          oceanBaseExecutorResolver: () => driftedDb.db,
          closeHandler: closeSpy
        })
    });
    expect(code2).toBe(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(out2.text()).not.toContain(l0UniqueUser);
    expect(out2.text()).not.toContain(l0UniquePass);
    expect(out2.text()).not.toContain(l0UniqueQuerySecret);
    const jsonOutput = z
      .object({
        healthy: z.boolean(),
        targets: z.object({ main: z.string() }),
        reports: z.array(
          z.object({
            datasources: z.array(
              z.object({
                checksumMismatches: z.array(z.unknown())
              })
            )
          })
        )
      })
      .parse(JSON.parse(out2.text()) as unknown);
    expect(jsonOutput.healthy).toBe(false);
    expect(jsonOutput.targets.main).toBe('mysql://127.0.0.1:2881/fastgpt');
    const parsedL0Target = new URL(jsonOutput.targets.main);
    expect(parsedL0Target.username).toBe('');
    expect(parsedL0Target.password).toBe('');
    expect(parsedL0Target.search).toBe('');
    expect(jsonOutput.reports[0]?.datasources[0]?.checksumMismatches).toHaveLength(1);

    const formatted = formatOceanBaseMigrationInspectReport({
      reports: [freshReport],
      mainTarget: 'mysql://127.0.0.1:2881/fastgpt'
    });
    expect(formatted).toContain('Scope: core | logMode=shared | status=PENDING');
    expect(formatted).toContain('pending: 20261208_0001_a');

    // 4. 通过正式静默入口 `pnpm --silent db:ob:inspect` 实测子进程（无 pnpm 启动横幅、零凭据泄露、仅输出白名单错误字段）
    const cliHelpResult = await runFormalInspectCliSubprocess({ args: ['--help'] });
    expect(cliHelpResult.code).toBe(0);
    expect(cliHelpResult.stderr).toBe('');
    expect(cliHelpResult.stdout.startsWith('Usage:')).toBe(true);
    expect(cliHelpResult.stdout).toContain('pnpm --silent db:ob:inspect');

    const cliSecretFlagErr = await runFormalInspectCliSubprocess({
      args: ['--main-uri=mysql://root:SUBPROC_SECRET@127.0.0.1:2881/fastgpt']
    });
    expect(cliSecretFlagErr.code).toBe(1);
    expect(cliSecretFlagErr.stdout).toBe('');
    expect(cliSecretFlagErr.stderr).toContain('Unknown option: --main-uri');
    expect(cliSecretFlagErr.stderr).not.toContain('SUBPROC_SECRET');

    const cliConnErr = await runFormalInspectCliSubprocess({
      args: ['--scope=core', '--json'],
      env: {
        OCEANBASE_DB_URI: 'mysql://subproc_user_l0:subproc_pass_l0@127.0.0.1:1/fastgpt'
      }
    });
    expect(cliConnErr.code).toBe(1);
    expect(cliConnErr.stdout).toBe('');
    expect(cliConnErr.stderr).toContain('code=ECONNREFUSED');
    expect(cliConnErr.stderr).not.toContain('subproc_user_l0');
    expect(cliConnErr.stderr).not.toContain('subproc_pass_l0');
    expect(cliConnErr.stderr).not.toContain('127.0.0.1:1');

    // 非 OceanBase Runtime 拒绝运行迁移
    const mongoRuntime = new DbRuntime({
      dialect: 'mongo',
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt'
    });
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: coreOceanBaseDdlMigrations,
        runtime: mongoRuntime
      })
    ).rejects.toBeInstanceOf(DbConfigurationError);
  });
});

const LIVE_OB_URI = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
const REQUIRE_LIVE_OB = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';

describe('@fastgpt/dal OceanBase versioned DDL migrator (live OceanBase/SeekDB SQL)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('executes real _fg_migrations ledger, idempotent apply, forward-compatible rollback, separate logMode, and inspect CLI when FASTGPT_TEST_OCEANBASE_URI is set', async () => {
    if (REQUIRE_LIVE_OB && LIVE_OB_URI.length === 0) {
      throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
    }
    if (LIVE_OB_URI.length === 0) {
      return;
    }

    const harness = await createOceanBaseTestHarness({
      uri: LIVE_OB_URI,
      tables: [],
      ddls: [],
      logMode: 'separate'
    });
    const noopLeaseCache: OceanBaseMigrationLeaseRunner = {
      withLease: async ({ fn }) =>
        fn({ signal: new AbortController().signal, assertValid: () => undefined })
    };

    try {
      // 使用独立具名夹具与生产注册表解耦，避免后续业务新增迁移引起排序/下标漂移；生产清单执行由 schema-drift-guard 覆盖。
      const mainBaseMigration: OceanBaseDdlMigration = {
        id: '20261208_0001_fixture_base_main',
        datasource: 'main',
        description: 'ephemeral base test table on main',
        up: [
          'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_base` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
        ]
      };
      const mainRollbackMigration: OceanBaseDdlMigration = {
        id: '20261208_0002_fixture_rollback_main',
        datasource: 'main',
        description: 'ephemeral rollback test table on main',
        up: [
          'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_main` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
        ],
        down: ['DROP TABLE IF EXISTS `_fg_test_wp21_main`;']
      };
      const logTestMigration: OceanBaseDdlMigration = {
        id: '20261208_0003_fixture_log_table',
        datasource: 'log',
        description: 'ephemeral test table on separate log db',
        up: [
          'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_log` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
        ],
        down: ['DROP TABLE IF EXISTS `_fg_test_wp21_log`;']
      };
      const testMigrations: readonly OceanBaseDdlMigration[] = [
        mainBaseMigration,
        mainRollbackMigration,
        logTestMigration
      ];

      // 1. 建表前只读 inspect 确认两个物理库账本均尚未创建（空注册表 pro 同样要求 ledgerExists 才 upToDate）
      const before = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations
      });
      expect(before.logMode).toBe('separate');
      expect(before.healthy).toBe(true);
      expect(before.upToDate).toBe(false);
      expect(before.datasources.every((ds) => !ds.ledgerExists)).toBe(true);

      const beforeEmptyPro = await inspectOceanBaseDdlMigrations({
        scope: 'pro',
        migrations: []
      });
      expect(beforeEmptyPro.healthy).toBe(true);
      expect(beforeEmptyPro.upToDate).toBe(false);
      expect(beforeEmptyPro.datasources.every((ds) => !ds.ledgerExists)).toBe(true);

      // 2. 首次执行迁移（main + separate log 两套账本与物理表）
      const first = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations,
        leaseCache: noopLeaseCache
      });
      expect(first.datasources).toEqual([
        {
          datasource: 'main',
          applied: [mainBaseMigration.id, mainRollbackMigration.id],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        },
        {
          datasource: 'log',
          applied: [logTestMigration.id],
          reapplied: [],
          skippedApplied: [],
          skippedUnknownFutureIds: []
        }
      ]);

      // 3. 写入未来版本账本记录并验证旧二进制运行自动跳过不报错
      await harness.db
        .insertInto(OCEANBASE_MIGRATIONS_TABLE_NAME)
        .values({
          scope: 'core',
          id: '20261299_0001_future_unknown',
          checksum: 'c'.repeat(64),
          applied_at: new Date(),
          rolled_back_at: null
        })
        .execute();

      const second = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations,
        leaseCache: noopLeaseCache
      });
      expect(second.datasources[0]?.applied).toEqual([]);
      expect(second.datasources[0]?.skippedUnknownFutureIds).toEqual([
        '20261299_0001_future_unknown'
      ]);

      // 4. 真实 SQL 回滚、历史校验和不可变防覆盖，以及恢复原 SQL 后安全 re-apply
      const originalRollbackChecksum = computeOceanBaseMigrationChecksum(mainRollbackMigration);
      const rolled = await rollbackOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations,
        datasource: 'main',
        steps: 1,
        leaseCache: noopLeaseCache
      });
      expect(rolled.rolledBack).toEqual([mainRollbackMigration.id]);
      expect(rolled.skippedUnknownFutureIds).toEqual(['20261299_0001_future_unknown']);

      const afterRollbackInspect = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations
      });
      expect(afterRollbackInspect.datasources[0]?.rolledBack.map((r) => r.id)).toEqual([
        mainRollbackMigration.id
      ]);
      expect(afterRollbackInspect.datasources[0]?.unknownFuture.map((r) => r.id)).toEqual([
        '20261299_0001_future_unknown'
      ]);

      // 篡改已回滚迁移的 up SQL：inspect 与 runner 均必须判 checksum_mismatch 且不建表、不改原校验和
      const mutatedRollbackMigrations: readonly OceanBaseDdlMigration[] = [
        mainBaseMigration,
        {
          ...mainRollbackMigration,
          up: [
            'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_main` (`_id` VARCHAR(64) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
          ]
        },
        logTestMigration
      ];
      const mutatedRollbackInspect = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: mutatedRollbackMigrations
      });
      expect(mutatedRollbackInspect.healthy).toBe(false);
      expect(mutatedRollbackInspect.datasources[0]?.checksumMismatches.map((r) => r.id)).toEqual([
        mainRollbackMigration.id
      ]);
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: mutatedRollbackMigrations,
          leaseCache: noopLeaseCache
        })
      ).rejects.toMatchObject({
        name: 'OceanBaseMigrationError',
        reason: 'checksum_mismatch',
        migrationId: mainRollbackMigration.id
      });
      const mainTableAfterMutated = await sql<{ cnt: number | string }>`
        SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '_fg_test_wp21_main'
      `.execute(harness.db);
      expect(Number(mainTableAfterMutated.rows[0]?.cnt ?? 0)).toBe(0);

      const reapplied = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations,
        leaseCache: noopLeaseCache
      });
      expect(reapplied.datasources[0]?.reapplied).toEqual([mainRollbackMigration.id]);
      const reappliedRow = await harness.db
        .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
        .select(['checksum', 'rolled_back_at'])
        .where('scope', '=', 'core')
        .where('id', '=', mainRollbackMigration.id)
        .executeTakeFirst();
      expect(reappliedRow?.checksum).toBe(originalRollbackChecksum);
      expect(reappliedRow?.rolled_back_at).toBeNull();

      // 5. 独立日志库校验漂移时，实库阻断主库新增待执行迁移（主库表与账本均零新增）
      const mainBlockedByLogDriftMigration: OceanBaseDdlMigration = {
        id: '20261208_0004_fixture_blocked_main',
        datasource: 'main',
        description: 'must not be created when log checksum drifts',
        up: [
          'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_blocked_main` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
        ]
      };
      const mainPendingWithDriftedLog: readonly OceanBaseDdlMigration[] = [
        mainBaseMigration,
        mainRollbackMigration,
        {
          ...logTestMigration,
          up: [
            'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_log` (`_id` VARCHAR(64) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
          ]
        },
        mainBlockedByLogDriftMigration
      ];
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: mainPendingWithDriftedLog,
          leaseCache: noopLeaseCache
        })
      ).rejects.toMatchObject({
        name: 'OceanBaseMigrationError',
        reason: 'checksum_mismatch',
        datasource: 'log',
        migrationId: logTestMigration.id
      });
      const blockedMainTable = await sql<{ cnt: number | string }>`
        SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '_fg_test_wp21_blocked_main'
      `.execute(harness.db);
      expect(Number(blockedMainTable.rows[0]?.cnt ?? 0)).toBe(0);
      const blockedLedgerRow = await harness.db
        .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
        .select(['id'])
        .where('scope', '=', 'core')
        .where('id', '=', mainBlockedByLogDriftMigration.id)
        .executeTakeFirst();
      expect(blockedLedgerRow).toBeUndefined();

      // 6. 实库验证延迟返回的成功租约在已取消或超时后绝不写入 DDL 或账本（受控推进 Date.now()，不干扰实库计时器）
      const lateLeaseGuardMigration: OceanBaseDdlMigration = {
        id: '20261208_0005_fixture_late_lease',
        datasource: 'main',
        description: 'must not run when lease resolves after cancel/deadline',
        up: [
          'CREATE TABLE IF NOT EXISTS `_fg_test_wp21_late_lease` (`_id` VARCHAR(24) NOT NULL, PRIMARY KEY (`_id`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
        ]
      };
      const pendingAfterLeaseChecks: readonly OceanBaseDdlMigration[] = [
        ...testMigrations,
        lateLeaseGuardMigration
      ];
      const liveAbort = new AbortController();
      let liveAbortLeaseReleased = false;
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: pendingAfterLeaseChecks,
          signal: liveAbort.signal,
          leaseCache: {
            withLease: async ({ fn }) => {
              liveAbort.abort(new Error('live abort'));
              try {
                return await fn({
                  signal: new AbortController().signal,
                  assertValid: () => undefined
                });
              } finally {
                liveAbortLeaseReleased = true;
              }
            }
          }
        })
      ).rejects.toMatchObject({ name: 'OceanBaseMigrationError', reason: 'lease_unavailable' });
      expect(liveAbortLeaseReleased).toBe(true);

      let liveDeadlineLeaseReleased = false;
      let liveControlledNow = Date.now();
      const liveDateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => liveControlledNow);
      try {
        await expect(
          runOceanBaseDdlMigrations({
            scope: 'core',
            migrations: pendingAfterLeaseChecks,
            lockWaitTimeoutMs: 5,
            leaseCache: {
              withLease: async ({ fn }) => {
                liveControlledNow += 25;
                try {
                  return await fn({
                    signal: new AbortController().signal,
                    assertValid: () => undefined
                  });
                } finally {
                  liveDeadlineLeaseReleased = true;
                }
              }
            }
          })
        ).rejects.toMatchObject({ name: 'OceanBaseMigrationError', reason: 'lease_unavailable' });
      } finally {
        liveDateNowSpy.mockRestore();
      }
      expect(liveDeadlineLeaseReleased).toBe(true);
      const lateLeaseTable = await sql<{ cnt: number | string }>`
        SELECT COUNT(*) AS cnt FROM INFORMATION_SCHEMA.TABLES
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '_fg_test_wp21_late_lease'
      `.execute(harness.db);
      expect(Number(lateLeaseTable.rows[0]?.cnt ?? 0)).toBe(0);
      const lateLeaseLedger = await harness.db
        .selectFrom(OCEANBASE_MIGRATIONS_TABLE_NAME)
        .select(['id'])
        .where('scope', '=', 'core')
        .where('id', '=', lateLeaseGuardMigration.id)
        .executeTakeFirst();
      expect(lateLeaseLedger).toBeUndefined();

      const finalInspect = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: testMigrations
      });
      expect(finalInspect.healthy).toBe(true);
      expect(finalInspect.upToDate).toBe(true);

      // 7. 经正式静默入口 `pnpm --silent db:ob:inspect` 实测真实 SeekDB/OceanBase 成功 JSON 输出与认证失败脱敏
      const mainDbRow = await sql<{ db_name: string }>`SELECT DATABASE() AS db_name`.execute(
        harness.db
      );
      const logDbRow = await sql<{ db_name: string }>`SELECT DATABASE() AS db_name`.execute(
        harness.logDb
      );
      const mainDbName = mainDbRow.rows[0]!.db_name;
      const logDbName = logDbRow.rows[0]!.db_name;
      const buildScopedUri = (dbName: string, auth?: { user: string; pass: string }) => {
        const parsed = new URL(LIVE_OB_URI);
        parsed.pathname = `/${dbName}`;
        if (auth !== undefined) {
          parsed.username = auth.user;
          parsed.password = auth.pass;
        }
        return parsed.toString();
      };
      const liveMainUri = buildScopedUri(mainDbName);
      const liveLogUri = buildScopedUri(logDbName);

      const cliLiveOk = await runFormalInspectCliSubprocess({
        args: ['--scope=all', '--json'],
        env: {
          OCEANBASE_DB_URI: liveMainUri,
          OCEANBASE_LOG_DB_URI: liveLogUri
        }
      });
      expect(cliLiveOk.code, 'inspect CLI live ok exit code should be 0').toBe(0);
      expect(cliLiveOk.stderr.length === 0, 'inspect CLI live ok stderr must be empty').toBe(true);
      let rawLiveJson: unknown;
      let liveStdoutIsValidJson = true;
      try {
        rawLiveJson = JSON.parse(cliLiveOk.stdout) as unknown;
      } catch {
        liveStdoutIsValidJson = false;
      }
      expect(liveStdoutIsValidJson, 'inspect CLI live ok stdout must be valid JSON').toBe(true);
      const liveJsonResult = z
        .object({
          healthy: z.boolean(),
          upToDate: z.boolean(),
          targets: z.object({ main: z.string(), log: z.string().optional() }),
          reports: z.array(z.object({ scope: z.string(), healthy: z.boolean() }))
        })
        .safeParse(rawLiveJson);
      expect(
        liveJsonResult.success,
        'inspect CLI live ok JSON payload must match expected schema'
      ).toBe(true);
      if (!liveJsonResult.success) {
        return;
      }
      const parsedLiveJson = liveJsonResult.data;
      expect(parsedLiveJson.healthy).toBe(true);
      expect(parsedLiveJson.reports.some((r) => r.scope === 'core')).toBe(true);
      // 仅向 Vitest matcher 传入布尔判定结果与固定消息，防止脱敏回归时把运行环境凭据或原始 stdout/stderr 写入测试失败日志。
      const assertRedactedLiveTarget = ({
        targetName,
        rawTarget,
        expectedHost,
        expectedPathname
      }: {
        targetName: 'main' | 'log';
        rawTarget: string | undefined;
        expectedHost: string;
        expectedPathname: string;
      }) => {
        expect(typeof rawTarget === 'string', `targets.${targetName} must be defined`).toBe(true);
        let parsedTarget: URL | undefined;
        try {
          parsedTarget = rawTarget !== undefined ? new URL(rawTarget) : undefined;
        } catch {
          parsedTarget = undefined;
        }
        expect(parsedTarget !== undefined, `targets.${targetName} must be a valid URL`).toBe(true);
        if (!parsedTarget) {
          return;
        }
        expect(
          parsedTarget.protocol === 'mysql:',
          `targets.${targetName}.protocol must be mysql:`
        ).toBe(true);
        expect(
          parsedTarget.host === expectedHost,
          `targets.${targetName}.host must match expected host`
        ).toBe(true);
        expect(
          parsedTarget.pathname === expectedPathname,
          `targets.${targetName}.pathname must match expected database`
        ).toBe(true);
        expect(
          parsedTarget.username.length === 0,
          `targets.${targetName}.username must be empty`
        ).toBe(true);
        expect(
          parsedTarget.password.length === 0,
          `targets.${targetName}.password must be empty`
        ).toBe(true);
        expect(parsedTarget.search.length === 0, `targets.${targetName}.search must be empty`).toBe(
          true
        );
        expect(parsedTarget.hash.length === 0, `targets.${targetName}.hash must be empty`).toBe(
          true
        );
      };
      assertRedactedLiveTarget({
        targetName: 'main',
        rawTarget: parsedLiveJson.targets.main,
        expectedHost: new URL(liveMainUri).host,
        expectedPathname: `/${mainDbName}`
      });
      assertRedactedLiveTarget({
        targetName: 'log',
        rawTarget: parsedLiveJson.targets.log,
        expectedHost: new URL(liveLogUri).host,
        expectedPathname: `/${logDbName}`
      });
      expect(
        /mysql:\/\/[^/\s"']+@/.test(cliLiveOk.stdout),
        'inspect CLI live ok stdout must not contain credential-bearing mysql:// URI'
      ).toBe(false);

      const cliLiveAuthFail = await runFormalInspectCliSubprocess({
        args: ['--scope=core', '--json'],
        env: {
          OCEANBASE_DB_URI: buildScopedUri(mainDbName, {
            user: 'wp21_fake_auth_user',
            pass: 'wp21_fake_auth_pass'
          })
        }
      });
      expect(cliLiveAuthFail.code, 'inspect CLI live auth-fail exit code should be 1').toBe(1);
      expect(
        cliLiveAuthFail.stdout.length === 0,
        'inspect CLI live auth-fail stdout must be empty'
      ).toBe(true);
      expect(
        /code=[A-Za-z0-9_.-]+/.test(cliLiveAuthFail.stderr),
        'inspect CLI live auth-fail stderr must contain error code'
      ).toBe(true);
      expect(
        cliLiveAuthFail.stderr.includes('wp21_fake_auth_user'),
        'inspect CLI live auth-fail stderr must not contain username'
      ).toBe(false);
      expect(
        cliLiveAuthFail.stderr.includes('wp21_fake_auth_pass'),
        'inspect CLI live auth-fail stderr must not contain password'
      ).toBe(false);
    } finally {
      await harness.close();
    }
  }, 90_000);

  it('strictly validates OceanBaseMigrationScopeSchema against core and pro', () => {
    expect(OceanBaseMigrationScopeSchema.parse('core')).toBe('core');
    expect(OceanBaseMigrationScopeSchema.parse('pro')).toBe('pro');
    expect(OceanBaseMigrationScopeSchema.safeParse('unknown').success).toBe(false);
    expect(OceanBaseMigrationScopeSchema.safeParse('admin').success).toBe(false);
  });

  it('recovers idempotently after partial ALTER TABLE or pre-ledger interruption when existing definitions match, and fails closed on drift', async () => {
    const extMigration = coreOceanBaseDdlMigrations.find(
      (migration) => migration.id === '20261223_0100_dataset_external_config'
    );
    expect(extMigration).toBeDefined();
    if (!extMigration) return;

    const createSimulatedSchemaDb = () => {
      const columns = new Map<string, { type: string; nullable: 'YES' | 'NO' }>();
      const indexes = new Map<string, { nonUnique: number; columns: string[] }>();

      const ledgerDb = createInMemoryOceanBaseLedgerDb({
        initialLedgerExists: true,
        onExecute: (compiled) => {
          const text = compiled.sql.trim();
          if (text.startsWith('ALTER TABLE `datasets` ADD COLUMN `external_dataset_config_json`')) {
            if (columns.has('external_dataset_config_json')) {
              throw new Error('wrapped duplicate column', {
                cause: Object.assign(
                  new Error("Duplicate column name 'external_dataset_config_json'"),
                  {
                    errno: '1060'
                  }
                )
              });
            }
            columns.set('external_dataset_config_json', { type: 'json', nullable: 'YES' });
            return { rows: [] };
          }
          if (text.startsWith('ALTER TABLE `datasets` ADD COLUMN `external_plugin_id_hash`')) {
            if (columns.has('external_plugin_id_hash')) {
              throw Object.assign(new Error("Duplicate column name 'external_plugin_id_hash'"), {
                code: 'ER_DUP_FIELDNAME',
                errno: 1060
              });
            }
            columns.set('external_plugin_id_hash', { type: 'char(64)', nullable: 'YES' });
            return { rows: [] };
          }
          if (text.startsWith('ALTER TABLE `datasets` ADD KEY `fg_ds_ext_plugin_active`')) {
            if (indexes.has('fg_ds_ext_plugin_active')) {
              throw Object.assign(new Error("Duplicate key name 'fg_ds_ext_plugin_active'"), {
                code: 'ER_DUP_KEYNAME',
                errno: 1061
              });
            }
            indexes.set('fg_ds_ext_plugin_active', {
              nonUnique: 1,
              columns: ['type', 'external_plugin_id_hash', 'delete_time', '_id']
            });
            return { rows: [] };
          }
          if (text.includes('information_schema.COLUMNS')) {
            const colName = String(compiled.parameters[1]);
            const existing = columns.get(colName);
            return {
              rows: existing ? [{ COLUMN_TYPE: existing.type, IS_NULLABLE: existing.nullable }] : []
            };
          }
          if (text.includes('information_schema.STATISTICS')) {
            const idxName = String(compiled.parameters[1]);
            const existing = indexes.get(idxName);
            return {
              rows: existing
                ? existing.columns.map((columnName) => ({
                    NON_UNIQUE: existing.nonUnique,
                    COLUMN_NAME: columnName
                  }))
                : []
            };
          }
          return undefined;
        }
      });

      const runtime = new DbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => ledgerDb.db
      });

      return { ledgerDb, runtime, columns, indexes };
    };

    // 场景 1：执行完第 1 条 ADD COLUMN 后、第 2 条前丢失租约 → 重启续跑自动核对列定义并补齐剩余列/索引与账本
    const partial = createSimulatedSchemaDb();
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [extMigration],
        runtime: partial.runtime,
        leaseCache: createTrackedLeaseRunner({
          onAssertValid: (callIndex, key) => {
            if (callIndex === 4) {
              throw new RedisLeaseLostError({ key, label: 'oceanbase-ddl-migration' });
            }
          }
        }).leaseCache
      })
    ).rejects.toMatchObject({ reason: 'lease_lost' });
    expect(partial.columns.has('external_dataset_config_json')).toBe(true);
    expect(partial.columns.has('external_plugin_id_hash')).toBe(false);
    expect(partial.ledgerDb.rows).toHaveLength(0);

    const partialResumed = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [extMigration],
      runtime: partial.runtime,
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(partialResumed.datasources[0]?.applied).toEqual([extMigration.id]);
    expect(partial.columns.has('external_plugin_id_hash')).toBe(true);
    expect(partial.indexes.has('fg_ds_ext_plugin_active')).toBe(true);
    expect(partial.ledgerDb.rows).toHaveLength(1);

    // 场景 2：3 条 ALTER 全部成功但在写账本前丢失租约 → 重启全部核对一致并写入账本
    const preLedger = createSimulatedSchemaDb();
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [extMigration],
        runtime: preLedger.runtime,
        leaseCache: createTrackedLeaseRunner({
          onAssertValid: (callIndex, key) => {
            if (callIndex === 6) {
              throw new RedisLeaseLostError({ key, label: 'oceanbase-ddl-migration' });
            }
          }
        }).leaseCache
      })
    ).rejects.toMatchObject({ reason: 'lease_lost' });
    expect(preLedger.indexes.has('fg_ds_ext_plugin_active')).toBe(true);
    expect(preLedger.ledgerDb.rows).toHaveLength(0);

    const preLedgerResumed = await runOceanBaseDdlMigrations({
      scope: 'core',
      migrations: [extMigration],
      runtime: preLedger.runtime,
      leaseCache: createTrackedLeaseRunner().leaseCache
    });
    expect(preLedgerResumed.datasources[0]?.applied).toEqual([extMigration.id]);
    expect(preLedger.ledgerDb.rows).toHaveLength(1);

    // 场景 3：已有列定义漂移（如错误类型 varchar(64)）时必须 fail-closed 拒绝跳过
    const driftedCol = createSimulatedSchemaDb();
    driftedCol.columns.set('external_dataset_config_json', {
      type: 'varchar(64)',
      nullable: 'YES'
    });
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [extMigration],
        runtime: driftedCol.runtime,
        leaseCache: createTrackedLeaseRunner().leaseCache
      })
    ).rejects.toMatchObject({ reason: 'execution_failed' });
    expect(driftedCol.ledgerDb.rows).toHaveLength(0);

    // 场景 4：已有索引定义漂移（列顺序不符）时必须 fail-closed 拒绝跳过
    const driftedIdx = createSimulatedSchemaDb();
    driftedIdx.columns.set('external_dataset_config_json', { type: 'json', nullable: 'YES' });
    driftedIdx.columns.set('external_plugin_id_hash', { type: 'char(64)', nullable: 'YES' });
    driftedIdx.indexes.set('fg_ds_ext_plugin_active', {
      nonUnique: 1,
      columns: ['type', '_id']
    });
    await expect(
      runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [extMigration],
        runtime: driftedIdx.runtime,
        leaseCache: createTrackedLeaseRunner().leaseCache
      })
    ).rejects.toMatchObject({ reason: 'execution_failed' });
    expect(driftedIdx.ledgerDb.rows).toHaveLength(0);
  });

  it('recovers real OceanBase/SeekDB datasets ALTER migration after partial and pre-ledger interruptions when URI is provided', async () => {
    const uri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim() ?? '';
    const required = process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1';
    if (required && uri.length === 0) {
      throw new Error('FASTGPT_TEST_REQUIRED_OCEANBASE=1 requires FASTGPT_TEST_OCEANBASE_URI');
    }
    if (uri.length === 0) {
      return;
    }

    const baseMigration = coreOceanBaseDdlMigrations.find(
      (migration) => migration.id === '20261215_1900_dataset_collections'
    );
    const extMigration = coreOceanBaseDdlMigrations.find(
      (migration) => migration.id === '20261223_0100_dataset_external_config'
    );
    expect(baseMigration).toBeDefined();
    expect(extMigration).toBeDefined();
    if (!baseMigration || !extMigration) return;

    // 1. 部分完成中断（第 1 条 ADD COLUMN 后丢租约）
    const partialHarness = await createOceanBaseTestHarness({ uri, tables: [], ddls: [] });
    try {
      await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration],
        leaseCache: createTrackedLeaseRunner().leaseCache
      });
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: [baseMigration, extMigration],
          leaseCache: createTrackedLeaseRunner({
            onAssertValid: (callIndex, key) => {
              if (callIndex === 4) {
                throw new RedisLeaseLostError({ key, label: 'oceanbase-ddl-migration' });
              }
            }
          }).leaseCache
        })
      ).rejects.toMatchObject({ reason: 'lease_lost' });

      const resumed = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration, extMigration],
        leaseCache: createTrackedLeaseRunner().leaseCache
      });
      expect(resumed.datasources[0]?.applied).toEqual([extMigration.id]);
      const inspected = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration, extMigration]
      });
      expect(inspected.healthy).toBe(true);
      expect(inspected.upToDate).toBe(true);
    } finally {
      await partialHarness.close();
    }

    // 2. 全部 ALTER 完成但写账本前丢租约
    const preLedgerHarness = await createOceanBaseTestHarness({ uri, tables: [], ddls: [] });
    try {
      await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration],
        leaseCache: createTrackedLeaseRunner().leaseCache
      });
      await expect(
        runOceanBaseDdlMigrations({
          scope: 'core',
          migrations: [baseMigration, extMigration],
          leaseCache: createTrackedLeaseRunner({
            onAssertValid: (callIndex, key) => {
              if (callIndex === 6) {
                throw new RedisLeaseLostError({ key, label: 'oceanbase-ddl-migration' });
              }
            }
          }).leaseCache
        })
      ).rejects.toMatchObject({ reason: 'lease_lost' });

      const resumed = await runOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration, extMigration],
        leaseCache: createTrackedLeaseRunner().leaseCache
      });
      expect(resumed.datasources[0]?.applied).toEqual([extMigration.id]);
      const inspected = await inspectOceanBaseDdlMigrations({
        scope: 'core',
        migrations: [baseMigration, extMigration]
      });
      expect(inspected.healthy).toBe(true);
      expect(inspected.upToDate).toBe(true);
    } finally {
      await preLedgerHarness.close();
    }
  }, 120_000);
});
