import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { getMongoServerTime } from '@fastgpt/dal/db/testing';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { VerificationTtlSeconds } from '@fastgpt/global/support/user/account/verification/type';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import {
  getCodeVerificationKey,
  getDataId,
  verification,
  VerificationMaterialError
} from '@fastgpt/service/support/tmpData/verification';
import {
  clearTmpDataCollection,
  expireTmpDataByFilter,
  getTmpDataCollection,
  withTmpDataRepoOverride
} from '@test/utils/tmpDataFixture';

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createTmpDataContainerMock } = await import('@test/utils/tmpDataFixture');
  return createTmpDataContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>()
  );
});

describe('tmp data verification wrapper', () => {
  beforeEach(async () => {
    await clearTmpDataCollection();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('builds a scene and type scoped data id', () => {
    expect(getDataId({ scene: 'register', type: 'code', key: 'user@example.com' })).toBe(
      'verification:v1:register:code:user@example.com'
    );
  });

  it('keeps scene, type, and material fields correlated at compile time', () => {
    if (false) {
      verification.upsert({
        scene: 'register',
        type: 'code',
        key: 'user@example.com',
        // @ts-expect-error password materials are not valid for code storage
        data: { preLoginCode: 'wrong-material' },
        ttlPreset: 'medium'
      });
      // 登录二次验证在 login 场景下读写验证码材料，因此 login + code 是合法组合
      verification.get({ scene: 'login', type: 'code', key: 'user@example.com' });
      // @ts-expect-error loginChallenge 材料只在 login 场景有效
      verification.get({ scene: 'register', type: 'loginChallenge', key: 'user@example.com' });
      verification.get({
        scene: 'register',
        type: 'code',
        key: 'user@example.com',
        // @ts-expect-error unknown material fields cannot be used in a code match
        match: { cod: 'typo' }
      });
    }

    expect(true).toBe(true);
  });

  it('upserts the complete material and refreshes its expiration', async () => {
    const firstServerNow = await getMongoServerTime(connectionMongo);

    await verification.upsert({
      scene: 'register',
      type: 'code',
      key: 'user@example.com',
      data: { code: '111111' },
      ttlPreset: 'short'
    });
    const secondServerNow = await getMongoServerTime(connectionMongo);
    await verification.upsert({
      scene: 'register',
      type: 'code',
      key: 'user@example.com',
      data: { code: '222222' },
      ttlPreset: 'medium'
    });
    const afterServerNow = await getMongoServerTime(connectionMongo);

    const record = await getTmpDataCollection().findOne({});
    expect(record).toMatchObject({
      dataId: 'verification:v1:register:code:user@example.com',
      data: { code: '222222' }
    });
    expect(record?.expireAt.getTime()).toBeGreaterThanOrEqual(
      secondServerNow.getTime() + VerificationTtlSeconds.medium * 1000
    );
    expect(record?.expireAt.getTime()).toBeLessThanOrEqual(
      afterServerNow.getTime() + VerificationTtlSeconds.medium * 1000
    );
    expect(record?.expireAt.getTime()).toBeGreaterThan(firstServerNow.getTime() + 30_000);
  });

  it('keeps newly upserted short-TTL material active when application clock lags 40s behind MongoDB', async () => {
    const serverNow = await getMongoServerTime(connectionMongo);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(serverNow.getTime() - 40_000);

    const key = 'clock-skew-short';
    const upserted = await verification.upsert({
      scene: 'login',
      type: 'captcha',
      key,
      data: { code: 'd'.repeat(64) },
      ttlPreset: 'short'
    });

    expect(upserted.expireAt.getTime()).toBeGreaterThanOrEqual(serverNow.getTime() + 25_000);
    await expect(verification.hasActive({ scene: 'login', type: 'captcha', key })).resolves.toBe(
      true
    );
  });

  it('keeps independently issued account codes active and consumes only the matched code', async () => {
    const account = 'multi-code@example.com';
    const firstCode = '111111';
    const secondCode = '222222';
    const firstKey = getCodeVerificationKey({ account, code: firstCode });
    const secondKey = getCodeVerificationKey({ account, code: secondCode });

    await expect(
      verification.createIfInactive({
        scene: 'register',
        type: 'code',
        key: firstKey,
        data: { code: firstCode, issueId: 'issue-1' },
        ttlPreset: 'medium'
      })
    ).resolves.toMatchObject({ data: { code: firstCode, issueId: 'issue-1' } });
    await expect(
      verification.createIfInactive({
        scene: 'register',
        type: 'code',
        key: firstKey,
        data: { code: firstCode, issueId: 'collision' },
        ttlPreset: 'medium'
      })
    ).resolves.toBeNull();
    await expect(
      verification.createIfInactive({
        scene: 'register',
        type: 'code',
        key: secondKey,
        data: { code: secondCode, issueId: 'issue-2' },
        ttlPreset: 'medium'
      })
    ).resolves.toMatchObject({ data: { code: secondCode, issueId: 'issue-2' } });

    await expect(getTmpDataCollection().countDocuments({})).resolves.toBe(2);
    await verification.consumeInTransaction(
      {
        scene: 'register',
        type: 'code',
        key: firstKey,
        match: { code: firstCode }
      },
      async () => undefined
    );
    await expect(
      verification.get({
        scene: 'register',
        type: 'code',
        key: secondKey,
        match: { code: secondCode }
      })
    ).resolves.toEqual({ code: secondCode, issueId: 'issue-2' });
  });

  it('replaces an expired record when the same account code is issued again', async () => {
    const account = 'expired-code@example.com';
    const code = '111111';
    const key = getCodeVerificationKey({ account, code });
    const dataId = getDataId({ scene: 'register', type: 'code', key });

    await getTmpDataCollection().insertOne({
      dataId,
      data: { code, issueId: 'expired-issue' },
      expireAt: new Date(Date.now() - 10_000)
    });

    await expect(
      verification.createIfInactive({
        scene: 'register',
        type: 'code',
        key,
        data: { code, issueId: 'new-issue' },
        ttlPreset: 'medium'
      })
    ).resolves.toMatchObject({ data: { code, issueId: 'new-issue' } });
    await expect(getTmpDataCollection().findOne({ dataId })).resolves.toMatchObject({
      data: { code, issueId: 'new-issue' },
      expireAt: expect.any(Date)
    });
  });

  it('only reports material that is still active', async () => {
    const key = 'active-status';

    await verification.upsert({
      scene: 'login',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'medium'
    });
    await expect(verification.hasActive({ scene: 'login', type: 'wechat', key })).resolves.toBe(
      true
    );

    await expireTmpDataByFilter({
      filter: { dataId: getDataId({ scene: 'login', type: 'wechat', key }) }
    });

    await expect(verification.hasActive({ scene: 'login', type: 'wechat', key })).resolves.toBe(
      false
    );
    await expect(
      verification.hasActive({ scene: 'login', type: 'wechat', key: 'missing-status' })
    ).resolves.toBe(false);
  });

  it('updates only an existing material that is still active', async () => {
    const key = 'active-qr';

    await verification.upsert({
      scene: 'login',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'long'
    });
    const updateStartedAt = await getMongoServerTime(connectionMongo);
    await verification.updateIfActive({
      scene: 'login',
      type: 'wechat',
      key,
      data: { openId: 'openid-1' },
      ttlPreset: 'medium'
    });

    const record = await getTmpDataCollection().findOne({});
    expect(record).toMatchObject({
      dataId: getDataId({ scene: 'login', type: 'wechat', key }),
      data: { openId: 'openid-1' }
    });
    expect(record?.expireAt.getTime()).toBeGreaterThanOrEqual(
      updateStartedAt.getTime() + VerificationTtlSeconds.medium * 1000
    );
  });

  it('does not create or refresh missing and expired material', async () => {
    const key = 'inactive-qr';

    await verification.updateIfActive({
      scene: 'login',
      type: 'wechat',
      key,
      data: { openId: 'missing-openid' },
      ttlPreset: 'medium'
    });
    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'login', type: 'wechat', key })
      })
    ).resolves.toBe(0);

    await verification.upsert({
      scene: 'login',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'short'
    });
    const expiredAt = await expireTmpDataByFilter({
      filter: { dataId: getDataId({ scene: 'login', type: 'wechat', key }) }
    });
    await verification.updateIfActive({
      scene: 'login',
      type: 'wechat',
      key,
      data: { openId: 'expired-openid' },
      ttlPreset: 'medium'
    });

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'wechat', key })
      })
    ).resolves.toMatchObject({
      data: null,
      expireAt: expiredAt
    });
  });

  it('commits material consumption after a successful transaction callback', async () => {
    const key = 'transaction-success-key';

    await verification.upsert({
      scene: 'login',
      type: 'oauth',
      key,
      data: { provider: 'github', state: 'state-value' },
      ttlPreset: 'medium'
    });

    await expect(
      verification.consumeInTransaction(
        {
          scene: 'login',
          type: 'oauth',
          key,
          match: { state: 'state-value' }
        },
        async ({ material, tx }) => {
          expect(material).toEqual({ provider: 'github', state: 'state-value' });
          expect(tx).toBeDefined();
          return 'completed';
        }
      )
    ).resolves.toBe('completed');

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'oauth', key })
      })
    ).resolves.toBeNull();
  });

  it('consumes multiple bound materials in one transaction', async () => {
    const challengeKey = 'login-challenge-key';
    const codeKey = getCodeVerificationKey({ account: challengeKey, code: '123456' });

    await verification.upsert({
      scene: 'login',
      type: 'loginChallenge',
      key: challengeKey,
      data: {
        userId: 'user-id',
        username: 'user@example.com',
        method: 'code',
        channel: 'email',
        target: 'user@example.com',
        language: 'zh-CN'
      },
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'code',
      key: codeKey,
      data: { code: '123456', issueId: 'issue-id' },
      ttlPreset: 'medium'
    });

    const handler = vi.fn(async ({ materials }: { materials: unknown[] }) => {
      expect(materials).toHaveLength(2);
      return 'completed';
    });

    await expect(
      verification.consumeManyInTransaction(
        [
          { scene: 'login', type: 'loginChallenge', key: challengeKey },
          {
            scene: 'login',
            type: 'code',
            key: codeKey,
            match: { code: '123456' }
          }
        ],
        handler
      )
    ).resolves.toBe('completed');

    expect(handler).toHaveBeenCalledTimes(1);
    await expect(getTmpDataCollection().countDocuments({})).resolves.toBe(0);
  });

  it('keeps every material when one bound material is invalid', async () => {
    const challengeKey = 'invalid-code-challenge-key';
    const codeKey = getCodeVerificationKey({ account: challengeKey, code: '123456' });

    await verification.upsert({
      scene: 'login',
      type: 'loginChallenge',
      key: challengeKey,
      data: {
        userId: 'user-id',
        username: 'user@example.com',
        method: 'code',
        channel: 'email',
        target: 'user@example.com',
        language: 'zh-CN'
      },
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'code',
      key: codeKey,
      data: { code: '123456', issueId: 'issue-id' },
      ttlPreset: 'medium'
    });

    const handler = vi.fn();
    await expect(
      verification.consumeManyInTransaction(
        [
          { scene: 'login', type: 'loginChallenge', key: challengeKey },
          {
            scene: 'login',
            type: 'code',
            key: codeKey,
            match: { code: '654321' }
          }
        ],
        handler
      )
    ).rejects.toBeInstanceOf(VerificationMaterialError);

    expect(handler).not.toHaveBeenCalled();
    await expect(getTmpDataCollection().countDocuments({})).resolves.toBe(2);
  });

  it('rolls back when the storage layer returns material bound to another data id', async () => {
    // dataId 逐位比对是批量消费对存储层的信任边界：返回的记录若不属于请求的 scene/type/key，
    // 就不能按位置把材料交给回调，否则回调会拿到类型错位的材料。
    const handler = vi.fn();
    const foreignDataId = getDataId({ scene: 'login', type: 'code', key: 'another-key' });
    await withTmpDataRepoOverride({
      method: 'findActiveByDataId',
      override: async () => ({
        _id: '507f1f77bcf86cd799439011',
        dataId: foreignDataId,
        data: { code: '123456' },
        expireAt: new Date(Date.now() + 60_000)
      }),
      run: () =>
        expect(
          verification.consumeManyInTransaction(
            [{ scene: 'login', type: 'loginChallenge', key: 'challenge-key' }],
            handler
          )
        ).rejects.toBeInstanceOf(VerificationMaterialError)
    });

    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects expired material that is still waiting for TTL cleanup', async () => {
    const key = 'expired-transaction-material';
    const dataId = getDataId({ scene: 'login', type: 'oauth', key });
    const handler = vi.fn();

    await verification.upsert({
      scene: 'login',
      type: 'oauth',
      key,
      data: { provider: 'github', state: 'expired-state' },
      ttlPreset: 'medium'
    });
    await expireTmpDataByFilter({ filter: { dataId } });

    await expect(
      verification.consumeInTransaction(
        {
          scene: 'login',
          type: 'oauth',
          key,
          match: { state: 'expired-state' }
        },
        handler
      )
    ).rejects.toBeInstanceOf(VerificationMaterialError);
    expect(handler).not.toHaveBeenCalled();
    await expect(getTmpDataCollection().countDocuments({ dataId })).resolves.toBe(1);
  });

  it('rolls back both business writes and material consumption when the callback fails', async () => {
    const materialKey = 'transaction-failure-material';
    const businessKey = 'transaction-failure-business';
    const error = new Error('business operation failed');

    await verification.upsert({
      scene: 'login',
      type: 'oauth',
      key: materialKey,
      data: { provider: 'github', state: 'state-value' },
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'oauth',
      key: businessKey,
      data: { provider: 'initial' },
      ttlPreset: 'medium'
    });

    const handler = vi.fn(async ({ tx }: { tx: DbSession }) => {
      await injectRepo(TmpDataRepoToken).upsert({
        data: {
          dataId: getDataId({ scene: 'login', type: 'oauth', key: businessKey }),
          data: { provider: 'changed' },
          ttlMs: 300_000
        },
        tx
      });
      throw error;
    });
    await expect(
      verification.consumeInTransaction(
        {
          scene: 'login',
          type: 'oauth',
          key: materialKey,
          match: { state: 'state-value' }
        },
        handler
      )
    ).rejects.toBe(error);
    expect(handler).toHaveBeenCalledTimes(1);

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'oauth', key: materialKey })
      })
    ).resolves.toMatchObject({
      data: { provider: 'github', state: 'state-value' }
    });
    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'oauth', key: businessKey })
      })
    ).resolves.toMatchObject({ data: { provider: 'initial' } });
  });

  it('finds the only active scene from exact data id candidates', async () => {
    const key = 'shared-wechat-key';

    await verification.upsert({
      scene: 'register',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'short'
    });
    await expireTmpDataByFilter({
      filter: { dataId: getDataId({ scene: 'login', type: 'wechat', key }) }
    });

    const candidateDataIds = [
      getDataId({ scene: 'register', type: 'wechat', key }),
      getDataId({ scene: 'login', type: 'wechat', key })
    ];
    await expect(verification.findUniqueActiveDataId(candidateDataIds)).resolves.toBe(
      candidateDataIds[0]
    );
    await expect(
      verification.findUniqueActiveDataId([
        getDataId({ scene: 'register', type: 'wechat', key: 'missing-key' }),
        getDataId({ scene: 'login', type: 'wechat', key: 'missing-key' })
      ])
    ).resolves.toBeNull();
  });

  it('rejects conflicting active scenes for the same key', async () => {
    const key = 'conflicting-wechat-key';

    await verification.upsert({
      scene: 'login',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'register',
      type: 'wechat',
      key,
      data: null,
      ttlPreset: 'medium'
    });

    await expect(
      verification.findUniqueActiveDataId([
        getDataId({ scene: 'login', type: 'wechat', key }),
        getDataId({ scene: 'register', type: 'wechat', key })
      ])
    ).rejects.toThrow('Verification material data id conflict');
  });

  it('deletes material only when the current code matches', async () => {
    await verification.upsert({
      scene: 'register',
      type: 'code',
      key: 'user@example.com',
      data: { code: '111111' },
      ttlPreset: 'medium'
    });

    await verification.deleteIfMatch({
      scene: 'register',
      type: 'code',
      key: 'user@example.com',
      match: { code: '222222' }
    });
    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'register', type: 'code', key: 'user@example.com' })
      })
    ).resolves.toBe(1);

    await verification.deleteIfMatch({
      scene: 'register',
      type: 'code',
      key: 'user@example.com',
      match: { code: '111111' }
    });
    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'register', type: 'code', key: 'user@example.com' })
      })
    ).resolves.toBe(0);
  });

  it('keeps pure material consumption on mongo and fails closed before callback when mixing OB repos in hybrid mode', async () => {
    const pureKey = 'hybrid-pure-material';
    const singleMixKey = 'hybrid-single-mix';
    const manyMixKey = 'hybrid-many-mix';
    await verification.upsert({
      scene: 'login',
      type: 'captcha',
      key: pureKey,
      data: { code: 'a'.repeat(64) },
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'code',
      key: singleMixKey,
      data: { code: '123456', issueId: 'issue-single' },
      ttlPreset: 'medium'
    });
    await verification.upsert({
      scene: 'login',
      type: 'code',
      key: manyMixKey,
      data: { code: '654321', issueId: 'issue-many' },
      ttlPreset: 'medium'
    });

    const origRunInTransaction = dalTransaction.runInTransaction;
    let mixedCallbackExecuted = false;
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((callback, options) =>
      origRunInTransaction(async (tx) => {
        if (options?.repos?.some((repo) => repo !== TmpDataRepoToken)) {
          mixedCallbackExecuted = true;
        }
        return callback(tx);
      }, options)
    );

    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    const oceanBaseTxSpy = vi.fn(async ({ execute }) => execute(mockOb.db));
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

    try {
      await closeDbRuntime();
      const mongoDeps = createMongoRuntimeDeps({ getMainClient: () => connectionMongo });
      configureDbRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
        oceanBaseExecutorResolver: () => mockOb.db,
        transactionRunner: oceanBaseTxSpy,
        fallbackMongo: {
          mainWriteUrl: process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017/fastgpt',
          mongoModelBinder: mongoDeps.mongoModelBinder,
          transactionRunner: mongoDeps.transactionRunner
        }
      });

      const pureHandler = vi.fn(async () => 'pure-ok');
      await expect(
        verification.consumeInTransaction(
          { scene: 'login', type: 'captcha', key: pureKey, match: { code: 'a'.repeat(64) } },
          pureHandler
        )
      ).resolves.toBe('pure-ok');
      expect(pureHandler).toHaveBeenCalledTimes(1);
      expect(oceanBaseTxSpy).not.toHaveBeenCalled();
      expect(mockOb.queries).toHaveLength(0);
      expect(mongoStartSessionSpy).toHaveBeenCalledTimes(1);

      mongoStartSessionSpy.mockClear();
      const singleHandler = vi.fn(async () => 'unreachable');
      const singleAttempt = verification.consumeInTransaction(
        { scene: 'login', type: 'code', key: singleMixKey, match: { code: '123456' } },
        singleHandler,
        { repos: [UserRepoToken] }
      );
      await expect(singleAttempt).rejects.toThrow(DbConfigurationError);
      await expect(singleAttempt).rejects.toThrow(
        'Cannot mix oceanbase-capable and mongo-only repositories'
      );
      expect(singleHandler).not.toHaveBeenCalled();

      const manyHandler = vi.fn(async () => 'unreachable');
      const manyAttempt = verification.consumeManyInTransaction(
        [{ scene: 'login', type: 'code', key: manyMixKey, match: { code: '654321' } }],
        manyHandler,
        { repos: [UserAccountRepoToken] }
      );
      await expect(manyAttempt).rejects.toThrow(DbConfigurationError);
      await expect(manyAttempt).rejects.toThrow(
        'Cannot mix oceanbase-capable and mongo-only repositories'
      );
      expect(manyHandler).not.toHaveBeenCalled();

      expect(mixedCallbackExecuted).toBe(false);
      expect(oceanBaseTxSpy).not.toHaveBeenCalled();
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      expect(mockOb.queries).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }

    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'login', type: 'captcha', key: pureKey })
      })
    ).resolves.toBe(0);
    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'login', type: 'code', key: singleMixKey })
      })
    ).resolves.toBe(1);
    await expect(
      getTmpDataCollection().countDocuments({
        dataId: getDataId({ scene: 'login', type: 'code', key: manyMixKey })
      })
    ).resolves.toBe(1);
  });
});
