import { afterEach, describe, expect, it, vi } from 'vitest';
import { UserErrEnum } from '@fastgpt/global/common/error/code/user';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { UserStatusEnum } from '@fastgpt/global/support/user/constant';
import { injectRepo } from '@fastgpt/dal/db/container';
import { getOceanBaseExecutor } from '@fastgpt/dal/db/oceanbase/base';
import { coreOceanBaseDdls } from '@fastgpt/dal/db/repos/registry';
import { TmpDataRepoToken } from '@fastgpt/dal/db/repos/tmpData/repo';
import { UserRepoToken } from '@fastgpt/dal/db/repos/user/repo';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import { createOceanBaseTestHarness } from '@fastgpt/dal/db/testing';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { extractOceanBaseCreateTableNames } from '@fastgpt/dal/testing/schemaGuard';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';
import { withTmpDataRepoOverride } from '@test/utils/tmpDataFixture';

const mockWithLease = vi.hoisted(() => vi.fn());

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const { createTmpDataContainerMock } = await import('@test/utils/tmpDataFixture');
  return createTmpDataContainerMock(
    await importOriginal<typeof import('@fastgpt/dal/db/container')>()
  );
});

vi.mock('@fastgpt/dal/redis/caches', async () => {
  const actual = await vi.importActual<typeof import('@fastgpt/dal/redis/caches')>(
    '@fastgpt/dal/redis/caches'
  );
  return {
    ...actual,
    LeaseCache: vi.fn().mockImplementation(function () {
      return { withLease: mockWithLease };
    })
  };
});

import {
  createPasswordChangeSession,
  updatePassword
} from '@fastgpt/service/support/user/account/password/service';
import { initSystemUser } from '@fastgpt/service/support/user/systemUser';
import { updateTeam } from '@fastgpt/service/support/user/team/controller';

