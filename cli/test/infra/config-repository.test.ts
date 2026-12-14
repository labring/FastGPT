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

  it('applies operation-scoped mutations while preserving untouched profiles, nested extension fields, and unknown enums on disk', async () => {
    const dir = await makeTempDir();
    const repo = createFileConfigRepository({ configDir: dir });
    const futureProfileOnDisk = {
      baseUrl: 'https://cloud.fastgpt.in/api',
      authType: 'oauth2',
      apiKeyType: 'team',
      storageMode: 'vault',
      user: {
        userId: 'u-future',
        username: 'future-user',
        locale: 'zh-CN'
      },
      team: {
        teamId: 't-future',
        teamName: 'Future Team',
        tmbId: 'm-future',
        region: 'cn'
      },
      futureProfileMeta: { region: 'cn' },
      updatedAt: 2000
    };
    const localProfileOnDisk = {
      baseUrl: 'http://localhost:3000/api',
      authType: 'token',
      user: {
        userId: 'u-local',
        username: 'local-user',
        locale: 'en-US'
      },
      team: {
        teamId: 't-local',
        teamName: 'Local Team',
        tmbId: 'm-local',
        region: 'us'
      },
      refreshRetryAt: 5000,
      updatedAt: 1000
    };
    await writeFile(
      repo.getConfigPath(),
      JSON.stringify({
        schemaVersion: 1,
        futureTopFlag: 'keep',
        currentProfile: 'future',
        profiles: {
          future: futureProfileOnDisk,
          local: localProfileOnDisk
        }
      }),
      'utf8'
    );

    // 1. setCurrentProfile only updates currentProfile; all profiles remain byte-for-byte identical.
    await repo.setCurrentProfile('local');
    const rawAfterSwitch = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterSwitch).toEqual({
      schemaVersion: 1,
      futureTopFlag: 'keep',
      currentProfile: 'local',
      profiles: {
        future: futureProfileOnDisk,
        local: localProfileOnDisk
      }
    });

    // 2. patchProfile updates/clears only specified keys on target profile; untouched nested fields and other profiles stay intact.
    await repo.patchProfile({
      profileName: 'local',
      patch: {
        refreshRetryAt: undefined,
        updatedAt: 1500
      }
    });
    const rawAfterPatchLocal = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterPatchLocal.profiles.future).toEqual(futureProfileOnDisk);
    expect(rawAfterPatchLocal.profiles.local).toEqual({
      baseUrl: 'http://localhost:3000/api',
      authType: 'token',
      user: {
        userId: 'u-local',
        username: 'local-user',
        locale: 'en-US'
      },
      team: {
        teamId: 't-local',
        teamName: 'Local Team',
        tmbId: 'm-local',
        region: 'us'
      },
      updatedAt: 1500
    });

    // 3. patchProfile on future profile preserves unknown enums and nested user.locale / team.region.
    await repo.patchProfile({
      profileName: 'future',
      patch: {
        baseUrl: 'https://updated.fastgpt.in/api',
        updatedAt: 2500
      }
    });
    const rawAfterPatchFuture = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterPatchFuture.profiles.future).toEqual({
      ...futureProfileOnDisk,
      baseUrl: 'https://updated.fastgpt.in/api',
      updatedAt: 2500
    });
    expect(rawAfterPatchFuture.profiles.local).toEqual(rawAfterPatchLocal.profiles.local);

    // 4. replaceProfile explicitly replaces target profile (e.g. logout / re-login) without touching other profiles.
    await repo.replaceProfile({
      profileName: 'future',
      profile: {
        baseUrl: 'https://updated.fastgpt.in/api',
        updatedAt: 3000
      }
    });
    const rawAfterReplace = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterReplace.futureTopFlag).toBe('keep');
    expect(rawAfterReplace.profiles.future).toEqual({
      baseUrl: 'https://updated.fastgpt.in/api',
      updatedAt: 3000
    });
    expect(rawAfterReplace.profiles.local).toEqual(rawAfterPatchLocal.profiles.local);

    // 5. deleteProfile removes target profile and falls back currentProfile while keeping remaining profiles intact.
    await repo.deleteProfile({ profileName: 'local' });
    const rawAfterDelete = JSON.parse(await readFile(repo.getConfigPath(), 'utf8'));
    expect(rawAfterDelete).toEqual({
      schemaVersion: 1,
      futureTopFlag: 'keep',
      currentProfile: 'future',
      profiles: {
        future: {
          baseUrl: 'https://updated.fastgpt.in/api',
          updatedAt: 3000
        }
      }
    });
  });
});
