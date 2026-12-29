import {
  AgentSkillCreationStatusEnum,
  AgentSkillSourceEnum,
  AgentSkillTypeEnum
} from '@fastgpt/global/core/ai/skill/constants';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { createDefaultInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import type {
  AgentSkillDTO,
  AgentSkillRepository
} from '@fastgpt/dal/db/repos/agentSkill/repo.type';
import type {
  AgentSkillsVersionDTO,
  AgentSkillsVersionRepository
} from '@fastgpt/dal/db/repos/agentSkillsVersion/repo.type';
import type { SandboxInstanceRepository } from '@fastgpt/dal/db/repos/sandboxInstance/repo.type';
import { createTarZstStream, type TarEntry } from '@fastgpt/service/common/file/tarZst';
import { SandboxNotFoundError } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { resetDalRepoOverrides } from '@fastgpt/service/test/utils/dalRepoMock';

const encodeTarZst = (entries: TarEntry[]) => buffer(createTarZstStream(entries));

const agentSkillRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillRepository, 'findActiveById'>> => ({})
);
const versionRepoOverrides = vi.hoisted(
  (): Partial<Pick<AgentSkillsVersionRepository, 'findByIdAndSkillId'>> => ({})
);
const sandboxRepoOverrides = vi.hoisted(
  (): Partial<
    Pick<
      SandboxInstanceRepository,
      'findBySandboxIdAndSource' | 'findBySource' | 'updateRunningBySandboxId'
    >
  > => ({})
);

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  findActiveSkillById: vi.fn<AgentSkillRepository['findActiveById']>(),
  packSandboxDirectory: vi.fn(),
  uploadSkillPackageStream: vi.fn(),
  connectToOpenSandbox: vi.fn(),
  disconnectSandbox: vi.fn(),
  getSandboxClient: vi.fn(),
  findSandboxInstanceBySandboxIdAndSource:
    vi.fn<SandboxInstanceRepository['findBySandboxIdAndSource']>(),
  findSandboxInstanceBySource: vi.fn<SandboxInstanceRepository['findBySource']>(),
  updateSandboxInstanceRecordBySandboxId:
    vi.fn<SandboxInstanceRepository['updateRunningBySandboxId']>(),
  assertSandboxAvailable: vi.fn(),
  prepareSandbox: vi.fn(),
  preparePackageMirrors: vi.fn(),
  prepareWorkDirectory: vi.fn(),
  emptyWorkDirectory: vi.fn(),
  deploySkillPackage: vi.fn(),
  withSandboxLease: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  const withSkillMock = createDalRepoContainerMock({
    actual,
    tokenName: 'AgentSkillRepository',
    overrides: agentSkillRepoOverrides
  });
  const withVersionMock = createDalRepoContainerMock({
    actual: withSkillMock,
    tokenName: 'AgentSkillsVersionRepository',
    overrides: versionRepoOverrides
  });
  return createDalRepoContainerMock({
    actual: withVersionMock,
    tokenName: 'SandboxInstanceRepository',
    overrides: sandboxRepoOverrides
  });
});

vi.mock('@fastgpt/service/core/ai/skill/package/constants', () => ({
  DEFAULT_GITIGNORE_CONTENT: '.venv/\nnode_modules/\n'
}));

vi.mock('@fastgpt/service/core/ai/skill/package/storage', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@fastgpt/service/core/ai/skill/package/storage')>();
  return {
    ...actual,
    uploadSkillPackageStream: mocks.uploadSkillPackageStream
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/application/ideAgent', () => ({
  packSandboxDirectory: mocks.packSandboxDirectory
}));

vi.mock('@fastgpt/service/core/ai/skill/edit/config', () => ({
  EDIT_DEBUG_SANDBOX_CHAT_ID: 'edit-debug',
  getEditDebugSandboxId: (skillId: string) => `edit-debug-${skillId}`
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/config', () => ({
  getOpenSandboxRuntimeConfig: vi.fn(({ createConfig }) => ({
    clientConfig: {
      baseUrl: 'http://opensandbox.local',
      apiKey: 'key',
      runtime: 'kubernetes',
      useServerProxy: true
    },
    image: 'runtime-image:v2',
    createConfig: {
      image: 'runtime-image:v2',
      ...createConfig
    }
  }))
}));

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile', () => ({
  getSandboxStaticRuntimePaths: () => ({
    workDirectory: '/workspace',
    homeDirectory: '/home/sandbox',
    skillsRootPath: '/workspace/skills',
    builtinSkillsRootPath: '/var/lib/fastgpt-runtime/skills'
  })
}));

