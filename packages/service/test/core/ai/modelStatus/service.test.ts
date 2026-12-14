import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { ModelErrEnum } from '@fastgpt/global/common/error/code/model';
import { UserError } from '@fastgpt/global/common/error/utils';
import { EmbeddingRequestError } from '../../../../core/ai/embedding/error';
import { LeaseCache, RedisLeaseUnavailableError } from '@fastgpt/dal/redis/caches';
import type { AIModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createSystemInstanceConfigContainerMock,
  findOneSystemInstanceConfigDoc,
  countSystemInstanceConfigDocs,
  getSystemInstanceConfigCollection,
  withSystemInstanceConfigRepoOverride
} from '@test/utils/systemInstanceConfigFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/container')>();
  return createSystemInstanceConfigContainerMock(actual);
});

import {
  aggregateRecordsToTimelinePoints,
  checkAndRunModelStatusProbe,
  getModelStatus,
  getModelStatusProbeConfig,
  probeModelStatus,
  runManualModelStatusProbe,
  runModelStatusProbe,
  testModelStatusWebhook,
  updateModelStatusProbeConfig
} from '../../../../core/ai/modelStatus/service';
import { coreMongoCollections } from '@fastgpt/dal/db/repos/registry';
import { connectionMongo } from '../../../../common/mongo';
import { systemInstanceConfig } from '../../../../common/system/systemInstanceConfig/service';
import { modelStatusProbeRecordService } from '../../../../core/ai/modelStatus/recordService';
import * as modelStatusService from '../../../../core/ai/modelStatus/service';
import * as modelTestModule from '../../../../core/ai/model/test';
import { MODEL_TEST_TIMEOUT_MS } from '../../../../core/ai/model/test';
import { decryptDomainSecrets } from '../../../../common/system/systemInstanceConfig/secrets';
import * as auditUtil from '../../../../support/user/audit/util';
import {
  AdminAuditEventEnum,
  SYSTEM_ADMIN_AUDIT_TEAM_ID
} from '@fastgpt/global/support/user/audit/constants';

beforeEach(() => {
  global.systemInstanceConfig = createDefaultInstanceConfig();
});

const model: AIModelDataType = {
  modelId: 'model-status-test-id',
  type: ModelTypeEnum.llm,
  provider: 'OpenAI',
  model: 'test-model',
  name: 'Test model',
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 16000,
    maxResponse: 2000,
    quoteMaxToken: 12000
  }
};

