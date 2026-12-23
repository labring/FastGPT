import { Schema, Types } from 'mongoose';
import { sql, type Kysely } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  SYSTEM_INSTANCE_CONFIG_SCOPES,
  type SystemInstanceConfigScopeKey
} from '@fastgpt/global/common/system/config/schema';
import { createEntityId, isValidEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbTransactionConflictError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  assertOceanBaseExplainEntries,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { getOceanBaseExecutor, sqlOceanBaseJsonLiteral } from '../../../../db/oceanbase/base';
import { ZodError } from 'zod';
import { OceanBaseSystemInstanceConfigRepository } from '../../../../db/repos/systemInstanceConfig/oceanbase/repo';
import { SystemInstanceConfigRepoToken } from '@fastgpt/dal/db/repos/systemInstanceConfig/repo';
import {
  CreateSystemInstanceConfigWriteSchema,
  SYSTEM_INSTANCE_ID_DOC_ID,
  SYSTEM_LICENSE_DOC_ID,
  SystemInstanceConfigDomainReadSchema,
  SystemInstanceConfigRawDocReadSchema
} from '@fastgpt/dal/db/repos/systemInstanceConfig/repo.type';
import { SystemModerationPluginRepoToken } from '@fastgpt/dal/db/repos/systemModerationPlugin/repo';
import { systemModerationPluginMongoCollection } from '../../../../db/repos/systemModerationPlugin/mongo/schema';
import {
  SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL,
  SystemModerationPluginTableName
} from '../../../../db/repos/systemModerationPlugin/oceanbase/table';
import {
  SystemInstanceConfigCollectionName,
  systemInstanceConfigMongoCollection
} from '../../../../db/repos/systemInstanceConfig/mongo/schema';
import {
  SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL,
  SystemInstanceConfigTableName,
  type SystemInstanceConfigDatabase
} from '../../../../db/repos/systemInstanceConfig/oceanbase/table';

type RawInstanceConfigFixture = {
  _id: Types.ObjectId | string;
  domain?: string | null;
  schemaVersion?: number | null;
  revision?: number | null;
  overrides?: unknown;
  explicitDefaultPaths?: unknown;
  updatedBy?: unknown;
  createdAt?: Date | null;
  updatedAt?: Date | null;
};

const insertRawInstanceConfigRow = async (
  ctx: ContractBackendContext,
  doc: RawInstanceConfigFixture
): Promise<void> => {
  if (ctx.dialect === 'mongo') {
    await ctx.insertRawRow({
      table: SystemInstanceConfigCollectionName,
      row: doc
    });
    return;
  }

  const physicalId =
    doc._id instanceof Types.ObjectId
      ? doc._id.toHexString()
      : isValidEntityId(doc._id)
        ? doc._id.toLowerCase()
        : createEntityId();
  const legacyId = typeof doc._id === 'string' && !isValidEntityId(doc._id) ? doc._id : undefined;

  await ctx.insertRawRow({
    table: SystemInstanceConfigTableName,
    row: {
      _id: physicalId,
      ...(legacyId !== undefined ? { legacy_id: legacyId } : {}),
      ...(doc.domain !== undefined ? { domain: doc.domain } : {}),
      ...(doc.schemaVersion !== undefined ? { schema_version: doc.schemaVersion } : {}),
      ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
      ...(doc.overrides !== undefined
        ? {
            overrides:
              doc.overrides === null
                ? sqlOceanBaseJsonLiteral('null')
                : JSON.stringify(doc.overrides)
          }
        : {}),
      ...(doc.explicitDefaultPaths !== undefined
        ? {
            explicit_default_paths:
              doc.explicitDefaultPaths === null
                ? sqlOceanBaseJsonLiteral('null')
                : JSON.stringify(doc.explicitDefaultPaths)
          }
        : {}),
      ...(doc.updatedBy !== undefined
        ? {
            updated_by:
              doc.updatedBy === null
                ? sqlOceanBaseJsonLiteral('null')
                : JSON.stringify(doc.updatedBy)
          }
        : {}),
      ...(doc.createdAt !== undefined ? { created_at: doc.createdAt } : {}),
      ...(doc.updatedAt !== undefined ? { updated_at: doc.updatedAt } : {})
    }
  });
};

describe('SystemInstanceConfigRepository OceanBase DDL, schema purity & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves physical collection options, immutable domain, integer validators, and normalization schemas', () => {
    const schema = systemInstanceConfigMongoCollection.schema;
    expect(systemInstanceConfigMongoCollection.name).toBe('system_instance_configs');
    expect(schema.path('domain')?.options.immutable).toBe(true);
    expect(schema.path('schemaVersion')?.options.validate).toBe(Number.isInteger);
    expect(schema.path('revision')?.options.validate).toBe(Number.isInteger);
    expect(schema.get('timestamps')).toBe(true);
    expect(schema.get('minimize')).toBe(false);
    expect(schema.get('strict')).toBe('throw');
    expect(schema.get('versionKey')).toBe(false);
    expect(schema.get('read')).toBe('primary');
    expect(schema.get('writeConcern')).toEqual({ w: 'majority' });

    const oid = new Types.ObjectId();
    expect(
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'site',
        schemaVersion: null,
        revision: null,
        overrides: undefined,
        explicitDefaultPaths: null,
        updatedBy: null
      })
    ).toEqual({
      _id: oid.toHexString(),
      domain: 'site',
      schemaVersion: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
      revision: 0,
      overrides: {},
      explicitDefaultPaths: [],
      updatedBy: undefined,
      createdAt: undefined,
      updatedAt: undefined
    });
    expect(
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'security',
        overrides: null
      }).overrides
    ).toBeNull();
    expect(
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'security',
        overrides: 'corrupted-scalar',
        explicitDefaultPaths: 'legacy-string'
      })
    ).toMatchObject({
      overrides: 'corrupted-scalar',
      explicitDefaultPaths: []
    });
    expect(
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'site',
        explicitDefaultPaths: ['site.name', 123, null, 'site.favicon']
      }).explicitDefaultPaths
    ).toEqual(['site.name', 'site.favicon']);
    expect(() =>
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'site',
        revision: -1,
        explicitDefaultPaths: 'legacy-string'
      })
    ).toThrow(ZodError);

    // 原始文档读取保留缺失 revision、早期域名字符串主键以及待迁移诊断字段
    const parsedRaw = SystemInstanceConfigRawDocReadSchema.parse({
      _id: 'security',
      overrides: null,
      explicitDefaultPaths: 'invalid-metadata'
    });
    expect(parsedRaw).toMatchObject({
      _id: 'security',
      overrides: null,
      explicitDefaultPaths: 'invalid-metadata'
    });
    expect(parsedRaw.domain).toBeUndefined();
    expect(parsedRaw.revision).toBeUndefined();

    // 读路径容忍未来版本写入的未知 actor（降级为 unknown），写契约与 Mongo 枚举仍强校验合法来源。
    expect(
      SystemInstanceConfigDomainReadSchema.parse({
        _id: oid,
        domain: 'site',
        overrides: { name: 'Future Site' },
        updatedBy: {
          actor: 'future_actor',
          userId: 'u-future',
          username: 'future-bot',
          extraMeta: 'ignored'
        }
      })
    ).toMatchObject({
      domain: 'site',
      overrides: { name: 'Future Site' },
      updatedBy: { actor: 'unknown', userId: 'u-future', username: 'future-bot' }
    });
    for (const badActor of ['future_actor', 'unknown']) {
      expect(
        CreateSystemInstanceConfigWriteSchema.safeParse({
          domain: 'site',
          overrides: {},
          updatedBy: { actor: badActor }
        }).success
      ).toBe(false);
    }
    expect(schema.path('updatedBy.actor')?.options.enum).toEqual(['admin', 'migration', 'system']);
  });

  it('declares native OceanBase utf8mb4_bin DDL with non-null generated unique key and fg_ index naming', () => {
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `system_instance_configs`'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain('`legacy_id` VARCHAR(255) NULL');
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      '`legacy_id_uniq_key` VARBINARY(1020) GENERATED ALWAYS AS (CAST(COALESCE(`legacy_id`, `_id`) AS BINARY)) STORED NOT NULL'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      "`domain_uniq_key` VARBINARY(256) GENERATED ALWAYS AS (CAST(COALESCE(`domain`, '') AS BINARY)) STORED NOT NULL"
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_sys_cfg_domain_uniq` (`domain_uniq_key`)'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_sys_cfg_legacy_uniq` (`legacy_id_uniq_key`)'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).not.toContain(
      'KEY `fg_sys_cfg_domain` (`domain`)'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('compiles OceanBase Kysely queries and degrades unknown actor without live DB', async () => {
    const id = new Types.ObjectId().toHexString();
    const now = new Date('2026-10-01T10:00:00.000Z');
    const mock = createMockOceanBaseKysely(async () => ({
      rows: [
        {
          _id: id,
          domain: 'site',
          schema_version: 1,
          revision: 3,
          overrides: { name: 'Site' },
          overrides_json_type: 'OBJECT',
          explicit_default_paths: ['name'],
          explicit_default_paths_json_type: 'ARRAY',
          updated_by: { actor: 'future_actor', username: 'bot' },
          updated_by_json_type: 'OBJECT',
          created_at: now,
          updated_at: now
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => mock.db
    });

    const repo = injectRepo(SystemInstanceConfigRepoToken);
    const found = await repo.findByDomain({ domain: 'site' });
    expect(found).toEqual({
      _id: id,
      domain: 'site',
      schemaVersion: 1,
      revision: 3,
      overrides: { name: 'Site' },
      explicitDefaultPaths: ['name'],
      updatedBy: { actor: 'unknown', username: 'bot' },
      createdAt: now,
      updatedAt: now
    });
  });
});

describe('SystemInstanceConfigRepository dual-engine contract suite', () => {
  const contractBackends = createContractBackends({
    mongoCollections: [systemInstanceConfigMongoCollection, systemModerationPluginMongoCollection],
    oceanBaseTables: [SystemInstanceConfigTableName, SystemModerationPluginTableName],
    oceanBaseDdls: [SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL, SYSTEM_MODERATION_PLUGIN_OCEANBASE_DDL]
  });

  for (const backend of contractBackends) {
    describe(`${backend.name} backend`, () => {
      let ctx: ContractBackendContext;

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it('supports CRUD, optimistic revision CAS, domain unique conflicts, and bulk empty initialization', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);

        const created = await repo.createDomainConfig({
          data: {
            domain: 'site',
            revision: 1,
            overrides: { name: 'FastGPT' },
            explicitDefaultPaths: ['publicUrl'],
            updatedBy: { actor: 'admin', userId: 'u-1', username: 'root' }
          }
        });
        expect(created).toMatchObject({
          domain: 'site',
          revision: 1,
          overrides: { name: 'FastGPT' },
          explicitDefaultPaths: ['publicUrl'],
          updatedBy: { actor: 'admin', userId: 'u-1', username: 'root' }
        });

        await expect(
          repo.createDomainConfig({
            data: { domain: 'site', revision: 1, overrides: {}, explicitDefaultPaths: [] }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 乐观锁 CAS 成功递增 revision，过期 revision 拒绝写回返回 null
        const casUpdated = await repo.updateDomainByRevisionCas({
          data: {
            domain: 'site',
            expectedRevision: 1,
            overrides: { name: 'FastGPT Updated' },
            explicitDefaultPaths: [],
            updatedBy: { actor: 'admin' }
          }
        });
        expect(casUpdated?.revision).toBe(2);
        expect(casUpdated?.overrides).toEqual({ name: 'FastGPT Updated' });

        const staleCas = await repo.updateDomainByRevisionCas({
          data: {
            domain: 'site',
            expectedRevision: 1,
            overrides: { name: 'Stale' },
            explicitDefaultPaths: []
          }
        });
        expect(staleCas).toBeNull();
        expect((await repo.findByDomain({ domain: 'site' }))?.overrides).toEqual({
          name: 'FastGPT Updated'
        });

        // 批量初始化判空：已存在 site 时返回空数组
        const skippedInit = await runInTransaction(
          (tx) =>
            repo.initializeAllDomainsIfEmpty({
              documents: SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => ({
                domain,
                revision: 1,
                overrides: {},
                explicitDefaultPaths: []
              })),
              totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length,
              tx
            }),
          { repos: [SystemInstanceConfigRepoToken] }
        );
        expect(skippedInit.createdDomains).toEqual([]);
      });

      it('keeps omitted optional fields null while preserving explicit revision 0 on initializeAllDomainsIfEmpty', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);
        const explicitCreatedAt = new Date('2026-10-01T10:00:00.000Z');
        const explicitUpdatedAt = new Date('2026-10-01T10:05:00.000Z');

        const initialized = await repo.initializeAllDomainsIfEmpty({
          documents: [
            {
              domain: 'providers',
              overrides: { k: 1 },
              explicitDefaultPaths: []
            },
            {
              domain: 'site',
              revision: 0,
              schemaVersion: 7,
              overrides: { k: 1 },
              explicitDefaultPaths: [],
              createdAt: explicitCreatedAt,
              updatedAt: explicitUpdatedAt
            }
          ],
          totalDomainCount: 2
        });

        expect(initialized.createdDomains).toEqual(['providers', 'site']);

        const rawOmitted = await repo.findRawByDomain({ domain: 'providers' });
        expect(rawOmitted).toMatchObject({
          domain: 'providers',
          overrides: { k: 1 }
        });
        expect(rawOmitted?.revision).toBeUndefined();
        expect(rawOmitted?.schemaVersion).toBeUndefined();
        expect(rawOmitted?.createdAt).toBeUndefined();
        expect(rawOmitted?.updatedAt).toBeUndefined();

        const rawExplicit = await repo.findRawByDomain({ domain: 'site' });
        expect(rawExplicit?.revision).toBe(0);
        expect(rawExplicit?.schemaVersion).toBe(7);
        expect(rawExplicit?.createdAt).toEqual(explicitCreatedAt);
        expect(rawExplicit?.updatedAt).toEqual(explicitUpdatedAt);

        expect(await repo.findByDomain({ domain: 'providers' })).toMatchObject({
          domain: 'providers',
          revision: 0,
          schemaVersion: 1,
          overrides: { k: 1 }
        });
        expect(await repo.findByDomain({ domain: 'site' })).toMatchObject({
          domain: 'site',
          revision: 0,
          schemaVersion: 7,
          overrides: { k: 1 }
        });

        const omittedCas = await repo.updateDomainByRevisionCas({
          data: {
            domain: 'providers',
            expectedRevision: 0,
            overrides: { k: 2 },
            explicitDefaultPaths: []
          }
        });
        expect(omittedCas).toBeNull();
        expect(await repo.findByDomain({ domain: 'providers' })).toMatchObject({
          revision: 0,
          overrides: { k: 1 }
        });

        const explicitCas = await repo.updateDomainByRevisionCas({
          data: {
            domain: 'site',
            expectedRevision: 0,
            overrides: { k: 2 },
            explicitDefaultPaths: []
          }
        });
        expect(explicitCas?.revision).toBe(1);
        expect(explicitCas?.overrides).toEqual({ k: 2 });
        expect(await repo.findByDomain({ domain: 'site' })).toMatchObject({
          revision: 1,
          overrides: { k: 2 }
        });
      });

      it('reads legacy raw string-_id / missing-revision documents and enforces DbRecordCorruptedError on invalid domain rows', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);

        await insertRawInstanceConfigRow(ctx, {
          _id: 'security',
          overrides: { fileUrlWhitelist: ['a.test'] },
          explicitDefaultPaths: 'corrupted-meta'
        });
        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'license',
          overrides: { license: 'legacy-lic' }
        });

        const rawSecurity = await repo.findRawByDomain({
          domain: 'security',
          includeStringIdFallback: true
        });
        expect(rawSecurity).toMatchObject({
          _id: 'security',
          explicitDefaultPaths: 'corrupted-meta'
        });
        expect(rawSecurity?.domain).toBeUndefined();
        expect(rawSecurity?.revision).toBeUndefined();

        // 缺失 revision 的 license 文档精确 CAS 校验
        const rawLic = await repo.findRawByDomain({ domain: 'license' });
        expect(rawLic?.revision).toBeUndefined();
        const licCas = await repo.compareAndSetOverridesByRevision({
          data: {
            id: rawLic!._id,
            domain: 'license',
            matchMissingRevision: true,
            setEntries: { data: { verified: true } }
          }
        });
        expect(licCas.matchedCount).toBe(1);

        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'site',
          revision: 3,
          overrides: { name: 'Legacy Site', favicon: 'https://img.test/avatar/a.png' },
          explicitDefaultPaths: 'legacy-corrupted-string'
        });
        // 历史非数组 explicitDefaultPaths 不得导致权威快照或批量 overrides 读取静默跳过有效 site 文档
        const allScopesWithLegacyMeta = await repo.findAllScopes();
        expect(allScopesWithLegacyMeta.find((doc) => doc.domain === 'site')).toMatchObject({
          domain: 'site',
          revision: 3,
          overrides: { name: 'Legacy Site', favicon: 'https://img.test/avatar/a.png' }
        });
        const siteOverridesList = await repo.findOverridesByDomains({
          domains: ['site', 'auth']
        });
        expect(siteOverridesList).toHaveLength(1);
        expect(siteOverridesList[0]).toMatchObject({
          domain: 'site',
          revision: 3,
          overrides: { name: 'Legacy Site', favicon: 'https://img.test/avatar/a.png' }
        });
        const siteFullDoc = await repo.findByDomain({ domain: 'site' });
        expect(siteFullDoc).toMatchObject({
          domain: 'site',
          revision: 3,
          overrides: { name: 'Legacy Site', favicon: 'https://img.test/avatar/a.png' },
          explicitDefaultPaths: []
        });
        const updatedSite = await repo.updateDomainByRevisionCas({
          data: {
            domain: 'site',
            expectedRevision: 3,
            overrides: { name: 'Updated Site', favicon: 'https://img.test/avatar/a.png' },
            explicitDefaultPaths: siteFullDoc!.explicitDefaultPaths
          }
        });
        expect(updatedSite).toMatchObject({
          domain: 'site',
          revision: 4,
          overrides: { name: 'Updated Site', favicon: 'https://img.test/avatar/a.png' },
          explicitDefaultPaths: []
        });

        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'badScope'
        });
        // 查询条件过滤掉未知 scope，仅返回合法 scope（license, site）
        await expect(repo.findAllScopes()).resolves.toHaveLength(2);

        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'vector',
          revision: -5
        });
        await expect(repo.findByDomain({ domain: 'vector' })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );
        await expect(repo.findAllScopes()).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(
          repo.findOverridesByDomains({ domains: ['site', 'vector'] })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);
        await expect(repo.findScopeVersions()).rejects.toBeInstanceOf(DbRecordCorruptedError);
      });

      it('degrades unknown persisted updatedBy.actor to unknown on findByDomain while keeping writes strict', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);

        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'site',
          schemaVersion: SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
          revision: 5,
          overrides: { name: 'Future Site', publicUrl: 'https://future.example.com' },
          explicitDefaultPaths: [],
          updatedBy: {
            actor: 'future_actor',
            userId: 'u-future',
            username: 'future-bot'
          }
        });

        const doc = await repo.findByDomain({ domain: 'site' });
        expect(doc).toMatchObject({
          domain: 'site',
          revision: 5,
          overrides: { name: 'Future Site', publicUrl: 'https://future.example.com' },
          explicitDefaultPaths: [],
          updatedBy: {
            actor: 'unknown',
            userId: 'u-future',
            username: 'future-bot'
          }
        });

        for (const badActor of ['future_actor', 'unknown']) {
          await expect(
            Reflect.apply(repo.updateDomainByRevisionCas, repo, [
              {
                data: {
                  domain: 'site',
                  expectedRevision: 5,
                  overrides: { name: 'Should Reject' },
                  explicitDefaultPaths: [],
                  updatedBy: { actor: badActor }
                }
              }
            ])
          ).rejects.toBeInstanceOf(ZodError);
        }
      });

      it('commits cross-repo runInTransaction with SystemModerationPluginRepoToken and rolls back atomically', async () => {
        const configRepo = injectRepo(SystemInstanceConfigRepoToken);
        const moderationRepo = injectRepo(SystemModerationPluginRepoToken);

        await runInTransaction(
          async (tx) => {
            await configRepo.upsertDomainOverrides({
              data: {
                domain: 'moderationPolicy',
                mode: 'replace',
                overrides: { enabled: true, activePluginId: 'kw-tx' }
              },
              tx
            });
            await moderationRepo.enableSingle({
              data: { pluginId: 'kw-tx' },
              tx
            });
          },
          { repos: [SystemInstanceConfigRepoToken, SystemModerationPluginRepoToken] }
        );

        expect((await configRepo.findByDomain({ domain: 'moderationPolicy' }))?.overrides).toEqual({
          enabled: true,
          activePluginId: 'kw-tx'
        });
        expect((await moderationRepo.findEnabled())?.pluginId).toBe('kw-tx');

        await expect(
          runInTransaction(
            async (tx) => {
              await configRepo.upsertDomainOverrides({
                data: {
                  domain: 'moderationPolicy',
                  mode: 'replace',
                  overrides: { enabled: false }
                },
                tx
              });
              await moderationRepo.disableAll({ tx });
              throw new Error('abort cross-repo moderation policy tx');
            },
            { repos: [SystemInstanceConfigRepoToken, SystemModerationPluginRepoToken] }
          )
        ).rejects.toThrow('abort cross-repo moderation policy tx');

        expect((await configRepo.findByDomain({ domain: 'moderationPolicy' }))?.overrides).toEqual({
          enabled: true,
          activePluginId: 'kw-tx'
        });
        expect((await moderationRepo.findEnabled())?.pluginId).toBe('kw-tx');
      });

      it('serializes concurrent fixed 24-hex upserts, ensures fixed field once, validates dot-paths, and rejects foreign tx fail-fast', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);

        const [first, second] = await Promise.all([
          repo.upsertDomainOverrides({
            data: {
              fixedId: SYSTEM_LICENSE_DOC_ID,
              domain: 'license',
              mode: 'patch',
              patchEntries: { license: 'lic-a', 'data.plan': 'pro' }
            }
          }),
          repo.upsertDomainOverrides({
            data: {
              fixedId: SYSTEM_LICENSE_DOC_ID,
              domain: 'license',
              mode: 'patch',
              patchEntries: { license: 'lic-b', 'data.plan': 'ent' }
            }
          })
        ]);
        expect(first?._id).toBe(SYSTEM_LICENSE_DOC_ID);
        expect(second?._id).toBe(SYSTEM_LICENSE_DOC_ID);
        expect((await repo.findByDomain({ domain: 'license' }))?.revision).toBe(2);

        // patch + unsetOverrideKeys 嵌套路径合并与删除对称验证
        const unsetRes = await repo.upsertDomainOverrides({
          data: {
            domain: 'license',
            mode: 'patch',
            patchEntries: { 'data.tier': 'gold' },
            unsetOverrideKeys: ['data.plan']
          }
        });
        expect(unsetRes?.revision).toBe(3);
        expect(unsetRes?.overrides).toMatchObject({
          data: { tier: 'gold' }
        });

        // 带显式事务 tx 的并发 upsertDomainOverrides 首建同一 domain 时必须经 DbTransactionConflictError 重试收敛
        const [txFirst, txSecond] = await Promise.all([
          runInTransaction(
            (tx) =>
              repo.upsertDomainOverrides({
                data: {
                  domain: 'moderationPolicy',
                  mode: 'patch',
                  patchEntries: { enabled: true }
                },
                tx
              }),
            { repos: [SystemInstanceConfigRepoToken], maxConflictRetries: 5 }
          ),
          runInTransaction(
            (tx) =>
              repo.upsertDomainOverrides({
                data: {
                  domain: 'moderationPolicy',
                  mode: 'patch',
                  patchEntries: { activePluginId: 'kw-concurrent' }
                },
                tx
              }),
            { repos: [SystemInstanceConfigRepoToken], maxConflictRetries: 5 }
          )
        ]);
        expect(txFirst).not.toBeNull();
        expect(txSecond).not.toBeNull();
        const mergedModeration = await repo.findByDomain({ domain: 'moderationPolicy' });
        expect(mergedModeration?.revision).toBe(2);
        expect(mergedModeration?.overrides).toMatchObject({
          enabled: true,
          activePluginId: 'kw-concurrent'
        });

        const idResults = await Promise.allSettled([
          repo.ensureFixedFieldIfMissing({
            data: {
              id: SYSTEM_INSTANCE_ID_DOC_ID,
              domain: 'instanceId',
              overrideKey: 'instanceId',
              value: 'id-race-1'
            }
          }),
          repo.ensureFixedFieldIfMissing({
            data: {
              id: SYSTEM_INSTANCE_ID_DOC_ID,
              domain: 'instanceId',
              overrideKey: 'instanceId',
              value: 'id-race-2'
            }
          })
        ]);
        const fulfilledIds = idResults.filter((r) => r.status === 'fulfilled');
        const rejectedIds = idResults.filter((r) => r.status === 'rejected');
        expect(fulfilledIds.length).toBeGreaterThanOrEqual(1);
        for (const rej of rejectedIds) {
          expect(rej.reason).toBeInstanceOf(DbUniqueConflictError);
        }
        await expect(
          repo.ensureFixedFieldIfMissing({
            data: {
              id: SYSTEM_INSTANCE_ID_DOC_ID,
              domain: 'instanceId',
              overrideKey: 'instanceId',
              value: 'should-conflict'
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        // 重复初始化在非事务态抛 DbUniqueConflictError，在事务态转抛 DbTransactionConflictError
        await expect(
          repo.initializeAllDomainsIfEmpty({
            documents: [
              { domain: 'auth', revision: 1, overrides: {}, explicitDefaultPaths: [] },
              { domain: 'auth', revision: 1, overrides: {}, explicitDefaultPaths: [] }
            ],
            totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        await expect(
          runInTransaction(
            (tx) =>
              repo.initializeAllDomainsIfEmpty({
                documents: [
                  { domain: 'operations', revision: 1, overrides: {}, explicitDefaultPaths: [] },
                  { domain: 'operations', revision: 1, overrides: {}, explicitDefaultPaths: [] }
                ],
                totalDomainCount: 1,
                tx
              }),
            { dialect: ctx.dialect, maxConflictRetries: 0 }
          )
        ).rejects.toBeInstanceOf(DbTransactionConflictError);

        // 跨方言 foreign tx 在空数组/早退路径也必须第一时间拒绝
        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { engine: 'foreign-mock' }
        });
        const foreignTx = foreignManaged.session;
        try {
          await expect(repo.findByDomain({ domain: 'site', tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(repo.findOverridesByDomains({ domains: [], tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(repo.findScopeVersions({ domains: [], tx: foreignTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.updateDomainByRevisionCas({
              data: {
                id: 'not-24-hex',
                domain: 'site',
                expectedRevision: 1,
                overrides: {},
                explicitDefaultPaths: []
              },
              tx: foreignTx
            })
          ).rejects.toThrow(DbConfigurationError);
        } finally {
          foreignManaged.dispose('aborted');
        }
      });

      it('maps legacy string identities within VARCHAR(24) physical primary keys without truncation', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);

        await insertRawInstanceConfigRow(ctx, {
          _id: 'security',
          domain: 'security',
          schemaVersion: 1,
          revision: 1,
          overrides: { fileUrlWhitelist: ['legacy.test'] },
          explicitDefaultPaths: []
        });

        const rawByDomain = await repo.findRawByDomain({
          domain: 'security',
          includeStringIdFallback: true
        });
        expect(rawByDomain).toMatchObject({ _id: 'security', domain: 'security', revision: 1 });

        const ensured = await repo.ensureFixedFieldIfMissing({
          data: {
            id: 'security',
            domain: 'security',
            overrideKey: 'extraField',
            value: 'v1'
          }
        });
        expect(ensured).toMatchObject({
          _id: 'security',
          revision: 2,
          overrides: { fileUrlWhitelist: ['legacy.test'], extraField: 'v1' }
        });

        const cas = await repo.compareAndSetOverridesByRevision({
          data: {
            id: 'security',
            domain: 'security',
            expectedRevision: 2,
            setEntries: { extraField: 'v2' }
          }
        });
        expect(cas).toEqual({ matchedCount: 1, upsertedCount: 0 });
        expect((await repo.findByDomain({ domain: 'security' }))?._id).toBe('security');
        expect((await repo.findByDomain({ domain: 'security' }))?.overrides).toEqual({
          fileUrlWhitelist: ['legacy.test'],
          extraField: 'v2'
        });

        const longLegacyId = 'legacy-security-identifier-exceeding-24-chars';
        const upserted = await repo.upsertDomainOverrides({
          data: {
            fixedId: longLegacyId,
            domain: 'operations',
            mode: 'patch',
            patchEntries: { activityAd: { id: 'legacy-ad' } },
            upsertIfMissing: true
          }
        });
        expect(upserted).toMatchObject({
          _id: longLegacyId,
          domain: 'operations',
          revision: 1
        });
        expect(
          await repo.findRawByDomain({
            domain: longLegacyId,
            includeStringIdFallback: true
          })
        ).toMatchObject({
          _id: longLegacyId,
          domain: 'operations'
        });

        // includeStringIdFallback 仅回退历史字符串 _id，不得将普通 24-hex 物理主键当作 domain 命中
        const normalDomainRow = await repo.createDomainConfig({
          data: {
            domain: 'license',
            revision: 1,
            overrides: { license: 'normal-24hex' },
            explicitDefaultPaths: []
          }
        });
        expect(normalDomainRow._id).toMatch(/^[0-9a-f]{24}$/);
        expect(
          await repo.findRawByDomain({
            domain: normalDomainRow._id,
            includeStringIdFallback: true
          })
        ).toBeNull();

        if (ctx.dialect === 'oceanbase') {
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<SystemInstanceConfigDatabase>;
          const physicalRow = await obDb
            .selectFrom(SystemInstanceConfigTableName)
            .select(['_id', 'legacy_id', 'domain'])
            .where('legacy_id', '=', longLegacyId)
            .executeTakeFirst();
          expect(physicalRow?._id).toMatch(/^[0-9a-f]{24}$/);
          expect(physicalRow?._id).not.toBe(longLegacyId);
          expect(physicalRow?.legacy_id).toBe(longLegacyId);
        }

        await expect(
          repo.ensureFixedFieldIfMissing({
            data: {
              id: longLegacyId,
              domain: 'operations',
              overrideKey: 'activityAd',
              value: 'should-conflict'
            }
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);
      });

      it('distinguishes missing overrides (SQL NULL) from explicit JSON null across reads and write lock paths', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);
        const expectPathNotViable = async (operation: Promise<unknown>) => {
          if (ctx.dialect === 'oceanbase') {
            await expect(operation).rejects.toBeInstanceOf(DbRecordCorruptedError);
          } else {
            await expect(operation).rejects.toMatchObject({ code: 28 });
          }
        };

        const siteId = new Types.ObjectId();
        const licenseId = new Types.ObjectId();
        const authId = new Types.ObjectId();
        await insertRawInstanceConfigRow(ctx, {
          _id: siteId,
          domain: 'site',
          schemaVersion: 1,
          revision: 1
        });
        await insertRawInstanceConfigRow(ctx, {
          _id: licenseId,
          domain: 'license',
          schemaVersion: 1,
          revision: 1
        });
        await insertRawInstanceConfigRow(ctx, {
          _id: authId,
          domain: 'auth',
          schemaVersion: 1,
          revision: 1
        });
        await insertRawInstanceConfigRow(ctx, {
          _id: new Types.ObjectId(),
          domain: 'security',
          schemaVersion: 1,
          revision: 1,
          overrides: null,
          explicitDefaultPaths: null,
          updatedBy: null
        });

        // SQL NULL（字段缺失）按读契约归为 {}，原始读取保留 undefined
        const site = await repo.findByDomain({ domain: 'site' });
        expect(site).toMatchObject({
          domain: 'site',
          overrides: {},
          explicitDefaultPaths: []
        });
        expect(site?.updatedBy).toBeUndefined();
        expect((await repo.findOverridesByDomain({ domain: 'site' }))?.overrides).toEqual({});
        expect((await repo.findOverridesByDomains({ domains: ['site'] }))[0]?.overrides).toEqual(
          {}
        );
        expect(
          (await repo.findAllScopes()).find((doc) => doc.domain === 'site')?.overrides
        ).toEqual({});
        const siteRaw = await repo.findRawByDomain({ domain: 'site' });
        expect(siteRaw?.overrides).toBeUndefined();
        expect(siteRaw?.explicitDefaultPaths).toBeUndefined();
        expect(siteRaw?.updatedBy).toBeUndefined();

        // JSON null（显式空值）在完整/轻量/原始读取中均保持 null
        const security = await repo.findByDomain({ domain: 'security' });
        expect(security?.overrides).toBeNull();
        expect(security?.explicitDefaultPaths).toEqual([]);
        expect(security?.updatedBy).toBeUndefined();
        expect((await repo.findOverridesByDomain({ domain: 'security' }))?.overrides).toBeNull();
        expect(
          (await repo.findOverridesByDomains({ domains: ['security'] }))[0]?.overrides
        ).toBeNull();
        expect(
          (await repo.findAllScopes()).find((doc) => doc.domain === 'security')?.overrides
        ).toBeNull();
        const securityRaw = await repo.findRawByDomain({ domain: 'security' });
        expect(securityRaw?.overrides).toBeNull();
        expect(securityRaw?.explicitDefaultPaths).toBeNull();
        expect(securityRaw?.updatedBy).toBeNull();

        // 缺失 overrides：patch / fixed-field / CAS 均在锁读后按 {$set} 语义创建对象
        const patchedSite = await repo.upsertDomainOverrides({
          data: {
            domain: 'site',
            mode: 'patch',
            patchEntries: { name: 'Patched Site' }
          }
        });
        expect(patchedSite).toMatchObject({
          domain: 'site',
          revision: 2,
          overrides: { name: 'Patched Site' }
        });
        const ensuredLicense = await repo.ensureFixedFieldIfMissing({
          data: {
            id: licenseId.toHexString(),
            domain: 'license',
            overrideKey: 'license',
            value: 'lic-1'
          }
        });
        expect(ensuredLicense).toMatchObject({
          domain: 'license',
          revision: 2,
          overrides: { license: 'lic-1' }
        });
        const casAuth = await repo.compareAndSetOverridesByRevision({
          data: {
            id: authId.toHexString(),
            domain: 'auth',
            expectedRevision: 1,
            setEntries: { enabled: true }
          }
        });
        expect(casAuth).toEqual({ matchedCount: 1, upsertedCount: 0 });
        expect(await repo.findByDomain({ domain: 'auth' })).toMatchObject({
          revision: 2,
          overrides: { enabled: true }
        });

        // 仅删除路径的两条写路径：缺失 overrides 保持 SQL NULL / 原始 undefined，仍递增 revision
        const deleteOnlyPatchId = new Types.ObjectId();
        const deleteOnlyCasId = new Types.ObjectId();
        await insertRawInstanceConfigRow(ctx, {
          _id: deleteOnlyPatchId,
          domain: 'operations',
          schemaVersion: 1,
          revision: 1
        });
        await insertRawInstanceConfigRow(ctx, {
          _id: deleteOnlyCasId,
          domain: 'proEnv',
          schemaVersion: 1,
          revision: 1
        });
        const deleteOnlyPatched = await repo.upsertDomainOverrides({
          data: {
            domain: 'operations',
            mode: 'patch',
            unsetOverrideKeys: ['data']
          }
        });
        expect(deleteOnlyPatched).toMatchObject({
          domain: 'operations',
          revision: 2,
          overrides: {}
        });
        const deleteOnlyPatchedRaw = await repo.findRawByDomain({ domain: 'operations' });
        expect(deleteOnlyPatchedRaw?.revision).toBe(2);
        expect(deleteOnlyPatchedRaw?.overrides).toBeUndefined();
        const deleteOnlyCas = await repo.compareAndSetOverridesByRevision({
          data: {
            id: deleteOnlyCasId.toHexString(),
            domain: 'proEnv',
            expectedRevision: 1,
            unsetOverrideKeys: ['data']
          }
        });
        expect(deleteOnlyCas).toEqual({ matchedCount: 1, upsertedCount: 0 });
        const deleteOnlyCasRaw = await repo.findRawByDomain({ domain: 'proEnv' });
        expect(deleteOnlyCasRaw?.revision).toBe(2);
        expect(deleteOnlyCasRaw?.overrides).toBeUndefined();

        // 仅删除路径的 upsert 首建：缺失 overrides 不写成空对象（保持 SQL NULL / 原始 undefined，revision=1）
        const deleteOnlyUpsertInsert = await repo.upsertDomainOverrides({
          data: {
            domain: 'instanceId',
            mode: 'patch',
            unsetOverrideKeys: ['data'],
            upsertIfMissing: true
          }
        });
        expect(deleteOnlyUpsertInsert).toMatchObject({
          domain: 'instanceId',
          revision: 1,
          overrides: {}
        });
        const deleteOnlyUpsertInsertRaw = await repo.findRawByDomain({ domain: 'instanceId' });
        expect(deleteOnlyUpsertInsertRaw?.revision).toBe(1);
        expect(deleteOnlyUpsertInsertRaw?.overrides).toBeUndefined();

        const deleteOnlyCasInsert = await repo.compareAndSetOverridesByRevision({
          data: {
            fixedInsertId: new Types.ObjectId().toHexString(),
            domain: 'moderationPolicy',
            matchMissingRevision: true,
            upsertOnInsert: true,
            unsetOverrideKeys: ['data']
          }
        });
        expect(deleteOnlyCasInsert).toEqual({ matchedCount: 0, upsertedCount: 1 });
        const deleteOnlyCasInsertRaw = await repo.findRawByDomain({
          domain: 'moderationPolicy'
        });
        expect(deleteOnlyCasInsertRaw?.revision).toBe(1);
        expect(deleteOnlyCasInsertRaw?.overrides).toBeUndefined();

        // 显式 null：局部 patch / fixed-field / CAS 按 MongoDB PathNotViable 拒绝且不覆盖原值
        await expectPathNotViable(
          repo.upsertDomainOverrides({
            data: {
              domain: 'security',
              mode: 'patch',
              patchEntries: { name: 'Should Reject' }
            }
          })
        );
        await expectPathNotViable(
          repo.ensureFixedFieldIfMissing({
            data: {
              id: security!._id,
              domain: 'security',
              overrideKey: 'name',
              value: 'Should Reject'
            }
          })
        );
        await expectPathNotViable(
          repo.compareAndSetOverridesByRevision({
            data: {
              id: security!._id,
              domain: 'security',
              expectedRevision: 1,
              setEntries: { name: 'Should Reject' }
            }
          })
        );
        const securityPreserved = await repo.findRawByDomain({ domain: 'security' });
        expect(securityPreserved).toMatchObject({ revision: 1 });
        expect(securityPreserved?.overrides).toBeNull();

        // replace 模式允许覆盖显式 null
        const replacedSecurity = await repo.upsertDomainOverrides({
          data: {
            domain: 'security',
            mode: 'replace',
            overrides: { name: 'Replaced' }
          }
        });
        expect(replacedSecurity).toMatchObject({
          domain: 'security',
          revision: 2,
          overrides: { name: 'Replaced' }
        });
      });

      it('rejects partial updates on non-object legacy overrides without overwriting stored values or revision', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);
        const expectPathNotViable = async (operation: Promise<unknown>) => {
          if (ctx.dialect === 'oceanbase') {
            await expect(operation).rejects.toBeInstanceOf(DbRecordCorruptedError);
          } else {
            await expect(operation).rejects.toMatchObject({ code: 28 });
          }
        };

        const legacyId = new Types.ObjectId();
        await insertRawInstanceConfigRow(ctx, {
          _id: legacyId,
          domain: 'operations',
          schemaVersion: 1,
          revision: 1,
          overrides: 'legacy',
          explicitDefaultPaths: []
        });

        await expectPathNotViable(
          repo.upsertDomainOverrides({
            data: {
              domain: 'operations',
              mode: 'patch',
              patchEntries: { activityAd: { id: 'a' } }
            }
          })
        );
        await expectPathNotViable(
          repo.ensureFixedFieldIfMissing({
            data: {
              id: legacyId.toHexString(),
              domain: 'operations',
              overrideKey: 'activityAd',
              value: 'x'
            }
          })
        );
        await expectPathNotViable(
          repo.compareAndSetOverridesByRevision({
            data: {
              id: legacyId.toHexString(),
              domain: 'operations',
              expectedRevision: 1,
              setEntries: { activityAd: 'x' }
            }
          })
        );

        const preserved = await repo.findByDomain({ domain: 'operations' });
        expect(preserved).toMatchObject({
          _id: legacyId.toHexString(),
          domain: 'operations',
          revision: 1,
          overrides: 'legacy'
        });

        const replaced = await repo.upsertDomainOverrides({
          data: {
            domain: 'operations',
            mode: 'replace',
            overrides: { activityAd: { id: 'ok' } }
          }
        });
        expect(replaced?.revision).toBe(2);
        expect(replaced?.overrides).toEqual({ activityAd: { id: 'ok' } });

        await ctx.clearAll();
        const middleConflictId = new Types.ObjectId();
        await insertRawInstanceConfigRow(ctx, {
          _id: middleConflictId,
          domain: 'site',
          schemaVersion: 1,
          revision: 1,
          overrides: { activityAd: 'legacy-scalar' },
          explicitDefaultPaths: []
        });

        await expectPathNotViable(
          repo.upsertDomainOverrides({
            data: {
              domain: 'site',
              mode: 'patch',
              patchEntries: { 'activityAd.title': 'new' }
            }
          })
        );
        await expectPathNotViable(
          repo.ensureFixedFieldIfMissing({
            data: {
              id: middleConflictId.toHexString(),
              domain: 'site',
              overrideKey: 'activityAd.title',
              value: 'new'
            }
          })
        );
        await expectPathNotViable(
          repo.compareAndSetOverridesByRevision({
            data: {
              id: middleConflictId.toHexString(),
              domain: 'site',
              expectedRevision: 1,
              setEntries: { 'activityAd.title': 'new' }
            }
          })
        );
        const middlePreserved = await repo.findByDomain({ domain: 'site' });
        expect(middlePreserved?.revision).toBe(1);
        expect(middlePreserved?.overrides).toEqual({ activityAd: 'legacy-scalar' });
      });

      it('keeps write and read-back atomic under interleaved concurrent writes when called without tx', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);
        await repo.createDomainConfig({
          data: {
            domain: 'site',
            revision: 1,
            overrides: { name: 'Initial' },
            explicitDefaultPaths: []
          }
        });

        if (ctx.dialect === 'oceanbase') {
          type FetchDomainFn = (
            executor: Kysely<SystemInstanceConfigDatabase>,
            domain: SystemInstanceConfigScopeKey
          ) => Promise<unknown>;
          const proto: { fetchDomainFromExecutor: FetchDomainFn } = Object.getPrototypeOf(
            new OceanBaseSystemInstanceConfigRepository()
          );
          const originalFetch = proto.fetchDomainFromExecutor.bind(repo);
          let triggered = false;
          let concurrentSettledBeforeRead = false;
          let concurrentPromise: Promise<unknown> | undefined;
          let concurrentSettled = false;
          const spy = vi
            .spyOn(proto, 'fetchDomainFromExecutor')
            .mockImplementation(async (executor, domain) => {
              if (!triggered) {
                triggered = true;
                concurrentPromise = repo
                  .upsertDomainOverrides({
                    data: {
                      domain: 'site',
                      mode: 'patch',
                      patchEntries: { concurrent: 'from-b' }
                    }
                  })
                  .then(
                    () => undefined,
                    () => undefined
                  )
                  .finally(() => {
                    concurrentSettled = true;
                  });
                await new Promise((resolve) => setTimeout(resolve, 150));
                concurrentSettledBeforeRead = concurrentSettled;
              }
              return originalFetch(executor, domain);
            });

          try {
            const result = await repo.updateDomainByRevisionCas({
              data: {
                domain: 'site',
                expectedRevision: 1,
                overrides: { name: 'Writer A' },
                explicitDefaultPaths: []
              }
            });
            expect(triggered).toBe(true);
            expect(concurrentSettledBeforeRead).toBe(false);
            expect(result?.revision).toBe(2);
            expect(result?.overrides).toEqual({ name: 'Writer A' });
            await concurrentPromise;
            expect(concurrentSettled).toBe(true);
          } finally {
            spy.mockRestore();
          }

          const finalDoc = await repo.findByDomain({ domain: 'site' });
          expect(finalDoc?.revision).toBe(3);
          expect(finalDoc?.overrides).toEqual({ name: 'Writer A', concurrent: 'from-b' });
          return;
        }

        const [first, second] = await Promise.all([
          repo.updateDomainByRevisionCas({
            data: {
              domain: 'site',
              expectedRevision: 1,
              overrides: { name: 'Writer A' },
              explicitDefaultPaths: []
            }
          }),
          repo.updateDomainByRevisionCas({
            data: {
              domain: 'site',
              expectedRevision: 1,
              overrides: { name: 'Writer B' },
              explicitDefaultPaths: []
            }
          })
        ]);
        const fulfilled = [first, second].filter((item) => item !== null);
        expect(fulfilled).toHaveLength(1);
        expect(fulfilled[0]?.revision).toBe(2);
      });

      it('preserves NO-PAD trailing-space semantics for legacy fixed ids and domain lookups', async () => {
        const repo = injectRepo(SystemInstanceConfigRepoToken);
        const fixedBase = 'legacy-nopad-id';
        const fixedSpaced = 'legacy-nopad-id ';

        const base = await repo.upsertDomainOverrides({
          data: {
            fixedId: fixedBase,
            domain: 'operations',
            mode: 'patch',
            patchEntries: { activityAd: { id: 'ad-1' } },
            upsertIfMissing: true
          }
        });
        const spaced = await repo.upsertDomainOverrides({
          data: {
            fixedId: fixedSpaced,
            domain: 'license',
            mode: 'patch',
            patchEntries: { license: 'lic-1' },
            upsertIfMissing: true
          }
        });

        expect(base?._id).toBe(fixedBase);
        expect(spaced?._id).toBe(fixedSpaced);
        expect(spaced?._id).not.toBe(base?._id);

        expect(
          (
            await repo.findRawByDomain({
              domain: fixedBase,
              includeStringIdFallback: true
            })
          )?._id
        ).toBe(fixedBase);
        expect(
          (
            await repo.findRawByDomain({
              domain: fixedSpaced,
              includeStringIdFallback: true
            })
          )?._id
        ).toBe(fixedSpaced);
        // 域精确查询不得因 PAD SPACE 误命中尾空格域 'operations'
        expect(
          await repo.findRawByDomain({
            domain: 'operations ',
            includeStringIdFallback: true
          })
        ).toBeNull();

        const cas = await repo.compareAndSetOverridesByRevision({
          data: {
            id: fixedBase,
            domain: 'operations',
            expectedRevision: 1,
            setEntries: { 'activityAd.id': 'ad-2' }
          }
        });
        expect(cas).toEqual({ matchedCount: 1, upsertedCount: 0 });
        expect((await repo.findByDomain({ domain: 'operations' }))?.overrides).toEqual({
          activityAd: { id: 'ad-2' }
        });
        expect((await repo.findByDomain({ domain: 'license' }))?.overrides).toEqual({
          license: 'lic-1'
        });

        const ensured = await repo.ensureFixedFieldIfMissing({
          data: {
            id: fixedSpaced,
            domain: 'license',
            overrideKey: 'extra',
            value: 'v1'
          }
        });
        expect(ensured).toMatchObject({
          _id: fixedSpaced,
          overrides: { license: 'lic-1', extra: 'v1' }
        });
      });

      if (backend.dialect === 'oceanbase') {
        it('uses fg_ and PRIMARY index plans without TABLE FULL SCAN on OceanBase core queries', async () => {
          const repo = injectRepo(SystemInstanceConfigRepoToken);
          const obDb = getDbRuntime('oceanbase').getOceanBaseExecutorResolver()({
            datasource: 'main'
          }) as Kysely<SystemInstanceConfigDatabase>;

          await insertRawInstanceConfigRow(ctx, {
            _id: new Types.ObjectId('0123456789abcdef01234560'),
            domain: 'site',
            schemaVersion: 1,
            revision: 1,
            overrides: { name: 'Site' },
            explicitDefaultPaths: []
          });
          await insertRawInstanceConfigRow(ctx, {
            _id: new Types.ObjectId(),
            domain: 'security',
            schemaVersion: 1,
            revision: 1,
            overrides: {},
            explicitDefaultPaths: []
          });
          await insertRawInstanceConfigRow(ctx, {
            _id: 'legacy-security-id',
            schemaVersion: 1,
            revision: 1,
            overrides: {},
            explicitDefaultPaths: []
          });
          await obDb
            .insertInto(SystemInstanceConfigTableName)
            .values(
              Array.from({ length: 80 }, (_, i) => ({
                _id: createEntityId(),
                legacy_id: null,
                domain: `noise-${i}`,
                schema_version: 1,
                revision: 1,
                overrides: sqlOceanBaseJsonLiteral('{}'),
                explicit_default_paths: sqlOceanBaseJsonLiteral('[]'),
                updated_by: null,
                created_at: new Date(),
                updated_at: new Date()
              }))
            )
            .execute();
          await sql`ANALYZE TABLE system_instance_configs`.execute(obDb);

          const capture = createOceanBaseExplainCapture({
            executor: obDb,
            repoToken: SystemInstanceConfigRepoToken
          });

          const findByDomainCaptured = await capture.captureNonTx(() =>
            repo.findByDomain({ domain: 'site' })
          );
          await assertOceanBaseExplainEntries({
            captured: findByDomainCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findByDomain',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'findByDomain'
              }
            ]
          });

          const findOverridesByDomainsCaptured = await capture.captureNonTx(() =>
            repo.findOverridesByDomains({ domains: ['site', 'security'] })
          );
          await assertOceanBaseExplainEntries({
            captured: findOverridesByDomainsCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findOverridesByDomains',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` in \(/i,
                label: 'findOverridesByDomains'
              }
            ]
          });

          const findOverridesByDomainCaptured = await capture.captureNonTx(() =>
            repo.findOverridesByDomain({ domain: 'site' })
          );
          await assertOceanBaseExplainEntries({
            captured: findOverridesByDomainCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findOverridesByDomain',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'findOverridesByDomain'
              }
            ]
          });

          const findAllScopesCaptured = await capture.captureNonTx(() => repo.findAllScopes());
          await assertOceanBaseExplainEntries({
            captured: findAllScopesCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findAllScopes',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` in \(/i,
                label: 'findAllScopes'
              }
            ]
          });

          const findScopeVersionsCaptured = await capture.captureNonTx(() =>
            repo.findScopeVersions({ domains: ['site', 'security'] })
          );
          await assertOceanBaseExplainEntries({
            captured: findScopeVersionsCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findScopeVersions',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` in \(/i,
                label: 'findScopeVersions'
              }
            ]
          });

          const findRawByDomainCaptured = await capture.captureNonTx(() =>
            repo.findRawByDomain({ domain: 'legacy-security-id', includeStringIdFallback: true })
          );
          await assertOceanBaseExplainEntries({
            captured: findRawByDomainCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.findRawByDomain',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'findRawByDomain(domain)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_legacy_uniq'
                  }
                ],
                sqlIncludes: /where `legacy_id_uniq_key` = \? and `legacy_id` is not null/,
                label: 'findRawByDomain(legacy_id_uniq_key)'
              }
            ]
          });

          const upsertOverridesCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.upsertDomainOverrides({
              data: {
                domain: 'site',
                mode: 'patch',
                patchEntries: { name: 'Updated Site' }
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: upsertOverridesCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.upsertDomainOverrides',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /for update/,
                label: 'upsertDomainOverrides(lock)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemInstanceConfigTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'upsertDomainOverrides(update)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'upsertDomainOverrides(readback)'
              }
            ]
          });

          const casCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.updateDomainByRevisionCas({
              data: {
                domain: 'site',
                expectedRevision: 1,
                overrides: { name: 'CAS Site' },
                explicitDefaultPaths: []
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: casCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.updateDomainByRevisionCas',
            rules: [
              {
                sqlPrefix: 'update',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'updateDomainByRevisionCas(update)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'updateDomainByRevisionCas(readback)'
              }
            ]
          });

          const siteId = '0123456789abcdef01234560';
          const ensureFixedFieldCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.ensureFixedFieldIfMissing({
              data: {
                id: siteId,
                domain: 'site',
                overrideKey: 'explainExtraField',
                value: 'v1'
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: ensureFixedFieldCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.ensureFixedFieldIfMissing',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemInstanceConfigTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `domain_uniq_key` = \? and `_id` = \? for update/,
                label: 'ensureFixedFieldIfMissing(lock)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemInstanceConfigTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'ensureFixedFieldIfMissing(update)'
              },
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /where `domain_uniq_key` = \?/,
                label: 'ensureFixedFieldIfMissing(readback)'
              }
            ]
          });

          const casByIdCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.compareAndSetOverridesByRevision({
              data: {
                id: siteId,
                domain: 'site',
                expectedRevision: 1,
                setEntries: { explainExtraField: 'v2' }
              },
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: casByIdCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.compareAndSetOverridesByRevision',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [{ table: SystemInstanceConfigTableName, index: 'PRIMARY' }],
                sqlIncludes:
                  /where `domain_uniq_key` = \? and `_id` = \? and `revision` = \? for update/,
                label: 'compareAndSetOverridesByRevision(lock)'
              },
              {
                sqlPrefix: 'update',
                scans: [{ table: SystemInstanceConfigTableName, index: 'PRIMARY' }],
                sqlIncludes: /where `_id` = \?/,
                label: 'compareAndSetOverridesByRevision(update)'
              }
            ]
          });

          const initDomainsCaptured = await capture.captureRolledBackTx(async (tx) => {
            await repo.initializeAllDomainsIfEmpty({
              documents: SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => ({
                domain,
                revision: 1,
                overrides: {},
                explicitDefaultPaths: []
              })),
              totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length,
              tx
            });
          });
          await assertOceanBaseExplainEntries({
            captured: initDomainsCaptured,
            explainQueries: capture.explainQueries,
            label: 'systemInstanceConfig.initializeAllDomainsIfEmpty',
            rules: [
              {
                sqlPrefix: 'select',
                scans: [
                  {
                    table: SystemInstanceConfigTableName,
                    index: 'fg_sys_cfg_domain_uniq'
                  }
                ],
                sqlIncludes: /select count\(\*\).*where `domain_uniq_key` in \(/i,
                label: 'initializeAllDomainsIfEmpty(count)'
              }
            ]
          });
        });

        it('round-trips backslash, JSON overrides and legacy string id under NO_BACKSLASH_ESCAPES', async () => {
          const repo = injectRepo(SystemInstanceConfigRepoToken);
          const legacyId = 'legacy\\id_%!';
          await runInTransaction(
            async (tx) => {
              const db = getOceanBaseExecutor({ datasource: 'main', tx });
              const modeRow = await sql<{ mode: string }>`
                SELECT @@SESSION.sql_mode AS mode
              `.execute(db);
              const originalMode = modeRow.rows[0]?.mode ?? '';
              try {
                await sql`
                  SET SESSION sql_mode = CONCAT_WS(',', NULLIF(@@SESSION.sql_mode, ''), 'NO_BACKSLASH_ESCAPES')
                `.execute(db);
                const upserted = await repo.upsertDomainOverrides({
                  data: {
                    fixedId: legacyId,
                    domain: 'operations',
                    mode: 'patch',
                    patchEntries: {
                      activityAd: { id: 'ad\\"1', link: 'https://example.test/a\\b' }
                    },
                    upsertIfMissing: true
                  },
                  tx
                });
                expect(upserted).toMatchObject({
                  _id: legacyId,
                  domain: 'operations',
                  revision: 1,
                  overrides: {
                    activityAd: { id: 'ad\\"1', link: 'https://example.test/a\\b' }
                  }
                });
                const raw = await repo.findRawByDomain({
                  domain: legacyId,
                  includeStringIdFallback: true,
                  tx
                });
                expect(raw?._id).toBe(legacyId);
                const cas = await repo.compareAndSetOverridesByRevision({
                  data: {
                    id: legacyId,
                    domain: 'operations',
                    expectedRevision: 1,
                    setEntries: { 'activityAd.label': 'label\\x' }
                  },
                  tx
                });
                expect(cas).toEqual({ matchedCount: 1, upsertedCount: 0 });
                const found = await repo.findByDomain({ domain: 'operations', tx });
                expect(found?._id).toBe(legacyId);
                expect(found?.overrides).toEqual({
                  activityAd: {
                    id: 'ad\\"1',
                    link: 'https://example.test/a\\b',
                    label: 'label\\x'
                  }
                });
              } finally {
                await sql`SET SESSION sql_mode = ${originalMode}`.execute(db);
              }
            },
            { dialect: 'oceanbase' }
          );
        });
      }
    });
  }
});