vi.mock(
  '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox')
    >()),
    connectToOpenSandbox: mocks.connectToOpenSandbox,
    disconnectSandbox: mocks.disconnectSandbox
  })
);

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('@fastgpt/service/core/ai/sandbox/application/runtime/client')
  >()),
  getSandboxClient: mocks.getSandboxClient
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => mocks.logger
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/availability', () => ({
  assertSandboxAvailable: mocks.assertSandboxAvailable
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/prepare', () => ({
  prepareSandbox: mocks.prepareSandbox,
  preparePackageMirrors: mocks.preparePackageMirrors,
  prepareWorkDirectory: mocks.prepareWorkDirectory,
  emptyWorkDirectory: mocks.emptyWorkDirectory
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/skill/prepare', () => ({
  deploySkillPackage: mocks.deploySkillPackage
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/lease', () => ({
  withSandboxLease: mocks.withSandboxLease
}));

import { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import {
  getRunningSkillEditSandbox,
  getSkillEditRuntimeContext,
  initSkillEditRuntimeSandbox,
  packageAndUploadSkillTarZstInSandbox,
  streamSkillEditWorkspaceZip,
  type SkillEditRuntimeContext
} from '@fastgpt/service/core/ai/sandbox/application/skillEdit/runtime';

const createResource = (status = 'running', overrides: Record<string, unknown> = {}) =>
  ({
    _id: 'instance-1',
    provider: 'opensandbox',
    sandboxId: 'edit-debug-skill-1',
    sourceType: ChatSourceTypeEnum.skillEdit,
    sourceId: 'skill-1',
    status,
    lastActiveAt: new Date(),
    image: 'runtime-image:v2',
    versionId: 'version-1',
    ...overrides
  }) as any;

const createMockSkill = (overrides: Partial<AgentSkillDTO> = {}): AgentSkillDTO => ({
  _id: 'skill-1',
  parentId: null,
  type: AgentSkillTypeEnum.skill,
  inheritPermission: true,
  source: AgentSkillSourceEnum.personal,
  name: 'Test skill',
  description: '',
  teamId: 'team-1',
  tmbId: 'tmb-1',
  category: [],
  createTime: new Date('2026-01-01T00:00:00.000Z'),
  updateTime: new Date('2026-01-01T00:00:00.000Z'),
  deleteTime: null,
  currentVersionId: 'version-1',
  currentRuntimeSkills: [],
  creationStatus: AgentSkillCreationStatusEnum.ready,
  ...overrides
});

const createMockVersion = (
  overrides: Partial<AgentSkillsVersionDTO> = {}
): AgentSkillsVersionDTO => ({
  _id: 'version-1',
  skillId: 'skill-1',
  tmbId: 'tmb-1',
  versionName: '',
  storageKey: 'storage-key',
  runtimeSkills: [],
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  ...overrides
});

const createContext = (
  params: {
    existingInstance?: SkillEditRuntimeContext['existingInstance'];
  } = {}
): SkillEditRuntimeContext => ({
  skillId: 'skill-1',
  teamId: 'team-1',
  createConfig: { image: 'runtime-image:v2' },
  runtimeImage: 'runtime-image:v2',
  currentVersion: createMockVersion(),
  sessionId: 'edit-debug-skill-1',
  targetVersionId: 'version-1',
  existingInstance: params.existingInstance ?? null
});

const createPackageSandbox = () => ({
  readFiles: vi.fn(async () => [{ path: '/workspace/.gitignore', content: '*.tmp\n', error: null }])
});

describe('skillEdit streaming packaging', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.findBySandboxIdAndSource = mocks.findSandboxInstanceBySandboxIdAndSource;
    sandboxRepoOverrides.findBySource = mocks.findSandboxInstanceBySource;
    sandboxRepoOverrides.updateRunningBySandboxId = mocks.updateSandboxInstanceRecordBySandboxId;
    (global as any).systemInstanceConfig = createDefaultInstanceConfig();
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    mocks.withSandboxLease.mockImplementation(async ({ fn }) =>
      fn({ signal: new AbortController().signal, assertValid: vi.fn() })
    );
  });

  it('streams POST /archive/pack directly to S3, validates workspace, and extracts runtimeSkills', async () => {
    const sandbox = createPackageSandbox();
    mocks.connectToOpenSandbox.mockResolvedValueOnce(sandbox);

    const tarZstBuffer = await encodeTarZst([
      { path: 'skills/', type: 'directory', mode: 0o755 },
      { path: 'skills/demo/', type: 'directory', mode: 0o755 },
      {
        path: 'skills/demo/SKILL.md',
        type: 'file',
        mode: 0o644,
        content: Buffer.from('---\nname: demo\ndescription: Demo skill\n---\n')
      },
      {
        path: 'skills/demo/data.bin',
        type: 'file',
        mode: 0o644,
        content: Buffer.alloc(64 * 1024, 9)
      }
    ]);

    mocks.packSandboxDirectory.mockResolvedValueOnce(Readable.from([tarZstBuffer]));
    let uploadedKeyStreamBuffer: Buffer | undefined;
    mocks.uploadSkillPackageStream.mockImplementationOnce(async ({ packageStream }) => {
      const chunks: Buffer[] = [];
      for await (const chunk of packageStream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      uploadedKeyStreamBuffer = Buffer.concat(chunks);
      return { key: 'agent-skills/team-1/skill-1/version-1.tar.zst' };
    });

    const result = await packageAndUploadSkillTarZstInSandbox({
      teamId: 'team-1',
      skillId: 'skill-1',
      packageObjectId: 'version-1',
      sandboxId: 'sandbox-1',
      instanceId: 'remote-osb-1'
    });

    expect(mocks.connectToOpenSandbox).toHaveBeenCalledWith({
      sandboxId: 'sandbox-1',
      remoteSandboxId: 'remote-osb-1'
    });
    expect(mocks.packSandboxDirectory).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox,
        targetDirectory: '/workspace',
        skipSymlinks: true,
        excludePatterns: expect.arrayContaining(['.fastgpt/', '*.tmp', 'node_modules/'])
      })
    );
    expect(uploadedKeyStreamBuffer).toEqual(tarZstBuffer);
    expect(result).toEqual({
      storageInfo: { key: 'agent-skills/team-1/skill-1/version-1.tar.zst' },
      runtimeSkills: [
        {
          name: 'demo',
          description: 'Demo skill',
          path: 'skills/demo/SKILL.md'
        }
      ]
    });
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(sandbox);
  });

  it('relies on upload TTL instead of deleting S3 object when no SKILL.md exists at any depth', async () => {
    const sandbox = createPackageSandbox();
    mocks.connectToOpenSandbox.mockResolvedValueOnce(sandbox);

    const invalidTarZst = await encodeTarZst([
      { path: 'skills/', type: 'directory', mode: 0o755 },
      { path: 'skills/no-skill-md/', type: 'directory', mode: 0o755 },
      {
        path: 'skills/no-skill-md/README.md',
        type: 'file',
        mode: 0o644,
        content: Buffer.from('x')
      }
    ]);

    mocks.packSandboxDirectory.mockResolvedValueOnce(Readable.from([invalidTarZst]));
    mocks.uploadSkillPackageStream.mockImplementationOnce(async ({ packageStream }) => {
      for await (const _chunk of packageStream) {
        // consume stream
      }
      return { key: 'agent-skills/team-1/skill-1/orphan-v.tar.zst' };
    });

    const err = await packageAndUploadSkillTarZstInSandbox({
      teamId: 'team-1',
      skillId: 'skill-1',
      packageObjectId: 'orphan-v',
      sandboxId: 'sandbox-1'
    }).catch((error) => error);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(SkillErrEnum.missingSkillMd);
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(sandbox);
  });

  it('throws archiveEmpty as UserError when container pack returns 204', async () => {
    const sandbox = createPackageSandbox();
    mocks.connectToOpenSandbox.mockResolvedValueOnce(sandbox);
    mocks.packSandboxDirectory.mockResolvedValueOnce(null);

    const err = await packageAndUploadSkillTarZstInSandbox({
      teamId: 'team-1',
      skillId: 'skill-1',
      packageObjectId: 'empty-v',
      sandboxId: 'sandbox-1'
    }).catch((error) => error);

    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(SkillErrEnum.archiveEmpty);
    expect(mocks.logger.error).not.toHaveBeenCalled();
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(sandbox);
  });

  it('rejects unexpected symlink entries during publish as defense-in-depth', async () => {
    const sandbox = createPackageSandbox();
    mocks.connectToOpenSandbox.mockResolvedValueOnce(sandbox);

    const maliciousTarZst = await encodeTarZst([
      { path: 'skills/', type: 'directory', mode: 0o755 },
      { path: 'skills/demo/', type: 'directory', mode: 0o755 },
      {
        path: 'skills/demo/SKILL.md',
        type: 'symlink',
        linkname: '../../../etc/passwd',
        mode: 0o777
      }
    ]);
    mocks.packSandboxDirectory.mockResolvedValueOnce(Readable.from([maliciousTarZst]));
    mocks.uploadSkillPackageStream.mockImplementationOnce(async ({ packageStream }) => {
      for await (const _chunk of packageStream) {
        // consume stream
      }
      return { key: 'agent-skills/team-1/skill-1/orphan-symlink.tar.zst' };
    });

    const err = await packageAndUploadSkillTarZstInSandbox({
      teamId: 'team-1',
      skillId: 'skill-1',
      packageObjectId: 'orphan-symlink',
      sandboxId: 'sandbox-1'
    }).catch((error) => error);
    expect(err).toBeInstanceOf(UserError);
    expect(err.message).toBe(SkillErrEnum.archiveSymlinkNotAllowed);
  });

  it('exports full workspace without gitignore rules, without requiring SKILL.md, and skips symlinks', async () => {
    const opensandbox = { id: 'remote-export-1', readFiles: vi.fn() };
    const runWithRecovery = vi.fn(async (fn: () => Promise<unknown>) => fn());
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { teamId: 'team-1', instanceId: 'remote-export-1' })
    );
    mocks.getSandboxClient.mockResolvedValueOnce({
      opensandbox,
      runWithRecovery
    });

    const tarZstBuffer = await encodeTarZst([
      { path: '.venv/', type: 'directory', mode: 0o755 },
      { path: '.venv/bin/python', type: 'symlink', linkname: '/usr/bin/python3', mode: 0o777 },
      { path: 'notes.txt', type: 'file', mode: 0o644, content: Buffer.from('hello') }
    ]);
    mocks.packSandboxDirectory.mockResolvedValueOnce(Readable.from([tarZstBuffer]));

    const { PassThrough } = await import('node:stream');
    const makeExportOutput = (onAppend?: (name: string) => void) => {
      const outputStream = new PassThrough();
      outputStream.resume();
      return {
        outputStream,
        createArchive: () => {
          const archiveStream = new PassThrough();
          return Object.assign(archiveStream, {
            append: (src: Buffer | Readable, data: { name: string }) => {
              onAppend?.(data.name);
              if (Buffer.isBuffer(src)) {
                queueMicrotask(() => archiveStream.emit('entry'));
              } else {
                src.once('end', () => archiveStream.emit('entry'));
                src.resume();
              }
            },
            finalize: () => {
              archiveStream.end();
            }
          });
        }
      };
    };

    const appended: string[] = [];
    let headersReady = false;
    await streamSkillEditWorkspaceZip({
      skillId: 'skill-1',
      teamId: 'team-1',
      ...makeExportOutput((name) => appended.push(name)),
      onHeadersReady: () => {
        headersReady = true;
      }
    });

    expect(headersReady).toBe(true);
    expect(opensandbox.readFiles).not.toHaveBeenCalled();
    expect(mocks.packSandboxDirectory).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: opensandbox,
        targetDirectory: '/workspace',
        excludePatterns: ['package.zip', '.fastgpt/'],
        skipSymlinks: true
      })
    );
    expect(appended).toEqual(['.venv/', 'notes.txt']);
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(opensandbox);

    // Recoverable disconnect whose runtime recovery rejects with editSandboxNotRunning (PVC loss cleared versionId)
    // resyncs via in-lease initSkillEditRuntimeSandbox and exports v2; ordinary HTTP 404 aborts without headers or stale output.
    vi.clearAllMocks();
    const skillQuery = {
      sandboxId: 'edit-debug-skill-1',
      sourceType: ChatSourceTypeEnum.skillEdit,
      sourceId: 'skill-1',
      userId: ChatSourceTypeEnum.skillEdit,
      chatId: 'edit-debug'
    };
    const makeOpenBox = (remoteSandboxId: string) =>
      new OpenSandboxClient(
        {
          baseUrl: 'http://opensandbox.local',
          apiKey: 'key',
          sessionId: skillQuery.sandboxId,
          remoteSandboxId
        },
        { image: 'runtime-image:v2' }
      );
    const oldBox = makeOpenBox('remote-export-old');
    const newBox = makeOpenBox('remote-export-v2');
    const makeRealExportClient = (box: OpenSandboxClient, onRecover: () => Promise<never>) =>
      new SandboxClient({
        query: skillQuery,
        runtime: {
          resource: createResource('running', { teamId: 'team-1', instanceId: box.id }),
          opensandbox: box
        },
        prepare: async (conn, opts) => (opts?.verifyHealth ? onRecover() : conn)
      });

    const clearedDoc = createResource('archived', { teamId: 'team-1', versionId: '' });
    const syncedDoc = createResource('running', {
      teamId: 'team-1',
      instanceId: newBox.id,
      versionId: 'version-1'
    });
    agentSkillRepoOverrides.findActiveById = vi.fn(async () => createMockSkill());
    versionRepoOverrides.findByIdAndSkillId = vi.fn(async () => createMockVersion());
    mocks.assertSandboxAvailable.mockResolvedValue(undefined);
    mocks.findSandboxInstanceBySource.mockResolvedValueOnce(clearedDoc);
    mocks.findSandboxInstanceBySandboxIdAndSource
      .mockResolvedValueOnce(createResource('running', { teamId: 'team-1', instanceId: oldBox.id }))
      .mockResolvedValueOnce(clearedDoc)
      .mockResolvedValueOnce(syncedDoc);
    const recoverRejected = vi.fn(async () => {
      throw new UserError(SkillErrEnum.editSandboxNotRunning);
    });
    mocks.getSandboxClient
      .mockResolvedValueOnce(makeRealExportClient(oldBox, recoverRejected))
      .mockResolvedValueOnce({ opensandbox: newBox, delete: vi.fn(async () => undefined) })
      .mockResolvedValueOnce(makeRealExportClient(newBox, recoverRejected));
    const noopStep = vi.fn(async (ctx: unknown) => ctx);
    [
      mocks.preparePackageMirrors,
      mocks.prepareWorkDirectory,
      mocks.emptyWorkDirectory,
      mocks.deploySkillPackage
    ].forEach((fn) => fn.mockReturnValue(noopStep));
    mocks.prepareSandbox.mockImplementation(
      async (ctx: unknown, ...steps: Array<(c: unknown) => Promise<unknown>>) => {
        let cur = ctx;
        for (const step of steps) cur = await step(cur);
        return cur;
      }
    );
    mocks.updateSandboxInstanceRecordBySandboxId.mockResolvedValue(syncedDoc);
    const v2TarZst = await encodeTarZst([
      { path: 'version.txt', type: 'file', mode: 0o644, content: Buffer.from('v2') }
    ]);
    mocks.packSandboxDirectory
      .mockRejectedValueOnce(new SandboxNotFoundError('container gone'))
      .mockResolvedValueOnce(Readable.from([v2TarZst]));

    const v2Entries: string[] = [];
    const onRecoverHeaders = vi.fn();
    await streamSkillEditWorkspaceZip({
      skillId: 'skill-1',
      teamId: 'team-1',
      ...makeExportOutput((name) => v2Entries.push(name)),
      onHeadersReady: onRecoverHeaders
    });
    expect(recoverRejected).toHaveBeenCalledTimes(1);
    expect(mocks.deploySkillPackage).toHaveBeenCalledTimes(1);
    expect(v2Entries).toEqual(['version.txt']);
    expect(onRecoverHeaders).toHaveBeenCalledTimes(1);
    expect(mocks.packSandboxDirectory).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandbox: newBox })
    );

    // Ordinary HTTP 404 Error from ideAgent is non-recoverable -> aborts immediately without recover, re-init, or headers
    vi.clearAllMocks();
    const nonRecoverRejected = vi.fn(async () => {
      throw new Error('should not recover on ordinary 404');
    });
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(syncedDoc);
    mocks.getSandboxClient.mockResolvedValueOnce(makeRealExportClient(newBox, nonRecoverRejected));
    mocks.packSandboxDirectory.mockRejectedValueOnce(
      new Error('IDE Agent /archive/pack failed (404)')
    );
    const abortedEntries: string[] = [];
    const onAbortHeaders = vi.fn();
    await expect(
      streamSkillEditWorkspaceZip({
        skillId: 'skill-1',
        teamId: 'team-1',
        ...makeExportOutput((name) => abortedEntries.push(name)),
        onHeadersReady: onAbortHeaders
      })
    ).rejects.toThrow('IDE Agent /archive/pack failed (404)');
    expect(nonRecoverRejected).not.toHaveBeenCalled();
    expect(mocks.deploySkillPackage).not.toHaveBeenCalled();
    expect(onAbortHeaders).not.toHaveBeenCalled();
    expect(abortedEntries).toEqual([]);
  });

  it('keeps the response available for an archiveEmpty error when only symlinks remain', async () => {
    const { PassThrough } = await import('node:stream');
    const opensandbox = { readFiles: vi.fn() };
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { teamId: 'team-1' })
    );
    mocks.getSandboxClient.mockResolvedValueOnce({
      opensandbox,
      runWithRecovery: (fn: () => Promise<unknown>) => fn()
    });
    const tar = await encodeTarZst([
      { path: 'link', type: 'symlink', linkname: 'missing', mode: 0o777 }
    ]);
    mocks.packSandboxDirectory.mockResolvedValueOnce(Readable.from([tar]));
    const outputStream = new PassThrough();
    const onHeadersReady = vi.fn();
    await expect(
      streamSkillEditWorkspaceZip({
        skillId: 'skill-1',
        teamId: 'team-1',
        outputStream,
        createArchive: () => {
          const archive = new PassThrough();
          return Object.assign(archive, {
            append: vi.fn(),
            finalize: () => {
              archive.end();
            }
          });
        },
        onHeadersReady
      })
    ).rejects.toMatchObject({ message: SkillErrEnum.archiveEmpty });
    expect(onHeadersReady).not.toHaveBeenCalled();
    expect(outputStream.destroyed).toBe(false);
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(opensandbox);
  });

  it('propagates pack HTTP errors and disconnects', async () => {
    const sandbox = createPackageSandbox();
    mocks.connectToOpenSandbox.mockResolvedValueOnce(sandbox);
    mocks.packSandboxDirectory.mockRejectedValueOnce(new Error('read failed'));

    await expect(
      packageAndUploadSkillTarZstInSandbox({
        teamId: 'team-1',
        skillId: 'skill-1',
        packageObjectId: 'v1',
        sandboxId: 'sandbox-1'
      })
    ).rejects.toThrow('read failed');
    expect(mocks.disconnectSandbox).toHaveBeenCalledWith(sandbox);
  });
});

