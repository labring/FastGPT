import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatasetRepository } from '@fastgpt/dal/db/repos/dataset/repo.type';

const { findApiServerById, addJob, datasetRepoOverrides } = vi.hoisted(() => {
  const findApiServerById = vi.fn();
  const addJob = vi.fn();
  const datasetRepoOverrides: Partial<DatasetRepository> = {
    findApiServerById
  };
  return { findApiServerById, addJob, datasetRepoOverrides };
});

vi.mock('@fastgpt/dal/redis/bullmq/services/datasetPermissionSync', () => ({
  datasetPermissionSyncMQService: {
    addJob,
    getStatus: vi.fn(),
    getWorker: vi.fn()
  }
}));
vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'DatasetRepository',
    overrides: datasetRepoOverrides
  });
});
vi.mock('@fastgpt/service/core/dataset/datasetPermissionSync/processor', () => ({
  datasetPermissionSyncProcessor: vi.fn()
}));

const { enqueueDatasetPermissionSync } =
  await import('@fastgpt/service/core/dataset/datasetPermissionSync');

const datasetId = '64b7f4c2f1a2b3c4d5e6f701';

beforeEach(() => {
  vi.clearAllMocks();
  findApiServerById.mockResolvedValue({
    apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' }, permissionSync: true }
  });
  addJob.mockResolvedValue(undefined);
});

describe('enqueueDatasetPermissionSync', () => {
  it('enqueues when the dataset exists and permission sync is on', async () => {
    await enqueueDatasetPermissionSync({ datasetId });

    expect(findApiServerById).toHaveBeenCalledWith({
      datasetId,
      activeOnly: true
    });
    expect(addJob).toHaveBeenCalledWith({ datasetId });
  });

  it('skips unknown datasets and datasets with permission sync off', async () => {
    findApiServerById.mockResolvedValueOnce(null);
    await enqueueDatasetPermissionSync({ datasetId });
    expect(addJob).not.toHaveBeenCalled();

    findApiServerById.mockResolvedValueOnce({
      apiDatasetServer: { apiServer: { baseUrl: 'https://example.com' } }
    });
    await enqueueDatasetPermissionSync({ datasetId });
    expect(addJob).not.toHaveBeenCalled();
  });

  it('swallows lookup errors: enqueue is a side path, not part of the business result', async () => {
    findApiServerById.mockRejectedValueOnce(new Error('mongo down'));

    await expect(enqueueDatasetPermissionSync({ datasetId })).resolves.toBeUndefined();
    expect(addJob).not.toHaveBeenCalled();
  });

  it('swallows enqueue errors so a committed import is not rolled back', async () => {
    addJob.mockRejectedValueOnce(new Error('redis down'));

    await expect(enqueueDatasetPermissionSync({ datasetId })).resolves.toBeUndefined();
  });
});
