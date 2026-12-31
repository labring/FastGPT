import { sql, type CompiledQuery } from 'kysely';
import { mongo, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { PublishChannelEnum } from '@fastgpt/global/support/outLink/constant';
import {
  WechatConnectionErrorSchema,
  WecomWebSocketAppSchema
} from '@fastgpt/global/support/outLink/type';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes, syncMongoCollectionIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreMongoCollections, coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { OutLinkRepoToken } from '@fastgpt/dal/db/repos/outLink/repo';
import { DEFAULT_MONGO_INSERT_CHUNK_SIZE } from '../../../../db/mongo/query';
import {
  CreateOutLinkWriteSchema,
  OUT_LINK_DEFAULT_MAX_USAGE_POINTS,
  OUT_LINK_DEFAULT_QPM,
  OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT,
  OutLinkTypeCountReadSchema,
  type OutLinkRepository
} from '@fastgpt/dal/db/repos/outLink/repo.type';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  createOceanBaseExplainCapture,
  inspectMongoExplainResult,
  withOceanBaseQueryInterceptor,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import {
  OutLinkCollectionName,
  outLinkMongoCollection,
  type OutLinkMongoDoc
} from '../../../../db/repos/outLink/mongo/schema';
import {
  OUT_LINK_OCEANBASE_DDL,
  OutLinkTableName
} from '../../../../db/repos/outLink/oceanbase/table';

const LEGACY_OUT_LINK_INDEXES = [
  { key: { shareId: -1 } },
  { key: { teamId: 1, tmbId: 1, appId: 1 } },
  { key: { teamId: 1, appId: 1, type: 1 } },
  {
    key: { 'app.botId': 1 },
    options: {
      unique: true,
      partialFilterExpression: { type: PublishChannelEnum.wecomWebsocket }
    }
  },
  {
    key: { type: 1, 'app.status': 1 },
    options: {
      partialFilterExpression: { type: 'wechat', 'app.status': 'online' }
    }
  }
] as const;

const buildAllMethodInvocations = ({
  repo,
  id,
  tx
}: {
  repo: OutLinkRepository;
  id: string;
  tx?: Parameters<OutLinkRepository['findByIdInTeam']>[0]['tx'];
}): Array<() => Promise<unknown>> => [
  () => repo.findByIdInTeam({ id: 'bad-id', teamId: id, tx }),
  () => repo.findByShareIdAndType({ shareId: '', type: PublishChannelEnum.share, tx }),
  () => repo.findPublicShareMetaByShareId({ shareId: '', tx }),
  () => repo.findHookUrlByShareId({ shareId: '', tx }),
  () => repo.findPlaygroundConfig({ appId: 'bad-id', tx }),
  () =>
    repo.listByAppAndType({
      appId: 'bad-id',
      type: PublishChannelEnum.share,
      tx
    }),
  () => repo.countByAppAndType({ appId: 'bad-id', type: PublishChannelEnum.share, tx }),
  () =>
    repo.countByTeamAppAndTypes({
      teamId: 'bad-id',
      appId: id,
      types: [PublishChannelEnum.share],
      tx
    }),
  () => repo.countByTeamAndApps({ teamId: 'bad-id', appIds: [id], tx }),
  () => repo.countByTeamAndApps({ teamId: id, appIds: [], tx }),
  () => repo.findNamesByTeamAppAndIds({ teamId: 'bad-id', appId: id, ids: [], tx }),
  () => repo.findPublishSourceRefsByShareIds({ shareIds: [], tx }),
  () => repo.findOwnerTransferCandidates({ teamId: 'bad-id', tmbId: id, tx }),
  () =>
    repo.create({
      data: {
        shareId: 'pure-ob-share',
        teamId: id,
        tmbId: id,
        appId: id,
        type: PublishChannelEnum.share,
        name: 'Pure OB Check'
      },
      tx
    }),
  () => repo.updateById({ id: 'bad-id', teamId: id, data: { name: 'Updated' }, tx }),
  () => repo.updateMcpById({ id: 'bad-id', teamId: id, data: { name: 'Updated' }, tx }),
  () =>
    repo.upsertPlaygroundConfig({
      data: {
        teamId: id,
        tmbId: id,
        appId: id,
        showRunningStatus: true,
        showSkillReferences: false,
        showCite: true,
        showFullText: true,
        canDownloadSource: true,
        showWholeResponse: true
      },
      tx
    }),
  () => repo.incrementUsagePointsByShareId({ shareId: '', delta: 1, tx }),
  () =>
    repo.transferOwnerByApps({
      teamId: 'bad-id',
      fromTmbId: id,
      toTmbId: id,
      appIds: [],
      tx
    }),
  () =>
    repo.transferOwnerByIds({
      teamId: 'bad-id',
      ids: [],
      expectedTmbId: id,
      nextTmbId: id,
      tx
    }),
  () => repo.deleteById({ id: 'bad-id', teamId: id, tx }),
  () => repo.deleteByTeam({ teamId: 'bad-id', tx }),
  () => repo.deleteByTeamAndApps({ teamId: 'bad-id', appIds: [], tx }),
  () => repo.setWechatQrAttempt({ id: 'bad-id', teamId: id, attemptId: 'attempt-1', tx }),
  () =>
    repo.confirmWechatBinding({
      id: 'bad-id',
      teamId: id,
      data: {
        attemptId: 'attempt-1',
        token: 'tok-1',
        baseUrl: 'https://ilink.example',
        accountId: 'acc-1',
        loginTime: '2026-12-08T00:00:00.000Z'
      },
      tx
    }),
  () => repo.logoutWechatChannel({ id: 'bad-id', teamId: id, tx }),
  () => repo.findActiveWechatByShareId({ shareId: '', tx }),
  () => repo.existsActiveWechatByShareId({ shareId: '', tx }),
  () => Array.fromAsync(repo.iterateOnlineWechatShareIds({ tx })),
  () =>
    repo.existsWechatCursorBinding({
      shareId: '',
      binding: { token: 'tok-1' },
      tx
    }),
  () =>
    repo.advanceWechatSyncBuf({
      shareId: '',
      binding: { token: 'tok-1' },
      nextSyncBuf: 'buf-1',
      tx
    }),
  () =>
    repo.markWechatPollingError({
      shareId: '',
      binding: { token: 'tok-1' },
      lastError: 'request_failed',
      tx
    })
];

describe('OutLinkRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares OceanBase DDL with partial wecom_bot_id unique + wechat polling indexes and registers dual backends', () => {
    expect(OUT_LINK_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `outlinks`');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`share_id` MEDIUMTEXT NOT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain(
      '`share_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`share_id`, 256)) STORED NOT NULL'
    );
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`limit_config` JSON NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`name` MEDIUMTEXT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`wecom_bot_id` MEDIUMTEXT NOT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain(
      '`wecom_bot_id_hash` CHAR(64) GENERATED ALWAYS AS (SHA2(`wecom_bot_id`, 256)) STORED NOT NULL'
    );
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`wechat_is_online` TINYINT(1) NOT NULL DEFAULT 0');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`wechat_login_time` MEDIUMTEXT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`wechat_binding_id` MEDIUMTEXT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('`wechat_qr_attempt_id` MEDIUMTEXT NULL');
    expect(OUT_LINK_OCEANBASE_DDL).toContain('KEY `fg_outlinks_share_id` (`share_id_hash`)');
    expect(OUT_LINK_OCEANBASE_DDL).toContain(
      'UNIQUE KEY `fg_outlinks_wecom_bot_hash` (`wecom_bot_id_hash`)'
    );
    expect(OUT_LINK_OCEANBASE_DDL).toContain(
      'KEY `fg_outlinks_wechat_online` (`type`, `wechat_is_online`, `_id`)'
    );
    expect(OUT_LINK_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');

    const backends = createContractBackends({
      mongoCollections: [outLinkMongoCollection],
      oceanBaseTables: [OutLinkTableName],
      oceanBaseDdls: coreOceanBaseDdls,
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });
    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles OceanBase Kysely queries, maps wecom_bot_id conflict, and rejects cross-dialect / log DbSessions across all methods', async () => {
    const id = createEntityId();

    const { db, queries } = createMockOceanBaseKysely((q) => {
      const hasParam = (target: string) =>
        q.parameters.some(
          (param) =>
            param === target ||
            (Buffer.isBuffer(param) && param.equals(Buffer.from(target, 'utf8')))
        );
      if (q.sql.startsWith('insert into') && hasParam('wecom:dup_bot_1')) {
        throw Object.assign(
          new Error("Duplicate entry 'dup_bot_1' for key 'fg_outlinks_wecom_bot_hash'"),
          {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          }
        );
      }
      if (q.sql.includes('count(*)')) {
        return { rows: [{ count: '3' }] };
      }
      return { rows: [], numAffectedRows: 1n };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    const repo = injectRepo(OutLinkRepoToken);

    await expect(
      repo.create({
        data: {
          shareId: 'ws-dup',
          teamId: id,
          tmbId: id,
          appId: id,
          type: PublishChannelEnum.wecomWebsocket,
          name: 'Dup Bot',
          app: { botId: 'dup_bot_1', secret: 'sec' }
        }
      })
    ).rejects.toMatchObject({
      table: OutLinkTableName,
      constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
    });

    expect(
      await repo.countByAppAndType({ appId: id.toUpperCase(), type: PublishChannelEnum.share })
    ).toBe(3);
    expect(queries.some((q) => q.sql.includes('in ()'))).toBe(false);

    const foreignMongoSession = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    }).session;
    const logSession = createManagedDbSession({
      dialect: 'oceanbase',
      datasource: 'log',
      nativeTx: {}
    }).session;

    for (const invoke of buildAllMethodInvocations({ repo, id, tx: foreignMongoSession })) {
      await expect(invoke()).rejects.toThrow(/DbSession dialect mismatch/);
    }
    for (const invoke of buildAllMethodInvocations({ repo, id, tx: logSession })) {
      await expect(invoke()).rejects.toThrow(/datasource mismatch/i);
    }

    const cachedRepo = OutLinkRepoToken.resolveFactory('oceanbase')(getDbRuntime('oceanbase'));
    await expect(
      repo.updateById({
        id,
        teamId: id,
        data: { name: '' },
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.updateMcpById({
        id,
        teamId: id,
        data: { name: '' },
        tx: foreignMongoSession
      })
    ).rejects.toThrow(/DbSession dialect mismatch/);
    await expect(
      repo.updateById({
        id,
        teamId: id,
        data: { name: '' },
        tx: logSession
      })
    ).rejects.toThrow(/datasource mismatch/i);
    await expect(
      repo.updateMcpById({
        id,
        teamId: id,
        data: { name: '' },
        tx: logSession
      })
    ).rejects.toThrow(/datasource mismatch/i);

    await closeDbRuntime();
    await expect(
      cachedRepo.countByAppAndType({ appId: id, type: PublishChannelEnum.share })
    ).rejects.toThrow(DbConfigurationError);
  });
});

describe('OutLinkRepository dual-engine live contract (MongoDB + OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [outLinkMongoCollection],
    oceanBaseTables: [OutLinkTableName],
    oceanBaseDdls: [OUT_LINK_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(OutLinkRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 120_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it.skipIf(backend.dialect === 'oceanbase')(
        'batches 501 outLink names across chunks in listNamesByShareIdsAndType, filters by channel type, guards empty input, and rejects foreign tx with DbConfigurationError',
        async () => {
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const appId = createEntityId();

          const shareIds: string[] = [];
          for (let start = 0; start < 501; start += 100) {
            const count = Math.min(100, 501 - start);
            const batch = await Promise.all(
              Array.from({ length: count }, (_, offset) => {
                const shareId = `wx-share-${start + offset}`;
                return repo
                  .create({
                    data: {
                      shareId,
                      teamId,
                      tmbId,
                      appId,
                      type: PublishChannelEnum.wechat,
                      name: `微信渠道-${start + offset}`
                    }
                  })
                  .then(() => shareId);
              })
            );
            shareIds.push(...batch);
          }

          await repo.create({
            data: {
              shareId: 'wx-share-0',
              teamId,
              tmbId,
              appId,
              type: PublishChannelEnum.share,
              name: '同名网页分享-应排除'
            }
          });

          const rows = await repo.listNamesByShareIdsAndType!({
            shareIds,
            type: PublishChannelEnum.wechat,
            useReadReplica: true
          });
          expect(rows).toHaveLength(501);
          expect(new Set(rows.map((r) => r.shareId)).size).toBe(501);
          expect(rows.some((r) => r.name === '同名网页分享-应排除')).toBe(false);
          expect(Object.keys(rows[0]!).sort()).toEqual(['name', 'shareId']);

          expect(
            await repo.listNamesByShareIdsAndType!({
              shareIds: [],
              type: PublishChannelEnum.wechat
            })
          ).toEqual([]);

          const foreignTx = createManagedDbSession({
            dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
            datasource: 'main',
            nativeTx: {}
          }).session;
          await expect(
            repo.listNamesByShareIdsAndType!({
              shareIds: [],
              type: PublishChannelEnum.wechat,
              tx: foreignTx
            })
          ).rejects.toBeInstanceOf(DbConfigurationError);
        }
      );

      it('supports CRUD, narrow projections, partial updates, playground upsert, usage increments, and tenant isolation', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const expiredAt = new Date('2028-01-01T00:00:00.000Z');

        // 1. 非法 ID / 空列表早退守卫
        expect(await repo.findByIdInTeam({ id: 'bad-id', teamId: teamId1 })).toBeNull();
        expect(await repo.findByIdInTeam({ id: createEntityId(), teamId: 'bad-id' })).toBeNull();
        expect(
          await repo.findByShareIdAndType({ shareId: '', type: PublishChannelEnum.share })
        ).toBeNull();
        expect(await repo.findPublicShareMetaByShareId({ shareId: '' })).toBeNull();
        expect(await repo.findHookUrlByShareId({ shareId: '' })).toBeNull();
        expect(await repo.findPlaygroundConfig({ appId: 'bad-id' })).toBeNull();
        expect(
          await repo.listByAppAndType({
            appId: 'bad-id',
            type: PublishChannelEnum.share
          })
        ).toEqual([]);
        expect(
          await repo.countByTeamAppAndTypes({
            teamId: teamId1,
            appId: appId1,
            types: []
          })
        ).toEqual([]);
        expect(
          await repo.findNamesByTeamAppAndIds({
            teamId: teamId1,
            appId: appId1,
            ids: ['bad-id']
          })
        ).toEqual([]);
        expect(await repo.findPublishSourceRefsByShareIds({ shareIds: ['', ''] })).toEqual([]);
        expect(await repo.findOwnerTransferCandidates({ teamId: 'bad-id', tmbId: tmbId1 })).toEqual(
          []
        );
        expect(
          await repo.updateById({ id: 'bad-id', teamId: teamId1, data: { name: 'x' } })
        ).toBeNull();
        expect(await repo.incrementUsagePointsByShareId({ shareId: '', delta: 5 })).toBe(false);
        expect(await repo.deleteById({ id: 'bad-id', teamId: teamId1 })).toBe(0);
        expect(await repo.deleteByTeam({ teamId: 'bad-id' })).toBe(0);
        expect(await repo.deleteByTeamAndApps({ teamId: teamId1, appIds: [] })).toBe(0);
        expect(await repo.countByTeamAndApps({ teamId: 'bad-id', appIds: [] })).toBe(0);
        expect(await repo.countByTeamAndApps({ teamId: teamId1, appIds: ['bad-id'] })).toBe(0);

        // 写契约拒绝非法输入与空局部更新
        await expect(
          repo.create({
            data: {
              shareId: '',
              teamId: teamId1,
              tmbId: tmbId1,
              appId: appId1,
              type: PublishChannelEnum.share,
              name: 'Empty ShareId'
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            data: {
              shareId: 'bad-team',
              teamId: 'not-an-id',
              tmbId: tmbId1,
              appId: appId1,
              type: PublishChannelEnum.share,
              name: 'Bad Team'
            }
          })
        ).rejects.toThrow();
        // 创建写契约通过 strictEnum 拒绝非法及 'unknown' 渠道类型
        expect(
          CreateOutLinkWriteSchema.safeParse({
            shareId: 'invalid-channel',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: 'legacy_custom_channel',
            name: 'Invalid Channel'
          }).success
        ).toBe(false);
        expect(
          CreateOutLinkWriteSchema.safeParse({
            shareId: 'unknown-channel',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: UNKNOWN_ENUM_VALUE,
            name: 'Unknown Channel'
          }).success
        ).toBe(false);
        await expect(
          repo.create({
            data: {
              shareId: 'invalid-channel-repo',
              teamId: teamId1,
              tmbId: tmbId1,
              appId: appId1,
              type: 'legacy_custom_channel' as PublishChannelEnum,
              name: 'Invalid Channel Repo'
            }
          })
        ).rejects.toThrow();
        await expect(
          repo.updateById({ id: createEntityId(), teamId: teamId1, data: {} })
        ).rejects.toThrow();
        await expect(
          repo.incrementUsagePointsByShareId({ shareId: 'any', delta: Number.NaN })
        ).rejects.toThrow();

        // 2. 创建渠道（大写 ID 归一化、保留缺省字段语义、验证底层 BSON 类型与无 __v）
        const shareLink = await repo.create({
          data: {
            shareId: 'share-main-1',
            teamId: teamId1.toUpperCase(),
            tmbId: tmbId1.toUpperCase(),
            appId: appId1.toUpperCase(),
            type: PublishChannelEnum.share,
            name: 'Public Portal',
            showCite: true,
            showRunningStatus: true,
            canDownloadSource: true,
            isShowBrand: false,
            allowAnonymous: true,
            limit: {
              expiredTime: expiredAt,
              QPM: 120,
              maxUsagePoints: 500,
              hookUrl: 'https://hook.example.com/auth'
            },
            immediateResponse: 'Working on it',
            defaultResponse: 'Fallback reply'
          }
        });
        expect(shareLink.teamId).toBe(teamId1);
        expect(shareLink.tmbId).toBe(tmbId1);
        expect(shareLink.appId).toBe(appId1);
        expect(shareLink.usagePoints).toBe(0);
        expect(shareLink.lastTime).toBeUndefined();
        expect(shareLink.showWholeResponse).toBe(true);
        expect(shareLink.isShowBrand).toBe(false);
        expect(shareLink.allowAnonymous).toBe(true);
        expect(shareLink.limit).toEqual({
          expiredTime: expiredAt,
          QPM: 120,
          maxUsagePoints: 500,
          hookUrl: 'https://hook.example.com/auth'
        });

        const minimalLink = await repo.create({
          data: {
            shareId: 'feishu-main-1',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.feishu,
            name: 'Feishu Bot',
            app: { appId: 'cli_123', appSecret: 'sec_456' }
          }
        });
        const foreignShare = await repo.create({
          data: {
            shareId: 'share-foreign-1',
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId2,
            type: PublishChannelEnum.share,
            name: 'Foreign Share',
            limit: { maxUsagePoints: 0 }
          }
        });

        expect(foreignShare.limit).toEqual({ QPM: 100, maxUsagePoints: 0 });
        expect(minimalLink.limit).toEqual({
          QPM: 100,
          maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
        });
        expect(await repo.findByIdInTeam({ id: minimalLink._id, teamId: teamId1 })).toMatchObject({
          limit: {
            QPM: OUT_LINK_DEFAULT_QPM,
            maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
          }
        });

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          const rawMinimal = await model.collection.findOne({
            _id: new Types.ObjectId(minimalLink._id)
          });
          expect(rawMinimal).not.toBeNull();
          if (rawMinimal === null) {
            throw new Error('Expected raw outlinks document to exist');
          }
          expect(rawMinimal._id).toBeInstanceOf(Types.ObjectId);
          expect(rawMinimal.teamId).toBeInstanceOf(Types.ObjectId);
          expect(rawMinimal.tmbId).toBeInstanceOf(Types.ObjectId);
          expect(rawMinimal.appId).toBeInstanceOf(Types.ObjectId);
          expect(Object.hasOwn(rawMinimal, '__v')).toBe(false);
          expect(Object.hasOwn(rawMinimal, 'isShowBrand')).toBe(false);
          expect(Object.hasOwn(rawMinimal, 'allowAnonymous')).toBe(false);
          expect(rawMinimal.limit).toEqual({
            QPM: OUT_LINK_DEFAULT_QPM,
            maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
          });
          expect(Object.hasOwn(rawMinimal, 'lastTime')).toBe(false);
        }

        // 3. 精确读与窄投影读
        expect(
          await repo.findByIdInTeam({
            id: shareLink._id.toUpperCase(),
            teamId: teamId1,
            useReadReplica: true
          })
        ).toEqual(shareLink);
        expect(await repo.findByIdInTeam({ id: shareLink._id, teamId: teamId2 })).toBeNull();

        expect(
          await repo.findByShareIdAndType({
            shareId: 'share-main-1',
            type: PublishChannelEnum.share
          })
        ).toEqual(shareLink);
        expect(
          await repo.findByShareIdAndType({
            shareId: 'share-main-1',
            type: PublishChannelEnum.feishu
          })
        ).toBeNull();

        // 公开分享页元数据窄读：只返回 share 渠道且不含第三方凭据或无关字段
        const publicMeta = await repo.findPublicShareMetaByShareId({ shareId: 'share-main-1' });
        expect(publicMeta).toEqual({
          _id: shareLink._id,
          appId: appId1,
          canDownloadSource: true,
          showCite: true,
          showFullText: false,
          showRunningStatus: true,
          showSkillReferences: false
        });
        expect(Object.keys(publicMeta ?? {}).sort()).toEqual([
          '_id',
          'appId',
          'canDownloadSource',
          'showCite',
          'showFullText',
          'showRunningStatus',
          'showSkillReferences'
        ]);
        expect(await repo.findPublicShareMetaByShareId({ shareId: 'feishu-main-1' })).toBeNull();

        expect(await repo.findHookUrlByShareId({ shareId: 'share-main-1' })).toBe(
          'https://hook.example.com/auth'
        );
        expect(await repo.findHookUrlByShareId({ shareId: 'feishu-main-1' })).toBeNull();

        // 列表按 _id 倒序（按 appId + type 保持基线 1:1 作用域）与分类聚合计数
        const secondShare = await repo.create({
          data: {
            shareId: 'share-main-2',
            teamId: teamId1,
            tmbId: tmbId2,
            appId: appId1,
            type: PublishChannelEnum.share,
            name: 'Second Portal'
          }
        });
        const listedShares = await repo.listByAppAndType({
          appId: appId1,
          type: PublishChannelEnum.share
        });
        expect(listedShares.map((item) => item._id)).toEqual([secondShare._id, shareLink._id]);

        const counts = await repo.countByTeamAppAndTypes({
          teamId: teamId1,
          appId: appId1,
          types: [
            PublishChannelEnum.share,
            PublishChannelEnum.share,
            PublishChannelEnum.feishu,
            PublishChannelEnum.wecom
          ]
        });
        expect(counts.sort((a, b) => a.type.localeCompare(b.type))).toEqual([
          { type: PublishChannelEnum.feishu, count: 1 },
          { type: PublishChannelEnum.share, count: 2 }
        ]);

        // 4. 局部更新：仅写显式传入字段，绝不抹除未提交存量字段，且跨租户拒绝
        expect(
          await repo.updateById({
            id: shareLink._id,
            teamId: teamId2,
            data: { name: 'Cross Team Hijack' }
          })
        ).toBeNull();

        const partialResult = await repo.updateById({
          id: shareLink._id,
          teamId: teamId1,
          data: { isShowBrand: true }
        });
        expect(partialResult).toEqual({ shareId: 'share-main-1' });
        expect(Object.keys(partialResult ?? {})).toEqual(['shareId']);

        const afterPartial = await repo.findByIdInTeam({ id: shareLink._id, teamId: teamId1 });
        expect(afterPartial).toEqual({
          ...shareLink,
          isShowBrand: true
        });

        // 显式 app: null 兼容：创建与局部更新区分省略字段（保留既有 app）与显式 null（清空 app）
        const shareWithNullApp = await repo.create({
          data: {
            shareId: 'share-null-app-1',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.share,
            name: 'Share Null App',
            app: null
          }
        });
        expect(shareWithNullApp.app).toBeUndefined();

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          const rawNullAppCreated = await model.collection.findOne({
            _id: new Types.ObjectId(shareWithNullApp._id)
          });
          expect(rawNullAppCreated?.app).toBeNull();
        }

        await repo.updateById({
          id: minimalLink._id,
          teamId: teamId1,
          data: { name: 'Feishu Renamed Without Touching App' }
        });
        expect((await repo.findByIdInTeam({ id: minimalLink._id, teamId: teamId1 }))?.app).toEqual({
          appId: 'cli_123',
          appSecret: 'sec_456'
        });

        expect(
          await repo.updateById({
            id: minimalLink._id,
            teamId: teamId1,
            data: { app: null }
          })
        ).toEqual({ shareId: 'feishu-main-1' });
        expect(
          (await repo.findByIdInTeam({ id: minimalLink._id, teamId: teamId1 }))?.app
        ).toBeUndefined();

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          const rawClearedApp = await model.collection.findOne({
            _id: new Types.ObjectId(minimalLink._id)
          });
          expect(rawClearedApp?.app).toBeNull();
        }
        expect(await repo.deleteById({ id: shareWithNullApp._id, teamId: teamId1 })).toBe(1);

        // 限额按字段更新，空补丁和未传字段均保留原值；设置新 expiredTime 验证 ISO Date 往返，无 tx 非法 appId 必须 fail-closed
        const invalidAppIdErr = await repo
          .countByAppAndType({ appId: 'bad-id', type: PublishChannelEnum.share })
          .catch((error: unknown) => error);
        if (ctx.dialect === 'mongo') {
          expect(invalidAppIdErr).toBeInstanceOf(Error);
          expect((invalidAppIdErr as Error).name).toBe('BSONError');
          expect((invalidAppIdErr as Error).message).toMatch(/24 character hex string/i);
        } else {
          expect(invalidAppIdErr).toBeInstanceOf(z.ZodError);
          const zodErr = invalidAppIdErr as z.ZodError;
          expect(
            zodErr.issues.some((issue) =>
              issue.path.length > 0
                ? issue.path.includes('appId')
                : /entityid|24.*hex|invalid/i.test(issue.message)
            )
          ).toBe(true);
        }

        const target = { id: shareLink._id, teamId: teamId1 };
        const renewedExpiry = new Date('2029-05-01T12:34:56.789Z');
        await repo.updateById({
          ...target,
          data: { limit: { QPM: 30, expiredTime: renewedExpiry } }
        });
        const edited = await repo.findByIdInTeam(target);
        expect(edited?.limit).toEqual({
          ...shareLink.limit,
          QPM: 30,
          expiredTime: renewedExpiry
        });
        expect(edited?.limit?.expiredTime).toBeInstanceOf(Date);
        expect(edited?.name).toBe('Public Portal');
        expect(edited?.allowAnonymous).toBe(true);
        await repo.updateById({ ...target, data: { limit: {} } });
        expect((await repo.findByIdInTeam(target))?.limit).toEqual(edited?.limit);

        // 写后窄返回 { shareId } 不受同一文档其他历史脏字段干扰
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          await model.collection.updateOne(
            { _id: new Types.ObjectId(secondShare._id) },
            { $set: { usagePoints: 'corrupted-legacy-string' } }
          );
        }
        expect(
          await repo.updateById({
            id: secondShare._id,
            teamId: teamId1,
            data: { name: 'Still Updatable' }
          })
        ).toEqual({ shareId: 'share-main-2' });

        // 5. Playground upsert：首访建记录，后续按 appId 原地更新 6 个开关且保留原有 shareId/teamId/tmbId/name/usagePoints
        expect(await repo.findPlaygroundConfig({ appId: appId1 })).toBeNull();
        await repo.upsertPlaygroundConfig({
          data: {
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            showRunningStatus: false,
            showSkillReferences: true,
            showCite: false,
            showFullText: true,
            canDownloadSource: false,
            showWholeResponse: false
          }
        });
        expect(await repo.findPlaygroundConfig({ appId: appId1 })).toEqual({
          showRunningStatus: false,
          showSkillReferences: true,
          showCite: false,
          showFullText: true,
          canDownloadSource: false,
          showWholeResponse: false
        });
        expect(await repo.findPlaygroundConfig({ appId: appId2 })).toBeNull();

        await repo.incrementUsagePointsByShareId({
          shareId: `playground-${appId1}`,
          delta: 3.5,
          lastTime: new Date('2026-12-08T01:00:00.000Z')
        });
        // 即使跨团队会话触发 upsert，仍按 (appId, playground) 原地更新且保留原 teamId/tmbId，不产生重复文档
        await repo.upsertPlaygroundConfig({
          data: {
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId1,
            showRunningStatus: true,
            showSkillReferences: false,
            showCite: true,
            showFullText: false,
            canDownloadSource: true,
            showWholeResponse: true
          }
        });
        const playgroundFull = await repo.findByShareIdAndType({
          shareId: `playground-${appId1}`,
          type: PublishChannelEnum.playground
        });
        expect(playgroundFull?.teamId).toBe(teamId1);
        expect(playgroundFull?.tmbId).toBe(tmbId1);
        expect(playgroundFull?.name).toBe('Playground Chat');
        expect(playgroundFull?.usagePoints).toBe(3.5);
        expect(playgroundFull?.limit).toEqual({
          QPM: OUT_LINK_DEFAULT_QPM,
          maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
        });
        expect(playgroundFull?.showRunningStatus).toBe(true);
        expect(playgroundFull?.showWholeResponse).toBe(true);
        expect(
          await repo.countByAppAndType({
            appId: appId1,
            type: PublishChannelEnum.playground
          })
        ).toBe(1);

        // 6. incrementUsagePointsByShareId：兼容历史 null / 缺失 usagePoints
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          await model.collection.updateOne(
            { _id: new Types.ObjectId(shareLink._id) },
            { $set: { usagePoints: null } }
          );
        } else {
          const obExecutor = getOceanBaseExecutor({ runtime: getDbRuntime() });
          await sql`UPDATE \`outlinks\` SET \`usage_points\` = NULL WHERE \`_id\` = ${shareLink._id}`.execute(
            obExecutor
          );
        }
        const usedAt = new Date('2026-12-08T02:00:00.000Z');
        expect(
          await repo.incrementUsagePointsByShareId({
            shareId: 'share-main-1',
            delta: 12.5,
            lastTime: usedAt
          })
        ).toBe(true);
        expect(
          await repo.incrementUsagePointsByShareId({
            shareId: 'missing-share',
            delta: 1
          })
        ).toBe(false);
        const afterUsage = await repo.findByIdInTeam({ id: shareLink._id, teamId: teamId1 });
        expect(afterUsage?.usagePoints).toBe(12.5);
        expect(afterUsage?.lastTime).toEqual(usedAt);

        // 6.1 重复 shareId 时单行条件更新仅命中 1 行（对齐 Mongo updateOne）
        const dupA = await repo.create({
          data: {
            shareId: 'dup-share-inc',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.share,
            name: 'Dup Inc A'
          }
        });
        const dupB = await repo.create({
          data: {
            shareId: 'dup-share-inc',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.share,
            name: 'Dup Inc B'
          }
        });
        expect(
          await repo.incrementUsagePointsByShareId({ shareId: 'dup-share-inc', delta: 5 })
        ).toBe(true);
        const dupPoints = [
          (await repo.findByIdInTeam({ id: dupA._id, teamId: teamId1 }))?.usagePoints,
          (await repo.findByIdInTeam({ id: dupB._id, teamId: teamId1 }))?.usagePoints
        ].sort((a, b) => (a ?? 0) - (b ?? 0));
        expect(dupPoints).toEqual([0, 5]);
        expect(await repo.deleteById({ id: dupA._id, teamId: teamId1 })).toBe(1);
        expect(await repo.deleteById({ id: dupB._id, teamId: teamId1 })).toBe(1);

        // 7. 删除租户隔离：countByTeamAndApps / deleteById / deleteByTeamAndApps / deleteByTeam
        expect(
          await repo.countByTeamAndApps({
            teamId: teamId1.toUpperCase(),
            appIds: [appId1.toUpperCase(), appId1, 'bad-id']
          })
        ).toBe(4);
        expect(
          await repo.countByTeamAndApps({
            teamId: teamId2,
            appIds: [appId1]
          })
        ).toBe(0);
        expect(
          await repo.countByTeamAndApps({
            teamId: teamId2,
            appIds: [appId2]
          })
        ).toBe(1);
        expect(
          await repo.countByTeamAndApps({
            teamId: teamId1,
            appIds: [createEntityId()]
          })
        ).toBe(0);

        expect(await repo.deleteById({ id: shareLink._id, teamId: teamId2 })).toBe(0);
        expect(await repo.deleteById({ id: shareLink._id, teamId: teamId1 })).toBe(1);
        expect(await repo.findByIdInTeam({ id: shareLink._id, teamId: teamId1 })).toBeNull();

        expect(await repo.deleteByTeamAndApps({ teamId: teamId2, appIds: [appId1] })).toBe(0);
        expect(await repo.deleteByTeamAndApps({ teamId: teamId1, appIds: [appId1] })).toBe(3);
        expect(await repo.findByIdInTeam({ id: foreignShare._id, teamId: teamId2 })).not.toBeNull();
        expect(await repo.deleteByTeam({ teamId: teamId2 })).toBe(1);
        expect(await repo.findByIdInTeam({ id: foreignShare._id, teamId: teamId2 })).toBeNull();
      });

      it('counts more than 500 unique appIds across query chunks and matches delete scope', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const firstAppId = createEntityId();
        const lastAppId = createEntityId();
        const crossChunkAppIds = [
          firstAppId,
          ...Array.from({ length: DEFAULT_MONGO_INSERT_CHUNK_SIZE - 1 }, () => createEntityId()),
          lastAppId
        ];
        expect(crossChunkAppIds).toHaveLength(DEFAULT_MONGO_INSERT_CHUNK_SIZE + 1);

        await repo.create({
          data: {
            shareId: 'chunk-share-first',
            teamId,
            tmbId,
            appId: firstAppId,
            type: PublishChannelEnum.share,
            name: 'Chunk Share First'
          }
        });
        await repo.create({
          data: {
            shareId: 'chunk-share-last',
            teamId,
            tmbId,
            appId: lastAppId,
            type: PublishChannelEnum.share,
            name: 'Chunk Share Last'
          }
        });

        expect(
          await repo.countByTeamAndApps({
            teamId,
            appIds: crossChunkAppIds.slice(0, DEFAULT_MONGO_INSERT_CHUNK_SIZE)
          })
        ).toBe(1);
        expect(await repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })).toBe(2);
        expect(await repo.deleteByTeamAndApps({ teamId, appIds: crossChunkAppIds })).toBe(2);
        expect(await repo.countByTeamAndApps({ teamId, appIds: crossChunkAppIds })).toBe(0);
      });

      it('clears only expiredTime when updating an MCP link expiry', async () => {
        const teamId = createEntityId();
        const link = await repo.create({
          data: {
            shareId: 'mcp-expiry-only',
            teamId,
            tmbId: createEntityId(),
            appId: createEntityId(),
            type: PublishChannelEnum.mcp,
            name: 'Support MCP',
            app: { toolName: 'ask_support', description: 'Ask support' },
            limit: {
              expiredTime: new Date('2028-01-01T00:00:00.000Z'),
              QPM: 30,
              maxUsagePoints: 100
            }
          }
        });
        const target = { id: link._id, teamId };

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          const findOneAndUpdate = vi.spyOn(model, 'findOneAndUpdate');
          try {
            await expect(
              repo.updateMcpById({ ...target, data: { limit: { expiredTime: null } } })
            ).resolves.toEqual({ shareId: link.shareId });
            expect(findOneAndUpdate).toHaveBeenCalledExactlyOnceWith(
              expect.anything(),
              [{ $unset: 'limit.expiredTime' }],
              expect.anything()
            );
          } finally {
            findOneAndUpdate.mockRestore();
          }
        } else {
          await expect(
            repo.updateMcpById({ ...target, data: { limit: { expiredTime: null } } })
          ).resolves.toEqual({ shareId: link.shareId });
        }

        expect(await repo.findByIdInTeam(target)).toEqual({
          ...link,
          limit: { QPM: 30, maxUsagePoints: 100 }
        });
      });

      it('enforces global partial uniqueness on wecom_websocket app.botId across teams on create and updateById', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const expiredTime = new Date('2028-06-01T00:00:00.000Z');

        const botA = await repo.create({
          data: {
            shareId: 'ws-bot-a',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'WeCom WS Bot A',
            limit: { expiredTime },
            app: {
              botId: 'aib_unique_001',
              secret: 'sec_a',
              connectionStatus: 'connected',
              connectionStatusMeta: { pod: 'worker-1' }
            }
          }
        });
        expect(botA.limit?.expiredTime).toEqual(expiredTime);
        expect(botA.app).toEqual({
          botId: 'aib_unique_001',
          secret: 'sec_a',
          connectionStatus: 'connected',
          connectionStatusMeta: { pod: 'worker-1' }
        });

        // 跨团队创建同 botId 的 wecom_websocket 必须映射为 OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        const createConflict = await repo
          .create({
            data: {
              shareId: 'ws-bot-a-dup',
              teamId: teamId2,
              tmbId: tmbId2,
              appId: appId2,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Dup Bot',
              app: { botId: 'aib_unique_001', secret: 'sec_dup' }
            }
          })
          .catch((error: unknown) => error);
        expect(createConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(createConflict).toMatchObject({
          table: OutLinkCollectionName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });

        // 重复 _id 冲突不得被误判为 botId 唯一冲突
        const idConflict = await repo
          .create({
            data: {
              _id: botA._id,
              shareId: 'ws-bot-id-dup',
              teamId: teamId1,
              tmbId: tmbId1,
              appId: appId1,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Dup ID',
              app: { botId: 'aib_unique_other', secret: 'sec_other' }
            }
          })
          .catch((error: unknown) => error);
        expect(idConflict).toBeInstanceOf(DbUniqueConflictError);
        expect((idConflict as DbUniqueConflictError).constraint).not.toBe(
          OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        );

        // 非 wecom_websocket 渠道允许相同 app.botId（局部唯一索引）
        const legacyWecom = await repo.create({
          data: {
            shareId: 'wecom-webhook-1',
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId2,
            type: PublishChannelEnum.wecom,
            name: 'Legacy WeCom',
            app: { botId: 'aib_unique_001' }
          }
        });
        expect(legacyWecom.type).toBe(PublishChannelEnum.wecom);

        // updateById 碰撞其他团队 wecom_websocket botId 时抛出明确冲突且保持原记录不被破坏
        const botB = await repo.create({
          data: {
            shareId: 'ws-bot-b',
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId2,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'WeCom WS Bot B',
            app: { botId: 'aib_unique_002', secret: 'sec_b' }
          }
        });
        const updateConflict = await repo
          .updateById({
            id: botB._id,
            teamId: teamId2,
            data: {
              name: 'Should Not Persist',
              app: { botId: 'aib_unique_001', secret: 'sec_b' }
            }
          })
          .catch((error: unknown) => error);
        expect(updateConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(updateConflict).toMatchObject({
          table: OutLinkCollectionName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });
        const untouchedBotB = await repo.findByIdInTeam({ id: botB._id, teamId: teamId2 });
        expect(untouchedBotB?.name).toBe('WeCom WS Bot B');
        expect(untouchedBotB?.app).toEqual({ botId: 'aib_unique_002', secret: 'sec_b' });

        // 删除后可重新绑定原 botId；清空 app: null 同样释放 wecom_bot_id
        expect(await repo.deleteById({ id: botA._id, teamId: teamId1 })).toBe(1);
        const rebound = await repo.create({
          data: {
            shareId: 'ws-bot-rebound',
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId2,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Rebound Bot',
            app: { botId: 'aib_unique_001', secret: 'sec_new' }
          }
        });
        expect(rebound.shareId).toBe('ws-bot-rebound');

        await repo.updateById({ id: rebound._id, teamId: teamId2, data: { app: null } });
        const reboundAfterNull = await repo.create({
          data: {
            shareId: 'ws-bot-rebound-2',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Rebound After Null',
            app: { botId: 'aib_unique_001', secret: 'sec_new_2' }
          }
        });
        expect(reboundAfterNull.shareId).toBe('ws-bot-rebound-2');

        // 两条 wecom_websocket 依次清空 app（缺失/null botId）时第二条必须冲突，避免 NULL != NULL 漏拦截
        const clearToNullConflict = await repo
          .updateById({
            id: botB._id,
            teamId: teamId2,
            data: { name: 'Should Not Clear', app: null }
          })
          .catch((error: unknown) => error);
        expect(clearToNullConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(clearToNullConflict).toMatchObject({
          table: OutLinkCollectionName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });
        const stillIntactBotB = await repo.findByIdInTeam({ id: botB._id, teamId: teamId2 });
        expect(stillIntactBotB?.name).toBe('WeCom WS Bot B');
        expect(stillIntactBotB?.app).toEqual({ botId: 'aib_unique_002', secret: 'sec_b' });

        // 创建阶段同样拦截重复缺失/null botId；但允许空串 '' 与 null 并存（对齐 Mongo），且两条空串互相冲突
        const createNullConflict = await repo
          .create({
            data: {
              shareId: 'ws-bot-null-dup',
              teamId: teamId1,
              tmbId: tmbId1,
              appId: appId1,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Null Bot Dup',
              app: null
            }
          })
          .catch((error: unknown) => error);
        expect(createNullConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(createNullConflict).toMatchObject({
          table: OutLinkCollectionName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });

        await repo.create({
          data: {
            shareId: 'ws-bot-empty-str-1',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Empty String Bot 1',
            app: { botId: '' }
          }
        });
        const emptyStrConflict = await repo
          .create({
            data: {
              shareId: 'ws-bot-empty-str-2',
              teamId: teamId2,
              tmbId: tmbId2,
              appId: appId2,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Empty String Bot 2',
              app: { botId: '' }
            }
          })
          .catch((error: unknown) => error);
        expect(emptyStrConflict).toBeInstanceOf(DbUniqueConflictError);
        expect(emptyStrConflict).toMatchObject({
          table: OutLinkCollectionName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });

        // 非 wecom_websocket 渠道允许多个 app: null
        const nonWsNullA = await repo.create({
          data: {
            shareId: 'share-null-app-a',
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            type: PublishChannelEnum.share,
            name: 'Share Null A',
            app: null
          }
        });
        const nonWsNullB = await repo.create({
          data: {
            shareId: 'share-null-app-b',
            teamId: teamId2,
            tmbId: tmbId2,
            appId: appId2,
            type: PublishChannelEnum.share,
            name: 'Share Null B',
            app: null
          }
        });
        expect(nonWsNullA.shareId).toBe('share-null-app-a');
        expect(nonWsNullB.shareId).toBe('share-null-app-b');
        await repo.updateById({ id: legacyWecom._id, teamId: teamId2, data: { app: null } });
        await repo.updateById({ id: nonWsNullA._id, teamId: teamId1, data: { app: null } });
      });

      it('normalizes legacy numeric/null rows while preserving runtime absence semantics, and fails fast on authoritative reads', async () => {
        const { Decimal128, Int32, Long } = mongo.BSON;
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const legacyId = createEntityId();
        const legacyNullLimitId = createEntityId();
        const explicitFalseId = createEntityId();
        const playgroundLegacyId = createEntityId();
        const unknownTypeId = createEntityId();
        const corruptRefId = createEntityId();
        const corruptTransferId = createEntityId();
        const healthyListId = createEntityId();
        const corruptListId = createEntityId();

        // 1. 历史数值 / null 字段兼容：保留展示开关与 limit.QPM / maxUsagePoints 的 undefined 缺省语义
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyId),
                  shareId: 'legacy-bson-share',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.share,
                  name: null,
                  usagePoints: Decimal128.fromString('15.25'),
                  lastTime: null,
                  showRunningStatus: null,
                  showSkillReferences: null,
                  showCite: null,
                  showFullText: null,
                  canDownloadSource: null,
                  showWholeResponse: null,
                  isShowBrand: null,
                  allowAnonymous: null,
                  limit: {
                    QPM: new Int32(250),
                    maxUsagePoints: Long.fromNumber(900),
                    expiredTime: null,
                    hookUrl: null
                  },
                  responseDetail: true,
                  showNodeStatus: false,
                  showRawSource: true
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: legacyId,
                  share_id: 'legacy-bson-share',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.share,
                  name: null,
                  usage_points: 15.25,
                  last_time: null,
                  show_running_status: null,
                  show_skill_references: null,
                  show_cite: null,
                  show_full_text: null,
                  can_download_source: null,
                  show_whole_response: null,
                  is_show_brand: null,
                  allow_anonymous: null,
                  limit_config: JSON.stringify({
                    QPM: 250,
                    maxUsagePoints: 900,
                    expiredTime: null,
                    hookUrl: null
                  }),
                  response_detail: 1,
                  show_node_status: 0,
                  show_raw_source: 1,
                  wecom_bot_id: `other:${legacyId}`
                }
              }
        );

        const legacyDto = await repo.findByIdInTeam({ id: legacyId, teamId });
        expect(legacyDto).toEqual({
          _id: legacyId,
          shareId: 'legacy-bson-share',
          teamId,
          tmbId,
          appId,
          type: PublishChannelEnum.share,
          name: '',
          usagePoints: 15.25,
          lastTime: undefined,
          showRunningStatus: undefined,
          showSkillReferences: undefined,
          showCite: undefined,
          showFullText: undefined,
          canDownloadSource: undefined,
          showWholeResponse: undefined,
          isShowBrand: undefined,
          allowAnonymous: undefined,
          limit: {
            QPM: 250,
            maxUsagePoints: 900,
            expiredTime: undefined,
            hookUrl: undefined
          },
          app: undefined,
          immediateResponse: undefined,
          defaultResponse: undefined,
          responseDetail: true,
          showNodeStatus: false,
          showRawSource: true
        });

        // 存量缺失展示开关与 limit.QPM: null / maxUsagePoints: null 必须保留 undefined，同时精确区分显式 false / 0
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyNullLimitId),
                  shareId: 'legacy-null-limit-share',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.share,
                  name: 'Legacy Null Limit',
                  limit: {
                    QPM: null,
                    maxUsagePoints: null
                  }
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: legacyNullLimitId,
                  share_id: 'legacy-null-limit-share',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.share,
                  name: 'Legacy Null Limit',
                  limit_config: JSON.stringify({
                    QPM: null,
                    maxUsagePoints: null
                  }),
                  wecom_bot_id: `other:${legacyNullLimitId}`
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(explicitFalseId),
                  shareId: 'explicit-false-share',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.share,
                  name: 'Explicit False',
                  showRunningStatus: false,
                  limit: {
                    QPM: 0,
                    maxUsagePoints: 0
                  }
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: explicitFalseId,
                  share_id: 'explicit-false-share',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.share,
                  name: 'Explicit False',
                  show_running_status: 0,
                  limit_config: JSON.stringify({
                    QPM: 0,
                    maxUsagePoints: 0
                  }),
                  wecom_bot_id: `other:${explicitFalseId}`
                }
              }
        );

        const legacyNullLimitDto = await repo.findByShareIdAndType({
          shareId: 'legacy-null-limit-share',
          type: PublishChannelEnum.share
        });
        expect(legacyNullLimitDto?.showRunningStatus).toBeUndefined();
        expect(legacyNullLimitDto?.limit).toEqual({
          QPM: undefined,
          maxUsagePoints: undefined,
          expiredTime: undefined,
          hookUrl: undefined
        });

        const explicitFalseDto = await repo.findByShareIdAndType({
          shareId: 'explicit-false-share',
          type: PublishChannelEnum.share
        });
        expect(explicitFalseDto?.showRunningStatus).toBe(false);
        expect(explicitFalseDto?.limit).toEqual({
          QPM: 0,
          maxUsagePoints: 0,
          expiredTime: undefined,
          hookUrl: undefined
        });

        // Decimal128 与 incrementUsagePointsByShareId 对称累加
        expect(
          await repo.incrementUsagePointsByShareId({
            shareId: 'legacy-bson-share',
            delta: 4.75
          })
        ).toBe(true);
        expect((await repo.findByIdInTeam({ id: legacyId, teamId }))?.usagePoints).toBe(20);

        // 2. Playground 历史缺失布尔字段必须保留 undefined，不能被默认成 false
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(playgroundLegacyId),
                  shareId: `playground-${appId}`,
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.playground,
                  name: 'Legacy Playground',
                  showCite: false
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: playgroundLegacyId,
                  share_id: `playground-${appId}`,
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.playground,
                  name: 'Legacy Playground',
                  show_cite: 0,
                  wecom_bot_id: `other:${playgroundLegacyId}`
                }
              }
        );
        expect(await repo.findPlaygroundConfig({ appId })).toEqual({
          showRunningStatus: undefined,
          showSkillReferences: undefined,
          showCite: false,
          showFullText: undefined,
          canDownloadSource: undefined,
          showWholeResponse: undefined
        });

        // 3. findPublishSourceRefsByShareIds（权威迁移读）：未知 type 降级为 undefined，坏外键 Fail-Fast 抛 DbRecordCorruptedError
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(unknownTypeId),
                  shareId: 'legacy-unknown-type',
                  teamId: new Types.ObjectId(teamId),
                  appId: new Types.ObjectId(appId),
                  tmbId: new Types.ObjectId(tmbId),
                  type: 'legacy_custom_channel',
                  name: 'Unknown Channel'
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: unknownTypeId,
                  share_id: 'legacy-unknown-type',
                  team_id: teamId,
                  app_id: appId,
                  tmb_id: tmbId,
                  type: 'legacy_custom_channel',
                  name: 'Unknown Channel',
                  wecom_bot_id: `other:${unknownTypeId}`
                }
              }
        );
        expect(
          await repo.findPublishSourceRefsByShareIds({
            shareIds: ['legacy-unknown-type', 'legacy-unknown-type']
          })
        ).toEqual([
          {
            _id: unknownTypeId,
            shareId: 'legacy-unknown-type',
            teamId,
            appId,
            type: undefined
          }
        ]);

        // 完整记录读、名称窄读与分组计数读契约对未知历史渠道类型回退为 'unknown' 而非炸读，且已知类型聚合不受未知历史记录污染
        expect(await repo.findByIdInTeam({ id: unknownTypeId, teamId })).toMatchObject({
          _id: unknownTypeId,
          shareId: 'legacy-unknown-type',
          teamId,
          appId,
          name: 'Unknown Channel',
          type: UNKNOWN_ENUM_VALUE
        });
        expect(
          await repo.findNamesByTeamAppAndIds({
            teamId,
            appId,
            ids: [unknownTypeId, legacyId]
          })
        ).toEqual(
          expect.arrayContaining([
            { _id: unknownTypeId, name: 'Unknown Channel', type: UNKNOWN_ENUM_VALUE },
            { _id: legacyId, name: '', type: PublishChannelEnum.share }
          ])
        );
        expect(
          OutLinkTypeCountReadSchema.parse({ type: 'legacy_custom_channel', count: 3 })
        ).toEqual({
          type: UNKNOWN_ENUM_VALUE,
          count: 3
        });
        expect(
          await repo.countByTeamAppAndTypes({
            teamId,
            appId,
            types: [PublishChannelEnum.share]
          })
        ).toEqual([{ type: PublishChannelEnum.share, count: 3 }]);

        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(corruptRefId),
                  shareId: 'corrupt-team-ref',
                  teamId: 'not-an-object-id',
                  appId: new Types.ObjectId(appId),
                  tmbId: new Types.ObjectId(tmbId),
                  type: PublishChannelEnum.share,
                  name: 'Corrupt Ref'
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: corruptRefId,
                  share_id: 'corrupt-team-ref',
                  team_id: 'not-an-object-id',
                  app_id: appId,
                  tmb_id: tmbId,
                  type: PublishChannelEnum.share,
                  name: 'Corrupt Ref',
                  wecom_bot_id: `other:${corruptRefId}`
                }
              }
        );
        await expect(
          repo.findPublishSourceRefsByShareIds({ shareIds: ['corrupt-team-ref'] })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 4. findOwnerTransferCandidates（权威交接读）：仅投影 _id/appId，坏 appId 必须 Fail-Fast
        const otherTmbId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(corruptTransferId),
                  shareId: 'corrupt-transfer',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(otherTmbId),
                  appId: 'broken-app-id',
                  type: PublishChannelEnum.share,
                  name: 'Broken Transfer Row'
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: corruptTransferId,
                  share_id: 'corrupt-transfer',
                  team_id: teamId,
                  tmb_id: otherTmbId,
                  app_id: 'broken-app-id',
                  type: PublishChannelEnum.share,
                  name: 'Broken Transfer Row',
                  wecom_bot_id: `other:${corruptTransferId}`
                }
              }
        );
        await expect(
          repo.findOwnerTransferCandidates({ teamId, tmbId: otherTmbId })
        ).rejects.toBeInstanceOf(DbRecordCorruptedError);

        // 5. listByAppAndType（非权威列表读）：Warn & Skip 损坏行，保留健康行
        const listAppId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(healthyListId),
                  shareId: 'healthy-list-row',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(listAppId),
                  type: PublishChannelEnum.dingtalk,
                  name: 'Healthy'
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: healthyListId,
                  share_id: 'healthy-list-row',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: listAppId,
                  type: PublishChannelEnum.dingtalk,
                  name: 'Healthy',
                  wecom_bot_id: `other:${healthyListId}`
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(corruptListId),
                  shareId: '',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(listAppId),
                  type: PublishChannelEnum.dingtalk,
                  name: 'Corrupted Empty ShareId'
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: corruptListId,
                  share_id: '',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: listAppId,
                  type: PublishChannelEnum.dingtalk,
                  name: 'Corrupted Empty ShareId',
                  wecom_bot_id: `other:${corruptListId}`
                }
              }
        );
        const listRows = await repo.listByAppAndType({
          appId: listAppId,
          type: PublishChannelEnum.dingtalk
        });
        expect(listRows.map((row) => row._id)).toEqual([healthyListId]);
      });

      it('updates only one matching row for duplicate shareId in WeChat cursor and polling error CAS', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const sharedApp = {
          status: 'online',
          token: 'wx-dup-tok',
          baseUrl: 'https://ilink.example.com',
          loginTime: '2026-12-19T00:00:00.000Z',
          syncBuf: 'buf-0'
        };
        const rowA = await repo.create({
          data: {
            shareId: 'wx-dup-share',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'WX Dup A',
            app: sharedApp
          }
        });
        const rowB = await repo.create({
          data: {
            shareId: 'wx-dup-share',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'WX Dup B',
            app: sharedApp
          }
        });

        const binding = {
          token: 'wx-dup-tok',
          baseUrl: 'https://ilink.example.com',
          loginTime: '2026-12-19T00:00:00.000Z'
        };
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: 'wx-dup-share',
            binding,
            expectedSyncBuf: 'buf-0',
            nextSyncBuf: 'buf-1'
          })
        ).toBe(true);

        const readAppSyncBuf = (app: unknown): string | undefined =>
          typeof app === 'object' &&
          app !== null &&
          'syncBuf' in app &&
          typeof app.syncBuf === 'string'
            ? app.syncBuf
            : undefined;
        const readAppStatus = (app: unknown): string | undefined =>
          typeof app === 'object' &&
          app !== null &&
          'status' in app &&
          typeof app.status === 'string'
            ? app.status
            : undefined;

        const afterCursor = [
          await repo.findByIdInTeam({ id: rowA._id, teamId }),
          await repo.findByIdInTeam({ id: rowB._id, teamId })
        ].map((item) => readAppSyncBuf(item?.app));
        expect(afterCursor.sort()).toEqual(['buf-0', 'buf-1']);

        expect(
          await repo.markWechatPollingError({
            shareId: 'wx-dup-share',
            binding,
            lastError: 'session_expired'
          })
        ).toBe(true);
        const afterErr = [
          await repo.findByIdInTeam({ id: rowA._id, teamId }),
          await repo.findByIdInTeam({ id: rowB._id, teamId })
        ].map((item) => readAppStatus(item?.app));
        expect(afterErr.sort()).toEqual(['error', 'online']);
      });

      it('executes WeChat QR login/binding/logout and polling cursor/error CAS state transitions symmetrically', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        // 构造 app 为 null 的历史微信渠道，验证更新兼容空 app 字段
        const wechatLink = await repo.create({
          data: {
            shareId: 'wechat-cas-1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'WeChat Main'
          }
        });
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          await model.collection.updateOne(
            { _id: new Types.ObjectId(wechatLink._id) },
            { $set: { app: null } }
          );
        } else {
          const obExecutor = getOceanBaseExecutor({ runtime: getDbRuntime() });
          await sql`UPDATE \`outlinks\` SET \`app\` = NULL, \`wechat_is_online\` = 0, \`wechat_token\` = NULL WHERE \`_id\` = ${wechatLink._id}`.execute(
            obExecutor
          );
        }
        const nonWechatLink = await repo.create({
          data: {
            shareId: 'share-not-wechat',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Not WeChat'
          }
        });

        // 1. setWechatQrAttempt：支持 $ 前缀字面量、防跨团队与非微信渠道
        expect(
          await repo.setWechatQrAttempt({
            id: wechatLink._id,
            teamId: otherTeamId,
            attemptId: '$attempt-1'
          })
        ).toBe(false);
        expect(
          await repo.setWechatQrAttempt({
            id: nonWechatLink._id,
            teamId,
            attemptId: '$attempt-1'
          })
        ).toBe(false);
        expect(
          await repo.setWechatQrAttempt({
            id: wechatLink._id,
            teamId,
            attemptId: '$attempt-1'
          })
        ).toBe(true);
        expect((await repo.findByIdInTeam({ id: wechatLink._id, teamId }))?.app).toEqual({
          qrAttemptId: '$attempt-1'
        });

        // 2. confirmWechatBinding：首次 confirmed，重复 already_confirmed（不覆盖 syncBuf），过期/替换 expired
        const bindingPayload = {
          attemptId: '$attempt-1',
          token: 'wx-token-1',
          baseUrl: 'https://ilink.example.com',
          accountId: 'wx-bot-001',
          userId: 'wx-user-001',
          loginTime: '2026-12-08T03:00:00.000Z'
        };
        expect(
          await repo.confirmWechatBinding({
            id: wechatLink._id,
            teamId: otherTeamId,
            data: bindingPayload
          })
        ).toBe('expired');
        expect(
          await repo.confirmWechatBinding({
            id: wechatLink._id,
            teamId,
            data: { ...bindingPayload, attemptId: 'stale-attempt' }
          })
        ).toBe('expired');
        expect(
          await repo.confirmWechatBinding({
            id: wechatLink._id,
            teamId,
            data: bindingPayload
          })
        ).toBe('confirmed');

        // 推进 syncBuf 后重放同一 attemptId：返回 already_confirmed 且绝不重置 syncBuf
        const binding = {
          token: 'wx-token-1',
          baseUrl: 'https://ilink.example.com',
          loginTime: '2026-12-08T03:00:00.000Z'
        };
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: 'wechat-cas-1',
            binding,
            expectedSyncBuf: '',
            nextSyncBuf: 'cursor-1'
          })
        ).toBe(true);
        expect(
          await repo.confirmWechatBinding({
            id: wechatLink._id,
            teamId,
            data: bindingPayload
          })
        ).toBe('already_confirmed');

        // 3. 活跃微信读取、存在性检查与在线扫描（过滤空 token、数组脏 token、离线/异常状态）
        const active = await repo.findActiveWechatByShareId({ shareId: 'wechat-cas-1' });
        expect(active).toEqual({
          _id: wechatLink._id,
          shareId: 'wechat-cas-1',
          app: {
            status: 'online',
            token: 'wx-token-1',
            baseUrl: 'https://ilink.example.com',
            loginTime: '2026-12-08T03:00:00.000Z',
            bindingId: '$attempt-1',
            syncBuf: 'cursor-1'
          }
        });
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wechat-cas-1' })).toBe(true);

        // 注入空 token、数组 token（Mongo $type:'string' 陷阱）、offline 渠道验证均被过滤
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  shareId: 'wechat-empty-token',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.wechat,
                  name: 'Empty Token',
                  app: { status: 'online', token: '' }
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: createEntityId(),
                  share_id: 'wechat-empty-token',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.wechat,
                  name: 'Empty Token',
                  wechat_is_online: 1,
                  wechat_token: '',
                  app: JSON.stringify({ status: 'online', token: '' }),
                  wecom_bot_id: `other:${createEntityId()}`
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  shareId: 'wechat-array-token',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.wechat,
                  name: 'Array Token',
                  app: { status: 'online', token: ['tok-in-array'] }
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: createEntityId(),
                  share_id: 'wechat-array-token',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.wechat,
                  name: 'Array Token',
                  wechat_is_online: 1,
                  wechat_token: null,
                  app: JSON.stringify({ status: 'online', token: ['tok-in-array'] }),
                  wecom_bot_id: `other:${createEntityId()}`
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(),
                  shareId: 'wechat-null-syncbuf',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.wechat,
                  name: 'Missing Optional Fields',
                  app: { status: 'online', token: 'tok-minimal' }
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: createEntityId(),
                  share_id: 'wechat-null-syncbuf',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.wechat,
                  name: 'Missing Optional Fields',
                  wechat_is_online: 1,
                  wechat_token: 'tok-minimal',
                  app: JSON.stringify({ status: 'online', token: 'tok-minimal' }),
                  wecom_bot_id: `other:${createEntityId()}`
                }
              }
        );

        expect(await repo.findActiveWechatByShareId({ shareId: 'wechat-empty-token' })).toBeNull();
        expect(await repo.findActiveWechatByShareId({ shareId: 'wechat-array-token' })).toBeNull();
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wechat-array-token' })).toBe(
          false
        );
        expect((await Array.fromAsync(repo.iterateOnlineWechatShareIds())).sort()).toEqual([
          'wechat-cas-1',
          'wechat-null-syncbuf'
        ]);

        // 4. 缺失/null syncBuf 与 '' syncBuf 严格对称
        const minimalWechat = await repo.findActiveWechatByShareId({
          shareId: 'wechat-null-syncbuf'
        });
        expect(minimalWechat?.app.baseUrl).toBeUndefined();
        expect(minimalWechat?.app.loginTime).toBeUndefined();
        expect(minimalWechat?.app.syncBuf).toBeUndefined();

        expect(
          await repo.existsWechatCursorBinding({
            shareId: 'wechat-null-syncbuf',
            binding: { token: 'tok-minimal' },
            expectedSyncBuf: ''
          })
        ).toBe(false);
        expect(
          await repo.existsWechatCursorBinding({
            shareId: 'wechat-null-syncbuf',
            binding: { token: 'tok-minimal' },
            expectedSyncBuf: undefined
          })
        ).toBe(true);
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: 'wechat-null-syncbuf',
            binding: { token: 'tok-minimal' },
            expectedSyncBuf: undefined,
            nextSyncBuf: 'first-cursor'
          })
        ).toBe(true);

        // 旧游标 / 重绑 token 不匹配均被 CAS 拒绝
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: 'wechat-cas-1',
            binding,
            expectedSyncBuf: 'stale-cursor',
            nextSyncBuf: 'cursor-2'
          })
        ).toBe(false);
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: 'wechat-cas-1',
            binding: { ...binding, token: 'rebound-token' },
            expectedSyncBuf: 'cursor-1',
            nextSyncBuf: 'cursor-2'
          })
        ).toBe(false);

        // 5. markWechatPollingError：校验绑定快照与枚举
        expect(WechatConnectionErrorSchema.safeParse('unknown_error').success).toBe(false);
        expect(
          await repo.markWechatPollingError({
            shareId: 'wechat-cas-1',
            binding: { ...binding, loginTime: 'wrong-login-time' },
            lastError: 'request_failed'
          })
        ).toBe(false);
        expect(
          await repo.markWechatPollingError({
            shareId: 'wechat-cas-1',
            binding,
            lastError: 'request_failed'
          })
        ).toBe(true);
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wechat-cas-1' })).toBe(false);
        expect((await repo.findByIdInTeam({ id: wechatLink._id, teamId }))?.app).toMatchObject({
          status: 'error',
          lastError: 'request_failed'
        });

        // 6. logoutWechatChannel：清除 qrAttemptId、置 offline/空 token、保留 accountId，且兼容 app: null
        expect(await repo.logoutWechatChannel({ id: wechatLink._id, teamId: otherTeamId })).toBe(
          false
        );
        expect(await repo.logoutWechatChannel({ id: nonWechatLink._id, teamId })).toBe(false);
        expect(await repo.logoutWechatChannel({ id: wechatLink._id, teamId })).toBe(true);
        const afterLogout = await repo.findByIdInTeam({ id: wechatLink._id, teamId });
        expect(afterLogout?.app).toEqual({
          token: '',
          baseUrl: 'https://ilink.example.com',
          accountId: 'wx-bot-001',
          userId: 'wx-user-001',
          status: 'offline',
          bindingId: '$attempt-1',
          loginTime: '2026-12-08T03:00:00.000Z',
          syncBuf: 'cursor-1',
          lastError: ''
        });
        expect(
          await repo.confirmWechatBinding({
            id: wechatLink._id,
            teamId,
            data: bindingPayload
          })
        ).toBe('expired');

        // 历史 app: null 微信渠道执行 logoutWechatChannel 不报非对象字段写入错误
        const nullAppWechatId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: OutLinkCollectionName,
                row: {
                  _id: new Types.ObjectId(nullAppWechatId),
                  shareId: 'wechat-logout-null-app',
                  teamId: new Types.ObjectId(teamId),
                  tmbId: new Types.ObjectId(tmbId),
                  appId: new Types.ObjectId(appId),
                  type: PublishChannelEnum.wechat,
                  name: 'Legacy Null App Logout',
                  app: null
                }
              }
            : {
                table: OutLinkTableName,
                row: {
                  _id: nullAppWechatId,
                  share_id: 'wechat-logout-null-app',
                  team_id: teamId,
                  tmb_id: tmbId,
                  app_id: appId,
                  type: PublishChannelEnum.wechat,
                  name: 'Legacy Null App Logout',
                  app: null,
                  wecom_bot_id: `other:${nullAppWechatId}`
                }
              }
        );
        expect(await repo.logoutWechatChannel({ id: nullAppWechatId, teamId })).toBe(true);
        expect((await repo.findByIdInTeam({ id: nullAppWechatId, teamId }))?.app).toEqual({
          status: 'offline',
          token: '',
          lastError: ''
        });
      });

      it('enforces NO-PAD parity for trailing-space wechat status and pure-space token across create and updateById', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const baseFlags = {
          usagePoints: 0,
          showRunningStatus: false,
          showSkillReferences: false,
          showCite: false,
          showFullText: false,
          canDownloadSource: false,
          showWholeResponse: false
        };
        const trailingStatusApp = {
          status: 'online ',
          token: 'tok-pad-status',
          baseUrl: 'https://ilink.example.com',
          loginTime: '2026-12-20T00:00:00.000Z',
          syncBuf: 'buf-0'
        };
        const trailingStatusBinding = {
          token: trailingStatusApp.token,
          baseUrl: trailingStatusApp.baseUrl,
          loginTime: trailingStatusApp.loginTime
        };
        const spaceTokenApp = {
          status: 'online',
          token: ' ',
          baseUrl: 'https://ilink.example.com',
          loginTime: '2026-12-20T01:00:00.000Z',
          syncBuf: 'buf-space-0'
        };
        const spaceTokenBinding = {
          token: spaceTokenApp.token,
          baseUrl: spaceTokenApp.baseUrl,
          loginTime: spaceTokenApp.loginTime
        };

        const createdTrailing = await repo.create({
          data: {
            shareId: 'wx-pad-status-create',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Trailing Status Create',
            ...baseFlags,
            app: trailingStatusApp
          }
        });
        const updatedTrailing = await repo.create({
          data: {
            shareId: 'wx-pad-status-update',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Trailing Status Update',
            ...baseFlags,
            app: { status: 'offline', token: '' }
          }
        });
        await repo.updateById({
          id: updatedTrailing._id,
          teamId,
          data: { app: trailingStatusApp }
        });

        const createdSpace = await repo.create({
          data: {
            shareId: 'wx-space-token-create',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Space Token Create',
            ...baseFlags,
            app: spaceTokenApp
          }
        });
        const updatedSpace = await repo.create({
          data: {
            shareId: 'wx-space-token-update',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Space Token Update',
            ...baseFlags,
            app: { status: 'offline', token: '' }
          }
        });
        await repo.updateById({
          id: updatedSpace._id,
          teamId,
          data: { app: spaceTokenApp }
        });

        const onlineShareIds = await Array.fromAsync(repo.iterateOnlineWechatShareIds());

        // 'online ' 在 create 与 updateById 两条写入路径下都必须与 Mongo NO-PAD 一致地被全部在线查询与条件写拒绝
        for (const item of [
          { shareId: 'wx-pad-status-create', id: createdTrailing._id },
          { shareId: 'wx-pad-status-update', id: updatedTrailing._id }
        ]) {
          expect(onlineShareIds).not.toContain(item.shareId);
          expect(await repo.findActiveWechatByShareId({ shareId: item.shareId })).toBeNull();
          expect(await repo.existsActiveWechatByShareId({ shareId: item.shareId })).toBe(false);
          expect(
            await repo.existsWechatCursorBinding({
              shareId: item.shareId,
              binding: trailingStatusBinding,
              expectedSyncBuf: trailingStatusApp.syncBuf
            })
          ).toBe(false);
          expect(
            await repo.advanceWechatSyncBuf({
              shareId: item.shareId,
              binding: trailingStatusBinding,
              expectedSyncBuf: trailingStatusApp.syncBuf,
              nextSyncBuf: 'buf-should-not-write'
            })
          ).toBe(false);
          expect(
            await repo.markWechatPollingError({
              shareId: item.shareId,
              binding: trailingStatusBinding,
              lastError: 'request_failed'
            })
          ).toBe(false);

          const reloaded = await repo.findByIdInTeam({ id: item.id, teamId });
          expect(reloaded?.app).toEqual(trailingStatusApp);

          if (ctx.dialect === 'oceanbase') {
            const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
            const rawRow = (
              await sql<{
                wechat_is_online: number;
                wechat_token: string | null;
                wechat_sync_buf: string | null;
                app_status: string | null;
                app_sync_buf: string | null;
                app_last_error: string | null;
              }>`
                SELECT \`wechat_is_online\`,
                       \`wechat_token\`,
                       \`wechat_sync_buf\`,
                       JSON_UNQUOTE(JSON_EXTRACT(\`app\`, '$.status')) AS app_status,
                       JSON_UNQUOTE(JSON_EXTRACT(\`app\`, '$.syncBuf')) AS app_sync_buf,
                       JSON_UNQUOTE(JSON_EXTRACT(\`app\`, '$.lastError')) AS app_last_error
                FROM \`outlinks\` WHERE \`_id\` = ${item.id}
              `.execute(obDb)
            ).rows[0];
            expect(rawRow).toEqual({
              wechat_is_online: 0,
              wechat_token: trailingStatusApp.token,
              wechat_sync_buf: trailingStatusApp.syncBuf,
              app_status: 'online ',
              app_sync_buf: trailingStatusApp.syncBuf,
              app_last_error: null
            });
          }
        }

        // 纯空格 token ' ' 是合法非空字符串（OCTET_LENGTH > 0），create 与 updateById 路径均须保留为在线记录
        for (const item of [
          { shareId: 'wx-space-token-create', id: createdSpace._id },
          { shareId: 'wx-space-token-update', id: updatedSpace._id }
        ]) {
          expect(onlineShareIds).toContain(item.shareId);
          expect(await repo.existsActiveWechatByShareId({ shareId: item.shareId })).toBe(true);
          const active = await repo.findActiveWechatByShareId({ shareId: item.shareId });
          expect(active?._id).toBe(item.id);
          expect(active?.app.token).toBe(' ');
          expect(
            await repo.existsWechatCursorBinding({
              shareId: item.shareId,
              binding: spaceTokenBinding,
              expectedSyncBuf: spaceTokenApp.syncBuf
            })
          ).toBe(true);
          expect(
            await repo.advanceWechatSyncBuf({
              shareId: item.shareId,
              binding: spaceTokenBinding,
              expectedSyncBuf: spaceTokenApp.syncBuf,
              nextSyncBuf: 'buf-space-1'
            })
          ).toBe(true);
          expect(
            (await repo.findActiveWechatByShareId({ shareId: item.shareId }))?.app.syncBuf
          ).toBe('buf-space-1');
          expect(
            await repo.markWechatPollingError({
              shareId: item.shareId,
              binding: spaceTokenBinding,
              lastError: 'request_failed'
            })
          ).toBe(true);
          expect(await repo.existsActiveWechatByShareId({ shareId: item.shareId })).toBe(false);
          expect((await repo.findByIdInTeam({ id: item.id, teamId }))?.app).toMatchObject({
            status: 'error',
            token: ' ',
            syncBuf: 'buf-space-1',
            lastError: 'request_failed'
          });
        }
      });

      it('preserves long shareId, wecom botId, and unbounded WeChat fields across create and updateById', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const longShare129 = `s${'a'.repeat(128)}`;
        const longShare513 = `s${'b'.repeat(512)}`;
        const longStatus33 = `st${'x'.repeat(31)}`;
        const longStatus129 = `st${'y'.repeat(127)}`;
        const longLoginTime65 = `lt-${'1'.repeat(62)}`;
        const longBindingId129 = `bd-${'2'.repeat(126)}`;
        const longQrAttemptId129 = `qr-${'3'.repeat(126)}`;
        const longBotId513 = `bot-${'w'.repeat(509)}`;

        for (const shareId of [longShare129, longShare513]) {
          const created = await repo.create({
            data: {
              shareId,
              teamId,
              tmbId,
              appId,
              type: PublishChannelEnum.share,
              name: 'Long Share'
            }
          });
          expect((await repo.findByIdInTeam({ id: created._id, teamId }))?.shareId).toBe(shareId);
          expect(
            (await repo.findByShareIdAndType({ shareId, type: PublishChannelEnum.share }))?._id
          ).toBe(created._id);
          expect((await repo.findPublicShareMetaByShareId({ shareId }))?._id).toBe(created._id);
          expect(
            (await repo.findPublishSourceRefsByShareIds({ shareIds: [shareId] })).map((r) => r._id)
          ).toEqual([created._id]);
          expect(await repo.incrementUsagePointsByShareId({ shareId, delta: 2 })).toBe(true);
        }

        const longWechatApp33 = {
          status: longStatus33,
          token: 'tok-long-33',
          loginTime: longLoginTime65,
          bindingId: longBindingId129,
          qrAttemptId: longQrAttemptId129
        };
        const longWechatApp129 = {
          status: longStatus129,
          token: 'tok-long-129',
          loginTime: longLoginTime65,
          bindingId: longBindingId129,
          qrAttemptId: longQrAttemptId129
        };

        const wxCreated = await repo.create({
          data: {
            shareId: 'wx-long-fields-create',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Long WeChat Create',
            app: longWechatApp33
          }
        });
        expect((await repo.findByIdInTeam({ id: wxCreated._id, teamId }))?.app).toEqual(
          longWechatApp33
        );
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wx-long-fields-create' })).toBe(
          false
        );

        const wxUpdated = await repo.create({
          data: {
            shareId: 'wx-long-fields-update',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Long WeChat Update',
            app: { status: 'online', token: 'tok-initial' }
          }
        });
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wx-long-fields-update' })).toBe(
          true
        );

        await repo.updateById({
          id: wxUpdated._id,
          teamId,
          data: { app: longWechatApp33 }
        });
        expect((await repo.findByIdInTeam({ id: wxUpdated._id, teamId }))?.app).toEqual(
          longWechatApp33
        );
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wx-long-fields-update' })).toBe(
          false
        );

        await repo.updateById({
          id: wxUpdated._id,
          teamId,
          data: { app: longWechatApp129 }
        });
        expect((await repo.findByIdInTeam({ id: wxUpdated._id, teamId }))?.app).toEqual(
          longWechatApp129
        );

        expect(
          await repo.setWechatQrAttempt({
            id: wxUpdated._id,
            teamId,
            attemptId: longQrAttemptId129
          })
        ).toBe(true);
        expect(
          await repo.confirmWechatBinding({
            id: wxUpdated._id,
            teamId,
            data: {
              attemptId: longQrAttemptId129,
              token: 'tok-confirmed-long',
              baseUrl: 'https://wx.example',
              accountId: 'acc-long',
              loginTime: longLoginTime65
            }
          })
        ).toBe('confirmed');
        expect(
          await repo.confirmWechatBinding({
            id: wxUpdated._id,
            teamId,
            data: {
              attemptId: longQrAttemptId129,
              token: 'tok-confirmed-long',
              baseUrl: 'https://wx.example',
              accountId: 'acc-long',
              loginTime: longLoginTime65
            }
          })
        ).toBe('already_confirmed');
        expect(
          (await repo.findActiveWechatByShareId({ shareId: 'wx-long-fields-update' }))?.app
        ).toMatchObject({
          status: 'online',
          token: 'tok-confirmed-long',
          loginTime: longLoginTime65,
          bindingId: longQrAttemptId129
        });

        // 企微 botId 无写契约上限：513 字符在 create / updateById 与唯一冲突映射均需正常工作
        const wecomCreated = await repo.create({
          data: {
            shareId: 'wecom-long-bot-1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Long WeCom 1',
            app: { botId: longBotId513, secret: 'sec-1' }
          }
        });
        expect((await repo.findByIdInTeam({ id: wecomCreated._id, teamId }))?.app).toEqual({
          botId: longBotId513,
          secret: 'sec-1'
        });
        await expect(
          repo.create({
            data: {
              shareId: 'wecom-long-bot-dup',
              teamId,
              tmbId,
              appId,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Long WeCom Dup',
              app: { botId: longBotId513, secret: 'sec-2' }
            }
          })
        ).rejects.toMatchObject({
          table: ctx.dialect === 'mongo' ? OutLinkCollectionName : OutLinkTableName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });

        const wecomOther = await repo.create({
          data: {
            shareId: 'wecom-long-bot-2',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Long WeCom 2',
            app: { botId: 'short-bot', secret: 'sec-3' }
          }
        });
        await expect(
          repo.updateById({
            id: wecomOther._id,
            teamId,
            data: { app: { botId: longBotId513, secret: 'sec-3' } }
          })
        ).rejects.toMatchObject({
          table: ctx.dialect === 'mongo' ? OutLinkCollectionName : OutLinkTableName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });
      });

      it('handles cross-chunk (>500) batch reads, owner transfers, and app deletions cleanly', async () => {
        const teamId = createEntityId();
        const otherTeamId = createEntityId();
        const fromTmbId = createEntityId();
        const toTmbId = createEntityId();
        const otherTmbId = createEntityId();
        const sharedAppId = createEntityId();
        const count = 505;

        const batchIds: string[] = [];
        const batchShareIds: string[] = [];
        const batchAppIds: string[] = [];
        const rawRows: Record<string, unknown>[] = [];

        for (let i = 0; i < count; i++) {
          const id = createEntityId();
          const appId = createEntityId();
          const shareId = `chunk-share-${i}`;
          batchIds.push(id);
          batchShareIds.push(shareId);
          batchAppIds.push(appId);
          rawRows.push({
            _id: new Types.ObjectId(id),
            shareId,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(fromTmbId),
            appId: new Types.ObjectId(appId),
            type: PublishChannelEnum.share,
            name: `Channel ${i}`
          });
        }

        // 同应用下额外写入 505 条用于测试 findNamesByTeamAppAndIds 与 transferOwnerByIds 跨分片
        const sameAppIds: string[] = [];
        for (let i = 0; i < count; i++) {
          const id = createEntityId();
          sameAppIds.push(id);
          rawRows.push({
            _id: new Types.ObjectId(id),
            shareId: `same-app-share-${i}`,
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(fromTmbId),
            appId: new Types.ObjectId(sharedAppId),
            type: PublishChannelEnum.share,
            name: `SameApp ${i}`
          });
        }
        // 干扰项：同应用其他 owner 与跨团队记录
        const otherOwnerId = createEntityId();
        const foreignId = createEntityId();
        rawRows.push(
          {
            _id: new Types.ObjectId(otherOwnerId),
            shareId: 'other-owner-share',
            teamId: new Types.ObjectId(teamId),
            tmbId: new Types.ObjectId(otherTmbId),
            appId: new Types.ObjectId(batchAppIds[0]),
            type: PublishChannelEnum.share,
            name: 'Other Owner'
          },
          {
            _id: new Types.ObjectId(foreignId),
            shareId: 'foreign-chunk-share',
            teamId: new Types.ObjectId(otherTeamId),
            tmbId: new Types.ObjectId(fromTmbId),
            appId: new Types.ObjectId(sharedAppId),
            type: PublishChannelEnum.share,
            name: 'Foreign Team'
          }
        );

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          await model.collection.insertMany(rawRows);
        } else {
          const obExecutor = getOceanBaseExecutor({ runtime: getDbRuntime() });
          const obRows = rawRows.map((row) => ({
            _id: String(row._id),
            share_id: String(row.shareId),
            team_id: String(row.teamId),
            tmb_id: String(row.tmbId),
            app_id: String(row.appId),
            type: String(row.type),
            name: String(row.name),
            wecom_bot_id: `other:${String(row._id)}`,
            wechat_is_online: 0
          }));
          for (let offset = 0; offset < obRows.length; offset += 250) {
            const chunk = obRows.slice(offset, offset + 250);
            await obExecutor.insertInto(OutLinkTableName).values(chunk).execute();
          }
        }

        const names = await repo.findNamesByTeamAppAndIds({
          teamId,
          appId: sharedAppId,
          ids: [...sameAppIds, sameAppIds[0].toUpperCase(), foreignId, 'bad-id']
        });
        expect(names).toHaveLength(count);
        expect(names.some((item) => item._id === foreignId)).toBe(false);

        const refs = await repo.findPublishSourceRefsByShareIds({
          shareIds: [...batchShareIds, batchShareIds[0], '']
        });
        expect(refs).toHaveLength(count);

        expect(
          await repo.transferOwnerByApps({
            teamId,
            fromTmbId,
            toTmbId,
            appIds: [...batchAppIds, batchAppIds[0], 'bad-id']
          })
        ).toBe(count);
        expect((await repo.findByIdInTeam({ id: otherOwnerId, teamId }))?.tmbId).toBe(otherTmbId);

        const remainingCandidates = await repo.findOwnerTransferCandidates({
          teamId,
          tmbId: fromTmbId
        });
        expect(remainingCandidates).toHaveLength(count);
        expect(remainingCandidates.every((row) => row.appId === sharedAppId)).toBe(true);

        expect(
          await repo.transferOwnerByIds({
            teamId,
            ids: [...sameAppIds, otherOwnerId, foreignId],
            expectedTmbId: fromTmbId,
            nextTmbId: toTmbId
          })
        ).toBe(count);
        expect(await repo.findOwnerTransferCandidates({ teamId, tmbId: fromTmbId })).toEqual([]);
        expect((await repo.findByIdInTeam({ id: foreignId, teamId: otherTeamId }))?.tmbId).toBe(
          fromTmbId
        );

        expect(
          await repo.deleteByTeamAndApps({
            teamId,
            appIds: [...batchAppIds, 'bad-id']
          })
        ).toBe(count + 1);
      });

      it('commits with afterCommit and rolls back active tx writes on error', async () => {
        const teamId = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const appId = createEntityId();
        let createdId = '';

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
            outLinkMongoCollection
          );
          // 普通 ClientSession（非事务会话）读写兼容
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            const created = await repo.create({
              data: {
                shareId: 'tx-plain-session',
                teamId,
                tmbId: tmbId1,
                appId,
                type: PublishChannelEnum.share,
                name: 'Plain Session Share'
              },
              tx: nonTxSession
            });
            createdId = created._id;
            expect(
              await repo.findByIdInTeam({ id: created._id, teamId, tx: nonTxSession })
            ).toEqual(created);
          } finally {
            await plainSession.endSession();
          }
        } else {
          const created = await repo.create({
            data: {
              shareId: 'tx-plain-session',
              teamId,
              tmbId: tmbId1,
              appId,
              type: PublishChannelEnum.share,
              name: 'Plain Session Share'
            }
          });
          createdId = created._id;
        }

        // 活跃事务提交与 afterCommit
        const events: string[] = [];
        await runInTransaction(async (tx) => {
          await repo.updateById({
            id: createdId,
            teamId,
            data: { name: 'Committed Name' },
            tx
          });
          const inTx = await repo.findByIdInTeam({
            id: createdId,
            teamId,
            tx,
            useReadReplica: true
          });
          expect(inTx?.name).toBe('Committed Name');
          tx.afterCommit(() => {
            events.push(`committed:${createdId}`);
          });
        });
        expect(events).toEqual([`committed:${createdId}`]);

        // 活跃事务回滚：恢复事务前状态且不触发 afterCommit
        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.transferOwnerByApps({
              teamId,
              fromTmbId: tmbId1,
              toTmbId: tmbId2,
              appIds: [appId],
              tx
            });
            await repo.deleteByTeamAndApps({ teamId, appIds: [appId], tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated outLink tx rollback');
          })
        ).rejects.toThrow('simulated outLink tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        const afterRollback = await repo.findByIdInTeam({ id: createdId, teamId });
        expect(afterRollback?.name).toBe('Committed Name');
        expect(afterRollback?.tmbId).toBe(tmbId1);
      });

      it('distinguishes trailing-space shareId/wecom botId, persists unbounded name, and minimizes empty app on create', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const longName513 = 'C'.repeat(513);
        const hugeName = '渠'.repeat(25_000);

        // 1. 尾随空格 shareId 精确匹配与计量隔离
        const normal = await repo.create({
          data: {
            shareId: 'normal',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: longName513
          }
        });
        expect(normal.name).toBe(longName513);
        expect((await repo.findByIdInTeam({ id: normal._id, teamId }))?.name).toBe(longName513);

        expect(
          await repo.findByShareIdAndType({ shareId: 'normal ', type: PublishChannelEnum.share })
        ).toBeNull();
        expect(await repo.findPublicShareMetaByShareId({ shareId: 'normal ' })).toBeNull();
        expect(await repo.findHookUrlByShareId({ shareId: 'normal ' })).toBeNull();
        expect(await repo.findPublishSourceRefsByShareIds({ shareIds: ['normal '] })).toEqual([]);
        expect(await repo.incrementUsagePointsByShareId({ shareId: 'normal ', delta: 3 })).toBe(
          false
        );
        expect((await repo.findByIdInTeam({ id: normal._id, teamId }))?.usagePoints).toBe(0);

        const spaced = await repo.create({
          data: {
            shareId: 'normal ',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: hugeName
          }
        });
        expect((await repo.findByIdInTeam({ id: spaced._id, teamId }))?.name).toBe(hugeName);
        expect(await repo.incrementUsagePointsByShareId({ shareId: 'normal ', delta: 7 })).toBe(
          true
        );
        expect((await repo.findByIdInTeam({ id: normal._id, teamId }))?.usagePoints).toBe(0);
        expect((await repo.findByIdInTeam({ id: spaced._id, teamId }))?.usagePoints).toBe(7);

        // 2. 企微 botId 尾随空格唯一键独立性
        const botBase = await repo.create({
          data: {
            shareId: 'wecom-bot-base',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Bot Base',
            app: { botId: 'bot', secret: 's1' }
          }
        });
        const botSpaced = await repo.create({
          data: {
            shareId: 'wecom-bot-spaced',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Bot Spaced',
            app: { botId: 'bot ', secret: 's2' }
          }
        });
        expect(botBase._id).not.toBe(botSpaced._id);
        await expect(
          repo.create({
            data: {
              shareId: 'wecom-bot-spaced-dup',
              teamId,
              tmbId,
              appId,
              type: PublishChannelEnum.wecomWebsocket,
              name: 'Bot Spaced Dup',
              app: { botId: 'bot ', secret: 's3' }
            }
          })
        ).rejects.toMatchObject({
          table: OutLinkTableName,
          constraint: OUT_LINK_WECOM_BOT_ID_UNIQUE_CONSTRAINT
        });

        // 3. 创建空对象 app 对齐 Mongoose minimize: true，且局部更新保留省略/显式 null/{}/已有配置区别
        const emptyObjCases: Array<{ label: string; app: Record<string, unknown> | null }> = [
          { label: 'empty-obj', app: {} },
          { label: 'undef-prop', app: { foo: undefined } },
          { label: 'nested-empty', app: { nested: {} } },
          { label: 'explicit-null', app: null }
        ];
        for (const item of emptyObjCases) {
          const created = await repo.create({
            data: {
              shareId: `app-${item.label}`,
              teamId,
              tmbId,
              appId,
              type: PublishChannelEnum.share,
              name: item.label,
              app: item.app
            }
          });
          expect(created.app).toBeUndefined();
          expect((await repo.findByIdInTeam({ id: created._id, teamId }))?.app).toBeUndefined();
        }

        const reportedAt = new Date('2026-12-19T00:00:00.000Z');
        const partialApp = await repo.create({
          data: {
            shareId: 'app-partial',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Partial',
            app: {
              keep: 1,
              dropEmpty: {},
              dropUndef: undefined,
              connectionStatusMeta: { lastReportedAt: reportedAt }
            }
          }
        });
        const expectedApp = {
          keep: 1,
          connectionStatusMeta: { lastReportedAt: reportedAt }
        };
        expect(partialApp.app).toEqual(expectedApp);
        expect((await repo.findByIdInTeam({ id: partialApp._id, teamId }))?.app).toEqual(
          expectedApp
        );

        // 局部更新省略 app 保留已有配置；显式 null 清空
        await repo.updateById({
          id: partialApp._id,
          teamId,
          data: { name: 'Partial Renamed' }
        });
        expect((await repo.findByIdInTeam({ id: partialApp._id, teamId }))?.app).toEqual(
          expectedApp
        );
        await repo.updateById({
          id: partialApp._id,
          teamId,
          data: { app: null }
        });
        expect((await repo.findByIdInTeam({ id: partialApp._id, teamId }))?.app).toBeUndefined();
        await repo.updateById({
          id: partialApp._id,
          teamId,
          data: { app: {} }
        });
        expect((await repo.findByIdInTeam({ id: partialApp._id, teamId }))?.app).toEqual({});

        // 合法企微配置 lastReportedAt（Date）在创建、更新、详情与列表回读均保持 Date 并通过 WecomWebSocketAppSchema；显式 ISO 字符串仍保持字符串
        const wecomReportedAtCreate = new Date('2026-12-19T00:00:00.456Z');
        const wecomReportedAtUpdate = new Date('2026-12-19T00:00:00.789Z');
        const wecomAppCreate = {
          botId: 'wecom-date-bot',
          secret: 'sec-1',
          revision: 1,
          connectionStatus: 'online' as const,
          connectionStatusMeta: {
            lastReportedAt: wecomReportedAtCreate,
            errorCode: 'NETWORK_ERROR' as const
          }
        };
        const wecomCreated = await repo.create({
          data: {
            shareId: 'wecom-date-share',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wecomWebsocket,
            name: 'Wecom Date',
            app: wecomAppCreate
          }
        });
        expect(WecomWebSocketAppSchema.parse(wecomCreated.app)).toEqual(wecomAppCreate);
        const wecomDetail1 = await repo.findByIdInTeam({ id: wecomCreated._id, teamId });
        const wecomByShare1 = await repo.findByShareIdAndType({
          shareId: 'wecom-date-share',
          type: PublishChannelEnum.wecomWebsocket
        });
        const wecomList1 = await repo.listByAppAndType({
          appId,
          type: PublishChannelEnum.wecomWebsocket
        });
        for (const doc of [
          wecomDetail1,
          wecomByShare1,
          wecomList1.find((d) => d._id === wecomCreated._id)
        ]) {
          const parsed = WecomWebSocketAppSchema.parse(doc?.app);
          expect(parsed.connectionStatusMeta?.lastReportedAt).toBeInstanceOf(Date);
          expect(parsed.connectionStatusMeta?.lastReportedAt.toISOString()).toBe(
            wecomReportedAtCreate.toISOString()
          );
        }

        const wecomAppUpdate = {
          ...wecomAppCreate,
          revision: 2,
          connectionStatusMeta: { lastReportedAt: wecomReportedAtUpdate }
        };
        await repo.updateById({
          id: wecomCreated._id,
          teamId,
          data: { app: wecomAppUpdate }
        });
        const wecomDetail2 = await repo.findByIdInTeam({ id: wecomCreated._id, teamId });
        const wecomList2 = await repo.listByAppAndType({
          appId,
          type: PublishChannelEnum.wecomWebsocket
        });
        for (const doc of [wecomDetail2, wecomList2.find((d) => d._id === wecomCreated._id)]) {
          const parsed = WecomWebSocketAppSchema.parse(doc?.app);
          expect(parsed.connectionStatusMeta?.lastReportedAt).toBeInstanceOf(Date);
          expect(parsed.connectionStatusMeta?.lastReportedAt.toISOString()).toBe(
            wecomReportedAtUpdate.toISOString()
          );
        }

        // 负例：显式写入 ISO 字符串的 lastReportedAt 必须原样保留为字符串，不被全局隐式转 Date
        const isoLiteral = '2026-12-19T01:02:03.456Z';
        const stringDateLink = await repo.create({
          data: {
            shareId: 'app-iso-string-literal',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'String Date',
            app: { connectionStatusMeta: { lastReportedAt: isoLiteral } }
          }
        });
        expect(stringDateLink.app).toEqual({
          connectionStatusMeta: { lastReportedAt: isoLiteral }
        });
        expect((await repo.findByIdInTeam({ id: stringDateLink._id, teamId }))?.app).toEqual({
          connectionStatusMeta: { lastReportedAt: isoLiteral }
        });
        // 将原 Date 字段覆盖为 ISO 字符串时，也必须清掉侧列避免回读重新变为 Date
        await repo.updateById({
          id: wecomCreated._id,
          teamId,
          data: {
            app: {
              ...wecomAppCreate,
              revision: 3,
              connectionStatusMeta: { lastReportedAt: isoLiteral }
            }
          }
        });
        expect((await repo.findByIdInTeam({ id: wecomCreated._id, teamId }))?.app).toEqual({
          ...wecomAppCreate,
          revision: 3,
          connectionStatusMeta: { lastReportedAt: isoLiteral }
        });

        // 4. 微信全空格 token 与尾随空格 attemptId 精确比较
        const wsTokenLink = await repo.create({
          data: {
            shareId: 'wx-space-token',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Space Token',
            app: { status: 'online', token: '   ', baseUrl: 'https://ilink.example.com' }
          }
        });
        expect(await repo.existsActiveWechatByShareId({ shareId: 'wx-space-token' })).toBe(true);
        expect(
          await repo.existsWechatCursorBinding({
            shareId: 'wx-space-token',
            binding: { token: '   ', baseUrl: 'https://ilink.example.com' }
          })
        ).toBe(true);
        expect(
          await repo.existsWechatCursorBinding({
            shareId: 'wx-space-token',
            binding: { token: ' ', baseUrl: 'https://ilink.example.com' }
          })
        ).toBe(false);
        expect(
          await repo.setWechatQrAttempt({ id: wsTokenLink._id, teamId, attemptId: 'att' })
        ).toBe(true);
        expect(
          await repo.confirmWechatBinding({
            id: wsTokenLink._id,
            teamId,
            data: {
              attemptId: 'att ',
              token: 'tok-1',
              baseUrl: 'https://ilink.example.com',
              accountId: 'acc',
              loginTime: '2026-12-19T00:00:00.000Z'
            }
          })
        ).toBe('expired');
      });

      it('uses fg_outlinks indexes in live SeekDB EXPLAIN plans even with exact CAST AS BINARY predicates', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const targetTeamId = createEntityId();
        const targetTmbId = createEntityId();
        const targetAppId = createEntityId();
        const targetPlaygroundAppId = createEntityId();
        const expectedOnlineWechatShareIds: string[] = [];
        const noiseRows = Array.from({ length: 350 }, (_, i) => {
          const id = createEntityId();
          const isWechat = i < 130;
          const shareId = isWechat ? `explain-wx-${i}` : `noise-share-${i}`;
          if (isWechat) {
            expectedOnlineWechatShareIds.push(shareId);
          }
          return {
            _id: id,
            share_id: shareId,
            team_id: i >= 130 && i < 150 ? targetTeamId : createEntityId(),
            tmb_id: i >= 130 && i < 150 ? targetTmbId : createEntityId(),
            app_id: i >= 130 && i < 150 ? targetAppId : createEntityId(),
            type: isWechat ? PublishChannelEnum.wechat : PublishChannelEnum.share,
            name: `Noise ${i}`,
            usage_points: 0,
            limit_config:
              i === 135
                ? JSON.stringify({
                    QPM: 1000,
                    maxUsagePoints: -1,
                    hookUrl: 'https://hook.example/135'
                  })
                : null,
            wecom_bot_id: `other:${id}`,
            wechat_is_online: isWechat ? 1 : 0,
            wechat_token: isWechat ? `wx-tok-${i}` : null,
            wechat_base_url: isWechat ? 'https://wx.example' : null,
            wechat_login_time: isWechat ? '2026-12-20T00:00:00.000Z' : null,
            wechat_binding_id: isWechat ? `bind-${i}` : null,
            wechat_qr_attempt_id: isWechat ? `attempt-${i}` : null,
            wechat_sync_buf: isWechat ? `buf-${i}` : null,
            app: isWechat
              ? JSON.stringify({
                  status: 'online',
                  token: `wx-tok-${i}`,
                  baseUrl: 'https://wx.example',
                  loginTime: '2026-12-20T00:00:00.000Z',
                  bindingId: `bind-${i}`,
                  qrAttemptId: `attempt-${i}`,
                  syncBuf: `buf-${i}`
                })
              : null
          };
        });
        const targetPlaygroundRow = {
          _id: createEntityId(),
          share_id: `playground-${targetPlaygroundAppId}`,
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          app_id: targetPlaygroundAppId,
          type: PublishChannelEnum.playground,
          name: 'Playground Chat',
          usage_points: 0,
          limit_config: null,
          wecom_bot_id: '',
          wechat_is_online: 0,
          wechat_token: null,
          wechat_base_url: null,
          wechat_login_time: null,
          wechat_binding_id: null,
          wechat_qr_attempt_id: null,
          wechat_sync_buf: null,
          app: null
        };
        targetPlaygroundRow.wecom_bot_id = `other:${targetPlaygroundRow._id}`;
        const targetMcpRow = {
          _id: createEntityId(),
          share_id: 'explain-mcp-0',
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          app_id: targetAppId,
          type: PublishChannelEnum.mcp,
          name: 'Explain MCP',
          usage_points: 0,
          limit_config: null,
          wecom_bot_id: '',
          wechat_is_online: 0,
          wechat_token: null,
          wechat_base_url: null,
          wechat_login_time: null,
          wechat_binding_id: null,
          wechat_qr_attempt_id: null,
          wechat_sync_buf: null,
          app: JSON.stringify({ toolName: 'explain-tool', description: 'initial' })
        };
        targetMcpRow.wecom_bot_id = `other:${targetMcpRow._id}`;
        const alreadyConfirmedWechatRow = {
          _id: createEntityId(),
          share_id: 'explain-wx-dup',
          team_id: targetTeamId,
          tmb_id: targetTmbId,
          app_id: targetAppId,
          type: PublishChannelEnum.wechat,
          name: 'Explain Already Confirmed WeChat',
          usage_points: 0,
          limit_config: null,
          wecom_bot_id: '',
          wechat_is_online: 1,
          wechat_token: 'wx-tok-dup',
          wechat_base_url: 'https://wx.example',
          wechat_login_time: '2026-12-20T00:00:00.000Z',
          wechat_binding_id: 'dup-attempt-0',
          wechat_qr_attempt_id: 'dup-attempt-0',
          wechat_sync_buf: 'buf-dup',
          app: JSON.stringify({
            status: 'online',
            token: 'wx-tok-dup',
            baseUrl: 'https://wx.example',
            loginTime: '2026-12-20T00:00:00.000Z',
            bindingId: 'dup-attempt-0',
            qrAttemptId: 'dup-attempt-0',
            syncBuf: 'buf-dup'
          })
        };
        alreadyConfirmedWechatRow.wecom_bot_id = `other:${alreadyConfirmedWechatRow._id}`;
        expectedOnlineWechatShareIds.push(alreadyConfirmedWechatRow.share_id);

        await obDb
          .insertInto(OutLinkTableName)
          .values([...noiseRows, targetPlaygroundRow, targetMcpRow, alreadyConfirmedWechatRow])
          .execute();
        await sql.raw(`ANALYZE TABLE \`${OutLinkTableName}\``).execute(obDb);

        const targetShareId = 'noise-share-135';
        const targetShareRow = noiseRows[135]!;
        const targetWechatRow = noiseRows[0]!;
        const targetWechatBinding = {
          token: 'wx-tok-0',
          baseUrl: 'https://wx.example',
          loginTime: '2026-12-20T00:00:00.000Z'
        };
        const outlinksPrimaryPattern = /TABLE (?:GET|RANGE SCAN)[ \t]*\|[ \t]*outlinks[ \t]*\|/i;

        const { captureNonTx, captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture(
          {
            executor: obDb,
            repoToken: OutLinkRepoToken
          }
        );

        const byIdExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              (await repo.findByIdInTeam({ id: targetShareRow._id, teamId: targetTeamId }))?._id
            ).toBe(targetShareRow._id);
          })
        );
        expect(byIdExplain).toHaveLength(1);
        expect(byIdExplain[0]?.plan, byIdExplain[0]?.sql).toMatch(outlinksPrimaryPattern);
        expect(byIdExplain[0]?.plan, byIdExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const byShareExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              (
                await repo.findByShareIdAndType({
                  shareId: targetShareId,
                  type: PublishChannelEnum.share
                })
              )?._id
            ).toBe(targetShareRow._id);
          })
        );
        expect(byShareExplain).toHaveLength(1);
        expect(byShareExplain[0]?.plan, byShareExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(byShareExplain[0]?.plan, byShareExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const publicShareMetaExplain = await explainQueries(
          await captureNonTx(async () => {
            expect((await repo.findPublicShareMetaByShareId({ shareId: targetShareId }))?._id).toBe(
              targetShareRow._id
            );
          })
        );
        expect(publicShareMetaExplain).toHaveLength(1);
        expect(publicShareMetaExplain[0]?.plan, publicShareMetaExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(publicShareMetaExplain[0]?.plan, publicShareMetaExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const hookUrlExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(await repo.findHookUrlByShareId({ shareId: targetShareId })).toBe(
              'https://hook.example/135'
            );
          })
        );
        expect(hookUrlExplain).toHaveLength(1);
        expect(hookUrlExplain[0]?.plan, hookUrlExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(hookUrlExplain[0]?.plan, hookUrlExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const playgroundExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.findPlaygroundConfig({ appId: targetPlaygroundAppId })
            ).not.toBeNull();
          })
        );
        expect(playgroundExplain).toHaveLength(1);
        expect(playgroundExplain[0]?.plan, playgroundExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_app_type|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(playgroundExplain[0]?.plan, playgroundExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const refsExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.findPublishSourceRefsByShareIds({
                shareIds: [targetShareId, 'noise-share-136']
              })
            ).toHaveLength(2);
          })
        );
        expect(refsExplain).toHaveLength(1);
        expect(refsExplain[0]?.plan, refsExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(refsExplain[0]?.plan, refsExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const incExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.incrementUsagePointsByShareId({ shareId: targetShareId, delta: 1, tx })
            ).toBe(true);
          })
        );
        expect(incExplain).toHaveLength(1);
        expect(incExplain[0]?.plan, incExplain[0]?.sql).toContain('outlinks(fg_outlinks_share_id)');
        expect(incExplain[0]?.plan, incExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const appTypeExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.listByAppAndType({ appId: targetAppId, type: PublishChannelEnum.share })
            ).toHaveLength(20);
          })
        );
        expect(appTypeExplain).toHaveLength(1);
        expect(appTypeExplain[0]?.plan, appTypeExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_app_type|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(appTypeExplain[0]?.plan, appTypeExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const countAppTypeExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.countByAppAndType({ appId: targetAppId, type: PublishChannelEnum.share })
            ).toBe(20);
          })
        );
        expect(countAppTypeExplain).toHaveLength(1);
        expect(countAppTypeExplain[0]?.plan, countAppTypeExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_app_type|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(countAppTypeExplain[0]?.plan, countAppTypeExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const countTeamAppTypesExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.countByTeamAppAndTypes({
                teamId: targetTeamId,
                appId: targetAppId,
                types: [PublishChannelEnum.share, PublishChannelEnum.mcp]
              })
            ).toHaveLength(2);
          })
        );
        expect(countTeamAppTypesExplain).toHaveLength(1);
        expect(countTeamAppTypesExplain[0]?.plan, countTeamAppTypesExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_team_app_type|fg_outlinks_app_type)(?:,Reverse)?\)/
        );
        expect(countTeamAppTypesExplain[0]?.plan, countTeamAppTypesExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const countTeamAndAppsExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.countByTeamAndApps({
                teamId: targetTeamId,
                appIds: [targetAppId, targetPlaygroundAppId]
              })
            ).toBe(23);
          })
        );
        expect(countTeamAndAppsExplain).toHaveLength(1);
        expect(countTeamAndAppsExplain[0]?.plan, countTeamAndAppsExplain[0]?.sql).toMatch(
          /outlinks\(fg_outlinks_team_app_type(?:,Reverse)?\)/
        );
        expect(countTeamAndAppsExplain[0]?.plan, countTeamAndAppsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const namesByIdsExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.findNamesByTeamAppAndIds({
                teamId: targetTeamId,
                appId: targetAppId,
                ids: [targetShareRow._id, noiseRows[136]!._id]
              })
            ).toHaveLength(2);
          })
        );
        expect(namesByIdsExplain).toHaveLength(1);
        expect(namesByIdsExplain[0]?.plan, namesByIdsExplain[0]?.sql).toMatch(
          outlinksPrimaryPattern
        );
        expect(namesByIdsExplain[0]?.plan, namesByIdsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const ownerExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.findOwnerTransferCandidates({ teamId: targetTeamId, tmbId: targetTmbId })
            ).toHaveLength(23);
          })
        );
        expect(ownerExplain).toHaveLength(1);
        expect(ownerExplain[0]?.plan, ownerExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_team_tmb_app)'
        );
        expect(ownerExplain[0]?.plan, ownerExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const updateByIdExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.updateById({
                id: targetShareRow._id,
                teamId: targetTeamId,
                data: { name: 'Updated Explain Share', app: { status: 'online' } },
                tx
              })
            ).toEqual({ shareId: targetShareId });
          })
        );
        expect(updateByIdExplain).toHaveLength(2);
        for (const entry of updateByIdExplain) {
          expect(entry.plan, entry.sql).toMatch(outlinksPrimaryPattern);
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const updateMcpExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.updateMcpById({
                id: targetMcpRow._id,
                teamId: targetTeamId,
                data: { name: 'Updated Explain MCP', app: { description: 'updated' } },
                tx
              })
            ).toEqual({ shareId: targetMcpRow.share_id });
          })
        );
        expect(updateMcpExplain).toHaveLength(2);
        for (const entry of updateMcpExplain) {
          expect(entry.plan, entry.sql).toMatch(outlinksPrimaryPattern);
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const upsertPlaygroundExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            await repo.upsertPlaygroundConfig({
              data: {
                teamId: targetTeamId,
                tmbId: targetTmbId,
                appId: targetPlaygroundAppId,
                showRunningStatus: true,
                showSkillReferences: false,
                showCite: true,
                showFullText: false,
                canDownloadSource: true,
                showWholeResponse: false
              },
              tx
            });
          })
        );
        expect(upsertPlaygroundExplain).toHaveLength(2);
        expect(upsertPlaygroundExplain[0]?.plan, upsertPlaygroundExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_app_type|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(upsertPlaygroundExplain[1]?.plan, upsertPlaygroundExplain[1]?.sql).toMatch(
          outlinksPrimaryPattern
        );
        for (const entry of upsertPlaygroundExplain) {
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 全量消费 131 条在线微信记录，确保触发第 2 页 `_id > lastId` 游标分支且两页均命中 fg_outlinks_wechat_online
        let collectedOnlineShareIds: string[] = [];
        const wechatScanExplain = await explainQueries(
          await captureNonTx(async () => {
            collectedOnlineShareIds = await Array.fromAsync(repo.iterateOnlineWechatShareIds());
          })
        );
        expect(collectedOnlineShareIds).toHaveLength(expectedOnlineWechatShareIds.length);
        expect(new Set(collectedOnlineShareIds)).toEqual(new Set(expectedOnlineWechatShareIds));
        expect(wechatScanExplain).toHaveLength(2);
        expect(wechatScanExplain[1]?.sql).toMatch(/`_id`\s*>/);
        for (const entry of wechatScanExplain) {
          expect(entry.plan, entry.sql).toContain('outlinks(fg_outlinks_wechat_online)');
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 微信在线点查与条件更新分支（命中真实种子行，写操作全部回滚）
        const activeWxExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              (await repo.findActiveWechatByShareId({ shareId: targetWechatRow.share_id }))?._id
            ).toBe(targetWechatRow._id);
          })
        );
        expect(activeWxExplain).toHaveLength(1);
        expect(activeWxExplain[0]?.plan, activeWxExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(activeWxExplain[0]?.plan, activeWxExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const existsActiveWxExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.existsActiveWechatByShareId({ shareId: targetWechatRow.share_id })
            ).toBe(true);
          })
        );
        expect(existsActiveWxExplain).toHaveLength(1);
        expect(existsActiveWxExplain[0]?.plan, existsActiveWxExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(existsActiveWxExplain[0]?.plan, existsActiveWxExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const cursorBindingExplain = await explainQueries(
          await captureNonTx(async () => {
            expect(
              await repo.existsWechatCursorBinding({
                shareId: targetWechatRow.share_id,
                binding: targetWechatBinding,
                expectedSyncBuf: 'buf-0'
              })
            ).toBe(true);
          })
        );
        expect(cursorBindingExplain).toHaveLength(1);
        expect(cursorBindingExplain[0]?.plan, cursorBindingExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(cursorBindingExplain[0]?.plan, cursorBindingExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const advanceWxExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.advanceWechatSyncBuf({
                shareId: targetWechatRow.share_id,
                binding: targetWechatBinding,
                expectedSyncBuf: 'buf-0',
                nextSyncBuf: 'buf-1',
                tx
              })
            ).toBe(true);
          })
        );
        expect(advanceWxExplain).toHaveLength(1);
        expect(advanceWxExplain[0]?.plan, advanceWxExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(advanceWxExplain[0]?.plan, advanceWxExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const markErrExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.markWechatPollingError({
                shareId: targetWechatRow.share_id,
                binding: targetWechatBinding,
                lastError: 'request_failed',
                tx
              })
            ).toBe(true);
          })
        );
        expect(markErrExplain).toHaveLength(1);
        expect(markErrExplain[0]?.plan, markErrExplain[0]?.sql).toContain(
          'outlinks(fg_outlinks_share_id)'
        );
        expect(markErrExplain[0]?.plan, markErrExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const setQrExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.setWechatQrAttempt({
                id: targetWechatRow._id,
                teamId: targetWechatRow.team_id,
                attemptId: 'next-attempt-0',
                tx
              })
            ).toBe(true);
          })
        );
        expect(setQrExplain).toHaveLength(1);
        expect(setQrExplain[0]?.plan, setQrExplain[0]?.sql).toMatch(outlinksPrimaryPattern);
        expect(setQrExplain[0]?.plan, setQrExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        const confirmWxExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.confirmWechatBinding({
                id: targetWechatRow._id,
                teamId: targetWechatRow.team_id,
                data: {
                  attemptId: 'attempt-0',
                  token: 'new-wx-tok-0',
                  baseUrl: 'https://wx.example',
                  accountId: 'acc-0',
                  userId: 'usr-0',
                  loginTime: '2026-12-20T02:00:00.000Z'
                },
                tx
              })
            ).toBe('confirmed');
          })
        );
        expect(confirmWxExplain).toHaveLength(1);
        for (const entry of confirmWxExplain) {
          expect(entry.plan, entry.sql).toMatch(outlinksPrimaryPattern);
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        // 重复确认回查分支（UPDATE 0 行 + SELECT _id 回查返回 already_confirmed）
        const confirmWxDupExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.confirmWechatBinding({
                id: alreadyConfirmedWechatRow._id,
                teamId: alreadyConfirmedWechatRow.team_id,
                data: {
                  attemptId: 'dup-attempt-0',
                  token: 'wx-tok-dup',
                  baseUrl: 'https://wx.example',
                  accountId: 'acc-dup',
                  userId: 'usr-dup',
                  loginTime: '2026-12-20T00:00:00.000Z'
                },
                tx
              })
            ).toBe('already_confirmed');
          })
        );
        expect(confirmWxDupExplain).toHaveLength(2);
        for (const entry of confirmWxDupExplain) {
          expect(entry.plan, entry.sql).toMatch(outlinksPrimaryPattern);
          expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
        }

        const logoutWxExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.logoutWechatChannel({
                id: targetWechatRow._id,
                teamId: targetWechatRow.team_id,
                tx
              })
            ).toBe(true);
          })
        );
        expect(logoutWxExplain).toHaveLength(1);
        expect(logoutWxExplain[0]?.plan, logoutWxExplain[0]?.sql).toMatch(outlinksPrimaryPattern);
        expect(logoutWxExplain[0]?.plan, logoutWxExplain[0]?.sql).not.toMatch(/TABLE FULL SCAN/i);

        // 所有权转移与删除分支（命中真实噪声行，事务回滚）
        const nextTmbId = createEntityId();
        const transferByAppsExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.transferOwnerByApps({
                teamId: targetTeamId,
                fromTmbId: targetTmbId,
                toTmbId: nextTmbId,
                appIds: [targetAppId],
                tx
              })
            ).toBeGreaterThan(0);
          })
        );
        expect(transferByAppsExplain).toHaveLength(1);
        expect(transferByAppsExplain[0]?.plan, transferByAppsExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_team_tmb_app|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(transferByAppsExplain[0]?.plan, transferByAppsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const transferByIdsExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.transferOwnerByIds({
                teamId: targetTeamId,
                ids: [targetShareRow._id],
                expectedTmbId: targetTmbId,
                nextTmbId,
                tx
              })
            ).toBe(1);
          })
        );
        expect(transferByIdsExplain).toHaveLength(1);
        expect(transferByIdsExplain[0]?.plan, transferByIdsExplain[0]?.sql).toMatch(
          outlinksPrimaryPattern
        );
        expect(transferByIdsExplain[0]?.plan, transferByIdsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const deleteByIdExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.deleteById({ id: targetShareRow._id, teamId: targetTeamId, tx })
            ).toBe(1);
          })
        );
        expect(deleteByIdExplain).toHaveLength(1);
        expect(deleteByIdExplain[0]?.plan, deleteByIdExplain[0]?.sql).toMatch(
          outlinksPrimaryPattern
        );
        expect(deleteByIdExplain[0]?.plan, deleteByIdExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const deleteByTeamExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(await repo.deleteByTeam({ teamId: targetTeamId, tx })).toBe(23);
          })
        );
        expect(deleteByTeamExplain).toHaveLength(1);
        expect(deleteByTeamExplain[0]?.plan, deleteByTeamExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_team_tmb_app|fg_outlinks_team_app_type)(?:,Reverse)?\)/
        );
        expect(deleteByTeamExplain[0]?.plan, deleteByTeamExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );

        const deleteByTeamAppsExplain = await explainQueries(
          await captureRolledBackTx(async (tx) => {
            expect(
              await repo.deleteByTeamAndApps({
                teamId: targetTeamId,
                appIds: [targetAppId],
                tx
              })
            ).toBe(22);
          })
        );
        expect(deleteByTeamAppsExplain).toHaveLength(1);
        expect(deleteByTeamAppsExplain[0]?.plan, deleteByTeamAppsExplain[0]?.sql).toMatch(
          /outlinks\((?:fg_outlinks_team_app_type|fg_outlinks_team_tmb_app)(?:,Reverse)?\)/
        );
        expect(deleteByTeamAppsExplain[0]?.plan, deleteByTeamAppsExplain[0]?.sql).not.toMatch(
          /TABLE FULL SCAN/i
        );
      });

      it('bounds hot deleteByTeam and deleteByTeamAndApps with LIMIT 500 and preserves index scan for both tx and non-tx on OceanBase', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const buildRows = (teamId: string, appId: string, count: number, prefix: string) =>
          Array.from({ length: count }, (_, i) => {
            const id = createEntityId();
            return {
              _id: id,
              share_id: `${prefix}-${i}`,
              team_id: teamId,
              tmb_id: createEntityId(),
              app_id: appId,
              type: PublishChannelEnum.share,
              name: `link-${i}`,
              usage_points: 0,
              wecom_bot_id: `other:${id}`,
              wechat_is_online: 0
            };
          });
        const insertBatch = async (rows: ReturnType<typeof buildRows>) => {
          for (let i = 0; i < rows.length; i += 250) {
            await obDb
              .insertInto(OutLinkTableName)
              .values(rows.slice(i, i + 250))
              .execute();
          }
        };

        const teamA = createEntityId();
        const appA = createEntityId();
        const teamB = createEntityId();
        const appB = createEntityId();
        const siblingAppB = createEntityId();
        const noiseRows = Array.from({ length: 515 }, (_, i) => {
          const id = createEntityId();
          return {
            _id: id,
            share_id: `noise-del-${i}`,
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            app_id: createEntityId(),
            type: PublishChannelEnum.share,
            name: `noise-${i}`,
            usage_points: 0,
            wecom_bot_id: `other:${id}`,
            wechat_is_online: 0
          };
        });
        await insertBatch([
          ...buildRows(teamA, appA, 1001, 'del-team'),
          ...buildRows(teamB, appB, 1001, 'del-team-app'),
          ...buildRows(teamB, siblingAppB, 10, 'keep-team-app'),
          ...noiseRows
        ]);
        await sql.raw(`ANALYZE TABLE \`${OutLinkTableName}\``).execute(obDb);

        const expectedTeamPattern =
          /outlinks\((?:fg_outlinks_team_tmb_app|fg_outlinks_team_app_type)(?:,Reverse)?\)/;
        const expectedTeamAppPattern =
          /outlinks\((?:fg_outlinks_team_app_type|fg_outlinks_team_tmb_app)(?:,Reverse)?\)/;
        const { captureRolledBackTx, explainQueries } = createOceanBaseExplainCapture({
          executor: obDb,
          repoToken: OutLinkRepoToken
        });

        const verifyTxAndNonTxDelete = async ({
          runOp,
          expectedPattern
        }: {
          runOp: (tx?: DbSession) => Promise<number>;
          expectedPattern: RegExp;
        }) => {
          // 1. 显式 tx：在回滚事务内执行 1001 条删除（500 / 500 / 1），回滚后对完整夹具 EXPLAIN。
          const txDeletes = await captureRolledBackTx(async (tx) => {
            expect(await runOp(tx)).toBe(1001);
          });
          expect(txDeletes).toHaveLength(3);
          for (const query of txDeletes) {
            expect(query.sql.toLowerCase()).toContain('limit ?');
            expect(query.parameters.at(-1)).toBe(500);
          }
          const txExplain = await explainQueries(txDeletes);
          for (const entry of txExplain) {
            expect(entry.plan, entry.sql).toMatch(expectedPattern);
            expect(entry.plan, entry.sql).not.toMatch(/TABLE FULL SCAN/i);
          }

          // 2. 非 tx：在每批实际 DELETE 执行前捕获并 EXPLAIN。
          const nonTxDeletes: CompiledQuery[] = [];
          const preDeletePlans: Array<{ sql: string; plan: string }> = [];
          let deleted = 0;
          await withOceanBaseQueryInterceptor({
            runtime: getDbRuntime(),
            onQuery: async ({ query, execute }) => {
              if (query.sql.trimStart().toLowerCase().startsWith('delete from')) {
                nonTxDeletes.push(query);
                const [planEntry] = await explainQueries([query]);
                if (planEntry !== undefined) {
                  preDeletePlans.push(planEntry);
                }
              }
              return execute();
            },
            run: async () => {
              deleted = await runOp(undefined);
            }
          });
          expect(deleted).toBe(1001);
          expect(nonTxDeletes).toHaveLength(3);
          expect(preDeletePlans).toHaveLength(3);
          for (let i = 0; i < nonTxDeletes.length; i += 1) {
            expect(nonTxDeletes[i]?.sql.toLowerCase()).toContain('limit ?');
            expect(nonTxDeletes[i]?.parameters.at(-1)).toBe(500);
            expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).toMatch(expectedPattern);
            expect(preDeletePlans[i]?.plan, preDeletePlans[i]?.sql).not.toMatch(/TABLE FULL SCAN/i);
          }
        };

        await verifyTxAndNonTxDelete({
          runOp: (tx) => repo.deleteByTeam({ teamId: teamA, tx }),
          expectedPattern: expectedTeamPattern
        });
        await verifyTxAndNonTxDelete({
          runOp: (tx) => repo.deleteByTeamAndApps({ teamId: teamB, appIds: [appB], tx }),
          expectedPattern: expectedTeamAppPattern
        });

        expect(
          await repo.countByAppAndType({ appId: siblingAppB, type: PublishChannelEnum.share })
        ).toBe(10);
        const totalRemaining = await obDb
          .selectFrom(OutLinkTableName)
          .select((eb) => eb.fn.countAll<string>().as('cnt'))
          .executeTakeFirstOrThrow();
        expect(Number(totalRemaining.cnt)).toBe(525);
      });

      it('distinguishes single/double backslashes and trailing spaces under SeekDB NO_BACKSLASH_ESCAPES', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();

        const shareSingle = await repo.create({
          data: {
            shareId: 'share\\1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Share Single',
            limit: { hookUrl: 'https://hook.example/single' }
          }
        });
        const shareDouble = await repo.create({
          data: {
            shareId: 'share\\\\1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Share Double',
            limit: { hookUrl: 'https://hook.example/double' }
          }
        });
        const shareSpaced = await repo.create({
          data: {
            shareId: 'share\\1 ',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Share Spaced',
            limit: { hookUrl: 'https://hook.example/spaced' }
          }
        });

        const wxSingle = await repo.create({
          data: {
            shareId: 'wx\\1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Wechat Single',
            app: {
              status: 'online',
              token: 'tok\\1',
              baseUrl: 'https://wx.example/a\\b',
              loginTime: '2026-12-19\\01',
              syncBuf: 'buf\\1',
              qrAttemptId: 'qr\\confirm',
              bindingId: 'bind\\other'
            }
          }
        });
        const wxDouble = await repo.create({
          data: {
            shareId: 'wx\\\\1',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Wechat Double',
            app: {
              status: 'online',
              token: 'tok\\\\1',
              baseUrl: 'https://wx.example/a\\\\b',
              loginTime: '2026-12-19\\\\01',
              syncBuf: 'buf\\\\1',
              qrAttemptId: 'qr\\already',
              bindingId: 'qr\\already'
            }
          }
        });
        const wxSpaced = await repo.create({
          data: {
            shareId: 'wx\\1 ',
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.wechat,
            name: 'Wechat Spaced',
            app: {
              status: 'online',
              token: 'tok\\1 ',
              baseUrl: 'https://wx.example/a\\b ',
              loginTime: '2026-12-19\\01 ',
              syncBuf: 'buf\\1 '
            }
          }
        });

        await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              // share_id 等值与 IN 查询
              expect(
                (
                  await repo.findByShareIdAndType({
                    shareId: 'share\\1',
                    type: PublishChannelEnum.share,
                    tx
                  })
                )?._id
              ).toBe(shareSingle._id);
              expect(
                (
                  await repo.findByShareIdAndType({
                    shareId: 'share\\\\1',
                    type: PublishChannelEnum.share,
                    tx
                  })
                )?._id
              ).toBe(shareDouble._id);
              expect(
                (
                  await repo.findByShareIdAndType({
                    shareId: 'share\\1 ',
                    type: PublishChannelEnum.share,
                    tx
                  })
                )?._id
              ).toBe(shareSpaced._id);
              expect(
                (await repo.findPublicShareMetaByShareId({ shareId: 'share\\1', tx }))?._id
              ).toBe(shareSingle._id);
              expect(await repo.findHookUrlByShareId({ shareId: 'share\\1', tx })).toBe(
                'https://hook.example/single'
              );
              expect(await repo.findHookUrlByShareId({ shareId: 'share\\\\1', tx })).toBe(
                'https://hook.example/double'
              );
              expect(
                (
                  await repo.findPublishSourceRefsByShareIds({
                    shareIds: ['share\\1', 'share\\1 '],
                    tx
                  })
                )
                  .map((row) => row._id)
                  .sort()
              ).toEqual([shareSingle._id, shareSpaced._id].sort());
              expect(
                await repo.incrementUsagePointsByShareId({
                  shareId: 'share\\1',
                  delta: 3,
                  tx
                })
              ).toBe(true);
              expect(
                (
                  await repo.findByShareIdAndType({
                    shareId: 'share\\1',
                    type: PublishChannelEnum.share,
                    tx
                  })
                )?.usagePoints
              ).toBe(3);
              expect(
                (
                  await repo.findByShareIdAndType({
                    shareId: 'share\\\\1',
                    type: PublishChannelEnum.share,
                    tx
                  })
                )?.usagePoints
              ).toBe(0);

              // wechat_token / baseUrl / loginTime / syncBuf / qrAttemptId / bindingId 精确匹配
              expect((await repo.findActiveWechatByShareId({ shareId: 'wx\\1', tx }))?._id).toBe(
                wxSingle._id
              );
              expect(await repo.existsActiveWechatByShareId({ shareId: 'wx\\\\1', tx })).toBe(true);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\1',
                  binding: {
                    token: 'tok\\1',
                    baseUrl: 'https://wx.example/a\\b',
                    loginTime: '2026-12-19\\01'
                  },
                  expectedSyncBuf: 'buf\\1',
                  tx
                })
              ).toBe(true);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\1',
                  binding: {
                    token: 'tok\\\\1',
                    baseUrl: 'https://wx.example/a\\b',
                    loginTime: '2026-12-19\\01'
                  },
                  expectedSyncBuf: 'buf\\1',
                  tx
                })
              ).toBe(false);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\1',
                  binding: {
                    token: 'tok\\1 ',
                    baseUrl: 'https://wx.example/a\\b',
                    loginTime: '2026-12-19\\01'
                  },
                  expectedSyncBuf: 'buf\\1',
                  tx
                })
              ).toBe(false);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\\\1',
                  binding: {
                    token: 'tok\\\\1',
                    baseUrl: 'https://wx.example/a\\\\b',
                    loginTime: '2026-12-19\\\\01'
                  },
                  expectedSyncBuf: 'buf\\\\1',
                  tx
                })
              ).toBe(true);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\1 ',
                  binding: {
                    token: 'tok\\1 ',
                    baseUrl: 'https://wx.example/a\\b ',
                    loginTime: '2026-12-19\\01 '
                  },
                  expectedSyncBuf: 'buf\\1 ',
                  tx
                })
              ).toBe(true);

              expect(
                await repo.advanceWechatSyncBuf({
                  shareId: 'wx\\1',
                  binding: {
                    token: 'tok\\1',
                    baseUrl: 'https://wx.example/a\\b',
                    loginTime: '2026-12-19\\01'
                  },
                  expectedSyncBuf: 'buf\\1',
                  nextSyncBuf: 'buf-next',
                  tx
                })
              ).toBe(true);
              expect(
                await repo.markWechatPollingError({
                  shareId: 'wx\\1 ',
                  binding: {
                    token: 'tok\\1 ',
                    baseUrl: 'https://wx.example/a\\b ',
                    loginTime: '2026-12-19\\01 '
                  },
                  lastError: WechatConnectionErrorSchema.enum.request_failed,
                  tx
                })
              ).toBe(true);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: 'wx\\\\1',
                  binding: {
                    token: 'tok\\\\1',
                    baseUrl: 'https://wx.example/a\\\\b',
                    loginTime: '2026-12-19\\\\01'
                  },
                  expectedSyncBuf: 'buf\\\\1',
                  tx
                })
              ).toBe(true);

              // confirmWechatBinding: confirmed 与 already_confirmed（独立预置行验证 WHERE 绑定免疫 NO_BACKSLASH_ESCAPES）
              expect(
                await repo.confirmWechatBinding({
                  id: wxSingle._id,
                  teamId,
                  data: {
                    attemptId: 'qr\\confirm',
                    token: 'tok-confirmed',
                    baseUrl: 'https://wx.example/confirmed',
                    accountId: 'acc-1',
                    userId: 'usr-1',
                    loginTime: '2026-12-20T00:00:00.000Z'
                  },
                  tx
                })
              ).toBe('confirmed');
              expect(
                await repo.confirmWechatBinding({
                  id: wxDouble._id,
                  teamId,
                  data: {
                    attemptId: 'qr\\already',
                    token: 'tok-ignored',
                    baseUrl: 'https://wx.example/ignored',
                    accountId: 'acc-2',
                    userId: 'usr-2',
                    loginTime: '2026-12-20T00:00:00.000Z'
                  },
                  tx
                })
              ).toBe('already_confirmed');
              expect(
                await repo.confirmWechatBinding({
                  id: wxSpaced._id,
                  teamId,
                  data: {
                    attemptId: 'qr\\\\missing',
                    token: 'tok-ignored',
                    baseUrl: 'https://wx.example/ignored',
                    accountId: 'acc-3',
                    userId: 'usr-3',
                    loginTime: '2026-12-20T00:00:00.000Z'
                  },
                  tx
                })
              ).toBe('expired');
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [OutLinkRepoToken] }
        );
      });

      it('writes default limits, backslash shareIds, and WeChat cursors losslessly under NO_BACKSLASH_ESCAPES enabled before writes', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const normalShareId = 'share-write\\normal';
        const escapeShareId = 'share-write\\escape';
        const wxShareId = 'wx-write\\escape';
        const wxToken = 'tok-write\\1';
        const wxBaseUrl = 'https://wx.example/write\\path';
        const wxLoginTime = '2026-12-20\\01';
        const initialBuf = 'buf-write\\initial';
        const nextBuf = 'buf-write\\next';

        await repo.create({
          data: {
            shareId: normalShareId,
            teamId,
            tmbId,
            appId,
            type: PublishChannelEnum.share,
            name: 'Normal\\Share',
            usagePoints: 0,
            showRunningStatus: false,
            showSkillReferences: false,
            showCite: false,
            showFullText: false,
            canDownloadSource: false,
            showWholeResponse: false
          }
        });

        const { shareRow, wxRow } = await runInTransaction(
          async (tx) => {
            const txExec = getOceanBaseExecutor({ tx });
            const origMode =
              (await sql<{ mode: string }>`SELECT @@SESSION.sql_mode AS mode`.execute(txExec))
                .rows[0]?.mode ?? '';
            await sql`SET SESSION sql_mode = ${origMode ? `${origMode},NO_BACKSLASH_ESCAPES` : 'NO_BACKSLASH_ESCAPES'}`.execute(
              txExec
            );
            try {
              const createdShare = await repo.create({
                data: {
                  shareId: escapeShareId,
                  teamId,
                  tmbId,
                  appId,
                  type: PublishChannelEnum.share,
                  name: 'Escape\\Share',
                  usagePoints: 0,
                  showRunningStatus: false,
                  showSkillReferences: false,
                  showCite: false,
                  showFullText: false,
                  canDownloadSource: false,
                  showWholeResponse: false
                },
                tx
              });
              const createdWx = await repo.create({
                data: {
                  shareId: wxShareId,
                  teamId,
                  tmbId,
                  appId,
                  type: PublishChannelEnum.wechat,
                  name: 'WeChat\\Escape',
                  usagePoints: 0,
                  showRunningStatus: false,
                  showSkillReferences: false,
                  showCite: false,
                  showFullText: false,
                  canDownloadSource: false,
                  showWholeResponse: false,
                  app: {
                    status: 'online',
                    token: wxToken,
                    baseUrl: wxBaseUrl,
                    loginTime: wxLoginTime,
                    syncBuf: initialBuf
                  }
                },
                tx
              });

              expect(
                await repo.advanceWechatSyncBuf({
                  shareId: wxShareId,
                  binding: { token: wxToken, baseUrl: wxBaseUrl, loginTime: wxLoginTime },
                  expectedSyncBuf: initialBuf,
                  nextSyncBuf: nextBuf,
                  tx
                })
              ).toBe(true);
              expect(
                await repo.existsWechatCursorBinding({
                  shareId: wxShareId,
                  binding: { token: wxToken, baseUrl: wxBaseUrl, loginTime: wxLoginTime },
                  expectedSyncBuf: nextBuf,
                  tx
                })
              ).toBe(true);

              return { shareRow: createdShare, wxRow: createdWx };
            } finally {
              await sql`SET SESSION sql_mode = ${origMode}`.execute(txExec);
            }
          },
          { repos: [OutLinkRepoToken] }
        );

        const obDb = getOceanBaseExecutor({ runtime: getDbRuntime() });
        const rawShare = (
          await sql<{ share_bytes: string | number; share_id_hash: string }>`
            SELECT OCTET_LENGTH(\`share_id\`) AS share_bytes, \`share_id_hash\` FROM \`outlinks\` WHERE \`_id\` = ${shareRow._id}
          `.execute(obDb)
        ).rows[0];
        const rawNormal = (
          await sql<{ share_bytes: string | number }>`
            SELECT OCTET_LENGTH(\`share_id\`) AS share_bytes FROM \`outlinks\` WHERE \`share_id\` = ${normalShareId}
          `.execute(obDb)
        ).rows[0];
        expect(Number(rawShare?.share_bytes)).toBe(Buffer.byteLength(escapeShareId, 'utf8'));
        expect(rawShare?.share_id_hash).toBe(hashStr(escapeShareId));
        expect(Number(rawNormal?.share_bytes)).toBe(Buffer.byteLength(normalShareId, 'utf8'));

        const readShare = await repo.findByShareIdAndType({
          shareId: escapeShareId,
          type: PublishChannelEnum.share
        });
        expect(readShare?.limit).toEqual({
          QPM: OUT_LINK_DEFAULT_QPM,
          maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
        });

        const rawWx = (
          await sql<{ sync_buf: string; sync_bytes: string | number; app_sync: string | null }>`
            SELECT \`wechat_sync_buf\` AS sync_buf,
                   OCTET_LENGTH(\`wechat_sync_buf\`) AS sync_bytes,
                   JSON_UNQUOTE(JSON_EXTRACT(\`app\`, '$.syncBuf')) AS app_sync
            FROM \`outlinks\` WHERE \`_id\` = ${wxRow._id}
          `.execute(obDb)
        ).rows[0];
        expect(rawWx?.sync_buf).toBe(nextBuf);
        expect(rawWx?.app_sync).toBe(nextBuf);
        expect(Number(rawWx?.sync_bytes)).toBe(Buffer.byteLength(nextBuf, 'utf8'));

        const activeWx = await repo.findActiveWechatByShareId({ shareId: wxShareId });
        expect(activeWx?.app.syncBuf).toBe(nextBuf);
        expect(
          await repo.advanceWechatSyncBuf({
            shareId: wxShareId,
            binding: { token: wxToken, baseUrl: wxBaseUrl, loginTime: wxLoginTime },
            expectedSyncBuf: nextBuf,
            nextSyncBuf: 'buf-write\\final'
          })
        ).toBe(true);
        expect((await repo.findActiveWechatByShareId({ shareId: wxShareId }))?.app.syncBuf).toBe(
          'buf-write\\final'
        );
      });

      it('rejects abnormal TINYINT(1) value 2 instead of coercing it to true', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const badId = createEntityId();
        await ctx.insertRawRow({
          table: OutLinkTableName,
          row: {
            _id: badId,
            share_id: 'share-bad-bool',
            team_id: createEntityId(),
            tmb_id: createEntityId(),
            app_id: createEntityId(),
            type: PublishChannelEnum.share,
            name: 'Bad Bool',
            usage_points: 0,
            show_cite: 2,
            limit_config: JSON.stringify({
              QPM: OUT_LINK_DEFAULT_QPM,
              maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
            }),
            wecom_bot_id: `other:${badId}`
          }
        });
        await expect(
          repo.findByShareIdAndType({
            shareId: 'share-bad-bool',
            type: PublishChannelEnum.share
          })
        ).rejects.toThrow(DbRecordCorruptedError);
      });

      it('rejects rolled invalid calendar dates in limit.expiredTime instead of rolling them forward', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const invalidDates = [
          { shareId: 'share-bad-feb-30', rawExpiredTime: '2026-02-30T00:00:00.000Z' },
          { shareId: 'share-bad-apr-31', rawExpiredTime: '2026-04-31T12:00:00Z' }
        ];
        for (const { shareId, rawExpiredTime } of invalidDates) {
          const badId = createEntityId();
          await ctx.insertRawRow({
            table: OutLinkTableName,
            row: {
              _id: badId,
              share_id: shareId,
              team_id: createEntityId(),
              tmb_id: createEntityId(),
              app_id: createEntityId(),
              type: PublishChannelEnum.share,
              name: 'Bad ExpiredTime',
              usage_points: 0,
              limit_config: JSON.stringify({
                expiredTime: rawExpiredTime,
                QPM: OUT_LINK_DEFAULT_QPM,
                maxUsagePoints: OUT_LINK_DEFAULT_MAX_USAGE_POINTS
              }),
              wecom_bot_id: `other:${badId}`
            }
          });
          const error = await repo
            .findByShareIdAndType({
              shareId,
              type: PublishChannelEnum.share
            })
            .catch((err: unknown) => err);
          expect(error).toBeInstanceOf(DbRecordCorruptedError);
          expect((error as DbRecordCorruptedError).issues).toEqual(
            expect.arrayContaining([expect.objectContaining({ path: ['limit', 'expiredTime'] })])
          );
        }
      });
    });
  }
});

