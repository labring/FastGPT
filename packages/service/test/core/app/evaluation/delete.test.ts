import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoToken } from '@fastgpt/dal/db/container';
import type { EvalItemRepository } from '@fastgpt/dal/db/repos/evalItem/repo.type';
import type { EvaluationRepository } from '@fastgpt/dal/db/repos/evaluation/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const { evaluationOverrides, evalItemOverrides } = vi.hoisted(
  (): {
    evaluationOverrides: Partial<
      Pick<EvaluationRepository, 'findIdsBatchByTeamId' | 'deleteByTeamId'>
    >;
    evalItemOverrides: Partial<Pick<EvalItemRepository, 'deleteByEvalIds'>>;
  } => ({
    evaluationOverrides: {},
    evalItemOverrides: {}
  })
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return {
    ...actual,
    injectRepo: <TRepo extends object>(token: RepoToken<TRepo>): TRepo => {
      const realRepo = actual.injectRepo(token);
      const overrides =
        token.name === 'EvaluationRepository'
          ? evaluationOverrides
          : token.name === 'EvalItemRepository'
            ? evalItemOverrides
            : undefined;
      if (overrides === undefined) {
        return realRepo;
      }
      return new Proxy(realRepo, {
        get(target, prop, receiver) {
          for (const [key, value] of Object.entries(overrides)) {
            if (key === prop && value !== undefined) {
              return value;
            }
          }
          return Reflect.get(target, prop, receiver);
        }
      });
    }
  };
});

import { deleteEvaluationsByTeamId } from '@fastgpt/service/core/app/evaluation/delete';

describe('deleteEvaluationsByTeamId', () => {
  const findIdsBatchByTeamId = vi.fn<EvaluationRepository['findIdsBatchByTeamId']>();
  const deleteByTeamId = vi.fn<EvaluationRepository['deleteByTeamId']>();
  const deleteByEvalIds = vi.fn<EvalItemRepository['deleteByEvalIds']>();

  beforeEach(() => {
    findIdsBatchByTeamId.mockReset();
    deleteByTeamId.mockReset().mockResolvedValue(1);
    deleteByEvalIds.mockReset().mockResolvedValue(2);
    evaluationOverrides.findIdsBatchByTeamId = findIdsBatchByTeamId;
    evaluationOverrides.deleteByTeamId = deleteByTeamId;
    evalItemOverrides.deleteByEvalIds = deleteByEvalIds;
  });

  afterEach(() => {
    resetDalRepoOverrides(evaluationOverrides);
    resetDalRepoOverrides(evalItemOverrides);
    vi.restoreAllMocks();
  });

  it('deletes evaluation items across keyset batches before deleting parent evaluations and forwards tx', async () => {
    const { session: tx } = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: undefined
    });
    findIdsBatchByTeamId
      .mockResolvedValueOnce({ ids: ['eval-1', 'eval-2'], nextCursor: 'eval-2' })
      .mockResolvedValueOnce({ ids: ['eval-3'] });

    await deleteEvaluationsByTeamId('team-1', tx);

    expect(findIdsBatchByTeamId).toHaveBeenNthCalledWith(1, {
      teamId: 'team-1',
      afterId: undefined,
      tx
    });
    expect(findIdsBatchByTeamId).toHaveBeenNthCalledWith(2, {
      teamId: 'team-1',
      afterId: 'eval-2',
      tx
    });
    expect(deleteByEvalIds).toHaveBeenNthCalledWith(1, {
      evalIds: ['eval-1', 'eval-2'],
      tx
    });
    expect(deleteByEvalIds).toHaveBeenNthCalledWith(2, {
      evalIds: ['eval-3'],
      tx
    });
    expect(deleteByTeamId).toHaveBeenCalledWith({ teamId: 'team-1', tx });
    expect(deleteByEvalIds.mock.invocationCallOrder[1]).toBeLessThan(
      deleteByTeamId.mock.invocationCallOrder[0]!
    );
  });

  it('skips child deletion when the team has no evaluations', async () => {
    findIdsBatchByTeamId.mockResolvedValueOnce({ ids: [] });

    await deleteEvaluationsByTeamId('team-1');

    expect(deleteByEvalIds).not.toHaveBeenCalled();
    expect(deleteByTeamId).toHaveBeenCalledWith({ teamId: 'team-1', tx: undefined });
  });

  it('keeps parent evaluations available when deleting their items fails', async () => {
    findIdsBatchByTeamId.mockResolvedValueOnce({ ids: ['eval-1'] });
    deleteByEvalIds.mockRejectedValueOnce(new Error('delete items failed'));

    await expect(deleteEvaluationsByTeamId('team-1')).rejects.toThrow('delete items failed');

    expect(deleteByTeamId).not.toHaveBeenCalled();
  });
});
