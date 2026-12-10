import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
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

export type ConfigWriteOptions = {
  /** 显式整体替换的 Profile 名称列表（如 login 重认证或 logout 清理凭据），不再回填磁盘上的未知降级字段。 */
  replaceProfiles?: readonly string[];
};

export type ConfigRepository = {
  getConfigDir: () => string;
  getConfigPath: () => string;
  read: () => Promise<ConfigLoadResult>;
  write: (config: CliConfigFile, options?: ConfigWriteOptions) => Promise<string>;
};

const PROFILE_SCHEMA_KEYS = Object.keys(CliProfileConfigSchema.shape) as Array<
  keyof CliProfileConfig
>;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return typeof error.code === 'string' ? error.code : undefined;
  }
  return undefined;
}

async function readRawConfigObject(
  configPath: string
): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (getErrnoCode(error) === 'ENOENT' || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/**
 * 局部写回单个 Profile 时与磁盘原始 JSON 合并：
 * - 保留当前版本不认识的扩展字段；
 * - 对读取阶段被 `optionalFallbackEnum` 降级为 `undefined` 的字段（如未来 CLI 的 authType/apiKeyType/storageMode），
 *   只要本次写入未提供新值，就原样保留磁盘原值，避免切 Profile 或改其他字段时静默擦除。
 */
function mergeProfileWithDiskRaw({
  rawProfile,
  nextProfile
}: {
  rawProfile: Record<string, unknown>;
  nextProfile: CliProfileConfig;
}): Record<string, unknown> {
  const diskParsed = CliProfileConfigSchema.safeParse(rawProfile);
  if (!diskParsed.success) {
    return nextProfile;
  }

  const merged: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(rawProfile)) {
    if (!(key in CliProfileConfigSchema.shape)) {
      merged[key] = value;
    }
  }

  for (const key of PROFILE_SCHEMA_KEYS) {
    const nextValue = nextProfile[key];
    if (nextValue !== undefined) {
      merged[key] = nextValue;
      continue;
    }

    if (
      diskParsed.data[key] === undefined &&
      Object.hasOwn(rawProfile, key) &&
      rawProfile[key] !== undefined
    ) {
      merged[key] = rawProfile[key];
    }
  }

  return merged;
}

function mergeConfigWithDiskRaw({
  rawDisk,
  nextConfig,
  replaceProfiles
}: {
  rawDisk: Record<string, unknown> | undefined;
  nextConfig: CliConfigFile;
  replaceProfiles?: readonly string[];
}): Record<string, unknown> {
  const preservedTopLevel: Record<string, unknown> = {};
  if (rawDisk) {
    for (const [key, value] of Object.entries(rawDisk)) {
      if (!(key in CliConfigFileSchema.shape)) {
        preservedTopLevel[key] = value;
      }
    }
  }

  const replaceSet = new Set(replaceProfiles ?? []);
  const rawProfiles = rawDisk && isPlainRecord(rawDisk.profiles) ? rawDisk.profiles : {};
  const mergedProfiles: Record<string, unknown> = {};

  for (const [profileName, nextProfile] of Object.entries(nextConfig.profiles)) {
    const rawProfile = rawProfiles[profileName];
    mergedProfiles[profileName] =
      !replaceSet.has(profileName) && isPlainRecord(rawProfile)
        ? mergeProfileWithDiskRaw({ rawProfile, nextProfile })
        : nextProfile;
  }

  return {
    ...preservedTopLevel,
    schemaVersion: nextConfig.schemaVersion,
    currentProfile: nextConfig.currentProfile,
    profiles: mergedProfiles
  };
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
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          return { config: createEmptyConfig(), configPath, warnings };
        }
        if (error instanceof SyntaxError || error instanceof z.ZodError) {
          throw new CliArgumentError(
            `Invalid CLI config file at ${configPath}: ${error.message}`,
            undefined,
            'Fix or remove the corrupted config.json file and run fastgpt login.'
          );
        }
        throw error;
      }
    },
    write: async (config, options) => {
      await ensureSecureDir(configDir);
      const validated = CliConfigFileSchema.parse(config);
      const rawDisk = await readRawConfigObject(configPath);
      const serialized = mergeConfigWithDiskRaw({
        rawDisk,
        nextConfig: validated,
        replaceProfiles: options?.replaceProfiles
      });
      await writeSecureJsonFile(configPath, serialized);
      return configPath;
    }
  };
}
