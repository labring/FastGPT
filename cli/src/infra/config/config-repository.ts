import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { isPlainRecord } from '@fastgpt/global/common/system/utils';
import { optionalFallbackEnum } from '@fastgpt/global/common/zod/enum';
import { CliArgumentError } from '../../shared/errors';

export const DEFAULT_PROFILE_NAME = 'default';

export const CliProfileConfigSchema = z.object({
  baseUrl: z.string().min(1),
  allowInsecureHttp: z.boolean().optional(),
  authType: optionalFallbackEnum(['token', 'apikey']),
  apiKeyType: optionalFallbackEnum(['personal', 'app']),
  apiKeyName: z.string().optional(),
  boundAppId: z.string().optional(),
  boundAppName: z.string().optional(),
  maskedSecret: z.string().optional(),
  user: z
    .object({
      userId: z.string(),
      username: z.string()
    })
    .optional(),
  team: z
    .object({
      teamId: z.string(),
      teamName: z.string(),
      tmbId: z.string()
    })
    .optional(),
  isRoot: z.boolean().optional(),
  sessionExpiresAt: z.number().optional(),
  refreshRetryAt: z.number().optional(),
  storageMode: optionalFallbackEnum(['keychain', 'file']),
  updatedAt: z.number()
});
export type CliProfileConfig = z.infer<typeof CliProfileConfigSchema>;

export const CliConfigFileSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  currentProfile: z.string().default(DEFAULT_PROFILE_NAME),
  profiles: z.record(z.string(), CliProfileConfigSchema).default({})
});
export type CliConfigFile = z.infer<typeof CliConfigFileSchema>;

export type ConfigLoadResult = {
  config: CliConfigFile;
  configPath: string;
  warnings: string[];
};

export type ConfigRepository = {
  getConfigDir: () => string;
  getConfigPath: () => string;
  read: () => Promise<ConfigLoadResult>;
  write: (config: CliConfigFile) => Promise<string>;
  /** 仅更新顶层 `currentProfile`，完整保留磁盘上所有 Profile 及其未知/嵌套扩展字段。 */
  setCurrentProfile: (profileName: string) => Promise<string>;
  /** 仅按字段增量更新目标 Profile（显式 `undefined` 表示删除该键），不改写其余字段或其他 Profile。 */
  patchProfile: (params: {
    profileName: string;
    patch: Partial<CliProfileConfig>;
    createDefaults?: CliProfileConfig;
    setAsCurrent?: boolean;
  }) => Promise<string>;
  /** 显式整体替换单个 Profile（如 login/logout/whoami 缓存更新），其余 Profile 原样保留。 */
  replaceProfile: (params: {
    profileName: string;
    profile: CliProfileConfig;
    setAsCurrent?: boolean;
  }) => Promise<string>;
  /** 显式删除单个 Profile（如 logout --purge），其余 Profile 原样保留。 */
  deleteProfile: (params: { profileName: string; nextCurrentProfile?: string }) => Promise<string>;
};

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined;
  }
  return undefined;
}

function createInvalidConfigError(configPath: string, detail: string) {
  return new CliArgumentError(
    `Invalid CLI config file at ${configPath}: ${detail}`,
    undefined,
    'Fix or remove the corrupted config.json file and run fastgpt login.'
  );
}

async function readRawConfigObject(
  configPath: string
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed)) {
      throw createInvalidConfigError(configPath, 'Expected a JSON object.');
    }
    return parsed;
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT') {
      return undefined;
    }
    if (error instanceof SyntaxError) {
      throw createInvalidConfigError(configPath, error.message);
    }
    throw error;
  }
}

/**
 * 解析配置目录，支持 `FASTGPT_CONFIG_DIR` 覆盖，默认遵循 XDG / Windows APPDATA 规范。
 */
export function resolveConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string {
  if (env.FASTGPT_CONFIG_DIR && env.FASTGPT_CONFIG_DIR.trim().length > 0) {
    return env.FASTGPT_CONFIG_DIR.trim();
  }
  if (platform === 'win32') {
    const appData = env.APPDATA ?? join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'fastgpt');
  }
  const xdgConfig = env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(xdgConfig, 'fastgpt');
}

export async function ensureSecureDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(dirPath, 0o700).catch(() => {});
  }
}

