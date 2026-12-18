import { Schema, Types } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SYSTEM_INSTANCE_CONFIG_DOMAINS,
  SYSTEM_INSTANCE_CONFIG_SCHEMA_VERSION,
  SYSTEM_INSTANCE_CONFIG_SCOPES
} from '@fastgpt/global/common/system/config/schema';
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
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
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
  SystemInstanceConfigTableName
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

  await ctx.insertRawRow({
    table: SystemInstanceConfigTableName,
    row: {
      _id: doc._id instanceof Types.ObjectId ? doc._id.toHexString() : doc._id,
      ...(doc.domain !== undefined ? { domain: doc.domain } : {}),
      ...(doc.schemaVersion !== undefined ? { schema_version: doc.schemaVersion } : {}),
      ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
      ...(doc.overrides !== undefined
        ? { overrides: doc.overrides === null ? null : JSON.stringify(doc.overrides) }
        : {}),
      ...(doc.explicitDefaultPaths !== undefined
        ? {
            explicit_default_paths:
              doc.explicitDefaultPaths === null ? null : JSON.stringify(doc.explicitDefaultPaths)
          }
        : {}),
      ...(doc.updatedBy !== undefined
        ? { updated_by: doc.updatedBy === null ? null : JSON.stringify(doc.updatedBy) }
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
    ).toThrow();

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
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      "`domain_uniq_key` VARCHAR(64) GENERATED ALWAYS AS (COALESCE(`domain`, '')) STORED"
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_sys_cfg_domain_uniq` (`domain_uniq_key`)'
    );
    expect(SYSTEM_INSTANCE_CONFIG_OCEANBASE_DDL).toContain('KEY `fg_sys_cfg_domain` (`domain`)');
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
          explicit_default_paths: ['name'],
          updated_by: { actor: 'future_actor', username: 'bot' },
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
          ).rejects.toThrow();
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
      ).rejects.toThrow();
      await expect(
        repo.ensureFixedFieldIfMissing({
          data: {
            id: SYSTEM_INSTANCE_ID_DOC_ID,
            domain: 'instanceId',
            overrideKey: 'a..b',
            value: 'v'
          }
        })
      ).rejects.toThrow();
      await expect(
        repo.compareAndSetOverridesByRevision({
          data: {
            domain: 'license',
            unsetOverrideKeys: ['$set']
          }
        })
      ).rejects.toThrow();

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
