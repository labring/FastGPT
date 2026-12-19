import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { connectionMongo } from '../../../../common/mongo';
import { configureDalRuntime } from '../../../../common/db/dalRuntime';
import { deleteTeamAllSkills } from '../../../../core/ai/skill/delete/processor';

describe('deleteTeamAllSkills hybrid mode (OceanBase + fallbackMongo)', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('executes directly on OceanBase without commit-only timeoutScope error', async () => {
    const teamId = createEntityId();
    const { db, queries } = createMockOceanBaseKysely((query) => {
      if (query.sql.includes('from `agent_skills`')) {
        return { rows: [] };
      }
      return { rows: [], numAffectedRows: 0n };
    });

    const obTxSpy = vi.fn(async ({ execute }) => execute(db));
    const mongoDeps = createMongoRuntimeDeps({
      getMainClient: () => connectionMongo
    });
    await closeDbRuntime();
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: obTxSpy,
      fallbackMongo: {
        mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
        mongoModelBinder: mongoDeps.mongoModelBinder,
        transactionRunner: mongoDeps.transactionRunner
      }
    });

    await expect(deleteTeamAllSkills(teamId)).resolves.toBeUndefined();
    expect(obTxSpy).toHaveBeenCalledTimes(1);
    expect(obTxSpy.mock.calls[0]?.[0]).not.toHaveProperty('timeoutScope', 'commit');
    expect(queries.some((q) => q.sql.includes('from `agent_skills`'))).toBe(true);
  });
});
