/**
 * 沙盒业务层：处理已有 sandbox 的文件写入、读取、路径解析和目录打包。
 *
 * 只操作调用方传入的 sandbox/client，不创建、恢复或清理 sandbox 实例。
 */
import { MAX_ARCHIVE_DEPTH } from '../constants';
import type { OpenSandboxClient } from '../infrastructure/opensandbox/opensandbox';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Readable } from 'node:stream';
import type { SandboxClient } from './runtime/client';
import { readExternalFileBuffer } from '../../../../common/file/read/external';
import { isSandboxDiskFullError } from '../infrastructure/opensandbox/errors';
import { enqueueSandboxDiskCheck } from './diskCheck';
import { expandSandboxPvcOnDiskFull } from './pvcResize/service';
import {
  assertDockerSandboxWorkspaceWritable,
  rethrowSandboxDiskQuotaExceededError
} from './quota';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { throwIfAborted } from '@fastgpt/global/common/system/utils';

export type SandboxUrlFile = {
  path: string;
  url: string;
};

export type SandboxInputFileReader = (url: string) => Promise<Buffer>;

type SandboxDirectoryArchive = {
  append: (source: Readable, data: { name: string }) => unknown;
};

/** 工具原文快照目录固定在会话工作目录内，读写工具共用同一个相对引用。 */
const TOOL_RESPONSE_SPILL_DIRECTORY = '.fastgpt/tool-results';

/** 落盘结果：成功时返回会话相对路径，失败时返回可直接展示给模型的原因。 */
export type ToolResponseSpillResult = { path: string } | { error: string };

/** 快照写入需要路径解析、文件原语和连接自愈；生产 SandboxClient 与测试替身都提供 runWithRecovery。 */
export type SandboxToolResponseSpillTarget = Pick<
  SandboxClient,
  'resolveRuntimePath' | 'opensandbox' | 'runWithRecovery'
>;

/** 只保留文件名安全字符；随机后缀保证不同调用即使复用供应商 call id 也不会互相覆盖。 */
const buildToolResponseSpillFileName = (callId: string) => {
  const safeCallId = callId.replace(/[^\w-]/g, '_').slice(0, 80) || 'tool-response';
  return `${safeCallId}-${randomUUID()}.json`;
};

/**
 * 把被结构摘要替换的工具原文写入当前会话沙箱，并返回可直接交给 sandbox_read_file 的相对路径。
 *
 * 路径解析、快照命名、Docker 写前配额和写后采样都收敛在沙箱文件层，agent-loop 只消费引用。
 * 写入/建目录失败或运行被停止时不抛出，让压缩流程继续，由调用方把失败原因写回模型。
 */
export async function spillToolResponseToSandbox({
  sandbox,
  callId,
  content,
  signal
}: {
  sandbox: SandboxToolResponseSpillTarget;
  callId: string;
  content: string;
  signal?: AbortSignal;
}): Promise<ToolResponseSpillResult> {
  const relativePath = `${TOOL_RESPONSE_SPILL_DIRECTORY}/${buildToolResponseSpillFileName(callId)}`;
  let writeStarted = false;
  const runSandboxOperation = <T>(operation: () => Promise<T>) =>
    sandbox.runWithRecovery(operation, { signal });

  try {
    throwIfAborted(signal);
    // 与附件写入共用 Docker 工作区软限门禁，超限时沿用“原文未保存”的提示路径。
    await assertDockerSandboxWorkspaceWritable(sandbox.opensandbox);
    throwIfAborted(signal);

    // 相对路径必须由当前 SandboxClient 解析到 sessionWorkDirectory，避免写入 workspaceRoot 裸路径。
    const directoryPath = sandbox.resolveRuntimePath(TOOL_RESPONSE_SPILL_DIRECTORY, {
      allowAbsolutePath: true
    });
    const providerPath = sandbox.resolveRuntimePath(relativePath, { allowAbsolutePath: true });

    await runSandboxOperation(() => sandbox.opensandbox.createDirectories([directoryPath]));
    // 建目录期间可能收到停止信号，落盘前必须再复核，不能继续产生文件副作用。
    throwIfAborted(signal);

    const [result] = await runSandboxOperation(async () => {
      // 连接准备阶段仍可能被取消；真正发写入前再复核一次，writeStarted 只标记已经发出的写入。
      throwIfAborted(signal);
      writeStarted = true;
      // 写入已经发出后不再用取消信号提前结束等待：必须等实际写入完成，
      // 否则会把“结果未知”误报成“未保存”，也会提前触发写后采样。
      return sandbox.opensandbox.writeFiles([{ path: providerPath, data: content }]);
    });
    if (!result || result.error) {
      return {
        error: result?.error?.message ?? 'unknown write error'
      };
    }

    return { path: relativePath };
  } catch (error) {
    return {
      error:
        !writeStarted && signal?.aborted
          ? 'the run was stopped before the response could be saved'
          : getErrText(error, 'unknown write error')
    };
  } finally {
    if (writeStarted) {
      enqueueSandboxDiskCheck(sandbox.opensandbox);
    }
  }
}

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
  errorPrefix = 'Failed to write file'
}: {
  sandbox: OpenSandboxClient;
  files: SandboxUrlFile[];
  readInputFile?: SandboxInputFileReader;
  errorPrefix?: string;
}) {
  const validFiles = files.filter(({ path }) => Boolean(path));
  if (validFiles.length === 0) return;

  // Docker 软限制在下载远程文件前提前拦截超限（非 Docker 零开销跳过）；K8s 遇 ENOSPC 自动扩容重试 1 次。
  await assertDockerSandboxWorkspaceWritable(sandbox);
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
    rethrowSandboxDiskQuotaExceededError(error);
  } finally {
    enqueueSandboxDiskCheck(sandbox);
  }
}

/**
 * 解析沙盒下载目标路径并查询其类型与体积。
 *
 * 当 provider 查询不到元数据时，对根路径和以斜杠结尾的路径按目录兜底，避免下载根工作区时误判为单文件。
 */
export async function resolveSandboxDownloadTarget(
  sandbox: SandboxClient,
  path: string
): Promise<{
  providerPath: string;
  isDirectory: boolean;
  size?: number;
}> {
  const providerPath = sandbox.resolveRuntimePath(path, {
    allowAbsolutePath: true,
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
  depth = 0
}: {
  sandbox: SandboxClient;
  archive: SandboxDirectoryArchive;
  dirPath: string;
  archivePath: string;
  depth?: number;
}): Promise<void> {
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
    const entryArchivePath = archivePath ? `${archivePath}/${entry.name}` : entry.name;

    if (entry.isDirectory) {
      await addDirectoryToArchive({
        sandbox,
        archive,
        dirPath: entry.path,
        archivePath: entryArchivePath,
        depth: depth + 1
      });
    } else {
      const providerFilePath = sandbox.resolveRuntimePath(entry.path, {
        allowAbsolutePath: true,
        allowOutsideWorkspace: false
      });
      archive.append(Readable.from(sandbox.opensandbox.readFileStream(providerFilePath)), {
        name: entryArchivePath
      });
    }
  }
}
