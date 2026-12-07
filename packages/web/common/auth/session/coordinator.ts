import {
  SessionLifecycleSchema,
  type SessionLifecycle
} from '@fastgpt/global/support/user/session/type';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { SESSION_PREFRESH_MS } from '@fastgpt/global/support/user/session/constants';

export type SessionRequestSnapshot = {
  epoch: number;
  generation?: number;
  /** 页面已知的会话上下文标记（sessionId:contextVersion），供浏览器写/业务请求校验跨标签切团队或换账号。 */
  context?: string;
  refreshFailure?: unknown;
};

/** 保留显式取消原因，并为不支持 AbortSignal.reason 的旧浏览器兜底构造 AbortError。 */
const getSessionRequestAbortError = (signal: AbortSignal) => {
  if (signal.reason !== undefined && signal.reason !== null) return signal.reason;
  const error = new Error('Session request aborted');
  error.name = 'AbortError';
  return error;
};

/** 使用所有受支持浏览器都有的 aborted 状态检查取消，保留原因并兼容没有 reason 的旧实现。 */
export const throwIfSessionRequestAborted = (signal?: AbortSignal) => {
  if (!signal?.aborted) return;
  throw getSessionRequestAbortError(signal);
};

/** 旧登录 / 团队上下文的请求应静默结束，不能在新的身份下重新发送。 */
export class SessionRequestContextChangedError extends Error {
  constructor() {
    super('Session request context changed');
  }
}

/** 同时识别 Axios 错误 envelope 和独立 fetch 返回的业务错误。 */
export const getSessionErrorReason = (error: unknown): string | undefined => {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error : undefined;
  const value = error as {
    statusText?: unknown;
    message?: unknown;
    response?: { data?: { statusText?: unknown } };
  };
  const reason = value.response?.data?.statusText ?? value.statusText ?? value.message;
  return typeof reason === 'string' ? reason : undefined;
};

export const isRecoverableSessionError = (error: unknown) => {
  const reason = getSessionErrorReason(error);
  return reason === SessionErrEnum.accessExpired || reason === SessionErrEnum.accessMissing;
};

const isTerminalSessionError = (error: unknown) =>
  [
    SessionErrEnum.accessInvalid,
    SessionErrEnum.revoked,
    SessionErrEnum.refreshExpired,
    SessionErrEnum.refreshInvalid,
    SessionErrEnum.refreshReused,
    SessionErrEnum.contextChanged
  ].includes(getSessionErrorReason(error) as SessionErrEnum);

/**
 * 页内认证协调器：发前 60s 预刷新 + Access 过期后单次兜底重试。
 * 多标签页并发刷新由服务端 Redis 60s 幂等窗保证，前端不持有任何凭证。
 */
export class SessionCoordinator {
  private session: SessionLifecycle | undefined;
  private deadline = 0;
  private epoch = 0;
  private stopped = false;
  private refreshPromise?: Promise<void>;
  private initializePromise?: Promise<void>;
  private retryAt = 0;
  private lastRefreshFailure?: unknown;
  private readonly onContextChanged?: () => void;
  private readonly now: () => number;
  private readonly request: (
    action: 'status' | 'refresh'
  ) => Promise<{ session: SessionLifecycle }>;

  constructor({
    request,
    now = () => performance.now(),
    onContextChanged
  }: {
    request: (action: 'status' | 'refresh') => Promise<{ session: SessionLifecycle }>;
    now?: () => number;
    onContextChanged?: () => void;
  }) {
    this.request = request;
    this.now = now;
    this.onContextChanged = onContextChanged;
  }

  /** 外部标签页变更身份时停止旧页面的请求，交由页面重新加载完整身份与团队数据。 */
  private rejectRemoteContextChange(): never {
    this.stop();
    this.onContextChanged?.();
    throw new SessionRequestContextChangedError();
  }

  private observeRemoteSession(lifecycle: SessionLifecycle, elapsedMs: number) {
    if (
      this.session &&
      (this.session.sessionId !== lifecycle.sessionId ||
        this.session.contextVersion !== lifecycle.contextVersion)
    )
      this.rejectRemoteContextChange();
    this.observe(lifecycle, { elapsedMs });
  }

  /** 接收公开元数据；迟到的旧代响应不能回退本地时间或安全上下文。 */
  observe(
    value: unknown,
    { login = false, elapsedMs = 0 }: { login?: boolean; elapsedMs?: number } = {}
  ) {
    if (this.stopped && !login) return;
    const parsed = SessionLifecycleSchema.safeParse(value);
    if (!parsed.success) return;
    const next = parsed.data;
    if (!login && this.session && next.sessionId !== this.session.sessionId) return;
    if (
      this.session?.sessionId === next.sessionId &&
      (next.contextVersion < this.session.contextVersion ||
        (next.contextVersion === this.session.contextVersion &&
          next.generation < this.session.generation))
    )
      return;
    if (
      login ||
      (this.session &&
        (this.session.sessionId !== next.sessionId ||
          this.session.contextVersion !== next.contextVersion))
    ) {
      this.epoch++;
      this.initializePromise = undefined;
      this.refreshPromise = undefined;
    }
    if (login) this.stopped = false;
    const sameGeneration =
      !login &&
      this.session &&
      next.sessionId === this.session.sessionId &&
      next.contextVersion === this.session.contextVersion &&
      next.generation === this.session.generation;
    const deadline = this.now() + Math.max(0, next.accessExpiresAt - next.serverTime - elapsedMs);
    this.deadline = sameGeneration ? Math.min(this.deadline, deadline) : deadline;
    this.session = next;
    this.lastRefreshFailure = undefined;
    this.retryAt = 0;
  }

