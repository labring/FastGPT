import { describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbTransactionOutcomeUnknownError } from '@fastgpt/dal/db/errors';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import type {
  ModerationRecordDomainDTO,
  ModerationRecordRepository
} from '@fastgpt/dal/db/repos/moderationRecord/repo.type';
import {
  ModerationRecordService,
  type ModerationRecordLogger
} from '@fastgpt/service/core/plugin/moderation/record/service';

const createTestDbSession = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockRepo = () => {
  const findById = vi.fn<ModerationRecordRepository['findById']>(async () => null);
  const create = vi.fn<ModerationRecordRepository['create']>(
    async ({ data }): Promise<ModerationRecordDomainDTO> => ({
      _id: data._id ?? createEntityId(),
      teamId: data.teamId,
      tmbId: data.tmbId,
      appId: data.appId,
      chatId: data.chatId,
      responseChatItemId: data.responseChatItemId,
      requestId: data.requestId,
      stage: data.stage,
      nodeId: data.nodeId,
      nodeName: data.nodeName,
      targetField: data.targetField,
      content: data.content,
      pluginId: data.pluginId,
      provider: data.provider,
      verdict: data.verdict,
      keywords: data.keywords ?? [],
      hits: data.hits ?? [],
      errorMessage: data.errorMessage,
      actionTaken: data.actionTaken,
      duration: data.duration,
      createTime: data.createTime ?? new Date()
    })
  );
  const findPage = vi.fn<ModerationRecordRepository['findPage']>(async () => ({
    total: 0,
    list: []
  }));

  const repo: ModerationRecordRepository = {
    findById,
    create,
    findPage
  };

  return { repo, findById, create, findPage };
};

const createMockLogger = (): ModerationRecordLogger & { error: ReturnType<typeof vi.fn> } => ({
  error: vi.fn()
});