describe('probeModelStatus', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries three times after the initial failure and keeps the successful attempt', async () => {
    const test = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary failure 1'))
      .mockRejectedValueOnce(new Error('temporary failure 2'))
      .mockRejectedValueOnce(new Error('temporary failure 3'))
      .mockResolvedValueOnce(undefined);

    const result = await probeModelStatus({
      model,
      test
    });

    expect(test).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({
      modelId: model.modelId,
      status: 'green',
      attempts: 4
    });
    expect(result.error).toBeUndefined();
  });

  it('marks a successful request over thirty seconds as yellow', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-23T00:00:00.000Z'));

    const result = await probeModelStatus({
      model,
      test: vi.fn().mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(31001);
      })
    });

    expect(result).toMatchObject({ status: 'yellow', latencyMs: 31001, attempts: 1 });
    expect(result.requestEndedAt.getTime() - result.requestStartedAt.getTime()).toBe(31001);
    vi.useRealTimers();
  });

  it('records task start and the final request interval, using a 60-second timeout', async () => {
    vi.useFakeTimers();
    const taskStartedAt = new Date('2026-09-23T00:00:00.000Z');
    vi.setSystemTime(taskStartedAt);
    const test = vi
      .fn()
      .mockImplementation(async ({ onRequestStart }: { onRequestStart?: () => void }) => {
        onRequestStart?.();
        await vi.advanceTimersByTimeAsync(250);
      });

    const result = await probeModelStatus({ model, test });

    expect(test).toHaveBeenCalledWith({
      model,
      teamId: undefined,
      timeoutMs: MODEL_TEST_TIMEOUT_MS,
      signal: undefined,
      onRequestStart: expect.any(Function)
    });
    expect(result.startedAt).toEqual(taskStartedAt);
    expect(result.requestStartedAt).toEqual(taskStartedAt);
    expect(result.requestEndedAt.getTime() - result.requestStartedAt.getTime()).toBe(250);
    vi.useRealTimers();
  });

  it('does not retry after its lease signal is aborted', async () => {
    const controller = new AbortController();
    const test = vi.fn(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise<undefined>((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    const probe = probeModelStatus({ model, signal: controller.signal, test });
    const expectation = expect(probe).rejects.toThrow('lease lost');

    controller.abort(new Error('lease lost'));

    await expectation;
    expect(test).toHaveBeenCalledTimes(1);
  });

  it('marks the model red after all four attempts fail and identifies it in the timeout error', async () => {
    const test = vi.fn().mockRejectedValue(new Error('Model test timed out after 60000ms'));

    const result = await probeModelStatus({
      model,
      test
    });

    expect(test).toHaveBeenCalledTimes(4);
    expect(result).toMatchObject({
      status: 'red',
      attempts: 4,
      error: 'Test model: Model test timed out after 60000ms'
    });
  });

  it('records machine error code and HTTP status for normalized embedding errors without raw i18n keys', async () => {
    const authErr = new EmbeddingRequestError(ModelErrEnum.authFailed, {
      category: 'authFailed',
      retryable: false,
      errorCode: ModelErrEnum.authFailed,
      upstreamStatus: 401
    });
    const test = vi.fn().mockRejectedValue(authErr);

    const result = await probeModelStatus({
      model,
      test
    });

    expect(result).toMatchObject({
      status: 'red',
      attempts: 4,
      error: 'Test model: modelAuthFailed (HTTP 401)'
    });
    expect(result.error).not.toContain('common:code_error');
  });

  it('records error code directly for registered business errors without HTTP status', async () => {
    const test = vi.fn().mockRejectedValue(new UserError(ModelErrEnum.noAvailableChannel));

    const result = await probeModelStatus({
      model,
      test
    });

    expect(result).toMatchObject({
      status: 'red',
      attempts: 4,
      error: 'Test model: modelNoAvailableChannel'
    });
    expect(result.error).not.toContain('common:code_error');
  });

  it('preserves plain upstream error messages containing colons such as Rerank 401', async () => {
    const test = vi.fn().mockRejectedValue(new Error('Unauthorized: Invalid API key'));

    const result = await probeModelStatus({ model, test });
    expect(result.error).toBe('Test model: Unauthorized: Invalid API key');
  });

  it('declares the model-time lookup index and 30-day TTL index', () => {
    const collection = coreMongoCollections.find(
      (item) => item.name === 'model_status_probe_records'
    );
    expect(collection).toBeDefined();
    expect(collection?.datasource).toBe('main');

    const indexes = collection!.schema.indexes();

    const schemaPath = collection!.schema.path('requestEndedAt');
    expect(
      schemaPath && 'defaultValue' in schemaPath ? schemaPath.defaultValue : undefined
    ).toBeUndefined();
    expect(indexes).toEqual(
      expect.arrayContaining([
        [{ modelId: 1, requestEndedAt: -1 }, expect.any(Object)],
        [{ requestEndedAt: 1 }, expect.objectContaining({ expireAfterSeconds: 30 * 24 * 60 * 60 })]
      ])
    );
  });
});

describe('aggregateRecordsToTimelinePoints', () => {
  it('aggregates raw records into 30-minute buckets and elevates errors to red', () => {
    const records: any[] = [
      {
        modelId: 'test-1',
        status: 'green',
        latencyMs: 120,
        requestEndedAt: new Date('2026-09-23T10:05:00.000Z')
      },
      {
        modelId: 'test-1',
        status: 'red',
        error: 'timeout',
        requestEndedAt: new Date('2026-09-23T10:25:00.000Z')
      },
      {
        modelId: 'test-1',
        status: 'yellow',
        latencyMs: 32000,
        requestEndedAt: new Date('2026-09-23T10:35:00.000Z')
      }
    ];

    const points = aggregateRecordsToTimelinePoints({ records });
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({
      startTime: new Date('2026-09-23T10:00:00.000Z').toISOString(),
      status: 'red',
      totalChecks: 2,
      failedChecks: 1,
      error: 'timeout',
      latencyMs: 120
    });
    expect(points[1]).toMatchObject({
      startTime: new Date('2026-09-23T10:30:00.000Z').toISOString(),
      status: 'yellow',
      totalChecks: 1,
      failedChecks: 0,
      latencyMs: 32000
    });
  });
});

describe('model status probe configuration', () => {
  it('reads the current snapshot without querying the persisted scope', async () => {
    const findSpy = vi.fn();
    await withSystemInstanceConfigRepoOverride({
      method: 'findByDomain',
      override: async (params, original) => {
        findSpy(params);
        return original(params);
      },
      run: async () => {
        expect(await getModelStatusProbeConfig()).toEqual({
          enabled: false,
          intervalMinutes: 5,
          webhookTokenConfigured: false
        });

        getTestInstanceConfig().modelStatusProbe = {
          enabled: true,
          intervalMinutes: 15,
          webhookToken: 'snapshot-token'
        };
        expect(await getModelStatusProbeConfig()).toEqual({
          enabled: true,
          intervalMinutes: 15,
          webhookTokenConfigured: true
        });
        expect(findSpy).not.toHaveBeenCalled();
      }
    });
  });

  it('encrypts the token, reuses ciphertext on partial saves, and replaces or clears it', async () => {
    await updateModelStatusProbeConfig({
      enabled: true,
      intervalMinutes: 10,
      webhookUrl: 'https://example.com/hook',
      webhookToken: 'stored-token',
      clearWebhookToken: false
    });
    const first = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    expect(first).toMatchObject({
      revision: 1,
      overrides: {
        enabled: true,
        intervalMinutes: 10,
        webhookUrl: 'https://example.com/hook',
        webhookToken: { secret: expect.any(String) }
      }
    });
    const firstOverrides = first?.overrides as { webhookToken?: { secret: string } } | undefined;
    const firstCipher = firstOverrides?.webhookToken;
    expect(JSON.stringify(first?.overrides)).not.toContain('stored-token');
    expect(decryptDomainSecrets('modelStatusProbe', firstOverrides)).toMatchObject({
      webhookToken: 'stored-token'
    });
    expect(getTestInstanceConfig().modelStatusProbe.webhookToken).toBe('stored-token');

    expect(await getModelStatusProbeConfig()).toMatchObject({ enabled: true, intervalMinutes: 10 });
    // 写入时必须从主库合并凭据，即使本进程快照尚未更新。
    getTestInstanceConfig().modelStatusProbe = { enabled: false, intervalMinutes: 5 };
    expect(
      await updateModelStatusProbeConfig({
        enabled: false,
        intervalMinutes: 15,
        clearWebhookToken: false
      })
    ).toEqual({
      enabled: false,
      intervalMinutes: 15,
      webhookUrl: 'https://example.com/hook',
      webhookTokenConfigured: true
    });
    const second = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    expect(second).toMatchObject({
      _id: first?._id,
      revision: 2,
      overrides: { enabled: false, intervalMinutes: 15, webhookToken: firstCipher }
    });
    expect(await countSystemInstanceConfigDocs({ domain: 'modelStatusProbe' })).toBe(1);

    const response = await updateModelStatusProbeConfig({
      enabled: false,
      intervalMinutes: 15,
      webhookToken: 'replacement-token',
      clearWebhookToken: false
    });
    const replaced = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    const replacedOverrides = replaced?.overrides as
      | { webhookToken?: { secret: string } }
      | undefined;
    expect(replacedOverrides?.webhookToken).toEqual({ secret: expect.any(String) });
    expect(replacedOverrides?.webhookToken).not.toEqual(firstCipher);
    expect(getTestInstanceConfig().modelStatusProbe.webhookToken).toBe('replacement-token');
    expect(JSON.stringify(response)).not.toContain('replacement-token');
    expect(JSON.stringify(response)).not.toContain(replacedOverrides?.webhookToken?.secret ?? '');

    await updateModelStatusProbeConfig({
      enabled: false,
      intervalMinutes: 5,
      webhookUrl: '',
      clearWebhookToken: true
    });
    const cleared = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    expect(cleared?.revision).toBe(4);
    expect(cleared?.overrides).toEqual({ enabled: false, intervalMinutes: 5 });
    expect(getTestInstanceConfig().modelStatusProbe.webhookToken).toBeUndefined();
  });

  it('accepts legacy plaintext and encrypts it when saving a partial update', async () => {
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'modelStatusProbe',
      overrides: { enabled: true, intervalMinutes: 10, webhookToken: 'legacy-token' },
      revision: 1
    });

    const response = await updateModelStatusProbeConfig({
      enabled: false,
      intervalMinutes: 15,
      clearWebhookToken: false
    });
    const saved = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    expect(saved).toMatchObject({
      revision: 2,
      overrides: { webhookToken: { secret: expect.any(String) } }
    });
    expect(getTestInstanceConfig().modelStatusProbe.webhookToken).toBe('legacy-token');
    expect(response.webhookTokenConfigured).toBe(true);
    expect(JSON.stringify(response)).not.toContain('legacy-token');
  });

  it('rejects corrupt ciphertext without overwriting its configuration', async () => {
    const invalidCipher = `${'0'.repeat(32)}:00:${'0'.repeat(32)}`;
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'modelStatusProbe',
      overrides: { enabled: true, intervalMinutes: 10, webhookToken: { secret: invalidCipher } },
      revision: 1
    });

    await expect(
      updateModelStatusProbeConfig({ enabled: false, intervalMinutes: 5, clearWebhookToken: false })
    ).rejects.toMatchObject({
      name: 'ApiRequestInputParseError',
      cause: {
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ['webhookToken'], code: 'invalid_type' })
        ])
      }
    });
    expect(await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' })).toMatchObject({
      revision: 1,
      overrides: { enabled: true, webhookToken: { secret: invalidCipher } }
    });
  });

  it('rejects an invalid retained token and lets the administrator explicitly clear it', async () => {
    const oldToken = 't'.repeat(2049);
    await getSystemInstanceConfigCollection().insertOne({
      domain: 'modelStatusProbe',
      overrides: { enabled: true, intervalMinutes: 1, webhookToken: oldToken },
      revision: 1
    });

    await expect(
      updateModelStatusProbeConfig({ enabled: false, intervalMinutes: 5, clearWebhookToken: false })
    ).rejects.toMatchObject({
      cause: { issues: [expect.objectContaining({ path: ['webhookToken'] })] }
    });
    const unchanged = await findOneSystemInstanceConfigDoc({
      domain: 'modelStatusProbe'
    });
    expect(unchanged?.revision).toBe(1);
    expect(
      (unchanged?.overrides as { webhookToken?: unknown } | undefined)?.webhookToken === oldToken
    ).toBe(true);

    await expect(
      updateModelStatusProbeConfig({ enabled: false, intervalMinutes: 5, clearWebhookToken: true })
    ).resolves.toEqual({ enabled: false, intervalMinutes: 5, webhookTokenConfigured: false });
    const repaired = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
    expect(repaired).toMatchObject({ revision: 2, overrides: { intervalMinutes: 5 } });
    expect(
      (repaired?.overrides as { webhookToken?: unknown } | undefined)?.webhookToken
    ).toBeUndefined();
  });

  it('keeps the successful write when refreshing the snapshot fails', async () => {
    vi.spyOn(systemInstanceConfig, 'refresh').mockRejectedValueOnce(new Error('refresh failed'));
    try {
      await expect(
        updateModelStatusProbeConfig({
          enabled: true,
          intervalMinutes: 10,
          clearWebhookToken: false
        })
      ).resolves.toMatchObject({ enabled: true, intervalMinutes: 10 });
      const record = await findOneSystemInstanceConfigDoc({ domain: 'modelStatusProbe' });
      expect(record).toMatchObject({ revision: 1, overrides: { enabled: true } });
      expect((await getModelStatusProbeConfig()).enabled).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('checkAndRunModelStatusProbe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not run probe if disabled', async () => {
    const runSpy = vi.spyOn(modelStatusService, 'runModelStatusProbe');

    const result = await checkAndRunModelStatusProbe(new Date('2026-09-23T00:05:00.000Z'));

    expect(result).toBeUndefined();
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('does not run probe if minute does not match interval', async () => {
    getTestInstanceConfig().modelStatusProbe.enabled = true;
    const runSpy = vi.spyOn(modelStatusService, 'runModelStatusProbe');

    // 12:03:00 -> 3 % 5 !== 0
    const result = await checkAndRunModelStatusProbe(new Date('2026-09-23T12:03:00.000Z'));

    expect(result).toBeUndefined();
    expect(runSpy).not.toHaveBeenCalled();
  });
});

describe('runManualModelStatusProbe', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws ModelErrEnum.probeTaskRunning when Redis lease is unavailable', async () => {
    vi.spyOn(LeaseCache.prototype, 'withLease').mockRejectedValueOnce(
      new RedisLeaseUnavailableError({
        key: 'ai:model-status:manual-probe',
        label: 'manual-model-status-probe'
      })
    );

    const promise = runManualModelStatusProbe({ teamId: 'test-team' });
    await expect(promise).rejects.toThrowError(ModelErrEnum.probeTaskRunning);
    await expect(promise).rejects.toBeInstanceOf(UserError);
  });
});

