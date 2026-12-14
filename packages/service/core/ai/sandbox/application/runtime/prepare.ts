/**
 * 沙盒业务层：定义运行态 sandbox 初始化步骤编排器。
 *
 * 只组合工作目录、输入文件、镜像源等 prepare step，不直接操作 Mongo 或 provider 配置。
 */
import type { RedisLeaseContext } from '@fastgpt/dal/redis/caches';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import type { SandboxClient } from './client';
import { injectInputFilesToSandbox, type SandboxInputFile } from './files';
import { type SandboxInputFileReader } from '../file';
import { prepareSandboxRuntimeMirrors } from './mirrors';
import { runWithSandboxRuntimeStateScope } from './state';
import type { SandboxInputFileNameAllocation } from '../../utils';
import { rethrowSandboxDiskQuotaExceededError } from '../quota';

export type SandboxPrepareContext = {
  sandbox: OpenSandboxClient;
  sandboxClient?: SandboxClient;
  lease?: RedisLeaseContext;
  workDirectory: string;
  workspaceRoot?: string;
  inputFileAllocation?: SandboxInputFileNameAllocation;
};

export type SandboxPrepareStep<Context extends SandboxPrepareContext> = (
  context: Context
) => Promise<Context>;

/** 顺序执行 sandbox prepare steps，每个 step 都返回下一步可继续消费的上下文；传入 `sandboxClient` 时自动启用按步断连自愈。 */
export const prepareSandbox = async <Context extends SandboxPrepareContext>(
  context: Context,
  ...steps: SandboxPrepareStep<Context>[]
): Promise<Context> =>
  runWithSandboxRuntimeStateScope(
    async () => {
      let currentContext: Context = context.sandboxClient
        ? { ...context, sandbox: context.sandboxClient.opensandbox }
        : context;
      let stepIndex = 0;
      let lastSandbox = currentContext.sandbox;

      const runSteps = async () => {
        if (context.sandboxClient) {
          const activeSandbox = context.sandboxClient.opensandbox;
          const sameContainer = lastSandbox.id
            ? activeSandbox.id === lastSandbox.id
            : activeSandbox === lastSandbox;
          // 同容器自愈只重试当前失败步骤，绝不重放前置步骤（如 entrypoint）；容器重建时从 step 0 重新初始化。
          if (stepIndex > 0 && sameContainer) {
            currentContext = { ...currentContext, sandbox: activeSandbox };
          } else {
            currentContext = { ...context, sandbox: activeSandbox };
            stepIndex = 0;
          }
          lastSandbox = activeSandbox;
        }

        while (stepIndex < steps.length) {
          currentContext.lease?.assertValid();
          currentContext = await steps[stepIndex](currentContext);
          stepIndex += 1;
        }
        return currentContext;
      };

      return context.sandboxClient
        ? await context.sandboxClient.runWithRecovery(
            runSteps,
            context.lease?.signal ? { signal: context.lease.signal } : undefined
          )
        : await runSteps();
    },
    context.lease ? { lease: context.lease } : undefined
  );

/** 在 sandbox 内写入 npm/pnpm/yarn/bun/pip/uv/apt 镜像源配置。 */
export const preparePackageMirrors =
  <Context extends SandboxPrepareContext>(): SandboxPrepareStep<Context> =>
  async (context) => {
    await prepareSandboxRuntimeMirrors({ sandbox: context.sandbox });
    return context;
  };

/** 确保当前 runtime 工作目录存在，供后续文件注入、entrypoint 和 skill 扫描使用。 */
export const prepareWorkDirectory =
  <Context extends SandboxPrepareContext>(): SandboxPrepareStep<Context> =>
  async (context) => {
    await context.sandbox.createDirectories([context.workDirectory]).catch((error) => {
      rethrowSandboxDiskQuotaExceededError(
        error,
        context.sandboxClient
          ? context.sandboxClient.getEventContext()
          : {
              sandboxId: context.sandbox.sandboxId,
              instanceId: context.sandbox.id,
              claimName: context.sandbox.workspaceClaimName,
              sourceType: context.sandbox.sourceType
            }
      );
    });

    return context;
  };

/** 清空工作目录内容但保留目录本身。 */
export const emptyWorkDirectory =
  <Context extends SandboxPrepareContext>(): SandboxPrepareStep<Context> =>
  async (context) => {
    const entries = await context.sandbox.listDirectory(context.workDirectory);
    const filePaths = entries.filter((entry) => !entry.isDirectory).map((entry) => entry.path);
    const directoryPaths = entries.filter((entry) => entry.isDirectory).map((entry) => entry.path);

    if (filePaths.length > 0) {
      const deleteResults = await context.sandbox.deleteFiles(filePaths);
      const failedDelete = deleteResults.find((result) => result.error || !result.success);
      if (failedDelete) {
        throw new Error(
          `Failed to clean workspace file ${failedDelete.path}: ${failedDelete.error?.message ?? 'delete failed'}`,
          { cause: failedDelete.error ?? undefined }
        );
      }
    }
    if (directoryPaths.length > 0) {
      await context.sandbox.deleteDirectories(directoryPaths);
    }

    return context;
  };

/** 将本轮用户输入文件写入 sandbox 的 user_files 目录。 */
export const injectCurrentInputFiles =
  <Context extends SandboxPrepareContext>(
    currentFiles: SandboxInputFile[],
    readInputFile?: SandboxInputFileReader
  ): SandboxPrepareStep<Context> =>
  async (context) => {
    await injectInputFilesToSandbox({
      sandbox: context.sandbox,
      files: currentFiles,
      workDirectory: context.workDirectory,
      readInputFile,
      allocation: context.inputFileAllocation,
      ...(context.sandboxClient ? { eventContext: context.sandboxClient.getEventContext() } : {})
    });
    return context;
  };
