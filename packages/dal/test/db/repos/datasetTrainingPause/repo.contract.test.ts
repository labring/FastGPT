import { Types } from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { injectRepo } from '@fastgpt/dal/db/container';
import { MAX_MONGO_INSERT_CHUNK_SIZE } from '@fastgpt/dal/db/mongo/query';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import {
  DatasetCollectionName,
  datasetMongoCollection
} from '../../../../db/repos/dataset/mongo/schema';
import { DatasetTrainingPauseRepoToken } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo';
import type { DatasetTrainingPauseRepository } from '@fastgpt/dal/db/repos/datasetTrainingPause/repo.type';
import {
  DatasetTrainingPauseCollectionName,
  datasetTrainingPauseMongoCollection
} from '../../../../db/repos/datasetTrainingPause/mongo/schema';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import {
  assertPhase1APureOceanBaseFailClosed,
  captureAndExplainMongoQuery,
  createContractBackends,
  createMongoTestHarness,
  runPhase1AHybridVerification,
  type ContractBackendContext
} from '@fastgpt/dal/testing';

const backends = createContractBackends({
  mongoCollections: [datasetTrainingPauseMongoCollection]
});

describe.each(backends)('DatasetTrainingPauseRepository contract ($name)', (backend) => {
  let ctx!: ContractBackendContext;
  let repo!: DatasetTrainingPauseRepository;

  beforeAll(async () => {
    ctx = await backend.setup();
    repo = injectRepo(DatasetTrainingPauseRepoToken);
  }, 60_000);

  afterAll(async () => {
    await backend.teardown();
  });

  beforeEach(async () => {
    await ctx.clearAll();
  });

  it('records and clears versioned team pause decisions and locks training gate', async () => {
    const teamId = createEntityId();
    const otherTeamId = createEntityId();
    const pausedAt = new Date('2026-12-22T00:00:00.000Z');

    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([]);
    expect(await repo.lockTrainingGate({ teamId })).toBe(true);
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();

    await expect(
      runInTransaction(async (tx) => {
        await repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt, tx });
        throw new Error('rollback pause');
      })
    ).rejects.toThrow('rollback pause');
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();

    const firstDecision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_unpaid',
      pausedAt
    });
    expect(firstDecision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
    const decision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_unpaid',
      pausedAt
    });
    expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 2 });
    if (!decision) throw new Error('Expected team pause decision');
    expect(await repo.findTeamTrainingPause({ teamId })).toEqual(decision);
    expect(await repo.findTeamTrainingPause({ teamId: otherTeamId })).toBeUndefined();

    const otherDecision = await repo.setTeamTrainingPause({
      teamId: otherTeamId,
      status: 'paused_capacity',
      pausedAt
    });
    expect(otherDecision).toEqual({ status: 'paused_capacity', pausedAt, version: 1 });
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual(
      expect.arrayContaining([teamId, otherTeamId])
    );

    expect(await repo.lockTrainingGate({ teamId })).toBe(false);
    const identity = {
      teamId,
      status: decision.status,
      pausedAt: decision.pausedAt,
      version: decision.version
    };
    expect(await repo.touchTeamTrainingPause({ ...identity, version: decision.version })).toBe(
      true
    );
    expect(await repo.touchTeamTrainingPause({ ...identity, version: decision.version - 1 })).toBe(
      false
    );
    expect(await repo.touchTeamTrainingPause({ ...identity, status: 'paused_capacity' })).toBe(
      false
    );

    expect(
      await repo.clearTrainingPause({
        ...identity,
        status: 'paused_capacity'
      })
    ).toBe(false);
    expect(
      await repo.clearTrainingPause({
        ...identity,
        pausedAt: new Date('2026-12-22T00:00:01.000Z')
      })
    ).toBe(false);
    expect(await repo.clearTrainingPause({ ...identity, version: decision.version - 1 })).toBe(
      false
    );
    expect(await repo.findTeamTrainingPause({ teamId })).toEqual(decision);
    expect(await repo.clearTrainingPause(identity)).toBe(true);
    expect(await repo.findTeamTrainingPause({ teamId })).toBeUndefined();
    expect(await Array.fromAsync(repo.iterateTrainingPauseTeamIds())).toEqual([otherTeamId]);
    expect(await repo.touchTeamTrainingPause(identity)).toBe(false);
    expect(await repo.lockTrainingGate({ teamId })).toBe(true);

    const thirdDecision = await repo.setTeamTrainingPause({
      teamId,
      status: 'paused_capacity',
      pausedAt
    });
    expect(thirdDecision).toEqual({ status: 'paused_capacity', pausedAt, version: 3 });

    expect(
      await repo.setTeamTrainingPause({ teamId: 'invalid', status: 'paused_unpaid', pausedAt })
    ).toBeNull();
    expect(await repo.findTeamTrainingPause({ teamId: 'invalid' })).toBeUndefined();
    expect(
      await repo.clearTrainingPause({
        teamId: 'invalid',
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    ).toBe(false);
    expect(
      await repo.touchTeamTrainingPause({
        teamId: 'invalid',
        status: 'paused_unpaid',
        pausedAt,
        version: 1
      })
    ).toBe(false);
    expect(await repo.lockTrainingGate({ teamId: 'invalid' })).toBe(false);
  });
});

