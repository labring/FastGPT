import { describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';
import { runSandboxEntrypoint } from '@fastgpt/service/core/ai/sandbox/application/runtime/entrypoint';
import { runAgentSkillVersionEntrypoints } from '@fastgpt/service/core/ai/sandbox/application/runtime/skill/entrypoint';
import {
  emptyWorkDirectory,
  prepareSandbox,
  prepareWorkDirectory,
  type SandboxPrepareContext
} from '@fastgpt/service/core/ai/sandbox/application/runtime/prepare';
import { getAgentSkillInfos } from '@fastgpt/service/core/ai/sandbox/application/runtime/skill/core';
import {
  CommandExecutionError,
  ConnectionError,
  SandboxNotFoundError,
  SandboxOutcomeUnknownError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import type { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import { createTestSandboxPair } from './testFixtures';

const file = (name: string) => ({
  name,
  path: `/workspace/session/${name}`,
  isDirectory: false,
  isFile: true
});

const directory = (name: string) => ({
  name,
  path: `/workspace/session/${name}`,
  isDirectory: true,
  isFile: false
});

const createContext = () => {
  const sandbox = {
    listDirectory: vi.fn(async () => [file('.env'), directory('src')]),
    deleteFiles: vi.fn(
      async (
        paths: string[]
      ): Promise<Array<{ path: string; success: boolean; error: Error | null }>> =>
        paths.map((path) => ({ path, success: true, error: null }))
    ),
    deleteDirectories: vi.fn(async () => undefined)
  };

  return {
    sandbox,
    context: {
      sandbox: sandbox as any,
      workDirectory: '/workspace/session'
    }
  };
};

describe('sandbox runtime prepare', () => {
  it('deletes all direct children while preserving the work directory itself', async () => {
    const { sandbox, context } = createContext();
    sandbox.listDirectory.mockResolvedValueOnce([
      file('.env'),
      directory('src'),
      directory('.fastgpt')
    ]);

    await emptyWorkDirectory()(context);

    expect(sandbox.deleteFiles).toHaveBeenCalledWith(['/workspace/session/.env']);
    expect(sandbox.deleteDirectories).toHaveBeenCalledWith([
      '/workspace/session/src',
      '/workspace/session/.fastgpt'
    ]);
  });

  it('stops before deleting directories when a file deletion fails', async () => {
    const { sandbox, context } = createContext();
    sandbox.deleteFiles.mockResolvedValueOnce([
      {
        path: '/workspace/session/.env',
        success: false,
        error: new Error('permission denied')
      }
    ]);

    await expect(emptyWorkDirectory()(context)).rejects.toThrow(
      'Failed to clean workspace file /workspace/session/.env: permission denied'
    );
    expect(sandbox.deleteDirectories).not.toHaveBeenCalled();
  });

  it('maps ENOSPC from prepareWorkDirectory to agentSandboxDiskQuotaExceeded with sandbox attribution context', async () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    const sandbox = {
      sandboxId: 'sbx-prepare-enospc',
      workspaceClaimName: 'claim-prepare-enospc',
      sourceType: ChatSourceTypeEnum.app,
      createDirectories: vi
        .fn()
        .mockRejectedValueOnce(new Error('mkdir /workspace/sessions/chat: no space left on device'))
    };

    try {
      await expect(
        prepareWorkDirectory()({
          sandbox: sandbox as any,
          workDirectory: '/workspace/sessions/chat'
        })
      ).rejects.toThrowError(new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded));

      expect(recordSpy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sandboxId: 'sbx-prepare-enospc',
          claimName: 'claim-prepare-enospc',
          sourceType: ChatSourceTypeEnum.app
        })
      );
    } finally {
      recordSpy.mockRestore();
    }
  });

  const createFixture = (id1: string, id2: string) => {
    const pair = createTestSandboxPair(id1, id2);
    const disks = new Map<string, string>();
    const enoent = Object.assign(new Error('e'), { code: 'ENOENT' });
    const stat = {
      size: 1,
      modifiedAt: new Date(),
      isDirectory: false,
      isFile: true,
      isSymlink: false
    };
    const wire = (client: OpenSandboxClient, id: string) => {
      vi.spyOn(client, 'createDirectories').mockResolvedValue(undefined);
      vi.spyOn(client, 'readFiles').mockImplementation(async (ps) =>
        ps.map((path) => ({
          path,
          content: Buffer.from(disks.get(id) ?? ''),
          error: disks.has(id) ? null : enoent
        }))
      );
      const writeFiles = vi.spyOn(client, 'writeFiles').mockImplementation(async ([e]) => {
        const d = String(e.data);
        disks.set(id, d);
        return [{ path: e.path, bytesWritten: d.length, error: null }];
      });
      const execute = vi
        .spyOn(client, 'execute')
        .mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' });
      const getFileInfo = vi
        .spyOn(client, 'getFileInfo')
        .mockImplementation(async (ps) => new Map(ps.map((path) => [path, { path, ...stat }])));
      return { client, writeFiles, execute, getFileInfo };
    };
    return {
      sandboxClient: pair.sandboxClient,
      prepare: pair.prepare,
      initial: wire(pair.initial.client, id1),
      recovered: wire(pair.recovered.client, id2),
      disks
    };
  };

  it('retries only failed step on same-container recovery without replaying entrypoint, and heals direct SandboxOutcomeUnknownError', async () => {
    const cause = new ConnectionError('5s', { cause: new DOMException('t', 'TimeoutError') });
    const unknown = new SandboxOutcomeUnknownError('u', {
      cause: new CommandExecutionError('f', { command: 'ep', cause })
    });
    const fix = createFixture('p1', 'p1');
    fix.initial.execute
      .mockRejectedValueOnce(unknown)
      .mockRejectedValueOnce(new CommandExecutionError('f', { command: 'find', cause }));
    const markerStep = vi.fn(async (ctx: SandboxPrepareContext & { marker: string }) => ({
      ...ctx,
      marker: 'ok'
    }));
    const res = await prepareSandbox(
      {
        sandbox: fix.initial.client,
        sandboxClient: fix.sandboxClient,
        workDirectory: '/w',
        marker: 'init'
      },
      markerStep,
      runSandboxEntrypoint({ sandboxEntrypoint: 'echo boot', scope: 'app:1' }),
      async (ctx) => {
        await getAgentSkillInfos({ sandbox: ctx.sandbox, skillDirectories: [ctx.workDirectory] });
        return ctx;
      }
    );
    expect(fix.prepare).toHaveBeenCalledWith(expect.anything(), { verifyHealth: true });
    expect([markerStep.mock.calls.length, fix.initial.execute.mock.calls.length]).toEqual([1, 2]);
    expect(fix.recovered.execute).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('SKILL.md'),
      { idempotent: true }
    );
    expect(res).toMatchObject({ sandbox: fix.recovered.client, marker: 'ok' });

    const direct = createFixture('pd', 'pd');
    const step = vi.fn().mockRejectedValueOnce(unknown);
    await expect(
      prepareSandbox(
        {
          sandbox: direct.initial.client,
          sandboxClient: direct.sandboxClient,
          workDirectory: '/w'
        },
        step
      )
    ).rejects.toBe(unknown);
    expect([step.mock.calls.length, direct.prepare.mock.calls.length]).toEqual([1, 2]);

    const leaseCtrl = new AbortController();
    const leaseErr = new Error('lease lost');
    const ab = createFixture('pa', 'pa');
    ab.prepare.mockImplementation(async (c, o) => {
      if (o?.verifyHealth) {
        leaseCtrl.abort(leaseErr);
        throw new Error('recover failed');
      }
      return c;
    });
    const lease = { signal: leaseCtrl.signal, assertValid: () => undefined };
    await expect(
      prepareSandbox(
        { sandbox: ab.initial.client, sandboxClient: ab.sandboxClient, lease, workDirectory: '/w' },
        vi.fn().mockRejectedValueOnce(unknown)
      )
    ).rejects.toBe(leaseErr);
  });

  it('restarts from step 0 when container replacement changes instance id', async () => {
    const { sandboxClient, initial, recovered } = createFixture('old', 'new');
    const runs: string[] = [];
    const res = await prepareSandbox(
      { sandbox: initial.client, sandboxClient, workDirectory: '/w' },
      async (ctx) => {
        runs.push(`s0:${ctx.sandbox.id}`);
        return ctx;
      },
      async (ctx) => {
        runs.push(`s1:${ctx.sandbox.id}`);
        if (ctx.sandbox === initial.client) throw new SandboxNotFoundError('gone');
        return ctx;
      }
    );
    expect(runs).toEqual(['s0:old', 's1:old', 's0:new', 's1:new']);
    expect(res.sandbox).toBe(recovered.client);
  });

  it('flushes pending state.json on same-container write timeout without re-running app/skill entrypoints, while re-running on replacement', async () => {
    const versions = ['v1', 'v2'].map((v) => ({
      skillId: v,
      name: v,
      description: '',
      source: 'personal' as const,
      versionId: v,
      targetDir: `/p/${v}`
    }));
    const timeout = () => new Error('[http] Request timed out (timeoutSeconds=30)');
    for (const [id1, id2, rerun] of [
      ['same', 'same', false],
      ['old', 'new', true]
    ] as const) {
      const app = createFixture(`${id1}-a`, `${id2}-a`);
      app.initial.writeFiles.mockRejectedValueOnce(timeout());
      await prepareSandbox(
        { sandbox: app.initial.client, sandboxClient: app.sandboxClient, workDirectory: '/w' },
        runSandboxEntrypoint({ sandboxEntrypoint: 'echo once', scope: `app:${id1}` })
      );
      expect([
        app.initial.execute.mock.calls.length,
        app.recovered.execute.mock.calls.length
      ]).toEqual([1, rerun ? 1 : 0]);
      expect(app.disks.get(`${id2}-a`)).toContain(`sandboxEntrypoint:app:${id1}`);

      const sk = createFixture(`${id1}-s`, `${id2}-s`);
      sk.initial.writeFiles.mockRejectedValueOnce(timeout());
      await prepareSandbox(
        { sandbox: sk.initial.client, sandboxClient: sk.sandboxClient, workDirectory: '/w' },
        async (ctx) => {
          await runAgentSkillVersionEntrypoints({ sandbox: ctx.sandbox, versions });
          return ctx;
        }
      );
      expect([
        sk.initial.execute.mock.calls.length,
        sk.recovered.execute.mock.calls.length,
        sk.recovered.getFileInfo.mock.calls.length
      ]).toEqual([2, rerun ? 2 : 0, rerun ? 1 : 0]);
      expect(JSON.parse(sk.disks.get(`${id2}-s`) ?? '{}')).toEqual({
        values: { skillEntrypoints: ['v1', 'v2'] }
      });

      // Skill A 成功、Skill B 遇无终态 EOF（结果未知）且写 state.json 超时：同容器不重放 A/B 且仅落盘 [v1]；换容器重跑两者。
      const partial = createFixture(`${id1}-p`, `${id2}-p`);
      partial.initial.execute
        .mockResolvedValueOnce({ exitCode: 0, stdout: '', stderr: '' })
        .mockRejectedValueOnce(
          new SandboxOutcomeUnknownError('unknown', {
            cause: new CommandExecutionError('eof', {
              command: 'entrypoint.sh',
              cause: new Error('OpenSandbox command stream ended without a terminal event')
            })
          })
        );
      partial.initial.writeFiles.mockRejectedValueOnce(timeout());
      await prepareSandbox(
        {
          sandbox: partial.initial.client,
          sandboxClient: partial.sandboxClient,
          workDirectory: '/w'
        },
        async (ctx) => {
          await runAgentSkillVersionEntrypoints({ sandbox: ctx.sandbox, versions });
          return ctx;
        }
      );
      expect([
        partial.initial.execute.mock.calls.length,
        partial.recovered.execute.mock.calls.length
      ]).toEqual([2, rerun ? 2 : 0]);
      expect(JSON.parse(partial.disks.get(`${id2}-p`) ?? '{}')).toEqual({
        values: { skillEntrypoints: rerun ? ['v1', 'v2'] : ['v1'] }
      });
    }

    const enospc = createFixture('enospc', 'enospc');
    enospc.initial.writeFiles.mockRejectedValueOnce(timeout());
    enospc.recovered.writeFiles.mockRejectedValueOnce(new Error('ENOSPC'));
    await prepareSandbox(
      { sandbox: enospc.initial.client, sandboxClient: enospc.sandboxClient, workDirectory: '/w' },
      runSandboxEntrypoint({ sandboxEntrypoint: 'echo once', scope: 'app:enospc' })
    );
    expect([
      enospc.initial.execute.mock.calls.length,
      enospc.recovered.execute.mock.calls.length
    ]).toEqual([1, 0]);
  });
});
