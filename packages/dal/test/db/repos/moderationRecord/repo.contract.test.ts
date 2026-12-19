import { sql } from 'kysely';
import { Types, type Model } from 'mongoose';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import {
  getOceanBaseExecutor,
  isOceanBaseUniqueConflictOnKey
} from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  MongoExplainStatsSchema,
  collectMongoWinningPlanStages,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  explainCapturedOceanBaseQueries,
  isMongoIndexScanStage,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { ModerationRecordRepoToken } from '@fastgpt/dal/db/repos/moderationRecord/repo';
import {
  DEFAULT_MODERATION_RECORD_PAGE_LIMIT,
  MAX_MODERATION_RECORD_PAGE_LIMIT,
  type CreateModerationRecordWriteInput
} from '@fastgpt/dal/db/repos/moderationRecord/repo.type';
import {
  ModerationRecordCollectionName,
  moderationRecordMongoCollection,
  type ModerationRecordMongoDoc
} from '../../../../db/repos/moderationRecord/mongo/schema';
import {
  MODERATION_RECORD_OCEANBASE_DDL,
  ModerationRecordTableName,
  type ModerationRecordDatabase
} from '../../../../db/repos/moderationRecord/oceanbase/table';

describe('ModerationRecordRepository OceanBase DDL & L0 SQL behavior', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with scalar filter indexes and detail JSON', () => {
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'CREATE TABLE IF NOT EXISTS `system_moderation_records`'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain('`team_id` VARCHAR(128) NULL');
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain('`app_id` VARCHAR(128) NULL');
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain('`action_taken` VARCHAR(64) NOT NULL');
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain('`detail` JSON NOT NULL');
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_ctime_id` (`create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_team_ctime_id` (`team_id`, `create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_verdict_ctime_id` (`verdict`, `create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_stage_ctime_id` (`stage`, `create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_app_ctime_id` (`app_id`, `create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'KEY `fg_mod_rec_action_ctime_id` (`action_taken`, `create_time`, `_id`)'
    );
    expect(MODERATION_RECORD_OCEANBASE_DDL).toContain(
      'DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;'
    );
  });

  it('registers both mongo and oceanbase backends when OceanBase tables & DDLs are configured', () => {
    const backends = createContractBackends({
      mongoCollections: [moderationRecordMongoCollection],
      oceanBaseTables: [ModerationRecordTableName],
      oceanBaseDdls: [MODERATION_RECORD_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });

  it('compiles Kysely queries, parses detail JSON, coerces count(*), isolates corrupted rows, and wraps duplicates (L0)', async () => {
    const now = new Date('2026-12-15T10:00:00.123Z');
    const validId = createEntityId();
    const corruptedId = createEntityId();
    const dupId = createEntityId();

    const validRow = {
      _id: validId,
      team_id: 'team-l0',
      app_id: null,
      stage: ModerationStageEnum.entry,
      verdict: 'pass',
      action_taken: ModerationActionEnum.pass,
      create_time: now,
      detail: JSON.stringify({
        content: 'hello l0',
        keywords: [],
        hits: []
      })
    };
    const corruptedRow = {
      _id: corruptedId,
      team_id: 'team-l0',
      app_id: null,
      stage: ModerationStageEnum.entry,
      verdict: 'pass',
      action_taken: ModerationActionEnum.pass,
      create_time: now,
      detail: JSON.stringify({
        missingContent: true
      })
    };

    const { db, queries } = createMockOceanBaseKysely((q) => {
      const normalized = q.sql.toLowerCase();
      if (normalized.startsWith('insert into `system_moderation_records`')) {
        if (q.parameters[0] === dupId) {
          throw Object.assign(new Error("Duplicate entry for key 'PRIMARY'"), {
            code: 'ER_DUP_ENTRY',
            errno: 1062
          });
        }
        return { rows: [], numAffectedRows: 1n };
      }
      if (normalized.includes('count(*)')) {
        return { rows: [{ count: '2' }] };
      }
      if (normalized.includes('where `_id` = ?')) {
        return { rows: [q.parameters[0] === corruptedId ? corruptedRow : validRow] };
      }
      if (normalized.includes('order by `create_time` desc, `_id` desc')) {
        return { rows: [validRow, corruptedRow] };
      }
      return { rows: [] };
    });

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(ModerationRecordRepoToken);

    const found = await repo.findById({ id: validId.toUpperCase() });
    expect(found).toEqual({
      _id: validId,
      teamId: 'team-l0',
      tmbId: undefined,
      appId: undefined,
      chatId: undefined,
      responseChatItemId: undefined,
      requestId: undefined,
      stage: ModerationStageEnum.entry,
      nodeId: undefined,
      nodeName: undefined,
      targetField: undefined,
      content: 'hello l0',
      pluginId: undefined,
      provider: undefined,
      verdict: 'pass',
      keywords: [],
      hits: [],
      errorMessage: undefined,
      actionTaken: ModerationActionEnum.pass,
      duration: undefined,
      createTime: now
    });

    await expect(repo.findById({ id: corruptedId })).rejects.toBeInstanceOf(DbRecordCorruptedError);

    const page = await repo.findPage({ filter: { teamId: 'team-l0' } });
    expect(page.total).toBe(2);
    expect(page.list).toEqual([found]);

    await expect(
      repo.create({
        data: {
          _id: dupId,
          stage: ModerationStageEnum.entry,
          content: 'dup',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        }
      })
    ).rejects.toBeInstanceOf(DbUniqueConflictError);

    const allSql = queries.map((q) => q.sql).join('\n');
    expect(allSql).toContain('order by `create_time` desc, `_id` desc');
  });
});

describe('ModerationRecordRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [moderationRecordMongoCollection],
    oceanBaseTables: [ModerationRecordTableName],
    oceanBaseDdls: [MODERATION_RECORD_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(ModerationRecordRepoToken);

      beforeAll(async () => {
        ctx = await backend.setup();
      }, 60_000);

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      }, 60_000);

      it('supports CRUD, normalizes IDs, defaults keywords/hits, and normalizes legacy nulls', async () => {
        const id = createEntityId();
        const createTime = new Date('2026-11-30T10:15:30.123Z');

        const created = await repo.create({
          data: {
            _id: id.toUpperCase(),
            teamId: 'team-alpha',
            tmbId: 'tmb-1',
            appId: 'app-alpha',
            chatId: 'chat-1',
            responseChatItemId: 'item-1',
            requestId: 'req-1',
            stage: ModerationStageEnum.modelInput,
            nodeId: 'node-1',
            nodeName: 'LLM Node',
            targetField: 'systemPrompt',
            content: 'suspicious prompt',
            pluginId: 'baidu-moderation',
            provider: 'baidu',
            verdict: 'suspected',
            keywords: ['flag1'],
            hits: [
              {
                label: 'politics',
                providerLabel: '涉政',
                score: 0.88,
                keywords: ['flag1']
              }
            ],
            errorMessage: undefined,
            actionTaken: ModerationActionEnum.replace,
            duration: 42,
            createTime
          }
        });

        expect(created).toEqual({
          _id: id,
          teamId: 'team-alpha',
          tmbId: 'tmb-1',
          appId: 'app-alpha',
          chatId: 'chat-1',
          responseChatItemId: 'item-1',
          requestId: 'req-1',
          stage: ModerationStageEnum.modelInput,
          nodeId: 'node-1',
          nodeName: 'LLM Node',
          targetField: 'systemPrompt',
          content: 'suspicious prompt',
          pluginId: 'baidu-moderation',
          provider: 'baidu',
          verdict: 'suspected',
          keywords: ['flag1'],
          hits: [
            {
              label: 'politics',
              providerLabel: '涉政',
              score: 0.88,
              keywords: ['flag1']
            }
          ],
          errorMessage: undefined,
          actionTaken: ModerationActionEnum.replace,
          duration: 42,
          createTime
        });

        expect(await repo.findById({ id: id.toUpperCase(), useReadReplica: true })).toEqual(
          created
        );
        expect(await repo.findById({ id: 'invalid-id' })).toBeNull();
        expect(await repo.findById({ id: createEntityId() })).toBeNull();

        const minimal = await repo.create({
          data: {
            stage: ModerationStageEnum.entry,
            content: 'minimal content',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass
          }
        });
        expect(minimal._id).toMatch(/^[0-9a-f]{24}$/);
        expect(minimal.keywords).toEqual([]);
        expect(minimal.hits).toEqual([]);
        expect(minimal.createTime).toBeInstanceOf(Date);

        // 存量文档 null/缺失字段在 findById 与 findPage 中安全归一化
        const legacyNullId = createEntityId();
        const legacyOmittedId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ModerationRecordCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyNullId),
                  teamId: null,
                  tmbId: null,
                  appId: null,
                  chatId: null,
                  responseChatItemId: null,
                  requestId: null,
                  stage: ModerationStageEnum.output,
                  nodeId: null,
                  nodeName: null,
                  targetField: null,
                  content: 'legacy null arrays',
                  pluginId: null,
                  provider: null,
                  verdict: 'block',
                  keywords: null,
                  hits: null,
                  errorMessage: null,
                  actionTaken: ModerationActionEnum.block,
                  duration: null,
                  createTime: new Date('2026-11-30T09:00:00.000Z')
                }
              }
            : {
                table: ModerationRecordTableName,
                row: {
                  _id: legacyNullId,
                  team_id: null,
                  app_id: null,
                  stage: ModerationStageEnum.output,
                  verdict: 'block',
                  action_taken: ModerationActionEnum.block,
                  create_time: new Date('2026-11-30T09:00:00.000Z'),
                  detail: JSON.stringify({
                    tmbId: null,
                    chatId: null,
                    responseChatItemId: null,
                    requestId: null,
                    nodeId: null,
                    nodeName: null,
                    targetField: null,
                    content: 'legacy null arrays',
                    pluginId: null,
                    provider: null,
                    keywords: null,
                    hits: null,
                    errorMessage: null,
                    duration: null
                  })
                }
              }
        );
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ModerationRecordCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyOmittedId),
                  stage: ModerationStageEnum.entry,
                  content: 'legacy omitted arrays',
                  verdict: 'pass',
                  hits: [{ label: 'porn', providerLabel: null, score: null, keywords: null }],
                  actionTaken: ModerationActionEnum.pass,
                  createTime: new Date('2026-11-30T08:00:00.000Z')
                }
              }
            : {
                table: ModerationRecordTableName,
                row: {
                  _id: legacyOmittedId,
                  team_id: null,
                  app_id: null,
                  stage: ModerationStageEnum.entry,
                  verdict: 'pass',
                  action_taken: ModerationActionEnum.pass,
                  create_time: new Date('2026-11-30T08:00:00.000Z'),
                  detail: JSON.stringify({
                    content: 'legacy omitted arrays',
                    hits: [{ label: 'porn', providerLabel: null, score: null, keywords: null }]
                  })
                }
              }
        );

        const loadedLegacyNull = await repo.findById({ id: legacyNullId });
        expect(loadedLegacyNull).toEqual({
          _id: legacyNullId,
          teamId: undefined,
          tmbId: undefined,
          appId: undefined,
          chatId: undefined,
          responseChatItemId: undefined,
          requestId: undefined,
          stage: ModerationStageEnum.output,
          nodeId: undefined,
          nodeName: undefined,
          targetField: undefined,
          content: 'legacy null arrays',
          pluginId: undefined,
          provider: undefined,
          verdict: 'block',
          keywords: [],
          hits: [],
          errorMessage: undefined,
          actionTaken: ModerationActionEnum.block,
          duration: undefined,
          createTime: new Date('2026-11-30T09:00:00.000Z')
        });

        const loadedLegacyOmitted = await repo.findById({ id: legacyOmittedId });
        expect(loadedLegacyOmitted?.keywords).toEqual([]);
        expect(loadedLegacyOmitted?.hits).toEqual([
          {
            label: 'porn',
            providerLabel: undefined,
            score: undefined,
            keywords: undefined
          }
        ]);
      });

      it('fails fast on corrupted single rows and warns-and-skips corrupted rows in findPage', async () => {
        const validRecord = await repo.create({
          data: {
            teamId: 'team-corrupt',
            stage: ModerationStageEnum.entry,
            content: 'valid record',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: new Date('2026-11-30T10:00:00.000Z')
          }
        });

        if (ctx.dialect === 'mongo') {
          const badNullDateId = createEntityId();
          const badEmptyDateId = createEntityId();
          const badStringIsoDateId = createEntityId();
          const badChatIdRowId = createEntityId();

          await ctx.insertRawRow({
            table: ModerationRecordCollectionName,
            row: {
              _id: new Types.ObjectId(badNullDateId),
              teamId: 'team-corrupt',
              stage: ModerationStageEnum.entry,
              content: 'null date',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: null
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordCollectionName,
            row: {
              _id: new Types.ObjectId(badEmptyDateId),
              teamId: 'team-corrupt',
              stage: ModerationStageEnum.entry,
              content: 'empty date',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: ''
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordCollectionName,
            row: {
              _id: new Types.ObjectId(badStringIsoDateId),
              teamId: 'team-corrupt',
              stage: ModerationStageEnum.entry,
              content: 'string iso date',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: '2026-11-30T09:30:00.000Z'
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordCollectionName,
            row: {
              _id: new Types.ObjectId(badChatIdRowId),
              teamId: 'team-corrupt',
              chatId: 'c'.repeat(1025),
              stage: ModerationStageEnum.entry,
              content: 'oversized chatId',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: new Date('2026-11-30T08:00:00.000Z')
            }
          });

          for (const badId of [badNullDateId, badEmptyDateId, badStringIsoDateId, badChatIdRowId]) {
            await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(
              DbRecordCorruptedError
            );
          }

          const page = await repo.findPage({ filter: { teamId: 'team-corrupt' } });
          expect(page.total).toBe(5);
          expect(page.list).toEqual([validRecord]);

          // 混合场景：09:00 为 ISO 字符串日期，08:00 为 BSON Date，列表与单条读取保持同一口径且带 startTime 不漏有效 BSON Date 行
          await ctx.clearAll();
          const mixedStringId = createEntityId();
          const mixedEarlyBson = await repo.create({
            data: {
              teamId: 'team-mixed-dates',
              stage: ModerationStageEnum.entry,
              content: '08:00 bson',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: new Date('2026-11-30T08:00:00.000Z')
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordCollectionName,
            row: {
              _id: new Types.ObjectId(mixedStringId),
              teamId: 'team-mixed-dates',
              stage: ModerationStageEnum.entry,
              content: '09:00 iso string',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: '2026-11-30T09:00:00.000Z'
            }
          });
          await expect(repo.findById({ id: mixedStringId })).rejects.toBeInstanceOf(
            DbRecordCorruptedError
          );
          expect((await repo.findPage({ filter: { teamId: 'team-mixed-dates' } })).list).toEqual([
            mixedEarlyBson
          ]);
          expect(
            await repo.findPage({
              filter: {
                teamId: 'team-mixed-dates',
                startTime: new Date('2026-11-30T08:30:00.000Z')
              }
            })
          ).toEqual({ total: 0, list: [] });

          const mixedLateBson = await repo.create({
            data: {
              teamId: 'team-mixed-dates',
              stage: ModerationStageEnum.entry,
              content: '09:00 bson',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: new Date('2026-11-30T09:00:00.000Z')
            }
          });
          expect(
            await repo.findPage({
              filter: {
                teamId: 'team-mixed-dates',
                startTime: new Date('2026-11-30T08:30:00.000Z')
              }
            })
          ).toEqual({ total: 1, list: [mixedLateBson] });
          expect((await repo.findPage({ filter: { teamId: 'team-mixed-dates' } })).list).toEqual([
            mixedLateBson,
            mixedEarlyBson
          ]);
        } else {
          const badMissingContentId = createEntityId();
          const badDetailShapeId = createEntityId();
          const badKeywordsTypeId = createEntityId();
          const badChatIdRowId = createEntityId();

          await ctx.insertRawRow({
            table: ModerationRecordTableName,
            row: {
              _id: badMissingContentId,
              team_id: 'team-corrupt',
              app_id: null,
              stage: ModerationStageEnum.entry,
              verdict: 'pass',
              action_taken: ModerationActionEnum.pass,
              create_time: new Date('2026-11-30T09:30:00.000Z'),
              detail: JSON.stringify({})
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordTableName,
            row: {
              _id: badDetailShapeId,
              team_id: 'team-corrupt',
              app_id: null,
              stage: ModerationStageEnum.entry,
              verdict: 'pass',
              action_taken: ModerationActionEnum.pass,
              create_time: new Date('2026-11-30T09:00:00.000Z'),
              detail: JSON.stringify('corrupted-non-object')
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordTableName,
            row: {
              _id: badKeywordsTypeId,
              team_id: 'team-corrupt',
              app_id: null,
              stage: ModerationStageEnum.entry,
              verdict: 'pass',
              action_taken: ModerationActionEnum.pass,
              create_time: new Date('2026-11-30T08:30:00.000Z'),
              detail: JSON.stringify({ content: 'bad keywords', keywords: 'not-an-array' })
            }
          });
          await ctx.insertRawRow({
            table: ModerationRecordTableName,
            row: {
              _id: badChatIdRowId,
              team_id: 'team-corrupt',
              app_id: null,
              stage: ModerationStageEnum.entry,
              verdict: 'pass',
              action_taken: ModerationActionEnum.pass,
              create_time: new Date('2026-11-30T08:00:00.000Z'),
              detail: JSON.stringify({ content: 'oversized chatId', chatId: 'c'.repeat(1025) })
            }
          });

          for (const badId of [
            badMissingContentId,
            badDetailShapeId,
            badKeywordsTypeId,
            badChatIdRowId
          ]) {
            await expect(repo.findById({ id: badId })).rejects.toBeInstanceOf(
              DbRecordCorruptedError
            );
          }

          const page = await repo.findPage({ filter: { teamId: 'team-corrupt' } });
          expect(page.total).toBe(5);
          expect(page.list).toEqual([validRecord]);
        }
      });

      it('degrades unknown persisted enums to unknown on read while strictly rejecting invalid enums on write', async () => {
        const legacyEnumId = createEntityId();
        const createTime = new Date('2026-11-30T09:00:00.000Z');
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ModerationRecordCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyEnumId),
                  teamId: 'team-legacy-enum',
                  stage: 'legacy_stage',
                  content: 'legacy enum content',
                  verdict: 'legacy_verdict',
                  actionTaken: 'legacy_action',
                  createTime
                }
              }
            : {
                table: ModerationRecordTableName,
                row: {
                  _id: legacyEnumId,
                  team_id: 'team-legacy-enum',
                  app_id: null,
                  stage: 'legacy_stage',
                  verdict: 'legacy_verdict',
                  action_taken: 'legacy_action',
                  create_time: createTime,
                  detail: JSON.stringify({ content: 'legacy enum content' })
                }
              }
        );

        const loaded = await repo.findById({ id: legacyEnumId });
        expect(loaded).toMatchObject({
          _id: legacyEnumId,
          teamId: 'team-legacy-enum',
          stage: UNKNOWN_ENUM_VALUE,
          verdict: UNKNOWN_ENUM_VALUE,
          actionTaken: UNKNOWN_ENUM_VALUE,
          content: 'legacy enum content',
          createTime
        });

        const page = await repo.findPage({ filter: { teamId: 'team-legacy-enum' } });
        expect(page).toEqual({ total: 1, list: loaded ? [loaded] : [] });

        const invalidPayloads: unknown[] = [
          {
            stage: 'legacy_stage',
            content: 'bad stage',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass
          },
          {
            stage: ModerationStageEnum.entry,
            content: 'bad verdict',
            verdict: UNKNOWN_ENUM_VALUE,
            actionTaken: ModerationActionEnum.pass
          },
          {
            stage: ModerationStageEnum.entry,
            content: 'bad action',
            verdict: 'pass',
            actionTaken: 'legacy_action'
          }
        ];
        for (const payload of invalidPayloads) {
          await expect(
            repo.create({ data: payload as CreateModerationRecordWriteInput })
          ).rejects.toThrow(z.ZodError);
        }

        // 双引擎写路径统一拒绝空字符串 content（对齐 Mongo required: true 行为），同时保留历史空串可读。
        const totalBeforeEmptyWrite = (await repo.findPage({ filter: {} })).total;
        await expect(
          repo.create({
            data: {
              stage: ModerationStageEnum.entry,
              content: '',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass
            }
          })
        ).rejects.toThrow(z.ZodError);
        expect((await repo.findPage({ filter: {} })).total).toBe(totalBeforeEmptyWrite);

        const legacyEmptyContentId = createEntityId();
        await ctx.insertRawRow(
          ctx.dialect === 'mongo'
            ? {
                table: ModerationRecordCollectionName,
                row: {
                  _id: new Types.ObjectId(legacyEmptyContentId),
                  stage: ModerationStageEnum.entry,
                  content: '',
                  verdict: 'pass',
                  actionTaken: ModerationActionEnum.pass,
                  createTime: new Date('2026-11-30T08:00:00.000Z')
                }
              }
            : {
                table: ModerationRecordTableName,
                row: {
                  _id: legacyEmptyContentId,
                  team_id: null,
                  app_id: null,
                  stage: ModerationStageEnum.entry,
                  verdict: 'pass',
                  action_taken: ModerationActionEnum.pass,
                  create_time: new Date('2026-11-30T08:00:00.000Z'),
                  detail: JSON.stringify({ content: '' })
                }
              }
        );
        const legacyEmptyRow = await repo.findById({ id: legacyEmptyContentId });
        expect(legacyEmptyRow).not.toBeNull();
        expect(legacyEmptyRow?.content).toBe('');
      });

      it('wraps duplicate _id conflict into DbUniqueConflictError', async () => {
        const duplicatedId = createEntityId();
        await repo.create({
          data: {
            _id: duplicatedId,
            stage: ModerationStageEnum.entry,
            content: 'first',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass
          }
        });

        let caught: unknown;
        try {
          await repo.create({
            data: {
              _id: duplicatedId,
              stage: ModerationStageEnum.entry,
              content: 'second',
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass
            }
          });
        } catch (error) {
          caught = error;
        }

        expect(caught).toBeInstanceOf(DbUniqueConflictError);
        if (caught instanceof DbUniqueConflictError) {
          expect(caught.code).toBe('DB_UNIQUE_CONFLICT');
          expect(caught.table).toBe(
            ctx.dialect === 'mongo' ? ModerationRecordCollectionName : ModerationRecordTableName
          );
          if (ctx.dialect === 'oceanbase') {
            expect(
              isOceanBaseUniqueConflictOnKey({
                error: caught,
                table: ModerationRecordTableName,
                keyNames: ['PRIMARY']
              })
            ).toBe(true);
          }
        }
      });

      it('paginates deterministically, clamps bounds, and supports all filters including startTime/endTime', async () => {
        const t1 = new Date('2026-11-30T01:00:00.000Z');
        const t2 = new Date('2026-11-30T02:00:00.000Z');
        const t3 = new Date('2026-11-30T03:00:00.000Z');
        const t4 = new Date('2026-11-30T04:00:00.000Z');

        const r1 = await repo.create({
          data: {
            teamId: 'team-1',
            appId: 'app-1',
            stage: ModerationStageEnum.entry,
            content: 'r1',
            verdict: 'pass',
            actionTaken: ModerationActionEnum.pass,
            createTime: t1
          }
        });
        const r2 = await repo.create({
          data: {
            teamId: 'team-1',
            appId: 'app-2',
            stage: ModerationStageEnum.modelInput,
            content: 'r2',
            verdict: 'suspected',
            actionTaken: ModerationActionEnum.replace,
            createTime: t2
          }
        });
        const r3 = await repo.create({
          data: {
            teamId: 'team-2',
            appId: 'app-1',
            stage: ModerationStageEnum.output,
            content: 'r3',
            verdict: 'block',
            actionTaken: ModerationActionEnum.block,
            createTime: t3
          }
        });
        const r4 = await repo.create({
          data: {
            teamId: 'team-2',
            appId: 'app-2',
            stage: ModerationStageEnum.entry,
            content: 'r4',
            verdict: 'error',
            actionTaken: ModerationActionEnum.pass,
            createTime: t4
          }
        });

        expect((await repo.findPage({ filter: { teamId: 'team-1' } })).list).toEqual([r2, r1]);
        expect((await repo.findPage({ filter: { appId: 'app-1' } })).list).toEqual([r3, r1]);
        expect(
          (await repo.findPage({ filter: { stage: ModerationStageEnum.entry } })).list
        ).toEqual([r4, r1]);
        expect((await repo.findPage({ filter: { verdict: 'block' } })).list).toEqual([r3]);
        expect(
          (await repo.findPage({ filter: { actionTaken: ModerationActionEnum.replace } })).list
        ).toEqual([r2]);

        // 时间范围包含边界（$gte / $lte）
        const rangePage = await repo.findPage({
          filter: { startTime: t2, endTime: t3 },
          useReadReplica: true
        });
        expect(rangePage).toEqual({ total: 2, list: [r3, r2] });
        expect((await repo.findPage({ filter: { startTime: t4 } })).list).toEqual([r4]);
        expect((await repo.findPage({ filter: { endTime: t1 } })).list).toEqual([r1]);

        // 分页偏移与上下界归一化
        expect(await repo.findPage({ filter: {}, offset: -5, limit: 0 })).toEqual({
          total: 4,
          list: [r4]
        });
        expect(await repo.findPage({ filter: {}, offset: 1.9, limit: 2.9 })).toEqual({
          total: 4,
          list: [r3, r2]
        });

        // 超过默认页大小(20)与上限(100)时的截断行为
        await ctx.clearAll();
        const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            ModerationRecordMongoDoc,
            Model<ModerationRecordMongoDoc>
          >(moderationRecordMongoCollection);
          await model.insertMany(
            Array.from({ length: MAX_MODERATION_RECORD_PAGE_LIMIT + 5 }, (_, index) => ({
              _id: new Types.ObjectId(),
              teamId: 'team-bulk',
              stage: ModerationStageEnum.entry,
              content: `bulk-${index}`,
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: new Date(baseMs + index * 1000)
            }))
          );
        } else {
          await getOceanBaseExecutor<ModerationRecordDatabase>({ datasource: 'main' })
            .insertInto(ModerationRecordTableName)
            .values(
              Array.from({ length: MAX_MODERATION_RECORD_PAGE_LIMIT + 5 }, (_, index) => ({
                _id: createEntityId(),
                team_id: 'team-bulk',
                app_id: null,
                stage: ModerationStageEnum.entry,
                verdict: 'pass',
                action_taken: ModerationActionEnum.pass,
                create_time: new Date(baseMs + index * 1000),
                detail: JSON.stringify({ content: `bulk-${index}` })
              }))
            )
            .execute();
        }

        const defaultPage = await repo.findPage({ filter: { teamId: 'team-bulk' } });
        expect(defaultPage.total).toBe(MAX_MODERATION_RECORD_PAGE_LIMIT + 5);
        expect(defaultPage.list).toHaveLength(DEFAULT_MODERATION_RECORD_PAGE_LIMIT);

        const cappedPage = await repo.findPage({
          filter: { teamId: 'team-bulk' },
          offset: 0,
          limit: MAX_MODERATION_RECORD_PAGE_LIMIT + 50
        });
        expect(cappedPage.total).toBe(MAX_MODERATION_RECORD_PAGE_LIMIT + 5);
        expect(cappedPage.list).toHaveLength(MAX_MODERATION_RECORD_PAGE_LIMIT);

        // 同毫秒 createTime 50 条记录分 5 页读取（每页 10 条）：稳定排序副键 _id: -1 确保 50 条不重不漏
        await ctx.clearAll();
        const sameTimestamp = new Date('2026-11-30T12:00:00.000Z');
        const sameMsIds = Array.from({ length: 50 }, () => createEntityId());
        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            ModerationRecordMongoDoc,
            Model<ModerationRecordMongoDoc>
          >(moderationRecordMongoCollection);
          await model.insertMany(
            sameMsIds.map((docId, index) => ({
              _id: new Types.ObjectId(docId),
              teamId: 'team-same-ms',
              stage: ModerationStageEnum.entry,
              content: `same-ms-${index}`,
              verdict: 'pass',
              actionTaken: ModerationActionEnum.pass,
              createTime: sameTimestamp
            }))
          );
        } else {
          await getOceanBaseExecutor<ModerationRecordDatabase>({ datasource: 'main' })
            .insertInto(ModerationRecordTableName)
            .values(
              sameMsIds.map((docId, index) => ({
                _id: docId,
                team_id: 'team-same-ms',
                app_id: null,
                stage: ModerationStageEnum.entry,
                verdict: 'pass',
                action_taken: ModerationActionEnum.pass,
                create_time: sameTimestamp,
                detail: JSON.stringify({ content: `same-ms-${index}` })
              }))
            )
            .execute();
        }

        const seenIds: string[] = [];
        for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
          const page = await repo.findPage({
            filter: { teamId: 'team-same-ms' },
            offset: pageIndex * 10,
            limit: 10
          });
          expect(page.total).toBe(50);
          expect(page.list).toHaveLength(10);
          seenIds.push(...page.list.map((item) => item._id));
        }
        expect(new Set(seenIds).size).toBe(50);
        const expectedDescendingIds = [...sameMsIds].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
        expect(seenIds).toEqual(expectedDescendingIds);
      });

      it('validates session dialect and datasource on the very first line before invalid-id short-circuits', async () => {
        const wrongDialectTx = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: {}
        }).session;
        const wrongDatasourceTx = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: {}
        }).session;

        for (const badTx of [wrongDialectTx, wrongDatasourceTx]) {
          await expect(repo.findById({ id: 'invalid-id', tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
          await expect(
            repo.create({
              data: {
                stage: ModerationStageEnum.entry,
                content: 'bad tx',
                verdict: 'pass',
                actionTaken: ModerationActionEnum.pass
              },
              tx: badTx
            })
          ).rejects.toThrow(DbConfigurationError);
          await expect(repo.findPage({ filter: {}, tx: badTx })).rejects.toThrow(
            DbConfigurationError
          );
        }
      });

      it('commits with afterCommit hooks, executes findPage sequentially inside active tx, and rolls back on error', async () => {
        const events: string[] = [];
        const callSequence: string[] = [];
        let restoreSpies: (() => void) | undefined;

        if (ctx.dialect === 'mongo') {
          const model = getDbRuntime().bindMongoModel<
            ModerationRecordMongoDoc,
            Model<ModerationRecordMongoDoc>
          >(moderationRecordMongoCollection);
          const originalCountDocuments = model.countDocuments.bind(model);
          const originalFind = model.find.bind(model);

          const countSpy = vi
            .spyOn(model, 'countDocuments')
            .mockImplementation((...args: Parameters<typeof originalCountDocuments>) => {
              callSequence.push('count:start');
              const query = originalCountDocuments(...args);
              const originalThen = query.then.bind(query);
              query.then = <TResult1 = number, TResult2 = never>(
                onFulfilled?: Parameters<typeof originalThen<TResult1, TResult2>>[0],
                onRejected?: Parameters<typeof originalThen<TResult1, TResult2>>[1]
              ) =>
                originalThen((res) => {
                  callSequence.push('count:resolved');
                  return res;
                }).then(onFulfilled, onRejected);
              return query;
            });
          const findSpy = vi
            .spyOn(model, 'find')
            .mockImplementation((...args: Parameters<typeof originalFind>) => {
              callSequence.push('find:start');
              return originalFind(...args);
            });
          restoreSpies = () => {
            countSpy.mockRestore();
            findSpy.mockRestore();
          };
        }

        try {
          const committed = await runInTransaction(async (tx) => {
            const created = await repo.create({
              data: {
                teamId: 'team-tx',
                stage: ModerationStageEnum.entry,
                content: 'tx committed content',
                verdict: 'pass',
                actionTaken: ModerationActionEnum.pass
              },
              tx
            });

            const inTxById = await repo.findById({
              id: created._id,
              tx,
              useReadReplica: true
            });
            expect(inTxById?._id).toBe(created._id);

            const inTxPage = await repo.findPage({
              filter: { teamId: 'team-tx' },
              tx,
              useReadReplica: true
            });
            expect(inTxPage.total).toBe(1);
            expect(inTxPage.list.map((item) => item._id)).toEqual([created._id]);

            tx.afterCommit(() => {
              events.push(`first:${created._id}`);
            });
            tx.afterCommit(() => {
              events.push(`second:${created.teamId}`);
            });
            return created;
          });

          expect(events).toEqual([`first:${committed._id}`, 'second:team-tx']);
          if (ctx.dialect === 'mongo') {
            // 事务内 findPage 必须先等 countDocuments 完成再发起 find（严格串行，禁止同 session 并发）
            expect(callSequence).toEqual(['count:start', 'count:resolved', 'find:start']);
          }
        } finally {
          restoreSpies?.();
        }

        const abortedHook = vi.fn();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              data: {
                teamId: 'team-tx-rollback',
                stage: ModerationStageEnum.output,
                content: 'tx aborted content',
                verdict: 'block',
                actionTaken: ModerationActionEnum.block
              },
              tx
            });
            tx.afterCommit(abortedHook);
            throw new Error('simulated moderation tx failure');
          })
        ).rejects.toThrow('simulated moderation tx failure');

        expect(abortedHook).not.toHaveBeenCalled();
        expect(await repo.findPage({ filter: { teamId: 'team-tx-rollback' } })).toEqual({
          total: 0,
          list: []
        });
      });

      it('uses declared OceanBase indexes across findById and findPage filters (EXPLAIN)', async () => {
        if (ctx.dialect !== 'oceanbase') {
          return;
        }
        const obDb = getOceanBaseExecutor<ModerationRecordDatabase>({ datasource: 'main' });
        const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
        const verdicts = ['pass', 'suspected', 'block', 'error'] as const;
        const stages = [
          ModerationStageEnum.entry,
          ModerationStageEnum.modelInput,
          ModerationStageEnum.output
        ] as const;
        const actions = [
          ModerationActionEnum.pass,
          ModerationActionEnum.replace,
          ModerationActionEnum.block
        ] as const;
        const targetId = createEntityId();

        await obDb
          .insertInto(ModerationRecordTableName)
          .values(
            Array.from({ length: 180 }, (_, index) => ({
              _id: index === 0 ? targetId : createEntityId(),
              team_id: `team-${index % 12}`,
              app_id: `app-${index % 15}`,
              stage: stages[index % stages.length]!,
              verdict: verdicts[index % verdicts.length]!,
              action_taken: actions[index % actions.length]!,
              create_time: new Date(baseMs + index * 1000),
              detail: JSON.stringify({ content: `sample-${index}`, keywords: [], hits: [] })
            }))
          )
          .execute();
        await sql`ANALYZE TABLE ${sql.table(ModerationRecordTableName)}`.execute(obDb);

        const byIdPlans = await explainCapturedOceanBaseQueries({
          db: obDb,
          run: () => repo.findById({ id: targetId })
        });
        expect(byIdPlans).toHaveLength(1);
        expect(byIdPlans[0]?.plan).not.toContain('TABLE FULL SCAN');

        const cases = [
          { filter: {}, expectedIndex: 'fg_mod_rec_ctime_id' },
          { filter: { teamId: 'team-3' }, expectedIndex: 'fg_mod_rec_team_ctime_id' },
          { filter: { appId: 'app-7' }, expectedIndex: 'fg_mod_rec_app_ctime_id' },
          {
            filter: { stage: ModerationStageEnum.output },
            expectedIndex: 'fg_mod_rec_stage_ctime_id'
          },
          { filter: { verdict: 'block' }, expectedIndex: 'fg_mod_rec_verdict_ctime_id' },
          {
            filter: { actionTaken: ModerationActionEnum.block },
            expectedIndex: 'fg_mod_rec_action_ctime_id'
          }
        ] as const;

        for (const { filter, expectedIndex } of cases) {
          const queryPlans = await explainCapturedOceanBaseQueries({
            db: obDb,
            run: () => repo.findPage({ filter, offset: 0, limit: 20 })
          });
          const listPlan = queryPlans.find((item) => item.sql.toLowerCase().includes('order by'));
          expect(listPlan, `missing list query for ${JSON.stringify(filter)}`).toBeDefined();
          expect(listPlan!.plan).toContain(expectedIndex);
          expect(listPlan!.plan).not.toContain('|SORT');
          if (Object.keys(filter).length === 0) {
            // 无筛选全表按时间倒序分页：OceanBase 对无范围界限的索引倒扫也标注 TABLE FULL SCAN，
            // 需确认命中 fg_mod_rec_ctime_id 索引并带 Reverse + limit 下推，而非裸主表全扫。
            expect(listPlan!.plan).toContain('fg_mod_rec_ctime_id,Reverse');
            expect(listPlan!.plan).not.toMatch(
              /TABLE FULL SCAN\s*\|\s*system_moderation_records\s*\|/
            );
          } else {
            expect(listPlan!.plan).not.toContain('TABLE FULL SCAN');
          }
        }
      });
    });
  }
});

