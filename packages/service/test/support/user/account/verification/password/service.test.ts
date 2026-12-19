import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { createMongoRuntimeDeps } from '@fastgpt/dal/db/mongo/runtime';
import { closeDbRuntime, configureDbRuntime } from '@fastgpt/dal/db/runtime';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import * as dalTransaction from '@fastgpt/dal/db/transaction';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { PasswordVerificationService } from '@fastgpt/service/support/user/account/verification/password/service';
import type {
  PasswordVerificationDependencies,
  PasswordVerificationUser
} from '@fastgpt/service/support/user/account/verification/password/type';
import {
  getDataId,
  VerificationMaterialError
} from '@fastgpt/service/support/tmpData/verification';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import { getMongoServerTime } from '@fastgpt/dal/db/testing';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { getTmpDataCollection } from '@test/utils/tmpDataFixture';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { describe, expect, it, vi } from 'vitest';

const createMockTx = () =>
  createManagedDbSession({
    dialect: 'mongo',
    datasource: 'main',
    nativeTx: {}
  }).session;

const createMockUser = (): PasswordVerificationUser => ({
  _id: '507f1f77bcf86cd799439011',
  username: 'test@example.com',
  status: UserStatusEnum.active,
  language: undefined,
  lastLoginTmbId: undefined,
  fastgpt_sem: undefined,
  contact: undefined
});

const createDependencies = (
  overrides: Partial<PasswordVerificationDependencies> = {}
): PasswordVerificationDependencies => ({
  generateCode: vi.fn(() => 'ABC123'),
  assertCreateFrequency: vi.fn(async () => undefined),
  assertConsumeFrequency: vi.fn(async () => undefined),
  savePreLoginCode: vi.fn(async () => undefined),
  findUserByCredentials: vi.fn(async () => null),
  consumeInTransaction: vi.fn(async (_params, handler) =>
    handler({
      material: { preLoginCode: 'ABC123' },
      tx: createMockTx()
    })
  ),
  ...overrides
});

describe('PasswordVerificationService.issuePreLoginCode', () => {
  it('creates the same six-character, thirty-second pre-login material', async () => {
    const dependencies = createDependencies();
    const service = new PasswordVerificationService(dependencies);

    await expect(
      service.issuePreLoginCode({ username: 'test@example.com', purpose: 'login' })
    ).resolves.toEqual({ code: 'ABC123' });
    expect(dependencies.generateCode).toHaveBeenCalledWith(6);
    expect(dependencies.savePreLoginCode).toHaveBeenCalledWith({
      username: 'test@example.com',
      code: 'ABC123',
      purpose: 'login',
      ttlPreset: 'short'
    });
    expect(dependencies.assertCreateFrequency).toHaveBeenCalledWith({
      account: 'test@example.com',
      scene: 'login'
    });
    expect(dependencies.assertConsumeFrequency).not.toHaveBeenCalled();
  });

  it('does not generate or replace pre-login material after the account limit rejects', async () => {
    const dependencies = createDependencies({
      assertCreateFrequency: vi.fn(async () => Promise.reject(new Error('rate limited')))
    });
    const service = new PasswordVerificationService(dependencies);

    await expect(
      service.issuePreLoginCode({ username: 'test@example.com', purpose: 'login' })
    ).rejects.toThrow('rate limited');
    expect(dependencies.generateCode).not.toHaveBeenCalled();
    expect(dependencies.savePreLoginCode).not.toHaveBeenCalled();
  });
});

