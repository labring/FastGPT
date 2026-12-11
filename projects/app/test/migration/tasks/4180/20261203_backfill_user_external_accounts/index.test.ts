import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { injectRepo } from '@fastgpt/dal/db/container';
import { UserAccountRepoToken } from '@fastgpt/dal/db/repos/userAccount/repo';
import { UserCollectionName } from '@fastgpt/global/support/user/constant';
import { connectionMongo, Types } from '@fastgpt/service/common/mongo';
import { getSystemInstanceConfig } from '@fastgpt/service/common/system/systemInstanceConfig/runtime';

const getUsersCollection = () => connectionMongo.connection.collection(UserCollectionName);
import type {
  SystemMigrationFailedRecord,
  SystemMigrationFailureInput
} from '@fastgpt/global/migration/schema';
import type { SystemMigrationContext } from '@/migration/registry';
import { backfillUserExternalAccounts } from '@/migration/tasks/4180/20261203_backfill_user_external_accounts';
import { classifyLegacyUsernameForBackfill } from '@/migration/tasks/4180/20261203_backfill_user_external_accounts/service';

vi.mock('@/migration/constants', () => ({ systemMigrationBatchSize: 2 }));

const createContext = () => {
  let checkpoint: Record<string, unknown> | undefined;
  let failures: SystemMigrationFailedRecord[] = [];
  const context = {
    migrationId: '20261203_backfill_user_external_accounts',
    runId: 'test-run',
    signal: new AbortController().signal,
    getCheckpoint: async (schema) =>
      checkpoint ? schema.parse(structuredClone(checkpoint)) : undefined,
    saveCheckpoint: vi.fn(async (value: Record<string, unknown>) => {
      checkpoint = structuredClone(value);
    }),
    getFailedRecords: async () => structuredClone(failures),
    reportFailedRecords: vi.fn(async (value: SystemMigrationFailedRecord[]) => {
      failures = structuredClone(value);
    }),
    assertActive: vi.fn(async () => undefined),
    reportProgress: vi.fn<SystemMigrationContext['reportProgress']>(async () => undefined),
    fail: vi.fn(async (input: SystemMigrationFailureInput): Promise<never> => {
      failures = structuredClone(input.failedRecords ?? failures);
      throw new Error(input.message);
    }),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  } satisfies SystemMigrationContext;

  return {
    context,
    checkpoint: () => checkpoint,
    failures: () => failures
  };
};

const seedRawUser = async (username: string) => {
  const doc = {
    _id: new Types.ObjectId(),
    username,
    password: 'hashed-password',
    status: 'active',
    createTime: new Date()
  };
  await getUsersCollection().insertOne(doc);
  return doc;
};

describe('classifyLegacyUsernameForBackfill', () => {
  it('classifies known third-party prefixes, skips local/contact/anonymized users, and disambiguates wecom-', () => {
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'wechat-wx123',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'bind', type: 'wechat', externalId: 'wx123', rawUsername: 'wechat-wx123' });

    expect(
      classifyLegacyUsernameForBackfill({
        username: 'git-octocat',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'bind', type: 'github', externalId: 'octocat', rawUsername: 'git-octocat' });

    expect(
      classifyLegacyUsernameForBackfill({
        username: 'google-sub-1',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({
      kind: 'bind',
      type: 'google',
      externalId: 'sub-1',
      rawUsername: 'google-sub-1'
    });

    expect(
      classifyLegacyUsernameForBackfill({
        username: 'microsoft-ms-1',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({
      kind: 'bind',
      type: 'microsoft',
      externalId: 'ms-1',
      rawUsername: 'microsoft-ms-1'
    });

    // wecom- 单边 SSO 归属 sso（保留完整 username）
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'wecom-corp1',
        hasSso: true,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'bind', type: 'sso', externalId: 'wecom-corp1', rawUsername: 'wecom-corp1' });

    // wecom- 单边 SaaS 企微归属 wecom（剥离 wecom- 前缀）
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'wecom-open1',
        hasSso: false,
        hasSaasWecom: true
      })
    ).toEqual({ kind: 'bind', type: 'wecom', externalId: 'open1', rawUsername: 'wecom-open1' });

    // wecom- 双边同时配置或均未配置时跳过，交由下次登录 Lazy Backfill
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'wecom-both',
        hasSso: true,
        hasSaasWecom: true
      })
    ).toEqual({ kind: 'skip_ambiguous_wecom' });
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'wecom-none',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'skip_ambiguous_wecom' });

    // 通用 SSO 连字符规则仅在 hasSso=true 时生效
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'dingtalk-u1',
        hasSso: true,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'bind', type: 'sso', externalId: 'dingtalk-u1', rawUsername: 'dingtalk-u1' });
    expect(
      classifyLegacyUsernameForBackfill({
        username: 'dingtalk-u1',
        hasSso: false,
        hasSaasWecom: false
      })
    ).toEqual({ kind: 'skip' });

    // 邮箱、手机号、root、本地无前缀账号与注销匿名账号全部跳过
    for (const skipped of [
      'root',
      'plainuser',
      'first-last@example.com',
      '13800138000',
      'git-octo-a1B2c3D4-delete',
      'wecom-123-deleted',
      `deleted-${'a'.repeat(32)}`
    ]) {
      expect(
        classifyLegacyUsernameForBackfill({
          username: skipped,
          hasSso: true,
          hasSaasWecom: false
        })
      ).toEqual({ kind: 'skip' });
    }
  });
});

