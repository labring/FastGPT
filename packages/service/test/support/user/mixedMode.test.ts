import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEntityId } from '@fastgpt/global/common/string/entityId';
import { DbConfigurationError } from '@fastgpt/dal/db/errors';
import { closeDbRuntime, getDbRuntime } from '@fastgpt/dal/db/runtime';
import type { DbTransactionRunner } from '@fastgpt/dal/db/types';
import { createMockOceanBaseKysely } from '@fastgpt/dal/testing';
import { configureDalRuntime } from '@fastgpt/service/common/db/dalRuntime';
import { connectionMongo } from '@fastgpt/service/common/mongo';

const mockWithLease = vi.hoisted(() => vi.fn());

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

import { updatePassword } from '@fastgpt/service/support/user/account/password/service';
import { initSystemUser } from '@fastgpt/service/support/user/systemUser';
import { updateTeam } from '@fastgpt/service/support/user/team/controller';

describe('identity and team mixed-mode transaction boundaries', () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDbRuntime();
    configureDalRuntime({ dialect: 'mongo' });
  });

  it('fails closed before callback in OceanBase+fallbackMongo hybrid mode for mixed transactions and runs updateTeam on OceanBase', async () => {
    mockWithLease.mockImplementation(async ({ fn }: { fn: () => Promise<unknown> }) => fn());

    await closeDbRuntime();
    const mockOb = createMockOceanBaseKysely(() => ({ rows: [] }));
    let obTxCallCount = 0;
    const obTxRunner: DbTransactionRunner = async ({ execute }) => {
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

    // 1. initSystemUser: User/Team/TeamMember/MemberGroup/Org (OB) 混用 ResourcePermission (Mongo-only)
    await expect(initSystemUser()).rejects.toSatisfy((error: unknown) => {
      const cause = error instanceof Error ? error.cause : undefined;
      return (
        cause instanceof DbConfigurationError &&
        /Cannot mix oceanbase-capable and mongo-only repositories in a single transaction/.test(
          cause.message
        ) &&
        !/MemberGroupRepository/.test(cause.message) &&
        !/OrgRepository/.test(cause.message) &&
        /ResourcePermissionRepository/.test(cause.message)
      );
    });

    // 2. updatePassword: User (OB) 混用 TmpData (Mongo-only)
    await expect(
      updatePassword({
        sessionId: 'session-1',
        userId: createEntityId(),
        loginSessionId: 'login-session-1',
        newPassword: 'new-password-123'
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof DbConfigurationError &&
        /Cannot mix oceanbase-capable and mongo-only repositories in a single transaction/.test(
          error.message
        ) &&
        /TmpDataRepository/.test(error.message)
    );

    expect(obTxCallCount).toBe(0);
    expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    expect(mockOb.queries).toHaveLength(0);

    // 3. updateTeam: Team/MemberGroup/S3Ttl 均已适配 OceanBase，不再触发混库拒绝或 commit-only timeoutScope 报错
    await expect(
      updateTeam({
        teamId: createEntityId(),
        name: 'Pure OceanBase Team'
      })
    ).resolves.toBeUndefined();

    expect(obTxCallCount).toBe(1);
    expect(mongoStartSessionSpy).not.toHaveBeenCalled();
    expect(mockOb.queries.some((q) => /from\s+`teams`/i.test(q.sql))).toBe(true);
  });
});