describe('skill edit runtime initialization', () => {
  const opensandbox = { id: 'remote-1', status: { state: 'Running' } };
  const client = { opensandbox, delete: vi.fn(async () => undefined) };
  const mirrorsStep = vi.fn(async (ctx: unknown) => ctx);
  const workdirStep = vi.fn(async (ctx: unknown) => ctx);
  const emptyStep = vi.fn(async (ctx: unknown) => ctx);
  const deployStep = vi.fn(async (ctx: unknown) => ctx);

  beforeEach(() => {
    vi.clearAllMocks();
    resetDalRepoOverrides(sandboxRepoOverrides);
    sandboxRepoOverrides.findBySandboxIdAndSource = mocks.findSandboxInstanceBySandboxIdAndSource;
    sandboxRepoOverrides.findBySource = mocks.findSandboxInstanceBySource;
    sandboxRepoOverrides.updateRunningBySandboxId = mocks.updateSandboxInstanceRecordBySandboxId;
    mocks.getSandboxClient.mockResolvedValue(client);
    mocks.prepareSandbox.mockImplementation(
      async (ctx: unknown, ...steps: Array<(c: unknown) => Promise<unknown>>) => {
        let current = ctx;
        for (const step of steps) {
          current = await step(current);
        }
        return current;
      }
    );
    mocks.preparePackageMirrors.mockReturnValue(mirrorsStep);
    mocks.prepareWorkDirectory.mockReturnValue(workdirStep);
    mocks.emptyWorkDirectory.mockReturnValue(emptyStep);
    mocks.deploySkillPackage.mockReturnValue(deployStep);
    mocks.updateSandboxInstanceRecordBySandboxId.mockResolvedValue(createResource());
    mocks.disconnectSandbox.mockResolvedValue(undefined);
    const lease = { signal: new AbortController().signal, assertValid: vi.fn() };
    mocks.withSandboxLease.mockImplementation(async ({ fn }) => fn(lease));
  });

  it('routes stopped runtime activation through shared client and reports upgrading progress on onUpgrade', async () => {
    const stopped = createResource('stopped');
    const progressEvents: Array<{ sandboxId: string; phase: string }> = [];
    mocks.getSandboxClient.mockImplementationOnce(async (_query, options) => {
      options?.onUpgrade?.();
      return client;
    });

    await initSkillEditRuntimeSandbox({
      context: createContext({ existingInstance: stopped }),
      onProgress: (item) => progressEvents.push(item)
    });

    expect(mocks.getSandboxClient).toHaveBeenCalledWith(
      {
        sandboxId: 'edit-debug-skill-1',
        sourceType: ChatSourceTypeEnum.skillEdit,
        sourceId: 'skill-1',
        userId: ChatSourceTypeEnum.skillEdit,
        chatId: 'edit-debug'
      },
      expect.objectContaining({
        createConfig: expect.any(Object),
        onUpgrade: expect.any(Function),
        allowUnsyncedSkillEdit: true
      })
    );
    expect(mocks.prepareSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ sandbox: opensandbox, workDirectory: '/workspace' }),
      mirrorsStep,
      workdirStep,
      expect.any(Function)
    );
    expect(mocks.updateSandboxInstanceRecordBySandboxId).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: ChatSourceTypeEnum.skillEdit,
        touchActive: true
      })
    );
    expect(progressEvents).toEqual([
      { sandboxId: 'edit-debug-skill-1', phase: 'creatingContainer' },
      { sandboxId: 'edit-debug-skill-1', phase: 'ready' }
    ]);
  });

  it('deploys the target package after runtime client restores an outdated record', async () => {
    const archived = createResource('archived', {
      image: 'old-image:v1',
      versionId: 'old-version',
      storage: {
        archive: {
          objectKey: 'k',
          generation: 'g',
          format: 'tar.zst',
          sizeBytes: 12,
          archivedAt: new Date()
        }
      }
    });

    await initSkillEditRuntimeSandbox({
      context: createContext({ existingInstance: archived })
    });

    expect(mocks.updateSandboxInstanceRecordBySandboxId).toHaveBeenCalledWith(
      expect.objectContaining({
        versionId: 'version-1',
        teamId: 'team-1'
      })
    );
  });

  it('skips redundant redeploy under withSandboxLease when concurrent init already deployed versionId', async () => {
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { versionId: 'version-1' })
    );

    await initSkillEditRuntimeSandbox({
      context: createContext()
    });

    expect(mocks.withSandboxLease).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'edit-debug-skill-1',
        label: 'skill-edit:init:edit-debug-skill-1'
      })
    );
    expect(mocks.emptyWorkDirectory).not.toHaveBeenCalled();
    expect(mocks.deploySkillPackage).not.toHaveBeenCalled();
    expect(mocks.prepareSandbox).toHaveBeenCalledWith(
      expect.objectContaining({
        sandbox: opensandbox,
        lease: expect.objectContaining({ assertValid: expect.any(Function) })
      }),
      mirrorsStep,
      workdirStep,
      expect.any(Function)
    );
  });

  it('re-evaluates versionId inside real prepareSandbox replay after mid-prepare container death and PVC-loss S3 restore', async () => {
    const { prepareSandbox: realPrepareSandbox } = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/sandbox/application/runtime/prepare')
    >('@fastgpt/service/core/ai/sandbox/application/runtime/prepare');
    const runReplayCase = async (recoveredVersionId: string) => {
      vi.clearAllMocks();
      mocks.prepareSandbox.mockImplementation(realPrepareSandbox);
      mocks.preparePackageMirrors.mockReturnValue(mirrorsStep);
      mocks.prepareWorkDirectory.mockReturnValue(workdirStep);
      mocks.emptyWorkDirectory.mockReturnValue(emptyStep);
      mocks.deploySkillPackage.mockReturnValue(deployStep);
      mocks.updateSandboxInstanceRecordBySandboxId.mockResolvedValue(createResource());
      const newBox = { id: `remote-new-${recoveredVersionId || 'empty'}` };
      const recClient = {
        opensandbox: { id: 'remote-dead-1' },
        delete: vi.fn(async () => undefined),
        runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => {
          try {
            return await fn();
          } catch {
            recClient.opensandbox = newBox;
            return await fn();
          }
        })
      };
      const storage = {
        archive: { objectKey: 'sandbox/edit/gen1.tar.zst', format: 'tar.zst', sizeBytes: 12 }
      };
      mocks.getSandboxClient.mockResolvedValueOnce(recClient);
      mocks.findSandboxInstanceBySandboxIdAndSource
        .mockResolvedValueOnce(createResource('running', { versionId: 'version-1', storage }))
        .mockResolvedValueOnce(
          createResource('running', { versionId: recoveredVersionId, storage })
        );
      workdirStep
        .mockRejectedValueOnce(new Error('container gone'))
        .mockImplementationOnce(async (ctx) => ctx);
      await initSkillEditRuntimeSandbox({
        context: createContext({
          existingInstance: createResource('running', { versionId: 'version-1' })
        })
      });
      return newBox;
    };

    // 1. PVC-loss S3 restore clears versionId to '' -> replay cleans workspace and deploys target version once
    const restoredBox = await runReplayCase('');
    expect(mocks.emptyWorkDirectory).toHaveBeenCalledTimes(1);
    expect(emptyStep).toHaveBeenCalledWith(expect.objectContaining({ sandbox: restoredBox }));
    expect(mocks.deploySkillPackage).toHaveBeenCalledTimes(1);
    expect(deployStep).toHaveBeenCalledWith(expect.objectContaining({ sandbox: restoredBox }));
    expect(mocks.updateSandboxInstanceRecordBySandboxId).toHaveBeenLastCalledWith(
      expect.objectContaining({ versionId: 'version-1', touchActive: true })
    );

    // 2. Container replaced on surviving warm PVC (DB versionId stays 'version-1') -> skips redundant redeploy
    await runReplayCase('version-1');
    expect(mocks.emptyWorkDirectory).not.toHaveBeenCalled();
    expect(mocks.deploySkillPackage).not.toHaveBeenCalled();
  });

  it('deletes only a newly created runtime when package preparation fails', async () => {
    mocks.prepareSandbox.mockRejectedValueOnce(new Error('deploy failed'));

    await expect(initSkillEditRuntimeSandbox({ context: createContext() })).rejects.toThrow(
      'deploy failed'
    );
    expect(client.delete).toHaveBeenCalledWith();

    client.delete.mockClear();
    mocks.prepareSandbox.mockRejectedValueOnce(new Error('deploy failed'));
    await expect(
      initSkillEditRuntimeSandbox({
        context: createContext({ existingInstance: createResource('running') })
      })
    ).rejects.toThrow('deploy failed');
    expect(client.delete).not.toHaveBeenCalled();

    mocks.prepareSandbox.mockRejectedValueOnce(new Error('deploy failed'));
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', {
        versionId: '',
        storage: { archive: { objectKey: 'k', format: 'tar.zst', sizeBytes: 12 } }
      })
    );
    await expect(initSkillEditRuntimeSandbox({ context: createContext() })).rejects.toThrow(
      'deploy failed'
    );
    expect(client.delete).not.toHaveBeenCalled();
  });
});

