import z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import type { CliCommandSpec } from '../pipeline';

const LoginOptionsSchema = z.object({
  oauth: z.literal(true).optional(),
  device: z.literal(true).optional(),
  noBrowser: z.literal(true).optional(),
  apiKeyStdin: z.literal(true).optional(),
  tokenStdin: z.literal(true).optional(),
  username: z.string().trim().min(1).optional(),
  passwordStdin: z.literal(true).optional(),
  language: strictEnum(['zh-CN', 'en', 'zh-Hant'], {
    reason: 'CLI 登录 --language 参数严格校验，拒绝不支持的语言选项'
  }).default('zh-CN'),
  noSwitch: z.literal(true).optional()
});

export function createLoginCommandSpec(): CliCommandSpec {
  return {
    path: ['login'],
    summary:
      'Authenticate FastGPT CLI via Browser OAuth (recommended), username/password, API Key, or session token',
    risk: 'write',
    authModes: ['none'],
    options: [
      {
        name: 'oauth',
        flags: '--oauth',
        takesValue: false,
        description: 'Sign in with Browser OAuth (auto-switches to Device Code on SSH/headless)'
      },
      {
        name: 'device',
        flags: '--device',
        takesValue: false,
        description:
          'Sign in with OAuth Device Code flow (ideal for SSH, containers, or remote hosts)'
      },
      {
        name: 'noBrowser',
        flags: '--no-browser',
        takesValue: false,
        description: 'Print the OAuth authorization URL instead of opening the system browser'
      },
      {
        name: 'apiKeyStdin',
        flags: '--api-key-stdin',
        takesValue: false,
        description: 'Read API Key from stdin'
      },
      {
        name: 'tokenStdin',
        flags: '--token-stdin',
        takesValue: false,
        description: 'Read session token from stdin (useful for SSO fallback)'
      },
      {
        name: 'username',
        flags: '--username <username>',
        takesValue: true,
        description: 'Username, email, or phone for password login'
      },
      {
        name: 'passwordStdin',
        flags: '--password-stdin',
        takesValue: false,
        description: 'Read account password from stdin'
      },
      {
        name: 'language',
        flags: '--language <lang>',
        takesValue: true,
        description: 'Preferred login language: zh-CN, en, or zh-Hant'
      },
      {
        name: 'noSwitch',
        flags: '--no-switch',
        takesValue: false,
        description: 'Save profile without switching currentProfile to it'
      }
    ],
    examples: [
      {
        description: 'Interactive login (Browser OAuth recommended, with password/API Key options)',
        args: ['login']
      },
      {
        description: 'Direct Browser OAuth login',
        args: ['login', '--base-url', 'https://cloud.fastgpt.cn', '--oauth']
      },
      {
        description: 'Headless / SSH Device Code OAuth login',
        args: ['login', '--base-url', 'https://cloud.fastgpt.cn', '--device']
      },
      {
        description: 'Non-interactive API Key login via stdin',
        args: ['login', '--base-url', 'https://cloud.fastgpt.cn', '--api-key-stdin']
      }
    ],
    execute: async ({ global, options, container }) => {
      const parsed = LoginOptionsSchema.parse({
        ...(options.oauth === true ? { oauth: true } : {}),
        ...(options.device === true ? { device: true } : {}),
        ...(options.browser === false ? { noBrowser: true } : {}),
        ...(options.apiKeyStdin === true ? { apiKeyStdin: true } : {}),
        ...(options.tokenStdin === true ? { tokenStdin: true } : {}),
        ...(typeof options.username === 'string' ? { username: options.username } : {}),
        ...(options.passwordStdin === true ? { passwordStdin: true } : {}),
        ...(typeof options.language === 'string' ? { language: options.language } : {}),
        ...(options.switch === false ? { noSwitch: true } : {})
      });

      return container.authService.login({
        global,
        input: {
          apiKeyFlag: global.apiKey,
          tokenFlag: global.token,
          ...parsed,
          ...(typeof options.language === 'string' ? { explicitLanguage: parsed.language } : {})
        }
      });
    }
  };
}
