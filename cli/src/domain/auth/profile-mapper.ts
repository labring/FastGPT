import {
  CliProfileConfigSchema,
  type CliProfileConfig
} from '../../infra/config/config-repository';
import { maskSecret } from '../../shared/redact';
import type { SecretStoreBackend } from '../../shared/types';
import type { WhoamiProbeResult } from './probe/probe-chain';

/**
 * 将 `probe` 结果映射为增量身份缓存补丁：
 * 仅写入本次探测负责的身份字段，显式置 `undefined` 清理失效的旧身份缓存，不触碰无关 Profile 配置。
 */
export function buildProfilePatchFromProbe({
  secret,
  probe,
  sessionExpiresAt,
  now = Date.now()
}: {
  secret: string;
  probe: WhoamiProbeResult;
  sessionExpiresAt?: number;
  now?: number;
}): Partial<CliProfileConfig> {
  const basePatch: Partial<CliProfileConfig> = {
    authType: probe.authType,
    maskedSecret: maskSecret(secret),
    updatedAt: now
  };

  if (probe.detail) {
    if (probe.detail.authType === 'token') {
      return {
        ...basePatch,
        apiKeyType: undefined,
        apiKeyName: undefined,
        boundAppId: undefined,
        boundAppName: undefined,
        user: {
          userId: probe.detail.user.userId,
          username: probe.detail.user.username
        },
        team: {
          teamId: probe.detail.team.teamId,
          teamName: probe.detail.team.teamName,
          tmbId: probe.detail.team.tmbId
        },
        isRoot: probe.detail.isRoot,
        sessionExpiresAt: sessionExpiresAt ?? probe.detail.session.expiresAt
      };
    }

    return {
      ...basePatch,
      apiKeyType: probe.detail.apiKeyType,
      apiKeyName: probe.detail.apiKey.name,
      boundAppId: probe.detail.apiKey.boundAppId,
      boundAppName: probe.detail.apiKey.boundAppName,
      user: {
        userId: probe.detail.user.userId,
        username: probe.detail.user.username
      },
      team: {
        teamId: probe.detail.team.teamId,
        teamName: probe.detail.team.teamName,
        tmbId: probe.detail.team.tmbId
      },
      isRoot: undefined,
      sessionExpiresAt: undefined
    };
  }

  return {
    ...basePatch,
    apiKeyType: probe.authType === 'apikey' ? probe.apiKeyType : undefined,
    apiKeyName: undefined,
    ...(probe.authType === 'token'
      ? { boundAppId: undefined, boundAppName: undefined }
      : probe.fallbackInfo?.boundAppId
        ? { boundAppId: probe.fallbackInfo.boundAppId, boundAppName: undefined }
        : probe.apiKeyType === 'personal'
          ? { boundAppId: undefined, boundAppName: undefined }
          : { boundAppName: undefined }),
    ...(probe.fallbackInfo?.userId && probe.fallbackInfo?.username
      ? {
          user: {
            userId: probe.fallbackInfo.userId,
            username: probe.fallbackInfo.username
          }
        }
      : {}),
    ...(probe.fallbackInfo?.teamId && probe.fallbackInfo?.teamName && probe.fallbackInfo?.tmbId
      ? {
          team: {
            teamId: probe.fallbackInfo.teamId,
            teamName: probe.fallbackInfo.teamName,
            tmbId: probe.fallbackInfo.tmbId
          }
        }
      : {}),
    isRoot: undefined,
    sessionExpiresAt: probe.authType === 'token' ? sessionExpiresAt : undefined
  };
}

/**
 * 将 `probe` 结果映射为完整可落盘的 Profile 元数据（供 `login` 显式新建或替换使用），只保存脱敏展示摘要。
 */
export function buildProfileFromProbe({
  existing,
  baseUrl,
  allowInsecureHttp,
  secret,
  probe,
  storageMode,
  now = Date.now()
}: {
  existing?: CliProfileConfig;
  baseUrl: string;
  allowInsecureHttp: boolean;
  secret: string;
  probe: WhoamiProbeResult;
  storageMode: SecretStoreBackend;
  now?: number;
}): CliProfileConfig {
  const patch = buildProfilePatchFromProbe({
    secret,
    probe,
    now
  });

  const nextProfile: Record<string, unknown> = {
    ...(existing?.boundAppId ? { boundAppId: existing.boundAppId } : {}),
    ...(existing?.user ? { user: existing.user } : {}),
    ...(existing?.team ? { team: existing.team } : {}),
    baseUrl,
    ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
    storageMode
  };

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete nextProfile[key];
    } else {
      nextProfile[key] = value;
    }
  }

  return CliProfileConfigSchema.parse(nextProfile);
}