describe('skill edit runtime context and read-only query', () => {
  beforeEach(() => {
    resetDalRepoOverrides(agentSkillRepoOverrides);
    resetDalRepoOverrides(versionRepoOverrides);
    resetDalRepoOverrides(sandboxRepoOverrides);
    agentSkillRepoOverrides.findActiveById = mocks.findActiveSkillById;
    sandboxRepoOverrides.findBySandboxIdAndSource = mocks.findSandboxInstanceBySandboxIdAndSource;
    sandboxRepoOverrides.findBySource = mocks.findSandboxInstanceBySource;
    sandboxRepoOverrides.updateRunningBySandboxId = mocks.updateSandboxInstanceRecordBySandboxId;
    vi.clearAllMocks();
    mocks.assertSandboxAvailable.mockResolvedValue(undefined);
    mocks.findActiveSkillById.mockResolvedValue(createMockSkill());
    versionRepoOverrides.findByIdAndSkillId = vi
      .fn<AgentSkillsVersionRepository['findByIdAndSkillId']>()
      .mockResolvedValue(createMockVersion());
    mocks.findSandboxInstanceBySource.mockResolvedValue(null);
  });

  it('checks permission before reading skill runtime context', async () => {
    mocks.assertSandboxAvailable.mockRejectedValueOnce(new Error('denied'));

    await expect(
      getSkillEditRuntimeContext({ skillId: 'skill-1', teamId: 'team-1' })
    ).rejects.toThrow('denied');
    expect(mocks.findActiveSkillById).not.toHaveBeenCalled();
  });

  it('resolves skill runtime context cleanly even when v3 instance does not exist yet', async () => {
    mocks.findSandboxInstanceBySource.mockResolvedValueOnce(null);
    await expect(
      getSkillEditRuntimeContext({ skillId: 'skill-1', teamId: 'team-1' })
    ).resolves.toMatchObject({
      skillId: 'skill-1',
      existingInstance: null
    });
  });

  it('rejects unknown source, unknown type, or unknown creationStatus in getSkillEditRuntimeContext', async () => {
    mocks.findActiveSkillById.mockResolvedValueOnce(
      createMockSkill({ source: UNKNOWN_ENUM_VALUE })
    );
    await expect(
      getSkillEditRuntimeContext({ skillId: 'skill-1', teamId: 'team-1' })
    ).rejects.toThrow(SkillErrEnum.unAuthSkill);

    mocks.findActiveSkillById.mockResolvedValueOnce(createMockSkill({ type: UNKNOWN_ENUM_VALUE }));
    await expect(
      getSkillEditRuntimeContext({ skillId: 'skill-1', teamId: 'team-1' })
    ).rejects.toThrow(SkillErrEnum.unAuthSkill);

    mocks.findActiveSkillById.mockResolvedValueOnce(
      createMockSkill({ creationStatus: UNKNOWN_ENUM_VALUE })
    );
    await expect(
      getSkillEditRuntimeContext({ skillId: 'skill-1', teamId: 'team-1' })
    ).rejects.toThrow(SkillErrEnum.noStorage);
  });

  it('returns only a running v3 instance owned by the requested team', async () => {
    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { teamId: 'team-1' })
    );

    await expect(
      getRunningSkillEditSandbox({ skillId: 'skill-1', teamId: 'team-1' })
    ).resolves.toMatchObject({ sandboxId: 'edit-debug-skill-1' });

    const queryArg = mocks.findSandboxInstanceBySandboxIdAndSource.mock.calls[0][0];
    expect(queryArg).not.toHaveProperty('provider');

    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { teamId: 'other-team' })
    );
    await expect(
      getRunningSkillEditSandbox({ skillId: 'skill-1', teamId: 'team-1' })
    ).resolves.toBeUndefined();

    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(
      createResource('running', { teamId: 'team-1', versionId: '' })
    );
    await expect(
      getRunningSkillEditSandbox({ skillId: 'skill-1', teamId: 'team-1' })
    ).resolves.toBeUndefined();

    mocks.findSandboxInstanceBySandboxIdAndSource.mockResolvedValueOnce(null);
    await expect(
      getRunningSkillEditSandbox({ skillId: 'skill-1', teamId: 'team-1' })
    ).resolves.toBeUndefined();
  });
});
