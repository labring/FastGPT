import { injectRepo } from '@fastgpt/dal/db/container';
import { VectorTaskRepoToken } from '@fastgpt/dal/db/repos/vectorTask/repo';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { mockListVectorIds, mockVectorDelete, resetVectorMocks } from '@test/mocks/common/vector';
import { insertDatasetDataDoc } from '@test/utils/datasetDataFixture';
import {
  processVectorTasks,
  registerVectorWrite,
  publishVectorChange
} from '@fastgpt/service/core/dataset/vectorTask/service';

vi.unmock('@fastgpt/service/common/mongo/sessionRun');
const tasks = () => connectionMongo.connection.collection('vector_tasks');
const scope = {
  teamId: createEntityId(),
  datasetId: createEntityId(),
  collectionId: createEntityId()
};
const expire = async (id: string) => {
  await tasks().updateOne({ _id: new Types.ObjectId(id) }, { $set: { expiredTime: new Date(0) } });
};
beforeEach(async () => {
  await tasks().deleteMany({});
  resetVectorMocks();
});
describe('collection-scoped vector recovery', () => {
  it('does not scan on successful write or delete indexes retained in an update', async () => {
    const writingId = await registerVectorWrite(scope);
    await injectRepo(VectorTaskRepoToken).confirmWrite(writingId);
    await runInTransaction((tx) =>
      publishVectorChange({ scope, writingId, tx, retired: ['10', '11'], retained: ['10', '12'] })
    );
    expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({ ...scope, idList: ['11'] });
    await processVectorTasks();
    expect(mockListVectorIds).not.toHaveBeenCalled();
    expect(await tasks().countDocuments()).toBe(0);
  });
  it('finishes the current batch at the time limit and drains over 100 on the next tick', async () => {
    const id = await registerVectorWrite(scope);
    const writing = await tasks().findOne({ _id: new Types.ObjectId(id) });
    if (!writing) throw new Error('expected registration');
    const ids = Array.from({ length: 102 }, (_, i) => String(i + 1));
    await tasks().insertMany(
      ids.map((vectorId) => ({
        ...scope,
        storeKey: writing.storeKey,
        type: 'deleting',
        vectorIds: [vectorId],
        expiredTime: new Date(0)
      }))
    );

    vi.useFakeTimers({ toFake: ['performance'] });
    try {
      mockVectorDelete.mockImplementationOnce(async () => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      await processVectorTasks();
      expect(mockVectorDelete).toHaveBeenCalledTimes(1);
      expect(await tasks().countDocuments({ type: 'deleting' })).toBe(101);
    } finally {
      vi.useRealTimers();
    }
    await processVectorTasks();
    expect(mockVectorDelete).toHaveBeenCalledTimes(ids.length);
    expect(await tasks().countDocuments({ type: 'deleting' })).toBe(0);
    expect(await tasks().countDocuments({ type: 'writing' })).toBe(1);
  });
  it('retries failed cleanup without erasing a reference and removes the task after acknowledgement', async () => {
    await insertDatasetDataDoc({
      ...scope,
      q: 'live',
      indexes: [{ type: DatasetDataIndexTypeEnum.default, text: 'live', dataId: '1' }]
    });
    mockVectorDelete.mockRejectedValueOnce(new Error('lost response'));
    await runInTransaction((tx) => publishVectorChange({ scope, tx, retired: ['1', '2'] }));
    expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({ ...scope, idList: ['2'] });
    const task = await tasks().findOne({ type: 'deleting' });
    expect(task?.vectorIds).toContain('2');
    await processVectorTasks();
    expect(mockVectorDelete).toHaveBeenCalledTimes(1);
    await expire(String(task!._id));
    await processVectorTasks();
    expect(mockVectorDelete).toHaveBeenNthCalledWith(2, { ...scope, idList: ['2'] });
    expect(await tasks().countDocuments()).toBe(0);
  });
  it('postpones recovery for another writer, then reconciles only unreferenced rows across pages', async () => {
    const writingId = await registerVectorWrite(scope);
    await injectRepo(VectorTaskRepoToken).confirmWrite(writingId);
    const active = await registerVectorWrite(scope);
    await injectRepo(VectorTaskRepoToken).confirmWrite(active);
    await expire(writingId);
    mockListVectorIds.mockResolvedValueOnce(['99']);
    await processVectorTasks();
    expect(mockVectorDelete).not.toHaveBeenCalled();
    expect(await tasks().countDocuments()).toBe(2);
    await insertDatasetDataDoc({
      ...scope,
      q: 'published',
      indexes: [{ type: DatasetDataIndexTypeEnum.default, text: 'published', dataId: '99' }]
    });
    await runInTransaction((tx) => publishVectorChange({ scope, writingId: active, tx }));
    await expire(writingId);
    mockListVectorIds
      .mockResolvedValueOnce(['98', '99'])
      .mockResolvedValueOnce(['100'])
      .mockResolvedValueOnce([]);
    await processVectorTasks();
    expect(mockListVectorIds).toHaveBeenCalledWith({ ...scope, after: '99', limit: 500 });
    expect(mockVectorDelete).toHaveBeenCalledTimes(2);
    for (const id of ['98', '100'])
      expect(mockVectorDelete).toHaveBeenCalledWith({ ...scope, idList: [id] });
    expect(await tasks().countDocuments()).toBe(0);
  });
  it('shares one paged scan across due writes and defers only those unconfirmed at claim time', async () => {
    const repo = injectRepo(VectorTaskRepoToken);
    const ids = await Promise.all(Array.from({ length: 5 }, () => registerVectorWrite(scope)));
    await repo.confirmWrite(ids[0]);
    const other = await registerVectorWrite({ ...scope, collectionId: createEntityId() });
    await Promise.all(ids.map(expire));
    mockListVectorIds
      .mockImplementationOnce(async () => {
        await repo.confirmWrite(ids[1]);
        return ['91'];
      })
      .mockResolvedValueOnce(['92'])
      .mockResolvedValueOnce([]);
    await Promise.all([processVectorTasks(), processVectorTasks()]);
    expect(mockListVectorIds).toHaveBeenCalledTimes(3);
    expect(mockVectorDelete).toHaveBeenCalledTimes(2);
    expect(await tasks().findOne({ _id: new Types.ObjectId(ids[0]) })).toBeNull();
    expect(await tasks().findOne({ _id: new Types.ObjectId(other) })).not.toHaveProperty(
      'leaseToken'
    );
    expect(
      await tasks().countDocuments({
        type: 'writing',
        collectionId: scope.collectionId,
        $expr: { $gt: ['$expiredTime', { $add: ['$$NOW', 119 * 60_000] }] }
      })
    ).toBe(4);
    await Promise.all(ids.slice(1).map(expire));
    mockListVectorIds.mockClear().mockResolvedValueOnce(['93']).mockResolvedValueOnce([]);
    await processVectorTasks();
    expect(mockListVectorIds).toHaveBeenCalledTimes(2);
    expect(await tasks().findOne({ _id: new Types.ObjectId(ids[1]) })).toBeNull();
    expect(
      await tasks().countDocuments({ type: 'writing', collectionId: scope.collectionId })
    ).toBe(3);
  });

  it('does not forget an empty scan while a write can still arrive late', async () => {
    const writingId = await registerVectorWrite(scope);
    await expire(writingId);
    await processVectorTasks();
    expect(await tasks().countDocuments({ type: 'writing' })).toBe(1);
    await injectRepo(VectorTaskRepoToken).confirmWrite(writingId);
    await expect(
      runInTransaction((tx) => publishVectorChange({ scope, writingId, tx }))
    ).rejects.toThrow('expired or claimed');
    await expire(writingId);
    mockListVectorIds.mockResolvedValueOnce(['100']).mockResolvedValueOnce([]);
    await processVectorTasks();
    expect(mockVectorDelete).toHaveBeenCalledExactlyOnceWith({ ...scope, idList: ['100'] });
    expect(await tasks().countDocuments()).toBe(0);
  });
  it('keeps the registration when a physical page cannot be verified', async () => {
    for (let i = 0; i < 2; i++) {
      const writingId = await registerVectorWrite(scope);
      await injectRepo(VectorTaskRepoToken).confirmWrite(writingId);
      await expire(writingId);
    }
    mockListVectorIds.mockResolvedValueOnce(['1', '1']);
    await processVectorTasks();
    expect(mockVectorDelete).not.toHaveBeenCalled();
    expect(mockListVectorIds).toHaveBeenCalledTimes(1);
    expect(await tasks().countDocuments({ type: 'writing' })).toBe(2);
  });
});
