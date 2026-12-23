/**
 * 沙盒业务层：处理运行态输入文件注入。
 *
 * 只封装运行态文件写入辅助，不负责 workspace 打包或编辑器文件下载。
 */
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import { isSandboxFileNotFoundError } from '../../infrastructure/opensandbox/errors';
import { SANDBOX_USER_FILES_PATH } from '@fastgpt/global/core/ai/sandbox/constants';
import {
  allocateSandboxInputFiles,
  getSandboxInputFileNameAllocation,
  joinSandboxPath,
  type SandboxInputFileNameAllocation
} from '../../utils';
import type { SandboxEventIdentityContext } from '../../observability/events';
import { readSandboxUrlFile, writeUrlFilesToSandbox, type SandboxInputFileReader } from '../file';

export type SandboxInputFile = {
  name: string;
  url: string;
  sandboxPath?: string;
};

const USER_FILES_DIR_NAME = SANDBOX_USER_FILES_PATH.replace(/\/$/, '');

/**
 * 将本轮用户输入文件写入当前 sandbox。
 *
 * 路径规则和通用 toolcall 保持一致：用户文件直接写入 user_files/<文件名>。
 * 同一工作目录内已有同名文件或同请求跨子应用/节点传入同名但不同 URL 的文件时，
 * 结合目标目录实际占用名与会话级分配表自动递增文件名并回写 sandboxPath，避免覆盖既有文件。
 */
export const injectInputFilesToSandbox = async ({
  sandbox,
  files,
  workDirectory = '',
  readInputFile = readSandboxUrlFile,
  allocation,
  eventContext
}: {
  sandbox: OpenSandboxClient;
  files: SandboxInputFile[];
  workDirectory?: string;
  readInputFile?: SandboxInputFileReader;
  allocation?: SandboxInputFileNameAllocation;
  eventContext?: SandboxEventIdentityContext;
}) => {
  if (files.length === 0) return;

  const effectiveAllocation =
    allocation ?? getSandboxInputFileNameAllocation({ sandbox, workDirectory });
  const userFilesDirectory = workDirectory
    ? joinSandboxPath(workDirectory, USER_FILES_DIR_NAME)
    : USER_FILES_DIR_NAME;

  // 在租约内枚举目标目录已占用的文件名，避免跨轮次/共享工作区静默覆盖既有附件或编辑器文件。
  const existingFilenames = await (async (): Promise<ReadonlySet<string>> => {
    try {
      const entries = await sandbox.listDirectory(userFilesDirectory);
      return new Set(entries.map((entry) => entry.name).filter(Boolean));
    } catch (error) {
      if (isSandboxFileNotFoundError(error)) {
        return new Set();
      }
      throw error;
    }
  })();

  const urlFiles = allocateSandboxInputFiles({
    items: files,
    getFilename: (file) => file.name,
    allocation: effectiveAllocation,
    existingFilenames
  }).map(({ item: file, filename }) => {
    const relativePath = `${SANDBOX_USER_FILES_PATH}${filename}`;
    file.name = filename;
    file.sandboxPath = relativePath;
    return {
      path: workDirectory ? joinSandboxPath(workDirectory, relativePath) : relativePath,
      url: file.url
    };
  });

  await writeUrlFilesToSandbox({
    sandbox,
    files: urlFiles,
    readInputFile,
    errorPrefix: 'Failed to write sandbox input file',
    ...(eventContext ? { eventContext } : {})
  });
};
