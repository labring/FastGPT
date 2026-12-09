import { OAuthErrEnum } from '@fastgpt/global/common/error/code/oauth';
import {
  OAUTH_CLI_CLIENT_ID,
  OAUTH_CLI_SOURCE,
  OAUTH_DEFAULT_SCOPE,
  OAUTH_GRANT_TYPE_AUTHORIZATION_CODE,
  OAUTH_GRANT_TYPE_DEVICE_CODE
} from '@fastgpt/global/support/user/oauth/constants';
import {
  OAuthPublicClientInfoSchema,
  type OAuthClientTrustLevel,
  type OAuthClientType,
  type OAuthGrantType,
  type OAuthPublicClientInfo
} from '@fastgpt/global/support/user/oauth/type';
import { parseOAuthScopeParam } from '@fastgpt/global/support/user/oauth/utils';

/**
 * OAuth 回调地址校验策略：
 * - loopback：RFC 8252 原生客户端回环地址（仅 127.0.0.1 / [::1] + 动态非特权端口 + 白名单路径）
 * - exact：预留给后续 Web / 自定义协议（如 vscode://、fastgpt://）与第三方生态客户端精确匹配
 */
export type OAuthRedirectPolicy =
  | {
      readonly kind: 'loopback';
      readonly allowedPaths: readonly string[];
    }
  | {
      readonly kind: 'exact';
      readonly allowedUris: readonly string[];
    };

/** OAuth 客户端注册项定义；预留 confidential / third_party / scopes 供后续生态平滑接入。 */
export type OAuthClientDefinition = {
  readonly clientId: string;
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly type: OAuthClientType;
  readonly trustLevel: OAuthClientTrustLevel;
  readonly allowedGrantTypes: readonly OAuthGrantType[];
  readonly allowedScopes: readonly string[];
  readonly defaultScopes: readonly string[];
  readonly redirectPolicy: OAuthRedirectPolicy;
  readonly source: string;
  readonly requirePkce: boolean;
  readonly tokenEndpointAuthMethod: 'none' | 'client_secret_post';
};

/**
 * OAuth 客户端注册表端口。
 * 一期通过内置实现仅注册 fastgpt-cli；后续开放生态时可直接组合数据库注册表而无需改动授权核心。
 */
export type OAuthClientRegistry = {
  findById(clientId: string): Promise<OAuthClientDefinition | null>;
};

const BUILTIN_OAUTH_CLIENTS: readonly OAuthClientDefinition[] = [
  {
    clientId: OAUTH_CLI_CLIENT_ID,
    name: 'FastGPT CLI',
    description: 'FastGPT Official Command Line Interface',
    type: 'public',
    trustLevel: 'first_party',
    allowedGrantTypes: [OAUTH_GRANT_TYPE_AUTHORIZATION_CODE, OAUTH_GRANT_TYPE_DEVICE_CODE],
    allowedScopes: [OAUTH_DEFAULT_SCOPE],
    defaultScopes: [OAUTH_DEFAULT_SCOPE],
    redirectPolicy: {
      kind: 'loopback',
      allowedPaths: ['/callback']
    },
    source: OAUTH_CLI_SOURCE,
    requirePkce: true,
    tokenEndpointAuthMethod: 'none'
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

/** 组合多个注册表（内置优先，缺失时回退数据库/生态注册表），预留 Phase 2 接入点。 */
export class CompositeOAuthClientRegistry implements OAuthClientRegistry {
  private readonly registries: readonly OAuthClientRegistry[];

  constructor(registries: readonly OAuthClientRegistry[]) {
    this.registries = registries;
  }

  async findById(clientId: string): Promise<OAuthClientDefinition | null> {
    for (const registry of this.registries) {
      const client = await registry.findById(clientId);
      if (client) return client;
    }
    return null;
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
 * 按客户端 redirectPolicy 严格校验回调地址：
 * - loopback 模式仅允许 http://127.0.0.1:<1024-65535><path> 或 http://[::1]:<1024-65535><path>，
 *   拒绝 localhost（防 DNS 重绑定）、用户信息、查询参数和片段。
 */
export const assertValidOAuthRedirectUri = (
  client: OAuthClientDefinition,
  redirectUri: string
): void => {
  if (client.redirectPolicy.kind === 'exact') {
    if (!client.redirectPolicy.allowedUris.includes(redirectUri)) {
      throw new Error(OAuthErrEnum.invalidRedirectUri);
    }
    return;
  }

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
  if (!parsed.port || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
  if (!client.redirectPolicy.allowedPaths.includes(parsed.pathname)) {
    throw new Error(OAuthErrEnum.invalidRedirectUri);
  }
};

/** 校验并解析客户端请求的 Scope，严格按客户端白名单 fail-closed。 */
export const resolveOAuthClientScopes = (
  client: OAuthClientDefinition,
  scopeParam?: string
): string[] => {
  const scopes = parseOAuthScopeParam(scopeParam, client.defaultScopes);
  const allowedSet = new Set(client.allowedScopes);
  if (scopes.length === 0 || scopes.some((scope) => !allowedSet.has(scope))) {
    throw new Error(OAuthErrEnum.invalidScope);
  }
  return scopes;
};