describe('testModelStatusWebhook', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws UserError when webhookUrl is not provided and not configured', async () => {
    await expect(testModelStatusWebhook()).rejects.toThrowError(UserError);
  });

  it('sends one error and one recovered message sequentially with bearer token', async () => {
    getTestInstanceConfig().modelStatusProbe.webhookToken = 'stored-token';

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('ok')
    });
    vi.stubGlobal('fetch', fetchMock);

    const res = await testModelStatusWebhook({
      webhookUrl: 'https://example.com/webhook',
      webhookToken: 'custom-token'
    });

    expect(res).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const firstCall = fetchMock.mock.calls[0];
    expect(firstCall[0]).toBe('https://example.com/webhook');
    expect(firstCall[1].headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer custom-token'
    });
    const firstBody = JSON.parse(firstCall[1].body);
    expect(firstBody.event).toBe('model_status_error');
    expect(firstBody.status).toBe('red');

    const secondCall = fetchMock.mock.calls[1];
    expect(secondCall[0]).toBe('https://example.com/webhook');
    const secondBody = JSON.parse(secondCall[1].body);
    expect(secondBody.event).toBe('model_status_recovered');
    expect(secondBody.status).toBe('green');
  });

  it('uses the stored token only when the test request omits the token', async () => {
    getTestInstanceConfig().modelStatusProbe.webhookToken = 'stored-token';
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);

    await testModelStatusWebhook({ webhookUrl: 'https://example.com/webhook' });
    expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
      Authorization: 'Bearer stored-token'
    });
    fetchMock.mockClear();
    await testModelStatusWebhook({ webhookUrl: 'https://example.com/webhook', webhookToken: '' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
  });

  it('throws UserError if webhook returns non-2xx status', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: vi.fn().mockResolvedValue('Internal Server Error')
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      testModelStatusWebhook({ webhookUrl: 'https://example.com/webhook' })
    ).rejects.toThrowError(UserError);
  });
});

