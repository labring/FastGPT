import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { SandboxErrEnum } from '@fastgpt/global/common/error/code/sandbox';
import { UserError } from '@fastgpt/global/common/error/utils';
import {
  GIB_BYTES,
  MIB_BYTES,
  SANDBOX_PROVIDER,
  SandboxInstanceStatusEnum
} from '@fastgpt/global/core/ai/sandbox/constants';
import {
  addDirectoryToArchive,
  assertAuthorizedSandboxRequestPath,
  prepareSandboxFileParentDirectories,
  resolveSandboxDownloadTarget,
  writeUrlFilesToSandbox
} from '@fastgpt/service/core/ai/sandbox/application/file';
import * as diskCheckModule from '@fastgpt/service/core/ai/sandbox/application/diskCheck';
import * as ideAgentModule from '@fastgpt/service/core/ai/sandbox/application/ideAgent';
import * as quotaModule from '@fastgpt/service/core/ai/sandbox/application/quota';
import * as sandboxEventsModule from '@fastgpt/service/core/ai/sandbox/observability/events';
import * as pvcResizeModule from '@fastgpt/service/core/ai/sandbox/application/pvcResize/service';
import * as volumeServiceModule from '@fastgpt/service/core/ai/sandbox/infrastructure/volume/service';
import { OpenSandboxClient } from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/opensandbox';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { resolveSandboxRuntimePath } from '@fastgpt/service/core/ai/sandbox/utils';
import { SandboxClient } from '@fastgpt/service/core/ai/sandbox/application/runtime/client';
import type { PreparedSandboxRuntime } from '@fastgpt/service/core/ai/sandbox/application/runtime/type';
import type {
  DirectoryEntry,
  FileInfo
} from '@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/type';

const axiosMock = vi.hoisted(() => ({
  get: vi.fn()
}));

vi.mock('@fastgpt/service/common/api/axios', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@fastgpt/service/common/api/axios')>();
  return {
    ...mod,
    axios: axiosMock
  };
});

vi.mock('@fastgpt/service/core/ai/sandbox/infrastructure/opensandbox/runtimeProfile', () => ({
  getSandboxStaticRuntimePaths: () => ({
    workDirectory: '/workspace',
    homeDirectory: '/home/sandbox',
    skillsRootPath: '/workspace/skills',
    builtinSkillsRootPath: '/var/lib/fastgpt-runtime/skills'
  })
}));

const sessionWorkDirectory = '/workspace/sessions/chat-1';
const resolveSessionPath = (
  path: string,
  options?: { allowAbsolutePath?: boolean; allowOutsideWorkspace?: boolean }
) =>
  resolveSandboxRuntimePath({
    path,
    runtimePaths: {
      workspaceRoot: '/workspace',
      sessionWorkDirectory
    },
    options
  });

// ─── helpers ───────────────────────────────────────────────────────────────

type WriteUrlSandbox = Parameters<typeof writeUrlFilesToSandbox>[0]['sandbox'];
type ArchiveTarget = Parameters<typeof addDirectoryToArchive>[0]['archive'];

function makeSandbox(
  opensandboxOverrides: Partial<SandboxClient['opensandbox']> = {},
  sourceType: ChatSourceTypeEnum = ChatSourceTypeEnum.app
): SandboxClient {
  opensandboxOverrides = {
    execute: vi.fn(async (script: string) => {
      const match = script.match(/target=\$\(realpath -m -- '([^']+)'\)/);
      return { exitCode: 0, stdout: match?.[1] ?? sessionWorkDirectory, stderr: '' };
    }),
    ...opensandboxOverrides
  };
  const partial: Partial<SandboxClient> = {
    opensandbox: opensandboxOverrides as SandboxClient['opensandbox'],
    getContext: () => ({ sourceType, sourceId: 'app-1', userId: 'user-1', chatId: 'chat-1' }),
    getRuntimePaths: () => ({
      workspaceRoot: '/workspace',
      runtimeSkillsRoot: '/workspace/projects',
      sessionWorkDirectory
    }),
    resolveRuntimePath: vi.fn(resolveSessionPath),
    runWithRecovery: vi.fn(async <T>(fn: () => Promise<T>) =>
      fn()
    ) as SandboxClient['runWithRecovery']
  };
  return partial as SandboxClient;
}

