import { sql } from 'kysely';
import { Schema, Types, type Model } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { injectRepo } from '@fastgpt/dal/db/container';
import {
  DbConfigurationError,
  DbRecordCorruptedError,
  DbUniqueConflictError
} from '@fastgpt/dal/db/errors';
import { inspectMongoIndexes } from '@fastgpt/dal/db/mongo/indexSync';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { closeDbRuntime, configureDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  assertLegacyMongoIndexUpgradeInPlace,
  captureAndExplainMongoQuery,
  captureAndExplainOceanBaseQueries,
  createContractBackends,
  createMockOceanBaseKysely,
  createMongoTestHarness,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createManagedDbSession, runInTransaction } from '@fastgpt/dal/db/transaction';
import { EvaluationRepoToken } from '@fastgpt/dal/db/repos/evaluation/repo';
import { MAX_EVALUATION_PAGE_LIMIT } from '@fastgpt/dal/db/repos/evaluation/repo.type';
import {
  EvaluationCollectionName,
  evaluationMongoCollection,
  type EvaluationMongoDoc
} from '../../../../db/repos/evaluation/mongo/schema';
import {
  EVALUATION_OCEANBASE_DDL,
  EvaluationTableName,
  type EvaluationDatabase
} from '../../../../db/repos/evaluation/oceanbase/table';

describe('EvaluationRepository OceanBase DDL, L0 SQL & dialect registration', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('declares native OceanBase utf8mb4_bin DDL with DATETIME(3), TINYINT(1) and fg_ indexes', () => {
    expect(EVALUATION_OCEANBASE_DDL).toContain('CREATE TABLE IF NOT EXISTS `evals`');
    expect(EVALUATION_OCEANBASE_DDL).toContain('`_id` VARCHAR(24) NOT NULL');
    expect(EVALUATION_OCEANBASE_DDL).toContain('`name` MEDIUMTEXT NOT NULL');
    expect(EVALUATION_OCEANBASE_DDL).toContain('`dispatch_pending` TINYINT(1) NULL');
    expect(EVALUATION_OCEANBASE_DDL).toContain(
      'KEY `fg_evals_team_create_id` (`team_id`, `create_time`, `_id`)'
    );
    expect(EVALUATION_OCEANBASE_DDL).toContain(
      'KEY `fg_evals_team_tmb_create_id` (`team_id`, `tmb_id`, `create_time`, `_id`)'
    );
    expect(EVALUATION_OCEANBASE_DDL).toContain('KEY `fg_evals_team_id` (`team_id`, `_id`)');
    expect(EVALUATION_OCEANBASE_DDL).toContain('DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;');
  });

  it('compiles OceanBase Kysely queries and maps TINYINT(1) boolean & SQL NULLs without Docker', async () => {
    const id = createEntityId();
    const teamId = createEntityId();
    const tmbId = createEntityId();
    const appId = createEntityId();
    const usageId = createEntityId();
    const createTime = new Date('2026-05-01T10:00:00.000Z');

    const { db, queries } = createMockOceanBaseKysely(() => ({
      rows: [
        {
          _id: id,
          team_id: teamId,
          tmb_id: tmbId,
          app_id: appId,
          usage_id: usageId,
          eval_model_id: null,
          eval_model: null,
          name: 'Mock Eval',
          create_time: createTime,
          finish_time: null,
          score: null,
          error_message: null,
          dispatch_pending: 1,
          dispatch_digest: 'd-1'
        }
      ]
    }));

    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db
    });

    const repo = injectRepo(EvaluationRepoToken);
    expect(await repo.findById({ id: id.toUpperCase() })).toEqual({
      _id: id,
      teamId,
      tmbId,
      appId,
      usageId,
      name: 'Mock Eval',
      createTime,
      dispatchPending: true,
      dispatchDigest: 'd-1'
    });
    expect(queries[0]?.sql).toContain('`evals`');
    expect(queries[0]?.parameters).toEqual([id, 1]);
  });

  it('registers both mongo and oceanbase backends when oceanBaseTables and oceanBaseDdls are configured', () => {
    const backends = createContractBackends({
      mongoCollections: [evaluationMongoCollection],
      oceanBaseTables: [EvaluationTableName],
      oceanBaseDdls: [EVALUATION_OCEANBASE_DDL],
      env: {
        FASTGPT_TEST_OCEANBASE_URI: 'mysql://root@127.0.0.1:2881/test',
        FASTGPT_TEST_REQUIRED_OCEANBASE: '1'
      }
    });

    expect(backends.map((entry) => entry.name)).toEqual(['mongo', 'oceanbase']);
  });
});

