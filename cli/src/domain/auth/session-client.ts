import {
  SESSION_PREFRESH_MS,
  SESSION_REFRESH_HEADER_NAME,
  SESSION_REFRESH_REQUEST_TIMEOUT_MS
} from '@fastgpt/global/support/user/session/constants';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';
import { RefreshSessionResponseSchema } from '@fastgpt/global/openapi/support/user/account/session/api';
import type { FastGptHttpClient } from '../../infra/http/fastgpt-http-client';
import type { HttpRequestAuth } from '../../shared/types';
import type { ConfigRepository } from '../../infra/config/config-repository';
import type { SecretStore } from '../../infra/secrets/types';
import { withCredentialLock } from '../../infra/secrets/credential-lock';
import { CliAuthError, CliError, CliNetworkError } from '../../shared/errors';
import { maskSecret } from '../../shared/redact';
import {
  decodeSessionCredential,
  encodeSessionCredential,
  isSameSessionContext
} from './session-credentials';

export type PreparedSessionAuth = {
  auth: HttpRequestAuth;
  refreshFailure?: unknown;
};

/** 只允许在服务端执行业务前明确拒绝 Access 时恢复，普通权限错误或网络故障不重提业务。 */
const isSessionAccessExpired = (error: unknown): boolean => {
  const reason =
    error instanceof CliError
      ? error.details?.statusText
      : error && typeof error === 'object'
        ? (error as { statusText?: unknown }).statusText
        : undefined;
  return reason === SessionErrEnum.accessExpired || reason === SessionErrEnum.accessMissing;
};

/** 临时传输 / 服务故障允许有效 AT 回退，不吞掉凭证失效或权限拒绝。 */
const isTemporarySessionRefreshError = (error: unknown): boolean =>
  error instanceof CliError &&
  (error.code === 'NETWORK_ERROR' || Number(error.details?.httpStatus) >= 500);

/** 仅进行原生客户端 Refresh 兑换；调用方负责在持有凭据锁时原子保存结果。 */
const refreshNativeSession = async ({
  client,
  auth,
  refreshToken
}: {
  client: FastGptHttpClient;
  auth: HttpRequestAuth;
  refreshToken: string;
}): Promise<HttpRequestAuth> => {
  const result = RefreshSessionResponseSchema.parse(
    await client.request({
      method: 'POST',
      path: '/support/user/account/session/refresh',
      headers: { [SESSION_REFRESH_HEADER_NAME]: refreshToken },
      auth,
      timeoutMs: SESSION_REFRESH_REQUEST_TIMEOUT_MS
    })
  );
  if (result.status !== 'fresh' && (!result.token || !result.refreshToken))
    throw new CliAuthError({
      code: 'AUTH_INVALID',
      message: 'Incomplete refreshed credentials returned by server.'
    });
  return {
    authType: 'token',
    secret: result.token ?? auth.secret,
    refreshToken: result.refreshToken ?? refreshToken,
    session: result.session
  };
};

/**
 * 在已持有凭据锁的临界区内重新读取并按需续约 Profile 会话。
 * 供常规请求包装器与需要单锁串行的团队切换共用，避免两套重复刷新与退避逻辑。
 */
export const prepareLockedProfileAuth = async ({
  client,
  profileBaseUrl = client.baseUrl,
  profileName,
  configRepo,
  secretStore,
  requested,
  force = false,
  assertValid
}: {
  client: FastGptHttpClient;
  profileBaseUrl?: string;
  profileName: string;
  configRepo: ConfigRepository;
  secretStore: SecretStore;
  requested: HttpRequestAuth;
  force?: boolean;
  assertValid: () => void;
}): Promise<PreparedSessionAuth> => {
  const { config } = await configRepo.read();
  const profile = config.profiles[profileName];
  const stored = await secretStore.getSecret(profileName);
  if (
    !stored ||
    profile?.authType !== 'token' ||
    // 网络地址可由 flag / env 覆盖；并发检查针对解析时的持久化 Profile 快照。
    profile.baseUrl.replace(/\/+$/, '') !== profileBaseUrl.replace(/\/+$/, '')
  ) {
    throw new CliAuthError({
      code: 'AUTH_CONFLICT',
      message: 'The active profile changed. Run the command again.'
    });
  }
  const current = decodeSessionCredential(stored);
  let shouldForce = force;
  if (current.secret !== requested.secret) {
    // 只允许同一设备、同一安全上下文的普通轮换，禁止旧命令跨团队或新登录执行。
    if (!isSameSessionContext(requested.secret, current.secret)) {
      throw new CliAuthError({
        code: 'AUTH_CONFLICT',
        message: 'The login or team context changed. Run the command again.'
      });
    }
    shouldForce = false;
  }
  if (!current.refreshToken || !current.session) return { auth: current };
  if (!shouldForce && (current.localAccessExpiresAt ?? 0) - Date.now() > SESSION_PREFRESH_MS)
    return { auth: current };
  const accessStillValid = () => (current.localAccessExpiresAt ?? 0) > Date.now();
  if (!shouldForce && accessStillValid() && (profile.refreshRetryAt ?? 0) > Date.now())
    return {
      auth: current,
      refreshFailure: new CliNetworkError(
        'Session renewal is temporarily unavailable. Try again shortly.'
      )
    };
  let refreshFailure: unknown;
  const next = await refreshNativeSession({
    client,
    auth: current,
    refreshToken: current.refreshToken
  }).catch(async (error) => {
    const temporary = isTemporarySessionRefreshError(error);
    if (shouldForce || !temporary || !accessStillValid()) throw error;
    refreshFailure = error;
    // 锁内持久化短退避，避免多个 CLI 进程在故障期间依次重打刷新接口。
    assertValid();
    await configRepo.write({
      ...config,
      profiles: {
        ...config.profiles,
        [profileName]: { ...profile, refreshRetryAt: Date.now() + 3000 }
      }
    });
    return undefined;
  });
  if (!next) return { auth: current, refreshFailure };
  const encoded = encodeSessionCredential(next);
  assertValid();
  await secretStore.setSecret(profileName, encoded);
  assertValid();
  await configRepo.write({
    ...config,
    profiles: {
      ...config.profiles,
      [profileName]: {
        ...profile,
        maskedSecret: maskSecret(next.secret),
        sessionExpiresAt: next.session!.refreshExpiresAt,
        refreshRetryAt: undefined,
        updatedAt: Date.now()
      }
    }
  });
  return { auth: decodeSessionCredential(encoded) };
};