function makeDirectoryEntry(
  name: string,
  opts: { isDirectory?: boolean; isFile?: boolean; path?: string } = {}
): DirectoryEntry {
  const isDirectory = opts.isDirectory ?? false;
  return {
    name,
    path: opts.path ?? `/workspace/${name}`,
    isDirectory,
    isFile: opts.isFile ?? !isDirectory
  };
}

function makeFileInfoMap(path: string, info: Partial<FileInfo>): Map<string, FileInfo> {
  return new Map([[path, { path, isDirectory: false, isFile: true, isSymlink: false, ...info }]]);
}

describe('writeUrlFilesToSandbox', () => {
  beforeEach(() => {
    axiosMock.get.mockReset();
  });

  it('skips entries without a target path', async () => {
    const createDirectories = vi.fn<WriteUrlSandbox['createDirectories']>();
    const writeFiles = vi.fn<WriteUrlSandbox['writeFiles']>();
    const partialSandbox: Partial<WriteUrlSandbox> = { createDirectories, writeFiles };
    const sandbox = partialSandbox as WriteUrlSandbox;

    await writeUrlFilesToSandbox({
      sandbox,
      files: [{ path: '', url: 'https://example.com/ignored.txt' }]
    });

    expect(axiosMock.get).not.toHaveBeenCalled();
    expect(createDirectories).not.toHaveBeenCalled();
    expect(writeFiles).not.toHaveBeenCalled();
  });

  it('downloads url files and writes them to sandbox', async () => {
    const first = Buffer.from('a');
    const second = Buffer.from('bc');
    axiosMock.get
      .mockResolvedValueOnce({ data: Readable.from([first]), headers: {} })
      .mockResolvedValueOnce({ data: Readable.from([second]), headers: {} });
    const createDirectories = vi.fn<WriteUrlSandbox['createDirectories']>(async () => undefined);
    const writeFiles = vi.fn<WriteUrlSandbox['writeFiles']>(async () => []);
    const partialSandbox: Partial<WriteUrlSandbox> = { createDirectories, writeFiles };
    const sandbox = partialSandbox as WriteUrlSandbox;

    await writeUrlFilesToSandbox({
      sandbox,
      files: [
        { path: '/workspace/a.txt', url: 'https://example.com/a.txt' },
        { path: '/workspace/reports/b.txt', url: 'https://example.com/b.txt' }
      ]
    });

    expect(axiosMock.get).toHaveBeenCalledWith(
      'https://example.com/a.txt',
      expect.objectContaining({ responseType: 'stream' })
    );
    expect(axiosMock.get).toHaveBeenCalledWith(
      'https://example.com/b.txt',
      expect.objectContaining({ responseType: 'stream' })
    );
    expect(createDirectories).toHaveBeenCalledWith(['/workspace', '/workspace/reports']);
    expect(writeFiles).toHaveBeenCalledWith([
      { path: '/workspace/a.txt', data: first },
      { path: '/workspace/reports/b.txt', data: second }
    ]);
    expect(createDirectories.mock.invocationCallOrder[0]).toBeLessThan(
      writeFiles.mock.invocationCallOrder[0]
    );
  });

  it('uses the injected reader for workflow context files', async () => {
    const sandbox = {
      createDirectories: vi.fn(async () => undefined),
      writeFiles: vi.fn(async () => [])
    };
    const readInputFile = vi.fn().mockResolvedValue(Buffer.from('private'));

    await writeUrlFilesToSandbox({
      sandbox: sandbox as any,
      files: [{ path: '/workspace/private.pdf', url: 'https://files.example.com/signed' }],
      readInputFile
    });

    expect(readInputFile).toHaveBeenCalledWith('https://files.example.com/signed');
    expect(axiosMock.get).not.toHaveBeenCalled();
    expect(sandbox.writeFiles).toHaveBeenCalledWith([
      { path: '/workspace/private.pdf', data: Buffer.from('private') }
    ]);
  });

  it('maps ENOSPC write failures to agentSandboxDiskQuotaExceeded with sandbox attribution context', async () => {
    const recordSpy = vi
      .spyOn(sandboxEventsModule, 'recordSandboxDiskQuotaEvent')
      .mockImplementation(() => undefined);
    const sandbox = {
      sandboxId: 'sbx-file-enospc',
      workspaceClaimName: 'claim-file-enospc',
      sourceType: ChatSourceTypeEnum.app,
      createDirectories: vi.fn(async () => undefined),
      writeFiles: vi.fn(async () => [
        {
          path: '/workspace/a.txt',
          bytesWritten: 0,
          error: new Error('write /workspace/a.txt: no space left on device')
        }
      ])
    };
    const readInputFile = vi.fn().mockResolvedValue(Buffer.from('data'));

    try {
      await expect(
        writeUrlFilesToSandbox({
          sandbox: sandbox as any,
          files: [{ path: '/workspace/a.txt', url: 'https://files.example.com/a.txt' }],
          readInputFile
        })
      ).rejects.toThrowError(new UserError(SandboxErrEnum.agentSandboxDiskQuotaExceeded));

      expect(recordSpy).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          sandboxId: 'sbx-file-enospc',
          claimName: 'claim-file-enospc',
          sourceType: ChatSourceTypeEnum.app
        })
      );
    } finally {
      recordSpy.mockRestore();
    }
  });

  it('rejects relative input URLs instead of calling an internal axios', async () => {
    const sandbox = { writeFiles: vi.fn() };

    await expect(
      writeUrlFilesToSandbox({
        sandbox: sandbox as any,
        files: [{ path: '/workspace/a.txt', url: '/api/system/file/d/token' }]
      })
    ).rejects.toThrow('absolute HTTP(S)');
    expect(axiosMock.get).not.toHaveBeenCalled();
  });

  it('keeps Docker pre-check before download, skips K8s pre-write probe, and retries only failed attachments using remaining bytes', async () => {
    const order: string[] = [];
    const sizedBuf = (bytes: number) =>
      Object.defineProperty(Buffer.alloc(0), 'byteLength', { value: bytes });
    const cfg = getTestInstanceConfig().subservice.agentSandbox;
    const dockerSpy = vi
      .spyOn(quotaModule, 'assertDockerSandboxWorkspaceWritable')
      .mockImplementation(async () => void order.push('docker-precheck'));
    const enqueueSpy = vi
      .spyOn(diskCheckModule, 'enqueueSandboxDiskCheck')
      .mockImplementation(() => undefined);
    const sbx = new OpenSandboxClient(
      { baseUrl: 'http://127.0.0.1:8080', apiKey: 'test-key', sessionId: 'sbx-file-test' },
      {
        volumes: [
          {
            name: 'workspace',
            pvc: { claimName: 'claim-file-partial' },
            mountPath: '/home/sandbox'
          }
        ]
      }
    );
    vi.spyOn(sbx, 'createDirectories').mockResolvedValue(undefined);
    const writeSpy = vi.spyOn(sbx, 'writeFiles').mockResolvedValue([]);
    const files = [
      { path: '/w/0', url: 'https://a/0' },
      { path: '/w/1', url: 'https://a/1' }
    ];
    try {
      await writeUrlFilesToSandbox({
        sandbox: sbx,
        files: [files[0]],
        readInputFile: async () => (order.push('read'), Buffer.alloc(16))
      });
      expect(order).toEqual(['docker-precheck', 'read']);
      expect(enqueueSpy).toHaveBeenLastCalledWith(sbx);

      // 2 GiB 上限下：700 MiB 成功 + 900 MiB ENOSPC -> 扩容后仅 1230 MiB 可用（< 1600 MiB），须按 900 MiB 生效并仅重试 /w/1。
      dockerSpy.mockRestore();
      vi.useFakeTimers();
      pvcResizeModule.resetSandboxPvcResizeStateForTest();
      Object.assign(cfg.opensandbox, { runtime: 'kubernetes', enableDynamicPvcResize: true });
      cfg.common.storageSizeGi = 2;
      const fs = (totalMiB: number, availableMiB: number) => ({
        totalBytes: totalMiB * MIB_BYTES,
        usedBytes: 750 * MIB_BYTES,
        availableBytes: availableMiB * MIB_BYTES
      });
      const fsSpy = vi
        .spyOn(ideAgentModule, 'getSandboxFilesystemUsage')
        .mockResolvedValueOnce(fs(990, 200))
        .mockResolvedValue(fs(1998, 1230));
      const resizeSpy = vi.spyOn(volumeServiceModule, 'resizeSessionVolume').mockResolvedValue({
        claimName: 'claim-file-partial',
        resized: true,
        capacityBytes: 2 * GIB_BYTES
      });

      const [buf700, buf900] = [sizedBuf(700 * MIB_BYTES), sizedBuf(900 * MIB_BYTES)];
      writeSpy
        .mockResolvedValueOnce([
          { path: '/w/0', bytesWritten: 700 * MIB_BYTES, error: null },
          { path: '/w/1', bytesWritten: 0, error: new Error('no space left on device') }
        ])
        .mockResolvedValueOnce([{ path: '/w/1', bytesWritten: 900 * MIB_BYTES, error: null }]);

      const promise = writeUrlFilesToSandbox({
        sandbox: sbx,
        files,
        readInputFile: async (url) => (url.endsWith('/0') ? buf700 : buf900)
      });
      await vi.runAllTimersAsync();
      await promise;

      expect(resizeSpy).toHaveBeenCalledWith('claim-file-partial', {
        storageSize: '2Gi',
        signal: expect.any(AbortSignal)
      });
      expect(fsSpy).toHaveBeenCalledTimes(2);
      expect(writeSpy).toHaveBeenLastCalledWith([{ path: '/w/1', data: buf900 }]);
      expect(enqueueSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      pvcResizeModule.resetSandboxPvcResizeStateForTest();
      Object.assign(cfg.opensandbox, { runtime: 'docker', enableDynamicPvcResize: false });
      cfg.common.storageSizeGi = 1;
    }
  });
});

