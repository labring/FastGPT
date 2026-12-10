import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFileConfigRepository,
  resolveConfigDir
} from '../../src/infra/config/config-repository';
import { CliArgumentError } from '../../src/shared/errors';

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'fastgpt-cli-cfg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('FileConfigRepository', () => {
  it('resolves platform config directories', () => {
    expect(resolveConfigDir({ FASTGPT_CONFIG_DIR: '/custom/dir' }, 'darwin')).toBe('/custom/dir');
    expect(resolveConfigDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe('/xdg/fastgpt');
    expect(resolveConfigDir({ APPDATA: 'C:\\AppData' }, 'win32')).toContain('fastgpt');
  });

  it('reads defaults, writes atomically with 0700/0600 modes, and warns on permissive modes', async () => {
    const dir = await makeTempDir();
    const nestedDir = join(dir, 'cfg');
    const repo = createFileConfigRepository({ configDir: nestedDir });

    const initial = await repo.read();
    expect(initial.config.currentProfile).toBe('default');
    expect(initial.config.profiles).toEqual({});

    const configPath = await repo.write({
      schemaVersion: 1,
      currentProfile: 'prod',
      profiles: {
        prod: {
          baseUrl: 'https://cloud.fastgpt.in/api',
          authType: 'token',
          updatedAt: 1000
        }
      }
    });

    if (process.platform !== 'win32') {
      expect((await stat(nestedDir)).mode & 0o777).toBe(0o700);
      expect((await stat(configPath)).mode & 0o777).toBe(0o600);

      await chmod(configPath, 0o644);
      const warned = await repo.read();
      expect(warned.warnings).toHaveLength(1);
    }

    const loaded = await repo.read();
    expect(loaded.config.currentProfile).toBe('prod');
    expect(JSON.parse(await readFile(configPath, 'utf8')).profiles.prod.baseUrl).toBe(
      'https://cloud.fastgpt.in/api'
    );

    await writeFile(configPath, '{bad json', 'utf8');
    await expect(repo.read()).rejects.toThrow(CliArgumentError);
  });

  it('degrades unknown persisted profile enums to undefined without breaking config load', async () => {
    const dir = await makeTempDir();
    const repo = createFileConfigRepository({ configDir: dir });
    await writeFile(
      repo.getConfigPath(),
      JSON.stringify({
        schemaVersion: 1,
        currentProfile: 'future',
        profiles: {
          future: {
            baseUrl: 'https://cloud.fastgpt.in/api',
            authType: 'oauth2',
            apiKeyType: 'team',
            storageMode: 'vault',
            updatedAt: 2000
          }
        }
      }),
      'utf8'
    );

    const loaded = await repo.read();
    expect(loaded.config.profiles.future).toMatchObject({
      baseUrl: 'https://cloud.fastgpt.in/api',
      authType: undefined,
      apiKeyType: undefined,
      storageMode: undefined
    });
  });

  it('preserves untouched degraded profile enums and unknown fields on disk across partial writes while honoring replaceProfiles and explicit clears', async () => {
    const dir = await makeTempDir();
    const repo = createFileConfigRepository({ configDir: dir });
    await writeFile(
      repo.getConfigPath(),
      JSON.stringify({
        schemaVersion: 1,
        futureTopFlag: 'keep',
        currentProfile: 'future',
        profiles: {
          future: {
            baseUrl: 'https://cloud.fastgpt.in/api',
            authType: 'oauth2',
            apiKeyType: 'team',
            storageMode: 'vault',
            futureProfileMeta: { region: 'cn' },
            updatedAt: 2000
          },
          local: {
            baseUrl: 'http://localhost:3000/api',
            authType: 'token',
            refreshRetryAt: 5000,
            updatedAt: 1000
          }
        }
      }),
      'utf8'
    );

    const { config } = await repo.read();
    await repo.write({
      ...config,
      currentProfile: 'local',
      profiles: {
        ...config.profiles,
        local: {
          ...config.profiles.local,
          refreshRetryAt: undefined
        }
      }
    });

    const rawAfterSwitch = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterSwitch).toMatchObject({
      schemaVersion: 1,
      futureTopFlag: 'keep',
      currentProfile: 'local',
      profiles: {
        future: {
          baseUrl: 'https://cloud.fastgpt.in/api',
          authType: 'oauth2',
          apiKeyType: 'team',
          storageMode: 'vault',
          futureProfileMeta: { region: 'cn' },
          updatedAt: 2000
        },
        local: {
          baseUrl: 'http://localhost:3000/api',
          authType: 'token',
          updatedAt: 1000
        }
      }
    });
    expect(rawAfterSwitch.profiles.local.refreshRetryAt).toBeUndefined();

    // Explicit replaceProfiles clears degraded auth fields (e.g. logout / re-login on future profile)
    await repo.write(
      {
        ...config,
        currentProfile: 'local',
        profiles: {
          ...config.profiles,
          future: {
            baseUrl: 'https://cloud.fastgpt.in/api',
            updatedAt: 3000
          }
        }
      },
      { replaceProfiles: ['future'] }
    );

    const rawAfterReplace = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterReplace.profiles.future).toEqual({
      baseUrl: 'https://cloud.fastgpt.in/api',
      updatedAt: 3000
    });
  });
});
