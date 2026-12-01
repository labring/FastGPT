import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
  MODEL_STATUS_PROBE_RECORD_TTL_MS,
  type ModelStatusProbeRecordDomainDTO,
  type ModelStatusProbeRecordRepository
} from '@fastgpt/dal/db/repos/modelStatusProbeRecord/repo.type';
import { ModelStatusProbeRecordService } from '@fastgpt/service/core/ai/modelStatus/recordService';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const buildRecordDto = (
  overrides: Partial<ModelStatusProbeRecordDomainDTO> = {}
): ModelStatusProbeRecordDomainDTO => {
  const startedAt = new Date('2026-11-30T10:00:00.000Z');
  const requestStartedAt = new Date('2026-11-30T10:00:00.100Z');
  const requestEndedAt = new Date('2026-11-30T10:00:00.350Z');
  return {
    _id: createEntityId(),
    modelId: 'model-status-test-id',
    name: 'Test Model',
    model: 'gpt-5',
    provider: 'OpenAI',
    type: ModelTypeEnum.llm,
    status: ModelStatusProbeStatusEnum.green,
    latencyMs: 250,
    attempts: 1,
    error: undefined,
    startedAt,
    requestStartedAt,
    requestEndedAt,
    ...overrides
  };
};

const createMockRepo = () => {
  const findById = vi.fn<ModelStatusProbeRecordRepository['findById']>(async () => null);
  const create = vi.fn<ModelStatusProbeRecordRepository['create']>(
    async ({ data }): Promise<ModelStatusProbeRecordDomainDTO> =>
      buildRecordDto({
        _id: data._id ?? createEntityId(),
        modelId: data.modelId,
        name: data.name,
        model: data.model,
        provider: data.provider,
        type: data.type,
        status: data.status,
        latencyMs: data.latencyMs,
        attempts: data.attempts,
        error: data.error,
        startedAt: data.startedAt ?? new Date(),
        requestStartedAt: data.requestStartedAt,
        requestEndedAt: data.requestEndedAt
      })
  );
  const findByModelIdsSince = vi.fn<ModelStatusProbeRecordRepository['findByModelIdsSince']>(
    async () => []
  );
  const findLatestByModelId = vi.fn<ModelStatusProbeRecordRepository['findLatestByModelId']>(
    async () => null
  );
  const countByModelIds = vi.fn<ModelStatusProbeRecordRepository['countByModelIds']>(async () => 0);
  const deleteByModelIds = vi.fn<ModelStatusProbeRecordRepository['deleteByModelIds']>(
    async () => 0
  );
  const deleteExpiredBefore = vi.fn<ModelStatusProbeRecordRepository['deleteExpiredBefore']>(
    async () => 0
  );

  const repo: ModelStatusProbeRecordRepository = {
    findById,
    create,
    findByModelIdsSince,
    findLatestByModelId,
    countByModelIds,
    deleteByModelIds,
    deleteExpiredBefore
  };

  return {
    repo,
    findById,
    create,
    findByModelIdsSince,
    findLatestByModelId,
    countByModelIds,
    deleteByModelIds,
    deleteExpiredBefore
  };
};