export async function checkPosixFileMode(filePath: string): Promise<string | undefined> {
  if (process.platform === 'win32') {
    return undefined;
  }
  try {
    const info = await stat(filePath);
    if ((info.mode & 0o077) !== 0) {
      return `File "${filePath}" has overly permissive permissions (${(info.mode & 0o777).toString(8)}); expected 600.`;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

export async function writeSecureJsonFile(filePath: string, data: unknown): Promise<void> {
  const tempPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  await writeFile(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    await chmod(tempPath, 0o600);
  }
  await rename(tempPath, filePath);
}

export function createEmptyConfig(): CliConfigFile {
  return {
    schemaVersion: 1,
    currentProfile: DEFAULT_PROFILE_NAME,
    profiles: {}
  };
}

/**
 * 基于本地 JSON 文件的配置仓储实现，确保目录 0700、文件 0600 原子写入。
 */
export function createFileConfigRepository({ configDir }: { configDir: string }): ConfigRepository {
  const configPath = join(configDir, 'config.json');

  const mutateRawConfig = async (
    updater: (raw: Record<string, unknown>) => Record<string, unknown>
  ): Promise<string> => {
    await ensureSecureDir(configDir);
    const rawDisk = (await readRawConfigObject(configPath)) ?? createEmptyConfig();
    const nextRaw = updater(rawDisk);
    // 校验更新后的配置满足契约，但写回保留原始 JSON 对象，避免 Zod 裁剪未改动 Profile 与嵌套扩展字段。
    CliConfigFileSchema.parse(nextRaw);
    await writeSecureJsonFile(configPath, nextRaw);
    return configPath;
  };

  return {
    getConfigDir: () => configDir,
    getConfigPath: () => configPath,
    read: async () => {
      const warnings: string[] = [];
      try {
        const permWarning = await checkPosixFileMode(configPath);
        if (permWarning) {
          warnings.push(permWarning);
        }
        const raw = await readFile(configPath, 'utf8');
        const parsed = CliConfigFileSchema.parse(JSON.parse(raw));
        return { config: parsed, configPath, warnings };
      } catch (error) {
        if (getErrnoCode(error) === 'ENOENT') {
          return { config: createEmptyConfig(), configPath, warnings };
        }
        if (error instanceof SyntaxError || error instanceof z.ZodError) {
          throw createInvalidConfigError(configPath, error.message);
        }
        throw error;
      }
    },
    write: async (config) => {
      await ensureSecureDir(configDir);
      const validated = CliConfigFileSchema.parse(config);
      await writeSecureJsonFile(configPath, validated);
      return configPath;
    },
    setCurrentProfile: (profileName) =>
      mutateRawConfig((raw) => ({
        ...raw,
        schemaVersion: raw.schemaVersion ?? 1,
        currentProfile: profileName,
        profiles: isPlainRecord(raw.profiles) ? raw.profiles : {}
      })),
    patchProfile: ({ profileName, patch, createDefaults, setAsCurrent }) =>
      mutateRawConfig((raw) => {
        const rawProfiles = isPlainRecord(raw.profiles) ? raw.profiles : {};
        const existingRaw = isPlainRecord(rawProfiles[profileName])
          ? rawProfiles[profileName]
          : undefined;
        if (!existingRaw && !createDefaults) {
          throw new CliArgumentError(`Profile "${profileName}" does not exist.`);
        }

        const nextProfile: Record<string, unknown> = existingRaw
          ? { ...existingRaw }
          : { ...CliProfileConfigSchema.parse(createDefaults) };

        for (const [key, value] of Object.entries(patch)) {
          if (value === undefined) {
            delete nextProfile[key];
          } else {
            nextProfile[key] = value;
          }
        }
        CliProfileConfigSchema.parse(nextProfile);

        return {
          ...raw,
          schemaVersion: raw.schemaVersion ?? 1,
          currentProfile: setAsCurrent
            ? profileName
            : typeof raw.currentProfile === 'string'
              ? raw.currentProfile
              : DEFAULT_PROFILE_NAME,
          profiles: {
            ...rawProfiles,
            [profileName]: nextProfile
          }
        };
      }),
    replaceProfile: ({ profileName, profile, setAsCurrent }) =>
      mutateRawConfig((raw) => {
        const rawProfiles = isPlainRecord(raw.profiles) ? raw.profiles : {};
        const validatedProfile = CliProfileConfigSchema.parse(profile);
        return {
          ...raw,
          schemaVersion: raw.schemaVersion ?? 1,
          currentProfile: setAsCurrent
            ? profileName
            : typeof raw.currentProfile === 'string'
              ? raw.currentProfile
              : DEFAULT_PROFILE_NAME,
          profiles: {
            ...rawProfiles,
            [profileName]: validatedProfile
          }
        };
      }),
    deleteProfile: ({ profileName, nextCurrentProfile }) =>
      mutateRawConfig((raw) => {
        const rawProfiles = isPlainRecord(raw.profiles) ? { ...raw.profiles } : {};
        delete rawProfiles[profileName];
        const currentProfile =
          nextCurrentProfile ??
          (typeof raw.currentProfile === 'string' && raw.currentProfile !== profileName
            ? raw.currentProfile
            : (Object.keys(rawProfiles)[0] ?? DEFAULT_PROFILE_NAME));
        return {
          ...raw,
          schemaVersion: raw.schemaVersion ?? 1,
          currentProfile,
          profiles: rawProfiles
        };
      })
  };
}
