import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { defineRepoToken } from '@fastgpt/dal/db/container';
import { DbConfigurationError, DbError } from '@fastgpt/dal/db/errors';
import { AgentSkillRepoToken } from '@fastgpt/dal/db/repos/agentSkill/repo';
import { AgentSkillsVersionRepoToken } from '@fastgpt/dal/db/repos/agentSkillsVersion/repo';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { DatasetCollectionRepoToken } from '@fastgpt/dal/db/repos/datasetCollection/repo';
import { ImageRepoToken } from '@fastgpt/dal/db/repos/image/repo';
import { ResourcePermissionRepoToken } from '@fastgpt/dal/db/repos/resourcePermission/repo';
import { S3TtlRepoToken } from '@fastgpt/dal/db/repos/s3Ttl/repo';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { runInTransaction } from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import {
  clearMemberModelsCache,
  MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS,
  MemberModelsCacheDeleteBudgetError
} from '@fastgpt/service/support/permission/model/cache';
import { getDataId, verification } from '@fastgpt/service/support/tmpData/verification';
import { PuzzleCaptchaService } from '@fastgpt/service/support/user/account/captcha/service';
import { consumeLoginVerification } from '@fastgpt/service/support/user/account/login/verification/service';
import { updatePassword } from '@fastgpt/service/support/user/account/password/service';
import * as plusRequest from '@fastgpt/service/thirdProvider/fastgptPro/plusRequest';
import * as accountVerificationRateLimit from '@fastgpt/service/common/rateLimit/interface/accountVerification';
import * as userLock from '@fastgpt/service/support/user/lock';
import * as systemConstants from '@fastgpt/service/common/system/constants';

type SeededTmpData = {
  dataId: string;
  data: unknown;
};

type CapturedOceanBaseQuery = {
  sql: string;
  parameters: readonly unknown[];
};

const mongoOnlyTestRepoToken = defineRepoToken('TestMongoOnlyRepo', { mongo: () => ({}) });

const configureMixedRuntime = ({
  onOceanBaseQuery = () => undefined,
  seededDataByHash = new Map<string, SeededTmpData>()
}: {
  onOceanBaseQuery?: (sql: string) => void;
  seededDataByHash?: ReadonlyMap<string, SeededTmpData>;
} = {}) => {
  const obQueries: string[] = [];
  const obExecutedQueries: CapturedOceanBaseQuery[] = [];
  const obTxOptions: Array<Record<string, unknown>> = [];
  const mongoTxEvents: string[] = [];
  const id = createEntityId();
  const futureExpireAt = new Date(Date.now() + 300_000);

  const { db } = createMockOceanBaseKysely((q) => {
    obQueries.push(q.sql);
    obExecutedQueries.push({ sql: q.sql, parameters: q.parameters });
    onOceanBaseQuery(q.sql);
    if (q.sql.startsWith('select ')) {
      const hashParam = q.parameters[0];
      const rawDataIdParam = q.parameters[1];
      const seeded = typeof hashParam === 'string' ? seededDataByHash.get(hashParam) : undefined;
      if (
        seeded === undefined ||
        !Buffer.isBuffer(rawDataIdParam) ||
        !rawDataIdParam.equals(Buffer.from(seeded.dataId, 'utf8'))
      ) {
        return { rows: [] };
      }
      return {
        rows: [
          {
            _id: id,
            data_id: Buffer.from(seeded.dataId, 'utf8'),
            data: JSON.stringify(seeded.data),
            data_is_null: 0,
            expire_at: futureExpireAt
          }
        ]
      };
    }
    if (q.sql.startsWith('delete from `tmp_datas`')) {
      return { rows: [], numAffectedRows: 1n };
    }
    if (q.sql.startsWith('insert into `tmp_datas`') || q.sql.startsWith('update `tmp_datas`')) {
      return { rows: [], numAffectedRows: 1n };
    }
    return { rows: [] };
  });

  configureDbRuntime({
    dialect: 'oceanbase',
    mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
    oceanBaseExecutorResolver: () => db,
    transactionRunner: async ({ execute, timeoutScope, readConsistency, writeDurability }) => {
      if (timeoutScope === 'commit') {
        throw new DbConfigurationError('timeoutScope "commit" is not supported on oceanbase');
      }
      obTxOptions.push({ timeoutScope, readConsistency, writeDurability });
      return execute(db);
    },
    fallbackMongo: {
      mainWriteUrl: 'mongodb://127.0.0.1:27017/fastgpt',
      transactionRunner: async ({ execute }) => {
        mongoTxEvents.push('begin');
        const result = await execute({ id: () => 'mock-session' });
        mongoTxEvents.push('commit');
        return result;
      }
    }
  });

  return { obQueries, obExecutedQueries, obTxOptions, mongoTxEvents };
};