describe('ModelStatusProbeRecordService (DI unit tests)', () => {
  it('creates probe records with injected clock default for startedAt while preserving explicit requestEndedAt and tx', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitStartedAt = new Date('2026-11-30T11:55:00.000Z');
    const requestStartedAt = new Date('2026-11-30T11:59:59.000Z');
    const requestEndedAt = new Date('2026-11-30T11:59:59.500Z');
    const fakeTx = createTestDbSession();

    const service = new ModelStatusProbeRecordService({
      probeRecordRepo: mocks.repo,
      now: () => fixedNow
    });

    const created = await service.createRecord({
      data: {
        modelId: 'custom-system-model',
        name: 'GPT-5',
        model: 'gpt-5',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.green,
        latencyMs: 500,
        attempts: 1,
        requestStartedAt,
        requestEndedAt
      },
      tx: fakeTx
    });

    expect(created.startedAt).toEqual(fixedNow);
    expect(created.requestEndedAt).toEqual(requestEndedAt);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        modelId: 'custom-system-model',
        startedAt: fixedNow,
        requestStartedAt,
        requestEndedAt
      }),
      tx: fakeTx
    });

    const withExplicitStartedAt = await service.createRecord({
      data: {
        modelId: 'custom-system-model',
        name: 'GPT-5',
        model: 'gpt-5',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: ModelStatusProbeStatusEnum.red,
        attempts: 4,
        error: 'GPT-5: timeout',
        startedAt: explicitStartedAt,
        requestStartedAt,
        requestEndedAt
      }
    });

    expect(withExplicitStartedAt.startedAt).toEqual(explicitStartedAt);
    expect(mocks.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        startedAt: explicitStartedAt,
        requestEndedAt
      }),
      tx: undefined
    });
  });

  it('clamps findRecentByModelIds lower bound to max(since, now - TTL) and short-circuits empty modelIds', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const ttlLowerBound = new Date(fixedNow.getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    const fakeTx = createTestDbSession();

    const service = new ModelStatusProbeRecordService({
      probeRecordRepo: mocks.repo,
      now: () => fixedNow
    });

    // 1. 空数组短路不查询仓储
    expect(
      await service.findRecentByModelIds({
        modelIds: [],
        since: new Date('2026-11-29T00:00:00.000Z')
      })
    ).toEqual([]);
    expect(mocks.findByModelIdsSince).not.toHaveBeenCalled();

    // 2. 48 小时窗口晚于 TTL 下界时保留原 since
    const recentSince = new Date(fixedNow.getTime() - 48 * 60 * 60 * 1000);
    const sample = buildRecordDto({ modelId: 'm1', requestEndedAt: fixedNow });
    mocks.findByModelIdsSince.mockResolvedValueOnce([sample]);

    const recentRows = await service.findRecentByModelIds({
      modelIds: ['m1', 'm2'],
      since: recentSince,
      tx: fakeTx,
      useReadReplica: true
    });
    expect(recentRows).toEqual([sample]);
    expect(mocks.findByModelIdsSince).toHaveBeenCalledWith({
      modelIds: ['m1', 'm2'],
      since: recentSince,
      tx: fakeTx,
      useReadReplica: true
    });

    // 3. 超过 30 天的历史 since 被钳制在 now - TTL，防止 TTL 未物理清理时过期记录回流
    const staleSince = new Date(ttlLowerBound.getTime() - 10 * 24 * 60 * 60 * 1000);
    await service.findRecentByModelIds({
      modelIds: ['m1'],
      since: staleSince
    });
    expect(mocks.findByModelIdsSince).toHaveBeenLastCalledWith({
      modelIds: ['m1'],
      since: ttlLowerBound,
      tx: undefined,
      useReadReplica: undefined
    });

    // 4. 无效 since 立即失败
    await expect(
      service.findRecentByModelIds({
        modelIds: ['m1'],
        since: new Date(Number.NaN)
      })
    ).rejects.toThrow();
  });

  it('passes inline minRequestEndedAt = now - TTL in findLatestByModelId and short-circuits empty modelId', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const expectedCutoff = new Date(fixedNow.getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    const fakeTx = createTestDbSession();

    const service = new ModelStatusProbeRecordService({
      probeRecordRepo: mocks.repo,
      now: () => fixedNow
    });

    expect(await service.findLatestByModelId({ modelId: '' })).toBeNull();
    expect(mocks.findLatestByModelId).not.toHaveBeenCalled();

    const latest = buildRecordDto({ modelId: 'model-a' });
    mocks.findLatestByModelId.mockResolvedValueOnce(latest);

    expect(
      await service.findLatestByModelId({
        modelId: 'model-a',
        tx: fakeTx,
        useReadReplica: true
      })
    ).toEqual(latest);
    expect(mocks.findLatestByModelId).toHaveBeenCalledWith({
      modelId: 'model-a',
      minRequestEndedAt: expectedCutoff,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('forwards countByModelIds and deleteByModelIds with empty-array short-circuits and tx propagation', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new ModelStatusProbeRecordService({ probeRecordRepo: mocks.repo });

    expect(await service.countByModelIds({ modelIds: [] })).toBe(0);
    expect(mocks.countByModelIds).not.toHaveBeenCalled();

    mocks.countByModelIds.mockResolvedValueOnce(7);
    expect(await service.countByModelIds()).toBe(7);
    expect(mocks.countByModelIds).toHaveBeenLastCalledWith({
      modelIds: undefined,
      tx: undefined,
      useReadReplica: undefined
    });

    mocks.countByModelIds.mockResolvedValueOnce(3);
    expect(
      await service.countByModelIds({
        modelIds: ['m1', 'm2'],
        tx: fakeTx,
        useReadReplica: true
      })
    ).toBe(3);
    expect(mocks.countByModelIds).toHaveBeenLastCalledWith({
      modelIds: ['m1', 'm2'],
      tx: fakeTx,
      useReadReplica: true
    });

    expect(await service.deleteByModelIds({ modelIds: [], tx: fakeTx })).toBe(0);
    expect(mocks.deleteByModelIds).not.toHaveBeenCalled();

    mocks.deleteByModelIds.mockResolvedValueOnce(4);
    expect(await service.deleteByModelIds({ modelIds: ['m1', 'm2'], tx: fakeTx })).toBe(4);
    expect(mocks.deleteByModelIds).toHaveBeenCalledWith({
      modelIds: ['m1', 'm2'],
      tx: fakeTx
    });
  });

  it('runs bounded deleteExpiredBefore with default TTL cutoff and batch limit', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const defaultCutoff = new Date(fixedNow.getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    const customCutoff = new Date('2026-11-15T00:00:00.000Z');
    const fakeTx = createTestDbSession();

    const service = new ModelStatusProbeRecordService({
      probeRecordRepo: mocks.repo,
      now: () => fixedNow
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(250);
    expect(await service.deleteExpiredBefore()).toBe(250);
    expect(mocks.deleteExpiredBefore).toHaveBeenCalledWith({
      before: defaultCutoff,
      limit: DEFAULT_MODEL_STATUS_PROBE_RECORD_DELETE_BATCH_LIMIT,
      tx: undefined
    });

    mocks.deleteExpiredBefore.mockResolvedValueOnce(50);
    expect(
      await service.deleteExpiredBefore({
        before: customCutoff,
        limit: 50,
        tx: fakeTx
      })
    ).toBe(50);
    expect(mocks.deleteExpiredBefore).toHaveBeenLastCalledWith({
      before: customCutoff,
      limit: 50,
      tx: fakeTx
    });

    await expect(
      service.deleteExpiredBefore({
        before: new Date(Number.NaN)
      })
    ).rejects.toThrow();
  });
});
