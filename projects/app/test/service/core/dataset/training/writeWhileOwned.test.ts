import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import type { DbSession } from '@fastgpt/dal/db/types';

const state = vi.hoisted(() => ({
  order: [] as string[],
  datasetLockResult: true,
  collectionLockResult: true,
  gateLockResult: true,
  lockForTrainingCommit: vi.fn(),
  lockTrainingRun: vi.fn(),
  lockTrainingGate: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: (token: Parameters<typeof actual.injectRepo>[0]) => {
      if (token.name === 'DatasetTrainingCommitLockRepository') {
        return {
          lock: {
            lockForTrainingCommit: state.lockForTrainingCommit
          }
        };
      }
      if (token.name === 'DatasetCollectionRepository') {
        return {
          lockTrainingRun: state.lockTrainingRun
        };
      }
      if (token.name === 'DatasetCollectionTrainingOrchestrationRepository') {
        return {
          bounded: {
            lockTrainingGate: state.lockTrainingGate
          }
        };
      }
      return actual.injectRepo(token);
    }
  };
});

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: async (fn: (tx: DbSession) => Promise<unknown>) => {
      const managed = actual.createManagedDbSession({
        dialect: 'oceanbase',
        datasource: 'main',
        nativeTx: {}
      });
      try {
        const result = await fn(managed.session);
        await managed.flushAfterCommit();
        return result;
      } catch (error) {
        managed.dispose('aborted');
        throw error;
      }
    }
  };
});

import { runDatasetTrainingCommitTx } from '@/service/core/dataset/training/documentWorker';

describe('documentWorker runDatasetTrainingCommitTx lock ordering and refusal guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.order = [];
    state.datasetLockResult = true;
    state.collectionLockResult = true;
    state.gateLockResult = true;
    state.lockForTrainingCommit.mockImplementation(async () => {
      state.order.push('dataset');
      return state.datasetLockResult;
    });
    state.lockTrainingRun.mockImplementation(async () => {
      state.order.push('collection');
      return state.collectionLockResult;
    });
    state.lockTrainingGate.mockImplementation(async () => {
      state.order.push('decision');
      return state.gateLockResult;
    });
  });

  const makeInput = () => ({
    scope: { teamId: createEntityId(), datasetId: createEntityId() },
    ownership: { collectionId: createEntityId(), runId: 'run-1' }
  });

  it('acquires dataset -> collection -> decision locks before running write callback', async () => {
    const { scope, ownership } = makeInput();
    const write = vi.fn(async () => 'ok');

    expect(await runDatasetTrainingCommitTx({ scope, ownership, write, repos: [] })).toBe('ok');
    expect(state.order).toEqual(['dataset', 'collection', 'decision']);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('returns false with zero business writes when team pause gate denies commit', async () => {
    const { scope, ownership } = makeInput();
    state.gateLockResult = false;
    const write = vi.fn(async () => 'should-not-run');

    expect(await runDatasetTrainingCommitTx({ scope, ownership, write, repos: [] })).toBe(false);
    expect(state.order).toEqual(['dataset', 'collection', 'decision']);
    expect(write).not.toHaveBeenCalled();
  });

  it('short-circuits on deleted dataset before locking collection or decision', async () => {
    const { scope, ownership } = makeInput();
    state.datasetLockResult = false;
    const write = vi.fn(async () => 'should-not-run');

    expect(await runDatasetTrainingCommitTx({ scope, ownership, write, repos: [] })).toBe(false);
    expect(state.order).toEqual(['dataset']);
    expect(state.lockTrainingRun).not.toHaveBeenCalled();
    expect(state.lockTrainingGate).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('skips decision lock only for committed parse promotion while keeping dataset -> collection order', async () => {
    const { scope, ownership } = makeInput();
    state.gateLockResult = false;
    const write = vi.fn(async () => 'promoted');

    expect(
      await runDatasetTrainingCommitTx({
        scope,
        ownership,
        write,
        repos: [],
        allowPausedByCommittedParse: true
      })
    ).toBe('promoted');
    expect(state.order).toEqual(['dataset', 'collection']);
    expect(state.lockTrainingGate).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
  });
});
