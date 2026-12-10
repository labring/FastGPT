import type { FastGptHttpClient } from '../../../infra/http/fastgpt-http-client';
import type { HttpRequestAuth } from '../../../shared/types';
import type { CaptchaPreviewer } from '../../../infra/ui/captcha-preview';
import type { Prompter } from '../../../infra/ui/prompter';

export type LoginMethod = 'oauth' | 'password' | 'apiKey' | 'token';

export type OAuthLoopbackServerPort = {
  readonly redirectUri: string;
  waitForCallback: () => Promise<{ code: string }>;
  close: () => Promise<void>;
};

export type StartOAuthLoopbackServerFn = (params: {
  expectedState: string;
  timeoutMs?: number;
  locale?: string;
}) => Promise<OAuthLoopbackServerPort>;

export type OpenExternalUrlFn = (
  targetUrl: string,
  options?: { allowInsecureHttp?: boolean }
) => Promise<boolean>;

export type LoginInputOptions = {
  oauth?: boolean;
  device?: boolean;
  noBrowser?: boolean;
  apiKeyFlag?: string;
  apiKeyStdin?: boolean;
  tokenFlag?: string;
  tokenStdin?: boolean;
  username?: string;
  passwordStdin?: boolean;
  language: 'zh-CN' | 'en' | 'zh-Hant';
  explicitLanguage?: 'zh-CN' | 'en' | 'zh-Hant';
};

export type LoginStrategyContext = {
  input: LoginInputOptions;
  client: FastGptHttpClient;
  prompter: Prompter;
  readStdin: () => Promise<string>;
  captchaPreviewer?: CaptchaPreviewer;
  allowInsecureHttp?: boolean;
  env?: NodeJS.ProcessEnv;
  openExternalUrl?: OpenExternalUrlFn;
  startLoopbackServer?: StartOAuthLoopbackServerFn;
  sleep?: (ms: number) => Promise<void>;
  stderr?: (value: string) => void;
};

export type LoginStrategy = {
  readonly method: LoginMethod;
  authenticate: (ctx: LoginStrategyContext) => Promise<HttpRequestAuth>;
};
