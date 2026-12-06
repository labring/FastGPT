import type { SessionLifecycle } from '@fastgpt/global/support/user/session/type';
import pkg from '../../package.json';

export type CliFormat = 'text' | 'json';

export const CliExitCode = {
  success: 0,
  internal: 1,
  argument: 2,
  auth: 3,
  business: 4,
  network: 5
} as const;

export type CliExitCodeValue = (typeof CliExitCode)[keyof typeof CliExitCode];

export type AuthCredentialKind = 'token' | 'personalKey' | 'appKey';

/** HTTP 传输层鉴权凭据的单一契约来源，ResolvedCredential 在此基础上扩展来源与类型元数据。 */
export type HttpRequestAuth = {
  authType: 'token' | 'apikey';
  secret: string;
  refreshToken?: string;
  session?: SessionLifecycle;
  localAccessExpiresAt?: number;
  localRefreshExpiresAt?: number;
};

export type ResolvedCredential = HttpRequestAuth & {
  source: 'flag' | 'env' | 'profile';
  kind: AuthCredentialKind | 'unknownApiKey';
  apiKeyType?: 'personal' | 'app';
  boundAppId?: string;
  sessionExpiresAt?: number;
};

export type WorkflowValueInput = {
  value?: string;
  valueJson?: string;
  valueFile?: string;
  valueEnv?: string;
};

export type CliAuthModeRequirement = AuthCredentialKind | 'none';

export type CliRiskLevel = 'read' | 'write' | 'destructive' | 'admin';

export type SecretStoreBackend = 'keychain' | 'file';

export type CliFetchFn = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type GlobalCliOptions = {
  profile?: string;
  baseUrl?: string;
  token?: string;
  apiKey?: string;
  allowInsecureHttp: boolean;
  insecure: boolean;
  caCert?: string;
  format: CliFormat;
  quiet: boolean;
  color: boolean;
  fields?: readonly string[];
  pick?: string;
  raw: boolean;
};

export type CliResult<T = unknown> = {
  changed: boolean;
  data?: T;
  message?: string;
  warnings?: string[];
  meta?: Record<string, unknown>;
};

export type CommandOptionMeta = {
  name: string;
  flags: string;
  takesValue: boolean;
  description: string;
};

export type CommandPositionalMeta = {
  name: string;
  required: boolean;
  description: string;
};

export type CommandMeta = {
  command: string;
  path: readonly string[];
  aliases: readonly string[];
  summary: string;
  risk: CliRiskLevel;
  authModes: readonly CliAuthModeRequirement[];
  positionalArgs: readonly CommandPositionalMeta[];
  options: readonly CommandOptionMeta[];
  examples: readonly { description: string; args: readonly string[] }[];
};

export function getCliVersion(): string {
  return pkg.version;
}