describe('OB-1 mixed-mode transaction routing & cache invalidation regressions', () => {
  beforeEach(async () => {
    await closeDbRuntime();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
  });

  it('routes verification.consumeInTransaction with empty callback to OceanBase without commit timeoutScope', async () => {
    const key = 'login-captcha-key';
    const dataId = getDataId({ scene: 'login', type: 'captcha', key });
    const expectedHash = hashStr(dataId);
    const { obQueries, obExecutedQueries, obTxOptions, mongoTxEvents } = configureMixedRuntime({
      seededDataByHash: new Map([[expectedHash, { dataId, data: { code: '123456' } }]])
    });

    const res = await verification.consumeInTransaction(
      {
        scene: 'login',
        type: 'captcha',
        key,
        match: { code: '123456' }
      },
      async () => 'consumed'
    );

    expect(res).toBe('consumed');
    expect(obTxOptions).toHaveLength(1);
    expect(obTxOptions[0]?.timeoutScope).toBeUndefined();
    expect(mongoTxEvents).toHaveLength(0);
    const selectQuery = obExecutedQueries.find(
      (q) => q.sql.startsWith('select ') && q.sql.includes('from `tmp_datas`')
    );
    expect(selectQuery?.sql).toContain('`data_id_hash` = ?');
    expect(selectQuery?.sql).toContain('`data_id` = ?');
    expect(selectQuery?.parameters[0]).toBe(expectedHash);
    expect(Buffer.isBuffer(selectQuery?.parameters[1])).toBe(true);
    expect((selectQuery?.parameters[1] as Buffer).equals(Buffer.from(dataId, 'utf8'))).toBe(true);
    expect(obQueries.some((q) => q.startsWith('delete from `tmp_datas`'))).toBe(true);
    expect(dataId).toContain('verification:v1:login:captcha:');
  });

  it('fails closed before callback when verification.consumeInTransaction declares Mongo-only repos in mixed mode', async () => {
    const { obQueries, mongoTxEvents } = configureMixedRuntime();
    const handler = vi.fn(async () => 'should-not-run');

    await expect(
      verification.consumeInTransaction(
        {
          scene: 'login',
          type: 'password',
          key: 'user@example.com',
          match: { preLoginCode: '123456' }
        },
        handler,
        { repos: [mongoOnlyTestRepoToken] }
      )
    ).rejects.toBeInstanceOf(DbConfigurationError);

    expect(handler).not.toHaveBeenCalled();
    expect(obQueries).toHaveLength(0);
    expect(mongoTxEvents).toHaveLength(0);
  });

  it('fails closed before entering transaction or callback in consumeLoginVerification under mixed mode', async () => {
    const { obQueries, obTxOptions, mongoTxEvents } = configureMixedRuntime();
    vi.spyOn(systemConstants, 'FastGPTProUrl', 'get').mockReturnValue('http://127.0.0.1:3001/api');
    vi.spyOn(plusRequest, 'GET').mockResolvedValue({ enabled: true });
    vi.spyOn(
      accountVerificationRateLimit,
      'assertCodeVerificationConsumeRateLimit'
    ).mockResolvedValue(undefined);
    vi.spyOn(userLock, 'withUserLock').mockImplementation(async (_userId, fn) =>
      fn({ signal: new AbortController().signal, assertValid: () => undefined })
    );
    const challengeId = createEntityId();
    vi.spyOn(verification, 'get').mockResolvedValue({
      userId: challengeId,
      username: 'user@example.com',
      method: 'code',
      channel: 'email',
      target: 'user@example.com',
      language: 'zh-CN'
    });
    const handler = vi.fn(async () => 'should-not-run');

    await expect(
      consumeLoginVerification(
        { challenge: 'challenge-token', code: '123456', repos: [mongoOnlyTestRepoToken] },
        handler
      )
    ).rejects.toBeInstanceOf(DbConfigurationError);

    expect(handler).not.toHaveBeenCalled();
    expect(obTxOptions).toHaveLength(0);
    expect(mongoTxEvents).toHaveLength(0);
    expect(obQueries).toHaveLength(0);
  });

  it('allows PuzzleCaptchaService.verify to issue proof on OceanBase without commit timeoutScope', async () => {
    const { obTxOptions } = configureMixedRuntime();
    const service = new PuzzleCaptchaService({
      now: () => 10_000,
      randomToken: () => 'proof-token',
      assertConsumeFrequency: async () => undefined,
      materials: {
        ...verification,
        get: vi.fn(async () => ({
          scopeKey: 'alice',
          angle: 90,
          createdAt: 8_000,
          attempts: 0
        })) as typeof verification.get,
        deleteIfMatch: async () => ({ deletedCount: 1 }),
        upsert: async () => ({
          _id: createEntityId(),
          dataId: 'verification:v1:login:captcha:alice',
          data: { code: 'proof-token' },
          expireAt: new Date(Date.now() + 60_000)
        })
      },
      claimAttempt: async () => ({
        scopeKey: 'alice',
        angle: 90,
        createdAt: 8_000,
        attempts: 1
      })
    });

    const result = await service.verify({
      purpose: 'login',
      challengeId: 'challenge-1',
      angle: 90,
      track: [0, 22, 46, 70, 90].map((x, i) => ({ x, y: i % 2, t: i * 180 }))
    });

    expect(result).toEqual({ status: 'passed', captcha: 'proof-token' });
    expect(obTxOptions).toHaveLength(1);
    expect(obTxOptions[0]?.timeoutScope).toBeUndefined();
  });

  it('defers clearMemberModelsCache to afterCommit on Mongo transactions in mixed mode, skips on rollback, and deletes in-tx on same-dialect OceanBase', async () => {
    const teamId = createEntityId();
    const events: string[] = [];
    configureMixedRuntime({
      onOceanBaseQuery: (sqlText) => {
        if (sqlText.startsWith('delete from `tmp_datas`')) {
          events.push('cache-deleted');
        }
      }
    });

    // 专用 Mongo-only 测试仓储；跨方言事务中缓存失效必须延后到 commit 之后执行。
    await runInTransaction(
      async (tx) => {
        events.push('mongo-write');
        await clearMemberModelsCache({ teamId, tx });
        events.push('before-commit');
      },
      { repos: [mongoOnlyTestRepoToken] }
    );
    expect(events).toEqual(['mongo-write', 'before-commit', 'cache-deleted']);

    events.length = 0;
    await expect(
      runInTransaction(
        async (tx) => {
          events.push('mongo-write');
          await clearMemberModelsCache({ teamId, tx });
          throw new Error('rollback-trigger');
        },
        { repos: [mongoOnlyTestRepoToken] }
      )
    ).rejects.toThrow('rollback-trigger');
    expect(events).toEqual(['mongo-write']);

    // ResourcePermissionRepoToken 与 TmpDataRepoToken 均已支持 OceanBase；同方言事务中缓存删除应在提交前执行以保持原子回滚语义。
    events.length = 0;
    await runInTransaction(
      async (tx) => {
        events.push('ob-write');
        await clearMemberModelsCache({ teamId, tx });
        events.push('before-commit');
      },
      { repos: [ResourcePermissionRepoToken, TmpDataRepoToken] }
    );
    expect(events).toEqual(['ob-write', 'cache-deleted', 'before-commit']);

    events.length = 0;
    await expect(
      runInTransaction(
        async (tx) => {
          events.push('ob-write');
          await clearMemberModelsCache({ teamId, tx });
          throw new Error('ob-rollback-trigger');
        },
        { repos: [ResourcePermissionRepoToken, TmpDataRepoToken] }
      )
    ).rejects.toThrow('ob-rollback-trigger');
    expect(events).toEqual(['ob-write', 'cache-deleted']);
  });

  it('bounds same-dialect whole-team clearMemberModelsCache in-tx to MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS and leaves out-of-tx cleanup unbounded', async () => {
    const teamId = createEntityId();
    const deleteLimits: unknown[] = [];
    const responses = [500n, 500n, 1n];
    const { db } = createMockOceanBaseKysely((q) => {
      if (q.sql.startsWith('delete from `tmp_datas`')) {
        deleteLimits.push(q.parameters.at(-1));
        return { rows: [], numAffectedRows: responses.shift() ?? 0n };
      }
      return { rows: [] };
    });
    configureDbRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      oceanBaseExecutorResolver: () => db,
      transactionRunner: async ({ execute }) => execute(db)
    });

    expect(MAX_IN_TX_MEMBER_MODELS_CACHE_DELETE_ROWS).toBe(1_000);
    await expect(
      runInTransaction((tx) => clearMemberModelsCache({ teamId, tx }), {
        repos: [ResourcePermissionRepoToken, TmpDataRepoToken]
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof MemberModelsCacheDeleteBudgetError &&
        error instanceof DbError &&
        error.code === 'DB_OPERATION_FAILED'
    );
    expect(deleteLimits).toEqual([500, 500, 1]);

    deleteLimits.length = 0;
    responses.push(500n, 500n, 201n);
    expect(await clearMemberModelsCache({ teamId })).toEqual({ deletedCount: 1_201 });
    expect(deleteLimits).toEqual([500, 500, 500]);
  });

  it('routes updatePassword to OceanBase without commit timeoutScope and fails closed before callback for genuinely mixed transactions', async () => {
    const { obQueries, obTxOptions, mongoTxEvents } = configureMixedRuntime();
    const callback = vi.fn(async () => undefined);

    // UserRepoToken 与 TmpDataRepoToken 均已支持 OceanBase，updatePassword 直接进入 OceanBase 事务并因缺失授权返回业务错误。
    await expect(
      updatePassword({
        sessionId: 'sess-1',
        userId: createEntityId(),
        loginSessionId: 'login-1',
        newPassword: 'new-password'
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);
    expect(obTxOptions).toHaveLength(1);
    expect(obTxOptions[0]?.timeoutScope).toBeUndefined();
    expect(obQueries.some((sqlText) => sqlText.includes('`tmp_datas`'))).toBe(true);
    expect(mongoTxEvents).toHaveLength(0);

    obQueries.length = 0;
    obTxOptions.length = 0;

    await expect(
      runInTransaction(callback, {
        repos: [mongoOnlyTestRepoToken, ResourcePermissionRepoToken, S3TtlRepoToken, ImageRepoToken]
      })
    ).rejects.toBeInstanceOf(DbConfigurationError);

    expect(callback).not.toHaveBeenCalled();
    expect(obTxOptions).toHaveLength(0);
    expect(obQueries).toHaveLength(0);
    expect(mongoTxEvents).toHaveLength(0);

    // #9151 完成 AgentSkill 与 AgentSkillsVersion 适配、OB-19 完成 Dataset 与 DatasetCollection 适配后，该组合全量支持 OceanBase，直接路由至 OceanBase 事务。
    await runInTransaction(callback, {
      repos: [
        AgentSkillRepoToken,
        AgentSkillsVersionRepoToken,
        DatasetRepoToken,
        DatasetCollectionRepoToken,
        ResourcePermissionRepoToken,
        S3TtlRepoToken,
        ImageRepoToken
      ]
    });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(obTxOptions).toHaveLength(1);
    expect(mongoTxEvents).toHaveLength(0);
  });
});
