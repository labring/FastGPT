/** 运行态 client 只管理连接复用、工作目录、自愈重连和命令执行；生命周期交由 runtime/service。 */
import type { ExecuteResult } from '@fastgpt/global/core/ai/sandbox/type';
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { throwIfAborted } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../../../common/logger';
import { isRecoverableSandboxError } from '../../infrastructure/opensandbox/errors';
import { disconnectSandbox } from '../../infrastructure/opensandbox/opensandbox';
import { getSandboxStaticRuntimePaths } from '../../infrastructure/opensandbox/runtimeProfile';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import { deleteSandboxResource, stopSandboxResource } from '../resource';
import { getSandboxRuntimePaths, resolveSandboxRuntimePath } from '../../utils';
import type { SandboxClientQuery, SandboxRuntimeOptions, PreparedSandboxRuntime } from './type';
import { ensureSandboxRuntime } from './service';

const logger = getLogger(LogCategories.MODULE.AI.SANDBOX);

/** 每个 client 持有独立连接；复用或自愈时重新准备运行态，避免跨 generation 使用旧句柄。 */
export class SandboxClient {
  private runtime: PreparedSandboxRuntime;
  private readonly query: SandboxClientQuery;
  private readonly prepare: (
    connection: PreparedSandboxRuntime,
    options?: { verifyHealth?: boolean }
  ) => Promise<PreparedSandboxRuntime>;
  private ensureAvailablePromise?: Promise<void>;
  private preparedWorkDirectory?: { opensandbox: OpenSandboxClient; promise: Promise<void> };
  private get runtimePaths() {
    return getSandboxRuntimePaths({
      sourceType: this.query.sourceType,
      workDirectory: getSandboxStaticRuntimePaths().workDirectory,
      chatId: this.query.chatId
    });
  }

  constructor(params: {
    query: SandboxClientQuery;
    runtime: PreparedSandboxRuntime;
    prepare: (
      connection: PreparedSandboxRuntime,
      options?: { verifyHealth?: boolean }
    ) => Promise<PreparedSandboxRuntime>;
  }) {
    this.query = params.query;
    this.runtime = params.runtime;
    this.prepare = params.prepare;
  }

  get opensandbox(): OpenSandboxClient {
    return this.runtime.opensandbox;
  }

  /** 同一个 client 上并行工具调用共用准备任务，不缓存跨调用的生命周期状态。 */
  async ensureAvailable(options?: { verifyHealth?: boolean }) {
    if (this.ensureAvailablePromise) return this.ensureAvailablePromise;
    const promise = (async () => {
      const previous = this.runtime.opensandbox;
      this.runtime = await this.prepare(this.runtime, options);
      if (previous !== this.runtime.opensandbox) {
        this.preparedWorkDirectory = undefined;
        await disconnectSandbox(previous);
      }
    })();
    this.ensureAvailablePromise = promise;
    try {
      await promise;
    } finally {
      if (this.ensureAvailablePromise === promise) this.ensureAvailablePromise = undefined;
    }
  }

  /** 在乐观直连后的首次业务操作遭遇容器消失或挂载断连时，强制走慢路径探测并重连或重建容器。 */
  async recover(): Promise<void> {
    await disconnectSandbox(this.runtime.opensandbox);
    this.preparedWorkDirectory = undefined;
    await this.ensureAvailable({ verifyHealth: true });
  }

  /**
   * 在不取消底层共享 Promise（如 ensureAvailable/prepareWorkDirectory）的前提下，
   * 让当前调用方响应取消信号提前脱身，并在共享任务完成后复核信号，阻断迟到副作用。
   */
  private async waitForSharedPromiseWithSignal(
    sharedPromise: Promise<void>,
    signal?: AbortSignal
  ): Promise<void> {
    throwIfAborted(signal);
    if (!signal) {
      await sharedPromise;
      return;
    }

    let cleanupAbortListener: (() => void) | undefined;
    const abortPromise = new Promise<never>((_, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error('Sandbox operation aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      cleanupAbortListener = () => signal.removeEventListener('abort', onAbort);
    });
    void sharedPromise.catch(() => {});

    try {
      await Promise.race([sharedPromise, abortPromise]);
    } finally {
      cleanupAbortListener?.();
    }

    throwIfAborted(signal);
  }

  /**
   * 仅对已准备好的客户端执行一次失败自愈重试（不重复调用 `ensureAvailable`）；
   * 若调用方已主动中止，则直接上抛避免无意义的容器恢复。
   */
  async retryOnRecoverableError<T>(
    fn: () => Promise<T>,
    options?: { signal?: AbortSignal }
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (options?.signal?.aborted || !isRecoverableSandboxError(error)) {
        throw error;
      }
      await this.waitForSharedPromiseWithSignal(this.recover(), options?.signal);
      throwIfAborted(options?.signal);
      return await fn();
    }
  }