describe('SystemInstanceConfigRepository MongoDB fixed-id index-free race, explain plans & nativeTx', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('serializes concurrent fixed 24-hex _id upserts even before unique index creation', async () => {
    const harness = await createMongoTestHarness({
      collections: [systemInstanceConfigMongoCollection]
    });

    try {
      const repo = injectRepo(SystemInstanceConfigRepoToken);
      const model = harness.getModel(systemInstanceConfigMongoCollection);
      await model.collection.dropIndexes();

      const [first, second] = await Promise.all([
        repo.upsertDomainOverrides({
          data: {
            fixedId: SYSTEM_LICENSE_DOC_ID,
            domain: 'license',
            mode: 'patch',
            patchEntries: { license: 'lic-a', data: { plan: 'pro' } }
          }
        }),
        repo.upsertDomainOverrides({
          data: {
            fixedId: SYSTEM_LICENSE_DOC_ID,
            domain: 'license',
            mode: 'patch',
            patchEntries: { license: 'lic-b', data: { plan: 'ent' } }
          }
        })
      ]);
      expect(first?._id).toBe(SYSTEM_LICENSE_DOC_ID);
      expect(second?._id).toBe(SYSTEM_LICENSE_DOC_ID);
      expect(await model.collection.countDocuments({ domain: 'license' })).toBe(1);
      expect((await repo.findByDomain({ domain: 'license' }))?.revision).toBe(2);

      const idResults = await Promise.allSettled([
        repo.ensureFixedFieldIfMissing({
          data: {
            id: SYSTEM_INSTANCE_ID_DOC_ID,
            domain: 'instanceId',
            overrideKey: 'instanceId',
            value: 'id-race-1'
          }
        }),
        repo.ensureFixedFieldIfMissing({
          data: {
            id: SYSTEM_INSTANCE_ID_DOC_ID,
            domain: 'instanceId',
            overrideKey: 'instanceId',
            value: 'id-race-2'
          }
        })
      ]);
      const fulfilledIds = idResults.filter((r) => r.status === 'fulfilled');
      const rejectedIds = idResults.filter((r) => r.status === 'rejected');
      expect(fulfilledIds.length).toBeGreaterThanOrEqual(1);
      for (const rej of rejectedIds) {
        expect(rej.reason).toBeInstanceOf(DbUniqueConflictError);
      }
      const instanceDoc = await repo.findByDomain({ domain: 'instanceId' });
      expect(instanceDoc?._id).toBe(SYSTEM_INSTANCE_ID_DOC_ID);
      expect(instanceDoc?.revision).toBe(1);
      const instanceOverrides = instanceDoc?.overrides;
      const resolvedInstanceId =
        typeof instanceOverrides === 'object' &&
        instanceOverrides !== null &&
        'instanceId' in instanceOverrides
          ? instanceOverrides.instanceId
          : undefined;
      expect(['id-race-1', 'id-race-2']).toContain(resolvedInstanceId);

      // 校验 dot-path 边界拒绝非法路径段与原型污染保留字，不产生静默脏写
      await expect(
        repo.upsertDomainOverrides({
          data: {
            domain: 'site',
            mode: 'patch',
            patchEntries: { '__proto__.polluted': 'x' }
          }
        })
      ).rejects.toBeInstanceOf(ZodError);
      await expect(
        repo.ensureFixedFieldIfMissing({
          data: {
            id: SYSTEM_INSTANCE_ID_DOC_ID,
            domain: 'instanceId',
            overrideKey: 'a..b',
            value: 'v'
          }
        })
      ).rejects.toBeInstanceOf(ZodError);
      await expect(
        repo.compareAndSetOverridesByRevision({
          data: {
            domain: 'license',
            unsetOverrideKeys: ['$set']
          }
        })
      ).rejects.toBeInstanceOf(ZodError);

      // 校验活跃事务内 initializeAllDomainsIfEmpty 命中真实 E11000 唯一键冲突时转抛 DbTransactionConflictError（严禁吞错正常返回导致提交崩溃）
      await model.collection.deleteMany({});
      await repo.ensureDomainUniqueIndex();
      const conflictSession = await harness.client.startSession();
      try {
        conflictSession.startTransaction();
        const { session: conflictTx } = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'main',
          nativeTx: conflictSession
        });
        await expect(
          repo.initializeAllDomainsIfEmpty({
            documents: [
              {
                domain: 'site',
                revision: 1,
                overrides: { name: 'first' },
                explicitDefaultPaths: []
              },
              { domain: 'site', revision: 1, overrides: { name: 'dup' }, explicitDefaultPaths: [] }
            ],
            totalDomainCount: 1,
            tx: conflictTx
          })
        ).rejects.toBeInstanceOf(DbTransactionConflictError);
        await conflictSession.abortTransaction().catch(() => undefined);
      } finally {
        await conflictSession.endSession();
      }

      // 校验非事务态下部分唯一冲突仍向上抛出 DbUniqueConflictError
      await model.collection.deleteMany({});
      await expect(
        repo.initializeAllDomainsIfEmpty({
          documents: [
            { domain: 'site', revision: 1, overrides: { name: 'first' }, explicitDefaultPaths: [] },
            { domain: 'site', revision: 1, overrides: { name: 'dup' }, explicitDefaultPaths: [] }
          ],
          totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length
        })
      ).rejects.toBeInstanceOf(DbUniqueConflictError);

      // runInTransaction 在首轮快照确立后遇外部并发插入（WriteConflict / TransientTransactionError）时重开事务收敛为空列表
      await model.collection.deleteMany({});
      let attemptCount = 0;
      const converged = await runInTransaction(
        async (tx) => {
          attemptCount += 1;
          if (attemptCount === 1) {
            expect(await repo.findByDomain({ domain: 'site', tx })).toBeNull();
            await model.collection.insertOne({
              domain: 'site',
              schemaVersion: 1,
              revision: 1,
              overrides: {},
              explicitDefaultPaths: []
            });
          }
          return repo.initializeAllDomainsIfEmpty({
            documents: SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => ({
              domain,
              revision: 1,
              overrides: {},
              explicitDefaultPaths: []
            })),
            totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length,
            tx
          });
        },
        { repos: [SystemInstanceConfigRepoToken] }
      );
      expect(attemptCount).toBe(2);
      expect(converged.createdDomains).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it('forces readPreference=primary, preserves domain_1 in place, hits IXSCAN, and handles nativeTx commit/rollback/invalid session', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (!db) return;

      // 复现 $MERGE_BASE 两参 model()（禁止第 3 参），确认物理集合名一致
      const legacySchema = new Schema(
        {
          domain: { type: String, required: true, enum: SYSTEM_INSTANCE_CONFIG_SCOPES },
          schemaVersion: { type: Number, default: 1 },
          revision: { type: Number, default: 0 },
          overrides: { type: Schema.Types.Mixed, default: () => ({}) },
          explicitDefaultPaths: { type: [String], default: () => [] }
        },
        { timestamps: true, versionKey: false, read: 'primary', writeConcern: { w: 'majority' } }
      );
      legacySchema.index({ domain: 1 }, { unique: true });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('system_instance_configs', legacySchema);
      expect(legacyModel.collection.name).toBe(systemInstanceConfigMongoCollection.name);

      const { report } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: systemInstanceConfigMongoCollection,
        legacyIndexes: [{ key: { domain: 1 }, options: { unique: true } }]
      });
      expect(report.created).toEqual([]);
      expect(report.skippedExisting.map((item) => item.matchedLiveName)).toEqual(['domain_1']);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [systemInstanceConfigMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);

      // 验证冷启动 ensureDomainUniqueIndex 对已存在遗留唯一索引幂等且不破坏配置读取
      const repo = injectRepo(SystemInstanceConfigRepoToken);
      await expect(repo.ensureDomainUniqueIndex()).resolves.toBeUndefined();
      const inspectAfterEnsure = await inspectMongoIndexes({
        client: harness.client,
        collections: [systemInstanceConfigMongoCollection]
      });
      expect(inspectAfterEnsure.missingIndexes).toEqual([]);
      expect(inspectAfterEnsure.optionMismatches).toEqual([]);

      await repo.initializeAllDomainsIfEmpty({
        documents: SYSTEM_INSTANCE_CONFIG_DOMAINS.map((domain) => ({
          domain,
          revision: 1,
          overrides: { sample: domain },
          explicitDefaultPaths: []
        })),
        totalDomainCount: SYSTEM_INSTANCE_CONFIG_DOMAINS.length
      });

      const model = harness.getModel(systemInstanceConfigMongoCollection);
      const findOneSpy = vi.spyOn(model.collection, 'findOne');
      const findSpy = vi.spyOn(model.collection, 'find');
      try {
        await repo.findByDomain({ domain: 'site' });
        await repo.findOverridesByDomain({ domain: 'site' });
        await repo.findScopeVersions();

        for (const callOpts of [
          findOneSpy.mock.calls[0]?.[1],
          findOneSpy.mock.calls[1]?.[1],
          findSpy.mock.calls[0]?.[1]
        ]) {
          const pref = callOpts?.readPreference;
          expect(typeof pref === 'string' ? pref : pref?.mode).toBe('primary');
        }
      } finally {
        findOneSpy.mockRestore();
        findSpy.mockRestore();
      }

      const { explain: byDomainPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findByDomain({ domain: 'security' })
      });
      expect(byDomainPlan.hasCollscan).toBe(false);
      expect(byDomainPlan.usesIndex('domain_1')).toBe(true);

      const { explain: versionsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findScopeVersions({ domains: SYSTEM_INSTANCE_CONFIG_SCOPES })
      });
      expect(versionsPlan.hasCollscan).toBe(false);
      expect(versionsPlan.usesIndex('domain_1')).toBe(true);

      // nativeTx 校验：拒绝已释放的 DbSession 并验证真实 ClientSession 透传 .session 与提交/回滚
      const nativeSession = await harness.client.startSession();
      const { session: disposedTx, dispose } = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: nativeSession
      });
      dispose('aborted');
      await expect(repo.findByDomain({ domain: 'site', tx: disposedTx })).rejects.toThrow(
        DbConfigurationError
      );

      const txFindOneSpy = vi.spyOn(model, 'findOne');
      try {
        await nativeSession.withTransaction(async () => {
          const { session: bridgedTx } = createManagedDbSession({
            dialect: 'mongo',
            datasource: 'main',
            nativeTx: nativeSession
          });
          await repo.findByDomain({ domain: 'site', tx: bridgedTx });
          await repo.updateDomainByRevisionCas({
            data: {
              domain: 'site',
              expectedRevision: 1,
              overrides: { name: 'Native Committed' },
              explicitDefaultPaths: []
            },
            tx: bridgedTx
          });
        });
        const firstCallArgs: readonly unknown[] = txFindOneSpy.mock.calls[0] ?? [];
        const firstCallOptions = firstCallArgs[2];
        expect(
          typeof firstCallOptions === 'object' &&
            firstCallOptions !== null &&
            'session' in firstCallOptions
            ? firstCallOptions.session
            : undefined
        ).toBe(nativeSession);
        expect((await repo.findByDomain({ domain: 'site' }))?.revision).toBe(2);

        await expect(
          nativeSession.withTransaction(async () => {
            const { session: bridgedTx } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: nativeSession
            });
            await repo.updateDomainByRevisionCas({
              data: {
                domain: 'site',
                expectedRevision: 2,
                overrides: { name: 'Native Aborted' },
                explicitDefaultPaths: []
              },
              tx: bridgedTx
            });
            throw new Error('abort instance config native tx');
          })
        ).rejects.toThrow('abort instance config native tx');
        expect((await repo.findByDomain({ domain: 'site' }))?.overrides).toEqual({
          name: 'Native Committed'
        });
      } finally {
        txFindOneSpy.mockRestore();
        await nativeSession.endSession();
      }
    } finally {
      await harness.close();
    }
  });
});