describe('ModerationRecordService (DI unit tests)', () => {
  it('creates moderation records using injected clock default or explicit createTime and forwards tx', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fixedNow = new Date('2026-11-30T12:00:00.000Z');
    const explicitTime = new Date('2026-11-30T08:00:00.000Z');
    const fakeTx = createTestDbSession();

    const service = new ModerationRecordService({
      moderationRecordRepo: mocks.repo,
      now: () => fixedNow,
      logger
    });

    const created = await service.createRecord({
      data: {
        teamId: 'team-1',
        appId: 'app-1',
        stage: ModerationStageEnum.entry,
        targetField: 'userInput',
        content: 'hello world',
        pluginId: 'keyword-mod',
        provider: 'local',
        verdict: 'pass',
        keywords: [],
        hits: [],
        actionTaken: ModerationActionEnum.pass,
        duration: 12
      },
      tx: fakeTx
    });

    expect(created.createTime).toEqual(fixedNow);
    expect(mocks.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        teamId: 'team-1',
        appId: 'app-1',
        stage: ModerationStageEnum.entry,
        content: 'hello world',
        verdict: 'pass',
        actionTaken: ModerationActionEnum.pass,
        createTime: fixedNow
      }),
      tx: fakeTx
    });

    const explicitRecord = await service.createRecord({
      data: {
        stage: ModerationStageEnum.output,
        content: 'explicit time content',
        verdict: 'block',
        actionTaken: ModerationActionEnum.block,
        createTime: explicitTime
      }
    });

    expect(explicitRecord.createTime).toEqual(explicitTime);
    expect(mocks.create).toHaveBeenLastCalledWith({
      data: expect.objectContaining({
        stage: ModerationStageEnum.output,
        createTime: explicitTime
      }),
      tx: undefined
    });
  });

  it('persists silently and swallows repository errors while logging structured context', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fakeTx = createTestDbSession();
    const service = new ModerationRecordService({
      moderationRecordRepo: mocks.repo,
      now: () => new Date('2026-11-30T12:00:00.000Z'),
      logger
    });

    await expect(
      service.recordEventSilently({
        data: {
          stage: ModerationStageEnum.modelInput,
          targetField: 'systemPrompt',
          pluginId: 'baidu-moderation',
          content: 'normal prompt',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        },
        tx: fakeTx
      })
    ).resolves.toBeUndefined();

    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    const dbError = new Error('MongoDB network connection lost');
    mocks.create.mockRejectedValueOnce(dbError);

    await expect(
      service.recordEventSilently({
        data: {
          stage: ModerationStageEnum.output,
          targetField: 'answerText',
          pluginId: 'aliyun-moderation',
          content: 'sensitive text',
          verdict: 'block',
          keywords: ['bad'],
          hits: [{ label: 'porn', keywords: ['bad'] }],
          actionTaken: ModerationActionEnum.block
        }
      })
    ).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to asynchronously persist moderation record',
      {
        error: dbError,
        stage: ModerationStageEnum.output,
        targetField: 'answerText',
        pluginId: 'aliyun-moderation'
      }
    );

    // 事务内写入失败（tx !== undefined）与事务提交结果未知异常绝不能静默吞掉
    const txError = new Error('transient tx abort');
    mocks.create.mockRejectedValueOnce(txError);
    await expect(
      service.recordEventSilently({
        data: {
          stage: ModerationStageEnum.entry,
          content: 'tx write',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        },
        tx: fakeTx
      })
    ).rejects.toThrow(txError);

    const outcomeUnknown = new DbTransactionOutcomeUnknownError(
      new Error('network drop on commit')
    );
    mocks.create.mockRejectedValueOnce(outcomeUnknown);
    await expect(
      service.recordEventSilently({
        data: {
          stage: ModerationStageEnum.output,
          content: 'commit unknown',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        }
      })
    ).rejects.toThrow(DbTransactionOutcomeUnknownError);
  });

  it('forwards filters, pagination, tx, and useReadReplica to findPage', async () => {
    const mocks = createMockRepo();
    const logger = createMockLogger();
    const fakeTx = createTestDbSession();
    const startTime = new Date('2026-11-29T00:00:00.000Z');
    const endTime = new Date('2026-11-30T23:59:59.999Z');

    const sampleDto: ModerationRecordDomainDTO = {
      _id: createEntityId(),
      teamId: 'team-1',
      appId: 'app-1',
      stage: ModerationStageEnum.entry,
      content: 'blocked text',
      verdict: 'block',
      keywords: ['bad'],
      hits: [{ label: 'politics', keywords: ['bad'] }],
      actionTaken: ModerationActionEnum.block,
      createTime: new Date('2026-11-30T10:00:00.000Z')
    };
    mocks.findPage.mockResolvedValueOnce({
      total: 1,
      list: [sampleDto]
    });

    const service = new ModerationRecordService({
      moderationRecordRepo: mocks.repo,
      logger
    });

    const res = await service.findRecords({
      teamId: 'team-1',
      appId: 'app-1',
      stage: ModerationStageEnum.entry,
      verdict: 'block',
      actionTaken: ModerationActionEnum.block,
      startTime,
      endTime,
      offset: 10,
      limit: 50,
      tx: fakeTx,
      useReadReplica: true
    });

    expect(res).toEqual({
      total: 1,
      list: [sampleDto]
    });
    expect(mocks.findPage).toHaveBeenCalledWith({
      filter: {
        teamId: 'team-1',
        appId: 'app-1',
        stage: ModerationStageEnum.entry,
        verdict: 'block',
        actionTaken: ModerationActionEnum.block,
        startTime,
        endTime
      },
      offset: 10,
      limit: 50,
      tx: fakeTx,
      useReadReplica: true
    });

    await service.findRecords();
    expect(mocks.findPage).toHaveBeenLastCalledWith({
      filter: {
        teamId: undefined,
        appId: undefined,
        stage: undefined,
        verdict: undefined,
        actionTaken: undefined,
        startTime: undefined,
        endTime: undefined
      },
      offset: undefined,
      limit: undefined,
      tx: undefined,
      useReadReplica: undefined
    });
  });
});
