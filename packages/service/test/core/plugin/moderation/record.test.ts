import { afterEach, describe, expect, it, vi } from 'vitest';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import {
  DefaultSystemModerationPolicy,
  NodeModerationRecordSchema,
  SystemModerationPolicySchema
} from '@fastgpt/global/core/plugin/moderation/type';
import { GetModerationRecordsBodySchema } from '@fastgpt/global/openapi/core/plugin/admin/moderation/api';
import {
  ModerationRecordService,
  moderationRecordService
} from '../../../../core/plugin/moderation/record/service';

describe('moderationRecordService (MongoDB integration)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createRecord', () => {
    it('creates and persists a moderation record without tx', async () => {
      const record = await moderationRecordService.createRecord({
        data: {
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
        }
      });

      expect(record._id).toMatch(/^[0-9a-f]{24}$/);
      expect(record.teamId).toBe('team_1');
      expect(record.createTime).toBeInstanceOf(Date);
    });

    it('commits within runInTransaction, rolls back on error, and rejects wrong-datasource DbSession', async () => {
      const committed = await runInTransaction(async (tx) => {
        const created = await moderationRecordService.createRecord({
          data: {
            teamId: 'team_tx_commit',
            stage: ModerationStageEnum.entry,
            content: 'tx committed text',
            verdict: 'pass',
            keywords: [],
            hits: [],
            actionTaken: ModerationActionEnum.pass
          },
          tx
        });
        expect(created.teamId).toBe('team_tx_commit');
        return created;
      });

      const queried = await moderationRecordService.findRecords({ teamId: 'team_tx_commit' });
      expect(queried.total).toBe(1);
      expect(queried.list[0]?._id).toBe(committed._id);

      await expect(
        runInTransaction(async (tx) => {
          await moderationRecordService.createRecord({
            data: {
              teamId: 'team_tx_abort',
              stage: ModerationStageEnum.output,
              content: 'tx aborted text',
              verdict: 'block',
              keywords: [],
              hits: [],
              actionTaken: ModerationActionEnum.block
            },
            tx
          });
          throw new Error('simulated rollback');
        })
      ).rejects.toThrow('simulated rollback');

      expect(await moderationRecordService.findRecords({ teamId: 'team_tx_abort' })).toEqual({
        total: 0,
        list: []
      });

      await runInTransaction(
        async (logTx) => {
          let strictErr: unknown;
          try {
            await moderationRecordService.createRecord({
              data: {
                teamId: 'team_log_session_strict',
                stage: ModerationStageEnum.output,
                content: 'log session strict text',
                verdict: 'block',
                keywords: [],
                hits: [],
                actionTaken: ModerationActionEnum.block
              },
              tx: logTx
            });
          } catch (error) {
            strictErr = error;
          }

          expect(strictErr).toBeInstanceOf(DbConfigurationError);
          expect((strictErr as Error).message).toMatch(/DbSession datasource mismatch/);
        },
        { datasource: 'log' }
      );

      expect(
        await moderationRecordService.findRecords({ teamId: 'team_log_session_strict' })
      ).toEqual({
        total: 0,
        list: []
      });
    });
  });

  describe('recordEventSilently', () => {
    it('persists records silently without throwing', async () => {
      await expect(
        moderationRecordService.recordEventSilently({
          data: {
            stage: ModerationStageEnum.entry,
            content: 'text',
            verdict: 'pass',
            keywords: [],
            hits: [],
            actionTaken: ModerationActionEnum.pass
          }
        })
      ).resolves.toBeUndefined();

      const { total, list } = await moderationRecordService.findRecords({
        stage: ModerationStageEnum.entry
      });
      expect(total).toBe(1);
      expect(list[0]?.content).toBe('text');
    });

    it('swallows non-transactional persistence errors silently while rethrowing transactional/wrong-datasource tx errors fail-closed', async () => {
      vi.spyOn(moderationRecordService, 'createRecord').mockRejectedValueOnce(
        new Error('MongoDB network connection lost')
      );

      await expect(
        moderationRecordService.recordEventSilently({
          data: {
            stage: ModerationStageEnum.output,
            content: 'sensitive text',
            verdict: 'block',
            keywords: ['bad'],
            hits: [],
            actionTaken: ModerationActionEnum.block
          }
        })
      ).resolves.toBeUndefined();

      const loggerError = vi.fn();
      const serviceWithSpyLogger = new ModerationRecordService({
        logger: { error: loggerError }
      });

      await expect(
        runInTransaction(
          async (logTx) => {
            await serviceWithSpyLogger.recordEventSilently({
              data: {
                teamId: 'team_log_session_silent',
                stage: ModerationStageEnum.output,
                content: 'log session silent text',
                verdict: 'block',
                keywords: [],
                hits: [],
                actionTaken: ModerationActionEnum.block
              },
              tx: logTx
            });
          },
          { datasource: 'log' }
        )
      ).rejects.toThrow(DbConfigurationError);

      expect(loggerError).toHaveBeenCalledTimes(1);
      const loggedError = loggerError.mock.calls[0]?.[1]?.error;
      expect(loggedError).toBeInstanceOf(DbConfigurationError);
      expect((loggedError as Error).message).toMatch(/DbSession datasource mismatch/);

      expect(
        await moderationRecordService.findRecords({ teamId: 'team_log_session_silent' })
      ).toMatchObject({
        total: 0,
        list: []
      });
    });
  });

  describe('findRecords', () => {
    it('queries and paginates persisted records with filters and active tx', async () => {
      await moderationRecordService.createRecord({
        data: {
          teamId: 'team_1',
          stage: ModerationStageEnum.entry,
          verdict: 'block',
          actionTaken: ModerationActionEnum.block,
          content: 'bad content',
          keywords: ['bad'],
          hits: []
        }
      });
      await moderationRecordService.createRecord({
        data: {
          teamId: 'team_2',
          stage: ModerationStageEnum.output,
          verdict: 'pass',
          actionTaken: ModerationActionEnum.pass,
          content: 'good content',
          keywords: [],
          hits: []
        }
      });

      const result = await moderationRecordService.findRecords({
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

      await runInTransaction(async (tx) => {
        const inTxRes = await moderationRecordService.findRecords({
          teamId: 'team_1',
          tx
        });
        expect(inTxRes.total).toBe(1);
      });
    });
  });

  describe('moderation enum fallback & strict write contracts', () => {
    it('degrades unknown list filters to unfiltered while rejecting invalid policy actions', () => {
      expect(
        GetModerationRecordsBodySchema.parse({
          stage: 'legacy_stage',
          verdict: 'legacy_verdict',
          offset: 0,
          pageSize: 10
        })
      ).toEqual({ stage: undefined, verdict: undefined, offset: 0, pageSize: 10 });

      expect(
        GetModerationRecordsBodySchema.parse({ stage: ModerationStageEnum.entry, verdict: 'block' })
      ).toMatchObject({ stage: ModerationStageEnum.entry, verdict: 'block' });

      expect(
        NodeModerationRecordSchema.parse({
          stage: 'legacy_stage',
          verdict: 'legacy_verdict',
          actionTaken: 'legacy_action',
          content: 'preserved content'
        })
      ).toEqual({
        stage: UNKNOWN_ENUM_VALUE,
        verdict: UNKNOWN_ENUM_VALUE,
        actionTaken: UNKNOWN_ENUM_VALUE,
        content: 'preserved content'
      });

      expect(
        SystemModerationPolicySchema.safeParse({
          ...DefaultSystemModerationPolicy,
          strategy: { ...DefaultSystemModerationPolicy.strategy, suspectedRiskAction: 'invalid' }
        }).success
      ).toBe(false);
      expect(
        SystemModerationPolicySchema.safeParse({
          ...DefaultSystemModerationPolicy,
          strategy: { ...DefaultSystemModerationPolicy.strategy, serviceExceptionAction: 'invalid' }
        }).success
      ).toBe(false);
    });
  });
});