  /** 主动退出先阻止新刷新，并使所有旧请求快照失效。 */
  stop() {
    this.stopped = true;
    this.epoch++;
    this.session = undefined;
  }

  get hasSession() {
    return Boolean(this.session) && !this.stopped;
  }

  /** 主动退出等待页内在途刷新收尾，避免旧刷新回包晚于退出。 */
  async waitForRefresh() {
    await this.refreshPromise?.catch(() => {});
  }

  private snapshot(refreshFailure?: unknown): SessionRequestSnapshot {
    return {
      epoch: this.epoch,
      generation: this.session?.generation,
      context: this.session
        ? `${this.session.sessionId}:${this.session.contextVersion}`
        : undefined,
      refreshFailure
    };
  }

  /** 校验发起时的会话 epoch 是否仍有效，防止迟到重试失败误清理新登录态。 */
  assertContext(snapshot: SessionRequestSnapshot) {
    if (this.stopped || snapshot.epoch !== this.epoch)
      throw new SessionRequestContextChangedError();
  }

  /** 取消单个等待者不能中止所有请求共用的刷新；每个监听均在等待完成后清理。 */
  private wait(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    throwIfSessionRequestAborted(signal);
    if (!signal) return promise;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(getSessionRequestAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        }
      );
    });
  }

  /** 页内只执行一个刷新；临时失败建立短退避，防止并发请求持续冲击刷新接口。 */
  private refresh(): Promise<void> {
    if (this.stopped) return Promise.reject(new SessionRequestContextChangedError());
    if (this.refreshPromise) return this.refreshPromise;
    if (this.lastRefreshFailure && this.now() < this.retryAt)
      return Promise.reject(this.lastRefreshFailure);
    const snapshot = this.snapshot();
    const started = this.now();
    const pending = this.request('refresh')
      .then((result) => {
        this.assertContext(snapshot);
        if (!result.session) throw new Error('Missing refreshed session lifecycle');
        this.observeRemoteSession(result.session, this.now() - started);
      })
      .catch((error) => {
        if (
          snapshot.epoch === this.epoch &&
          getSessionErrorReason(error) === SessionErrEnum.contextChanged
        )
          this.rejectRemoteContextChange();
        if (snapshot.epoch === this.epoch) {
          this.lastRefreshFailure = error;
          this.retryAt = this.now() + 3000;
        }
        throw error;
      })
      .finally(() => {
        if (this.refreshPromise === pending) this.refreshPromise = undefined;
      });
    this.refreshPromise = pending;
    return pending;
  }

  /** 页面重载或恢复前台时重新读取服务端时间；Access 缺失 / 过期才转入 RT 恢复。 */
  synchronize(): Promise<void> {
    if (this.stopped) return Promise.reject(new SessionRequestContextChangedError());
    if (this.initializePromise) return this.initializePromise;
    const snapshot = this.snapshot();
    const started = this.now();
    const pending = this.request('status')
      .then((result) => {
        this.assertContext(snapshot);
        this.observeRemoteSession(result.session, this.now() - started);
      })
      .catch(async (error) => {
        this.assertContext(snapshot);
        if (getSessionErrorReason(error) === SessionErrEnum.contextChanged)
          this.rejectRemoteContextChange();
        if (isRecoverableSessionError(error)) return this.refresh();
        throw error;
      })
      .finally(() => {
        if (this.initializePromise === pending) this.initializePromise = undefined;
      });
    this.initializePromise = pending;
    return pending;
  }

  /** 认证初始化触发一次 status；已知登录临近到期时先完成刷新，再让原业务发送一次。 */
  async beforeRequest({
    initialize = false,
    signal
  }: { initialize?: boolean; signal?: AbortSignal } = {}) {
    throwIfSessionRequestAborted(signal);
    if (this.stopped) throw new SessionRequestContextChangedError();
    const initialContext = this.snapshot();
    if (this.initializePromise) await this.wait(this.initializePromise, signal);
    else if (initialize && this.session === undefined) await this.wait(this.synchronize(), signal);
    this.assertContext(initialContext);
    if (this.session && this.deadline - this.now() <= SESSION_PREFRESH_MS) {
      try {
        await this.wait(this.refresh(), signal);
      } catch (error) {
        this.assertContext(initialContext);
        if (
          signal?.aborted ||
          error instanceof SessionRequestContextChangedError ||
          isTerminalSessionError(error) ||
          this.deadline <= this.now()
        )
          throw error;
        return this.snapshot(error);
      }
    }
    throwIfSessionRequestAborted(signal);
    this.assertContext(initialContext);
    return this.snapshot();
  }

  /** 只恢复业务执行前的 Access 拒绝；已有更新凭证时直接重试，避免迟到 401 引起二次轮换。 */
  async recover(
    error: unknown,
    { snapshot, signal }: { snapshot: SessionRequestSnapshot; signal?: AbortSignal }
  ): Promise<boolean> {
    this.assertContext(snapshot);
    if (getSessionErrorReason(error) === SessionErrEnum.contextChanged) {
      this.rejectRemoteContextChange();
    }
    if (!isRecoverableSessionError(error)) return false;
    if (snapshot.refreshFailure) throw snapshot.refreshFailure;
    if (
      snapshot.generation !== undefined &&
      this.session &&
      snapshot.generation < this.session.generation &&
      this.deadline > this.now()
    )
      return true;
    await this.wait(this.refresh(), signal);
    this.assertContext(snapshot);
    return true;
  }
}
