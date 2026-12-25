/**
 * 沙盒业务层：处理已有 sandbox 的文件写入、读取、路径解析和目录打包。
 *
 * 只操作调用方传入的 sandbox/client，不创建、恢复或清理 sandbox 实例。
 */
import { MAX_ARCHIVE_DEPTH } from '../constants';
import type { OpenSandboxClient } from '../infrastructure/opensandbox/opensandbox';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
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
import { trimSandboxPathRight } from '../utils';

export type SandboxUrlFile = {
  path: string;
  url: string;
};

export type SandboxInputFileReader = (url: string) => Promise<Buffer>;

type SandboxDirectoryArchive = {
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

const assertWithinSessionDirectory = (sandbox: SandboxClient, resolvedPath: string) => {
  const sessionRoot = trimSandboxPathRight(sandbox.getRuntimePaths().sessionWorkDirectory);
  if (resolvedPath !== sessionRoot && !resolvedPath.startsWith(`${sessionRoot}/`)) {
    throw new Error('Sandbox path is outside session directory');
  }
};

/**
 * 解析沙盒下载目标路径并查询其类型与体积。
 *
 * 当 provider 查询不到元数据时，对根路径和以斜杠结尾的路径按目录兜底，避免下载根工作区时误判为单文件。
 */
export async function resolveSandboxDownloadTarget({
  sandbox,
  path,
  allowAbsolutePath = true
}: {
  sandbox: SandboxClient;
  path: string;
  allowAbsolutePath?: boolean;
}): Promise<{
  providerPath: string;
  isDirectory: boolean;
  size?: number;
}> {
  const providerPath = sandbox.resolveRuntimePath(path, {
    allowAbsolutePath,
    allowOutsideWorkspace: false
  });
  const fileInfoMap = await sandbox.runWithRecovery(() =>
    sandbox.opensandbox.getFileInfo([providerPath])
  );
  const fileInfo = fileInfoMap.get(providerPath);
  const isDirectory =
    fileInfo?.isDirectory ??
    (path === '.' || path === '' || providerPath.endsWith('/') || path.endsWith('/'));

  return {
    providerPath,
    isDirectory,
    size: typeof fileInfo?.size === 'number' ? fileInfo.size : undefined
  };
}

/**
 * 递归把目录加入 ZIP 归档。
 *
 * 目录深度超过 MAX_ARCHIVE_DEPTH 时停止递归，避免异常目录结构导致打包失控；
 * 通过流式读取加入归档，文件读取错误会在归档流消费时向上抛出。
 */
export async function addDirectoryToArchive({
  sandbox,
  archive,
  dirPath,
  archivePath,
  depth = 0,
  allowAbsolutePath = true
}: {
  sandbox: SandboxClient;
  archive: SandboxDirectoryArchive;
  dirPath: string;
  archivePath: string;
  depth?: number;
  allowAbsolutePath?: boolean;
}): Promise<void> {
  if (depth > MAX_ARCHIVE_DEPTH) return;

  // depth === 0 的入口路径来自调用方，按 allowAbsolutePath 拦截绝对路径；
  // 递归子节点路径来自 listDirectory 返回的绝对路径，受限会话模式下仍须校验未越出 sessionWorkDirectory。
  const providerDirPath = sandbox.resolveRuntimePath(dirPath, {
    allowAbsolutePath: depth > 0 || allowAbsolutePath,
    allowOutsideWorkspace: false
  });
  if (!allowAbsolutePath) {
    assertWithinSessionDirectory(sandbox, providerDirPath);
  }
  const entries =
    depth === 0
      ? await sandbox.runWithRecovery(() => sandbox.opensandbox.listDirectory(providerDirPath))
      : await sandbox.opensandbox.listDirectory(providerDirPath);

  for (const entry of entries) {
    const entryArchivePath = archivePath ? `${archivePath}/${entry.name}` : entry.name;

    if (entry.isDirectory) {
      await addDirectoryToArchive({
        sandbox,
        archive,
        dirPath: entry.path,
        archivePath: entryArchivePath,
        depth: depth + 1,
        allowAbsolutePath
      });
    } else {
      const providerFilePath = sandbox.resolveRuntimePath(entry.path, {
        allowAbsolutePath: true,
        allowOutsideWorkspace: false
      });
      if (!allowAbsolutePath) {
        assertWithinSessionDirectory(sandbox, providerFilePath);
      }
      archive.append(Readable.from(sandbox.opensandbox.readFileStream(providerFilePath)), {
        name: entryArchivePath
      });
    }
  }
}
