import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Model } from 'mongoose';
import { DbConfigurationError } from '../../../../db/errors';
import {
  assertPhase1APureOceanBaseFailClosed,
  runPhase1AHybridVerification,
  createContractBackends,
  type ContractBackendContext
} from '@fastgpt/dal/testing';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { runInTransaction } from '../../../../db/transaction';
import { readMongoServerTime } from '../../../../db/mongo/session';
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
      const serverTime = async () => (await readMongoServerTime(model().db)).getTime();
      const start = await serverTime();
      const id = await repo.register(scope);
      const deadline = async () =>
        (await model().findById(id).orFail().lean()).expiredTime.getTime();
      const registeredAt = (await deadline()) - 30 * 60_000;
      expect(registeredAt).toBeGreaterThanOrEqual(start);
      expect(registeredAt).toBeLessThanOrEqual(await serverTime());

      await expire();
      const task = await repo.claim({ ...scope, id });
      if (!task) throw new Error('expected expired registration');
      const beforeRenew = await serverTime();
      await repo.renew(task, true);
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
    it('isolates scopes and permanently fences late publication and superseded leases', async () => {
      const writingId = await repo.register(scope);
      await repo.confirmWrite(writingId);
      const publish = (collectionId = scope.collectionId) =>
        runInTransaction((tx) =>
          repo.publish({ scope: { ...scope, collectionId }, writingId, tx, vectorIds: [] })
        );
      await expect(publish(createEntityId())).rejects.toThrow('expired or claimed');
      expect(await repo.claim(scope)).toBeNull();
      await expire();
      await expect(publish()).rejects.toThrow('expired or claimed');
      expect(await repo.claim({ storeKey: 'pg:other' })).toBeNull();
      const first = await repo.claim(scope);
      expect(first?._id).toBe(writingId);
      await expect(publish()).rejects.toThrow('expired or claimed');
      expect(await repo.claim(scope)).toBeNull();
      await expire();
      const next = await repo.claim(scope);
      expect(next?.leaseToken).not.toBe(first?.leaseToken);
      await expect(repo.complete(first!)).rejects.toThrow('lease lost');
      await expect(repo.renew(first!)).rejects.toThrow('lease lost');
      await repo.complete(next!);
      expect(await model().countDocuments()).toBe(0);
    });
  }
);

it('fails closed without a companion Mongo runtime on OceanBase', async () => {
  await assertPhase1APureOceanBaseFailClosed({
    invocations: [
      () => injectRepo(VectorTaskRepoToken).register(scope),
      () => injectRepo(VectorTaskRepoToken).claim(scope)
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
      expect(await repo.claim(scope)).toMatchObject({ type: 'deleting', vectorIds: ['1'] });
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