describe('PasswordVerificationService default adapters', () => {
  it('stores and consumes password material after the business callback succeeds', async () => {
    const username = 'default-adapters@example.com';
    const password = 'hashed-password';
    const beforeIssue = await getMongoServerTime(connectionMongo);
    const service = new PasswordVerificationService();

    const { code } = await service.issuePreLoginCode({ username, purpose: 'login' });
    const afterIssue = await getMongoServerTime(connectionMongo);
    const authMaterial = await getTmpDataCollection().findOne({
      dataId: getDataId({ scene: 'login', type: 'password', key: username })
    });

    expect(code).toMatch(/^[a-z][a-zA-Z0-9]{5}$/);
    expect(authMaterial).toMatchObject({
      dataId: getDataId({ scene: 'login', type: 'password', key: username }),
      data: { preLoginCode: code }
    });
    expect(authMaterial?.expireAt.getTime()).toBeGreaterThanOrEqual(beforeIssue.getTime() + 30_000);
    expect(authMaterial?.expireAt.getTime()).toBeLessThanOrEqual(afterIssue.getTime() + 30_000);

    const storedUser = await injectRepo(UserRepoToken).create({
      data: { username, password }
    });
    const result = await service.withVerifiedCredentials(
      { username, password, code, purpose: 'login' },
      async ({ user }) => user
    );

    await expect(
      getTmpDataCollection().findOne({
        dataId: getDataId({ scene: 'login', type: 'password', key: username })
      })
    ).resolves.toBeNull();
    expect(String(result._id)).toBe(String(storedUser._id));
  });
});