/** 统一执行「发前预刷新 + Access 过期单次重试」双重保障。 */
export const runWithSessionRenewal = async <T>({
  prepare,
  send,
  replayable = true
}: {
  prepare: (current?: HttpRequestAuth, force?: boolean) => Promise<PreparedSessionAuth>;
  send: (auth: HttpRequestAuth) => Promise<T>;
  replayable?: boolean;
}): Promise<T> => {
  const prepared = await prepare(undefined, false);
  const current = prepared.auth;
  try {
    return await send(current);
  } catch (error) {
    if (!replayable || !isSessionAccessExpired(error) || !current.refreshToken) throw error;
    if (prepared.refreshFailure) throw prepared.refreshFailure;
    return send((await prepare(current, true)).auth);
  }
};

/**
 * 为已持久化 Profile 绑定续约能力。每次进入锁后重新读取凭证，其他进程已经刷新时直接复用。
 * 锁只保护凭据读改写和刷新，不覆盖正常业务执行；显式 flag / env Token 不获得刷新资格。
 */
export const createSessionAwareClient = ({
  client,
  profileBaseUrl = client.baseUrl,
  profileName,
  configRepo,
  secretStore
}: {
  client: FastGptHttpClient;
  profileBaseUrl?: string;
  profileName: string;
  configRepo: ConfigRepository;
  secretStore: SecretStore;
}): FastGptHttpClient => {
  const getAuth = (requested: HttpRequestAuth, force = false): Promise<PreparedSessionAuth> =>
    withCredentialLock({
      configDir: configRepo.getConfigDir(),
      fn: (assertValid) =>
        prepareLockedProfileAuth({
          client,
          profileBaseUrl,
          profileName,
          configRepo,
          secretStore,
          requested,
          force,
          assertValid
        })
    });

  const invoke = <T>({
    auth,
    path,
    send,
    replayable = true
  }: {
    auth?: HttpRequestAuth;
    path: string;
    send: (auth?: HttpRequestAuth) => Promise<T>;
    replayable?: boolean;
  }): Promise<T> => {
    if (auth?.authType !== 'token' || path.includes('/account/session/')) return send(auth);
    return runWithSessionRenewal({
      prepare: (current, force) => getAuth(current ?? auth, force),
      send: (nextAuth) => send(nextAuth),
      replayable
    });
  };

  return {
    baseUrl: client.baseUrl,
    request: <T>(params: Parameters<FastGptHttpClient['request']>[0]) =>
      invoke<T>({
        auth: params.auth,
        path: params.path,
        send: (auth) => client.request<T>({ ...params, auth })
      }),
    requestRaw: (params) =>
      invoke({
        auth: params.auth,
        path: params.path,
        replayable: !(params.body instanceof ReadableStream),
        send: (auth) => client.requestRaw({ ...params, auth })
      }),
    uploadMultipart: <T>(params: Parameters<FastGptHttpClient['uploadMultipart']>[0]) =>
      invoke<T>({
        auth: params.auth,
        path: params.path,
        send: (auth) => client.uploadMultipart<T>({ ...params, auth })
      }),
    uploadBinary: <T>(params: Parameters<FastGptHttpClient['uploadBinary']>[0]) =>
      invoke<T>({
        auth: params.auth,
        path: params.path,
        send: (auth) => client.uploadBinary<T>({ ...params, auth })
      }),
    putPresignedUrl: (params) => client.putPresignedUrl(params),
    streamSse: async function* (params) {
      if (params.auth?.authType !== 'token') {
        yield* client.streamSse(params);
        return;
      }
      const prepared = await getAuth(params.auth);
      let auth = prepared.auth;
      for (let attempt = 0; attempt < 2; attempt++) {
        params.signal?.throwIfAborted();
        let emitted = false;
        let retry = false;
        try {
          for await (const event of client.streamSse({ ...params, auth })) {
            if (!emitted && event.event === 'error' && attempt === 0 && auth.refreshToken) {
              let data: unknown;
              try {
                data = JSON.parse(event.data);
              } catch {
                /* 原有调用方负责非 JSON 错误。 */
              }
              if (isSessionAccessExpired(data)) {
                retry = true;
                break;
              }
            }
            emitted = true;
            yield event;
          }
        } catch (error) {
          if (emitted || attempt !== 0 || !auth.refreshToken || !isSessionAccessExpired(error))
            throw error;
          retry = true;
        }
        if (!retry) return;
        params.signal?.throwIfAborted();
        if (prepared.refreshFailure) throw prepared.refreshFailure;
        auth = (await getAuth(auth, true)).auth;
      }
    }
  };
};