describe('prepareSandboxFileParentDirectories', () => {
  it('skips paths without a writable parent directory', async () => {
    const sandbox = { createDirectories: vi.fn() };

    await prepareSandboxFileParentDirectories(sandbox as any, ['', 'file.txt', '/root.txt']);

    expect(sandbox.createDirectories).not.toHaveBeenCalled();
  });
});

// ─── resolveSandboxWorkspacePath ───────────────────────────────────────────

describe('resolveSandboxRuntimePath', () => {
  const paths = {
    workspaceRoot: '/workspace',
    sessionWorkDirectory: '/workspace'
  };

  it('把根路径和相对路径锚定到 workDirectory，默认拒绝绝对路径', () => {
    expect(
      resolveSandboxRuntimePath({
        path: '.',
        runtimePaths: {
          workspaceRoot: '/home/devbox/workspace',
          sessionWorkDirectory: '/home/devbox/workspace'
        }
      })
    ).toBe('/home/devbox/workspace');
    expect(
      resolveSandboxRuntimePath({
        path: '',
        runtimePaths: {
          workspaceRoot: '/home/devbox/workspace',
          sessionWorkDirectory: '/home/devbox/workspace/'
        }
      })
    ).toBe('/home/devbox/workspace');
    expect(
      resolveSandboxRuntimePath({
        path: 'skills/a/SKILL.md',
        runtimePaths: {
          workspaceRoot: '/home/devbox/workspace',
          sessionWorkDirectory: '/home/devbox/workspace'
        }
      })
    ).toBe('/home/devbox/workspace/skills/a/SKILL.md');
    expect(resolveSandboxRuntimePath({ path: './src/index.ts', runtimePaths: paths })).toBe(
      '/workspace/src/index.ts'
    );
    expect(() =>
      resolveSandboxRuntimePath({
        path: '/home/devbox/workspace/src/index.ts',
        runtimePaths: paths
      })
    ).toThrow('Absolute sandbox paths are not allowed');
  });
});

