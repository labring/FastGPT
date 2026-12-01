import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  CreateLLMRequestRecordWriteSchema,
  type LLMRequestRecordDTO,
  type LLMRequestRecordRepository
} from '@fastgpt/dal/db/repos/llmRequestRecord/repo.type';
import {
  LLMRequestRecordService,
  type LLMRequestRecordLogger
} from '@fastgpt/service/core/ai/record/service';

const createTestLogSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'log',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const create = vi.fn<LLMRequestRecordRepository['create']>(async ({ data }) => {
    CreateLLMRequestRecordWriteSchema.parse(data);
  });
  const findByTeamAndRequestId = vi.fn<LLMRequestRecordRepository['findByTeamAndRequestId']>(
    async () => null
  );
  const findByTeamAndRequestIds = vi.fn<LLMRequestRecordRepository['findByTeamAndRequestIds']>(
    async () => []
  );

  const repo: LLMRequestRecordRepository = {
    create,
    findByTeamAndRequestId,
    findByTeamAndRequestIds
  };

  return {
    repo,
    create,
    findByTeamAndRequestId,
    findByTeamAndRequestIds
  };
};

const createMockLogger = (): LLMRequestRecordLogger & { error: ReturnType<typeof vi.fn> } => ({
  error: vi.fn()
});

describe('LLMRequestRecordService (DI unit tests)', () => {
  it('forwards create payload and optional tx in saveRecord', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const tx = createTestLogSession();
    const teamId = createEntityId();
    const expiredTime = new Date(Date.now() + 24 * 3600_000);
    const service = new LLMRequestRecordService({
      llmRequestRecordRepo: mocks.repo,
      logger
    });

    const data = {
      teamId,
      requestId: 'req_unit_1',
      body: { model: 'gpt-5' },
      response: { answerText: 'ok' },
      expiredTime
    };

    await expect(
      service.saveRecord({ requestId: data.requestId, prepareData: () => data, tx })
    ).resolves.toBeUndefined();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ data, tx });
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('degrades silently on preparation, validation, or ordinary persistence errors and rethrows DbTransactionOutcomeUnknownError', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const service = new LLMRequestRecordService({
      llmRequestRecordRepo: mocks.repo,
      logger
    });
    const teamId = createEntityId();
    const expiredTime = new Date(Date.now() + 24 * 3600_000);

    // 1. 快照准备阶段抛错（如循环引用清洗或配置读取异常）静默降级并打 error 日志，不触发仓储写入
    const prepareError = new RangeError('Maximum call stack size exceeded');
    await expect(
      service.saveRecord({
        requestId: 'req_prepare_err',
        prepareData: () => {
          throw prepareError;
        }
      })
    ).resolves.toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed to save LLM request record', {
      requestId: 'req_prepare_err',
      error: prepareError
    });

    // 2. 常规数据库异常静默降级并打 error 日志
    logger.error.mockClear();
    const dbError = new Error('MongoDB log pool timeout');
    mocks.create.mockRejectedValueOnce(dbError);
    await expect(
      service.saveRecord({
        requestId: 'req_err',
        prepareData: () => ({
          teamId,
          requestId: 'req_err',
          body: {},
          response: {},
          expiredTime
        })
      })
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed to save LLM request record', {
      requestId: 'req_err',
      error: dbError
    });

    // 3. 非法入参触发 WriteSchema 校验异常同样静默降级
    logger.error.mockClear();
    await expect(
      service.saveRecord({
        requestId: 'req_invalid_team',
        prepareData: () => ({
          teamId: 'invalid-team-id',
          requestId: 'req_invalid_team',
          body: {},
          response: {},
          expiredTime
        })
      })
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[0]).toBe('Failed to save LLM request record');
    expect(logger.error.mock.calls[0]?.[1]).toMatchObject({
      requestId: 'req_invalid_team'
    });

    // 4. DbTransactionOutcomeUnknownError 必须记录日志后继续向上抛出
    logger.error.mockClear();
    const outcomeUnknown = new DbTransactionOutcomeUnknownError();
    mocks.create.mockRejectedValueOnce(outcomeUnknown);
    await expect(
      service.saveRecord({
        requestId: 'req_outcome_unknown',
        prepareData: () => ({
          teamId,
          requestId: 'req_outcome_unknown',
          body: {},
          response: {},
          expiredTime
        })
      })
    ).rejects.toBe(outcomeUnknown);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('Failed to save LLM request record', {
      requestId: 'req_outcome_unknown',
      error: outcomeUnknown
    });
  });

  it('forwards getRecord and getRecords parameters including tx and useReadReplica', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const tx = createTestLogSession();
    const teamId = createEntityId();
    const sampleRecord: LLMRequestRecordDTO = {
      _id: createEntityId(),
      teamId,
      requestId: 'req_lookup',
      body: { model: 'gpt-5' },
      response: { answerText: 'hi' },
      expiredTime: new Date(Date.now() + 24 * 3600_000)
    };

    mocks.findByTeamAndRequestId.mockResolvedValueOnce(sampleRecord);
    mocks.findByTeamAndRequestIds.mockResolvedValueOnce([sampleRecord]);

    const service = new LLMRequestRecordService({
      llmRequestRecordRepo: mocks.repo,
      logger
    });

    await expect(
      service.getRecord({
        requestId: 'req_lookup',
        teamId,
        tx,
        useReadReplica: true
      })
    ).resolves.toEqual(sampleRecord);
    expect(mocks.findByTeamAndRequestId).toHaveBeenCalledExactlyOnceWith({
      teamId,
      requestId: 'req_lookup',
      tx,
      useReadReplica: true
    });

    await expect(
      service.getRecords({
        requestIds: ['req_lookup'],
        teamId,
        tx,
        useReadReplica: true
      })
    ).resolves.toEqual([sampleRecord]);
    expect(mocks.findByTeamAndRequestIds).toHaveBeenCalledExactlyOnceWith({
      teamId,
      requestIds: ['req_lookup'],
      tx,
      useReadReplica: true
    });

    await service.getRecord({ requestId: 'req_default', teamId });
    expect(mocks.findByTeamAndRequestId).toHaveBeenLastCalledWith({
      teamId,
      requestId: 'req_default',
      tx: undefined,
      useReadReplica: undefined
    });
  });
});
