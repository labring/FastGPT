import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runOceanBaseMigrationInspectCli } from '@fastgpt/dal/db/oceanbase/migrations/inspectCli';
import {
  computeOceanBaseMigrationChecksum,
  type OceanBaseDdlMigration
} from '@fastgpt/dal/db/oceanbase/migrations/types';
import {
  diffOceanBaseSchemaSnapshots,
  formatOceanBaseGapReport,
  inspectOceanBaseDdlMigrationParity,
  inspectOceanBaseScopeGaps,
  type OceanBaseLiveSchemaSnapshot
} from '@fastgpt/dal/testing/schemaGuard';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');
const PNPM_BIN = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

const runDbObInspectSubprocess = (args: readonly string[]) =>
  new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.OCEANBASE_DB_URI;
    delete childEnv.OCEANBASE_LOG_DB_URI;
    delete childEnv.OCEANBASE_URL;
    delete childEnv.SEEKDB_URL;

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

const writeFixtureFile = (root: string, relPath: string, content: string): void => {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
};

describe('OceanBase DDL migration parity & AST adaptation gap guard', () => {
  it('enforces exact pre-GA table.ts === migrations SQL parity, blocks pre-GA ALTER, and enforces post-GA frozen checksums', () => {
    const initialCreate = `CREATE TABLE IF NOT EXISTS \`demo_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  PRIMARY KEY (\`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const evolvedCreate = `CREATE TABLE IF NOT EXISTS \`demo_items\` (
  \`_id\` VARCHAR(24) NOT NULL,
  \`name\` VARCHAR(128) NOT NULL,
  \`extra_col\` VARCHAR(64) NULL,
  PRIMARY KEY (\`_id\`)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;`;

    const m1: OceanBaseDdlMigration = {
      id: '20261215_0100_demo',
      datasource: 'main',
      description: 'initial demo_items',
      up: [initialCreate]
    };

    // 1. Pre-GA identical SQL passes with zero violations
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', initialCreate]]),
        migrations: [m1]
      })
    ).toEqual([]);

    // 2. Pre-GA editing table.ts without updating migrations/registry.ts fails immediately
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', evolvedCreate]]),
        migrations: [m1]
      })
    ).toEqual([
      expect.stringContaining(
        'Table "demo_items" oceanbase/table.ts DDL differs from OceanBase migration "20261215_0100_demo"'
      )
    ]);

    // 3. Pre-GA default (frozenMigrationChecksums empty) blocks ALTER, CREATE/DROP INDEX, DROP/RENAME TABLE, compound SQL, and duplicate CREATE TABLE
    const m2Alter: OceanBaseDdlMigration = {
      id: '20270105_0001_demo_add_extra',
      datasource: 'main',
      description: 'add extra_col',
      up: ['ALTER TABLE `demo_items` ADD COLUMN `extra_col` VARCHAR(64) NULL;']
    };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', evolvedCreate]]),
        migrations: [m1, m2Alter]
      })
    ).toEqual([
      expect.stringContaining(
        'Pre-GA OceanBase migration "20270105_0001_demo_add_extra" uses disallowed DDL "ALTER TABLE" on "demo_items"'
      )
    ]);

    const m2CreateIndex: OceanBaseDdlMigration = {
      id: '20270105_0002_demo_idx',
      datasource: 'main',
      description: 'add index',
      up: ['CREATE INDEX `fg_demo_name` ON `demo_items` (`name`);']
    };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', initialCreate]]),
        migrations: [m1, m2CreateIndex]
      })
    ).toEqual([
      expect.stringContaining(
        'Pre-GA OceanBase migration "20270105_0002_demo_idx" uses disallowed DDL "CREATE INDEX"'
      )
    ]);

    const mCompound: OceanBaseDdlMigration = {
      id: '20270105_0003_compound',
      datasource: 'main',
      description: 'compound create + alter',
      up: [`${initialCreate}\nALTER TABLE \`demo_items\` ADD COLUMN \`x\` INT NULL;`]
    };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', initialCreate]]),
        migrations: [mCompound]
      })
    ).toEqual([
      expect.stringContaining(
        'Pre-GA OceanBase migration "20270105_0003_compound" uses disallowed DDL "ALTER TABLE" on "demo_items"'
      )
    ]);

    const mDupCreate: OceanBaseDdlMigration = {
      id: '20270105_0004_dup',
      datasource: 'main',
      description: 'duplicate create',
      up: [initialCreate]
    };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', initialCreate]]),
        migrations: [m1, mDupCreate]
      })
    ).toEqual([
      expect.stringContaining(
        'Duplicate OceanBase migration CREATE TABLE for "demo_items" (in "20261215_0100_demo" and "20270105_0004_dup")'
      )
    ]);

    // 4. Post-GA (frozen checksums present): appending ALTER + updating table.ts to final state passes
    const frozen = { [m1.id]: computeOceanBaseMigrationChecksum(m1) };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', evolvedCreate]]),
        migrations: [m1, m2Alter],
        frozenMigrationChecksums: frozen
      })
    ).toEqual([]);

    // 5. Post-GA modifying a frozen published migration fails immediately with checksum mismatch
    const mutatedM1: OceanBaseDdlMigration = { ...m1, up: [evolvedCreate] };
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map([['demo_items', evolvedCreate]]),
        migrations: [mutatedM1],
        frozenMigrationChecksums: frozen
      })
    ).toEqual([
      expect.stringContaining(
        'Frozen published OceanBase migration "20261215_0100_demo" checksum mismatch'
      )
    ]);

    // 6. Post-GA deleting a frozen published migration fails immediately
    expect(
      inspectOceanBaseDdlMigrationParity({
        tableDdlsByTable: new Map(),
        migrations: [],
        frozenMigrationChecksums: frozen
      })
    ).toEqual([
      expect.stringContaining(
        'Frozen published OceanBase migration "20261215_0100_demo" was removed'
      )
    ]);
  });

  it('compares live OceanBase information_schema snapshots for post-GA ALTER final-schema parity', () => {
    const baseSnapshot: OceanBaseLiveSchemaSnapshot = {
      columns: [
        {
          tableName: 'demo_items',
          columnName: '_id',
          columnType: 'varchar(24)',
          isNullable: 'NO',
          columnDefault: null,
          extra: '',
          generationExpression: null,
          characterSetName: 'utf8mb4',
          collationName: 'utf8mb4_bin'
        },
        {
          tableName: 'demo_items',
          columnName: 'extra_col',
          columnType: 'varchar(64)',
          isNullable: 'YES',
          columnDefault: null,
          extra: '',
          generationExpression: null,
          characterSetName: 'utf8mb4',
          collationName: 'utf8mb4_bin'
        }
      ],
      indexes: [
        {
          tableName: 'demo_items',
          indexName: 'PRIMARY',
          nonUnique: 0,
          seqInIndex: 1,
          columnName: '_id',
          subPart: null,
          collation: 'A',
          indexType: 'BTREE'
        }
      ]
    };

    // Identical columns/indexes plus _fg_migrations ledger table in actual passes cleanly
    expect(
      diffOceanBaseSchemaSnapshots({
        expected: baseSnapshot,
        actual: {
          columns: [
            ...baseSnapshot.columns,
            {
              tableName: '_fg_migrations',
              columnName: 'id',
              columnType: 'varchar(128)',
              isNullable: 'NO',
              columnDefault: null,
              extra: '',
              generationExpression: null,
              characterSetName: 'utf8mb4',
              collationName: 'utf8mb4_bin'
            }
          ],
          indexes: baseSnapshot.indexes
        }
      })
    ).toEqual([]);

    // Missing column or changed index in migrations fails immediately
    const missingColDiffs = diffOceanBaseSchemaSnapshots({
      expected: baseSnapshot,
      actual: {
        columns: [baseSnapshot.columns[0]!],
        indexes: []
      }
    });
    expect(missingColDiffs).toEqual([
      'Table "demo_items" column "extra_col" exists in table.ts but missing from migrations',
      'Table "demo_items" index "PRIMARY" exists in table.ts but missing from migrations'
    ]);
  });

  it('detects Type 1/2/3/4, TTL, and test gaps via AST with zero false positives on clean domains', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-ob-gaps-'));
    try {
      const reposRoot = path.join(tmpRoot, 'repos');
      const testsRoot = path.join(tmpRoot, 'tests');
      const ttlRegistryPath = path.join(tmpRoot, 'ttl-registry.ts');

      writeFixtureFile(
        tmpRoot,
        'ttl-registry.ts',
        `export const ttl = [{ id: 'core.clean_items', table: 'clean_items' }];\n`
      );

      // 1. Clean dual-engine domain (must report zero gaps even with secondary OB capability token/interface, private/protected/static helpers & string '@ob-pending')
      writeFixtureFile(
        reposRoot,
        'cleanDomain/repo.type.ts',
        `export type CleanRepository = {
  findById: (id: string) => Promise<string | null>;
};
export type CleanObCapability = {
  lockRow: () => Promise<void>;
};
export const LITERAL_TEXT = '@ob-pending inside string literal must not match';
`
      );
      writeFixtureFile(
        reposRoot,
        'cleanDomain/repo.ts',
        `export type CleanCapBinding = { readonly lock: CleanObCapability | undefined };
export const CleanRepoToken = defineRepoToken<CleanRepository>('CleanRepository', {
  mongo: (r) => new MongoCleanRepository(r),
  oceanbase: (r) => new OceanBaseCleanRepository(r)
});
export const CleanCapToken = defineRepoToken<CleanCapBinding>('CleanCap', {
  mongo: () => ({ lock: undefined }),
  oceanbase: (r) => ({ lock: new OceanBaseCleanRepository(r) })
});
`
      );
      writeFixtureFile(
        reposRoot,
        'cleanDomain/mongo/schema.ts',
        `export const cleanCol = defineMongoCollection({
  name: 'clean_items',
  indexes: [{ key: { expireAt: 1 }, options: { expireAfterSeconds: 0 } }]
});
`
      );
      writeFixtureFile(
        reposRoot,
        'cleanDomain/mongo/repo.ts',
        `export class MongoCleanRepository implements CleanRepository {
  async findById(id: string) { return id; }
}
`
      );
      writeFixtureFile(
        reposRoot,
        'cleanDomain/oceanbase/table.ts',
        `export const CLEAN_DDL = \`CREATE TABLE IF NOT EXISTS \\\`clean_items\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
      );
      writeFixtureFile(
        reposRoot,
        'cleanDomain/oceanbase/repo.ts',
        `export class OceanBaseCleanRepository implements CleanRepository, CleanObCapability {
  static helperStatic() { return 1; }
  private helperPrivate() { return 2; }
  protected helperProtected() { return 3; }
  async findById(id: string) { return id; }
  async lockRow() {}
}
`
      );

      // 2. Type 1 pending table repo + missing TTL entry
      writeFixtureFile(
        reposRoot,
        'newTable/repo.type.ts',
        `export type NewTableRepository = { save: () => Promise<void>; };\n`
      );
      writeFixtureFile(
        reposRoot,
        'newTable/repo.ts',
        `export const NewTableRepoToken = defineRepoToken<NewTableRepository>('NewTableRepository', {
  mongo: (r) => new MongoNewTableRepository(r)
});
`
      );
      writeFixtureFile(
        reposRoot,
        'newTable/mongo/schema.ts',
        `export const NewTableName = 'new_tables' as const;
export const newTableCol = defineMongoCollection({
  name: NewTableName as string,
  indexes: [{ key: { expireAt: 1 }, options: { expireAfterSeconds: 86400 } }]
});
`
      );

      // 2b. Unresolvable dynamic collection name with TTL must surface explicitly rather than silently skipping
      writeFixtureFile(
        reposRoot,
        'dynamicTtl/repo.type.ts',
        `export type DynamicTtlRepository = { save: () => Promise<void>; };\n`
      );
      writeFixtureFile(
        reposRoot,
        'dynamicTtl/repo.ts',
        `export const DynamicTtlToken = defineRepoToken<DynamicTtlRepository>('DynamicTtlRepository', {
  mongo: (r) => new MongoDynamicTtlRepository(r)
});
`
      );
      writeFixtureFile(
        reposRoot,
        'dynamicTtl/mongo/schema.ts',
        `export const dynCol = defineMongoCollection({
  name: getDynamicName(),
  indexes: [{ key: { expireAt: 1 }, options: { expireAfterSeconds: 60 } }]
});
`
      );

      // 3. Type 1 pending CQRS read view
      writeFixtureFile(
        reposRoot,
        'newView/repo.type.ts',
        `export type NewViewRepository = { list: () => Promise<void>; };\n`
      );
      writeFixtureFile(
        reposRoot,
        'newView/repo.ts',
        `export const NewViewRepoToken = defineRepoToken<NewViewRepository>('NewViewRepository', {
  mongo: (r) => new MongoNewViewRepository(r)
});
`
      );

      // 4. Drifted dual-engine domain (NO explicit implements — tests extends MongoRepositoryBase / OceanBaseRepositoryBase fallback!)
      writeFixtureFile(
        reposRoot,
        'driftedDomain/repo.type.ts',
        `export type DriftedRepository = {\r\n  /**\r\n   * @ob-pending OB 尚未支持 offset/limit 参数\r\n   */\r\n  findPage: () => Promise<void>;\r\n  newMongoOnlyMethod?: () => Promise<void>;\r\n  oldObFallbackMethod?: () => Promise<void>;\r\n};\r\n`
      );
      writeFixtureFile(
        reposRoot,
        'driftedDomain/repo.ts',
        `export const DriftedRepoToken = defineRepoToken<DriftedRepository>('DriftedRepository', {
  mongo: (r) => new MongoDriftedRepository(r),
  oceanbase: (r) => new OceanBaseDriftedRepository(r)
});
`
      );
      writeFixtureFile(
        reposRoot,
        'driftedDomain/mongo/repo.ts',
        `export class MongoDriftedRepository extends MongoRepositoryBase {
  async findPage() {}
  async newMongoOnlyMethod() {}
}
`
      );
      writeFixtureFile(
        reposRoot,
        'driftedDomain/oceanbase/table.ts',
        `// @ob-pending 补齐 extra_col 列\nexport const DRIFTED_DDL = \`CREATE TABLE IF NOT EXISTS \\\`drifted\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
      );
      writeFixtureFile(
        reposRoot,
        'driftedDomain/oceanbase/repo.ts',
        `export class OceanBaseDriftedRepository extends OceanBaseRepositoryBase {
  async findPage() {}
  async oldObFallbackMethod() {}
  async deadRemovedMethod() {}
}
`
      );
      writeFixtureFile(
        reposRoot,
        '_shared/commonSchema.ts',
        `/**\r\n * 共享 Schema\r\n * @ob-pending 共享字段待 OB 补齐\r\n */\r\nexport const sharedField = 1;\r\n`
      );
      writeFixtureFile(
        testsRoot,
        'topLevel.test.ts',
        `// @ob-pending 顶层测试待 OB 解锁\ndescribe('top', () => {});\n`
      );
      writeFixtureFile(
        testsRoot,
        'driftedDomain/extra.mongo.test.ts',
        `describe('mongo only', () => {});\n`
      );
      writeFixtureFile(
        testsRoot,
        'driftedDomain/repo.contract.test.ts',
        `describe.skipIf(backend.dialect !== 'mongo')('pending OB suite', () => {});
(backend.dialect === 'mongo' ? it : it.skip)('pending OB single case', () => {});
`
      );

      const report = inspectOceanBaseScopeGaps({
        scope: 'core',
        repoRoot: tmpRoot,
        reposRoot,
        testsRoot,
        ttlRegistryPath,
        cqrsReadViewRepos: new Set(['newView'])
      });

      expect(report.coveredTableRepos).toBe(2);
      expect(report.coveredViewRepos).toBe(0);
      expect(report.pendingTableRepos).toEqual(['dynamicTtl', 'newTable']);
      expect(report.pendingViewRepos).toEqual(['newView']);
      expect(report.domains.map((d) => d.domain)).toEqual([
        'driftedDomain',
        'dynamicTtl',
        'newTable',
        'newView'
      ]);
      expect(report.sharedObPendingAnnotations).toEqual([
        {
          file: 'repos/_shared/commonSchema.ts',
          line: 3,
          summary: '共享字段待 OB 补齐'
        },
        {
          file: 'tests/topLevel.test.ts',
          line: 1,
          summary: '顶层测试待 OB 解锁'
        }
      ]);

      const drifted = report.domains.find((d) => d.domain === 'driftedDomain');
      expect(drifted).toMatchObject({
        kind: 'table',
        missingOceanBaseImpl: false,
        missingObOptionalMethods: ['newMongoOnlyMethod'],
        obTransitionalFallbackMethods: ['oldObFallbackMethod'],
        obOrphanPublicMethods: ['deadRemovedMethod'],
        obPendingAnnotations: [
          {
            file: 'repos/driftedDomain/repo.type.ts',
            line: 3,
            summary: 'OB 尚未支持 offset/limit 参数'
          },
          {
            file: 'repos/driftedDomain/oceanbase/table.ts',
            line: 1,
            summary: '补齐 extra_col 列'
          }
        ],
        missingTtlCollections: [],
        mongoOnlyTestFiles: ['tests/driftedDomain/extra.mongo.test.ts'],
        skippedObContractTests: [
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 1,
            kind: 'skipIf',
            title: 'pending OB suite'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 2,
            kind: 'conditional_skip',
            title: 'pending OB single case'
          }
        ]
      });

      const newTable = report.domains.find((d) => d.domain === 'newTable');
      expect(newTable).toMatchObject({
        kind: 'table',
        missingOceanBaseImpl: true,
        missingTtlCollections: ['new_tables']
      });

      const dynamicTtl = report.domains.find((d) => d.domain === 'dynamicTtl');
      expect(dynamicTtl).toMatchObject({
        kind: 'table',
        missingOceanBaseImpl: true,
        missingTtlCollections: ['<unresolved:dynamicTtl>']
      });

      const formatted = formatOceanBaseGapReport({ hasGaps: true, scopes: [report] });
      expect(formatted).toContain('[_shared / top-level tests]');
      expect(formatted).toContain('repos/_shared/commonSchema.ts:3');
      expect(formatted).toContain('[Type 1] missing oceanbase implementation');
      expect(formatted).toContain('[Type 2] missing OB optional methods (1): newMongoOnlyMethod');
      expect(formatted).toContain(
        '[Type 4] transitional OB fallback methods to retire (1): oldObFallbackMethod'
      );
      expect(formatted).toContain(
        '[Type 4] orphan OB public methods not in repo.type.ts (1): deadRemovedMethod'
      );
      expect(formatted).toContain('[TTL] missing OceanBase TTL registry entries: new_tables');
      expect(formatted).toContain('[Type 3 / @ob-pending]');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports offline --gaps inspection in runOceanBaseMigrationInspectCli and formal pnpm db:ob:inspect subprocess without OCEANBASE_DB_URI', async () => {
    let out = '';
    let err = '';
    const code = await runOceanBaseMigrationInspectCli({
      argv: ['--gaps', '--json'],
      env: {},
      stdout: { write: (c) => (out += c) },
      stderr: { write: (c) => (err += c) },
      inspectGaps: ({ scopes }) => ({
        report: { hasGaps: false, scopes },
        formattedText: 'ok\n'
      })
    });
    expect(code).toBe(0);
    expect(err).toBe('');
    expect(JSON.parse(out)).toEqual({ hasGaps: false, scopes: ['core', 'pro'] });

    const sub = await runDbObInspectSubprocess(['--gaps', '--json']);
    expect(sub.code, sub.stderr).toBe(0);
    expect(sub.stderr).toBe('');
    const parsed = z
      .object({
        hasGaps: z.boolean(),
        scopes: z.array(
          z.object({
            scope: z.string(),
            totalRepos: z.number()
          })
        )
      })
      .parse(JSON.parse(sub.stdout) as unknown);
    expect(parsed.scopes.some((s) => s.scope === 'core' && s.totalRepos > 0)).toBe(true);
  }, 30_000);
});
