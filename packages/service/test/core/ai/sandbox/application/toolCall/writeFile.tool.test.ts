import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sandboxWriteFileTool } from '@fastgpt/service/core/ai/sandbox/application/toolCall/writeFile.tool';
import { createToolRunner } from '@fastgpt/service/core/ai/sandbox/application/toolCall/type';
import * as diskCheckModule from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import * as pvcResizeService from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import { STOPPED_TOOL_RESPONSE_TEXT } from '@fastgpt/service/common/system/abort';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  createDefaultInstanceConfig,
  getTestInstanceConfig
} from '@test/utils/instanceConfigSnapshot';

const createSandboxInstance = () =>
  ({
    ensureAvailable: vi.fn(async () => undefined),
    runWithRecovery: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    resolveRuntimePath: vi.fn((path: string) => path),
    opensandbox: {
      sandboxId: 'sbx-write-1',
      workspaceClaimName: 'claim-write-1',
      sourceType: ChatSourceTypeEnum.app,
      writeFiles: vi.fn(async (files: { path: string; data: string }[]) =>
        files.map((file) => ({
          path: file.path,
          bytesWritten: Buffer.byteLength(file.data),
          error: null
        }))
      )
    }
  }) as any;

describe('sandboxWriteFileTool', () => {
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

  it('writes files through createToolRunner inside runWithRecovery', async () => {
    const sandbox = createSandboxInstance();

    await expect(
      createToolRunner(sandboxWriteFileTool)({
        sandboxInstance: sandbox,
        input: { path: '/workspace/a.txt', content: 'hello' }
      })
    ).resolves.toEqual({
      success: true,
      input: { path: '/workspace/a.txt', content: 'hello' },
      response: 'File written successfully: /workspace/a.txt'
    });

    expect(sandbox.runWithRecovery).toHaveBeenCalledWith(expect.any(Function), undefined);
    expect(sandbox.ensureAvailable).not.toHaveBeenCalled();
    expect(sandbox.opensandbox.writeFiles).toHaveBeenCalledWith([
      { path: '/workspace/a.txt', data: 'hello' }
    ]);
    expect(enqueueSpy).toHaveBeenCalledWith(sandbox.opensandbox);
  });

  it('throws when the provider reports a write failure', async () => {
    const sandbox = createSandboxInstance();
    sandbox.opensandbox.writeFiles.mockResolvedValueOnce([
      {
        path: '/workspace/a.txt',
        bytesWritten: 0,
        error: new Error('disk is full')
      }
    ]);

    await expect(
      sandboxWriteFileTool.execute({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app',
        userId: 'user',
        chatId: 'chat',
        sandboxInstance: sandbox,
        params: { path: '/workspace/a.txt', content: 'hello' }
      })
    ).rejects.toThrow('Failed to write file: disk is full');
  });

  it('throws when the provider returns no write result', async () => {
    const sandbox = createSandboxInstance();
    sandbox.opensandbox.writeFiles.mockResolvedValueOnce([]);

    await expect(
      sandboxWriteFileTool.execute({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: 'app',
        userId: 'user',
        chatId: 'chat',
        sandboxInstance: sandbox,
        params: { path: '/workspace/a.txt', content: 'hello' }
      })
    ).rejects.toThrow('Failed to write file: /workspace/a.txt');
  });

  it('does not invoke opensandbox.writeFiles when aborted during runWithRecovery', async () => {
    const sandbox = createSandboxInstance();
    const ensureDeferred = Promise.withResolvers<void>();
    sandbox.runWithRecovery.mockImplementationOnce(async (fn: () => Promise<unknown>) => {
      await ensureDeferred.promise;
      return fn();
    });
    const controller = new AbortController();

    const runPromise = createToolRunner(sandboxWriteFileTool)({
      sandboxInstance: sandbox,
      input: { path: '/workspace/a.txt', content: 'hello' },
      signal: controller.signal
    });

    await vi.waitFor(() => expect(sandbox.runWithRecovery).toHaveBeenCalledTimes(1));
    controller.abort();
    ensureDeferred.resolve();

    await expect(runPromise).rejects.toThrow(STOPPED_TOOL_RESPONSE_TEXT);
    expect(sandbox.opensandbox.writeFiles).not.toHaveBeenCalled();
  });

  it('expands PVC without replaying write_file on K8s ENOSPC so the agent decides whether to retry', async () => {
    Object.assign(getTestInstanceConfig().subservice.agentSandbox.opensandbox, {
      runtime: 'kubernetes',
      enableDynamicPvcResize: true
    });
    const expandSpy = vi
      .spyOn(pvcResizeService, 'expandSandboxPvcOnDiskFull')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const sandbox = createSandboxInstance();
    sandbox.opensandbox.writeFiles.mockResolvedValue([
      { path: '/workspace/big.txt', bytesWritten: 0, error: new Error('no space left on device') }
    ]);
    const run = () =>
      createToolRunner(sandboxWriteFileTool)({
        sandboxInstance: sandbox,
        input: { path: '/workspace/big.txt', content: 'hello world' }
      });

    await expect(run()).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('automatically expanded')
    });
    expect(expandSpy).toHaveBeenCalledTimes(1);
    expect(sandbox.opensandbox.writeFiles).toHaveBeenCalledTimes(1);

    await expect(run()).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining('Sandbox disk space is full')
    });
    expect(sandbox.opensandbox.writeFiles).toHaveBeenCalledTimes(2);
    expect(enqueueSpy).toHaveBeenCalledTimes(2);
  });
});
