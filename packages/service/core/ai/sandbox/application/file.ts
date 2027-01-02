/**
 * 沙盒业务层：处理已有 sandbox 的文件写入、读取、路径解析和目录打包。
 *
 * 只操作调用方传入的 sandbox/client，不创建、恢复或清理 sandbox 实例。
 */
import { MAX_ARCHIVE_DEPTH } from '../constants';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { shellQuote } from '@fastgpt/global/common/string/utils';
import { ApiHttpError } from '../../../../common/http/apiError';
import type { OpenSandboxClient } from '../infrastructure/opensandbox/opensandbox';
import { getSandboxStaticRuntimePaths } from '../infrastructure/opensandbox/runtimeProfile';
import { posix } from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { SandboxClient } from './runtime/client';
import { readExternalFileBuffer } from '../../../../common/file/read/external';
import { isSandboxDiskFullError } from '../infrastructure/opensandbox/errors';
import { enqueueSandboxDiskCheck } from './diskCheck';
import { expandSandboxPvcOnDiskFull } from './pvcResize/service';
import type { SandboxEventIdentityContext } from '../observability/events';
import {
  assertDockerSandboxWorkspaceWritable,
  rethrowSandboxDiskQuotaExceededError
} from './quota';
import { getSandboxRuntimePaths, resolveSandboxRuntimePath, trimSandboxPathRight } from '../utils';

export type SandboxUrlFile = {
  path: string;
  url: string;
};

export type SandboxInputFileReader = (url: string) => Promise<Buffer>;

type SandboxDirectoryArchive = NodeJS.EventEmitter & {
  append: (source: Readable, data: { name: string }) => unknown;
};

/** 读取准备写入 Sandbox 的远程文件，禁止相对 URL 回环访问本机 API。 */
export const readSandboxUrlFile = async (url: string) => {
  return (await readExternalFileBuffer({ url })).buffer;
};

/**
 * 在写入文件前创建其父目录。
 *
 * Sandbox 文件系统运行在 POSIX 环境，createDirectories 会递归创建目录；这里同时去重，
 * 避免批量文件落在同一目录时重复调用 provider。
 */
export async function prepareSandboxFileParentDirectories(
  sandbox: OpenSandboxClient,
  paths: string[]
) {
  const parentDirectories = [
    ...new Set(
      paths
        .filter(Boolean)
        .map((path) => posix.dirname(path))
        .filter((path) => path !== '.' && path !== '/')
    )
  ];

  if (parentDirectories.length === 0) return;
  await sandbox.createDirectories(parentDirectories);
}

/**
 * 将远程 URL 文件写入已存在的 sandbox 实例。
 *
 * 这里不负责 sandbox 生命周期，只统一处理下载和 writeFiles。
 */
export async function writeUrlFilesToSandbox({
  sandbox,
  files,
  readInputFile = readSandboxUrlFile,
  errorPrefix = 'Failed to write file',
  eventContext
}: {
  sandbox: OpenSandboxClient;
  files: SandboxUrlFile[];
  readInputFile?: SandboxInputFileReader;
  errorPrefix?: string;
  eventContext?: SandboxEventIdentityContext;
}) {
  const validFiles = files.filter(({ path }) => Boolean(path));
  if (validFiles.length === 0) return;

  const resolvedEventContext: SandboxEventIdentityContext = eventContext ?? {
    sandboxId: sandbox.sandboxId,
    instanceId: sandbox.id,
    claimName: sandbox.workspaceClaimName,
    sourceType: sandbox.sourceType
  };

  // Docker 软限制在下载远程文件前提前拦截超限（非 Docker 零开销跳过）；K8s 遇 ENOSPC 自动扩容重试 1 次。
  await assertDockerSandboxWorkspaceWritable(sandbox, resolvedEventContext);
  const writeEntries = await Promise.all(
    validFiles.map(({ path, url }) => readInputFile(url).then((data) => ({ path, data })))
  );
  let pendingEntries = writeEntries;
  const writePending = async () => {
    await prepareSandboxFileParentDirectories(
      sandbox,
      pendingEntries.map(({ path }) => path)
    );
    const results = await sandbox.writeFiles(pendingEntries);
    const failed = results.filter((item): item is (typeof results)[number] & { error: Error } =>
      Boolean(item?.error)
    );
    if (failed.length === 0) return;

    // 仅按结果索引保留未写入成功的条目，避免部分成功时把已落盘字节计入扩容等待目标或重复覆写。
    pendingEntries = pendingEntries.filter((_, index) => Boolean(results[index]?.error));

    const primary = failed.find((item) => isSandboxDiskFullError(item.error)) ?? failed[0];
    throw new Error(`${errorPrefix} ${primary.path}: ${primary.error.message}`, {
      cause: primary.error
    });
  };

  try {
    await writePending().catch(async (error) => {
      const incomingBytes = pendingEntries.reduce((sum, entry) => sum + entry.data.byteLength, 0);
      if (
        !isSandboxDiskFullError(error) ||
        !(await expandSandboxPvcOnDiskFull({ sandbox, incomingBytes }))
      ) {
        throw error;
      }
      await writePending();
    });
  } catch (error) {
    rethrowSandboxDiskQuotaExceededError(error, resolvedEventContext);
  } finally {
    enqueueSandboxDiskCheck(sandbox);
  }
}

const SANDBOX_PATH_CHECK_TIMEOUT_MS = 5_000;

