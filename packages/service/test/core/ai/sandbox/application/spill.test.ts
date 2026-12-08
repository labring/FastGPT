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
  const writeFiles = vi.fn(async (entries: { path: string; data: string | Uint8Array }[]) =>
    entries.map((entry) => {
      files.set(entry.path, entry.data.toString());
      return {
        path: entry.path,
        bytesWritten: Buffer.byteLength(entry.data),
        error: null
      };
    })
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

  const opensandbox = {
    sandboxId: 'sandbox_spill',
    workspaceClaimName: 'claim_spill',
    sourceType,
    createDirectories,
    writeFiles,
    readFileStream
  };
  const resolveRuntimePath = vi.fn(
    (path?: string, options?: { allowAbsolutePath?: boolean; allowOutsideWorkspace?: boolean }) =>
      resolveSandboxRuntimePath({ path, runtimePaths, options })
  );
  const client = {
    opensandbox,
    resolveRuntimePath,
    runWithRecovery: vi.fn(async <T>(fn: () => Promise<T>) => fn()),
    // 旧实现直接调用裸 writer；保留别名，让修复前用例能真正跑到路径/覆盖问题而不是模块缺失。
    createDirectories,
    writeFiles
  };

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
    sandboxInstance: sandbox.client as any,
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
      sandbox: sandbox.client as any,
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
        sandbox: sandbox.client as any,
        callId: 'same_vendor_call_id',
        content: firstContent
      })
    );
    const secondPath = expectPath(
      await spillToolResponseToSandbox({
        sandbox: sandbox.client as any,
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
        sandbox: sandbox.client as any,
        callId: 'call_large_orders',
        content
      })
    );

    const lineRead = await readPath(sandbox, path);
    expect(lineRead.response).toContain('Line 1 exceeds');

    const target = orders[500];
    const targetOffset = Buffer.byteLength(content.slice(0, content.indexOf(target.id)), 'utf8');
    const byteRead = await sandboxReadFileTool.execute({
      sandboxInstance: sandbox.client as any,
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
      sandbox: sandbox.client as any,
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
      sandbox: sandbox.client as any,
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
      sandbox: sandbox.client as any,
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

  it('reports a write error instead of throwing so compression can continue', async () => {
    const sandbox = createMemorySandbox();
    sandbox.opensandbox.writeFiles.mockResolvedValueOnce([
      {
        path: '/workspace/sessions/chat_1/.fastgpt/tool-results/failed.json',
        bytesWritten: 0,
        error: new Error('disk full')
      }
    ] as any);

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client as any,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'disk full' });
  });

  it('reports a thrown directory error instead of throwing', async () => {
    const sandbox = createMemorySandbox();
    sandbox.opensandbox.createDirectories.mockRejectedValueOnce(new Error('sandbox gone'));

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client as any,
      callId: 'call_1',
      content: 'x'
    });

    expect(result).toEqual({ error: 'sandbox gone' });
  });

  it('keeps the call id inside one safe path segment', async () => {
    const sandbox = createMemorySandbox();

    const result = await spillToolResponseToSandbox({
      sandbox: sandbox.client as any,
      callId: '../escape/../../etc',
      content: 'x'
    });

    const path = expectPath(result);
    expect(path.startsWith('.fastgpt/tool-results/')).toBe(true);
    expect(path.split('/')).toHaveLength(3);
    expect(path.includes('..')).toBe(false);
  });
});
