import { it, expect } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import {
  createMongoTestHarness,
  assertPhase1APureOceanBaseFailClosed,
  runPhase1AHybridVerification
} from '@fastgpt/dal/testing';
import { closeDbRuntime } from '../../../../db/runtime';
import { injectRepo } from '../../../../db/container';
import { DbConfigurationError } from '../../../../db/errors';
import { runInTransaction } from '../../../../db/transaction';
import { UsageTaskRepoToken } from '../../../../db/repos/usageTask/repo';
import { usageTaskMongoCollection } from '../../../../db/repos/usageTask/mongo/schema';
import type { StoredUsage } from '../../../../db/repos/usageTask/repo.type';

const event: StoredUsage = {
  eventId: createEntityId(),
  teamId: createEntityId(),
  usageId: createEntityId(),
  occurredAt: new Date(),
  detailMode: 'append',
  items: [{ moduleName: 'test', amount: 1 }]
};
it('rejects usage tasks on pure OceanBase', async () => {
  await assertPhase1APureOceanBaseFailClosed({
    invocations: [() => injectRepo(UsageTaskRepoToken).register(event)],
    expectedMessagePattern: /OceanBase.*not yet implemented/i
  });
});
it('routes registration to Mongo in hybrid mode and rejects foreign sessions', async () => {
  await runPhase1AHybridVerification({
    collections: [usageTaskMongoCollection],
    verify: async ({ foreignOceanBaseSession, getOceanBaseTxCalls }) => {
      const repo = injectRepo(UsageTaskRepoToken);
      await runInTransaction(
        async (tx) => {
          expect(await repo.register(event, tx)).toBe(true);
          expect(await repo.hasPending(event.teamId, tx)).toBe(true);
          expect((await repo.readBatch(event.teamId, 1, tx)).events).toEqual([event]);
        },
        { repos: [UsageTaskRepoToken] }
      );
      expect(getOceanBaseTxCalls()).toBe(0);
      await expect(repo.register(event, foreignOceanBaseSession)).rejects.toThrow(
        DbConfigurationError
      );
    }
  });
});

it('rejects cached registration and lazy scans once the runtime closes', async () => {
  const harness = await createMongoTestHarness({ collections: [usageTaskMongoCollection] });
  try {
    const repo = injectRepo(UsageTaskRepoToken);
    const register = repo.register.bind(repo);
    const pendingTeams = repo.pendingTeams.bind(repo);
    await register(event);
    const iterator = pendingTeams()[Symbol.asyncIterator]();
    await closeDbRuntime();
    await expect(iterator.next()).rejects.toThrow(DbConfigurationError);
    await expect(register({ ...event, teamId: '' })).rejects.toThrow(DbConfigurationError);
  } finally {
    await harness.close();
  }
});
