import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CLI_SOURCE,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE,
  OAUTH_GRANT_TYPE_REFRESH_TOKEN
} from '@fastgpt/global/support/user/oauth/constants';
import {
  OAuthPublicClientInfoSchema,
  type OAuthClientTrustLevel,
  type OAuthGrantType,
  type OAuthPublicClientInfo
} from '@fastgpt/global/support/user/oauth/type';

/** RFC 8252 原生客户端回环回调策略（仅允许 127.0.0.1 / [::1] + 非特权端口 + 白名单路径）。 */
type OAuthLoopbackRedirectPolicy = {
  readonly kind: 'loopback';
  readonly allowedPaths: readonly string[];
};

/** OAuth 客户端注册项定义；保持当前真实生效的最小契约。 */
export type OAuthClientDefinition = {
  readonly clientId: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly trustLevel: OAuthClientTrustLevel;
  readonly allowedGrantTypes: readonly OAuthGrantType[];
  readonly allowedScopes: readonly string[];
  readonly defaultScopes: readonly string[];
  readonly redirectPolicy: OAuthLoopbackRedirectPolicy;
  readonly source: string;
};

/**
 * OAuth 客户端注册表端口。
 * 一期通过内置实现仅注册 fastgpt-cli；后续生态开放时可在该接口下接入动态注册表。
 */
export type OAuthClientRegistry = {
  findById(clientId: string): Promise<OAuthClientDefinition | null>;
};

const BUILTIN_OAUTH_CLIENTS: readonly OAuthClientDefinition[] = [
  {
    clientId: OAUTH_CLI_CLIENT_ID,
    name: 'FastGPT CLI',
    description: 'FastGPT Official Command Line Interface',
    trustLevel: 'first_party',
    allowedGrantTypes: [
      OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
      OAUTH_GRANT_TYPE_DEVICE_CODE,
      OAUTH_GRANT_TYPE_REFRESH_TOKEN
    ],
    allowedScopes: [OAUTH_DEFAULT_SCOPE],
    defaultScopes: [OAUTH_DEFAULT_SCOPE],
    redirectPolicy: {
      kind: 'loopback',
      allowedPaths: ['/callback']
    },
    source: OAUTH_CLI_SOURCE
  }
];

/** 内置一等客户端注册表；默认仅注册 fastgpt-cli，支持测试注入自定义客户端列表。 */
export class BuiltInOAuthClientRegistry implements OAuthClientRegistry {
  private readonly clients: ReadonlyMap<string, OAuthClientDefinition>;

  constructor(clients: readonly OAuthClientDefinition[] = BUILTIN_OAUTH_CLIENTS) {
    this.clients = new Map(clients.map((client) => [client.clientId, client]));
  }

  async findById(clientId: string): Promise<OAuthClientDefinition | null> {
    return this.clients.get(clientId) ?? null;
  }
}

/** 剥离内部策略字段，仅返回授权确认页安全展示的客户端公开信息。 */
export const toPublicOAuthClientInfo = (client: OAuthClientDefinition): OAuthPublicClientInfo =>
  OAuthPublicClientInfoSchema.parse({
    clientId: client.clientId,
    name: client.name,
    ...(client.description ? { description: client.description } : {}),
    ...(client.icon ? { icon: client.icon } : {}),
    trustLevel: client.trustLevel,
    source: client.source
  });

/**
 * 按客户端回环策略严格校验回调地址：
 * 仅允许 http://127.0.0.1:<1024-65535><path> 或 http://[::1]:<1024-65535><path>，
 * 拒绝 localhost（防 DNS 重绑定）、用户信息、查询参数和片段。
 */
export const assertValidOAuthRedirectUri = (
  client: OAuthClientDefinition,
  redirectUri: string
): void => {
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }

  if (parsed.protocol !== 'http:') {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== '[::1]') {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }

  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
  if (!client.redirectPolicy.allowedPaths.includes(parsed.pathname)) {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
};

const parseOAuthScopeParam = (
  scopeParam: string | undefined,
  defaultScopes: readonly string[]
): string[] => {
  if (!scopeParam || !scopeParam.trim()) {
    return [...defaultScopes];
  }
  const unique = new Set<string>();
  for (const part of scopeParam.trim().split(/\s+/)) {
    if (part) unique.add(part);
  }
  return unique.size > 0 ? Array.from(unique) : [...defaultScopes];
};

/** 校验并归一化本次请求的 OAuth scopes；任一未授权 scope 即按 fail-closed 拒绝。 */
export const resolveOAuthClientScopes = (
  client: OAuthClientDefinition,
  scopeParam?: string
): string[] => {
  const requested = parseOAuthScopeParam(scopeParam, client.defaultScopes);
  const allowed = new Set(client.allowedScopes);
  for (const scope of requested) {
    if (!allowed.has(scope)) {
      throw new Error(OAuthErrEnum.invalidScope);
    }
  }
  return requested;
};
