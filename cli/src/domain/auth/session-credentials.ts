import { z } from 'zod';
import { SessionCredentialsSchema } from '@fastgpt/global/support/user/session/type';
import type { HttpRequestAuth } from '../../shared/types';
import { CliAuthError } from '../../shared/errors';

const STORED_SESSION_PREFIX = 'fastgpt-session-v1:';
const StoredSessionSchema = SessionCredentialsSchema.extend({
  receivedAt: z.number().int().nonnegative()
});

/** 普通轮换允许复用后继凭证；设备或安全上下文改变时，旧命令必须停止。 */
export const isSameSessionContext = (previous: string, current: string): boolean => {
  if (previous === current) return true;
  const before = /^at\.([^.]*)\.([1-9]\d*)\./.exec(previous);
  const after = /^at\.([^.]*)\.([1-9]\d*)\./.exec(current);
  return Boolean(before && after && before[1] === after[1] && before[2] === after[2]);
};

/** 一次保存完整凭证对，避免 Keychain / 文件中 AT 与 RT 分别写入导致代次错配。 */
export const encodeSessionCredential = (auth: HttpRequestAuth): string => {
  if (auth.authType !== 'token' || !auth.refreshToken || !auth.session) return auth.secret;
  return (
    STORED_SESSION_PREFIX +
    JSON.stringify(
      StoredSessionSchema.parse({
        token: auth.secret,
        refreshToken: auth.refreshToken,
        session: auth.session,
        receivedAt: Date.now()
      })
    )
  );
};

/** 兼容旧明文 Token / API Key 存储，损坏新合同不降级为可发送到服务端的字符串。 */
export const decodeSessionCredential = (stored: string): HttpRequestAuth => {
  if (!stored.startsWith(STORED_SESSION_PREFIX)) return { authType: 'token', secret: stored };
  try {
    const parsed = StoredSessionSchema.parse(
      JSON.parse(stored.slice(STORED_SESSION_PREFIX.length))
    );
    return {
      authType: 'token',
      secret: parsed.token,
      refreshToken: parsed.refreshToken,
      session: parsed.session,
      localAccessExpiresAt:
        parsed.receivedAt + parsed.session.accessExpiresAt - parsed.session.serverTime,
      localRefreshExpiresAt:
        parsed.receivedAt + parsed.session.refreshExpiresAt - parsed.session.serverTime
    };
  } catch {
    throw new CliAuthError({
      code: 'AUTH_INVALID',
      message: 'Stored session credentials are invalid.',
      hint: 'Run fastgpt login again.'
    });
  }
};
