import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import type {
  AgentSkillsVersionDTO,
  AgentSkillsVersionRepository
} from '@fastgpt/dal/db/repos/agentSkillsVersion/repo.type';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { createManagedDbSession } from '@fastgpt/dal/db/transaction';
import type { DbSession } from '@fastgpt/dal/db/types';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const versionRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillsVersionRepository, 'create'>> => ({})
);
const sandboxRepoOverrides = vi.hoisted(
  (): Partial<Pick<SandboxInstanceRepository, 'updateRunningBySandboxId'>> => ({})
);

const mocks = vi.hoisted(() => ({
  getRunningSkillEditSandbox: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  runInTransaction: vi.fn(),
  packageAndUploadSkillTarZstInSandbox: vi.fn(),
  removeSkillPackageTTL: vi.fn(),
  updateRunningBySandboxId: vi.fn<SandboxInstanceRepository['updateRunningBySandboxId']>(),
  updateCurrentVersion: vi.fn(),
  withSandboxLease: vi.fn()
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/logger')>();
  return {
    ...actual,
    getLogger: () => mocks.logger
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.withSandboxLease
}));

vi.mock('@fastgpt/dal/db/transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/dal/db/transaction')>();
  return {
    ...actual,
    runInTransaction: mocks.runInTransaction
  };
});

vi.mock('@fastgpt/service/core/ai/skill/manage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/core/ai/skill/manage')>();
  return {
    ...actual,
    updateCurrentVersion: mocks.updateCurrentVersion
  };
});

vi.mock('@fastgpt/service/core/ai/skill/package/storage', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/skill/package/storage')>();
  return {
    ...actual,
    removeSkillPackageTTL: mocks.removeSkillPackageTTL
  };
});

vi.mock(
  '@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime')
      >();
    return {
      ...actual,
      getRunningSkillEditSandbox: mocks.getRunningSkillEditSandbox,
      packageAndUploadSkillTarZstInSandbox: mocks.packageAndUploadSkillTarZstInSandbox
    };
  }
);

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withVersionMock = createDalRepoContainerMock({
    actual,
    tokenName: 'AgentSkillsVersionRepository',
    overrides: versionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withVersionMock,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});

import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ConnectionError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { markSandboxErrorRecorded } from '@fastgpt/service/core/ai/sandbox/observability/events';
import { saveDeploySkillFromSandbox } from '@fastgpt/service/core/ai/sandbox/application/skillEdit/deploy';

const createMockVersionResult = (
  overrides: Partial<AgentSkillsVersionDTO> = {}
): AgentSkillsVersionDTO => ({
  _id: 'version-1',
  skillId: 'skill-1',
  tmbId: 'tmb-1',
  versionName: 'v1',
  storageKey: 'agent-skills/team-1/skill-1/version-1.tar.zst',
  runtimeSkills: [],
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides
});

