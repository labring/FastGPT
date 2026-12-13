/** 运行态 client 只管理连接复用、工作目录、自愈重连和命令执行；生命周期交由 runtime/service。 */
import type { ExecuteResult } from '@fastgpt/global/core/ai/sandbox/type';
import { isAppSandboxSourceType } from '@fastgpt/global/common/chat/source';
import { getErrText, UserError } from '@fastgpt/global/common/error/utils';
import { throwIfAborted } from '@fastgpt/global/common/system/utils';
import { getLogger, LogCategories } from '../../../../../common/logger';
import { raceWithAbortSignal } from '../../../../../common/system/abort';
import {
  getSafeReason,
  isRecoverableSandboxError,
  SandboxOutcomeUnknownError,
  toSafeSandboxErrorLog
} from '../../infrastructure/opensandbox/errors';
import { disconnectSandbox } from '../../infrastructure/opensandbox/opensandbox';
import { getSandboxStaticRuntimePaths } from '../../infrastructure/opensandbox/runtimeProfile';
import type { OpenSandboxClient } from '../../infrastructure/opensandbox/opensandbox';
import { deleteSandboxResource, stopSandboxResource } from '../resource';
import { extractSandboxErrorDiagnostic } from '../../observability/diagnostic';
import {
  isSandboxErrorRecorded,
  recordSandboxRuntimeFailed,
  type SandboxEventIdentityContext
} from '../../observability/events';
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
    // 交由 raceWithAbortSignal 先挂好 .catch() 再判断 signal.aborted，避免共享任务迟到拒绝变成未捕获异常。
    await raceWithAbortSignal(sharedPromise, signal);
    throwIfAborted(signal);
  }

  /**
   * 仅对已准备好的客户端执行一次失败自愈（不重复调用 `ensureAvailable`）：
   * - 可恢复异常在首次尝试后 `recover()` 并重放一次；
   * - `SandboxOutcomeUnknownError` 在首次尝试且底层原因可恢复时尽力 `recover()` 修复连接，但绝不重放并原样上抛；
   * - 若调用方已主动中止，则直接上抛避免无意义的容器恢复。
   */
  async retryOnRecoverableError<T>(
    fn: () => Promise<T>,
    options?: { signal?: AbortSignal }
  ): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await fn();
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        if (error instanceof SandboxOutcomeUnknownError) {
          // 非幂等原语回报结果未知：仅首次尝试且根因可恢复时尽力修复连接供后续调用使用，绝不重放 fn。
          if (attempt === 0 && isRecoverableSandboxError(error.cause)) {
            await this.waitForSharedPromiseWithSignal(this.recover(), options?.signal).catch(
              (recoverError) => {
                if (options?.signal?.aborted) throw recoverError;
                logger.warn('Failed to recover sandbox after uncertain transient error', {
                  sandboxId: this.query.sandboxId,
                  error: extractSandboxErrorDiagnostic(recoverError).message
                });
              }
            );
          }
          throw error;
        }
        if (attempt === 0 && isRecoverableSandboxError(error)) {
          await this.waitForSharedPromiseWithSignal(this.recover(), options?.signal);
          continue;
        }
        throw error;
      }
    }
    throw new Error('Unreachable');
  }

  /** 确保运行时可用后执行业务操作，遇到可恢复的容器/连接异常时自动自愈重试一次（结果未知错误只修复连接不重放）。 */
  async runWithRecovery<T>(
    fn: () => Promise<T>,
    options?: { skipEnsureAvailable?: boolean; signal?: AbortSignal }
  ): Promise<T> {
    throwIfAborted(options?.signal);
    if (!options?.skipEnsureAvailable) {
      await this.waitForSharedPromiseWithSignal(this.ensureAvailable(), options?.signal);
    }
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

  /** 返回统一的观测事件归属上下文，供运行态异常与满盘事件复用。 */
  getEventContext(): SandboxEventIdentityContext {
    return {
      sandboxId: this.query.sandboxId,
      instanceId: this.runtime.opensandbox.id,
      claimName: this.runtime.opensandbox.workspaceClaimName,
      sourceType: this.query.sourceType,
      sourceId: this.query.sourceId,
      teamId: this.runtime.resource.teamId,
      userId: this.query.userId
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
    return resolveSandboxRuntimePath({ path, runtimePaths: this.runtimePaths, options });
  }

  /**
   * 在可用 sandbox 中执行命令；先幂等准备会话目录，命令本体默认非幂等（仅确认容器失效时重放，未决超时仅修复连接并回报结果未知）。
   */
  async exec(
    command: string,
    options?: { timeout?: number; signal?: AbortSignal; idempotent?: boolean }
  ): Promise<ExecuteResult> {
    if (options?.signal?.aborted) {
      return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
    }

    let attemptContext = this.getEventContext();

    try {
      await this.waitForSharedPromiseWithSignal(this.ensureAvailable(), options?.signal);
    } catch (err) {
      if (options?.signal?.aborted) {
        return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
      }
      if (!(err instanceof UserError) && !isSandboxErrorRecorded(err)) {
        recordSandboxRuntimeFailed({
          error: err,
          context: attemptContext
        });
      }
      return {
        stdout: '',
        stderr: `Sandbox service is not available: ${err instanceof UserError ? getErrText(err) : getSafeReason(err, 'Unknown sandbox error')}`,
        exitCode: -1
      };
    }

    const ensureWorkDirectory = () => {
      // 每次准备目录时绑定当次连接快照；若触发自愈切到新容器并重放，重放尝试会更新为新容器归属。
      attemptContext = this.getEventContext();
      return this.waitForSharedPromiseWithSignal(this.prepareWorkDirectory(), options?.signal);
    };

    const runCommand = async () => {
      // 确认容器不可用触发 recover() 后 preparedWorkDirectory 会被清空，重放前需补建会话目录。
      await ensureWorkDirectory();
      // 绑定本次实际执行命令的容器快照：重放时更新为新容器；结果未知仅修复连接不重放时保留原执行者。
      attemptContext = this.getEventContext();
      return this.opensandbox.execute(command, {
        timeoutMs: options?.timeout ? options.timeout * 1000 : undefined,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.idempotent ? { idempotent: true } : {}),
        ...(isAppSandboxSourceType(this.query.sourceType)
          ? { workingDirectory: this.runtimePaths.sessionWorkDirectory }
          : {})
      });
    };

    try {
      // 1. 幂等准备会话工作目录，避免目录创建遇 SDK 超时占用命令执行重试机会。
      await this.retryOnRecoverableError(ensureWorkDirectory, { signal: options?.signal });
      // 2. 执行命令本体：由 OpenSandboxClient.execute 按幂等性决定是否抛 SandboxOutcomeUnknownError。
      return await this.retryOnRecoverableError(runCommand, { signal: options?.signal });
    } catch (err: unknown) {
      if (options?.signal?.aborted) {
        return { stdout: '', stderr: 'Command execution aborted', exitCode: -1 };
      }
      if (err instanceof SandboxOutcomeUnknownError) {
        const { code, stage } = toSafeSandboxErrorLog(err);
        // 日志复用已脱敏的 error 摘要，仅附带结构化 code/stage，避免写入重复原文或凭据。
        recordSandboxRuntimeFailed({
          level: 'warn',
          error: err,
          context: attemptContext,
          extraLogFields: { code, ...(stage ? { stage } : {}) }
        });
        return {
          stdout: '',
          stderr:
            `Command execution outcome is unknown (${err.reason}). ` +
            'The command may have already started or taken effect; verify the current workspace state before retrying.',
          exitCode: -1
        };
      }
      const { code, stage, reason } = toSafeSandboxErrorLog(err);
      if (!(err instanceof UserError) && !isSandboxErrorRecorded(err)) {
        recordSandboxRuntimeFailed({
          level: 'error',
          error: err,
          context: attemptContext,
          extraLogFields: { code, ...(stage ? { stage } : {}) }
        });
      }
      return {
        stdout: '',
        stderr: `Failed to execute sandbox: ${reason}`,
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
