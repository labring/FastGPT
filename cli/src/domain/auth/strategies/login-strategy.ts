import type { FastGptHttpClient } from '../../../infra/http/fastgpt-http-client';
import type { HttpRequestAuth } from '../../../shared/types';
import type { CaptchaPreviewer } from '../../../infra/ui/captcha-preview';
import type { Prompter } from '../../../infra/ui/prompter';
import type { startOAuthLoopbackServer } from '../../../infra/oauth/loopback-server';

export type LoginMethod = 'oauth' | 'password' | 'apiKey' | 'token';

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
};

export type LoginStrategyContext = {
  input: LoginInputOptions;
  client: FastGptHttpClient;
  prompter: Prompter;
  readStdin: () => Promise<string>;
  captchaPreviewer?: CaptchaPreviewer;
  env?: NodeJS.ProcessEnv;
  openExternalUrl?: (targetUrl: string) => Promise<boolean>;
  startLoopbackServer?: typeof startOAuthLoopbackServer;
  sleep?: (ms: number) => Promise<void>;
  stderr?: (value: string) => void;
};

export type LoginStrategy = {
  readonly method: LoginMethod;
  authenticate: (ctx: LoginStrategyContext) => Promise<HttpRequestAuth>;
};
