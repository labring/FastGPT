import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelStatusProbeStatusEnum } from '@fastgpt/global/core/ai/model/status';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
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
  const findLatestStatusByModelId = vi.fn<
    ModelStatusProbeRecordRepository['findLatestStatusByModelId']
  >(async () => null);
  const deleteByModelIds = vi.fn<ModelStatusProbeRecordRepository['deleteByModelIds']>(
    async () => 0
  );

  const repo: ModelStatusProbeRecordRepository = {
    create,
    findByModelIdsSince,
    findLatestStatusByModelId,
    deleteByModelIds
  };

  return {
    repo,
    create,
    findByModelIdsSince,
    findLatestStatusByModelId,
    deleteByModelIds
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

    // 1. 无论是否传入 tx，空数组均统一委托仓储由 DAL 负责空入参短路与事务方言/数据源校验
    expect(
      await service.findRecentByModelIds({
        modelIds: [],
        since: new Date('2026-11-29T00:00:00.000Z')
      })
    ).toEqual([]);
    expect(mocks.findByModelIdsSince).toHaveBeenCalledWith({
      modelIds: [],
      since: new Date('2026-11-29T00:00:00.000Z'),
      tx: undefined,
      useReadReplica: undefined
    });

    await service.findRecentByModelIds({
      modelIds: [],
      since: new Date('2026-11-29T00:00:00.000Z'),
      tx: fakeTx
    });
    expect(mocks.findByModelIdsSince).toHaveBeenLastCalledWith({
      modelIds: [],
      since: new Date('2026-11-29T00:00:00.000Z'),
      tx: fakeTx,
      useReadReplica: undefined
    });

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

  it('passes inline minRequestEndedAt = now - TTL in findLatestStatusByModelId and delegates empty modelId to repo', async () => {
    const mocks = createMockRepo();
    const fixedNow = new Date('2026-12-01T00:00:00.000Z');
    const expectedCutoff = new Date(fixedNow.getTime() - MODEL_STATUS_PROBE_RECORD_TTL_MS);
    const fakeTx = createTestDbSession();

    const service = new ModelStatusProbeRecordService({
      probeRecordRepo: mocks.repo,
      now: () => fixedNow
    });

    expect(await service.findLatestStatusByModelId({ modelId: '' })).toBeNull();
    expect(mocks.findLatestStatusByModelId).toHaveBeenCalledWith({
      modelId: '',
      minRequestEndedAt: expectedCutoff,
      tx: undefined,
      useReadReplica: undefined
    });

    await service.findLatestStatusByModelId({ modelId: '', tx: fakeTx });
    expect(mocks.findLatestStatusByModelId).toHaveBeenLastCalledWith({
      modelId: '',
      minRequestEndedAt: expectedCutoff,
      tx: fakeTx,
      useReadReplica: undefined
    });

    const latest = { _id: createEntityId(), status: ModelStatusProbeStatusEnum.green };
    mocks.findLatestStatusByModelId.mockResolvedValueOnce(latest);

    expect(
      await service.findLatestStatusByModelId({
        modelId: 'model-a',
        tx: fakeTx,
        useReadReplica: true
      })
    ).toEqual(latest);
    expect(mocks.findLatestStatusByModelId).toHaveBeenCalledWith({
      modelId: 'model-a',
      minRequestEndedAt: expectedCutoff,
      tx: fakeTx,
      useReadReplica: true
    });
  });

  it('forwards deleteByModelIds uniformly to repo with optional tx', async () => {
    const mocks = createMockRepo();
    const fakeTx = createTestDbSession();
    const service = new ModelStatusProbeRecordService({ probeRecordRepo: mocks.repo });

    expect(await service.deleteByModelIds({ modelIds: [] })).toBe(0);
    expect(mocks.deleteByModelIds).toHaveBeenCalledWith({
      modelIds: [],
      tx: undefined
    });

    // 带 tx 的空数组也应透传仓储以确保错方言 DbSession fail-closed
    await service.deleteByModelIds({ modelIds: [], tx: fakeTx });
    expect(mocks.deleteByModelIds).toHaveBeenLastCalledWith({
      modelIds: [],
      tx: fakeTx
    });

    mocks.deleteByModelIds.mockResolvedValueOnce(4);
    expect(await service.deleteByModelIds({ modelIds: ['m1', 'm2'], tx: fakeTx })).toBe(4);
    expect(mocks.deleteByModelIds).toHaveBeenLastCalledWith({
      modelIds: ['m1', 'm2'],
      tx: fakeTx
    });
  });
});