describe('PasswordVerificationService.withVerifiedCredentials', () => {
  it('checks the account limit once before reading the login material', async () => {
    const calls: string[] = [];
    const dependencies = createDependencies({
      assertConsumeFrequency: vi.fn(async () => {
        calls.push('limit');
      }),
      consumeInTransaction: vi.fn(async (_params, handler) => {
        calls.push('consume');
        return handler({
          material: { preLoginCode: 'ABC123' },
          tx: createMockTx()
        });
      }),
      findUserByCredentials: vi.fn(async () => {
        calls.push('password');
        return createMockUser();
      })
    });
    const service = new PasswordVerificationService(dependencies);

    await service.withVerifiedCredentials(
      {
        username: 'test@example.com',
        password: 'hashed-password',
        code: 'ABC123',
        purpose: 'login'
      },
      async () => 'completed'
    );

    expect(calls).toEqual(['limit', 'consume', 'password']);
    expect(dependencies.assertConsumeFrequency).toHaveBeenCalledTimes(1);
    expect(dependencies.assertConsumeFrequency).toHaveBeenCalledWith({
      account: 'test@example.com',
      scene: 'login'
    });
  });

  it('runs the pre-lookup guard after material verification and before password lookup', async () => {
    const calls: string[] = [];
    const dependencies = createDependencies({
      assertConsumeFrequency: vi.fn(async () => {
        calls.push('limit');
      }),
      consumeInTransaction: vi.fn(async (_params, handler) => {
        calls.push('consume');
        return handler({
          material: { preLoginCode: 'ABC123' },
          tx: createMockTx()
        });
      }),
      findUserByCredentials: vi.fn(async () => {
        calls.push('password');
        return createMockUser();
      })
    });
    const service = new PasswordVerificationService(dependencies);

    await service.withVerifiedCredentials(
      {
        username: 'test@example.com',
        password: 'hashed-password',
        code: 'ABC123',
        purpose: 'login',
        beforeFindUserByCredentials: async () => {
          calls.push('guard');
        }
      },
      async () => 'completed'
    );

    expect(calls).toEqual(['limit', 'consume', 'guard', 'password']);
  });

  it('does not read or consume login material after the account limit rejects', async () => {
    const dependencies = createDependencies({
      assertConsumeFrequency: vi.fn(async () => Promise.reject(new Error('rate limited')))
    });
    const service = new PasswordVerificationService(dependencies);

    await expect(
      service.withVerifiedCredentials(
        {
          username: 'test@example.com',
          password: 'hashed-password',
          code: 'ABC123',
          purpose: 'login'
        },
        async () => 'unreachable'
      )
    ).rejects.toThrow('rate limited');
    expect(dependencies.consumeInTransaction).not.toHaveBeenCalled();
    expect(dependencies.findUserByCredentials).not.toHaveBeenCalled();
  });

  it('passes the matched user and transaction session to the business callback', async () => {
    const user = createMockUser();
    const tx = createMockTx();
    const consumeInTransaction = vi.fn(async (_params, handler) =>
      handler({ material: { preLoginCode: 'ABC123' }, tx })
    );
    const dependencies = createDependencies({
      findUserByCredentials: vi.fn(async (params) => {
        expect(params.tx).toBe(tx);
        return user;
      }),
      consumeInTransaction
    });
    const service = new PasswordVerificationService(dependencies);
    const handler = vi.fn(async ({ user: matchedUser, tx: callbackTx }) => {
      expect(matchedUser).toBe(user);
      expect(callbackTx).toBe(tx);
      return 'completed';
    });

    await expect(
      service.withVerifiedCredentials(
        {
          username: 'test@example.com',
          password: 'hashed-password',
          code: 'ABC123',
          purpose: 'login'
        },
        handler
      )
    ).resolves.toBe('completed');
    expect(consumeInTransaction).toHaveBeenCalledWith(
      {
        scene: 'login',
        type: 'password',
        key: 'test@example.com',
        match: { preLoginCode: 'ABC123' }
      },
      expect.any(Function),
      { repos: [UserRepoToken] }
    );
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('merges and deduplicates extra repos with UserRepoToken when forwarding options', async () => {
    const consumeInTransaction = vi.fn(async (_params, handler) =>
      handler({ material: { preLoginCode: 'ABC123' }, tx: createMockTx() })
    );
    const service = new PasswordVerificationService(
      createDependencies({
        findUserByCredentials: vi.fn(async () => createMockUser()),
        consumeInTransaction
      })
    );

    await service.withVerifiedCredentials(
      {
        username: 'test@example.com',
        password: 'hashed-password',
        code: 'ABC123',
        purpose: 'login'
      },
      async () => 'ok',
      { repos: [UserRepoToken, UserAccountRepoToken] }
    );

    expect(consumeInTransaction).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'password', key: 'test@example.com' }),
      expect.any(Function),
      { repos: [UserRepoToken, UserAccountRepoToken] }
    );
  });

  it('fails closed before callback in hybrid mode with default adapters', async () => {
    const service = new PasswordVerificationService();
    const handler = vi.fn(async () => 'unreachable');
    const origRunInTransaction = dalTransaction.runInTransaction;
    let callbackExecuted = false;
    vi.spyOn(dalTransaction, 'runInTransaction').mockImplementation((callback, options) =>
      origRunInTransaction(async (tx) => {
        callbackExecuted = true;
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

      const attempt = service.withVerifiedCredentials(
        {
          username: 'hybrid@example.com',
          password: 'hashed-password',
          code: 'ABC123',
          purpose: 'login'
        },
        handler,
        { repos: [UserAccountRepoToken] }
      );
      await expect(attempt).rejects.toThrow(DbConfigurationError);
      await expect(attempt).rejects.toThrow(
        'Cannot mix oceanbase-capable and mongo-only repositories'
      );
      expect(callbackExecuted).toBe(false);
      expect(handler).not.toHaveBeenCalled();
      expect(oceanBaseTxSpy).not.toHaveBeenCalled();
      expect(mongoStartSessionSpy).not.toHaveBeenCalled();
      expect(mockOb.queries).toHaveLength(0);
    } finally {
      vi.restoreAllMocks();
      await closeDbRuntime();
      configureDalRuntime({ dialect: 'mongo' });
    }
  });

  it('maps missing verification material to the original invalid-code error', async () => {
    const dependencies = createDependencies({
      consumeInTransaction: vi.fn(async () => Promise.reject(new VerificationMaterialError()))
    });
    const service = new PasswordVerificationService(dependencies);

    await expect(
      service.withVerifiedCredentials(
        {
          username: 'test@example.com',
          password: 'hashed-password',
          code: 'invalid',
          purpose: 'login'
        },
        async () => 'unreachable'
      )
    ).rejects.toMatchObject({ message: UserErrEnum.invalidVerificationCode });
    expect(dependencies.findUserByCredentials).not.toHaveBeenCalled();
  });
});