describe('saveDeploySkillFromSandbox', () => {
  let createVersionMock: ReturnType<typeof vi.fn<AgentSkillsVersionRepository['create']>>;
  let managedTx: ReturnType<typeof createManagedDbSession> | undefined;
  let activeTx: DbSession;

  beforeEach(() => {
    resetDalRepoOverrides(versionRepoOverrides);
    vi.clearAllMocks();

    managedTx = createManagedDbSession({
      dialect: 'mongo',
      datasource: 'main',
      nativeTx: {}
    });
    activeTx = managedTx.session;

    createVersionMock = vi
      .fn<AgentSkillsVersionRepository['create']>()
      .mockResolvedValue(createMockVersionResult());
    versionRepoOverrides.create = createVersionMock;

    mocks.withSandboxLease.mockImplementation(async ({ fn }) =>
      fn({ signal: new AbortController().signal, assertValid: vi.fn() })
    );
    mocks.getRunningSkillEditSandbox.mockResolvedValue({
      sandboxId: 'sandbox-1',
      instanceId: 'remote-1',
      provider: 'opensandbox',
      teamId: 'team-1'
    });
    mocks.packageAndUploadSkillTarZstInSandbox.mockResolvedValue({
      storageInfo: {
        key: 'agent-skills/team-1/skill-1/version-1.tar.zst'
      },
      runtimeSkills: [
        {
          name: 'runtime-skill',
          description: 'Runtime skill',
          path: 'skills/runtime-skill/SKILL.md'
        }
      ]
    });
    resetDalRepoOverrides(sandboxRepoOverrides);
    mocks.runInTransaction.mockImplementation(async (fn: (tx: DbSession) => Promise<unknown>) =>
      fn(activeTx)
    );
    sandboxRepoOverrides.updateRunningBySandboxId = mocks.updateRunningBySandboxId;
    mocks.updateCurrentVersion.mockResolvedValue(true);
    mocks.removeSkillPackageTTL.mockResolvedValue(undefined);
    mocks.updateRunningBySandboxId.mockResolvedValue({
      _id: '68ad85a7463006c963799a01',
      provider: 'opensandbox',
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1',
      userId: 'skillEdit',
      status: 'running',
      lastActiveAt: new Date('2026-01-01T00:00:00.000Z')
    });
  });

  afterEach(() => {
    managedTx?.dispose('aborted');
    managedTx = undefined;
  });

  it('keeps the uploaded package TTL when the skill was deleted before version linking', async () => {
    mocks.updateCurrentVersion.mockResolvedValueOnce(false);

    await expect(
      saveDeploySkillFromSandbox({
        skillId: 'skill-1',
        teamId: 'team-1',
        tmbId: 'tmb-1'
      })
    ).rejects.toThrow(SkillErrEnum.unExist);

    expect(mocks.packageAndUploadSkillTarZstInSandbox).toHaveBeenCalled();
    expect(mocks.getRunningSkillEditSandbox).toHaveBeenCalledWith({
      skillId: 'skill-1',
      teamId: 'team-1'
    });
    expect(createVersionMock).not.toHaveBeenCalled();
    expect(mocks.removeSkillPackageTTL).not.toHaveBeenCalled();
  });

  it('touches the sandbox versionId after deploy only when archive state has not changed', async () => {
    await expect(
      saveDeploySkillFromSandbox({
        skillId: 'skill-1',
        teamId: 'team-1',
        tmbId: 'tmb-1'
      })
    ).resolves.toMatchObject({
      skillId: 'skill-1',
      storageKey: 'agent-skills/team-1/skill-1/version-1.tar.zst'
    });

    expect(mocks.updateRunningBySandboxId).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: 'skill-1',
        userId: 'skillEdit',
        touchActive: true,
        versionId: expect.any(String)
      })
    );
    expect(mocks.updateCurrentVersion).toHaveBeenCalledWith({
      skillId: 'skill-1',
      currentVersionId: expect.any(String),
      runtimeSkills: [
        {
          name: 'runtime-skill',
          description: 'Runtime skill',
          path: 'skills/runtime-skill/SKILL.md'
        }
      ],
      updateTime: expect.any(Date),
      tx: activeTx
    });
    expect(createVersionMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        id: expect.any(String),
        skillId: 'skill-1',
        tmbId: 'tmb-1',
        storageKey: 'agent-skills/team-1/skill-1/version-1.tar.zst',
        runtimeSkills: [
          {
            name: 'runtime-skill',
            description: 'Runtime skill',
            path: 'skills/runtime-skill/SKILL.md'
          }
        ],
        createdAt: expect.any(Date)
      }),
      tx: activeTx
    });
  });

  it('rejects when no running edit sandbox exists for the deploying team', async () => {
    mocks.getRunningSkillEditSandbox.mockResolvedValueOnce(undefined);

    await expect(
      saveDeploySkillFromSandbox({
        skillId: 'skill-1',
        teamId: 'team-1',
        tmbId: 'tmb-1'
      })
    ).rejects.toThrow(SkillErrEnum.editSandboxNotRunning);

    expect(mocks.packageAndUploadSkillTarZstInSandbox).not.toHaveBeenCalled();
  });

  it('rethrows UserError and wraps unexpected failures as non-UserError deployFailed', async () => {
    mocks.packageAndUploadSkillTarZstInSandbox.mockRejectedValueOnce(
      new UserError(SkillErrEnum.missingSkillMd)
    );
    await expect(
      saveDeploySkillFromSandbox({ skillId: 'skill-1', teamId: 'team-1', tmbId: 'tmb-1' })
    ).rejects.toThrow(SkillErrEnum.missingSkillMd);

    mocks.packageAndUploadSkillTarZstInSandbox.mockRejectedValueOnce(new Error('S3 timeout'));
    const packageErr = await saveDeploySkillFromSandbox({
      skillId: 'skill-1',
      teamId: 'team-1',
      tmbId: 'tmb-1'
    }).catch((err) => err);
    expect(packageErr).toBeInstanceOf(Error);
    expect(packageErr).not.toBeInstanceOf(UserError);
    expect(packageErr.message).toBe(SkillErrEnum.deployFailed);
  });

  it('skips duplicate error logs when already recorded and sanitizes SandboxApiException rawBody otherwise', async () => {
    const recordedErr = new ConnectionError('package failed', {
      cause: new SandboxApiException({
        message: 'upstream failed',
        statusCode: 504,
        rawBody: 'RECORDED_RAW_BODY_SECRET',
        error: { code: 'KUBERNETES::POD_READY_TIMEOUT', message: 'Pod ready timeout' }
      })
    });
    markSandboxErrorRecorded(recordedErr);
    mocks.packageAndUploadSkillTarZstInSandbox.mockRejectedValueOnce(recordedErr);

    await expect(
      saveDeploySkillFromSandbox({ skillId: 'skill-1', teamId: 'team-1', tmbId: 'tmb-1' })
    ).rejects.toThrow(SkillErrEnum.deployFailed);
    expect(mocks.logger.error).not.toHaveBeenCalled();

    const unrecordedErr = new ConnectionError('package failed', {
      cause: new SandboxApiException({
        message: 'upstream failed',
        statusCode: 502,
        rawBody: 'UNRECORDED_RAW_BODY_SECRET',
        error: { code: 'UPSTREAM::BAD_GATEWAY', message: 'Bad Gateway' }
      })
    });
    mocks.packageAndUploadSkillTarZstInSandbox.mockRejectedValueOnce(unrecordedErr);

    await expect(
      saveDeploySkillFromSandbox({ skillId: 'skill-1', teamId: 'team-1', tmbId: 'tmb-1' })
    ).rejects.toThrow(SkillErrEnum.deployFailed);

    expect(mocks.logger.error).toHaveBeenCalledTimes(1);
    const [message, payload] = mocks.logger.error.mock.calls[0] as [
      string,
      Record<string, unknown>
    ];
    expect(message).toBe('[Sandbox] Failed to package skill for deploy');
    expect(typeof payload.error).toBe('string');
    expect(payload.error).toContain('[502 UPSTREAM::BAD_GATEWAY] Bad Gateway');
    expect(JSON.stringify(payload)).not.toContain('UNRECORDED_RAW_BODY_SECRET');
  });
});