// ─── resolveSandboxDownloadTarget ──────────────────────────────────────────

describe('resolveSandboxDownloadTarget', () => {
  it.each([
    { path: 'src', isDirectory: true, size: undefined },
    { path: './src/', isDirectory: true, size: undefined },
    { path: 'main.py', isDirectory: false, size: 42 }
  ])('根据 provider 信息解析 $path 的类型与体积', async ({ path, isDirectory, size }) => {
    const providerPath = resolveSessionPath(path.replace(/\/$/, ''));
    const getFileInfo = vi
      .fn()
      .mockResolvedValue(makeFileInfoMap(providerPath, { isDirectory, size }));
    const sandbox = makeSandbox({ getFileInfo });

    await expect(resolveSandboxDownloadTarget(sandbox, path)).resolves.toEqual({
      providerPath,
      isDirectory,
      size
    });
    expect(getFileInfo).toHaveBeenCalledWith([providerPath]);
  });

  it('取不到元数据时不根据路径猜测类型，避免签发失效的目录票据', async () => {
    const sandbox = makeSandbox({
      getFileInfo: vi.fn().mockResolvedValue(new Map())
    });

    for (const path of ['.', '', 'workspace/', 'main.py']) {
      expect((await resolveSandboxDownloadTarget(sandbox, path)).isDirectory).toBeUndefined();
    }
  });

  it('在前置静态路径与软链逃出 workspaceRoot 时直接 HTTP 400 拦截', async () => {
    for (const [sourceType, chatId, path] of [
      [ChatSourceTypeEnum.app, 'chat-1', '../secret.txt'],
      [ChatSourceTypeEnum.app, 'chat-1', 'a\\b.txt'],
      [ChatSourceTypeEnum.app, 'chat-1', 'a\0b.txt'],
      [ChatSourceTypeEnum.app, 'chat-1', '/workspace/sessions/other'],
      [ChatSourceTypeEnum.workflowBuilder, '', '.']
    ] as const) {
      expect(() => assertAuthorizedSandboxRequestPath({ sourceType, chatId, path })).toThrowError(
        expect.objectContaining({ statusCode: 400 })
      );
    }
    expect(
      assertAuthorizedSandboxRequestPath({
        sourceType: ChatSourceTypeEnum.skillEdit,
        chatId: 'edit-debug',
        path: '/workspace/SKILL.md'
      })
    ).toBe('/workspace/SKILL.md');

    const getFileInfo = vi.fn();
    for (const execRes of [
      { exitCode: 1, stdout: '', stderr: '' },
      { exitCode: 0, stdout: '/etc/passwd', stderr: '' }
    ]) {
      const sb = makeSandbox({ execute: vi.fn().mockResolvedValueOnce(execRes), getFileInfo });
      await expect(resolveSandboxDownloadTarget(sb, 'passwd-link')).rejects.toMatchObject({
        statusCode: 400
      });
    }
    expect(getFileInfo).not.toHaveBeenCalled();
  });

  it('在 getFileInfo 遇到可恢复连接异常时通过 SandboxClient 自愈重试', async () => {
    const query = {
      sandboxId: 'sandbox-1',
      sourceType: ChatSourceTypeEnum.app as const,
      sourceId: 'app-1',
      userId: 'user-1',
      chatId: 'chat-1'
    };
    const okExec = () =>
      vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: '/workspace/sessions/chat-1/file.txt',
        stderr: ''
      });
    const brokenSandbox = {
      id: 'remote-1',
      close: vi.fn(async () => undefined),
      execute: okExec(),
      getFileInfo: vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
    };
    const recoveredSandbox = {
      id: 'remote-2',
      close: vi.fn(async () => undefined),
      execute: okExec(),
      getFileInfo: vi
        .fn()
        .mockResolvedValueOnce(
          makeFileInfoMap('/workspace/sessions/chat-1/file.txt', { isDirectory: false, size: 17 })
        )
    };
    const makeMockRuntime = (
      opensandbox: Partial<PreparedSandboxRuntime['opensandbox']>
    ): PreparedSandboxRuntime => {
      const resource: Partial<PreparedSandboxRuntime['resource']> = {
        ...query,
        provider: SANDBOX_PROVIDER,
        status: SandboxInstanceStatusEnum.running,
        teamId: 'team-1'
      };
      const partial: Partial<PreparedSandboxRuntime> = {
        resource: resource as PreparedSandboxRuntime['resource'],
        opensandbox: opensandbox as PreparedSandboxRuntime['opensandbox']
      };
      return partial as PreparedSandboxRuntime;
    };
    const initialRuntime = makeMockRuntime(brokenSandbox);
    const recoveredRuntime = makeMockRuntime(recoveredSandbox);
    let currentRuntime = initialRuntime;
    const prepare = vi.fn(async (_conn, options?: { verifyHealth?: boolean }) => {
      if (options?.verifyHealth) {
        currentRuntime = recoveredRuntime;
      }
      return currentRuntime;
    });
    const sandbox = new SandboxClient({
      query,
      runtime: initialRuntime,
      prepare
    });

    await expect(resolveSandboxDownloadTarget(sandbox, 'file.txt')).resolves.toEqual({
      providerPath: '/workspace/sessions/chat-1/file.txt',
      isDirectory: false,
      size: 17
    });
    expect(prepare).toHaveBeenCalledWith(expect.anything(), { verifyHealth: true });
    expect(brokenSandbox.close).toHaveBeenCalled();
  });
});

