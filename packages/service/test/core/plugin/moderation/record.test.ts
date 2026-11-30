import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { connectionMongo } from '../../../../common/mongo';
import { bridgeDbSessionToClientSession } from '../../../../common/mongo/sessionRun';
import {
  createModerationRecord,
  findModerationRecords,
  recordModerationEvent
} from '../../../../core/plugin/moderation/record/entity';
import { moderationRecordService } from '../../../../core/plugin/moderation/record/service';

describe('moderation record entity wrappers (delegating to moderationRecordService)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createModerationRecord', () => {
    it('creates and persists a moderation record without session', async () => {
      const createSpy = vi.spyOn(moderationRecordService, 'createRecord');

      const record = await createModerationRecord({
        teamId: 'team_1',
        appId: 'app_1',
        stage: ModerationStageEnum.entry,
        targetField: 'query',
        content: 'test text',
        verdict: 'pass',
        keywords: [],
        hits: [],
        actionTaken: ModerationActionEnum.pass,
        duration: 120
      });

      expect(createSpy).toHaveBeenCalledWith({
        data: expect.objectContaining({
          teamId: 'team_1',
          appId: 'app_1',
          stage: ModerationStageEnum.entry,
          content: 'test text',
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass
        }),
        tx: undefined
      });
      expect(record._id).toMatch(/^[0-9a-f]{24}$/);
      expect(record.teamId).toBe('team_1');
      expect(record.createTime).toBeInstanceOf(Date);
    });

    it('bridges legacy ClientSession to main DbSession and preserves direct DbSession', async () => {
      const createSpy = vi.spyOn(moderationRecordService, 'createRecord');
      const clientSession = await connectionMongo.startSession();
      try {
        await clientSession.withTransaction(async () => {
          const created = await createModerationRecord(
            {
              teamId: 'team_session',
              stage: ModerationStageEnum.entry,
              content: 'client session text',
              verdict: 'pass',
              keywords: [],
              hits: [],
              actionTaken: ModerationActionEnum.pass
            },
            clientSession
          );

          expect(created.teamId).toBe('team_session');
          const forwardedTx = createSpy.mock.calls[0]?.[0]?.tx;
          expect(forwardedTx).toBeDefined();
          expect(forwardedTx?.dialect).toBe('mongo');
          expect(forwardedTx?.datasource).toBe('main');
        });
      } finally {
        await clientSession.endSession();
      }

      const directTx = createManagedDbSession({
        dialect: 'mongo',
        datasource: 'main',
        nativeTx: {}
      }).session;
      const mockRecord = {
        _id: createEntityId(),
        teamId: 'team_tx',
        stage: ModerationStageEnum.output,
        content: 'direct db session text',
        verdict: 'pass' as const,
        keywords: [],
        hits: [],
        actionTaken: ModerationActionEnum.pass,
        createTime: new Date()
      };
      createSpy.mockResolvedValueOnce(mockRecord);

      const result = await createModerationRecord(
        {
          teamId: 'team_tx',
          stage: ModerationStageEnum.output,
          content: 'direct db session text',
          verdict: 'pass',
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass
        },
        directTx
      );

      expect(result).toBe(mockRecord);
      expect(createSpy).toHaveBeenLastCalledWith({
        data: expect.objectContaining({ teamId: 'team_tx' }),
        tx: directTx
      });
    });
  });

  describe('recordModerationEvent (silent async persistence)', () => {
    it('delegates to moderationRecordService.recordEventSilently and persists without throwing', async () => {
      const silentSpy = vi.spyOn(moderationRecordService, 'recordEventSilently');

      await expect(
        recordModerationEvent({
          stage: ModerationStageEnum.entry,
          content: 'text',
          verdict: 'pass',
          keywords: [],
          hits: [],
          actionTaken: ModerationActionEnum.pass
        })
      ).resolves.toBeUndefined();

      expect(silentSpy).toHaveBeenCalledTimes(1);
      const { total, list } = await findModerationRecords({ stage: ModerationStageEnum.entry });
      expect(total).toBe(1);
      expect(list[0]?.content).toBe('text');
    });

    it('swallows persistence and session-bridging errors silently without throwing to caller', async () => {
      vi.spyOn(moderationRecordService, 'createRecord').mockRejectedValueOnce(
        new Error('MongoDB network connection lost')
      );

      await expect(
        recordModerationEvent({
          stage: ModerationStageEnum.output,
          content: 'sensitive text',
          verdict: 'block',
          keywords: ['bad'],
          hits: [],
          actionTaken: ModerationActionEnum.block
        })
      ).resolves.toBeUndefined();

      // 从 log 数据源 DbSession 解包出旧 ClientSession 传给静默与严格两个入口：
      // 静默入口必须在错误边界内吞错并记录日志，严格入口则保持 fail-fast 拒绝。
      const clientSession = await connectionMongo.startSession();
      try {
        const logDbSession = createManagedDbSession({
          dialect: 'mongo',
          datasource: 'log',
          nativeTx: clientSession
        }).session;
        const bridgedClientSession = bridgeDbSessionToClientSession(logDbSession, 'log');

        await expect(
          recordModerationEvent(
            {
              teamId: 'team_log_session_silent',
              stage: ModerationStageEnum.output,
              content: 'log session silent text',
              verdict: 'block',
              keywords: [],
              hits: [],
              actionTaken: ModerationActionEnum.block
            },
            bridgedClientSession
          )
        ).resolves.toBeUndefined();

        expect(await findModerationRecords({ teamId: 'team_log_session_silent' })).toMatchObject({
          total: 0,
          list: []
        });

        await expect(
          createModerationRecord(
            {
              teamId: 'team_log_session_strict',
              stage: ModerationStageEnum.output,
              content: 'log session strict text',
              verdict: 'block',
              keywords: [],
              hits: [],
              actionTaken: ModerationActionEnum.block
            },
            bridgedClientSession
          )
        ).rejects.toThrow(DbConfigurationError);
      } finally {
        await clientSession.endSession();
      }
    });
  });

  describe('findModerationRecords', () => {
    it('queries and paginates persisted records with filters and bridges optional session', async () => {
      await createModerationRecord({
        teamId: 'team_1',
        stage: ModerationStageEnum.entry,
        verdict: 'block',
        actionTaken: ModerationActionEnum.block,
        content: 'bad content',
        keywords: ['bad'],
        hits: []
      });
      await createModerationRecord({
        teamId: 'team_2',
        stage: ModerationStageEnum.output,
        verdict: 'pass',
        actionTaken: ModerationActionEnum.pass,
        content: 'good content',
        keywords: [],
        hits: []
      });

      const result = await findModerationRecords({
        teamId: 'team_1',
        stage: ModerationStageEnum.entry,
        verdict: 'block',
        offset: 0,
        limit: 10
      });

      expect(result.total).toBe(1);
      expect(result.list).toHaveLength(1);
      expect(result.list[0]?.verdict).toBe('block');
      expect(result.list[0]?.content).toBe('bad content');

      const findSpy = vi.spyOn(moderationRecordService, 'findRecords');
      const clientSession = await connectionMongo.startSession();
      try {
        await clientSession.withTransaction(async () => {
          const inTxRes = await findModerationRecords({
            teamId: 'team_1',
            session: clientSession
          });
          expect(inTxRes.total).toBe(1);
          expect(findSpy.mock.calls[0]?.[0]?.tx?.dialect).toBe('mongo');
        });
      } finally {
        await clientSession.endSession();
      }
    });
  });
});
