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
  inspectWorkspaceOceanBaseGaps,
  type OceanBaseLiveSchemaSnapshot
} from '../../testing/oceanbaseGaps';
import { runFormalInspectCliSubprocess } from './oceanbaseInspectCliHelper';

const writeFixtureFile = ({
  root,
  relPath,
  content
}: {
  root: string;
  relPath: string;
  content: string;
}): void => {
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

  it('compares live OceanBase information_schema snapshots while preserving meaningful whitespace in defaults and quoted generation expressions', () => {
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
          columnDefault: '',
          extra: '',
          generationExpression: "coalesce(`_id`, '  ')",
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

    // Identical columns/indexes (plus unquoted spacing difference in generationExpression & _fg_migrations ledger table) passes cleanly
    expect(
      diffOceanBaseSchemaSnapshots({
        expected: baseSnapshot,
        actual: {
          columns: [
            baseSnapshot.columns[0]!,
            {
              ...baseSnapshot.columns[1]!,
              generationExpression: "  coalesce(`_id`,   '  ')  "
            },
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

    // Empty string '' vs single space ' ' columnDefault must NOT be collapsed to equal
    expect(
      diffOceanBaseSchemaSnapshots({
        expected: baseSnapshot,
        actual: {
          columns: [baseSnapshot.columns[0]!, { ...baseSnapshot.columns[1]!, columnDefault: ' ' }],
          indexes: baseSnapshot.indexes
        }
      })
    ).toEqual([expect.stringContaining('Table "demo_items" column "extra_col" differs')]);

    // Leading/trailing whitespace in columnDefault ('a' vs ' a' / 'a ') must be detected
    expect(
      diffOceanBaseSchemaSnapshots({
        expected: {
          columns: [{ ...baseSnapshot.columns[1]!, columnDefault: 'a' }],
          indexes: []
        },
        actual: {
          columns: [{ ...baseSnapshot.columns[1]!, columnDefault: ' a' }],
          indexes: []
        }
      })
    ).toEqual([expect.stringContaining('Table "demo_items" column "extra_col" differs')]);

    expect(
      diffOceanBaseSchemaSnapshots({
        expected: {
          columns: [{ ...baseSnapshot.columns[1]!, columnDefault: 'a' }],
          indexes: []
        },
        actual: {
          columns: [{ ...baseSnapshot.columns[1]!, columnDefault: 'a ' }],
          indexes: []
        }
      })
    ).toEqual([expect.stringContaining('Table "demo_items" column "extra_col" differs')]);

    // Quoted whitespace inside generationExpression ('  ' vs ' ') must NOT be collapsed
    expect(
      diffOceanBaseSchemaSnapshots({
        expected: baseSnapshot,
        actual: {
          columns: [
            baseSnapshot.columns[0]!,
            { ...baseSnapshot.columns[1]!, generationExpression: "coalesce(`_id`, ' ')" }
          ],
          indexes: baseSnapshot.indexes
        }
      })
    ).toEqual([expect.stringContaining('Table "demo_items" column "extra_col" differs')]);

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

      writeFixtureFile({
        root: tmpRoot,
        relPath: 'ttl-registry.ts',
        content: `export const ttl = [{ id: 'core.clean_items', table: 'clean_items' }];\n`
      });

      // 1. Clean dual-engine domain (must report zero gaps even with secondary OB capability token/interface, private/protected/static helpers, local const indexes, template string literals & OB-only tests)
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/repo.type.ts',
        content: `export type CleanSubMode = 'a' | 'b';
export type CleanTemplateMode = \`\${CleanSubMode}\`;
export type CleanRepository = {
  findById: (id: string) => Promise<string | null>;
};
export type CleanObCapability = {
  lockRow: () => Promise<void>;
};
export const LITERAL_TEXT = '@ob-pending inside string literal must not match';
export const TEMPLATE_TEXT = \`prefix @ob-pending \${'mid'} // @ob-pending inside template tail\`;
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/repo.ts',
        content: `export type CleanCapBinding = { readonly lock: CleanObCapability | undefined };
export const CleanRepoToken = defineRepoToken<CleanRepository>('CleanRepository', {
  mongo: (r) => new MongoCleanRepository(r),
  oceanbase: (r) => new OceanBaseCleanRepository(r)
});
export const CleanCapToken = defineRepoToken<CleanCapBinding>('CleanCap', {
  mongo: () => ({ lock: undefined }),
  oceanbase: (r) => ({ lock: new OceanBaseCleanRepository(r) })
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/mongo/schema.ts',
        content: `const CLEAN_INDEXES = [
  { key: { expireAt: 1 }, options: { expireAfterSeconds: 0 } }
] as const;
export const cleanCol = defineMongoCollection({
  name: 'clean_items',
  indexes: CLEAN_INDEXES
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/mongo/repo.ts',
        content: `export class MongoCleanRepository implements CleanRepository {
  async findById(id: string) { return id; }
}
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/oceanbase/table.ts',
        content: `export const CLEAN_DDL = \`CREATE TABLE IF NOT EXISTS \\\`clean_items\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'cleanDomain/oceanbase/repo.ts',
        content: `export class OceanBaseCleanRepository implements CleanRepository, CleanObCapability {
  static helperStatic() { return 1; }
  private helperPrivate() { return 2; }
  protected helperProtected() { return 3; }
  async findById(id: string) { return id; }
  async lockRow() {}
}
`
      });
      // OB-only contract tests (skipping mongo, running on oceanbase) and conditional non-OB-skip guards MUST produce zero skippedObContractTests
      writeFixtureFile({
        root: testsRoot,
        relPath: 'cleanDomain/repo.contract.test.ts',
        content: `describe.skipIf(backend.dialect === 'mongo')('OB only suite via skipIf mongo', () => {});
it.skipIf(backend.dialect !== 'oceanbase')('OB only case via skipIf !== ob', () => {});
it.runIf(backend.dialect === 'oceanbase')('OB only case via runIf ob', () => {});
it.runIf(backend.dialect !== 'mongo')('OB only case via runIf !== mongo', () => {});
(backend.dialect === 'oceanbase' ? it : it.skip)('OB only ternary true', () => {});
(backend.dialect === 'mongo' ? it.skip : it)('OB only ternary false', () => {});
it.skipIf(isCi && backend.dialect === 'oceanbase')('unknown compound guard', () => {});
it.skipIf(isCi && backend.dialect === 'mongo')('mongo-only compound skip', () => {});
`
      });

      // 2. Type 1 pending table repo + missing TTL entry
      writeFixtureFile({
        root: reposRoot,
        relPath: 'newTable/repo.type.ts',
        content: `export type NewTableRepository = { save: () => Promise<void>; };\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'newTable/repo.ts',
        content: `export const NewTableRepoToken = defineRepoToken<NewTableRepository>('NewTableRepository', {
  mongo: (r) => new MongoNewTableRepository(r)
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'newTable/mongo/schema.ts',
        content: `export const NewTableName = 'new_tables' as const;
export const newTableCol = defineMongoCollection({
  name: NewTableName as string,
  indexes: [{ key: { expireAt: 1 }, options: { expireAfterSeconds: 86400 } }]
});
`
      });

      // 2b. Unresolvable dynamic collection name with TTL must surface explicitly rather than silently skipping
      writeFixtureFile({
        root: reposRoot,
        relPath: 'dynamicTtl/repo.type.ts',
        content: `export type DynamicTtlRepository = { save: () => Promise<void>; };\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'dynamicTtl/repo.ts',
        content: `export const DynamicTtlToken = defineRepoToken<DynamicTtlRepository>('DynamicTtlRepository', {
  mongo: (r) => new MongoDynamicTtlRepository(r)
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'dynamicTtl/mongo/schema.ts',
        content: `export const dynCol = defineMongoCollection({
  name: getDynamicName(),
  indexes: [{ key: { expireAt: 1 }, options: { expireAfterSeconds: 60 } }]
});
`
      });

      // 3. Type 1 pending CQRS read view
      writeFixtureFile({
        root: reposRoot,
        relPath: 'newView/repo.type.ts',
        content: `export type NewViewRepository = { list: () => Promise<void>; };\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'newView/repo.ts',
        content: `export const NewViewRepoToken = defineRepoToken<NewViewRepository>('NewViewRepository', {
  mongo: (r) => new MongoNewViewRepository(r)
});
`
      });

      // 4. Drifted dual-engine domain (NO explicit implements — tests extends MongoRepositoryBase / OceanBaseRepositoryBase fallback!)
      writeFixtureFile({
        root: reposRoot,
        relPath: 'driftedDomain/repo.type.ts',
        content: `export type DriftedRepository = {\r\n  /**\r\n   * @ob-pending OB 尚未支持 offset/limit 参数\r\n   */\r\n  findPage: () => Promise<void>;\r\n  newMongoOnlyMethod?: () => Promise<void>;\r\n  oldObFallbackMethod?: () => Promise<void>;\r\n};\r\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'driftedDomain/repo.ts',
        content: `export const DriftedRepoToken = defineRepoToken<DriftedRepository>('DriftedRepository', {
  mongo: (r) => new MongoDriftedRepository(r),
  oceanbase: (r) => new OceanBaseDriftedRepository(r)
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'driftedDomain/mongo/repo.ts',
        content: `export class MongoDriftedRepository extends MongoRepositoryBase {
  async findPage() {}
  async newMongoOnlyMethod() {}
}
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'driftedDomain/oceanbase/table.ts',
        content: `// @ob-pending 补齐 extra_col 列\nexport const DRIFTED_DDL = \`CREATE TABLE IF NOT EXISTS \\\`drifted\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'driftedDomain/oceanbase/repo.ts',
        content: `export class OceanBaseDriftedRepository extends OceanBaseRepositoryBase {
  async findPage() {}
  async oldObFallbackMethod() {}
  async deadRemovedMethod() {}
}
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: '_shared/commonSchema.ts',
        content: `/**\r\n * 共享 Schema\r\n * @ob-pending 共享字段待 OB 补齐\r\n */\r\nexport const sharedField = 1;\r\n`
      });
      writeFixtureFile({
        root: testsRoot,
        relPath: 'topLevel.test.ts',
        content: `// @ob-pending 顶层测试待 OB 解锁\ndescribe('top', () => {});\n`
      });
      writeFixtureFile({
        root: testsRoot,
        relPath: 'driftedDomain/extra.mongo.test.ts',
        content: `describe('mongo only', () => {});\n`
      });
      writeFixtureFile({
        root: testsRoot,
        relPath: 'driftedDomain/repo.contract.test.ts',
        content: `describe.skipIf(backend.dialect !== 'mongo')('pending OB suite', () => {});
it.skipIf(backend.dialect === 'oceanbase')('pending OB via skipIf ob', () => {});
test.runIf(backend.dialect === 'mongo')('pending OB via runIf mongo', () => {});
it.runIf(backend.dialect !== 'oceanbase')('pending OB via runIf !== ob', () => {});
(backend.dialect === 'mongo' ? it : it.skip)('pending OB single case', () => {});
(backend.dialect === 'oceanbase' ? it.skip : it)('pending OB ternary true skip', () => {});
(backend.dialect === 'mongo' ? it.concurrent : it.concurrent.skip)('pending OB chained skip', () => {});
`
      });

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
            kind: 'skipIf',
            title: 'pending OB via skipIf ob'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 3,
            kind: 'runIf',
            title: 'pending OB via runIf mongo'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 4,
            kind: 'runIf',
            title: 'pending OB via runIf !== ob'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 5,
            kind: 'conditional_skip',
            title: 'pending OB single case'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 6,
            kind: 'conditional_skip',
            title: 'pending OB ternary true skip'
          },
          {
            file: 'tests/driftedDomain/repo.contract.test.ts',
            line: 7,
            kind: 'conditional_skip',
            title: 'pending OB chained skip'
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

      expect(report.unresolved).toContainEqual({
        domain: 'dynamicTtl',
        reason: '<unresolved:dynamicTtl>'
      });
      expect(report.gapIds).toContain('core:driftedDomain:method:newMongoOnlyMethod');
      expect(report.gapIds).not.toContain('core:dynamicTtl:ttl:%3Cunresolved%3AdynamicTtl%3E');
      const formatted = formatOceanBaseGapReport({
        hasGaps: true,
        scopes: [report],
        requestedScopes: ['core'],
        skippedScopes: [],
        complete: false
      });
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

  it('extracts @ob-pending comments after template literal types and expressions without duplication or false string matches', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-ob-tpl-comment-'));
    try {
      const reposRoot = path.join(tmpRoot, 'repos');
      writeFixtureFile({
        root: reposRoot,
        relPath: 'usageLike/repo.type.ts',
        content: `export enum UsageSubModeEnum {
  standard = 'standard'
}
export type UsageSource = \`\${UsageSubModeEnum}\`;
export const RUNTIME_TEMPLATE = \`prefix_\${UsageSubModeEnum.standard}_// @ob-pending fake inside template\`;

// @ob-pending 模板字面量类型后的单行注释必须被扫描到
export type UsageLikeRepository = {
  /**
   * @ob-pending 模板字面量之后的 JSDoc 注释也必须被扫描到
   */
  list: () => Promise<void>;
};

export const exprComment = \`a_\${/* @ob-pending 模板插值内的真实注释 */ 1}_b\`;
// @ob-pending EOF 尾注释
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'usageLike/repo.ts',
        content: `export const UsageLikeRepoToken = defineRepoToken<UsageLikeRepository>('UsageLikeRepository', {
  mongo: (r) => new MongoUsageLikeRepository(r),
  oceanbase: (r) => new OceanBaseUsageLikeRepository(r)
});
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'usageLike/mongo/repo.ts',
        content: `export class MongoUsageLikeRepository implements UsageLikeRepository {
  async list() {}
}
`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'usageLike/oceanbase/table.ts',
        content: `export const DDL = \`CREATE TABLE IF NOT EXISTS \\\`usage_like\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
      });
      writeFixtureFile({
        root: reposRoot,
        relPath: 'usageLike/oceanbase/repo.ts',
        content: `export class OceanBaseUsageLikeRepository implements UsageLikeRepository {
  async list() {}
}
`
      });

      const report = inspectOceanBaseScopeGaps({
        scope: 'core',
        repoRoot: tmpRoot,
        reposRoot
      });

      expect(report.domains).toHaveLength(1);
      expect(report.domains[0]?.obPendingAnnotations).toEqual([
        {
          file: 'repos/usageLike/repo.type.ts',
          line: 7,
          summary: '模板字面量类型后的单行注释必须被扫描到'
        },
        {
          file: 'repos/usageLike/repo.type.ts',
          line: 10,
          summary: '模板字面量之后的 JSDoc 注释也必须被扫描到'
        },
        {
          file: 'repos/usageLike/repo.type.ts',
          line: 15,
          summary: '模板插值内的真实注释'
        },
        {
          file: 'repos/usageLike/repo.type.ts',
          line: 16,
          summary: 'EOF 尾注释'
        }
      ]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('resolves static local const / shorthand / spread / freeze TTL index declarations and flags unresolvable index expressions', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-ob-ttl-ast-'));
    try {
      const reposRoot = path.join(tmpRoot, 'repos');
      const ttlRegistryPath = path.join(tmpRoot, 'ttl-registry.ts');
      writeFixtureFile({
        root: tmpRoot,
        relPath: 'ttl-registry.ts',
        content: `export const ttl = [];\n`
      });

      const writeDomain = ({ domain, schemaSource }: { domain: string; schemaSource: string }) => {
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/repo.type.ts`,
          content: `export type R = { ping: () => Promise<void>; };\n`
        });
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/repo.ts`,
          content: `export const T = defineRepoToken<R>('R', { mongo: (r) => new M(r), oceanbase: (r) => new O(r) });\n`
        });
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/mongo/schema.ts`,
          content: schemaSource
        });
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/mongo/repo.ts`,
          content: `export class M implements R { async ping() {} }\n`
        });
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/oceanbase/table.ts`,
          content: `export const DDL = \`CREATE TABLE IF NOT EXISTS \\\`${domain}\\\` (\\\`_id\\\` VARCHAR(24) NOT NULL, PRIMARY KEY (\\\`_id\\\`)) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;\`;\n`
        });
        writeFixtureFile({
          root: reposRoot,
          relPath: `${domain}/oceanbase/repo.ts`,
          content: `export class O implements R { async ping() {} }\n`
        });
      };

      // Local const indexes array with TTL (must match inline behavior!)
      writeDomain({
        domain: 'constTtl',
        schemaSource: `const ITEMS_INDEXES = [
  { key: { teamId: 1 } },
  { key: { expireAt: 1 }, options: { expireAfterSeconds: 0 } }
];
export const col = defineMongoCollection({ name: 'const_items', indexes: ITEMS_INDEXES });
`
      });

      // Shorthand + spread + Object.freeze + options const ref
      writeDomain({
        domain: 'spreadTtl',
        schemaSource: `const BASE = [{ key: { teamId: 1 } }];
const TTL_OPTS = { expireAfterSeconds: 3600 };
const TTL_INDEX = { key: { expireAt: 1 }, options: TTL_OPTS };
const indexes = Object.freeze([...BASE, TTL_INDEX]);
const name = 'spread_items';
export const col = defineMongoCollection({ name, indexes });
`
      });

      // Local const indexes array with NO TTL (like datasetCollection/datasetData — must report zero gaps!)
      writeDomain({
        domain: 'constNoTtl',
        schemaSource: `const STATIC_INDEXES = [{ key: { teamId: 1 } }];
export const col = defineMongoCollection({ name: 'no_ttl_items', indexes: STATIC_INDEXES });
`
      });

      // External unresolvable indexes reference must surface explicit <unresolved-ttl:...>
      writeDomain({
        domain: 'externalIndexes',
        schemaSource: `import { EXTERNAL_INDEXES } from './shared';
export const col = defineMongoCollection({ name: 'ext_items', indexes: EXTERNAL_INDEXES });
`
      });

      // Mutable let indexes must fail closed as <unresolved-ttl:...>
      writeDomain({
        domain: 'mutableIndexes',
        schemaSource: `let indexes = [{ key: { teamId: 1 } }];
export const col = defineMongoCollection({ name: 'mut_items', indexes });
`
      });

      // Unresolvable external resolveDynamicIndexes helper reference must fail closed as <unresolved-ttl:...>
      writeDomain({
        domain: 'externalDynamic',
        schemaSource: `import { buildDynamicIndexes } from './shared';
export const col = defineMongoCollection({ name: 'dyn_ext_items', indexes: [], resolveDynamicIndexes: buildDynamicIndexes });
`
      });

      // Dynamic callback returning inline TTL array
      writeDomain({
        domain: 'dynamicInlineTtl',
        schemaSource: `export const col = defineMongoCollection({
  name: 'dyn_inline_items',
  indexes: [],
  resolveDynamicIndexes: () => [{ key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }]
});
`
      });

      // Dynamic callback returning local const TTL array (concise arrow & conditional branch)
      writeDomain({
        domain: 'dynamicConstTtl',
        schemaSource: `const TTL = [{ key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }];
export const col = defineMongoCollection({
  name: 'dyn_const_items',
  indexes: [],
  resolveDynamicIndexes: () => TTL
});
`
      });

      writeDomain({
        domain: 'dynamicBranchTtl',
        schemaSource: `const TTL = [{ key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }];
export const col = defineMongoCollection({
  name: 'dyn_branch_items',
  indexes: [],
  resolveDynamicIndexes: () => {
    const enabled = Boolean(process.env.ENABLE_TTL);
    return enabled ? TTL : [];
  }
});
`
      });

      // Dynamic callback invoking local helper returning TTL
      writeDomain({
        domain: 'dynamicLocalCallTtl',
        schemaSource: `const TTL = [{ key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } }];
function buildLocalIndexes() {
  return TTL;
}
export const col = defineMongoCollection({
  name: 'dyn_local_call_items',
  indexes: [],
  resolveDynamicIndexes: () => buildLocalIndexes()
});
`
      });

      // Dynamic callback invoking external helper must fail closed as <unresolved-ttl:...>
      writeDomain({
        domain: 'dynamicExternalCall',
        schemaSource: `import { buildIndexes } from './shared';
export const col = defineMongoCollection({
  name: 'dyn_ext_call_items',
  indexes: [],
  resolveDynamicIndexes: () => buildIndexes()
});
`
      });

      // Dynamic callback mutating local array via push must fail closed as <unresolved-ttl:...>
      writeDomain({
        domain: 'dynamicMutatedList',
        schemaSource: `export const col = defineMongoCollection({
  name: 'dyn_mut_items',
  indexes: [],
  resolveDynamicIndexes: () => {
    const list: unknown[] = [];
    if (process.env.ENABLE_TTL) {
      list.push({ key: { expiresAt: 1 }, options: { expireAfterSeconds: 0 } });
    }
    return list;
  }
});
`
      });

      // Dynamic callback returning non-TTL static/conditional indexes (like datasetData — must report zero gaps!)
      writeDomain({
        domain: 'dynamicNoTtl',
        schemaSource: `const EXTRA = [{ key: { teamId: 1 } }];
export const col = defineMongoCollection({
  name: 'dyn_no_ttl_items',
  indexes: [],
  resolveDynamicIndexes: () => {
    const enabled = Boolean(process.env.ENABLE_EXTRA);
    return enabled ? EXTRA : [];
  }
});
`
      });

      const report = inspectOceanBaseScopeGaps({
        scope: 'core',
        repoRoot: tmpRoot,
        reposRoot,
        ttlRegistryPath
      });

      const byDomain = new Map(report.domains.map((d) => [d.domain, d.missingTtlCollections]));
      expect(byDomain.get('constTtl')).toEqual(['const_items']);
      expect(byDomain.get('spreadTtl')).toEqual(['spread_items']);
      expect(byDomain.has('constNoTtl')).toBe(false);
      expect(byDomain.get('externalIndexes')).toEqual(['<unresolved-ttl:ext_items>']);
      expect(byDomain.get('mutableIndexes')).toEqual(['<unresolved-ttl:mut_items>']);
      expect(byDomain.get('externalDynamic')).toEqual(['<unresolved-ttl:dyn_ext_items>']);
      expect(byDomain.get('dynamicInlineTtl')).toEqual(['dyn_inline_items']);
      expect(byDomain.get('dynamicConstTtl')).toEqual(['dyn_const_items']);
      expect(byDomain.get('dynamicBranchTtl')).toEqual(['dyn_branch_items']);
      expect(byDomain.get('dynamicLocalCallTtl')).toEqual(['dyn_local_call_items']);
      expect(byDomain.get('dynamicExternalCall')).toEqual(['<unresolved-ttl:dyn_ext_call_items>']);
      expect(byDomain.get('dynamicMutatedList')).toEqual(['<unresolved-ttl:dyn_mut_items>']);
      expect(byDomain.has('dynamicNoTtl')).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('distinguishes missing scopes and unresolved contracts from a clean scan', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fastgpt-ob-protocol-'));
    const root = path.join(repoRoot, 'packages/dal/db/repos/sample');
    const write = (relPath: string, content: string) =>
      writeFixtureFile({ root, relPath, content });
    const scan = () => inspectWorkspaceOceanBaseGaps({ repoRoot, scopes: ['core'] });
    try {
      write('repo.ts', "defineRepoToken<Repo>('Repo', {mongo: makeMongo, oceanbase: makeOb});");
      write('mongo/repo.ts', 'class MongoRepo implements Repo { save() {} }');
      write('mongo/schema.ts', 'export const schema = {};');
      write('oceanbase/repo.ts', 'class ObRepo implements Repo { save() {} }');
      write('oceanbase/table.ts', 'export const ddl = "";');
      write('repo.type.ts', 'export type Repo = { save(): void };');
      expect(scan()).toMatchObject({ complete: true, hasGaps: false, requestedScopes: ['core'] });
      const partial = inspectWorkspaceOceanBaseGaps({ repoRoot, scopes: ['core', 'pro'] });
      expect(partial).toMatchObject({
        complete: false,
        skippedScopes: [{ scope: 'pro', reason: 'missing-repos' }],
        scopes: [{ scope: 'core' }]
      });
      expect(formatOceanBaseGapReport(partial)).toContain('pro: missing-repos');

      write(
        'repo.type.ts',
        "import type { Shared } from '../_shared/types'; export type Repo = Shared & { local?: () => void };"
      );
      const unresolved = scan();
      expect(unresolved.complete).toBe(false);
      expect(unresolved.scopes[0]?.unresolved).toContainEqual({
        domain: 'sample',
        reason: 'contract:Shared'
      });
      expect(unresolved.scopes[0]?.gapIds).toEqual([]);
      expect(formatOceanBaseGapReport(unresolved)).toContain('contract:Shared');

      write('oceanbase/repo.ts', 'class ObRepo implements Repo {}');
      const marked = '/** @ob-pending [save.limit] support limit */';
      write('repo.type.ts', marked + '\nexport type Repo = { save?(): void };');
      const ids = scan().scopes[0]?.gapIds;
      expect(ids).toEqual(['core:sample:method:save', 'core:sample:pending:save.limit']);
      write(
        'repo.type.ts',
        '\n' +
          marked.replace('support limit', 'changed description') +
          '\nexport type Repo = { save?(): void };'
      );
      expect(scan().scopes[0]?.gapIds).toEqual(ids);
      write(
        'repo.ts',
        "defineRepoToken<Repo>('Repo', {mongo: makeMongo, oceanbase: makeOb}); defineRepoToken<Other & Extra>('Other', providers);"
      );
      expect(scan().scopes[0]?.unresolved).toContainEqual({
        domain: 'sample',
        reason: 'contract:token'
      });
      write('repo.ts', "defineRepoToken<Repo>('Repo', {mongo: makeMongo, oceanbase: makeOb});");
      write('mongo/repo.ts', 'export const mongo = makeRepo();');
      expect(scan().complete).toBe(false);
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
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

    const sub = await runFormalInspectCliSubprocess({ args: ['--gaps', '--json'] });
    expect(sub.code, sub.stderr).toBe(0);
    expect(sub.stderr).toBe('');
    const parsed = z
      .object({
        hasGaps: z.boolean(),
        complete: z.boolean(),
        requestedScopes: z.array(z.string()),
        skippedScopes: z.array(z.object({ scope: z.string(), reason: z.string() })),
        scopes: z.array(
          z.object({
            scope: z.string(),
            totalRepos: z.number(),
            gapIds: z.array(z.string()),
            unresolved: z.array(z.object({ domain: z.string(), reason: z.string() }))
          })
        )
      })
      .parse(JSON.parse(sub.stdout) as unknown);
    expect(parsed.scopes.some((s) => s.scope === 'core' && s.totalRepos > 0)).toBe(true);
  }, 30_000);
});
