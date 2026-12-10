import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import pkg from '../../package.json';
import { runCli } from '../../src/cli/run';
import type { Prompter, SelectOption } from '../../src/infra/ui/prompter';
import type { CliFetchFn } from '../../src/shared/types';
import {
  createFileConfigRepository,
  type ConfigRepository
} from '../../src/infra/config/config-repository';
import { withCredentialLock } from '../../src/infra/secrets/credential-lock';
import { createDefaultSecretStore } from '../../src/infra/secrets/secret-store';
import type { SecretStore } from '../../src/infra/secrets/types';
import { encodeSessionCredential } from '../../src/domain/auth/session-credentials';
import { SessionErrEnum } from '@fastgpt/global/common/error/code/session';

const OBJECT_ID_USER = '68ad85a7463006c963799a01';
const OBJECT_ID_TEAM = '68ad85a7463006c963799a02';
const OBJECT_ID_TEAM_2 = '68ad85a7463006c963799a22';
const OBJECT_ID_TMB = '68ad85a7463006c963799a03';
const OBJECT_ID_KEY = '68ad85a7463006c963799a04';

const tempDirs: string[] = [];

async function makeConfigDir() {
  const dir = await mkdtemp(join(tmpdir(), 'fastgpt-cli-e2e-'));
  tempDirs.push(dir);
  return dir;
}