// ─── addDirectoryToArchive ─────────────────────────────────────────────────

describe('addDirectoryToArchive', () => {
  function makeArchive(): ArchiveTarget {
    const events = new EventEmitter();
    return Object.assign(events, {
      append: vi.fn<ArchiveTarget['append']>().mockImplementation((source) => {
        source.once('end', () => events.emit('entry'));
        source.resume();
      })
    });
  }

  it('逐文件把 provider download stream 交给 archive', async () => {
    const archive = makeArchive();
    const entries = [
      makeDirectoryEntry('ok.py', { path: '/workspace/ok.py' }),
      makeDirectoryEntry('other.py', { path: '/workspace/other.py' })
    ];
    const readFileStream = vi.fn((_path: string) =>
      (async function* () {
        yield new TextEncoder().encode('content');
      })()
    );
    const sandbox = makeSandbox({
      listDirectory: vi.fn().mockResolvedValue(entries),
      readFileStream
    });
    await addDirectoryToArchive({ sandbox, archive, dirPath: '/workspace', archivePath: '' });
    expect(archive.append).toHaveBeenCalledTimes(2);
    expect(archive.append).toHaveBeenCalledWith(expect.anything(), { name: 'ok.py' });
    expect(readFileStream).toHaveBeenCalledWith('/workspace/ok.py');
  });

  it('下游暂停时不打开下一份文件，断连后关闭当前读取', async () => {
    const abort = new AbortController();
    const entries = ['one', 'two'].map((name) =>
      makeDirectoryEntry(name, { path: '/workspace/' + name })
    );
    const readFileStream = vi.fn(async function* () {
      yield new Uint8Array(1024);
    });
    const sandbox = makeSandbox({
      listDirectory: vi.fn().mockResolvedValue(entries),
      readFileStream
    });
    let capture!: (stream: Readable) => void;
    const first = new Promise<Readable>((resolve) => {
      capture = resolve;
    });
    const run = addDirectoryToArchive({
      sandbox,
      archive: Object.assign(new EventEmitter(), {
        append: (source: Readable) => {
          capture(source);
          source.resume();
        }
      }),
      dirPath: '/workspace',
      archivePath: '',
      signal: abort.signal
    });
    const stream = await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(readFileStream).toHaveBeenCalledTimes(1);
    abort.abort();
    await expect(run).rejects.toMatchObject({ name: 'AbortError' });
    expect(stream.destroyed).toBe(true);
    expect(readFileStream).toHaveBeenCalledTimes(1);
  });

  it('深层嵌套目录递归正确', async () => {
    const archive = makeArchive();
    const listDirectory = vi
      .fn()
      .mockResolvedValueOnce([makeDirectoryEntry('a', { isDirectory: true, path: '/workspace/a' })])
      .mockResolvedValueOnce([
        makeDirectoryEntry('b', { isDirectory: true, path: '/workspace/a/b' })
      ])
      .mockResolvedValueOnce([makeDirectoryEntry('c.txt', { path: '/workspace/a/b/c.txt' })]);
    const readFileStream = vi.fn(() =>
      (async function* () {
        yield new TextEncoder().encode('deep');
      })()
    );
    const sandbox = makeSandbox({ listDirectory, readFileStream });
    await addDirectoryToArchive({ sandbox, archive, dirPath: '/workspace', archivePath: '' });
    expect(archive.append).toHaveBeenCalledWith(expect.anything(), { name: 'a/b/c.txt' });
  });

  it('超过最大深度限制时停止递归', async () => {
    const archive = makeArchive();
    const listDirectory = vi
      .fn()
      .mockResolvedValue([
        makeDirectoryEntry('sub', { isDirectory: true, path: '/workspace/sub' })
      ]);
    const sandbox = makeSandbox({ listDirectory });
    // depth=21 超过 MAX_ARCHIVE_DEPTH(20)，应直接返回不做任何操作
    await addDirectoryToArchive({
      sandbox,
      archive,
      dirPath: '/workspace',
      archivePath: '',
      depth: 21
    });
    expect(listDirectory).not.toHaveBeenCalled();
    expect(archive.append).not.toHaveBeenCalled();
  });

  it('仅归档常规目录与文件，自动跳过 listDirectory 返回的 symlink/other 特殊项（零额外容器进程）', async () => {
    const archive = makeArchive();
    const execute = vi.fn();
    const readFileStream = vi.fn(async function* () {
      yield new TextEncoder().encode('safe');
    });
    const nonFile = { isDirectory: false, isFile: false };
    const sandbox = makeSandbox({
      execute,
      listDirectory: vi
        .fn()
        .mockResolvedValue([
          makeDirectoryEntry('keep.txt', { path: '/workspace/keep.txt' }),
          makeDirectoryEntry('etc-passwd', { path: '/workspace/etc-passwd', ...nonFile }),
          makeDirectoryEntry('etc-dir-link', { path: '/workspace/etc-dir-link', ...nonFile })
        ]),
      readFileStream
    });

    await addDirectoryToArchive({ sandbox, archive, dirPath: '/workspace', archivePath: '' });
    expect(execute).not.toHaveBeenCalled();
    expect(readFileStream).toHaveBeenCalledExactlyOnceWith('/workspace/keep.txt');
    expect(archive.append).toHaveBeenCalledExactlyOnceWith(expect.anything(), { name: 'keep.txt' });
  });

  it('拒绝下载工作区外的路径与归档 provider 返回的 workspace 外绝对路径', async () => {
    const downloadSandbox = makeSandbox({ getFileInfo: vi.fn() }, ChatSourceTypeEnum.skillEdit);
    await expect(
      resolveSandboxDownloadTarget(downloadSandbox, '/etc/secret.txt')
    ).rejects.toThrow();
    await expect(
      resolveSandboxDownloadTarget(
        downloadSandbox,
        '/var/lib/fastgpt-runtime/.fastgpt-ide-agent-password'
      )
    ).rejects.toThrow();

    const archive = makeArchive();
    const readFileStream = vi.fn();
    const sandbox = makeSandbox({
      listDirectory: vi.fn().mockResolvedValue([
        makeDirectoryEntry('secret.txt', {
          path: '/etc/secret.txt'
        })
      ]),
      readFileStream
    });

    await expect(
      addDirectoryToArchive({ sandbox, archive, dirPath: '/workspace', archivePath: '' })
    ).rejects.toThrow();
    expect(readFileStream).not.toHaveBeenCalled();
    expect(archive.append).not.toHaveBeenCalled();
  });

  it('仅归档 workspace 内部子目录（包括同名 lost+found），拒绝 $HOME 等 workspace 外根目录', async () => {
    const archive = makeArchive();
    await expect(
      addDirectoryToArchive({
        sandbox: makeSandbox({ listDirectory: vi.fn() }),
        archive,
        dirPath: '/home/sandbox',
        archivePath: ''
      })
    ).rejects.toThrow();

    const listDirectory = vi.fn().mockImplementation(async (dir: string) => {
      if (dir === '/workspace') {
        return [
          makeDirectoryEntry('lost+found', {
            isDirectory: true,
            path: '/workspace/lost+found'
          })
        ];
      }
      if (dir === '/workspace/lost+found') {
        return [
          makeDirectoryEntry('keep.txt', {
            path: '/workspace/lost+found/keep.txt'
          })
        ];
      }
      return [];
    });
    const readFileStream = vi.fn(() =>
      (async function* () {
        yield new TextEncoder().encode('data');
      })()
    );
    const sandbox = makeSandbox({ listDirectory, readFileStream });

    await addDirectoryToArchive({
      sandbox,
      archive,
      dirPath: '/workspace',
      archivePath: ''
    });

    expect(archive.append).toHaveBeenCalledWith(expect.anything(), {
      name: 'lost+found/keep.txt'
    });
  });
});