describe('backfillUserExternalAccounts', () => {
  const originalSsoHandler = global.getSsoConfiguredHandler;
  let originalSsoUrl = '';
  let originalWecomSuiteId = '';

  beforeEach(() => {
    const config = getSystemInstanceConfig();
    originalSsoUrl = config.proEnv.ssoUrl;
    originalWecomSuiteId = config.auth.loginProviders.wecom.suiteId;
    config.proEnv.ssoUrl = '';
    config.auth.loginProviders.wecom.suiteId = '';
    global.getSsoConfiguredHandler = undefined;
  });

  afterEach(() => {
    const config = getSystemInstanceConfig();
    config.proEnv.ssoUrl = originalSsoUrl;
    config.auth.loginProviders.wecom.suiteId = originalWecomSuiteId;
    global.getSsoConfiguredHandler = originalSsoHandler;
    vi.restoreAllMocks();
  });

  it('backfills external identities in batches, preserves existing bindings, and stays idempotent on replay', async () => {
    const config = getSystemInstanceConfig();
    config.proEnv.ssoUrl = 'https://sso.example.com';
    config.auth.loginProviders.wecom.suiteId = '';

    const repo = injectRepo(UserAccountRepoToken);

    const [
      rootUser,
      emailUser,
      cancelledUser,
      wechatUser,
      githubUser,
      wecomSsoUser,
      genericSsoUser,
      alreadyBoundUser
    ] = await Promise.all([
      seedRawUser('root'),
      seedRawUser('alice-dev@example.com'),
      seedRawUser('git-gone-a1B2c3D4-delete'),
      seedRawUser('wechat-openid-1'),
      seedRawUser('git-octocat'),
      seedRawUser('wecom-sso-member'),
      seedRawUser('feishu-emp-1'),
      seedRawUser('wecom-already-bound')
    ]);

    // 模拟已通过 Lazy Backfill 精确绑定为 SaaS wecom 的用户：迁移任务不得覆盖或新增第二条绑定。
    await repo.bind({
      data: {
        userId: String(alreadyBoundUser._id),
        type: 'wecom',
        externalId: 'already-bound',
        rawUsername: 'wecom-already-bound'
      }
    });

    const firstRun = createContext();
    await expect(backfillUserExternalAccounts(firstRun.context)).resolves.toEqual({
      scannedCount: 8,
      backfilledCount: 4,
      skippedAmbiguousWecomCount: 0
    });

    await expect(repo.listByUserId({ userId: String(rootUser._id) })).resolves.toEqual([]);
    await expect(repo.listByUserId({ userId: String(emailUser._id) })).resolves.toEqual([]);
    await expect(repo.listByUserId({ userId: String(cancelledUser._id) })).resolves.toEqual([]);

    await expect(
      repo.findByIdentity({ type: 'wechat', externalId: 'openid-1' })
    ).resolves.toMatchObject({
      userId: String(wechatUser._id),
      rawUsername: 'wechat-openid-1'
    });
    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'octocat' })
    ).resolves.toMatchObject({
      userId: String(githubUser._id),
      rawUsername: 'git-octocat'
    });
    await expect(
      repo.findByIdentity({ type: 'sso', externalId: 'wecom-sso-member' })
    ).resolves.toMatchObject({
      userId: String(wecomSsoUser._id),
      rawUsername: 'wecom-sso-member'
    });
    await expect(
      repo.findByIdentity({ type: 'sso', externalId: 'feishu-emp-1' })
    ).resolves.toMatchObject({
      userId: String(genericSsoUser._id),
      rawUsername: 'feishu-emp-1'
    });

    const alreadyBoundRecords = await repo.listByUserId({ userId: String(alreadyBoundUser._id) });
    expect(alreadyBoundRecords).toHaveLength(1);
    expect(alreadyBoundRecords[0]).toMatchObject({
      type: 'wecom',
      externalId: 'already-bound'
    });

    // 原 users.username 保持不变
    const storedGithubUser = await getUsersCollection().findOne({ _id: githubUser._id });
    expect(storedGithubUser?.username).toBe('git-octocat');

    // 重放必须零写入幂等（不产生任何更新或新增绑定）
    const beforeReplay = await repo.listByUserIds({
      userIds: [
        String(wechatUser._id),
        String(githubUser._id),
        String(wecomSsoUser._id),
        String(genericSsoUser._id),
        String(alreadyBoundUser._id)
      ]
    });
    const replay = createContext();
    await expect(backfillUserExternalAccounts(replay.context)).resolves.toEqual({
      scannedCount: 8,
      backfilledCount: 0,
      skippedAmbiguousWecomCount: 0
    });
    const afterReplay = await repo.listByUserIds({
      userIds: [
        String(wechatUser._id),
        String(githubUser._id),
        String(wecomSsoUser._id),
        String(genericSsoUser._id),
        String(alreadyBoundUser._id)
      ]
    });
    expect(afterReplay).toEqual(beforeReplay);
  });

  it('skips ambiguous wecom- users when both SSO and SaaS WeCom are configured and excludes already-bound wecom- users from skippedAmbiguousWecomCount', async () => {
    const config = getSystemInstanceConfig();
    config.proEnv.ssoUrl = 'https://sso.example.com';
    config.auth.loginProviders.wecom.suiteId = 'suite-id';

    const repo = injectRepo(UserAccountRepoToken);
    const [wecomUser, alreadyBoundWecomUser, ssoUser] = await Promise.all([
      seedRawUser('wecom-ambiguous-1'),
      seedRawUser('wecom-already-classified'),
      seedRawUser('oidc-user-1')
    ]);
    await repo.bind({
      data: {
        userId: String(alreadyBoundWecomUser._id),
        type: 'wecom',
        externalId: 'already-classified',
        rawUsername: 'wecom-already-classified'
      }
    });

    const run = createContext();
    await expect(backfillUserExternalAccounts(run.context)).resolves.toEqual({
      scannedCount: 3,
      backfilledCount: 1,
      skippedAmbiguousWecomCount: 1
    });

    await expect(repo.listByUserId({ userId: String(wecomUser._id) })).resolves.toEqual([]);
    await expect(
      repo.listByUserId({ userId: String(alreadyBoundWecomUser._id) })
    ).resolves.toHaveLength(1);
    await expect(
      repo.findByIdentity({ type: 'sso', externalId: 'oidc-user-1' })
    ).resolves.toMatchObject({ userId: String(ssoUser._id) });
  });

  it('isolates identity conflicts into failedRecords and heals on retry after conflict resolution', async () => {
    const repo = injectRepo(UserAccountRepoToken);
    const [ownerUser, conflictingUser, healthyUser] = await Promise.all([
      seedRawUser('owner-local'),
      seedRawUser('git-shared-id'),
      seedRawUser('google-healthy-1')
    ]);

    // 预置一条属于 ownerUser 的 (github, shared-id) 绑定，制造跨用户唯一键冲突。
    await repo.bind({
      data: {
        userId: String(ownerUser._id),
        type: 'github',
        externalId: 'shared-id'
      }
    });

    const run = createContext();
    await expect(backfillUserExternalAccounts(run.context)).rejects.toThrow(
      'Some users failed to backfill external account bindings'
    );

    expect(run.failures()).toEqual([
      expect.objectContaining({
        stageKey: 'users',
        data: { id: String(conflictingUser._id) }
      })
    ]);
    // 同批正常用户不受冲突阻塞
    await expect(
      repo.findByIdentity({ type: 'google', externalId: 'healthy-1' })
    ).resolves.toMatchObject({ userId: String(healthyUser._id) });

    // 管理员修复冲突（删除误绑定的旧归属）后，从原 checkpoint 重试应自动自愈并通过校验。
    await repo.deleteByUserId({ userId: String(ownerUser._id) });
    await expect(backfillUserExternalAccounts(run.context)).resolves.toEqual({
      scannedCount: 3,
      backfilledCount: 2,
      skippedAmbiguousWecomCount: 0
    });
    expect(run.failures()).toEqual([]);
    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'shared-id' })
    ).resolves.toMatchObject({ userId: String(conflictingUser._id) });
  });

  it('heals missing bindings detected during validation stage on retry', async () => {
    const repo = injectRepo(UserAccountRepoToken);
    const githubUser = await seedRawUser('git-validate-heal');

    const run = createContext();
    // 模拟在回填阶段之后、校验阶段读取之前该用户的绑定被意外删除：首次运行校验失败，重试自动补齐。
    let droppedOnce = false;
    run.context.reportProgress.mockImplementation(async (progress) => {
      if (!droppedOnce && progress.key === 'validation' && progress.status === 'running') {
        droppedOnce = true;
        await repo.deleteByUserId({ userId: String(githubUser._id) });
      }
    });

    await expect(backfillUserExternalAccounts(run.context)).rejects.toThrow(
      'User external account backfill validation failed'
    );
    expect(run.failures()).toEqual([
      expect.objectContaining({
        stageKey: 'validation',
        data: { id: String(githubUser._id) }
      })
    ]);

    await expect(backfillUserExternalAccounts(run.context)).resolves.toEqual({
      scannedCount: 1,
      backfilledCount: 2,
      skippedAmbiguousWecomCount: 0
    });
    expect(run.failures()).toEqual([]);
    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'validate-heal' })
    ).resolves.toMatchObject({ userId: String(githubUser._id) });
  });

  it('propagates transient storage errors instead of recording them as per-user data conflicts', async () => {
    const repo = injectRepo(UserAccountRepoToken);
    await seedRawUser('git-transient-1');
    // Ensure model is bound before spying on underlying collection write
    await repo.findByIdentity({ type: 'github', externalId: 'warmup' });

    const model = connectionMongo.models.user_external_accounts;
    const transientError = new Error('transient network timeout');
    const insertManySpy = vi
      .spyOn(model.collection, 'insertMany')
      .mockRejectedValueOnce(transientError);

    const run = createContext();
    try {
      await expect(backfillUserExternalAccounts(run.context)).rejects.toThrow(
        'transient network timeout'
      );
      expect(run.failures()).toEqual([]);
      expect(run.context.reportFailedRecords).not.toHaveBeenCalled();
    } finally {
      insertManySpy.mockRestore();
    }
  });

  it('resumes from saved checkpoint after mid-run interruption and completes remaining batches', async () => {
    const repo = injectRepo(UserAccountRepoToken);
    const u1 = await seedRawUser('git-resume-1');
    const u2 = await seedRawUser('git-resume-2');
    const u3 = await seedRawUser('google-resume-3');
    const u4 = await seedRawUser('microsoft-resume-4');

    const run = createContext();
    // systemMigrationBatchSize=2：首个批次落盘 checkpoint 后模拟进程中断，验证断点续跑不会重复扫描前批并完成剩余批次。
    run.context.assertActive.mockImplementation(async () => {
      if ((run.checkpoint() as { scanned?: number } | undefined)?.scanned === 2) {
        throw new Error('simulated worker restart');
      }
    });

    await expect(backfillUserExternalAccounts(run.context)).rejects.toThrow(
      'simulated worker restart'
    );
    expect(run.checkpoint()).toMatchObject({
      lastId: String(u2._id),
      scanned: 2,
      backfilled: 2,
      completed: false
    });
    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'resume-1' })
    ).resolves.toMatchObject({
      userId: String(u1._id)
    });
    await expect(
      repo.findByIdentity({ type: 'google', externalId: 'resume-3' })
    ).resolves.toBeNull();

    run.context.assertActive.mockResolvedValue(undefined);
    await expect(backfillUserExternalAccounts(run.context)).resolves.toEqual({
      scannedCount: 4,
      backfilledCount: 4,
      skippedAmbiguousWecomCount: 0
    });

    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'resume-1' })
    ).resolves.toMatchObject({
      userId: String(u1._id)
    });
    await expect(
      repo.findByIdentity({ type: 'github', externalId: 'resume-2' })
    ).resolves.toMatchObject({
      userId: String(u2._id)
    });
    await expect(
      repo.findByIdentity({ type: 'google', externalId: 'resume-3' })
    ).resolves.toMatchObject({
      userId: String(u3._id)
    });
    await expect(
      repo.findByIdentity({ type: 'microsoft', externalId: 'resume-4' })
    ).resolves.toMatchObject({
      userId: String(u4._id)
    });
  });
});