describe('EvaluationRepository dual-engine live contract (MongoDB + optional OceanBase/SeekDB)', () => {
  const backends = createContractBackends({
    mongoCollections: [evaluationMongoCollection],
    oceanBaseTables: [EvaluationTableName],
    oceanBaseDdls: [EVALUATION_OCEANBASE_DDL]
  });

  for (const backend of backends) {
    describe(`[${backend.name}]`, () => {
      let ctx!: ContractBackendContext;
      const repo = injectRepo(EvaluationRepoToken);

      const getMongoModel = () =>
        getDbRuntime().bindMongoModel<EvaluationMongoDoc, Model<EvaluationMongoDoc>>(
          evaluationMongoCollection
        );

      const getObExecutor = () => getOceanBaseExecutor<EvaluationDatabase>();

      beforeAll(async () => {
        ctx = await backend.setup();
      });

      beforeEach(async () => {
        await ctx.clearAll();
      });

      afterAll(async () => {
        await backend.teardown();
      });

      it.skipIf(backend.dialect === 'oceanbase')(
        'batches 501 evaluation names across chunks in listNamesByIds, skips invalid ids, guards empty input, and rejects foreign tx with DbConfigurationError',
        async () => {
          const teamId = createEntityId();
          const tmbId = createEntityId();
          const appId = createEntityId();
          const usageId = createEntityId();
          const createTime = new Date('2026-06-01T00:00:00.000Z');

          const createdIds: string[] = [];
          for (let start = 0; start < 501; start += 100) {
            const count = Math.min(100, 501 - start);
            const batch = await Promise.all(
              Array.from({ length: count }, (_, offset) =>
                repo.create({
                  teamId,
                  tmbId,
                  appId,
                  usageId,
                  evalModel: 'gpt-4o-mini',
                  name: `eval-${start + offset}`,
                  createTime
                })
              )
            );
            createdIds.push(...batch.map((item) => item._id));
          }

          const rows = await repo.listNamesByIds!({
            ids: [...createdIds, 'bad-eval-id'],
            useReadReplica: true
          });
          expect(rows).toHaveLength(501);
          expect(new Set(rows.map((r) => r._id)).size).toBe(501);
          expect(Object.keys(rows[0]!).sort()).toEqual(['_id', 'name']);

          expect(await repo.listNamesByIds!({ ids: [] })).toEqual([]);

          const foreignTx = createManagedDbSession({
            dialect: backend.dialect === 'mongo' ? 'oceanbase' : 'mongo',
            datasource: 'main',
            nativeTx: {}
          }).session;
          await expect(repo.listNamesByIds!({ ids: [], tx: foreignTx })).rejects.toBeInstanceOf(
            DbConfigurationError
          );
        }
      );

      it('supports CRUD, strict write validation, narrow projections, pagination, state transitions & batch scans', async () => {
        const teamId1 = createEntityId();
        const teamId2 = createEntityId();
        const tmbId1 = createEntityId();
        const tmbId2 = createEntityId();
        const appId1 = createEntityId();
        const appId2 = createEntityId();
        const usageId = createEntityId();

        // 1. 非法 ID 与空数组早退守卫
        expect(await repo.findById({ id: 'bad-id' })).toBeNull();
        expect(await repo.findAuthByIdAndTeamId({ id: 'bad-id', teamId: teamId1 })).toBeNull();
        expect(await repo.findAuthByIdAndTeamId({ id: teamId1, teamId: 'bad-id' })).toBeNull();
        expect(await repo.findPage({ teamId: 'bad-id' })).toEqual({ total: 0, list: [] });
        expect(await repo.findPage({ teamId: teamId1, tmbId: 'bad-id' })).toEqual({
          total: 0,
          list: []
        });
        expect(await repo.hasRunningByTeamId({ teamId: 'bad-id' })).toBe(false);
        expect(await repo.findPendingDispatchByTeamId({ teamId: 'bad-id' })).toBeNull();
        expect(await repo.markDispatched({ id: 'bad-id' })).toBe(false);
        expect(await repo.findPausedIdsByTeamId({ teamId: 'bad-id', errorMessage: 'err' })).toEqual(
          []
        );
        expect(await repo.findPausedIdsByTeamId({ teamId: teamId1, errorMessage: '' })).toEqual([]);
        expect(await repo.findIdsByTeamAndAppIds({ teamId: 'bad-id', appIds: [appId1] })).toEqual(
          []
        );
        expect(await repo.findIdsByTeamAndAppIds({ teamId: teamId1, appIds: [] })).toEqual([]);
        expect(await repo.findIdsByTeamAndAppIds({ teamId: teamId1, appIds: ['bad-id'] })).toEqual(
          []
        );
        expect(await repo.findIdsBatchByTeamId({ teamId: 'bad-id' })).toEqual({ ids: [] });
        expect(await repo.clearErrorMessage({ id: 'bad-id' })).toBe(false);
        expect(await repo.deleteById({ id: 'bad-id' })).toBe(0);
        expect(await repo.deleteByTeamId({ teamId: 'bad-id' })).toBe(0);

        // 2. 写契约严格校验
        await expect(
          repo.create({
            teamId: 'bad-id',
            tmbId: tmbId1,
            appId: appId1,
            usageId,
            name: 'Valid name'
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            usageId,
            name: ''
          })
        ).rejects.toThrow();
        await expect(
          repo.create({
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            usageId,
            name: 'Eval',
            evalModelId: ''
          })
        ).rejects.toThrow();
        await expect(repo.setErrorMessage({ id: teamId1, errorMessage: '' })).rejects.toThrow();
        await expect(repo.complete({ id: teamId1, score: Number.NaN })).rejects.toThrow();

        // 3. 创建（大写 ID 归一化）并核对底层 BSON 类型（ObjectId/Date/无 __v）
        const preassignedId = createEntityId();
        const createTime1 = new Date('2026-05-01T10:00:00.000Z');
        const eval1 = await repo.create({
          _id: preassignedId.toUpperCase(),
          teamId: teamId1.toUpperCase(),
          tmbId: tmbId1.toUpperCase(),
          appId: appId1.toUpperCase(),
          usageId: usageId.toUpperCase(),
          evalModelId: 'gpt-4o-mini',
          name: 'Eval (Alpha+1)',
          createTime: createTime1
        });
        expect(eval1).toEqual({
          _id: preassignedId,
          teamId: teamId1,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          evalModelId: 'gpt-4o-mini',
          name: 'Eval (Alpha+1)',
          createTime: createTime1
        });

        await expect(
          repo.create({
            _id: preassignedId,
            teamId: teamId1,
            tmbId: tmbId1,
            appId: appId1,
            usageId,
            name: 'Duplicate'
          })
        ).rejects.toBeInstanceOf(DbUniqueConflictError);

        if (ctx.dialect === 'mongo') {
          const rawDoc = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(preassignedId)
          });
          expect(rawDoc).not.toBeNull();
          expect(rawDoc?._id).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.teamId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.tmbId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.appId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.usageId).toBeInstanceOf(Types.ObjectId);
          expect(rawDoc?.createTime).toBeInstanceOf(Date);
          expect(Object.hasOwn(rawDoc ?? {}, '__v')).toBe(false);
        } else {
          const rawRow = await getObExecutor()
            .selectFrom(EvaluationTableName)
            .selectAll()
            .where('_id', '=', preassignedId)
            .executeTakeFirst();
          expect(rawRow?._id).toBe(preassignedId);
          expect(rawRow?.team_id).toBe(teamId1);
          expect(rawRow?.create_time).toBeInstanceOf(Date);
        }

        // 4. findAuthByIdAndTeamId 跨团队隔离与窄投影
        const authDoc = await repo.findAuthByIdAndTeamId({
          id: preassignedId.toUpperCase(),
          teamId: teamId1.toUpperCase()
        });
        expect(authDoc).toEqual({
          _id: preassignedId,
          tmbId: tmbId1,
          appId: appId1,
          name: 'Eval (Alpha+1)'
        });
        expect(Object.keys(authDoc ?? {}).sort()).toEqual(['_id', 'appId', 'name', 'tmbId']);
        expect(await repo.findAuthByIdAndTeamId({ id: preassignedId, teamId: teamId2 })).toBeNull();

        // 5. 同 createTime 稳定排序副键与成员/关键词过滤分页
        const sameCreateTime = new Date('2026-05-02T12:00:00.000Z');
        const idOlder = createEntityId(Date.now() - 5000);
        const idNewer = createEntityId(Date.now() + 5000);
        expect(idOlder < idNewer).toBe(true);

        const eval2 = await repo.create({
          _id: idOlder,
          teamId: teamId1,
          tmbId: tmbId2,
          appId: appId2,
          usageId,
          evalModel: 'legacy-model',
          name: 'Eval Beta',
          createTime: sameCreateTime
        });
        const eval3 = await repo.create({
          _id: idNewer,
          teamId: teamId1,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Eval Gamma',
          createTime: sameCreateTime
        });
        const otherTeamEval = await repo.create({
          teamId: teamId2,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Other Team Eval'
        });

        const pageAll = await repo.findPage({
          teamId: teamId1,
          offset: -10,
          limit: MAX_EVALUATION_PAGE_LIMIT + 99
        });
        expect(pageAll.total).toBe(3);
        expect(pageAll.list.map((item) => item._id)).toEqual([eval3._id, eval2._id, eval1._id]);
        for (const item of pageAll.list) {
          expect(Object.hasOwn(item, 'teamId')).toBe(false);
          expect(Object.hasOwn(item, 'usageId')).toBe(false);
        }

        const pageByMember = await repo.findPage({
          teamId: teamId1,
          tmbId: tmbId1
        });
        expect(pageByMember.total).toBe(2);
        expect(pageByMember.list.map((item) => item._id)).toEqual([eval3._id, eval1._id]);

        const pageRegexSafe = await repo.findPage({
          teamId: teamId1,
          searchKey: '(alpha+1)'
        });
        expect(pageRegexSafe.total).toBe(1);
        expect(pageRegexSafe.list[0]?._id).toBe(eval1._id);

        // SQL LIKE 通配符转义与大小写不敏感匹配：确保 % / _ / ! 仅作字面子串匹配
        const wildcardTeamId = createEntityId();
        await repo.create({
          teamId: wildcardTeamId,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Eval 100%_! Special'
        });
        await repo.create({
          teamId: wildcardTeamId,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Eval 100ab! Normal'
        });
        const pageWildcard = await repo.findPage({
          teamId: wildcardTeamId,
          searchKey: '100%_!'
        });
        expect(pageWildcard.total).toBe(1);
        expect(pageWildcard.list[0]?.name).toBe('Eval 100%_! Special');

        // NO_BACKSLASH_ESCAPES 会话下验证单反斜杠 + % + _ + ! 关键词精确命中（不因文本协议翻倍 \\ 漏匹配）
        const backslashEval = await repo.create({
          teamId: wildcardTeamId,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Eval a\\b 100%_! Special'
        });
        await repo.create({
          teamId: wildcardTeamId,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Eval a\\\\b 100ab! Normal'
        });
        if (backend.dialect === 'oceanbase') {
          const obDb = getOceanBaseExecutor<EvaluationDatabase>();
          await obDb.connection().execute(async (conn) => {
            const prevModeRow = await sql<{
              mode: string;
            }>`SELECT @@SESSION.sql_mode AS mode`.execute(conn);
            const prevMode = prevModeRow.rows[0]?.mode ?? '';
            const session = createManagedDbSession({
              dialect: 'oceanbase',
              datasource: 'main',
              nativeTx: conn
            });
            try {
              await sql
                .raw("SET SESSION sql_mode = CONCAT(@@SESSION.sql_mode, ',NO_BACKSLASH_ESCAPES')")
                .execute(conn);
              const pageBackslash = await repo.findPage({
                teamId: wildcardTeamId,
                searchKey: 'A\\B 100%_!',
                tx: session.session
              });
              expect(pageBackslash.total).toBe(1);
              expect(pageBackslash.list[0]?._id).toBe(backslashEval._id);
            } finally {
              session.dispose('aborted');
              await sql`SET SESSION sql_mode = ${prevMode}`.execute(conn);
            }
          });
        } else {
          const pageBackslash = await repo.findPage({
            teamId: wildcardTeamId,
            searchKey: 'A\\B 100%_!'
          });
          expect(pageBackslash.total).toBe(1);
          expect(pageBackslash.list[0]?._id).toBe(backslashEval._id);
        }

        // 6. 运行中检查、暂停恢复与 $unset 清理 errorMessage、完成状态更新
        expect(await repo.hasRunningByTeamId({ teamId: teamId1 })).toBe(true);
        expect(await repo.setErrorMessage({ id: eval1._id, errorMessage: 'LackOfPoints' })).toBe(
          true
        );
        expect(await repo.setErrorMessage({ id: eval2._id, errorMessage: 'LackOfPoints' })).toBe(
          true
        );
        expect(await repo.setErrorMessage({ id: eval3._id, errorMessage: 'OtherError' })).toBe(
          true
        );
        expect(await repo.complete({ id: eval2._id, score: 0.75 })).toBe(true);

        expect(
          await repo.findPausedIdsByTeamId({
            teamId: teamId1,
            errorMessage: 'LackOfPoints'
          })
        ).toEqual([eval1._id]);

        expect(await repo.clearErrorMessage({ id: eval1._id })).toBe(true);
        if (ctx.dialect === 'mongo') {
          const clearedRaw = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(eval1._id)
          });
          expect(Object.hasOwn(clearedRaw ?? {}, 'errorMessage')).toBe(false);
        } else {
          const clearedRaw = await getObExecutor()
            .selectFrom(EvaluationTableName)
            .selectAll()
            .where('_id', '=', eval1._id)
            .executeTakeFirst();
          expect(clearedRaw?.error_message).toBeNull();
        }
        expect((await repo.findById({ id: eval1._id }))?.errorMessage).toBeUndefined();

        const finishTime = new Date('2026-05-03T00:00:00.000Z');
        expect(await repo.complete({ id: eval1._id, score: 0.88, finishTime })).toBe(true);
        expect(await repo.complete({ id: eval3._id, score: 0.92, finishTime })).toBe(true);
        expect(await repo.hasRunningByTeamId({ teamId: teamId1 })).toBe(false);
        expect(await repo.hasRunningByTeamId({ teamId: teamId2 })).toBe(true);

        // 7. findIdsByTeamAndAppIds（含 501 个不同 appId 且末片命中）、findIdsBatchByTeamId、删除方法
        const extraAppIds = Array.from({ length: 499 }, () => createEntityId());
        const tailAppId = extraAppIds[extraAppIds.length - 1]!;
        const tailEval = await repo.create({
          teamId: teamId1,
          tmbId: tmbId1,
          appId: tailAppId,
          usageId,
          name: 'Tail chunk eval'
        });
        const matchedAcrossChunks = await repo.findIdsByTeamAndAppIds({
          teamId: teamId1,
          appIds: [appId1, appId1.toUpperCase(), appId2, ...extraAppIds]
        });
        expect(matchedAcrossChunks.sort()).toEqual(
          [eval1._id, eval2._id, eval3._id, tailEval._id].sort()
        );
        await repo.deleteById({ id: tailEval._id });
        expect(
          await repo.findIdsByTeamAndAppIds({
            teamId: teamId2,
            appIds: [appId1]
          })
        ).toEqual([otherTeamEval._id]);

        const batch1 = await repo.findIdsBatchByTeamId({ teamId: teamId1, limit: 2 });
        expect(batch1.ids).toHaveLength(2);
        expect(batch1.nextCursor).toBe(batch1.ids[1]);
        const batch2 = await repo.findIdsBatchByTeamId({
          teamId: teamId1,
          afterId: batch1.nextCursor,
          limit: 2
        });
        expect(batch2.ids).toHaveLength(1);
        expect(batch2.nextCursor).toBeUndefined();
        expect([...batch1.ids, ...batch2.ids].sort()).toEqual(
          [eval1._id, eval2._id, eval3._id].sort()
        );

        expect(await repo.deleteById({ id: eval2._id })).toBe(1);
        expect(await repo.deleteById({ id: eval2._id })).toBe(0);
        expect(await repo.deleteByTeamId({ teamId: teamId1 })).toBe(2);
        expect(await repo.findPage({ teamId: teamId2 })).toMatchObject({ total: 1 });

        // 8. dispatchPending / dispatchDigest 标记与清理闭环
        const pendingEval = await repo.create({
          teamId: teamId1,
          tmbId: tmbId1,
          appId: appId1,
          usageId,
          name: 'Pending dispatch eval',
          dispatchPending: true,
          dispatchDigest: 'digest-abc-123'
        });
        expect(await repo.findPendingDispatchByTeamId({ teamId: teamId1 })).toMatchObject({
          _id: pendingEval._id,
          dispatchDigest: 'digest-abc-123'
        });
        expect(await repo.markDispatched({ id: pendingEval._id })).toBe(true);
        expect(await repo.markDispatched({ id: pendingEval._id })).toBe(false);
        expect(await repo.findPendingDispatchByTeamId({ teamId: teamId1 })).toBeNull();
        if (ctx.dialect === 'mongo') {
          const pendingRaw = await getMongoModel().collection.findOne({
            _id: new Types.ObjectId(pendingEval._id)
          });
          expect(Object.hasOwn(pendingRaw ?? {}, 'dispatchPending')).toBe(false);
          expect(Object.hasOwn(pendingRaw ?? {}, 'dispatchDigest')).toBe(false);
        } else {
          const pendingRaw = await getObExecutor()
            .selectFrom(EvaluationTableName)
            .selectAll()
            .where('_id', '=', pendingEval._id)
            .executeTakeFirst();
          expect(pendingRaw?.dispatch_pending).toBeNull();
          expect(pendingRaw?.dispatch_digest).toBeNull();
        }
      });

      it('normalizes legacy null/missing optional fields and skips corrupted rows in list queries', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const usageId = createEntityId();
        const minimalId = createEntityId();
        const nullsId = createEntityId();
        const corruptedId = createEntityId();
        const createTime = new Date('2026-04-01T00:00:00.000Z');

        if (ctx.dialect === 'mongo') {
          await getMongoModel().collection.insertMany([
            {
              _id: new Types.ObjectId(minimalId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              appId: new Types.ObjectId(appId),
              usageId: new Types.ObjectId(usageId),
              name: 'Minimal legacy eval',
              createTime
            },
            {
              _id: new Types.ObjectId(nullsId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              appId: new Types.ObjectId(appId),
              usageId: new Types.ObjectId(usageId),
              evalModelId: null,
              evalModel: null,
              finishTime: null,
              score: null,
              errorMessage: null,
              name: 'Nulls legacy eval',
              createTime
            },
            {
              _id: new Types.ObjectId(corruptedId),
              teamId: new Types.ObjectId(teamId),
              tmbId: new Types.ObjectId(tmbId),
              appId: 'not-an-object-id',
              usageId: new Types.ObjectId(usageId),
              name: 'Corrupted eval',
              createTime
            }
          ]);
        } else {
          await ctx.insertRawRow({
            table: EvaluationTableName,
            row: {
              _id: minimalId,
              team_id: teamId,
              tmb_id: tmbId,
              app_id: appId,
              usage_id: usageId,
              name: 'Minimal legacy eval',
              create_time: createTime
            }
          });
          await ctx.insertRawRow({
            table: EvaluationTableName,
            row: {
              _id: nullsId,
              team_id: teamId,
              tmb_id: tmbId,
              app_id: appId,
              usage_id: usageId,
              eval_model_id: null,
              eval_model: null,
              finish_time: null,
              score: null,
              error_message: null,
              dispatch_pending: null,
              dispatch_digest: null,
              name: 'Nulls legacy eval',
              create_time: createTime
            }
          });
          await ctx.insertRawRow({
            table: EvaluationTableName,
            row: {
              _id: corruptedId,
              team_id: teamId,
              tmb_id: tmbId,
              app_id: 'not-an-object-id',
              usage_id: usageId,
              name: 'Corrupted eval',
              create_time: createTime
            }
          });
        }

        const nullsRead = await repo.findById({ id: nullsId });
        expect(nullsRead).toEqual({
          _id: nullsId,
          teamId,
          tmbId,
          appId,
          usageId,
          name: 'Nulls legacy eval',
          createTime
        });
        expect(await repo.hasRunningByTeamId({ teamId })).toBe(true);
        await expect(repo.findById({ id: corruptedId })).rejects.toBeInstanceOf(
          DbRecordCorruptedError
        );

        const page = await repo.findPage({ teamId });
        expect(page.total).toBe(3);
        expect(page.list.map((item) => item._id).sort()).toEqual([minimalId, nullsId].sort());
      });

      it('commits with afterCommit, supports ordinary ClientSession, rolls back active tx writes, and rejects foreign-dialect/log DbSessions', async () => {
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const usageId = createEntityId();

        // 1. MongoDB 普通非事务 ClientSession 透传
        if (ctx.dialect === 'mongo') {
          const model = getMongoModel();
          const plainSession = await model.db.startSession();
          try {
            const { session: nonTxSession } = createManagedDbSession({
              dialect: 'mongo',
              datasource: 'main',
              nativeTx: plainSession
            });
            const created = await repo.create({
              teamId,
              tmbId,
              appId,
              usageId,
              name: 'Plain session eval',
              tx: nonTxSession
            });
            expect(await repo.findById({ id: created._id, tx: nonTxSession })).toEqual(created);
          } finally {
            await plainSession.endSession();
          }
        }

        // 2. 活跃事务提交、afterCommit 与读己之写
        const events: string[] = [];
        const committedEval = await runInTransaction(async (tx) => {
          const created = await repo.create({
            teamId,
            tmbId,
            appId,
            usageId,
            name: 'Committed tx eval',
            tx
          });
          const inTxPage = await repo.findPage({
            teamId,
            tx,
            useReadReplica: true
          });
          expect(inTxPage.total).toBe(ctx.dialect === 'mongo' ? 2 : 1);
          expect(inTxPage.list.some((item) => item._id === created._id)).toBe(true);
          tx.afterCommit(() => {
            events.push(`committed:${created._id}`);
          });
          return created;
        });
        expect(events).toEqual([`committed:${committedEval._id}`]);

        // 3. 活跃事务回滚：写/改/删全部撤销，afterCommit 不触发
        const abortedHook = vi.fn<() => void>();
        await expect(
          runInTransaction(async (tx) => {
            await repo.create({
              teamId,
              tmbId,
              appId,
              usageId,
              name: 'Rolled back eval',
              tx
            });
            await repo.setErrorMessage({
              id: committedEval._id,
              errorMessage: 'Should rollback',
              tx
            });
            await repo.deleteById({ id: committedEval._id, tx });
            tx.afterCommit(abortedHook);
            throw new Error('simulated evaluation tx rollback');
          })
        ).rejects.toThrow('simulated evaluation tx rollback');

        expect(abortedHook).not.toHaveBeenCalled();
        const reloaded = await repo.findById({ id: committedEval._id, useReadReplica: true });
        expect(reloaded?.name).toBe('Committed tx eval');
        expect(reloaded?.errorMessage).toBeUndefined();

        // 4. Phase 1B 双引擎外方言及 log 数据源 DbSession fail-closed 拒绝
        const foreignManaged = createManagedDbSession({
          dialect: ctx.dialect === 'mongo' ? 'oceanbase' : 'mongo',
          datasource: 'main',
          nativeTx: { foreignDialect: true }
        });
        const logManaged = createManagedDbSession({
          dialect: ctx.dialect,
          datasource: 'log',
          nativeTx: { foreignDatasource: true }
        });
        try {
          const dummyId = createEntityId();
          for (const badTx of [foreignManaged.session, logManaged.session]) {
            const pattern =
              badTx === foreignManaged.session
                ? /DbSession dialect mismatch/i
                : /datasource mismatch/i;
            await expect(
              repo.create({ teamId, tmbId, appId, usageId, name: 'x', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(repo.findById({ id: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(
              repo.findAuthByIdAndTeamId({ id: 'bad-id', teamId, tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(repo.findPage({ teamId: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(repo.hasRunningByTeamId({ teamId: 'bad-id', tx: badTx })).rejects.toThrow(
              pattern
            );
            await expect(
              repo.findPendingDispatchByTeamId({ teamId: 'bad-id', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(repo.markDispatched({ id: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(
              repo.findPausedIdsByTeamId({ teamId: 'bad-id', errorMessage: 'e', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.findIdsByTeamAndAppIds({ teamId: 'bad-id', appIds: [], tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.findIdsBatchByTeamId({ teamId: 'bad-id', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(
              repo.setErrorMessage({ id: dummyId, errorMessage: 'e', tx: badTx })
            ).rejects.toThrow(pattern);
            await expect(repo.clearErrorMessage({ id: 'bad-id', tx: badTx })).rejects.toThrow(
              pattern
            );
            await expect(repo.complete({ id: dummyId, score: 1, tx: badTx })).rejects.toThrow(
              pattern
            );
            await expect(repo.deleteById({ id: 'bad-id', tx: badTx })).rejects.toThrow(pattern);
            await expect(repo.deleteByTeamId({ teamId: 'bad-id', tx: badTx })).rejects.toThrow(
              pattern
            );
          }
        } finally {
          await foreignManaged.dispose();
          await logManaged.dispose();
        }
      });

      it('uses declared OceanBase indexes on core SeekDB queries without TABLE FULL SCAN', async () => {
        if (backend.dialect !== 'oceanbase') return;
        const obDb = getObExecutor();
        const teamId = createEntityId();
        const tmbId = createEntityId();
        const appId = createEntityId();
        const usageId = createEntityId();

        const targetRows = Array.from({ length: 10 }, (_, i) => ({
          _id: createEntityId(),
          team_id: teamId,
          tmb_id: tmbId,
          app_id: appId,
          usage_id: usageId,
          eval_model_id: null,
          eval_model: null,
          name: `target-${i}`,
          create_time: new Date(Date.UTC(2026, 4, 1, 0, 0, i)),
          finish_time: null,
          score: null,
          error_message: null,
          dispatch_pending: null,
          dispatch_digest: null
        }));
        const noiseRows = Array.from({ length: 120 }, (_, i) => ({
          _id: createEntityId(),
          team_id: createEntityId(),
          tmb_id: createEntityId(),
          app_id: createEntityId(),
          usage_id: usageId,
          eval_model_id: null,
          eval_model: null,
          name: `noise-${i}`,
          create_time: new Date(Date.UTC(2026, 4, 1, 0, 0, i % 60)),
          finish_time: new Date(Date.UTC(2026, 4, 2)),
          score: 0.9,
          error_message: null,
          dispatch_pending: null,
          dispatch_digest: null
        }));
        await obDb
          .insertInto(EvaluationTableName)
          .values([...targetRows, ...noiseRows])
          .execute();
        await sql.raw(`ANALYZE TABLE \`${EvaluationTableName}\``).execute(obDb);

        const { plans: ownerPagePlans } = await captureAndExplainOceanBaseQueries({
          db: obDb,
          run: () => repo.findPage({ teamId, offset: 0, limit: 5 })
        });
        expect(ownerPagePlans.some((p) => p.includes('fg_evals_team_create_id'))).toBe(true);
        expect(ownerPagePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

        const { plans: memberPagePlans } = await captureAndExplainOceanBaseQueries({
          db: obDb,
          run: () => repo.findPage({ teamId, tmbId, offset: 0, limit: 5 })
        });
        expect(memberPagePlans.some((p) => p.includes('fg_evals_team_tmb_create_id'))).toBe(true);
        expect(memberPagePlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);

        const { plans: batchPlans } = await captureAndExplainOceanBaseQueries({
          db: obDb,
          run: () => repo.findIdsBatchByTeamId({ teamId, limit: 5 })
        });
        expect(batchPlans.some((p) => p.includes('fg_evals_team_id'))).toBe(true);
        expect(batchPlans.every((p) => !p.includes('TABLE FULL SCAN'))).toBe(true);
      });

      it('round-trips >64KiB (80KB+ UTF-8) evaluation name without truncation', async () => {
        const longName = '评'.repeat(27_000); // 81,000 UTF-8 字节 > TEXT 65,535 上限
        expect(Buffer.byteLength(longName, 'utf8')).toBeGreaterThan(80_000);

        const created = await repo.create({
          teamId: createEntityId(),
          tmbId: createEntityId(),
          appId: createEntityId(),
          usageId: createEntityId(),
          name: longName
        });

        const reloaded = await repo.findById({ id: created._id });
        expect(reloaded?.name).toBe(longName);
        expect(Buffer.byteLength(reloaded?.name ?? '', 'utf8')).toBe(81_000);
      });
    });
  }
});

describe('EvaluationRepository MongoDB legacy upgrade, bidirectional compat & explain', () => {
  afterEach(async () => {
    await closeDbRuntime();
  });

  it('upgrades legacy index in place with zero drift, supports bidirectional old/new reads, and uses indexes cleanly', async () => {
    const harness = await createMongoTestHarness({ collections: [] });

    try {
      const db = harness.client.connection.db;
      expect(db).toBeDefined();
      if (db === undefined) {
        return;
      }

      // 1. 按 origin/main evalSchema.ts 精确构造旧版 Mongoose 模型并写入存量文档
      const LegacyEvaluationSchema = new Schema({
        teamId: { type: Schema.Types.ObjectId, required: true },
        tmbId: { type: Schema.Types.ObjectId, required: true },
        appId: { type: Schema.Types.ObjectId, required: true },
        usageId: { type: Schema.Types.ObjectId, required: true },
        evalModel: { type: String },
        evalModelId: { type: String },
        name: { type: String, required: true },
        createTime: { type: Date, required: true, default: () => new Date() },
        finishTime: Date,
        score: Number,
        errorMessage: String
      });

      const legacyConnection = harness.client.connection.useDb(harness.client.connection.name, {
        noListener: true
      });
      const legacyModel = legacyConnection.model('evals', LegacyEvaluationSchema);
      expect(legacyModel.collection.name).toBe('evals');
      expect(legacyModel.collection.name).toBe(evaluationMongoCollection.name);

      const legacyTeamId = createEntityId();
      const legacyTmbId = createEntityId();
      const legacyAppId = createEntityId();
      const legacyUsageId = createEntityId();
      const legacyId = createEntityId();
      const legacyCreateTime = new Date('2025-11-01T08:00:00.000Z');
      await legacyModel.create({
        _id: new Types.ObjectId(legacyId),
        teamId: new Types.ObjectId(legacyTeamId),
        tmbId: new Types.ObjectId(legacyTmbId),
        appId: new Types.ObjectId(legacyAppId),
        usageId: new Types.ObjectId(legacyUsageId),
        evalModel: 'gpt-4o-mini',
        name: 'Legacy eval',
        createTime: legacyCreateTime
      });

      // 2. 原位只增索引升级：保留存量 `teamId_1` 并新建 3 个 fg_evals_* 索引
      const { report: syncReport, liveIndexes } = await assertLegacyMongoIndexUpgradeInPlace({
        client: harness.client,
        collection: evaluationMongoCollection,
        legacyIndexes: [{ key: { teamId: 1 } }],
        expectedCreatedIndexNames: [
          'fg_evals_team_create_id',
          'fg_evals_team_tmb_create_id',
          'fg_evals_team_id'
        ]
      });
      expect(syncReport.skippedExisting.map((item) => item.matchedLiveName)).toEqual(['teamId_1']);

      const inspect = await inspectMongoIndexes({
        client: harness.client,
        collections: [evaluationMongoCollection]
      });
      expect(inspect.missingIndexes).toEqual([]);
      expect(inspect.optionMismatches).toEqual([]);
      expect(inspect.extraManagedIndexes).toEqual([]);
      expect(liveIndexes.some((idx) => idx.name === 'teamId_1')).toBe(true);

      // 3. 双向读写兼容
      const repo = injectRepo(EvaluationRepoToken);
      expect(await repo.findById({ id: legacyId })).toEqual({
        _id: legacyId,
        teamId: legacyTeamId,
        tmbId: legacyTmbId,
        appId: legacyAppId,
        usageId: legacyUsageId,
        evalModel: 'gpt-4o-mini',
        name: 'Legacy eval',
        createTime: legacyCreateTime
      });

      const newCreated = await repo.create({
        teamId: legacyTeamId,
        tmbId: legacyTmbId,
        appId: legacyAppId,
        usageId: legacyUsageId,
        evalModelId: 'model-v2',
        name: 'New eval'
      });
      const readByLegacy = await legacyModel.findById(new Types.ObjectId(newCreated._id)).lean();
      expect(readByLegacy).not.toBeNull();
      expect(String(readByLegacy?._id)).toBe(newCreated._id);
      expect(readByLegacy?.evalModelId).toBe('model-v2');

      // 4. 样本数据 + explain 验证（零 COLLSCAN / 分页与游标零内存 SORT）
      await db.collection(EvaluationCollectionName).insertMany(
        Array.from({ length: 24 }, (_, idx) => ({
          _id: new Types.ObjectId(),
          teamId: new Types.ObjectId(idx < 10 ? legacyTeamId : createEntityId()),
          tmbId: new Types.ObjectId(idx % 2 === 0 ? legacyTmbId : createEntityId()),
          appId: new Types.ObjectId(legacyAppId),
          usageId: new Types.ObjectId(),
          name: `sample-${idx}`,
          createTime: new Date(Date.UTC(2026, 4, 1, 0, 0, idx)),
          ...(idx === 0 ? { errorMessage: 'LackOfPoints' } : { finishTime: new Date(), score: 0.9 })
        }))
      );

      const model = getDbRuntime().bindMongoModel<EvaluationMongoDoc, Model<EvaluationMongoDoc>>(
        evaluationMongoCollection
      );

      const byIdPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findById({ id: newCreated._id })
      });
      expect(byIdPlan.explain.hasCollscan).toBe(false);
      expect(byIdPlan.explain.usesIndex('_id_')).toBe(true);

      const authPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.findAuthByIdAndTeamId({ id: newCreated._id, teamId: legacyTeamId })
      });
      expect(authPlan.explain.hasCollscan).toBe(false);
      expect(
        authPlan.explain.usesIndex('_id_') || authPlan.explain.usesIndex('fg_evals_team_id')
      ).toBe(true);

      const ownerPagePlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findPage({ teamId: legacyTeamId, offset: 0, limit: 5 })
      });
      expect(ownerPagePlan.explain.hasCollscan).toBe(false);
      expect(ownerPagePlan.explain.hasSort).toBe(false);
      expect(ownerPagePlan.explain.usesIndex('fg_evals_team_create_id')).toBe(true);

      const memberPagePlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findPage({ teamId: legacyTeamId, tmbId: legacyTmbId, offset: 0, limit: 5 })
      });
      expect(memberPagePlan.explain.hasCollscan).toBe(false);
      expect(memberPagePlan.explain.hasSort).toBe(false);
      expect(memberPagePlan.explain.usesIndex('fg_evals_team_tmb_create_id')).toBe(true);

      const hasRunningPlan = await captureAndExplainMongoQuery({
        model,
        method: 'findOne',
        run: () => repo.hasRunningByTeamId({ teamId: legacyTeamId })
      });
      expect(hasRunningPlan.explain.hasCollscan).toBe(false);

      const pausedPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () =>
          repo.findPausedIdsByTeamId({ teamId: legacyTeamId, errorMessage: 'LackOfPoints' })
      });
      expect(pausedPlan.explain.hasCollscan).toBe(false);
      expect(pausedPlan.explain.hasSort).toBe(false);
      expect(pausedPlan.explain.usesIndex('fg_evals_team_id')).toBe(true);

      const batchPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findIdsBatchByTeamId({ teamId: legacyTeamId, limit: 5 })
      });
      expect(batchPlan.explain.hasCollscan).toBe(false);
      expect(batchPlan.explain.hasSort).toBe(false);
      expect(batchPlan.explain.usesIndex('fg_evals_team_id')).toBe(true);

      const appIdsPlan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.findIdsByTeamAndAppIds({ teamId: legacyTeamId, appIds: [legacyAppId] })
      });
      expect(appIdsPlan.explain.hasCollscan).toBe(false);

      const deletePlan = await captureAndExplainMongoQuery({
        model,
        method: 'deleteMany',
        run: () => repo.deleteByTeamId({ teamId: legacyTeamId })
      });
      expect(deletePlan.explain.hasCollscan).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('uses narrow {_id, name} projection, skips dirty numeric name, issues 0 queries on empty input, and uses _id_', async () => {
    const harness = await createMongoTestHarness({
      collections: [evaluationMongoCollection]
    });
    try {
      const repo = injectRepo(EvaluationRepoToken);
      const model = harness.getModel(evaluationMongoCollection);
      const teamOid = new Types.ObjectId(createEntityId());
      const tmbOid = new Types.ObjectId(createEntityId());
      const appOid = new Types.ObjectId(createEntityId());
      const usageOid = new Types.ObjectId(createEntityId());
      const createTime = new Date('2026-06-01T00:00:00.000Z');

      const validId = new Types.ObjectId();
      const dirtyNameId = new Types.ObjectId();
      await model.collection.insertMany([
        {
          _id: validId,
          teamId: teamOid,
          tmbId: tmbOid,
          appId: appOid,
          usageId: usageOid,
          evalModel: 'gpt-4o-mini',
          name: 'eval-valid',
          createTime
        },
        {
          _id: dirtyNameId,
          teamId: teamOid,
          tmbId: tmbOid,
          appId: appOid,
          usageId: usageOid,
          evalModel: 'gpt-4o-mini',
          name: 12345,
          createTime
        }
      ]);

      const rows = await repo.listNamesByIds!({
        ids: [validId.toHexString(), dirtyNameId.toHexString()],
        useReadReplica: true
      });
      expect(rows).toEqual([{ _id: validId.toHexString(), name: 'eval-valid' }]);

      const findSpy = vi.spyOn(model, 'find');
      expect(await repo.listNamesByIds!({ ids: [] })).toEqual([]);
      expect(findSpy).not.toHaveBeenCalled();
      findSpy.mockRestore();

      const plan = await captureAndExplainMongoQuery({
        model,
        method: 'find',
        run: () => repo.listNamesByIds!({ ids: [validId.toHexString()] })
      });
      expect(plan.projection).toEqual({ _id: 1, name: 1 });
      expect(plan.explain.hasCollscan).toBe(false);
      expect(plan.explain.usesIndex('_id_')).toBe(true);
    } finally {
      await harness.close();
    }
  });
});