describe('ModerationRecordRepository MongoDB indexes & query plans', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('preserves all 5 managed compound indexes, verifies same-ms unindexed pagination, and executes IXSCAN with zero SORT using actual findPage args', async () => {
    const harness = await createMongoTestHarness({
      collections: [moderationRecordMongoCollection]
    });

    try {
      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [moderationRecordMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);

      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      const collection = db.collection(ModerationRecordCollectionName);
      const liveIndexes = await collection.indexes();
      const indexByName = new Map(liveIndexes.map((idx) => [idx.name, idx]));

      expect(indexByName.get('fg_mod_rec_ctime_id')?.key).toEqual({ createTime: -1, _id: -1 });
      expect(indexByName.get('fg_mod_rec_team_ctime_id')?.key).toEqual({
        teamId: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_verdict_ctime_id')?.key).toEqual({
        verdict: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_stage_ctime_id')?.key).toEqual({
        stage: 1,
        createTime: -1,
        _id: -1
      });
      expect(indexByName.get('fg_mod_rec_app_ctime_id')?.key).toEqual({
        appId: 1,
        createTime: -1,
        _id: -1
      });

      const baseMs = Date.UTC(2026, 10, 30, 0, 0, 0);
      const verdicts = ['pass', 'suspected', 'block', 'error'] as const;
      const stages = [
        ModerationStageEnum.entry,
        ModerationStageEnum.modelInput,
        ModerationStageEnum.output
      ] as const;

      await collection.insertMany(
        Array.from({ length: 240 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: `team-${index % 8}`,
          appId: `app-${index % 10}`,
          stage: stages[index % stages.length],
          content: `sample-${index}`,
          verdict: verdicts[index % verdicts.length],
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass,
          createTime: new Date(baseMs + index * 1000)
        }))
      );

      // 保留 model.find 原实现捕获真实带类型的 Mongoose Query，直接对其副本执行 explain('executionStats') 验证投影与排序计划
      const repo = injectRepo(ModerationRecordRepoToken);
      const model = harness.getModel(moderationRecordMongoCollection);
      const expectedPlans = [
        { filter: {}, expectedIndex: 'fg_mod_rec_ctime_id' },
        { filter: { teamId: 'team-3' }, expectedIndex: 'fg_mod_rec_team_ctime_id' },
        { filter: { verdict: 'block' }, expectedIndex: 'fg_mod_rec_verdict_ctime_id' },
        {
          filter: { stage: ModerationStageEnum.output },
          expectedIndex: 'fg_mod_rec_stage_ctime_id'
        },
        { filter: { appId: 'app-7' }, expectedIndex: 'fg_mod_rec_app_ctime_id' }
      ] as const;

      for (const { filter, expectedIndex } of expectedPlans) {
        const findSpy = vi.spyOn(model, 'find');
        let capturedQuery: ReturnType<typeof model.find> | undefined;

        try {
          await repo.findPage({ filter, offset: 0, limit: 20 });
          const firstResult = findSpy.mock.results[0];
          if (firstResult?.type === 'return') {
            capturedQuery = firstResult.value;
          }
        } finally {
          findSpy.mockRestore();
        }

        expect(capturedQuery).toBeDefined();
        if (capturedQuery === undefined) {
          throw new Error('Expected model.find to return a Query');
        }
        expect(capturedQuery.getOptions().sort).toEqual({ createTime: -1, _id: -1 });
        expect(capturedQuery.projection()).toMatchObject({
          _id: 1,
          content: 1,
          hits: 1,
          createTime: 1
        });

        const explain = MongoExplainStatsSchema.parse(
          await capturedQuery.clone().explain('executionStats')
        );
        const stagesUsed = collectMongoWinningPlanStages(explain);
        expect(stagesUsed.some((stage) => stage.stage === 'SORT')).toBe(false);
        expect(
          stagesUsed.some((stage) => isMongoIndexScanStage(stage, expectedIndex)),
          `Expected IXSCAN with ${expectedIndex} for filter ${JSON.stringify(filter)}, got ${JSON.stringify(stagesUsed)}`
        ).toBe(true);
      }

      // 模拟索引尚未就绪（删掉除 _id_ 外索引）时，50 条同毫秒 createTime 连续翻 5 页仍返回 50 个不重复 ID
      await collection.dropIndexes();
      await harness.clearAll();
      const sameMs = new Date('2026-11-30T15:00:00.000Z');
      await collection.insertMany(
        Array.from({ length: 50 }, (_, index) => ({
          _id: new Types.ObjectId(),
          teamId: 'team-unindexed-same-ms',
          stage: ModerationStageEnum.entry,
          content: `unindexed-${index}`,
          verdict: 'pass',
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass,
          createTime: sameMs
        }))
      );
      const unindexedPageIds = new Set<string>();
      for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
        const page = await repo.findPage({
          filter: { teamId: 'team-unindexed-same-ms' },
          offset: pageIndex * 10,
          limit: 10
        });
        expect(page.total).toBe(50);
        expect(page.list).toHaveLength(10);
        for (const item of page.list) {
          unindexedPageIds.add(item._id);
        }
      }
      expect(unindexedPageIds.size).toBe(50);
    } finally {
      await harness.close();
    }
  });
});
