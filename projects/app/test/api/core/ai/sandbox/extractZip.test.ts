import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { SkillErrEnum } from '@fastgpt/global/common/error/code/skill';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { WritePermissionVal } from '@fastgpt/global/support/permission/constant';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import {
  CommandExecutionError,
  ConnectionError,
  SandboxNotFoundError,
  SandboxOutcomeUnknownError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import {
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import type { PreparedSandboxRuntime } from '@fastgpt/service/core/ai/sandbox/application/runtime/type';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';

const mocks = vi.hoisted(() => ({
  checkDockerSandboxDiskQuota: vi.fn(),
  enqueueSandboxDiskCheck: vi.fn(),
  runWithSandboxPvcDiskFullRetry: vi.fn(),
  authSandboxRuntimeSession: vi.fn(),
  buildSandboxClientQueryFromChatSource: vi.fn(),
  execute: vi.fn(),
  getSandboxClient: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: vi.fn((handler) => handler)
}));

vi.mock('@/service/core/sandbox/access', () => ({
  authSandboxRuntimeSession: mocks.authSandboxRuntimeSession
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/quota', () => ({
  checkDockerSandboxDiskQuota: mocks.checkDockerSandboxDiskQuota
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/diskCheck', () => ({
  enqueueSandboxDiskCheck: mocks.enqueueSandboxDiskCheck
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/pvcResize/service', () => ({
  runWithSandboxPvcDiskFullRetry: mocks.runWithSandboxPvcDiskFullRetry
}));

vi.mock('@fastgpt/service/core/ai/sandbox/interface/runtime', () => ({
  buildSandboxClientQueryFromChatSource: mocks.buildSandboxClientQueryFromChatSource
}));

vi.mock('@fastgpt/service/core/ai/sandbox/application/runtime/client', () => ({
  getSandboxClient: mocks.getSandboxClient
}));

import apiHandler from '@/pages/api/core/ai/sandbox/extractZip';

const handler = apiHandler as (
  req: Parameters<typeof apiHandler>[0]
) => ReturnType<typeof apiHandler>;

const createReq = (path: string) =>
  ({
    body: {
      appId: '507f1f77bcf86cd799439011',
      chatId: 'chat-1',
      path
    },
    headers: {}
  }) as any;

describe('sandbox extractZip API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.checkDockerSandboxDiskQuota.mockResolvedValue({
      enabled: false,
      exceeded: false,
      usedBytes: 0,
      limitBytes: 0
    });
    mocks.runWithSandboxPvcDiskFullRetry.mockImplementation(({ run }) => run());
    mocks.authSandboxRuntimeSession.mockResolvedValue({
      uid: 'user-1',
      teamId: 'team-1',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: '507f1f77bcf86cd799439011'
    });
    mocks.buildSandboxClientQueryFromChatSource.mockReturnValue({ sandboxId: 'sandbox-1' });
    mocks.execute.mockResolvedValue({
      exitCode: 0,
      stdout: 'uploads/archive\n',
      stderr: ''
    });
    mocks.getSandboxClient.mockResolvedValue({
      resolveRuntimePath: vi.fn((p: string) => `/workspace/sessions/chat-1/${p}`),
      getRuntimePaths: () => ({
        workspaceRoot: '/workspace',
        sessionWorkDirectory: '/workspace/sessions/chat-1'
      }),
      getEventContext: () => ({
        sandboxId: 'sandbox-1',
        instanceId: 'remote-1',
        claimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app,
        sourceId: '507f1f77bcf86cd799439011',
        teamId: 'team-1',
        userId: 'user-1'
      }),
      runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
      opensandbox: {
        sandboxId: 'sandbox-1',
        workspaceClaimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app,
        execute: mocks.execute
      }
    });
  });

  it('requires write permission and extracts zip without prlimit when Docker soft limit is disabled', async () => {
    const result = await handler(createReq('uploads/archive.zip'));

    expect(mocks.authSandboxRuntimeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'chat-1',
        per: WritePermissionVal
      })
    );
    expect(mocks.execute).toHaveBeenCalledWith(
      expect.stringContaining('unzip -oq "$zip_path" -d "$target_dir" </dev/null'),
      expect.objectContaining({
        workingDirectory: '/workspace/sessions/chat-1',
        timeoutMs: 30_000
      })
    );
    const script = mocks.execute.mock.calls[0][0] as string;
    expect(script).toContain("zip_path='./uploads/archive.zip'");
    expect(script).toContain("parent_dir='./uploads'");
    expect(script).toContain("base_name='archive'");
    expect(result).toEqual({ targetDirPath: 'uploads/archive' });
    expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        sandboxId: 'sandbox-1',
        workspaceClaimName: 'claim-1',
        sourceType: ChatSourceTypeEnum.app
      })
    );
  });

  it('auto-expands PVC and retries extraction once on K8s unzip exitCode 50 (ENOSPC), skipping retry on non-disk errors', async () => {
    mocks.runWithSandboxPvcDiskFullRetry.mockImplementation(async ({ isResultDiskFull, run }) => {
      const first = await run();
      return isResultDiskFull?.(first) ? run() : first;
    });
    mocks.execute
      .mockResolvedValueOnce({ exitCode: 50, stdout: '', stderr: 'write error (disk full?).' })
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'uploads/archive\n', stderr: '' });

    await expect(handler(createReq('uploads/archive.zip'))).resolves.toEqual({
      targetDirPath: 'uploads/archive'
    });
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledTimes(1);

    mocks.execute.mockClear();
    mocks.enqueueSandboxDiskCheck.mockClear();
    mocks.execute.mockResolvedValueOnce({ exitCode: 9, stdout: '', stderr: 'corrupt zip' });
    await expect(handler(createReq('corrupt.zip'))).rejects.toMatchObject({
      name: 'UserError',
      message: SkillErrEnum.archiveExtractionFailed
    });
    expect(mocks.execute).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueSandboxDiskCheck).toHaveBeenCalledTimes(1);
  });

  it('guards Docker extractions with prlimit --fsize inside runWithRecovery', async () => {
    mocks.checkDockerSandboxDiskQuota.mockResolvedValueOnce({
      enabled: true,
      exceeded: false,
      usedBytes: 128,
      limitBytes: 1024 * 1024
    });

    await handler(createReq('uploads/archive.zip'));

    const script = mocks.execute.mock.calls[0][0] as string;
    expect(script).toContain('prlimit --fsize=1048576:1048576 -- unzip -oq "$zip_path"');
  });

  it('preserves leading whitespace in valid relative zip paths without silent trimming', async () => {
    mocks.execute.mockResolvedValueOnce({
      exitCode: 0,
      stdout: ' uploads/archive\n',
      stderr: ''
    });

    const result = await handler(createReq(' uploads/archive.zip'));
    const script = mocks.execute.mock.calls[0][0] as string;
    expect(script).toContain("zip_path='./ uploads/archive.zip'");
    expect(script).toContain("parent_dir='./ uploads'");
    expect(result).toEqual({ targetDirPath: ' uploads/archive' });
  });

  it('rejects whitespace-only zip paths with ApiRequestInputParseError', async () => {
    await expect(handler(createReq('   '))).rejects.toBeInstanceOf(ApiRequestInputParseError);
    expect(mocks.authSandboxRuntimeSession).not.toHaveBeenCalled();
  });

  it.each(['../a.zip', '/abs.zip', 'notes.txt', '.zip', '..zip', '...zip', '.'])(
    'rejects invalid zip path %s at schema boundary before auth',
    async (badPath) => {
      await expect(handler(createReq(badPath))).rejects.toBeInstanceOf(ApiRequestInputParseError);
      expect(mocks.authSandboxRuntimeSession).not.toHaveBeenCalled();
      expect(mocks.getSandboxClient).not.toHaveBeenCalled();
    }
  );

  it('surfaces unzip stderr via UserError when extraction fails inside sandbox', async () => {
    mocks.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'End-of-central-directory signature not found'
    });

    await expect(handler(createReq('broken.zip'))).rejects.toMatchObject({
      name: 'UserError',
      message: SkillErrEnum.archiveExtractionFailed,
      displayMessage: 'End-of-central-directory signature not found'
    });
    expect(UserError).toBeDefined();
  });

  it('executes the generated script with real shell/unzip, preserves non-zero exit code & diagnostics, and isolates concurrent extractions', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'fastgpt-extract-zip-'));
    const runRealShell = async (script: string) => {
      try {
        const { stdout, stderr } = await promisify(execFile)('/bin/sh', ['-c', script], {
          cwd: workDir
        });
        return { exitCode: 0, stdout, stderr };
      } catch (err: any) {
        return {
          exitCode: typeof err?.code === 'number' ? err.code : 1,
          stdout: err?.stdout ?? '',
          stderr: err?.stderr ?? String(err)
        };
      }
    };

    try {
      writeFileSync(join(workDir, 'broken.zip'), 'not-a-valid-zip');
      let observed: { exitCode: number; stdout: string; stderr: string } | undefined;
      mocks.execute.mockImplementationOnce(async (script: string) => {
        observed = await runRealShell(script);
        return observed;
      });

      await expect(handler(createReq('broken.zip'))).rejects.toMatchObject({
        name: 'UserError',
        message: SkillErrEnum.archiveExtractionFailed,
        displayMessage: expect.stringMatching(/End-of-central-directory|zipfile/i)
      });
      expect(observed?.exitCode).toBeGreaterThan(0);
      expect(observed?.stdout).toBe('');
      expect(observed?.stderr.trim().length).toBeGreaterThan(0);
      expect(existsSync(join(workDir, 'broken'))).toBe(false);

      // 已有目标目录存在且兄弟并发失败时，原子分配唯一后缀，不覆盖或误删既有目录。
      const existingTarget = join(workDir, 'shared');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(existingTarget);
      writeFileSync(join(existingTarget, 'keep.txt'), 'keep-me');
      writeFileSync(join(workDir, 'shared.zip'), 'corrupt-concurrent-zip');
      mocks.execute.mockImplementationOnce(async (script: string) => runRealShell(script));

      await expect(handler(createReq('shared.zip'))).rejects.toMatchObject({
        name: 'UserError',
        message: SkillErrEnum.archiveExtractionFailed
      });
      expect(existsSync(join(existingTarget, 'keep.txt'))).toBe(true);
      expect(existsSync(join(workDir, 'shared-1'))).toBe(false);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('rejects extraction before invoking execd when Docker disk quota is exceeded', async () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    mocks.checkDockerSandboxDiskQuota.mockResolvedValueOnce({
      enabled: true,
      exceeded: true,
      usedBytes: 2048,
      limitBytes: 1024
    });

    try {
      await expect(handler(createReq('bundle.zip'))).rejects.toThrowError(
        new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
      );
      expect(recordSpy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sandboxId: 'sandbox-1',
          instanceId: 'remote-1',
          claimName: 'claim-1',
          sourceType: ChatSourceTypeEnum.app,
          sourceId: '507f1f77bcf86cd799439011',
          teamId: 'team-1',
          userId: 'user-1',
          usedBytes: 2048,
          limitBytes: 1024
        })
      );
      expect(mocks.execute).not.toHaveBeenCalled();
      expect(mocks.enqueueSandboxDiskCheck).not.toHaveBeenCalled();
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('maps disk-full extraction failures (ENOSPC, unzip code 50, Docker SIGXFSZ) to agentSandboxDiskQuotaExceeded', async () => {
    mocks.execute.mockResolvedValueOnce({
      exitCode: 1,
      stdout: '',
      stderr: 'error: cannot create foo.bin: No space left on device'
    });
    await expect(handler(createReq('bundle.zip'))).rejects.toThrowError(
      new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
    );

    mocks.execute.mockResolvedValueOnce({
      exitCode: 50,
      stdout: '',
      stderr: 'write error (disk full?).'
    });
    await expect(handler(createReq('bundle.zip'))).rejects.toThrowError(
      new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
    );

    mocks.execute.mockResolvedValueOnce({
      exitCode: 153,
      stdout: '',
      stderr: ''
    });
    await expect(handler(createReq('bundle.zip'))).rejects.toThrowError(
      new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
    );

    mocks.execute.mockResolvedValueOnce({
      exitCode: 2,
      stdout: '',
      stderr:
        'checkdir error:  cannot create ./bundle/sub\n                 No space left on device\n                 unable to process sub/a.txt.'
    });
    await expect(handler(createReq('bundle.zip'))).rejects.toThrowError(
      new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded)
    );

    // 损坏的 ENOSPC.zip / file size limit exceeded.zip 仅文件名含关键字，不应误报为配额超限。
    mocks.execute.mockResolvedValueOnce({
      exitCode: 9,
      stdout: '',
      stderr: '[./ENOSPC.zip]\n  End-of-central-directory signature not found.'
    });
    await expect(handler(createReq('ENOSPC.zip'))).rejects.toMatchObject({
      name: 'UserError',
      message: SkillErrEnum.archiveExtractionFailed
    });

    mocks.execute.mockResolvedValueOnce({
      exitCode: 9,
      stdout: '',
      stderr:
        '[./file size limit exceeded.zip]\n  End-of-central-directory signature not found.\nunzip:  cannot find zipfile directory in one of ./file size limit exceeded.zip'
    });
    await expect(handler(createReq('file size limit exceeded.zip'))).rejects.toMatchObject({
      name: 'UserError',
      message: SkillErrEnum.archiveExtractionFailed
    });
  });

  it('maps pre-init/post-init SandboxOutcomeUnknownError to safe UserError without replay, and replays once on confirmed 404', async () => {
    const { SandboxClient } = await vi.importActual<
      typeof import('@fastgpt/service/core/ai/sandbox/application/runtime/client')
    >('@fastgpt/service/core/ai/sandbox/application/runtime/client');
    type Exec = OpenSandboxClient['execute'];
    const ok: Exec = async () => ({ exitCode: 0, stdout: 'uploads/archive\n', stderr: '' });
    const q = {
      sandboxId: 'sb-z',
      sourceType: ChatSourceTypeEnum.app as const,
      sourceId: '507f1f77bcf86cd799439011',
      userId: 'u',
      chatId: 'chat-1'
    };
    const baseRes = {
      ...q,
      provider: SANDBOX_PROVIDER,
      status: SandboxInstanceStatusEnum.running,
      lastActiveAt: new Date(),
      teamId: 't'
    };
    const mk = (id: string, fn: Exec) => {
      const s = new OpenSandboxClient({
        apiKey: 't',
        baseUrl: 'http://127.0.0.1:8080',
        sessionId: 'sb-z',
        remoteSandboxId: id
      });
      vi.spyOn(s, 'close').mockResolvedValue(undefined);
      const execute = vi.spyOn(s, 'execute').mockImplementation(fn);
      const rt: PreparedSandboxRuntime = {
        resource: { _id: id, ...baseRes, instanceId: id },
        opensandbox: s
      };
      return { rt, execute };
    };
    const runWith = (bExec: Exec) => {
      const [broken, recovered] = [mk('r1', bExec), mk('r2', ok)];
      let cur = broken.rt;
      const prepare = vi.fn(
        async (_c: PreparedSandboxRuntime, o?: { verifyHealth?: boolean }) =>
          (cur = o?.verifyHealth ? recovered.rt : cur)
      );
      mocks.getSandboxClient.mockResolvedValueOnce(
        new SandboxClient({ query: q, runtime: broken.rt, prepare })
      );
      return { prepare, broken, recovered };
    };

    for (const [started, cause, reason, heals] of [
      [false, new ConnectionError('5s', { cause: new DOMException('t', 'TimeoutError') }), '5s', 2],
      [true, new TypeError('fetch failed'), 'fetch failed', 1]
    ] as const) {
      const p = runWith(async (cmd) => {
        throw new SandboxOutcomeUnknownError('u', {
          cause: new CommandExecutionError(`f: ${cmd}`, { command: cmd, started, cause })
        });
      });
      const err = await Promise.resolve(handler(createReq('uploads/archive.zip'))).catch(
        (e: unknown) => e
      );
      expect(err).toMatchObject({
        name: 'UserError',
        message: SkillErrEnum.archiveExtractionFailed,
        displayMessage: expect.stringContaining(`(${reason})`)
      });
      expect(err instanceof UserError && err.displayMessage).not.toContain('zip_path=');
      expect([p.prepare.mock.calls.length, p.recovered.execute.mock.calls.length]).toEqual([
        heals,
        0
      ]);
    }

    const dead = runWith(async () => {
      throw new SandboxNotFoundError('gone');
    });
    expect(await handler(createReq('uploads/archive.zip'))).toEqual({
      targetDirPath: 'uploads/archive'
    });
    expect([
      dead.broken.execute.mock.calls.length,
      dead.recovered.execute.mock.calls.length
    ]).toEqual([1, 1]);
  });
});
