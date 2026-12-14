import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Model } from 'mongoose';
import { DbConfigurationError } from '../../../../db/errors';
import {
  assertPhase1APureOceanBaseFailClosed,
  runPhase1AHybridVerification,
  createContractBackends,
  getCurrentMongoServerTime,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createManagedDbSession, runInTransaction } from '../../../../db/transaction';
import { getDbRuntime } from '../../../../db/runtime';
import { injectRepo } from '../../../../db/container';
import { VectorTaskRepoToken } from '../../../../db/repos/vectorTask/repo';
import {
  VectorTaskSchema,
  type VectorTaskRepository
} from '../../../../db/repos/vectorTask/repo.type';
import {
  vectorTaskMongoCollection,
  type VectorTaskMongoDoc
} from '../../../../db/repos/vectorTask/mongo/schema';

const scope = {
  storeKey: 'pg:test',
  teamId: createEntityId(),
  datasetId: createEntityId(),
  collectionId: createEntityId()
};
const claimDue = (repo: VectorTaskRepository, storeKey = scope.storeKey) =>
  runInTransaction((tx) => repo.claim({ storeKey, tx }), { repos: [VectorTaskRepoToken] });
const writing = { ...scope, _id: createEntityId(), expiredTime: new Date(), type: 'writing' };

it('accepts IDs only on strict nonempty deletion batches', () => {
  expect(VectorTaskSchema.parse(writing)).toEqual(writing);
  expect(VectorTaskSchema.parse({ ...writing, type: 'deleting', vectorIds: ['1'] })).toMatchObject({
    vectorIds: ['1']
  });
  for (const vectorIds of [[], undefined, null, ['1'], ['2', '3']]) {
    expect(VectorTaskSchema.safeParse({ ...writing, vectorIds }).success).toBe(false);
  }
  for (const vectorIds of [
    [],
    undefined,
    null,
    [''],
    [' 1'],
    [1],
    ['1', '1'],
    Array.from({ length: 501 }, (_, i) => String(i + 1))
  ]) {
    expect(VectorTaskSchema.safeParse({ ...writing, type: 'deleting', vectorIds }).success).toBe(
      false
    );
  }
  expect(VectorTaskSchema.safeParse({ ...writing, vectorId: '12' }).success).toBe(false);
});