describe('DatasetTrainingPauseRepository MongoDB index, write bound & Phase 1A hybrid verification', () => {
  it('registers pause collection in coreMongoCollections and hits recovery index without collscan or sort', async () => {
    expect(coreMongoCollections).toContain(datasetTrainingPauseMongoCollection);

    const harness = await createMongoTestHarness({
      collections: [datasetTrainingPauseMongoCollection]
    });
    try {
      const repo = injectRepo(DatasetTrainingPauseRepoToken);
      const pauseModel = harness.client.model(DatasetTrainingPauseCollectionName);
      const teamId = createEntityId();
      const pausedAt = new Date('2026-12-22T00:00:00.000Z');
      await repo.setTeamTrainingPause({ teamId, status: 'paused_unpaid', pausedAt });

      const pauseDecision = await captureAndExplainMongoQuery({
        model: pauseModel,
        method: 'findOne',
        run: () => repo.findTeamTrainingPause({ teamId })
      });
      expect(pauseDecision.explain.hasCollscan).toBe(false);

      const pauseTeams = await captureAndExplainMongoQuery({
        model: pauseModel,
        method: 'find',
        run: () => Array.fromAsync(repo.iterateTrainingPauseTeamIds())
      });
      expect(pauseTeams.explain.hasCollscan).toBe(false);
      expect(pauseTeams.explain.usesIndex('fg_dataset_training_pause_team')).toBe(true);
      expect(pauseTeams.explain.hasSort).toBe(false);
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('persists pause decision on one per-team row with constant write volume across 1001 datasets', async () => {
    const harness = await createMongoTestHarness({
      collections: [datasetTrainingPauseMongoCollection, datasetMongoCollection],
      connectOptions: { monitorCommands: true }
    });
    try {
      const teamId = createEntityId();
      const tmbId = createEntityId();
      const db = harness.client.connection.db!;
      const datasetDocs = Array.from({ length: MAX_MONGO_INSERT_CHUNK_SIZE + 1 }, (_, index) => ({
        _id: new Types.ObjectId(),
        teamId: new Types.ObjectId(teamId),
        tmbId: new Types.ObjectId(tmbId),
        type: DatasetTypeEnum.dataset,
        name: `Dataset ${index}`,
        deleteTime: null
      }));
      await db.collection(DatasetCollectionName).insertMany(datasetDocs);
      const pauseRepo = injectRepo(DatasetTrainingPauseRepoToken);
      const datasetRepo = injectRepo(DatasetRepoToken);

      type CommandEvent = { commandName: string; command: Record<string, unknown> };
      const started: CommandEvent[] = [];
      const listener = (event: CommandEvent) => started.push(event);
      const nativeClient = harness.client.connection.getClient();
      nativeClient.on('commandStarted', listener);
      try {
        const pausedAt = new Date('2026-12-22T00:00:00.000Z');
        started.length = 0;
        const decision = await pauseRepo.setTeamTrainingPause({
          teamId,
          status: 'paused_unpaid',
          pausedAt
        });
        expect(decision).toEqual({ status: 'paused_unpaid', pausedAt, version: 1 });
        if (!decision) throw new Error('Expected team pause decision');
        const setWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(setWrites).toHaveLength(1);
        expect(setWrites[0]?.commandName).toBe('findAndModify');
        expect(setWrites[0]?.command.findAndModify).toBe(DatasetTrainingPauseCollectionName);
        expect(setWrites[0]?.command.query).toEqual({ _id: new Types.ObjectId(teamId) });

        started.length = 0;
        expect(
          await runInTransaction(
            async (tx) => {
              const datasetLocked = await datasetRepo.lockForTrainingCommit({
                teamId,
                datasetId: String(datasetDocs[0]._id),
                tx
              });
              const gateLocked = await pauseRepo.lockTrainingGate({ teamId, tx });
              return datasetLocked && gateLocked;
            },
            { repos: [DatasetRepoToken, DatasetTrainingPauseRepoToken] }
          )
        ).toBe(false);

        started.length = 0;
        expect(
          await pauseRepo.clearTrainingPause({
            teamId,
            status: decision.status,
            pausedAt: decision.pausedAt,
            version: decision.version
          })
        ).toBe(true);
        const clearWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(clearWrites).toHaveLength(1);
        expect(clearWrites[0]?.commandName).toBe('update');
        expect(clearWrites[0]?.command.update).toBe(DatasetTrainingPauseCollectionName);
        expect(
          await db
            .collection(DatasetCollectionName)
            .countDocuments({ trainingPause: { $exists: true } })
        ).toBe(0);
        expect(await db.collection(DatasetTrainingPauseCollectionName).countDocuments({})).toBe(1);

        started.length = 0;
        expect(
          await runInTransaction(
            async (tx) => {
              const datasetLocked = await datasetRepo.lockForTrainingCommit({
                teamId,
                datasetId: String(datasetDocs[1]._id),
                tx
              });
              const gateLocked = await pauseRepo.lockTrainingGate({ teamId, tx });
              return datasetLocked && gateLocked;
            },
            { repos: [DatasetRepoToken, DatasetTrainingPauseRepoToken] }
          )
        ).toBe(true);
        const commitWrites = started.filter((entry) =>
          /^(update|findAndModify)$/i.test(entry.commandName)
        );
        expect(commitWrites).toHaveLength(2);
        expect(
          commitWrites.map((entry) => entry.command.update ?? entry.command.findAndModify).sort()
        ).toEqual([DatasetCollectionName, DatasetTrainingPauseCollectionName].sort());
      } finally {
        nativeClient.off('commandStarted', listener);
      }
    } finally {
      await harness.close();
    }
  }, 60_000);

  it('fails closed in pure OceanBase mode and routes hybrid fallbackMongo while rejecting foreign OceanBase tx on first line', async () => {
    const teamId = createEntityId();
    const pauseIdentity = {
      teamId,
      status: 'paused_unpaid' as const,
      pausedAt: new Date(),
      version: 1
    };

    await assertPhase1APureOceanBaseFailClosed({
      invocations: [
        () => injectRepo(DatasetTrainingPauseRepoToken).findTeamTrainingPause({ teamId }),
        () =>
          injectRepo(DatasetTrainingPauseRepoToken).setTeamTrainingPause({
            teamId,
            status: 'paused_unpaid',
            pausedAt: pauseIdentity.pausedAt
          }),
        () => injectRepo(DatasetTrainingPauseRepoToken).lockTrainingGate({ teamId })
      ],
      expectedMessagePattern: /OceanBase DatasetTrainingPauseRepository is not yet implemented/
    });

    await runPhase1AHybridVerification({
      collections: [datasetTrainingPauseMongoCollection],
      verify: async ({ assertRejectsOceanBaseTx }) => {
        const repo = injectRepo(DatasetTrainingPauseRepoToken);
        await assertRejectsOceanBaseTx((tx) => repo.findTeamTrainingPause({ teamId, tx }));
        await assertRejectsOceanBaseTx((tx) =>
          repo.setTeamTrainingPause({
            teamId,
            status: 'paused_unpaid',
            pausedAt: pauseIdentity.pausedAt,
            tx
          })
        );
        await assertRejectsOceanBaseTx((tx) => repo.clearTrainingPause({ ...pauseIdentity, tx }));
        await assertRejectsOceanBaseTx((tx) =>
          repo.touchTeamTrainingPause({ ...pauseIdentity, tx })
        );
        await assertRejectsOceanBaseTx((tx) => repo.lockTrainingGate({ teamId, tx }));
      }
    });
  });
});
