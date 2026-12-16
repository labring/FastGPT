import * as system from '@fastgpt/service/common/system/constants';
import { usageSettlementMQService } from '@fastgpt/dal/redis/bullmq/services/usageSettlement';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { afterEach, expect, it, vi } from 'vitest';
import { getDbRuntime } from '@fastgpt/dal/db/runtime';
import {
  DbTransactionConflictError,
  DbTransactionOutcomeUnknownError
} from '@fastgpt/dal/db/errors';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { createDatasetCollectionFixture } from '@test/datas/dataset';
import { findDatasetDataDocs } from '@test/utils/datasetDataFixture';
import { mockVectorDelete, mockVectorInsert } from '@test/mocks/common/vector';
import { Call } from '@test/utils/request';
import insertHandler from '@/pages/api/core/dataset/data/insertData';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');
vi.mock('@fastgpt/service/core/dataset/collection/mq', () => ({
  pushCollectionUpdateJob: vi.fn().mockResolvedValue(undefined)
}));

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['retry', 'abort', 'unknown'])(
  'keeps manual insert vectors consistent on transaction %s',
  async (outcome) => {
    const { root, scope } = await createDatasetCollectionFixture();
    await injectRepo(DatasetRepoToken).updateEmbeddingModel({
      teamId: scope.teamId,
      datasetId: scope.datasetId,
      vectorModelId: '68ad85a7463006c963799a69'
    });
    vi.spyOn(system, 'isProVersion').mockReturnValue(true);
    const wake = vi
      .spyOn(usageSettlementMQService, 'enqueue')
      .mockResolvedValue({} as Awaited<ReturnType<typeof usageSettlementMQService.enqueue>>);
    mockVectorInsert.mockClear();
    mockVectorDelete.mockClear();
    const runtime = getDbRuntime('mongo');
    const run = runtime.getTransactionRunner();
    let attempts = 0;
    vi.spyOn(runtime, 'getTransactionRunner').mockReturnValue(async (args) => {
      const result = await run({
        ...args,
        execute: async (handle) => {
          const value = await args.execute(handle);
          // 仅在分块写入结束后注入故障，不干扰前置鉴权。
          if (mockVectorInsert.mock.calls.length && ++attempts === 1) {
            if (outcome === 'retry') throw new DbTransactionConflictError();
            if (outcome === 'abort') throw new Error('rollback after chunk write');
          }
          return value;
        }
      });
      if (outcome === 'unknown' && attempts === 1) throw new DbTransactionOutcomeUnknownError();
      return result;
    });

    const res = await Call(insertHandler, {
      auth: root,
      body: { collectionId: scope.collectionId, q: 'manual insert' }
    });
    const rows = await findDatasetDataDocs({ collectionId: scope.collectionId });
    expect(res.code === 200).toBe(outcome === 'retry');
    expect(mockVectorInsert).toHaveBeenCalledTimes(1);
    expect(attempts).toBe(outcome === 'retry' ? 2 : 1);
    const usageTasks = await connectionMongo.connection
      .collection('usage_tasks')
      .find({ teamId: String(scope.teamId) })
      .toArray();
    expect(usageTasks).toHaveLength(outcome === 'abort' ? 0 : 1);
    if (outcome !== 'abort')
      expect(usageTasks[0]?.payload).toMatchObject({
        detailMode: 'create',
        usage: { source: 'fastgpt' }
      });
    if (outcome === 'retry') expect(wake).toHaveBeenCalledExactlyOnceWith(String(scope.teamId));
    if (outcome === 'abort') expect(wake).not.toHaveBeenCalled();
    const tasks = await connectionMongo.connection
      .collection('vector_tasks')
      .find({ collectionId: scope.collectionId })
      .toArray();
    if (outcome === 'abort') {
      expect(rows).toHaveLength(0);
      expect(mockVectorDelete).not.toHaveBeenCalled();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].type).toBe('writing');
      expect(tasks[0]).not.toHaveProperty('vectorIds');
    } else {
      expect(tasks).toHaveLength(0);
      expect(rows).toHaveLength(1);
      expect(rows[0].indexes[0].dataId).toBe('id_1');
      expect(mockVectorDelete).not.toHaveBeenCalled();
    }
  }
);