describe.each(createContractBackends({ mongoCollections: [vectorTaskMongoCollection] }))(
  'Vector task repository ($name)',
  (backend) => {
    let ctx: ContractBackendContext;
    let repo: VectorTaskRepository;
    beforeAll(async () => {
      ctx = await backend.setup();
      repo = injectRepo(VectorTaskRepoToken);
    });
    afterAll(async () => {
      await backend.teardown();
    });
    beforeEach(async () => {
      await ctx.clearAll();
    });
    const model = () =>
      getDbRuntime('mongo').bindMongoModel<VectorTaskMongoDoc, Model<VectorTaskMongoDoc>>(
        vectorTaskMongoCollection
      );
    const expire = async () => {
      await model().updateMany({}, { $set: { expiredTime: new Date(0) } });
    };
    it('allows publication for 30 minutes and rechecks unknown writes after two hours', async () => {
      const serverTime = async () =>
        (await getCurrentMongoServerTime(vectorTaskMongoCollection)).getTime();
      const start = await serverTime();
      const id = await repo.register(scope);
      const deadline = async () =>
        (await model().findById(id).orFail().lean()).expiredTime.getTime();
      const registeredAt = (await deadline()) - 30 * 60_000;
      expect(registeredAt).toBeGreaterThanOrEqual(start);
      expect(registeredAt).toBeLessThanOrEqual(await serverTime());

      await expire();
      const tasks = await repo.claim({ ...scope, id });
      expect(tasks).toHaveLength(1);
      const beforeRenew = await serverTime();
      await repo.renew(tasks, true);
      const renewedAt = (await deadline()) - 2 * 60 * 60_000;
      expect(renewedAt).toBeGreaterThanOrEqual(beforeRenew);
      expect(renewedAt).toBeLessThanOrEqual(await serverTime());
    });
    it('atomically converts a registration to bounded batches and rolls back a failed publication', async () => {
      const writingId = await repo.register(scope);
      await repo.confirmWrite(writingId);
      const vectorIds = Array.from({ length: 501 }, (_, i) => String(i + 1));
      await expect(
        runInTransaction(async (tx) => {
          await repo.publish({ writingId, scope, vectorIds, tx });
          throw new Error('abort publication');
        })
      ).rejects.toThrow('abort publication');
      expect(await model().countDocuments()).toBe(1);
      expect(await model().findById(writingId).lean()).not.toHaveProperty('vectorIds');
      expect(await repo.hasPublisher(scope)).toBe(true);
      const ids = await runInTransaction((tx) => repo.publish({ writingId, scope, vectorIds, tx }));
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(writingId);
      expect(await repo.hasPublisher(scope)).toBe(false);
      expect((await model().findById(writingId).lean())?.vectorIds).toEqual(
        vectorIds.slice(0, 500)
      );
      expect((await model().findById(ids[1]).lean())?.vectorIds).toEqual(['501']);
    });
    it('rejects a plain session before leasing even the first due task', async () => {
      const id = await repo.register(scope);
      await expire();
      const session = await model().db.startSession();
      const tx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: session
      });
      try {
        await expect(repo.claim({ storeKey: scope.storeKey, tx: tx.session })).rejects.toThrow(
          DbConfigurationError
        );
      } finally {
        tx.dispose();
        await session.endSession();
      }
      expect(await model().findById(id).lean()).not.toHaveProperty('leaseToken');
    });
    it('only groups expired writes from the same store, team, dataset and collection', async () => {
      const first = await repo.register(scope);
      const second = await repo.register(scope);
      await repo.register({ ...scope, storeKey: 'pg:other' });
      await repo.register({ ...scope, teamId: createEntityId() });
      await repo.register({ ...scope, datasetId: createEntityId() });
      await repo.register({ ...scope, collectionId: createEntityId() });
      await expire();
      await model().updateOne({ _id: first }, { $set: { expiredTime: new Date(-1) } });
      await repo.register(scope);

      const group = await claimDue(repo);
      expect(group.map((task) => task._id)).toEqual([first, second]);
      expect(await repo.hasPublisher(scope)).toBe(true);
      await repo.complete(group);
      expect(await model().countDocuments({ leaseToken: { $exists: false } })).toBe(5);
    });
    it('isolates scopes and permanently fences late publication and superseded leases', async () => {
      const writingId = await repo.register(scope);
      await repo.confirmWrite(writingId);
      const publish = (collectionId = scope.collectionId) =>
        runInTransaction((tx) =>
          repo.publish({ scope: { ...scope, collectionId }, writingId, tx, vectorIds: [] })
        );
      await expect(publish(createEntityId())).rejects.toThrow('expired or claimed');
      expect(await claimDue(repo)).toHaveLength(0);
      await expire();
      await expect(publish()).rejects.toThrow('expired or claimed');
      expect(await claimDue(repo, 'pg:other')).toHaveLength(0);
      const first = await claimDue(repo);
      expect(first[0]._id).toBe(writingId);
      await expect(publish()).rejects.toThrow('expired or claimed');
      expect(await claimDue(repo)).toHaveLength(0);
      await expire();
      const next = await claimDue(repo);
      expect(next[0].leaseToken).not.toBe(first[0].leaseToken);
      await expect(repo.complete(first)).rejects.toThrow('lease lost');
      await expect(repo.renew(first)).rejects.toThrow('lease lost');
      await repo.complete(next);
      expect(await model().countDocuments()).toBe(0);
    });
  }
);

it('fails closed without a companion Mongo runtime on OceanBase', async () => {
  await assertPhase1APureOceanBaseFailClosed({
    invocations: [
      () => injectRepo(VectorTaskRepoToken).register(scope),
      () => injectRepo(VectorTaskRepoToken).claim({ ...scope, id: writing._id })
    ],
    expectedMessagePattern: /OceanBase.*not yet implemented/i
  });
});
it('uses the Mongo transaction for hybrid tasks and rejects a foreign session before validation', async () => {
  await runPhase1AHybridVerification({
    collections: [vectorTaskMongoCollection],
    verify: async ({ foreignOceanBaseSession, getOceanBaseTxCalls }) => {
      const repo = injectRepo(VectorTaskRepoToken);
      const writingId = await repo.register(scope);
      await repo.confirmWrite(writingId);
      await runInTransaction((tx) => repo.publish({ scope, writingId, vectorIds: ['1'], tx }), {
        datasource: 'main',
        repos: [VectorTaskRepoToken]
      });
      expect(getOceanBaseTxCalls()).toBe(0);
      expect(await claimDue(repo)).toMatchObject([{ type: 'deleting', vectorIds: ['1'] }]);
      await expect(
        repo.publish({
          scope: { ...scope, storeKey: '' },
          vectorIds: [],
          tx: foreignOceanBaseSession
        })
      ).rejects.toThrow(DbConfigurationError);
    }
  });
});