/** 唤醒容器前的前置静态路径校验：拦截 `..`、反斜杠、控制字符（含 `\0`）及 App 沙盒绝对路径，统一 HTTP 400 拒绝。 */
export function assertAuthorizedSandboxRequestPath({
  sourceType,
  chatId,
  path
}: {
  sourceType: ChatSourceTypeEnum;
  chatId: string;
  path: string;
}): string {
  if (path.includes('\\') || /[\u0000-\u001F\u007F]/.test(path)) {
    throw new ApiHttpError(400, 'Invalid sandbox path');
  }
  try {
    const runtimePaths = getSandboxRuntimePaths({
      sourceType,
      workDirectory: getSandboxStaticRuntimePaths().workDirectory,
      chatId
    });
    return resolveSandboxRuntimePath({
      path,
      runtimePaths,
      options: {
        allowAbsolutePath: sourceType !== ChatSourceTypeEnum.app,
        allowOutsideWorkspace: false
      }
    });
  } catch (error) {
    throw new ApiHttpError(400, error instanceof Error ? error.message : 'Invalid sandbox path');
  }
}

/** 轻量 `realpath` 防逃出 `workspaceRoot` 校验（download / export / getHtmlPreviewLink 入口调用）。 */
export async function assertSandboxPathWithinWorkspaceRealpath({
  sandbox,
  providerPath
}: {
  sandbox: SandboxClient;
  providerPath: string;
}): Promise<string> {
  const workspaceRoot = trimSandboxPathRight(sandbox.getRuntimePaths().workspaceRoot);
  const script = [
    `root=$(realpath -m -- ${shellQuote(workspaceRoot)}) || exit 1`,
    `target=$(realpath -m -- ${shellQuote(providerPath)}) || exit 1`,
    '[ -n "$root" ] && [ -n "$target" ] || exit 1',
    'case "$target" in "$root"|"$root"/*) printf "%s" "$target" ;; *) exit 1 ;; esac'
  ].join('\n');
  const result = await sandbox.opensandbox.execute(script, {
    timeoutMs: SANDBOX_PATH_CHECK_TIMEOUT_MS,
    idempotent: true
  });
  const resolved = trimSandboxPathRight(result.stdout.replace(/\r?\n$/, ''));
  if (
    result.exitCode !== 0 ||
    !resolved ||
    (resolved !== workspaceRoot && !resolved.startsWith(`${workspaceRoot}/`))
  ) {
    throw new ApiHttpError(400, 'Sandbox path is outside workspace');
  }
  return resolved;
}

/**
 * 解析沙盒下载目标路径并查询其类型与体积。
 *
 * 路径规范化与 provider 一致并校验 `realpath` 未逃出 `workspaceRoot`；
 * 缺少元数据时保留未知类型，不能凭末尾斜杠签发目录票据。
 */
export async function resolveSandboxDownloadTarget(
  sandbox: SandboxClient,
  path: string
): Promise<{
  providerPath: string;
  isDirectory: boolean | undefined;
  size?: number;
}> {
  const allowAbsolutePath = sandbox.getContext().sourceType !== ChatSourceTypeEnum.app;
  const resolved = sandbox.resolveRuntimePath(path, {
    allowAbsolutePath,
    allowOutsideWorkspace: false
  });
  let providerPath = posix.resolve(resolved);
  const fileInfoMap = await sandbox.runWithRecovery(async () => {
    providerPath = await assertSandboxPathWithinWorkspaceRealpath({ sandbox, providerPath });
    return sandbox.opensandbox.getFileInfo([providerPath]);
  });
  const fileInfo = fileInfoMap.get(providerPath);
  return {
    providerPath,
    isDirectory: fileInfo?.isDirectory,
    size: typeof fileInfo?.size === 'number' ? fileInfo.size : undefined
  };
}

/**
 * 递归把目录加入 ZIP 归档。
 *
 * 仅处理 OpenSandbox `listDirectory` 原生返回的常规目录与常规文件（`isDirectory` / `isFile`），
 * 自动跳过 `symlink` 与 `other` 特殊文件（零额外容器进程）；
 * 目录深度超过 MAX_ARCHIVE_DEPTH 时停止递归，文件读取错误会在归档流消费时向上抛出。
 */
export async function addDirectoryToArchive({
  sandbox,
  archive,
  dirPath,
  archivePath,
  depth = 0,
  signal
}: {
  signal?: AbortSignal;
  sandbox: SandboxClient;
  archive: SandboxDirectoryArchive;
  dirPath: string;
  archivePath: string;
  depth?: number;
}): Promise<void> {
  signal?.throwIfAborted();
  if (depth > MAX_ARCHIVE_DEPTH) return;

  const providerDirPath = sandbox.resolveRuntimePath(dirPath, {
    allowAbsolutePath: true,
    allowOutsideWorkspace: false
  });
  const entries =
    depth === 0
      ? await sandbox.runWithRecovery(() => sandbox.opensandbox.listDirectory(providerDirPath))
      : await sandbox.opensandbox.listDirectory(providerDirPath);

  for (const entry of entries) {
    signal?.throwIfAborted();
    const entryArchivePath = archivePath ? `${archivePath}/${entry.name}` : entry.name;

    if (entry.isDirectory) {
      await addDirectoryToArchive({
        sandbox,
        archive,
        dirPath: entry.path,
        archivePath: entryArchivePath,
        signal,
        depth: depth + 1
      });
    } else if (entry.isFile) {
      const providerFilePath = sandbox.resolveRuntimePath(entry.path, {
        allowAbsolutePath: true,
        allowOutsideWorkspace: false
      });
      const source = Readable.from(sandbox.opensandbox.readFileStream(providerFilePath), {
        objectMode: false
      });
      try {
        archive.append(source, { name: entryArchivePath });
        // archiver 会立即把小文件读进内部 PassThrough。等 entry 完成再开下一份，避免排队整个目录。
        await Promise.all([
          finished(source, { cleanup: true, signal }),
          once(archive, 'entry', { signal })
        ]);
      } finally {
        source.destroy();
      }
    }
  }
}
