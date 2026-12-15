import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asRedisLogicalKey, redisCacheAdapter } from '@fastgpt/dal/redis/adapter';
import { SandboxApiException } from '@alibaba-group/opensandbox';
import type { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import {
  SandboxNotFoundError,
  SandboxOutcomeUnknownError
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/errors';
import type { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import { sandboxEditFileTool } from '@fastgpt/service/core/ai/sandbox/application/toolCall/editFile.tool';
import { STOPPED_TOOL_RESPONSE_TEXT } from '@fastgpt/service/common/system/abort';
import { createToolRunner } from '@fastgpt/service/core/ai/sandbox/application/toolCall/type';
import * as diskCheckModule from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';
import { createTestSandboxPair } from '../runtime/testFixtures';

const createSandboxInstance = () => {
  const opensandbox = {
    sandboxId: 'sbx-edit-1',
    workspaceClaimName: 'claim-edit-1',
    replaceContent: vi.fn(async (entries: { path: string }[]) =>
      entries.map((entry) => ({ path: entry.path, status: 'replaced', replacedCount: 1 }))
    )
  };
  return {
    ensureAvailable: vi.fn(async () => undefined),
    runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    resolveRuntimePath: vi.fn((path: string) => path),
    getEventContext: vi.fn(() => ({
      sandboxId: opensandbox.sandboxId,
      claimName: opensandbox.workspaceClaimName
    })),
    opensandbox
  } as any;
};

describe('sandboxEditFileTool', () => {
  let enqueueSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    enqueueSpy = vi
      .spyOn(diskCheckModule, 'enqueueSandboxDiskCheck')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    global.systemInstanceConfig = createDefaultInstanceConfig();
  });

  it('edits files through createToolRunner and centralizes ensureAvailable inside runWithRecovery', async () => {
    const sandbox = createSandboxInstance();

    await expect(
      createToolRunner(sandboxEditFileTool)({
        sandboxInstance: sandbox,
        input: {
          entries: [{ path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }]
        }
      })
    ).resolves.toEqual({
      success: true,
      input: {
        entries: [{ path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }]
      },
      response: 'Files edited successfully: /workspace/a.txt'
    });

    expect(sandbox.runWithRecovery).toHaveBeenCalledWith(expect.any(Function), undefined);
    expect(sandbox.ensureAvailable).not.toHaveBeenCalled();
    expect(sandbox.opensandbox.replaceContent).toHaveBeenCalledWith([
      { path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }
    ]);
  });

  it('does not invoke opensandbox.replaceContent when aborted during runWithRecovery', async () => {
    const sandbox = createSandboxInstance();
    const ensureDeferred = Promise.withResolvers<void>();
    sandbox.runWithRecovery.mockImplementationOnce(async (fn: () => Promise<unknown>) => {
      await ensureDeferred.promise;
      return fn();
    });
    const controller = new AbortController();

    const runPromise = createToolRunner(sandboxEditFileTool)({
      sandboxInstance: sandbox,
      input: { entries: [{ path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }] },
      signal: controller.signal
    });

    await vi.waitFor(() => expect(sandbox.runWithRecovery).toHaveBeenCalledTimes(1));
    controller.abort();
    ensureDeferred.resolve();

    await expect(runPromise).rejects.toThrow(STOPPED_TOOL_RESPONSE_TEXT);
    expect(sandbox.opensandbox.replaceContent).not.toHaveBeenCalled();
  });

  it.each([
    {
      results: [{ path: '/workspace/a.txt', status: 'unmatched' }],
      lines: ['Edit 1 not applied (oldContent not found): /workspace/a.txt']
    },
    {
      results: [{ path: '/workspace/a.txt', status: 'unknown' }],
      lines: ['Edit 1 result unknown (replacement count unavailable): /workspace/a.txt']
    },
    {
      results: [
        { path: '/workspace/a.txt', status: 'replaced', replacedCount: 1 },
        { path: '/workspace/b.txt', status: 'unknown' },
        { path: '/workspace/a.txt', status: 'unmatched' },
        { path: '/workspace/a.txt', status: 'skipped' }
      ],
      lines: [
        'Edit 1 applied (replacement count: 1): /workspace/a.txt',
        'Edit 2 result unknown (replacement count unavailable): /workspace/b.txt',
        'Edit 3 not applied (oldContent not found): /workspace/a.txt',
        'Edit 4 skipped (an earlier edit did not match): /workspace/a.txt'
      ]
    }
  ])('returns business outcomes as ordinary tool responses: $lines', async ({ results, lines }) => {
    const sandbox = createSandboxInstance();
    sandbox.opensandbox.replaceContent = vi.fn(async () => results);
    const input = {
      entries: results.map(({ path }) => ({ path, oldContent: 'old', newContent: 'new' }))
    };

    await expect(
      createToolRunner(sandboxEditFileTool)({
        sandboxInstance: sandbox,
        input
      })
    ).resolves.toEqual({
      success: true,
      input,
      response: [...lines, 'Read the files to verify their current contents before retrying.'].join(
        '\n'
      )
    });
  });

  it('propagates real provider exceptions to the Agent error handling', async () => {
    const sandbox = createSandboxInstance();
    const error = new Error('permission denied');
    sandbox.opensandbox.replaceContent.mockRejectedValueOnce(error);

    await expect(
      createToolRunner(sandboxEditFileTool)({
        sandboxInstance: sandbox,
        input: {
          entries: [{ path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }]
        }
      })
    ).rejects.toBe(error);
  });

  it('heals without replay on SandboxOutcomeUnknownError (single/multi-batch & 2nd attempt), replays batch-0 404, and blocks from Docker Redis cache with 0 WAN RTT', async () => {
    const edit = { path: '/home/sandbox/workspace/a.txt', oldContent: 'old', newContent: 'new' };
    const run = (s: SandboxClient, entries = [edit]) =>
      createToolRunner(sandboxEditFileTool)({ sandboxInstance: s, input: { entries } });
    const makePair = (runtime: 'kubernetes' | 'docker' = 'kubernetes') => {
      global.systemInstanceConfig = createDefaultInstanceConfig();
      getTestInstanceConfig().subservice.agentSandbox.opensandbox.runtime = runtime;
      const p = createTestSandboxPair(`r-${runtime}-1`, `r-${runtime}-2`);
      const ok: OpenSandboxClient['replaceContent'] = async (es) =>
        es.map((e) => ({ path: e.path, status: 'replaced' as const, replacedCount: 1 }));
      return {
        ...p,
        bReplace: vi.spyOn(p.initial.client, 'replaceContent').mockImplementation(ok),
        rReplace: vi.spyOn(p.recovered.client, 'replaceContent').mockImplementation(ok)
      };
    };

    const p1 = makePair();
    p1.bReplace.mockRejectedValueOnce(
      new SandboxOutcomeUnknownError('u', {
        cause: new Error('[http] Request timed out (timeoutSeconds=30)')
      })
    );
    expect(await run(p1.sandboxClient)).toMatchObject({
      success: true,
      response: `Edit 1 result unknown ([http] Request timed out (timeoutSeconds=30)): ${edit.path}\nRead the files to verify their current contents before retrying.`
    });
    expect(p1.prepare).toHaveBeenCalledWith(expect.anything(), { verifyHealth: true });
    expect(p1.initial.close).toHaveBeenCalled();
    expect(p1.rReplace).not.toHaveBeenCalled();

    const p2 = makePair();
    p2.bReplace.mockRejectedValueOnce(new SandboxNotFoundError('gone'));
    p2.rReplace.mockRejectedValueOnce(
      new SandboxOutcomeUnknownError('u', {
        cause: new SandboxNotFoundError('mid'),
        partialResults: [
          { path: edit.path, status: 'replaced', replacedCount: 1 },
          { path: edit.path, status: 'unknown' }
        ]
      })
    );
    expect(await run(p2.sandboxClient, [edit, edit])).toMatchObject({
      success: true,
      response: `Edit 1 applied (replacement count: 1): ${edit.path}\nEdit 2 result unknown (mid): ${edit.path}\nRead the files to verify their current contents before retrying.`
    });

    const p3 = makePair();
    p3.bReplace.mockRejectedValueOnce(
      new SandboxApiException({
        message: '404',
        statusCode: 404,
        error: { code: 'KUBERNETES::SANDBOX_NOT_FOUND', message: '404' }
      })
    );
    expect(await run(p3.sandboxClient)).toMatchObject({
      success: true,
      response: `Files edited successfully: ${edit.path}`
    });
    expect(p3.rReplace).toHaveBeenCalledExactlyOnceWith([edit]);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const redClaim = 'claim-edit-redis-exceeded';
    const redKey = asRedisLogicalKey(`agent-sandbox:docker-disk-exceeded:${redClaim}`);
    try {
      const d = makePair('docker');
      vi.spyOn(d.initial.client, 'workspaceClaimName', 'get').mockReturnValue(redClaim);
      await redisCacheAdapter.set({
        key: redKey,
        value: JSON.stringify({ usedBytes: 2048, limitBytes: 1024 }),
        ttlMs: 60_000
      });
      enqueueSpy.mockClear();
      expect(await run(d.sandboxClient)).toMatchObject({
        success: false,
        error: expect.stringContaining('RLIMIT_FSIZE=0')
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(d.bReplace).not.toHaveBeenCalled();
      expect(enqueueSpy).not.toHaveBeenCalled();
    } finally {
      await redisCacheAdapter.delete(redKey);
      fetchSpy.mockRestore();
    }
  });

  it('expands PVC without replaying edit_file on K8s ENOSPC and prompts agent to verify file state', async () => {
    Object.assign(getTestInstanceConfig().subservice.agentSandbox.opensandbox, {
      runtime: 'kubernetes',
      enableDynamicPvcResize: true
    });
    const expandSpy = vi
      .spyOn(pvcResizeService, 'expandSandboxPvcOnDiskFull')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const sandbox = createSandboxInstance();
    sandbox.opensandbox.replaceContent.mockRejectedValue(
      Object.assign(new Error('write failed'), { code: 'ENOSPC' })
    );
    const run = () =>
      createToolRunner(sandboxEditFileTool)({
        sandboxInstance: sandbox,
        input: { entries: [{ path: '/workspace/a.txt', oldContent: 'old', newContent: 'new' }] }
      });

    expect(await run()).toMatchObject({
      success: false,
      error: expect.stringContaining('automatically expanded')
    });
    expect(sandbox.opensandbox.replaceContent).toHaveBeenCalledTimes(1);
    expect(expandSpy).toHaveBeenCalledTimes(1);

    expect(await run()).toMatchObject({
      success: false,
      error: expect.stringContaining('Sandbox disk space is full')
    });
    expect(sandbox.opensandbox.replaceContent).toHaveBeenCalledTimes(2);
    expect(enqueueSpy).toHaveBeenCalledTimes(2);
  });
});