describe('OutLinkRepository MongoDB legacy upgrade indexes, query plans & OceanBase hybrid mode', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('counts cross-team quota on primary with a secondaryPreferred connection and a covered index', async () => {
    const harness = await createMongoTestHarness({
      collections: [outLinkMongoCollection],
      connectOptions: { readPreference: 'secondaryPreferred', monitorCommands: true }
    });

    try {
      const model = harness.getModel(outLinkMongoCollection);
      const appId = new Types.ObjectId();
      const type = PublishChannelEnum.share;
      await model.collection.insertMany(
        Array.from({ length: 2002 }, (_, i) => ({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(),
          tmbId: new Types.ObjectId(),
          shareId: `quota-${i}`,
          name: 'Quota',
          appId: i < 3 ? appId : new Types.ObjectId(),
          type: i === 2 ? PublishChannelEnum.feishu : type
        }))
      );

      const client = harness.client.connection.getClient();
      expect(client.readPreference.mode).toBe('secondaryPreferred');
      const started = vi.fn<(event: mongo.CommandStartedEvent) => void>();
      client.once('commandStarted', started);
      const repo = injectRepo(OutLinkRepoToken);
      expect(await repo.countByAppAndType({ appId: String(appId), type })).toBe(2);
      const [{ command }] = started.mock.calls[0];
      expect(command.aggregate).toBe(OutLinkCollectionName);
      expect(command.$readPreference?.mode ?? 'primary').toBe('primary');

      // 重放驱动实际发出的 countDocuments 聚合管道，避免手写谓词和仓储查询脱节。
      const raw = await client.db(model.db.name).command(
        {
          explain: { aggregate: command.aggregate, pipeline: command.pipeline, cursor: {} },
          verbosity: 'executionStats'
        },
        { readPreference: 'primary' }
      );
      const plan = inspectMongoExplainResult(raw);
      expect(plan.hasCollscan).toBe(false);
      expect(plan.stages).toContainEqual(
        expect.objectContaining({ indexName: 'fg_outlinks_app_type' })
      );
      expect(plan.explain.executionStats.totalDocsExamined).toBe(0);
      expect(plan.explain.executionStats.totalKeysExamined).toBeLessThanOrEqual(3);
    } finally {
      await harness.close();
    }
  });

  it('preserves all 5 legacy outlinks indexes and adds only the app and type index', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 模拟旧版 support/outLink/schema.ts 预建 5 条索引，只补建跨团队配额索引
      const { report: syncReport } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: outLinkMongoCollection,
        legacyIndexes: [...LEGACY_OUT_LINK_INDEXES],
        expectedCreatedIndexNames: ['fg_outlinks_app_type']
      });
      expect(syncReport.created.map(({ indexName }) => indexName)).toEqual([
        'fg_outlinks_app_type'
      ]);
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName).sort()).toEqual([
        'app.botId_1',
        'shareId_-1',
        'teamId_1_appId_1_type_1',
        'teamId_1_tmbId_1_appId_1',
        'type_1_app.status_1'
      ]);

      // 验证全量 coreMongoCollections 注册表同步对 outlinks 同样零漂移
      const registryReport = await syncMongoCollectionIndexes({
        client: harness.client,
        collections: coreMongoCollections.filter((c) => c.name === OutLinkCollectionName)
      });
      expect(registryReport.errors).toEqual([]);
      expect(registryReport.created).toEqual([]);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [outLinkMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const repo = injectRepo(OutLinkRepoToken);
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const appId = createEntityId();
      const noiseTeamId = createEntityId();
      const noiseTmbId = createEntityId();
      const noiseAppId = createEntityId();
      const model = getDbRuntime().bindMongoModel<OutLinkMongoDoc, Model<OutLinkMongoDoc>>(
        outLinkMongoCollection
      );
      // 写入干扰租户文档，确保 Mongo 优化器在含 sort: { _id: -1 } 的列表查询上真实选择复合索引而非退化扫 _id_。
      await model.collection.insertMany(
        Array.from({ length: 40 }, (_, i) => ({
          _id: new Types.ObjectId(),
          shareId: `noise-share-${i}`,
          teamId: new Types.ObjectId(noiseTeamId),
          tmbId: new Types.ObjectId(noiseTmbId),
          appId: new Types.ObjectId(noiseAppId),
          type: PublishChannelEnum.share,
          name: `Noise ${i}`
        }))
      );
      const shareDoc = await repo.create({
        data: {
          shareId: 'explain-share-1',
          teamId,
          tmbId,
          appId,
          type: PublishChannelEnum.share,
          name: 'Explain Share',
          limit: { hookUrl: 'https://hook.example/explain' }
        }
      });
      await repo.upsertPlaygroundConfig({
        data: {
          teamId,
          tmbId,
          appId,
          showRunningStatus: true,
          showSkillReferences: false,
          showCite: true,
          showFullText: true,
          canDownloadSource: true,
          showWholeResponse: true
        }
      });
      const wechatDoc = await repo.create({
        data: {
          shareId: 'explain-wechat-1',
          teamId,
          tmbId,
          appId,
          type: PublishChannelEnum.wechat,
          name: 'Explain WeChat',
          app: {
            status: 'online',
            token: 'explain-tok',
            baseUrl: 'https://ilink.example',
            loginTime: '2026-12-08T04:00:00.000Z',
            syncBuf: ''
          }
        }
      });

      // 2. 捕获并验证全核心查询执行计划均走索引，零 COLLSCAN
      const { explain: byIdPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect((await repo.findByIdInTeam({ id: shareDoc._id, teamId }))?.shareId).toBe(
            'explain-share-1'
          );
        }
      });
      expect(byIdPlan.hasCollscan).toBe(false);
      expect(byIdPlan.usesIndex('_id_')).toBe(true);

      const { explain: bySharePlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect(
            (
              await repo.findByShareIdAndType({
                shareId: 'explain-share-1',
                type: PublishChannelEnum.share
              })
            )?._id
          ).toBe(shareDoc._id);
        }
      });
      expect(bySharePlan.hasCollscan).toBe(false);
      expect(bySharePlan.usesIndex('shareId_-1')).toBe(true);

      const { explain: publicMetaPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect(
            (await repo.findPublicShareMetaByShareId({ shareId: 'explain-share-1' }))?._id
          ).toBe(shareDoc._id);
        }
      });
      expect(publicMetaPlan.hasCollscan).toBe(false);
      expect(publicMetaPlan.usesIndex('shareId_-1')).toBe(true);

      const { explain: hookPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect(await repo.findHookUrlByShareId({ shareId: 'explain-share-1' })).toBe(
            'https://hook.example/explain'
          );
        }
      });
      expect(hookPlan.hasCollscan).toBe(false);
      expect(hookPlan.usesIndex('shareId_-1')).toBe(true);

      expect(await repo.findPlaygroundConfig({ appId })).not.toBeNull();
      expect(
        await repo.listByAppAndType({
          appId,
          type: PublishChannelEnum.share
        })
      ).toHaveLength(1);

      const { explain: namesPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(
            await repo.findNamesByTeamAppAndIds({ teamId, appId, ids: [shareDoc._id] })
          ).toHaveLength(1);
        }
      });
      expect(namesPlan.hasCollscan).toBe(false);

      const { explain: refsPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(
            await repo.findPublishSourceRefsByShareIds({ shareIds: ['explain-share-1'] })
          ).toHaveLength(1);
        }
      });
      expect(refsPlan.hasCollscan).toBe(false);
      expect(refsPlan.usesIndex('shareId_-1')).toBe(true);

      const { explain: transferPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(await repo.findOwnerTransferCandidates({ teamId, tmbId })).toHaveLength(3);
        }
      });
      expect(transferPlan.hasCollscan).toBe(false);
      expect(transferPlan.usesIndex('teamId_1_tmbId_1_appId_1')).toBe(true);

      const { explain: onlineWechatPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: async () => {
          expect(await Array.fromAsync(repo.iterateOnlineWechatShareIds())).toEqual([
            'explain-wechat-1'
          ]);
        }
      });
      expect(onlineWechatPlan.hasCollscan).toBe(false);
      expect(onlineWechatPlan.usesIndex('type_1_app.status_1')).toBe(true);

      const { explain: activeWechatPlan } = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: async () => {
          expect((await repo.findActiveWechatByShareId({ shareId: 'explain-wechat-1' }))?._id).toBe(
            wechatDoc._id
          );
        }
      });
      expect(activeWechatPlan.hasCollscan).toBe(false);
      expect(
        activeWechatPlan.usesIndex('shareId_-1') ||
          activeWechatPlan.usesIndex('type_1_app.status_1')
      ).toBe(true);

      // countByTeamAppAndTypes 聚合计划验证命中 teamId_1_appId_1_type_1
      const aggregateExplainRaw = await model
        .aggregate([
          {
            $match: {
              teamId: new Types.ObjectId(teamId),
              appId: new Types.ObjectId(appId),
              type: { $in: [PublishChannelEnum.share, PublishChannelEnum.wechat] }
            }
          },
          { $group: { _id: '$type', count: { $sum: 1 } } },
          { $project: { _id: 0, type: '$_id', count: 1 } }
        ])
        .explain('executionStats');
      const aggregatePlan = inspectMongoExplainResult(aggregateExplainRaw);
      expect(aggregatePlan.hasCollscan).toBe(false);
      expect(aggregatePlan.usesIndex('teamId_1_appId_1_type_1')).toBe(true);
    } finally {
      await harness.close();
    }
  });

  it('uses narrow {shareId, name} projection, normalizes missing name to "", skips dirty numeric name, issues 0 queries on empty input, and uses shareId_-1', async () => {
    const harness = await createMongoTestHarness({
      collections: [outLinkMongoCollection]
    });
    try {
      const repo = injectRepo(OutLinkRepoToken);
      const model = harness.getModel(outLinkMongoCollection);
      const teamOid = new Types.ObjectId(createEntityId());
      const tmbOid = new Types.ObjectId(createEntityId());
      const appOid = new Types.ObjectId(createEntityId());

      await model.collection.insertMany([
        {
          _id: new Types.ObjectId(),
          shareId: 'wx-valid',
          teamId: teamOid,
          tmbId: tmbOid,
          appId: appOid,
          type: PublishChannelEnum.wechat,
          name: '微信渠道-valid',
          app: { secret: 'must-not-project' }
        },
        {
          _id: new Types.ObjectId(),
          shareId: 'wx-missing-name',
          teamId: teamOid,
          tmbId: tmbOid,
          appId: appOid,
          type: PublishChannelEnum.wechat
        },
        {
          _id: new Types.ObjectId(),
          shareId: 'wx-dirty-name',
          teamId: teamOid,
          tmbId: tmbOid,
          appId: appOid,
          type: PublishChannelEnum.wechat,
          name: 12345
        }
      ]);

      const rows = await repo.listNamesByShareIdsAndType!({
        shareIds: ['wx-valid', 'wx-missing-name', 'wx-dirty-name'],
        type: PublishChannelEnum.wechat,
        useReadReplica: true
      });
      const byId = new Map(rows.map((r) => [r.shareId, r.name]));
      expect(byId.size).toBe(2);
      expect(byId.get('wx-valid')).toBe('微信渠道-valid');
      expect(byId.get('wx-missing-name')).toBe('');
      expect(byId.has('wx-dirty-name')).toBe(false);

      const findSpy = vi.spyOn(model, 'find');
      expect(
        await repo.listNamesByShareIdsAndType!({ shareIds: [], type: PublishChannelEnum.wechat })
      ).toEqual([]);
      expect(findSpy).not.toHaveBeenCalled();
      findSpy.mockRestore();

      const plan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.listNamesByShareIdsAndType!({
            shareIds: ['wx-valid'],
            type: PublishChannelEnum.wechat
          })
      });
      expect(plan.projection).toEqual({ _id: 0, shareId: 1, name: 1 });
      expect(plan.explain.hasCollscan).toBe(false);
      expect(plan.explain.usesIndex('shareId_-1')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