describe('getModelStatus and runModelStatusProbe live MongoDB integration', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('aggregates 48h probe history from MongoDB and tolerates legacy null optional fields', async () => {
    const nowMs = Date.now();
    const llmModelId = '68ad85a7463006c963799a68';
    const embeddingModelId = '68ad85a7463006c963799a69';

    // 写入 1 条超过 48h 的历史记录（不应计入 48h 快照），2 条 48h 内记录（含 1 条历史 null 可选字段格式）
    await connectionMongo.connection.collection('model_status_probe_records').insertMany([
      {
        modelId: llmModelId,
        name: 'gpt-5',
        model: 'gpt-5',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'red',
        latencyMs: null,
        attempts: 4,
        error: 'stale outside 48h window',
        startedAt: new Date(nowMs - 72 * 60 * 60 * 1000),
        requestStartedAt: new Date(nowMs - 72 * 60 * 60 * 1000),
        requestEndedAt: new Date(nowMs - 72 * 60 * 60 * 1000)
      },
      {
        modelId: llmModelId,
        name: 'gpt-5',
        model: 'gpt-5',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'red',
        latencyMs: null,
        attempts: 4,
        error: 'gpt-5: upstream error',
        startedAt: new Date(nowMs - 2 * 60 * 60 * 1000),
        requestStartedAt: new Date(nowMs - 2 * 60 * 60 * 1000),
        requestEndedAt: new Date(nowMs - 2 * 60 * 60 * 1000)
      },
      {
        modelId: llmModelId,
        name: 'gpt-5',
        model: 'gpt-5',
        provider: 'OpenAI',
        type: ModelTypeEnum.llm,
        status: 'green',
        latencyMs: 180,
        attempts: 1,
        error: null,
        startedAt: new Date(nowMs - 10 * 60 * 1000),
        requestStartedAt: new Date(nowMs - 10 * 60 * 1000),
        requestEndedAt: new Date(nowMs - 10 * 60 * 1000)
      }
    ]);

    const snapshot = await getModelStatus();
    expect(snapshot.summary).toEqual({
      enabledModels: 2,
      green: 1,
      yellow: 0,
      red: 0,
      unknown: 1
    });
    expect(snapshot.lastProbeTime).toBe(new Date(nowMs - 10 * 60 * 1000).toISOString());

    const llmStatus = snapshot.models.find((item) => item.modelId === llmModelId);
    const embStatus = snapshot.models.find((item) => item.modelId === embeddingModelId);
    expect(llmStatus).toMatchObject({
      status: 'green',
      totalChecks: 2,
      stabilityPercent: 50,
      latest: {
        modelId: llmModelId,
        status: 'green',
        latencyMs: 180,
        attempts: 1
      }
    });
    expect(llmStatus?.latest?.error).toBeUndefined();
    expect(embStatus).toMatchObject({
      status: 'unknown',
      totalChecks: 0,
      latest: null
    });
  });

  it('persists probe records via repository and triggers edge-triggered error/recovered webhooks', async () => {
    getTestInstanceConfig().modelStatusProbe = {
      enabled: true,
      intervalMinutes: 5,
      webhookUrl: 'https://example.com/status-hook',
      webhookToken: 'hook-secret'
    };

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('ok')
    });
    vi.stubGlobal('fetch', fetchMock);

    // 第 1 轮：所有模型探测失败 -> 落库 red 并触发 model_status_error
    const testSpy = vi
      .spyOn(modelTestModule, 'testModelConnection')
      .mockRejectedValue(new Error('probe boom'));

    const firstRound = await runModelStatusProbe({ teamId: 'test-team' });
    expect(firstRound.skipped).toBe(false);
    expect(firstRound.records).toHaveLength(2);
    expect(firstRound.records.every((r) => r.status === 'red')).toBe(true);
    expect(
      await connectionMongo.connection.collection('model_status_probe_records').countDocuments({})
    ).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).event)).toEqual([
      'model_status_error',
      'model_status_error'
    ]);

    // 第 2 轮：仍持续失败 -> 落库但不重复发送告警风暴
    fetchMock.mockClear();
    const secondRound = await runModelStatusProbe({ teamId: 'test-team' });
    expect(secondRound.records.every((r) => r.status === 'red')).toBe(true);
    expect(
      await connectionMongo.connection.collection('model_status_probe_records').countDocuments({})
    ).toBe(4);
    expect(fetchMock).not.toHaveBeenCalled();

    // 第 3 轮：恢复正常 -> 落库 green 并基于 findLatestStatusByModelId 上一状态触发 model_status_recovered
    testSpy.mockResolvedValue(undefined);
    const thirdRound = await runModelStatusProbe({ teamId: 'test-team' });
    expect(thirdRound.records.every((r) => r.status === 'green')).toBe(true);
    expect(
      await connectionMongo.connection.collection('model_status_probe_records').countDocuments({})
    ).toBe(6);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).event)).toEqual([
      'model_status_recovered',
      'model_status_recovered'
    ]);
  });

  it('persists new green probe and sends recovered webhook even when previous legacy record has invalid non-status fields', async () => {
    const nowMs = Date.now();
    const llmModelId = '68ad85a7463006c963799a68';
    const embeddingModelId = '68ad85a7463006c963799a69';

    getTestInstanceConfig().modelStatusProbe = {
      enabled: true,
      intervalMinutes: 5,
      webhookUrl: 'https://example.com/status-hook',
      webhookToken: 'hook-secret'
    };

    // 写入旧版可接受但非状态字段不符合新读契约的历史样本（如小数 attempts: 1.5、负延迟等）
    await connectionMongo.connection.collection('model_status_probe_records').insertOne({
      modelId: llmModelId,
      name: 'gpt-5',
      model: 'gpt-5',
      provider: 'OpenAI',
      type: ModelTypeEnum.llm,
      status: 'red',
      latencyMs: -5,
      attempts: 1.5,
      error: 'legacy red',
      startedAt: new Date(nowMs - 5 * 60 * 1000),
      requestStartedAt: new Date(nowMs - 5 * 60 * 1000),
      requestEndedAt: new Date(nowMs - 5 * 60 * 1000)
    });

    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: vi.fn().mockResolvedValue('ok')
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(modelTestModule, 'testModelConnection').mockResolvedValue(undefined);

    const res = await runModelStatusProbe({ teamId: 'test-team' });
    expect(res.skipped).toBe(false);
    expect(res.records).toHaveLength(2);
    expect(res.records.every((r) => r.status === 'green')).toBe(true);
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ modelId: { $in: [llmModelId, embeddingModelId] }, status: 'green' })
    ).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const webhookPayload = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(webhookPayload.event).toBe('model_status_recovered');
    expect(webhookPayload.model.modelId).toBe(llmModelId);
  });

  it('skips reading previous probe status and persists directly when webhookUrl is unconfigured', async () => {
    const nowMs = Date.now();
    const llmModelId = '68ad85a7463006c963799a68';

    getTestInstanceConfig().modelStatusProbe = {
      enabled: true,
      intervalMinutes: 5
    };

    // 即便旧记录包含无效 status，未配置 Webhook 时也应直接写入本轮探测结果而不触发状态校验
    await connectionMongo.connection.collection('model_status_probe_records').insertOne({
      modelId: llmModelId,
      name: 'gpt-5',
      model: 'gpt-5',
      provider: 'OpenAI',
      type: ModelTypeEnum.llm,
      status: 'corrupted-legacy-status',
      attempts: 1.5,
      startedAt: new Date(nowMs - 5 * 60 * 1000),
      requestStartedAt: new Date(nowMs - 5 * 60 * 1000),
      requestEndedAt: new Date(nowMs - 5 * 60 * 1000)
    });

    const findLatestSpy = vi.spyOn(modelStatusProbeRecordService, 'findLatestStatusByModelId');
    vi.spyOn(modelTestModule, 'testModelConnection').mockResolvedValue(undefined);

    const res = await runModelStatusProbe({ teamId: 'test-team' });
    expect(res.skipped).toBe(false);
    expect(res.records).toHaveLength(2);
    expect(res.records.every((r) => r.status === 'green')).toBe(true);
    expect(findLatestSpy).not.toHaveBeenCalled();
    expect(
      await connectionMongo.connection
        .collection('model_status_probe_records')
        .countDocuments({ status: 'green' })
    ).toBe(2);
  });

  it('keeps unknown cross-version probe statuses neutral in timeline/stability and avoids false recovery webhooks', async () => {
    const nowMs = Date.now();
    const llmModelId = '68ad85a7463006c963799a68';

    getTestInstanceConfig().modelStatusProbe = {
      enabled: true,
      intervalMinutes: 5,
      webhookUrl: 'https://example.com/status-hook'
    };

    await connectionMongo.connection.collection('model_status_probe_records').insertOne({
      modelId: llmModelId,
      name: 'gpt-5',
      model: 'gpt-5',
      provider: 'OpenAI',
      type: ModelTypeEnum.llm,
      status: 'blue',
      latencyMs: 120,
      attempts: 1,
      startedAt: new Date(nowMs - 5 * 60 * 1000),
      requestStartedAt: new Date(nowMs - 5 * 60 * 1000),
      requestEndedAt: new Date(nowMs - 5 * 60 * 1000)
    });

    const snapshot = await getModelStatus();
    const llmStatus = snapshot.models.find((item) => item.modelId === llmModelId);
    expect(llmStatus).toMatchObject({
      status: 'unknown',
      stabilityPercent: 0,
      totalChecks: 1
    });
    expect(llmStatus?.latest?.status).toBe('unknown');
    expect(llmStatus?.points).toHaveLength(1);
    expect(llmStatus?.points[0]).toMatchObject({
      status: 'unknown',
      totalChecks: 1,
      failedChecks: 0
    });
    expect(llmStatus?.points[0]?.latencyMs).toBeUndefined();

    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(modelTestModule, 'testModelConnection').mockResolvedValue(undefined);

    const probeRes = await runModelStatusProbe({ teamId: 'test-team' });
    expect(probeRes.skipped).toBe(false);
    expect(probeRes.records.every((r) => r.status === 'green')).toBe(true);
    // 上一条状态为未知跨版本状态（非 red），本次 green 探活不应误发 model_status_recovered 告警
    expect(fetchMock).not.toHaveBeenCalled();

    // 混合样例（1 条 unknown + 1 条 green）：保守 fail-closed 稳定率将未知探测计入分母 -> 50%，失败次数保持 0
    const mixedSnapshot = await getModelStatus();
    const mixedLlmStatus = mixedSnapshot.models.find((item) => item.modelId === llmModelId);
    expect(mixedLlmStatus).toMatchObject({
      status: 'green',
      stabilityPercent: 50,
      totalChecks: 2
    });
    expect(mixedLlmStatus?.points.reduce((sum, p) => sum + p.failedChecks, 0)).toBe(0);
  });

  it('audits webhookToken actions accurately without false positives on identical resubmission or missing empty-string clears', async () => {
    await getSystemInstanceConfigCollection().deleteMany({ domain: 'modelStatusProbe' });
    const audit = {
      userId: '68ad85a7463006c963799001',
      teamId: '68ad85a7463006c963799002',
      tmbId: '68ad85a7463006c963799003'
    };
    const addAuditSpy = vi.spyOn(auditUtil, 'addAuditLog').mockResolvedValue(undefined);
    const resolveTmbSpy = vi
      .spyOn(auditUtil, 'resolvePersistentAdminAuditTmbId')
      .mockResolvedValue(audit.tmbId);
    try {
      // 保存与默认配置完全一致的值 -> 跳过无变化审计
      await updateModelStatusProbeConfig(
        { enabled: false, intervalMinutes: 5, clearWebhookToken: false },
        { audit }
      );
      expect(addAuditSpy).not.toHaveBeenCalled();

      // 首次配置 token
      await updateModelStatusProbeConfig(
        {
          enabled: true,
          intervalMinutes: 10,
          clearWebhookToken: false,
          webhookUrl: 'https://hooks.example.com/probe',
          webhookToken: 'secret-token-v1'
        },
        { audit }
      );
      expect(addAuditSpy).toHaveBeenCalledTimes(1);
      expect(addAuditSpy).toHaveBeenLastCalledWith({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
        params: {
          enabled: true,
          intervalMinutes: 10,
          webhookUrlAction: 'updated',
          webhookTokenAction: 'updated'
        }
      });
      expect(JSON.stringify(addAuditSpy.mock.calls)).not.toContain('secret-token-v1');

      // 原值重复提交 -> 不产生误报审计
      addAuditSpy.mockClear();
      await updateModelStatusProbeConfig(
        {
          enabled: true,
          intervalMinutes: 10,
          clearWebhookToken: false,
          webhookUrl: 'https://hooks.example.com/probe',
          webhookToken: 'secret-token-v1'
        },
        { audit }
      );
      expect(addAuditSpy).not.toHaveBeenCalled();

      // 传入空串清空已存 token -> 必须记录 cleared
      await updateModelStatusProbeConfig(
        {
          enabled: true,
          intervalMinutes: 10,
          clearWebhookToken: false,
          webhookToken: ''
        },
        { audit }
      );
      expect(addAuditSpy).toHaveBeenCalledTimes(1);
      expect(addAuditSpy).toHaveBeenLastCalledWith({
        teamId: SYSTEM_ADMIN_AUDIT_TEAM_ID,
        tmbId: audit.tmbId,
        event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_STATUS_CONFIG,
        params: {
          enabled: true,
          intervalMinutes: 10,
          webhookTokenAction: 'cleared'
        }
      });
    } finally {
      addAuditSpy.mockRestore();
      resolveTmbSpy.mockRestore();
    }
  });
});
