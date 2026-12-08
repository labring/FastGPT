import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import {
  spillToolResponseToSandbox,
  type ToolResponseSpillResult
} from '@fastgpt/service/core/ai/sandbox/application/file';
import { sandboxReadFileTool } from '@fastgpt/service/core/ai/sandbox/application/toolCall/readFile.tool';
import * as diskCheckModule from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import * as quotaModule from '@fastgpt/service/core/ai/sandbox/application/quota';
import { SANDBOX_TOOL_MAX_BYTES } from '@fastgpt/service/core/ai/sandbox/constants';
import {
  getSandboxRuntimePaths,
  resolveSandboxRuntimePath
} from '@fastgpt/service/core/ai/sandbox/utils';
import type { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import type { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import type { FileWriteResult } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/type';

/** 按真实 writeFiles 契约写入内存文件，测试替身与调用处共用同一份返回结构。 */
const writeMemoryEntries = (
  files: Map<string, string>,
  entries: Parameters<OpenSandboxClient['writeFiles']>[0]
): FileWriteResult[] =>
  entries.map((entry) => {
    if (typeof entry.data !== 'string' && !(entry.data instanceof Uint8Array)) {
      throw new Error('memory sandbox only supports string or Uint8Array writes');
    }
    const bytes =
      typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : Buffer.from(entry.data);
    files.set(entry.path, bytes.toString('utf8'));
    return {
      path: entry.path,
      bytesWritten: bytes.byteLength,
      error: null
    };
  });

const createMemorySandbox = ({
  sourceType = ChatSourceTypeEnum.app,
  chatId = 'chat_1',
  workspaceRoot = '/workspace'
}: {
  sourceType?: ChatSourceTypeEnum;
  chatId?: string;
  workspaceRoot?: string;
} = {}) => {
  const runtimePaths = getSandboxRuntimePaths({
    sourceType,
    workDirectory: workspaceRoot,
    chatId
  });
  const files = new Map<string, string>();
  const directories = new Set<string>();

  const createDirectories = vi.fn(async (paths: string[]) => {
    paths.forEach((path) => directories.add(path));
  });
  const writeFiles = vi.fn(
    async (entries: Parameters<OpenSandboxClient['writeFiles']>[0]): Promise<FileWriteResult[]> =>
      writeMemoryEntries(files, entries)
  );
  const readFileStream = vi.fn(
    (path: string, options?: { range?: string; offset?: number; limit?: number }) =>
      (async function* () {
        const content = files.get(path);
        if (content === undefined) {
          throw new Error(`file not found: ${path}`);
        }

        if (options?.range) {
          const matched = /^bytes=(\d+)-(\d+)$/.exec(options.range);
          if (!matched) throw new Error(`invalid range: ${options.range}`);
          const buffer = Buffer.from(content, 'utf8');
          const start = Number(matched[1]);
          const end = Math.min(Number(matched[2]) + 1, buffer.byteLength);
          if (start < buffer.byteLength) {
            yield buffer.subarray(start, end);
          }
          return;
        }

        const lines = content.split('\n');
        const start = (options?.offset ?? 1) - 1;
        const selected =
          options?.limit === undefined
            ? lines.slice(start)
            : lines.slice(start, start + options.limit);
        if (selected.length > 0) {
          yield Buffer.from(selected.join('\n'), 'utf8');
        }
      })()
  );
  const readWriteOperations = {
    createDirectories,
    writeFiles,
    readFileStream
  } satisfies Pick<OpenSandboxClient, 'createDirectories' | 'writeFiles' | 'readFileStream'>;

  const opensandbox = {
    sandboxId: 'sandbox_spill',
    workspaceClaimName: 'claim_spill',
    sourceType,
    ...readWriteOperations
  };
  const resolveRuntimePath = vi.fn(
    (path?: string, options?: { allowAbsolutePath?: boolean; allowOutsideWorkspace?: boolean }) =>
      resolveSandboxRuntimePath({ path, runtimePaths, options })
  );
  // execute 需要完整 SandboxClient；在工厂边界用真实类型收货，调用处不再重复 as any。
  const client: SandboxClient = Object.assign(Object.create(null), {
    opensandbox,
    resolveRuntimePath,
    runWithRecovery: vi.fn(async <T>(fn: () => Promise<T>) => fn())
  });

  return { client, files, directories, opensandbox, runtimePaths };
};

const expectPath = (result: ToolResponseSpillResult) => {
  if (!('path' in result)) {
    throw new Error(`expected a saved path, received: ${result.error}`);
  }
  return result.path;
};

const readPath = async (sandbox: ReturnType<typeof createMemorySandbox>, path: string) =>
  sandboxReadFileTool.execute({
    sandboxInstance: sandbox.client,
    params: { path }
  });

let quotaSpy: ReturnType<typeof vi.spyOn>;
let enqueueSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  quotaSpy = vi
    .spyOn(quotaModule, 'assertDockerSandboxWorkspaceWritable')
    .mockResolvedValue(undefined);
  enqueueSpy = vi
    .spyOn(diskCheckModule, 'enqueueSandboxDiskCheck')
    .mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('spillToolResponseToSandbox', () => {
  it('writes inside the session directory and lets sandbox_read_file consume the returned reference unchanged', async () => {
    const sandbox = createMemorySandbox();
    const content = JSON.stringify({
      orders: [{ id: 'WO-1', body: 'the first response must stay readable' }]
    });

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_1',
      content
    });

    const path = expectPath(result);
    expect(path.startsWith('.fastgpt/tool-results/')).toBe(true);
    expect(sandbox.files.has(`${sandbox.runtimePaths.sessionWorkDirectory}/${path}`)).toBe(true);
    // 关键回归：读取工具按 resolveRuntimePath 锚定会话目录，写入不能落在 workspaceRoot 裸相对路径。
    expect(sandbox.files.has(path)).toBe(false);

    const read = await readPath(sandbox, path);
    expect(read.response).toContain('the first response must stay readable');
  });

  it('gives every snapshot its own file so reused call ids never overwrite old references', async () => {
    const sandbox = createMemorySandbox();
    const firstContent = JSON.stringify({ value: 'first snapshot' });
    const secondContent = JSON.stringify({ value: 'second snapshot' });

    const firstPath = expectPath(
      await spillToolResponseToSandbox({
        sandbox: sandbox.client,
        callId: 'same_vendor_call_id',
        content: firstContent
      })
    );
    const secondPath = expectPath(
      await spillToolResponseToSandbox({
        sandbox: sandbox.client,
        callId: 'same_vendor_call_id',
        content: secondContent
      })
    );

    expect(firstPath).not.toBe(secondPath);
    await expect(readPath(sandbox, firstPath)).resolves.toMatchObject({
      response: expect.stringContaining('first snapshot')
    });
    const secondRead = await readPath(sandbox, secondPath);
    expect(secondRead.response).toContain('second snapshot');
    expect(secondRead.response).not.toContain('first snapshot');
  });

  it('reads a middle record from a 1,000-order single-line JSON via byte range', async () => {
    const sandbox = createMemorySandbox();
    const orders = Array.from({ length: 1000 }, (_, index) => ({
      id: `WO-${String(index).padStart(4, '0')}`,
      status: index % 2 === 0 ? 'open' : 'closed',
      body: `body for order ${index}`
    }));
    const content = JSON.stringify({ orders });
    expect(Buffer.byteLength(content, 'utf8')).toBeGreaterThan(SANDBOX_TOOL_MAX_BYTES);

    const path = expectPath(
      await spillToolResponseToSandbox({
        sandbox: sandbox.client,
        callId: 'call_large_orders',
        content
      })
    );

    const lineRead = await readPath(sandbox, path);
    expect(lineRead.response).toContain('Line 1 exceeds');

    const target = orders[500];
    const targetOffset = Buffer.byteLength(content.slice(0, content.indexOf(target.id)), 'utf8');
    const byteRead = await sandboxReadFileTool.execute({
      sandboxInstance: sandbox.client,
      params: {
        path,
        byteOffset: targetOffset,
        byteLimit: 512
      }
    });

    expect(byteRead.response).toContain(target.id);
    expect(byteRead.response).toContain(target.body);
  });

  it('applies the Docker workspace write guard before creating directories and samples disk usage after writing', async () => {
    const sandbox = createMemorySandbox();

    await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_quota_ok',
      content: '{"ok":true}'
    });

    expect(quotaSpy).toHaveBeenCalledWith(sandbox.opensandbox);
    expect(quotaSpy.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.opensandbox.createDirectories.mock.invocationCallOrder[0]
    );
    expect(sandbox.opensandbox.createDirectories.mock.invocationCallOrder[0]).toBeLessThan(
      sandbox.opensandbox.writeFiles.mock.invocationCallOrder[0]
    );
    expect(enqueueSpy).toHaveBeenCalledWith(sandbox.opensandbox);
  });

  it('returns the existing not-saved error path when the workspace is over quota', async () => {
    const sandbox = createMemorySandbox();
    quotaSpy.mockRejectedValueOnce(new Error('sandbox disk quota exceeded'));

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_quota_rejected',
      content: '{"large":true}'
    });

    expect(result).toEqual({ error: 'sandbox disk quota exceeded' });
    expect(sandbox.opensandbox.createDirectories).not.toHaveBeenCalled();
    expect(sandbox.opensandbox.writeFiles).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();
  });

  it('stops before writing when the run is cancelled while the directory is being created', async () => {
    const sandbox = createMemorySandbox();
    const directoryCreated = Promise.withResolvers<void>();
    sandbox.opensandbox.createDirectories.mockImplementationOnce(async () => {
      await directoryCreated.promise;
    });
    const controller = new AbortController();

    const pending = spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_stopped',
      content: '{"should":"not be written"}',
      signal: controller.signal
    });
    await vi.waitFor(() => expect(sandbox.opensandbox.createDirectories).toHaveBeenCalled());
    controller.abort();
    directoryCreated.resolve();

    const result = await pending;
    expect(result).toHaveProperty('error');
    expect(sandbox.opensandbox.writeFiles).not.toHaveBeenCalled();
  });

  it('reports the actual write result when cancellation arrives after the write was sent', async () => {
    const sandbox = createMemorySandbox();
    const writeStarted = Promise.withResolvers<void>();
    const finishWrite = Promise.withResolvers<void>();
    sandbox.opensandbox.writeFiles.mockImplementationOnce(async (entries) => {
      writeStarted.resolve();
      await finishWrite.promise;
      return writeMemoryEntries(sandbox.files, entries);
    });
    const controller = new AbortController();

    const pending = spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_cancel_after_dispatch',
      content: '{"already":"sent"}',
      signal: controller.signal
    });
    await writeStarted.promise;
    controller.abort();
    // 写入已经发出，不能提前返回“未保存”；采样也必须等实际写入完成。
    const earlyResult = await Promise.race([
      pending,
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 0))
    ]);
    expect(earlyResult).toBe('pending');
    expect(enqueueSpy).not.toHaveBeenCalled();

    finishWrite.resolve();
    const result = await pending;

    const path = expectPath(result);
    expect(sandbox.files.get(`${sandbox.runtimePaths.sessionWorkDirectory}/${path}`)).toBe(
      '{"already":"sent"}'
    );
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
      sandbox.opensandbox.writeFiles.mock.invocationCallOrder[0]
    );
  });

  it('reports the actual write error instead of a pre-write stop when a sent write fails after cancellation', async () => {
    const sandbox = createMemorySandbox();
    const writeStarted = Promise.withResolvers<void>();
    const failWrite = Promise.withResolvers<void>();
    sandbox.opensandbox.writeFiles.mockImplementationOnce(async () => {
      writeStarted.resolve();
      await failWrite.promise;
      throw new Error('disk full');
    });
    const controller = new AbortController();

    const pending = spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_fail_after_dispatch',
      content: '{"already":"sent"}',
      signal: controller.signal
    });
    await writeStarted.promise;
    controller.abort();
    failWrite.resolve();

    await expect(pending).resolves.toEqual({ error: 'disk full' });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });

  it('reports a write error instead of throwing so compression can continue', async () => {
    const sandbox = createMemorySandbox();
    sandbox.opensandbox.writeFiles.mockResolvedValueOnce([
      {
        path: '/workspace/sessions/chat_1/.fastgpt/tool-results/failed.json',
        bytesWritten: 0,
        error: new Error('disk full')
      }
    ]);

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'disk full' });
  });

  it('reports a thrown directory error instead of throwing', async () => {
    const sandbox = createMemorySandbox();
    sandbox.opensandbox.createDirectories.mockRejectedValueOnce(new Error('sandbox gone'));

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'sandbox gone' });
  });

  it('keeps the call id inside one safe path segment', async () => {
    const sandbox = createMemorySandbox();

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client,
      callId: '../escape/../../etc',
      content: 'x'
    });

    const path = expectPath(result);
    expect(path.startsWith('.fastgpt/tool-results/')).toBe(true);
    expect(path.split('/')).toHaveLength(3);
    expect(path.includes('..')).toBe(false);
  });
});