function jsonResp(data: unknown, status = 200) {
  return new Response(JSON.stringify({ code: status >= 400 ? status : 200, data }), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

const fullPermission = {
  isOwner: true,
  hasManagePer: true,
  hasWritePer: true,
  hasReadPer: true,
  hasAppCreatePer: true,
  hasDatasetCreatePer: true,
  hasApikeyCreatePer: true,
  hasSkillCreatePer: true,
  hasModelCreatePer: true
};

const sampleUser = {
  _id: OBJECT_ID_USER,
  username: 'alice@fastgpt.in',
  timezone: 'Asia/Shanghai',
  hasPassword: true,
  status: 'active',
  team: {
    userId: OBJECT_ID_USER,
    teamId: OBJECT_ID_TEAM,
    teamName: 'Core Team',
    memberName: 'Alice',
    tmbId: OBJECT_ID_TMB,
    status: 'active',
    permission: {}
  },
  permission: {}
};

function createTestPrompter({
  textQueue = [],
  secretQueue = [],
  selectQueue = [],
  onSelect
}: {
  textQueue?: string[];
  secretQueue?: string[];
  selectQueue?: string[];
  onSelect?: (params: { message: string; options: readonly SelectOption<string>[] }) => void;
}): Prompter {
  const texts = [...textQueue];
  const secrets = [...secretQueue];
  const selects = [...selectQueue];
  return {
    isInteractive: true,
    text: async () => texts.shift() ?? '',
    secret: async () => secrets.shift() ?? '',
    confirm: async () => true,
    select: async <T extends string>({
      message,
      options
    }: {
      message: string;
      options: readonly SelectOption<T>[];
    }) => {
      onSelect?.({ message, options });
      const picked = selects.shift() ?? options[0].value;
      return picked as T;
    },
    note: () => {},
    spinner: () => ({
      start: () => {},
      stop: () => {}
    })
  };
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function execCli({
  argv,
  configDir,
  isTTY = false,
  fetchFn,
  stdinText = '',
  prompter,
  openExternal,
  env = {},
  configRepo,
  secretStore
}: {
  argv: string[];
  configDir: string;
  isTTY?: boolean;
  fetchFn?: CliFetchFn;
  stdinText?: string;
  prompter?: Prompter;
  openExternal?: (path: string) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  configRepo?: ConfigRepository;
  secretStore?: SecretStore;
}) {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const exitCode = await runCli({
    argv,
    env: {
      FASTGPT_CONFIG_DIR: configDir,
      FASTGPT_SECRET_STORE: 'file',
      ...env
    },
    isTTY,
    configRepo,
    secretStore,
    fetchFn,
    prompter,
    readStdin: async () => stdinText,
    openExternal,
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line)
  });

  return {
    exitCode,
    stdout: stdoutLines.join('\n'),
    stderr: stderrLines.join('\n')
  };
}

describe('CLI auth command integration', () => {
  const seedTokenProfile = async ({
    accessTtlMs = 30_000,
    dual = true,
    rawSecret
  }: {
    accessTtlMs?: number;
    dual?: boolean;
    rawSecret?: string;
  } = {}) => {
    const configDir = await makeConfigDir();
    const repo = createFileConfigRepository({ configDir });
    const secrets = createDefaultSecretStore({
      configDir,
      env: { FASTGPT_SECRET_STORE: 'file' }
    });
    const now = Date.now();
    const session = {
      sessionId: `${OBJECT_ID_USER}:device`,
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + accessTtlMs,
      refreshExpiresAt: now + 604_800_000,
      absoluteExpiresAt: now + 2_592_000_000,
      contextVersion: 1,
      generation: 1
    };
    const token = `at.${session.sessionId}.1.1.${'a'.repeat(43)}`;
    const auth = {
      authType: 'token' as const,
      secret: token,
      refreshToken: `rt.${session.sessionId}.1.1.${'b'.repeat(43)}`,
      session
    };
    await repo.write({
      schemaVersion: 1,
      currentProfile: 'default',
      profiles: {
        default: { baseUrl: 'https://cloud.fastgpt.cn/api', authType: 'token', updatedAt: now }
      }
    });
    await secrets.setSecret('default', rawSecret ?? (dual ? encodeSessionCredential(auth) : token));
    return { configDir, repo, secrets, session, auth, now };
  };

  const whoamiTokenResp = ({
    session,
    teamId = OBJECT_ID_TEAM,
    teamName = 'Team'
  }: {
    session: { refreshExpiresAt: number } & Record<string, unknown>;
    teamId?: string;
    teamName?: string;
  }) =>
    jsonResp({
      authType: 'token',
      user: { userId: OBJECT_ID_USER, username: 'alice', avatar: null },
      team: {
        teamId,
        teamName,
        tmbId: OBJECT_ID_TMB,
        role: 'owner',
        permission: fullPermission
      },
      isRoot: false,
      session: { ...session, expiresAt: session.refreshExpiresAt }
    });

  it.each(['baseUrl', 'login'] as const)(
    'rejects a switch-team command whose stored %s changes while it waits for the credential lock',
    async (mutation) => {
      const { configDir, repo, secrets } = await seedTokenProfile({
        rawSecret: 'original-session'
      });
      let observed!: () => void;
      const resolvedSnapshot = new Promise<void>((resolve) => {
        observed = resolve;
      });
      const secretStore = {
        ...secrets,
        getSecret: async (profile: string) => {
          const snapshot = await secrets.getSecret(profile);
          observed();
          return snapshot;
        }
      };
      const fetchFn = vi.fn();
      let pending!: ReturnType<typeof execCli>;
      await withCredentialLock({
        configDir,
        fn: async () => {
          pending = execCli({
            argv: [
              'auth',
              'switch-team',
              OBJECT_ID_TEAM_2,
              '--base-url',
              'https://alias.fastgpt.test/api'
            ],
            configDir,
            configRepo: repo,
            secretStore,
            fetchFn
          });
          // 先让命令解析旧 Profile，再让已经持锁的另一个写入者提交变更。
          await resolvedSnapshot;
          if (mutation === 'login') await secrets.setSecret('default', 'replacement-session');
          else {
            const { config } = await repo.read();
            config.profiles.default.baseUrl = 'https://replacement.fastgpt.test/api';
            await repo.write(config);
          }
        }
      });
      const result = await pending;
      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stderr).error.code).toBe('AUTH_CONFLICT');
      expect(fetchFn).not.toHaveBeenCalled();
      expect(
        mutation === 'login'
          ? await secrets.getSecret('default')
          : (await repo.read()).config.profiles.default.baseUrl
      ).toBe(mutation === 'login' ? 'replacement-session' : 'https://replacement.fastgpt.test/api');
    }
  );

  it.each([
    { source: 'flag', dual: true, command: 'whoami' },
    { source: 'env', dual: true, command: 'switch-team' },
    { source: 'flag', dual: false, command: 'whoami' }
  ] as const)(
    'uses a $source URL override for $command with a stored Token (dual=$dual)',
    async ({ source, dual, command }) => {
      const { configDir, repo, session, now } = await seedTokenProfile({ dual });
      const alias = 'https://alias.fastgpt.test/api';
      const paths: string[] = [];
      let currentSession = session;
      const result = await execCli({
        argv: [
          ...(command === 'whoami' ? ['whoami'] : ['auth', 'switch-team', OBJECT_ID_TEAM_2]),
          ...(source === 'flag' ? ['--base-url', alias] : [])
        ],
        configDir,
        env: source === 'env' ? { FASTGPT_BASE_URL: alias } : {},
        fetchFn: async (input) => {
          const request = input as Request;
          expect(request.url.startsWith(alias + '/')).toBe(true);
          paths.push(new URL(request.url).pathname);
          if (request.url.endsWith('/session/refresh')) {
            currentSession = { ...session, generation: 2, accessExpiresAt: now + 900_000 };
            return jsonResp({
              status: 'rotated',
              token: `at.${session.sessionId}.1.2.${'c'.repeat(43)}`,
              refreshToken: `rt.${session.sessionId}.1.2.${'d'.repeat(43)}`,
              session: currentSession
            });
          }
          if (request.url.endsWith('/team/switch')) {
            currentSession = { ...currentSession, contextVersion: 2, generation: 3 };
            return jsonResp({
              token: `at.${session.sessionId}.2.3.${'e'.repeat(43)}`,
              refreshToken: `rt.${session.sessionId}.2.3.${'f'.repeat(43)}`,
              session: currentSession
            });
          }
          return whoamiTokenResp({
            session: currentSession,
            teamId: command === 'whoami' ? OBJECT_ID_TEAM : OBJECT_ID_TEAM_2
          });
        }
      });
      expect(result.exitCode).toBe(0);
      expect(paths).toEqual([
        ...(dual ? ['/api/support/user/account/session/refresh'] : []),
        ...(command === 'switch-team' ? ['/api/proApi/support/user/team/switch'] : []),
        '/api/support/user/account/whoami'
      ]);
      expect((await repo.read()).config.profiles.default.user?.username).toBe('alice');
      expect((await repo.read()).config.profiles.default.baseUrl).toBe(
        'https://cloud.fastgpt.cn/api'
      );
    }
  );

  it('switches a stored session team through server Access expiry with one recovery', async () => {
    const { configDir, repo, secrets, session, now } = await seedTokenProfile({
      accessTtlMs: 900_000
    });
    let refreshes = 0;
    let switches = 0;
    const next = {
      token: `at.${session.sessionId}.2.3.${'c'.repeat(43)}`,
      refreshToken: `rt.${session.sessionId}.2.3.${'d'.repeat(43)}`,
      session: { ...session, contextVersion: 2, generation: 3, accessExpiresAt: now + 900_000 }
    };
    const result = await execCli({
      argv: ['auth', 'switch-team', OBJECT_ID_TEAM_2],
      configDir,
      fetchFn: async (input) => {
        const request = input as Request;
        if (request.url.endsWith('/session/refresh')) {
          refreshes++;
          return jsonResp({
            status: 'rotated',
            token: `at.${session.sessionId}.1.2.${'e'.repeat(43)}`,
            refreshToken: `rt.${session.sessionId}.1.2.${'f'.repeat(43)}`,
            session: { ...session, generation: 2, accessExpiresAt: now + 900_000 }
          });
        }
        if (request.url.endsWith('/team/switch')) {
          switches++;
          expect(await request.json()).toEqual({ teamId: OBJECT_ID_TEAM_2 });
          if (switches === 1)
            return Response.json(
              { code: 401, statusText: SessionErrEnum.accessExpired },
              { status: 401 }
            );
          return jsonResp(next);
        }
        return whoamiTokenResp({
          session: next.session,
          teamId: OBJECT_ID_TEAM_2,
          teamName: 'New team'
        });
      }
    });
    expect(result.exitCode).toBe(0);
    expect(refreshes).toBe(1);
    expect(switches).toBe(2);
    expect((await secrets.getSecret('default'))?.includes(next.refreshToken)).toBe(true);
    expect((await repo.read()).config.profiles.default.team?.teamId).toBe(OBJECT_ID_TEAM_2);
  });

  it('does not let a late whoami response overwrite a concurrent team switch', async () => {
    const { configDir, repo, secrets, session, auth } = await seedTokenProfile({
      accessTtlMs: 900_000
    });
    const result = await execCli({
      argv: ['whoami'],
      configDir,
      fetchFn: async () => {
        await secrets.setSecret(
          'default',
          encodeSessionCredential({
            ...auth,
            secret: `at.${session.sessionId}.2.2.${'c'.repeat(43)}`,
            refreshToken: `rt.${session.sessionId}.2.2.${'d'.repeat(43)}`,
            session: { ...session, contextVersion: 2, generation: 2 }
          })
        );
        const { config } = await repo.read();
        await repo.write({
          ...config,
          profiles: {
            default: {
              ...config.profiles.default,
              team: { teamId: OBJECT_ID_TEAM_2, teamName: 'New team', tmbId: OBJECT_ID_TMB }
            }
          }
        });
        return whoamiTokenResp({ session, teamName: 'Old team' });
      }
    });
    expect(result.exitCode).toBe(0);
    expect((await repo.read()).config.profiles.default.team?.teamId).toBe(OBJECT_ID_TEAM_2);
  });

  it.each([404, 200])(
    'reports an unsupported CLI server when whoami returns code 404 with HTTP %i',
    async (status) => {
      const configDir = await makeConfigDir();
      const requests: string[] = [];
      const res = await execCli({
        argv: ['whoami', '--token', 'test-session', '--format', 'json'],
        configDir,
        fetchFn: async (input) => {
          requests.push(input instanceof Request ? input.url : String(input));
          return new Response(JSON.stringify({ code: 404, message: 'Not Found', data: null }), {
            status,
            headers: { 'content-type': 'application/json' }
          });
        }
      });
      expect(res.exitCode).toBe(4);
      expect(res.stdout).toBe('');
      const error = JSON.parse(res.stderr).error;
      expect(error.code).toBe('SERVER_CLI_UNSUPPORTED');
      expect(error.message).toContain('does not support the CLI yet');
      expect(error.hint).toContain('--base-url');
      expect(error.details).toMatchObject({ httpStatus: status, serverCode: 404 });
      expect(requests).toEqual(['https://cloud.fastgpt.cn/api/support/user/account/whoami']);
    }
  );

  it('runs login --api-key-stdin, whoami, doctor, auth list/switch, config, and logout', async () => {
    const configDir = await makeConfigDir();
    const rawKey = 'fastgpt-personal-key-1234567890abcdef123456';

    const mockFetch: CliFetchFn = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const authHeader =
        input instanceof Request
          ? input.headers.get('authorization')
          : (init?.headers as Record<string, string> | undefined)?.authorization;

      if (url.endsWith('/apidoc/devapi.json')) {
        return new Response(
          JSON.stringify({ paths: { '/support/user/account/whoami': { get: {} } } }),
          { status: 200 }
        );
      }

      if (url.endsWith('/support/user/account/whoami')) {
        expect(authHeader).toBe(`Bearer ${rawKey}`);
        return jsonResp({
          authType: 'apikey',
          apiKeyType: 'personal',
          user: { userId: OBJECT_ID_USER, username: 'alice@fastgpt.in' },
          team: {
            teamId: OBJECT_ID_TEAM,
            teamName: 'Core Team',
            tmbId: OBJECT_ID_TMB,
            role: 'owner',
            permission: fullPermission
          },
          apiKey: {
            id: OBJECT_ID_KEY,
            name: 'CI Key',
            maskedKey: '******3456',
            authProxy: false,
            limit: {
              expiredTime: null,
              maxUsagePoints: 1000,
              usagePoints: 950,
              remainingPoints: 50
            }
          }
        });
      }

      throw new Error(`Unexpected URL ${url}`);
    };

    const loginRes = await execCli({
      argv: [
        'login',
        '--base-url',
        'https://cloud.fastgpt.in',
        '--api-key-stdin',
        '--profile',
        'ci'
      ],
      configDir,
      stdinText: `${rawKey}\n`,
      fetchFn: mockFetch
    });
    expect(loginRes.exitCode).toBe(0);
    expect(loginRes.stdout).not.toContain(rawKey);
    expect(JSON.parse(loginRes.stdout).data).toMatchObject({
      profile: 'ci',
      authType: 'apikey',
      apiKeyType: 'personal',
      maskedSecret: 'fastgpt-******3456',
      storageMode: 'file'
    });

    const whoamiRes = await execCli({ argv: ['whoami'], configDir, fetchFn: mockFetch });
    expect(whoamiRes.exitCode).toBe(0);
    expect(JSON.parse(whoamiRes.stdout).data).toMatchObject({
      profile: 'ci',
      authType: 'apikey',
      team: { teamName: 'Core Team' },
      apiKey: {
        id: OBJECT_ID_KEY,
        name: 'CI Key',
        maskedKey: '******3456',
        limit: {
          maxUsagePoints: 1000,
          usagePoints: 950,
          remainingPoints: 50
        }
      }
    });

    const doctorRes = await execCli({ argv: ['doctor'], configDir, fetchFn: mockFetch });
    expect(doctorRes.exitCode).toBe(0);
    const doctorJson = JSON.parse(doctorRes.stdout);
    expect(doctorJson.data.ok).toBe(true);
    expect(
      doctorJson.data.checks.find((c: { name: string }) => c.name === 'server_connectivity')
    ).toMatchObject({ status: 'pass' });
    expect(doctorJson.data.capabilities.credentialKind).toBe('personalKey');

    expect(
      (
        await execCli({
          argv: ['config', 'set', 'baseUrl', 'https://custom.fastgpt.in', '--profile', 'staging'],
          configDir
        })
      ).exitCode
    ).toBe(0);
    expect((await execCli({ argv: ['auth', 'switch', 'staging'], configDir })).exitCode).toBe(0);
    const listRes = await execCli({ argv: ['auth', 'list'], configDir });
    expect(JSON.parse(listRes.stdout).data.currentProfile).toBe('staging');

    const logoutRes = await execCli({ argv: ['logout', '--profile', 'ci', '--purge'], configDir });
    expect(logoutRes.exitCode).toBe(0);
    const credFile = JSON.parse(await readFile(join(configDir, 'credentials.json'), 'utf8'));
    expect(credFile.ci).toBeUndefined();
  });

  it('completes interactive password login with @clack/prompts select + 2FA, switch-team, and logout', async () => {
    const configDir = await makeConfigDir();
    const rawPassword = 'MySecretPassword!1';
    const expectedSha = createHash('sha256').update(rawPassword, 'utf8').digest('hex');
    const seenCaptchaPaths: string[] = [];
    let activeTeamId = OBJECT_ID_TEAM;
    const now = Date.now();
    let currentLifecycle = {
      sessionId: `${OBJECT_ID_USER}:dev`,
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + 900_000,
      refreshExpiresAt: now + 7 * 86400 * 1000,
      absoluteExpiresAt: now + 30 * 86400 * 1000,
      generation: 1,
      contextVersion: 1
    };

    const mockFetch: CliFetchFn = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      const body = input instanceof Request && input.body ? await input.clone().json() : undefined;

      if (url.includes('/support/user/account/session/preLogin')) {
        return jsonResp({ code: 'pre-123' });
      }
      if (url.endsWith('/support/user/account/session/loginByPassword')) {
        expect(body.password).toBe(expectedSha);
        expect(body.code).toBe('pre-123');
        return jsonResp({
          status: 'verificationRequired',
          challenge: 'chal-1',
          method: 'code',
          channel: 'email',
          maskedTarget: 'al***@fastgpt.in',
          expiredAt: '2026-11-10T16:00:00.000Z'
        });
      }
      if (url.endsWith('/support/user/account/session/login/verification/captcha')) {
        return jsonResp({ captchaImage: 'data:image/png;base64,iVBORw0KGgo=' });
      }
      if (url.endsWith('/support/user/account/session/login/verification/sendCode')) {
        expect(body).toEqual({ challenge: 'chal-1', captcha: 'ABCD' });
        return jsonResp({ message: 'sent' });
      }
      if (url.endsWith('/support/user/account/session/login/verification/verify')) {
        expect(body).toEqual({ challenge: 'chal-1', code: '654321' });
        return jsonResp({
          user: sampleUser,
          token: `at.${OBJECT_ID_USER}:dev.1.1.${'a'.repeat(39)}-2fa`,
          refreshToken: `rt.${OBJECT_ID_USER}:dev.1.1.${'b'.repeat(43)}`,
          session: currentLifecycle
        });
      }
      if (url.endsWith('/proApi/support/user/team/switch')) {
        expect(body).toEqual({ teamId: OBJECT_ID_TEAM_2 });
        activeTeamId = OBJECT_ID_TEAM_2;
        currentLifecycle = { ...currentLifecycle, contextVersion: 2, generation: 2 };
        return jsonResp({
          token: `at.${OBJECT_ID_USER}:dev.2.2.${'c'.repeat(43)}`,
          refreshToken: `rt.${OBJECT_ID_USER}:dev.2.2.${'d'.repeat(43)}`,
          session: currentLifecycle
        });
      }
      if (url.endsWith('/support/user/account/whoami')) {
        return jsonResp({
          authType: 'token',
          user: {
            userId: OBJECT_ID_USER,
            username: 'alice@fastgpt.in',
            avatar: '/icon/avatar.svg'
          },
          team: {
            teamId: activeTeamId,
            teamName: activeTeamId === OBJECT_ID_TEAM_2 ? 'Team 2' : 'Core Team',
            tmbId: OBJECT_ID_TMB,
            role: 'owner',
            permission: fullPermission
          },
          isRoot: false,
          session: {
            ...currentLifecycle,
            expiresAt: currentLifecycle.refreshExpiresAt
          }
        });
      }
      if (url.endsWith('/support/user/account/session/logout')) {
        const request = input as Request;
        expect(request.headers.get('x-fastgpt-session-transport')).toBe('header');
        expect(request.headers.get('x-fastgpt-refresh-token')).toMatch(/^rt\./);
        expect(request.headers.get('cookie')).toBeNull();
        return jsonResp(null);
      }

      throw new Error(`Unexpected URL ${url}`);
    };

    const seenSelects: Array<{ message: string; values: string[] }> = [];
    const loginRes = await execCli({
      argv: ['login', '--format', 'json'],
      configDir,
      isTTY: true,
      fetchFn: mockFetch,
      prompter: createTestPrompter({
        selectQueue: ['__custom__', 'password'],
        textQueue: ['https://cloud.fastgpt.in', 'alice@fastgpt.in', 'ABCD', '654321'],
        secretQueue: [rawPassword],
        onSelect: ({ message, options }) =>
          seenSelects.push({ message, values: options.map((o) => o.value) })
      }),
      openExternal: async (path) => {
        seenCaptchaPaths.push(path);
        expect(existsSync(path)).toBe(true);
        return true;
      }
    });

    expect(seenSelects[0]?.values).toEqual([
      'http://localhost:3000',
      'https://cloud.fastgpt.cn',
      'https://cloud.fastgpt.io',
      '__custom__'
    ]);
    expect(loginRes.exitCode).toBe(0);
    expect(seenCaptchaPaths).toHaveLength(1);
    expect(existsSync(seenCaptchaPaths[0])).toBe(false);
    expect(JSON.parse(loginRes.stdout).data).toMatchObject({
      authType: 'token',
      maskedSecret: '******-2fa'
    });

    // 验证交互登录直接选择预设 Base URL（https://cloud.fastgpt.io）时无需二次文本输入。
    const presetLoginRes = await execCli({
      argv: ['login', '--profile', 'global', '--format', 'json'],
      configDir,
      isTTY: true,
      fetchFn: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === 'https://cloud.fastgpt.io/api/support/user/account/whoami') {
          return jsonResp({
            authType: 'apikey',
            apiKeyType: 'personal',
            user: { userId: OBJECT_ID_USER, username: 'alice@fastgpt.in' },
            team: {
              teamId: OBJECT_ID_TEAM,
              teamName: 'Core Team',
              tmbId: OBJECT_ID_TMB,
              role: 'owner',
              permission: fullPermission
            },
            apiKey: {
              id: OBJECT_ID_KEY,
              name: 'Global Key',
              maskedKey: '******9999',
              authProxy: false,
              limit: {
                expiredTime: null,
                maxUsagePoints: -1,
                usagePoints: 0,
                remainingPoints: null
              }
            }
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
      prompter: createTestPrompter({
        selectQueue: ['https://cloud.fastgpt.io', 'apiKey'],
        secretQueue: ['fastgpt-global-secret-9999']
      })
    });
    expect(presetLoginRes.exitCode).toBe(0);
    expect(JSON.parse(presetLoginRes.stdout).data).toMatchObject({
      profile: 'global',
      baseUrl: 'https://cloud.fastgpt.io/api'
    });
    expect((await execCli({ argv: ['auth', 'switch', 'default'], configDir })).exitCode).toBe(0);

    const whoamiRes = await execCli({
      argv: ['whoami'],
      configDir,
      fetchFn: mockFetch
    });
    expect(whoamiRes.exitCode).toBe(0);
    expect(JSON.parse(whoamiRes.stdout).data.user.avatar).toBe(
      'https://cloud.fastgpt.in/icon/avatar.svg'
    );

    const switchTeamRes = await execCli({
      argv: ['auth', 'switch-team', OBJECT_ID_TEAM_2],
      configDir,
      fetchFn: mockFetch
    });
    expect(switchTeamRes.exitCode).toBe(0);
    expect(JSON.parse(switchTeamRes.stdout).data.team.teamName).toBe('Team 2');

    const logoutRes = await execCli({
      argv: ['auth', 'logout'],
      configDir,
      fetchFn: mockFetch
    });
    expect(logoutRes.exitCode).toBe(0);
    expect(JSON.parse(logoutRes.stdout).data.serverRevoked).toBe(true);
  });

  it('handles non-TTY guards, authModes gate, auth status, config, commands, help, and version', async () => {
    const configDir = await makeConfigDir();

    const missingCreds = await execCli({ argv: ['login'], configDir, isTTY: false });
    expect(missingCreds.exitCode).toBe(2);
    expect(JSON.parse(missingCreds.stderr).error.code).toBe('CLI_ARGUMENT_INVALID');

    // 即便在 TTY 中，显式传入 --format json 且未提供凭据参数时也不得弹出交互菜单。
    const ttyJsonMode = await execCli({
      argv: ['login', '--format', 'json'],
      configDir,
      isTTY: true
    });
    expect(ttyJsonMode.exitCode).toBe(2);
    expect(JSON.parse(ttyJsonMode.stderr).error.code).toBe('CLI_ARGUMENT_INVALID');

    const nonTty2fa = await execCli({
      argv: ['login', '--username', 'alice@fastgpt.in', '--password-stdin'],
      configDir,
      isTTY: false,
      stdinText: 'secret-pass',
      fetchFn: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('preLogin')) return jsonResp({ code: '123' });
        return jsonResp({
          status: 'verificationRequired',
          challenge: 'c',
          method: 'code',
          channel: 'email',
          maskedTarget: 'a***@fastgpt.in',
          expiredAt: '2026-11-10T16:00:00.000Z'
        });
      }
    });
    expect(nonTty2fa.exitCode).toBe(3);

    const apiKeyPayload = {
      authType: 'apikey',
      apiKeyType: 'personal',
      user: { userId: OBJECT_ID_USER, username: 'alice' },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'Core',
        tmbId: OBJECT_ID_TMB,
        role: 'owner',
        permission: fullPermission
      },
      apiKey: {
        id: OBJECT_ID_KEY,
        name: 'k',
        maskedKey: '******1234',
        authProxy: false,
        limit: { expiredTime: null, maxUsagePoints: -1, usagePoints: 0, remainingPoints: null }
      }
    };

    await execCli({
      argv: ['login', '--api-key', 'fastgpt-personal-1234'],
      configDir,
      fetchFn: async () => jsonResp(apiKeyPayload)
    });

    let fetchCalled = false;
    const blockedRes = await execCli({
      argv: ['auth', 'switch-team', OBJECT_ID_TEAM_2],
      configDir,
      fetchFn: async () => {
        fetchCalled = true;
        return jsonResp({});
      }
    });
    expect(blockedRes.exitCode).toBe(3);
    expect(fetchCalled).toBe(false);
    expect(JSON.parse(blockedRes.stderr).error.code).toBe('AUTH_MODE_UNSUPPORTED');

    const statusVerify = await execCli({
      argv: ['auth', 'status', '--verify'],
      configDir,
      fetchFn: async () => jsonResp(apiKeyPayload)
    });
    expect(statusVerify.exitCode).toBe(0);
    expect(JSON.parse(statusVerify.stdout).data.verified).toBe(true);

    expect(
      (await execCli({ argv: ['config', 'set', 'allowInsecureHttp', 'true'], configDir })).exitCode
    ).toBe(0);
    const cfgGet = await execCli({ argv: ['config', 'get', 'allowInsecureHttp'], configDir });
    expect(JSON.parse(cfgGet.stdout).data.value).toBe(true);
    const cfgList = await execCli({ argv: ['config', 'list'], configDir });
    expect(JSON.parse(cfgList.stdout).data.currentProfile).toBe('default');

    const helpRes = await execCli({ argv: ['--help'], configDir });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('Usage: fastgpt');

    const verRes = await execCli({ argv: ['--version'], configDir });
    expect(verRes.exitCode).toBe(0);
    expect(verRes.stdout.trim()).toBe(pkg.version);

    const verJsonRes = await execCli({ argv: ['--version', '--format', 'json'], configDir });
    expect(verJsonRes.exitCode).toBe(0);
    expect(JSON.parse(verJsonRes.stdout).data.version).toBe(pkg.version);

    const cmdsRes = await execCli({ argv: ['commands', '--format', 'json'], configDir });
    expect(cmdsRes.exitCode).toBe(0);
    expect(JSON.parse(cmdsRes.stdout).data.commands.length).toBeGreaterThanOrEqual(11);
  });

  it('does not leak token from options as command name in error envelopes (F1 regression)', async () => {
    const configDir = await makeConfigDir();
    const rawSecret = 'fastgpt-secret-token-abcdef1234567890';

    const res = await execCli({
      argv: ['--token', rawSecret, 'whoami', '--format', 'json'],
      configDir,
      fetchFn: async () => {
        throw new Error('Connection failed');
      }
    });

    expect(res.exitCode).toBe(5);
    const parsedErr = JSON.parse(res.stderr);
    expect(parsedErr.command).toBe('whoami');
    expect(res.stderr).not.toContain(rawSecret);
  });

  it('preserves full untouched future profile JSON (including nested user.locale/team.region and unknown enums) across auth switch, config set, login, and logout', async () => {
    const configDir = await makeConfigDir();
    const configPath = join(configDir, 'config.json');
    const futureProfile = {
      baseUrl: 'https://cloud.fastgpt.in/api',
      authType: 'oauth2',
      apiKeyType: 'team',
      storageMode: 'vault',
      user: {
        userId: OBJECT_ID_USER,
        username: 'future@fastgpt.in',
        locale: 'zh-CN'
      },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'Future Team',
        tmbId: OBJECT_ID_TMB,
        region: 'cn'
      },
      futureProfileMeta: { tier: 'enterprise' },
      updatedAt: 2000
    };
    const localProfile = {
      baseUrl: 'http://localhost:3000/api',
      authType: 'token',
      storageMode: 'file',
      user: {
        userId: OBJECT_ID_USER,
        username: 'local@fastgpt.in',
        locale: 'en-US'
      },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'Local Team',
        tmbId: OBJECT_ID_TMB,
        region: 'us'
      },
      updatedAt: 1000
    };
    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        futureTopFlag: 'keep',
        currentProfile: 'future',
        profiles: {
          future: futureProfile,
          local: localProfile
        }
      }),
      'utf8'
    );

    // 1. auth switch local must not drop user.locale, team.region, unknown enums, or extra fields on future.
    const switchRes = await execCli({ argv: ['auth', 'switch', 'local'], configDir });
    expect(switchRes.exitCode).toBe(0);

    const rawAfterSwitch = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterSwitch).toEqual({
      schemaVersion: 1,
      futureTopFlag: 'keep',
      currentProfile: 'local',
      profiles: {
        future: futureProfile,
        local: localProfile
      }
    });

    // 2. Using a profile whose authType degraded to undefined still fails closed.
    const whoamiFuture = await execCli({
      argv: ['whoami', '--profile', 'future', '--format', 'json'],
      configDir
    });
    expect(whoamiFuture.exitCode).toBe(3);
    expect(JSON.parse(whoamiFuture.stderr).error.code).toBe('AUTH_REQUIRED');

    // 3. config set on future updates only baseUrl + updatedAt, keeping user.locale, team.region, unknown enums, and local intact.
    const updateUrlRes = await execCli({
      argv: ['config', 'set', 'baseUrl', 'https://updated.fastgpt.in/api', '--profile', 'future'],
      configDir
    });
    expect(updateUrlRes.exitCode).toBe(0);

    const rawAfterConfigSet = JSON.parse(await readFile(configPath, 'utf8'));
    const updatedFutureProfile = rawAfterConfigSet.profiles.future;
    expect(updatedFutureProfile).toEqual({
      ...futureProfile,
      baseUrl: 'https://updated.fastgpt.in/api',
      updatedAt: expect.any(Number)
    });
    expect(rawAfterConfigSet.profiles.local).toEqual(localProfile);

    // 4. login on local replaces local while preserving the entire untouched future profile JSON.
    const loginLocalRes = await execCli({
      argv: [
        'login',
        '--base-url',
        'http://localhost:3000',
        '--api-key',
        'fastgpt-local-key-1234567890abcdef1234',
        '--profile',
        'local'
      ],
      configDir,
      fetchFn: async () =>
        jsonResp({
          authType: 'apikey',
          apiKeyType: 'personal',
          user: { userId: OBJECT_ID_USER, username: 'alice@fastgpt.in' },
          team: {
            teamId: OBJECT_ID_TEAM,
            teamName: 'Core Team',
            tmbId: OBJECT_ID_TMB,
            role: 'owner',
            permission: fullPermission
          },
          apiKey: {
            id: OBJECT_ID_KEY,
            name: 'Local Key',
            maskedKey: '******1234',
            authProxy: false,
            limit: { expiredTime: null, maxUsagePoints: -1, usagePoints: 0, remainingPoints: null }
          }
        })
    });
    expect(loginLocalRes.exitCode).toBe(0);

    const rawAfterLoginLocal = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterLoginLocal.futureTopFlag).toBe('keep');
    expect(rawAfterLoginLocal.profiles.future).toEqual(updatedFutureProfile);
    expect(rawAfterLoginLocal.profiles.local).toMatchObject({
      baseUrl: 'http://localhost:3000/api',
      authType: 'apikey',
      apiKeyType: 'personal'
    });

    // 5. logout on future explicitly clears future's auth fields while leaving local untouched.
    const logoutFutureRes = await execCli({
      argv: ['logout', '--profile', 'future'],
      configDir
    });
    expect(logoutFutureRes.exitCode).toBe(0);

    const rawAfterLogout = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterLogout.profiles.future).toEqual({
      baseUrl: 'https://updated.fastgpt.in/api',
      updatedAt: expect.any(Number)
    });
    expect(rawAfterLogout.profiles.local).toEqual(rawAfterLoginLocal.profiles.local);
  });

  it('refreshes identity cache and clears stale identity keys in whoami and switch-team while preserving unrelated profile fields on disk', async () => {
    const configDir = await makeConfigDir();
    const configPath = join(configDir, 'config.json');
    const secrets = createDefaultSecretStore({
      configDir,
      env: { FASTGPT_SECRET_STORE: 'file' }
    });
    const now = Date.now();
    const initialSession = {
      sessionId: `${OBJECT_ID_USER}:localdev`,
      serverTime: now,
      createdAt: now,
      accessExpiresAt: now + 900_000,
      refreshExpiresAt: now + 604_800_000,
      absoluteExpiresAt: now + 2_592_000_000,
      contextVersion: 1,
      generation: 1
    };
    const initialToken = `at.${initialSession.sessionId}.1.1.${'a'.repeat(43)}`;
    const initialAuth = {
      authType: 'token' as const,
      secret: initialToken,
      refreshToken: `rt.${initialSession.sessionId}.1.1.${'b'.repeat(43)}`,
      session: initialSession
    };
    const switchedSession = {
      ...initialSession,
      contextVersion: 2,
      generation: 2,
      refreshExpiresAt: now + 700_000_000
    };
    const switchedToken = `at.${initialSession.sessionId}.2.2.${'c'.repeat(43)}`;
    const switchedRefreshToken = `rt.${initialSession.sessionId}.2.2.${'d'.repeat(43)}`;
    const apiKeySecret = 'fastgpt-personal-local-1234567890abcdef';
    const retryAt = now + 60_000;

    const futureProfile = {
      baseUrl: 'https://cloud.fastgpt.in/api',
      authType: 'oauth2',
      apiKeyType: 'team',
      storageMode: 'vault',
      user: {
        userId: OBJECT_ID_USER,
        username: 'future@fastgpt.in',
        locale: 'zh-CN'
      },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'Future Team',
        tmbId: OBJECT_ID_TMB,
        region: 'cn'
      },
      futureProfileMeta: { tier: 'enterprise' },
      updatedAt: 2000
    };

    await writeFile(
      configPath,
      JSON.stringify({
        schemaVersion: 1,
        futureTopFlag: 'keep',
        currentProfile: 'future',
        profiles: {
          future: futureProfile,
          local: {
            baseUrl: 'http://localhost:3000/api',
            allowInsecureHttp: true,
            authType: 'token',
            apiKeyType: 'app',
            apiKeyName: 'Stale Key',
            boundAppId: OBJECT_ID_KEY,
            boundAppName: 'Stale App',
            maskedSecret: '******old0',
            user: {
              userId: OBJECT_ID_USER,
              username: 'old-local',
              locale: 'en-US'
            },
            team: {
              teamId: OBJECT_ID_TEAM,
              teamName: 'Old Local Team',
              tmbId: OBJECT_ID_TMB,
              region: 'us'
            },
            isRoot: true,
            sessionExpiresAt: now + 10_000,
            refreshRetryAt: retryAt,
            storageMode: 'file',
            futureProfileMeta: { region: 'cn' },
            updatedAt: 1000
          },
          'api-local': {
            baseUrl: 'http://localhost:3000/api',
            allowInsecureHttp: true,
            authType: 'apikey',
            apiKeyType: 'app',
            apiKeyName: 'Old App Key',
            boundAppId: OBJECT_ID_KEY,
            boundAppName: 'Old Bound App',
            maskedSecret: '******old1',
            user: {
              userId: OBJECT_ID_USER,
              username: 'old-api-user',
              locale: 'ja-JP'
            },
            team: {
              teamId: OBJECT_ID_TEAM,
              teamName: 'Old API Team',
              tmbId: OBJECT_ID_TMB,
              region: 'jp'
            },
            isRoot: true,
            sessionExpiresAt: now + 10_000,
            storageMode: 'file',
            futureProfileMeta: { region: 'cn' },
            updatedAt: 1000
          }
        }
      }),
      'utf8'
    );
    await secrets.setSecret('local', encodeSessionCredential(initialAuth));
    await secrets.setSecret('api-local', apiKeySecret);

    // 1. whoami --profile local refreshes token identity cache, clears stale apikey keys, and preserves futureProfileMeta & other profiles.
    const whoamiTokenRes = await execCli({
      argv: ['whoami', '--profile', 'local'],
      configDir,
      fetchFn: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/support/user/account/whoami')) {
          return jsonResp({
            authType: 'token',
            user: { userId: OBJECT_ID_USER, username: 'alice-refreshed', avatar: null },
            team: {
              teamId: OBJECT_ID_TEAM,
              teamName: 'Refreshed Team',
              tmbId: OBJECT_ID_TMB,
              role: 'owner',
              permission: fullPermission
            },
            isRoot: false,
            session: { ...initialSession, expiresAt: initialSession.refreshExpiresAt }
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }
    });
    expect(whoamiTokenRes.exitCode).toBe(0);

    const rawAfterWhoamiToken = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterWhoamiToken.futureTopFlag).toBe('keep');
    expect(rawAfterWhoamiToken.profiles.future).toEqual(futureProfile);
    expect(rawAfterWhoamiToken.profiles.local).toEqual({
      baseUrl: 'http://localhost:3000/api',
      allowInsecureHttp: true,
      authType: 'token',
      maskedSecret: expect.stringMatching(/^\*{6}/),
      user: {
        userId: OBJECT_ID_USER,
        username: 'alice-refreshed'
      },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'Refreshed Team',
        tmbId: OBJECT_ID_TMB
      },
      isRoot: false,
      sessionExpiresAt: initialSession.refreshExpiresAt,
      refreshRetryAt: retryAt,
      storageMode: 'file',
      futureProfileMeta: { region: 'cn' },
      updatedAt: expect.any(Number)
    });
    expect('apiKeyType' in rawAfterWhoamiToken.profiles.local).toBe(false);
    expect('apiKeyName' in rawAfterWhoamiToken.profiles.local).toBe(false);
    expect('boundAppId' in rawAfterWhoamiToken.profiles.local).toBe(false);
    expect('boundAppName' in rawAfterWhoamiToken.profiles.local).toBe(false);

    // 2. switch-team on local updates team/session cache and preserves futureProfileMeta & untouched sibling profiles.
    const switchTeamRes = await execCli({
      argv: ['auth', 'switch-team', OBJECT_ID_TEAM_2, '--profile', 'local'],
      configDir,
      fetchFn: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/proApi/support/user/team/switch')) {
          return jsonResp({
            token: switchedToken,
            refreshToken: switchedRefreshToken,
            session: switchedSession
          });
        }
        if (url.endsWith('/support/user/account/whoami')) {
          return jsonResp({
            authType: 'token',
            user: { userId: OBJECT_ID_USER, username: 'alice-switched', avatar: null },
            team: {
              teamId: OBJECT_ID_TEAM_2,
              teamName: 'Switched Team',
              tmbId: OBJECT_ID_TMB,
              role: 'owner',
              permission: fullPermission
            },
            isRoot: false,
            session: { ...switchedSession, expiresAt: switchedSession.refreshExpiresAt }
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }
    });
    expect(switchTeamRes.exitCode).toBe(0);

    const rawAfterSwitchTeam = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterSwitchTeam.futureTopFlag).toBe('keep');
    expect(rawAfterSwitchTeam.profiles.future).toEqual(futureProfile);
    expect(rawAfterSwitchTeam.profiles.local).toEqual({
      baseUrl: 'http://localhost:3000/api',
      allowInsecureHttp: true,
      authType: 'token',
      maskedSecret: expect.stringMatching(/^\*{6}/),
      user: {
        userId: OBJECT_ID_USER,
        username: 'alice-switched'
      },
      team: {
        teamId: OBJECT_ID_TEAM_2,
        teamName: 'Switched Team',
        tmbId: OBJECT_ID_TMB
      },
      isRoot: false,
      sessionExpiresAt: switchedSession.refreshExpiresAt,
      storageMode: 'file',
      futureProfileMeta: { region: 'cn' },
      updatedAt: expect.any(Number)
    });
    expect('refreshRetryAt' in rawAfterSwitchTeam.profiles.local).toBe(false);

    // 3. whoami --profile api-local refreshes apikey cache, clears stale boundApp/session/isRoot keys, and preserves futureProfileMeta.
    const whoamiApiRes = await execCli({
      argv: ['whoami', '--profile', 'api-local'],
      configDir,
      fetchFn: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith('/support/user/account/whoami')) {
          return jsonResp({
            authType: 'apikey',
            apiKeyType: 'personal',
            user: { userId: OBJECT_ID_USER, username: 'alice-api' },
            team: {
              teamId: OBJECT_ID_TEAM,
              teamName: 'API Team',
              tmbId: OBJECT_ID_TMB,
              role: 'owner',
              permission: fullPermission
            },
            apiKey: {
              id: OBJECT_ID_KEY,
              name: 'Fresh Personal Key',
              maskedKey: '******cdef',
              authProxy: false,
              limit: {
                expiredTime: null,
                maxUsagePoints: -1,
                usagePoints: 0,
                remainingPoints: null
              }
            }
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      }
    });
    expect(whoamiApiRes.exitCode).toBe(0);

    const rawAfterWhoamiApi = JSON.parse(await readFile(configPath, 'utf8'));
    expect(rawAfterWhoamiApi.futureTopFlag).toBe('keep');
    expect(rawAfterWhoamiApi.profiles.future).toEqual(futureProfile);
    expect(rawAfterWhoamiApi.profiles.local).toEqual(rawAfterSwitchTeam.profiles.local);
    expect(rawAfterWhoamiApi.profiles['api-local']).toEqual({
      baseUrl: 'http://localhost:3000/api',
      allowInsecureHttp: true,
      authType: 'apikey',
      apiKeyType: 'personal',
      apiKeyName: 'Fresh Personal Key',
      maskedSecret: 'fastgpt-******cdef',
      user: {
        userId: OBJECT_ID_USER,
        username: 'alice-api'
      },
      team: {
        teamId: OBJECT_ID_TEAM,
        teamName: 'API Team',
        tmbId: OBJECT_ID_TMB
      },
      storageMode: 'file',
      futureProfileMeta: { region: 'cn' },
      updatedAt: expect.any(Number)
    });
    expect('boundAppId' in rawAfterWhoamiApi.profiles['api-local']).toBe(false);
    expect('boundAppName' in rawAfterWhoamiApi.profiles['api-local']).toBe(false);
    expect('isRoot' in rawAfterWhoamiApi.profiles['api-local']).toBe(false);
    expect('sessionExpiresAt' in rawAfterWhoamiApi.profiles['api-local']).toBe(false);
  });
});