describe('identity and team mixed-mode transaction boundaries', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('routes OB-capable identity, password, and team transactions to OceanBase in OceanBase+fallbackMongo hybrid mode', async () => {
    mockWithLease.mockImplementation(async ({ fn }: { fn: () => Promise<unknown> }) => fn());

    await closeDbRuntime();
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    let obTxCallCount = 0;
    const obTxRunner: DbTransactionRunner = async ({ execute, timeoutScope }) => {
      expect(timeoutScope).toBeUndefined();
      obTxCallCount += 1;
      return execute(mockOb.db);
    };
    const mongoStartSessionSpy = vi.spyOn(connectionMongo, 'startSession');

    configureDalRuntime({
      dialect: 'oceanbase',
      mainWriteUrl: 'mysql://root@127.0.0.1:2881/fastgpt',
      transactionRunner: obTxRunner
    });
    expect(getDbRuntime().dialect).toBe('oceanbase');
    expect(getDbRuntime('mongo').dialect).toBe('mongo');

    // 1. updatePassword: User 与 TmpData 均已适配 OceanBase，不再传 commit-only timeoutScope，缺少授权时返回业务错误
    await expect(
      updatePassword({
        sessionId: 'session-1',
        userId: createEntityId(),
        loginSessionId: 'login-session-1',
        newPassword: 'new-password-123'
      })
    ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);

    expect(obTxCallCount).toBe(1);
    expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    expect(mockOb.queries.some((q) => /from\s+`tmp_datas`/i.test(q.sql))).toBe(true);

    // 2. initSystemUser: User/Team/TeamMember/MemberGroup/ResourcePermission/Org 均已适配 OceanBase，不再触发混库拒绝或 commit-only timeoutScope 报错
    await expect(initSystemUser()).resolves.toBeUndefined();
    expect(obTxCallCount).toBe(2);
    expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    expect(mockOb.queries.some((q) => /from\s+`users`/i.test(q.sql))).toBe(true);
    expect(mockOb.queries.some((q) => /into\s+`users`/i.test(q.sql))).toBe(true);
    expect(mockOb.queries.some((q) => /into\s+`team_members`/i.test(q.sql))).toBe(true);

    // 3. updateTeam: Team/MemberGroup/S3Ttl 均已适配 OceanBase，直接走 OceanBase 事务
    await expect(
      updateTeam({
        teamId: createEntityId(),
        name: 'Pure OceanBase Team'
      })
    ).resolves.toBeUndefined();

    expect(obTxCallCount).toBe(3);
    expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    expect(mockOb.queries.some((q) => /from\s+`teams`/i.test(q.sql))).toBe(true);
  });

  it('commits password change with atomic one-time TmpData consumption and rolls back both on failure across Mongo and SeekDB hybrid mode', async () => {
    const verifyAtomicityAndRollback = async (label: string, onMongo: boolean) => {
      const userRepo = injectRepo(UserRepoToken);
      const tmpDataRepo = injectRepo(TmpDataRepoToken);
      const oldPassword = hashStr(`old-password-${label}`);
      const nextPassword = hashStr(`new-password-${label}`);
      const loginSessionId = `login-session-${label}`;
      const user = await userRepo.create({
        data: {
          username: `pwd-atomic-${label}-${createEntityId()}`,
          password: oldPassword,
          status: UserStatusEnum.inactive
        }
      });

      try {
        // (a) Error after password update AND session deletion inside the same tx rolls back BOTH writes.
        const rollbackSession = await createPasswordChangeSession({
          userId: user._id,
          loginSessionId
        });
        let capturedSessionDataId = '';
        const mongoStartSessionSpy = onMongo
          ? undefined
          : vi.spyOn(connectionMongo, 'startSession');
        try {
          await expect(
            withTmpDataRepoOverride({
              method: 'deleteActiveByDataId',
              override: async (params, original) => {
                capturedSessionDataId = params.dataId;
                expect(await original(params)).toBe(1);
                // Inside the open tx, both password update and authorization delete are visible.
                expect(
                  await userRepo.existsByIdAndPassword({
                    id: user._id,
                    password: nextPassword,
                    tx: params.tx
                  })
                ).toBe(true);
                expect(
                  await tmpDataRepo.findActiveByDataId({
                    dataId: params.dataId,
                    tx: params.tx
                  })
                ).toBeNull();
                throw new Error('injected password tx rollback');
              },
              run: () =>
                updatePassword({
                  sessionId: rollbackSession.sessionId,
                  userId: user._id,
                  loginSessionId,
                  newPassword: nextPassword
                })
            })
          ).rejects.toThrow('injected password tx rollback');

          if (mongoStartSessionSpy) {
            expect(mongoStartSessionSpy).not.toHaveBeenCalled();
          }
        } finally {
          mongoStartSessionSpy?.mockRestore();
        }

        expect(capturedSessionDataId.length).toBeGreaterThan(0);
        expect(await userRepo.existsByIdAndPassword({ id: user._id, password: oldPassword })).toBe(
          true
        );
        expect((await userRepo.findIdentityStatusById({ id: user._id }))?.status).toBe(
          UserStatusEnum.inactive
        );
        expect(
          (await userRepo.findPasswordCheckById({ id: user._id }))?.passwordUpdateTime
        ).toBeUndefined();
        expect(
          await tmpDataRepo.findActiveByDataId({ dataId: capturedSessionDataId })
        ).not.toBeNull();

        // (b) Valid session updates password and atomically consumes the one-time authorization; reuse fails.
        const commitMongoSpy = onMongo ? undefined : vi.spyOn(connectionMongo, 'startSession');
        try {
          const passwordUpdateTime = await updatePassword({
            sessionId: rollbackSession.sessionId,
            userId: user._id,
            loginSessionId,
            newPassword: nextPassword
          });
          expect(passwordUpdateTime).toBeInstanceOf(Date);
          if (commitMongoSpy) {
            expect(commitMongoSpy).not.toHaveBeenCalled();
          }
        } finally {
          commitMongoSpy?.mockRestore();
        }

        expect(await userRepo.existsByIdAndPassword({ id: user._id, password: nextPassword })).toBe(
          true
        );
        expect((await userRepo.findIdentityStatusById({ id: user._id }))?.status).toBe(
          UserStatusEnum.active
        );
        expect(
          (await userRepo.findPasswordCheckById({ id: user._id }))?.passwordUpdateTime
        ).toBeInstanceOf(Date);
        expect(await tmpDataRepo.findActiveByDataId({ dataId: capturedSessionDataId })).toBeNull();

        await expect(
          updatePassword({
            sessionId: rollbackSession.sessionId,
            userId: user._id,
            loginSessionId,
            newPassword: hashStr(`reused-password-${label}`)
          })
        ).rejects.toThrow(UserErrEnum.passwordChangeAuthorizationInvalid);
      } finally {
        if (onMongo) {
          await connectionMongo.connection
            .collection('users')
            .deleteOne({ username: user.username });
        }
      }
    };

    // MongoDB path
    configureDalRuntime({ dialect: 'mongo' });
    await verifyAtomicityAndRollback('mongo', true);

    // SeekDB + fallback Mongo hybrid path
    const obUri = process.env.FASTGPT_TEST_OCEANBASE_URI?.trim();
    if (!obUri) {
      if (process.env.FASTGPT_TEST_REQUIRED_OCEANBASE === '1') {
        throw new Error(
          'FASTGPT_TEST_OCEANBASE_URI is required when FASTGPT_TEST_REQUIRED_OCEANBASE=1'
        );
      }
      return;
    }

    const requiredTableSet = new Set<string>(['users', 'tmp_datas']);
    const requiredDdls = coreOceanBaseDdls.filter((ddl) =>
      extractOceanBaseCreateTableNames(ddl).some((name) => requiredTableSet.has(name))
    );
    const obHarness = await createOceanBaseTestHarness({
      uri: obUri,
      tables: ['users', 'tmp_datas'],
      ddls: requiredDdls
    });

    try {
      const dbRow = await obHarness.db
        .selectNoFrom((eb) => eb.fn<string>('DATABASE', []).as('db'))
        .executeTakeFirstOrThrow();
      const parsedUrl = new URL(obUri);
      parsedUrl.pathname = `/${dbRow.db}`;

      await closeDbRuntime();
      configureDalRuntime({
        dialect: 'oceanbase',
        mainWriteUrl: parsedUrl.toString(),
        requireLegacyMongo: true
      });
      expect(getDbRuntime().dialect).toBe('oceanbase');
      expect(getDbRuntime('mongo').dialect).toBe('mongo');

      await verifyAtomicityAndRollback('seekdb', false);
      expect(
        await getOceanBaseExecutor<Record<string, any>>({ datasource: 'main' })
          .selectFrom('tmp_datas')
          .select('_id')
          .execute()
      ).toHaveLength(0);
    } finally {
      await closeDbRuntime();
      await obHarness.close();
      configureDalRuntime({ dialect: 'mongo' });
    }
  }, 120_000);
});