  /** 确保运行时可用后执行业务操作，遇到可恢复的容器/连接异常时自动自愈重试一次。 */
  async runWithRecovery<T>(
    fn: () => Promise<T>,
    options?: { skipEnsureAvailable?: boolean; signal?: AbortSignal }
  ): Promise<T> {
    throwIfAborted(options?.signal);
    if (!options?.skipEnsureAvailable) {
      await this.waitForSharedPromiseWithSignal(this.ensureAvailable(), options?.signal);
    }
    throwIfAborted(options?.signal);
    return this.retryOnRecoverableError(fn, options);
  }

  /** 为 App 和 Builder 会话创建默认工作目录，连接切换后重新准备；Skill 使用共享根目录。 */
  private prepareWorkDirectory() {
    if (!isAppSandboxSourceType(this.query.sourceType)) return Promise.resolve();
    const opensandbox = this.opensandbox;
    if (this.preparedWorkDirectory?.opensandbox === opensandbox)
      return this.preparedWorkDirectory.promise;
    const promise = opensandbox
      .createDirectories([this.runtimePaths.sessionWorkDirectory])
      .catch((error) => {
        if (this.preparedWorkDirectory?.opensandbox === opensandbox)
          this.preparedWorkDirectory = undefined;
        throw error;
      });
    this.preparedWorkDirectory = { opensandbox, promise };
    return promise;
  }

  getSandboxId() {
    return this.query.sandboxId;
  }

  getContext() {
    return {
      sourceType: this.query.sourceType,
      sourceId: this.query.sourceId,
      userId: this.query.userId,
      chatId: this.query.chatId
    };
  }

  getRuntimePaths() {
    return this.runtimePaths;
  }

  /** 将调用方文件路径解析到当前会话目录；显式允许绝对路径时默认限制在工作区内。 */
  resolveRuntimePath(
    path?: string,
    options: { allowAbsolutePath?: boolean; allowOutsideWorkspace?: boolean } = {}
  ) {
    return resolveSandboxRuntimePath(path, this.runtimePaths, options);
  }

  /**
   * 在可用 sandbox 中执行命令。
   *
   * 执行前会先 ensureAvailable；若乐观直连遇到容器丢失或挂载断连则自愈重连后重试 1 次。
   * 失败时返回标准 ExecuteResult，让 workflow 能把错误当作工具输出处理。
   */
  async exec(
    command: string,
    options?: { timeout?: number; signal?: AbortSignal }
  ): Promise<ExecuteResult> {
    if (options?.signal?.aborted) {
      return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
    }

    try {
      await this.waitForSharedPromiseWithSignal(this.ensureAvailable(), options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) {
        return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
      }
      logger.error('Failed to ensure sandbox available', {
        sandboxId: this.query.sandboxId,
        error: err
      });
      return {
        stdout: '',
        stderr: `Sandbox service is not available: ${getErrText(err)}`,
        exitCode: -1
      };
    }

    const runCommand = async () => {
      await this.waitForSharedPromiseWithSignal(this.prepareWorkDirectory(), options?.signal);
      throwIfAborted(options?.signal);
      return this.opensandbox.execute(command, {
        timeoutMs: options?.timeout ? options.timeout * 1000 : undefined,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(isAppSandboxSourceType(this.query.sourceType)
          ? { workingDirectory: this.runtimePaths.sessionWorkDirectory }
          : {})
      });
    };

    try {
      return await this.retryOnRecoverableError(runCommand, options);
    } catch (err: unknown) {
      if (options?.signal?.aborted) {
        return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
      }
      logger.error('Failed to execute sandbox', { sandboxId: this.query.sandboxId, error: err });
      return {
        stdout: '',
        stderr: `Failed to execute sandbox: ${getErrText(err)}`,
        exitCode: -1
      };
    }
  }

  /** 释放底层 OpenSandbox 连接句柄。 */
  async close(): Promise<void> {
    await disconnectSandbox(this.opensandbox);
  }

  /** 删除当前运行态 client 对应的资源记录、持久卷和远端容器。 */
  async delete() {
    await this.close();
    await deleteSandboxResource({
      sandboxId: this.query.sandboxId
    });
  }

  /** 停止远端容器并把本地实例状态标记为 stopped。 */
  async stop() {
    await this.close();
    await stopSandboxResource({
      sandboxId: this.query.sandboxId
    });
  }
}

/** 真实业务使用入口：统一准备运行态后返回 client。 */
export async function getSandboxClient(
  query: SandboxClientQuery,
  options: SandboxRuntimeOptions = {}
) {
  const runtime = await ensureSandboxRuntime({ query, options });
  return new SandboxClient({
    query,
    runtime,
    prepare: (connection, prepareOptions) =>
      ensureSandboxRuntime({
        query,
        options,
        connection,
        verifyHealth: prepareOptions?.verifyHealth
      })
  });
}
