import { NextAPI } from '@/service/middleware/entry';
import type { InstallPluginFromUrlInstalledItemType } from '@fastgpt/global/openapi/core/plugin/admin/api';
import {
  InstallTeamPluginFromUrlBodySchema,
  InstallTeamPluginFromUrlResponseSchema,
  TeamPkgEmptyResponseSchema,
  isZipDownloadUrl,
  type InstallTeamPluginFromUrlBodyType,
  type InstallTeamPluginFromUrlResponseType
} from '@fastgpt/global/openapi/core/plugin/team/pkg/api';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { UserError } from '@fastgpt/global/common/error/utils';
import { LocaleList, type I18nStringType, type localeType } from '@fastgpt/global/common/i18n/type';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { batchRunSettled } from '@fastgpt/global/common/system/utils';
import { extractToolIdsFromBatchDownloadUrl } from '@fastgpt/global/core/plugin/marketplace/utils';
import { TeamPluginInstallSourceEnum } from '@fastgpt/global/core/plugin/schema/type';
import { getTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import { TeamManagePermissionVal } from '@fastgpt/global/support/permission/user/constant';
import { AuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { createPluginInstallFailureError } from '@fastgpt/service/core/plugin/installResult';
import { getLocale } from '@fastgpt/service/common/middle/i18n';
import {
  assertTeamPluginInstallEnabled,
  assertTeamPluginSourceReady,
  getRawPluginIdFromSystemToolId,
  upsertTeamInstalledPluginPolicy
} from '@fastgpt/service/core/plugin/teamPluginPolicy';
import { addAuditLogs } from '@fastgpt/service/support/user/audit/util';
import { pluginClient } from '@fastgpt/service/thirdProvider/fastgptPlugin';
import { authUserPer } from '@fastgpt/service/support/permission/user/auth';
import { generatedLoaders } from '@fastgpt/web/i18n/resourceLoaders.generated';
import type { ApiRequestProps } from '@fastgpt/next/type';
import crypto from 'node:crypto';

export type InstallTeamPluginFromUrlBody = InstallTeamPluginFromUrlBodyType;
export type InstallTeamPluginFromUrlResponse = InstallTeamPluginFromUrlResponseType;

const logger = getLogger(LogCategories.MODULE.PLUGIN.TEAM);
const TEAM_PLUGIN_LOCAL_WRITE_BATCH_SIZE = 5;
const TEAM_PLUGIN_SOURCE_INSTALL_FAILED_KEY = 'plugin.team_source_install_failed';
const TEAM_PLUGIN_FINALIZE_FAILED_I18N_KEY = i18nT('app:team_plugin_finalize_failed');
const TEAM_PLUGIN_SOURCE_VERIFY_FAILED_I18N_KEY = i18nT('app:team_plugin_source_verify_failed');

const i18nStringCache = new Map<string, Promise<I18nStringType>>();

/** 按全部受支持语言加载静态 i18n 键并构造完整的多语言对象，避免服务端硬编码部分语言。 */
const resolveI18nStringFromKey = (i18nKey: `${'app'}:${string}`): Promise<I18nStringType> => {
  const cached = i18nStringCache.get(i18nKey);
  if (cached) return cached;

  const [namespace, key] = i18nKey.split(':') as ['app', string];
  const loading = Promise.all(
    LocaleList.map(async (locale: localeType) => {
      try {
        const mod = await generatedLoaders[locale][namespace]();
        const value = mod.default[key];
        return [locale, typeof value === 'string' && value.trim() ? value : undefined] as const;
      } catch {
        return [locale, undefined] as const;
      }
    })
  ).then((entries) => {
    const map = new Map(entries);
    const en = map.get('en') ?? key;
    const zhCN = map.get('zh-CN') ?? en;
    const result: I18nStringType = {
      en,
      'zh-CN': zhCN
    };
    for (const locale of ['zh-Hant', 'ko-KR', 'tr-TR', 'ar'] as const) {
      const value = map.get(locale);
      if (value) {
        result[locale] = value;
      }
    }
    return result;
  });

  i18nStringCache.set(i18nKey, loading);
  return loading;
};

const getDownloadUrlHash = (url?: string) =>
  url ? crypto.createHash('sha256').update(url).digest('hex') : undefined;

const formatLocalWriteFailureReason = async ({
  error,
  teamId,
  pluginId
}: {
  error: unknown;
  teamId: string;
  pluginId: string;
}): Promise<I18nStringType> => {
  if (error instanceof UserError) {
    const fallback = await resolveI18nStringFromKey(TEAM_PLUGIN_FINALIZE_FAILED_I18N_KEY);
    const message = error.displayMessage || error.message || fallback.en;
    return { en: message, 'zh-CN': message };
  }
  if (error === TEAM_PLUGIN_SOURCE_INSTALL_FAILED_KEY) {
    return resolveI18nStringFromKey(TEAM_PLUGIN_SOURCE_VERIFY_FAILED_I18N_KEY);
  }
  if (typeof error === 'string' && Object.hasOwn(ERROR_RESPONSE, error)) {
    const message = ERROR_RESPONSE[error].message;
    return { en: message, 'zh-CN': message };
  }

  logger.error('Failed to finalize team plugin installation', {
    teamId,
    pluginId,
    error
  });
  return resolveI18nStringFromKey(TEAM_PLUGIN_FINALIZE_FAILED_I18N_KEY);
};

const buildChunkUrlMap = (downloadUrls: string[]) => {
  const urlByRawPluginId = new Map<string, Set<string>>();

  for (const url of downloadUrls) {
    const toolIds = extractToolIdsFromBatchDownloadUrl(url);
    if (!toolIds) continue;

    for (const toolId of toolIds) {
      const rawPluginId = getRawPluginIdFromSystemToolId(toolId);
      const urls = urlByRawPluginId.get(rawPluginId) ?? new Set<string>();
      urls.add(url);
      urlByRawPluginId.set(rawPluginId, urls);
    }
  }

  return urlByRawPluginId;
};

const resolvePluginDownloadUrl = ({
  rawPluginId,
  index,
  downloadUrls,
  pluginsLength,
  chunkUrlByRawPluginId
}: {
  rawPluginId: string;
  index: number;
  downloadUrls: string[];
  pluginsLength: number;
  chunkUrlByRawPluginId: Map<string, Set<string>>;
}): string | undefined => {
  const matchedChunkUrls = chunkUrlByRawPluginId.get(rawPluginId);
  if (matchedChunkUrls?.size === 1) {
    return Array.from(matchedChunkUrls)[0];
  }
  if (downloadUrls.length === pluginsLength && !isZipDownloadUrl(downloadUrls[index])) {
    return downloadUrls[index];
  }
  if (downloadUrls.length === 1) {
    return downloadUrls[0];
  }
  return undefined;
};

async function handler(
  req: ApiRequestProps<InstallTeamPluginFromUrlBody>
): Promise<InstallTeamPluginFromUrlResponse> {
  assertTeamPluginInstallEnabled();

  const {
    body: { downloadUrls, plugins }
  } = parseApiInput({
    req,
    bodySchema: InstallTeamPluginFromUrlBodySchema
  });

  const { teamId, tmbId } = await authUserPer({
    req,
    authToken: true,
    per: TeamManagePermissionVal
  });
  const lang = req.headers ? getLocale(req) : undefined;

  const installResult = await pluginClient.installPlugins(downloadUrls, {
    source: getTeamPluginSource(teamId)
  });
  const rawResult = installResult as typeof installResult & {
    installed?: InstallPluginFromUrlInstalledItemType[];
  };
  const failed = installResult.failed ?? [];
  const hasInstalledList = Array.isArray(rawResult.installed);
  const installedByRawId = new Map<string, InstallPluginFromUrlInstalledItemType>();
  for (const item of rawResult.installed ?? []) {
    installedByRawId.set(getRawPluginIdFromSystemToolId(item.pluginId), item);
  }
  const chunkUrlByRawPluginId = buildChunkUrlMap(downloadUrls);

  type InstalledPluginEntry = {
    plugin: InstallTeamPluginFromUrlBody['plugins'][number];
    rawPluginId: string;
    installedItem?: InstallPluginFromUrlInstalledItemType;
    downloadUrl?: string;
  };
  const missingInstalledEntries: Array<{
    rawPluginId: string;
    downloadUrl?: string;
  }> = [];
  const installedPluginEntries: InstalledPluginEntry[] = (() => {
    // 1. 新版插件服务返回精确的 installed 标识列表，兼容单/多 .zip 合集包与普通 .pkg URL。
    if (hasInstalledList) {
      return plugins.flatMap((plugin, index) => {
        const rawPluginId = getRawPluginIdFromSystemToolId(plugin.pluginId);
        const downloadUrl = resolvePluginDownloadUrl({
          rawPluginId,
          index,
          downloadUrls,
          pluginsLength: plugins.length,
          chunkUrlByRawPluginId
        });
        const installedItem = installedByRawId.get(rawPluginId);
        if (!installedItem) {
          missingInstalledEntries.push({
            rawPluginId,
            downloadUrl
          });
          return [];
        }
        return [
          {
            plugin,
            rawPluginId,
            installedItem,
            downloadUrl
          }
        ];
      });
    }

    // 2. 兼容旧版插件服务（无 installed 列表）：URL 与插件等长时按下标匹配 failed。
    if (downloadUrls.length === plugins.length) {
      const failedUrlCount = failed.reduce((map, item) => {
        map.set(item.url, (map.get(item.url) ?? 0) + 1);
        return map;
      }, new Map<string, number>());
      return plugins.flatMap((plugin, index) => {
        const downloadUrl = downloadUrls[index];
        const failedCount = failedUrlCount.get(downloadUrl) ?? 0;
        const rawPluginId = getRawPluginIdFromSystemToolId(plugin.pluginId);
        if (failedCount === 0) {
          return [
            {
              plugin,
              rawPluginId,
              installedItem: undefined,
              downloadUrl: resolvePluginDownloadUrl({
                rawPluginId,
                index,
                downloadUrls,
                pluginsLength: plugins.length,
                chunkUrlByRawPluginId
              })
            }
          ];
        }

        failedUrlCount.set(downloadUrl, failedCount - 1);
        return [];
      });
    }

    // 3. 旧版服务安装 .zip 合集包且无 installed 列表时，仅在零失败下确认全部插件已安装。
    if (failed.length === 0) {
      return plugins.map((plugin, index) => {
        const rawPluginId = getRawPluginIdFromSystemToolId(plugin.pluginId);
        return {
          plugin,
          rawPluginId,
          installedItem: undefined,
          downloadUrl: resolvePluginDownloadUrl({
            rawPluginId,
            index,
            downloadUrls,
            pluginsLength: plugins.length,
            chunkUrlByRawPluginId
          })
        };
      });
    }
    return [];
  })();

  const writeResults = await batchRunSettled({
    arr: installedPluginEntries,
    batchSize: TEAM_PLUGIN_LOCAL_WRITE_BATCH_SIZE,
    fn: async ({ plugin, rawPluginId, installedItem, downloadUrl }) => {
      const resolvedVersion = installedItem?.version || plugin.version;
      const resolvedEtag = installedItem?.etag || plugin.etag;

      await assertTeamPluginSourceReady({
        teamId,
        tools: [{ pluginId: plugin.pluginId, version: resolvedVersion }]
      });

      await upsertTeamInstalledPluginPolicy({
        teamId,
        tmbId,
        pluginId: rawPluginId,
        version: resolvedVersion,
        etag: resolvedEtag,
        installSource: TeamPluginInstallSourceEnum.marketplace,
        confirmedPermissions: plugin.permission,
        packageSource: {
          marketplaceToolId: plugin.marketplaceToolId ?? plugin.pluginId,
          marketplaceSource: plugin.marketplaceSource,
          downloadUrlHash: getDownloadUrlHash(downloadUrl)
        }
      });

      return {
        rawPluginId,
        pluginId: installedItem?.pluginId ?? plugin.pluginId,
        version: resolvedVersion,
        etag: resolvedEtag
      };
    }
  });

  const committedEntries: Array<{
    rawPluginId: string;
    pluginId: string;
    version?: string;
    etag?: string;
  }> = [];
  const localWriteFailures: Array<{
    url: string;
    reason: I18nStringType;
  }> = [];

  for (let index = 0; index < writeResults.length; index += 1) {
    const result = writeResults[index];
    if (result.success) {
      committedEntries.push(result.data);
      continue;
    }

    const entry = installedPluginEntries[index];
    localWriteFailures.push({
      url: entry.downloadUrl ?? entry.rawPluginId,
      reason: await formatLocalWriteFailureReason({
        error: result.error,
        teamId,
        pluginId: entry.rawPluginId
      })
    });
  }

  if (committedEntries.length > 0) {
    // 仅记录服务端已确认的插件标识与版本，不采信客户端传入的 marketplaceSource 快照。
    await addAuditLogs(
      committedEntries.map((entry) => ({
        teamId,
        tmbId,
        event: AuditEventEnum.INSTALL_TEAM_PLUGIN,
        params: {
          pluginId: entry.rawPluginId,
          ...(entry.version ? { version: entry.version } : {})
        }
      }))
    );
  }

  const failedUrlSet = new Set(failed.map((item) => item.url));
  const missingInstalledFailures: Array<{
    url: string;
    reason: I18nStringType;
  }> = [];
  if (hasInstalledList && missingInstalledEntries.length > 0) {
    const missingReason = await resolveI18nStringFromKey(TEAM_PLUGIN_SOURCE_VERIFY_FAILED_I18N_KEY);
    for (const entry of missingInstalledEntries) {
      const targetUrl = entry.downloadUrl ?? entry.rawPluginId;
      if (failedUrlSet.has(targetUrl)) continue;
      failedUrlSet.add(targetUrl);
      missingInstalledFailures.push({
        url: targetUrl,
        reason: missingReason
      });
    }
  }

  const allFailed = [...failed, ...localWriteFailures, ...missingInstalledFailures];
  if (allFailed.length > 0) {
    // 全量失败时返回可读的 HTTP 500 业务异常；部分成功则与 admin 接口对齐，返回 200 + installed/failed 供前端展示明细。
    if (committedEntries.length === 0) {
      throw createPluginInstallFailureError({ failed: allFailed, lang });
    }
    return InstallTeamPluginFromUrlResponseSchema.parse({
      ...(hasInstalledList || localWriteFailures.length > 0
        ? {
            installed: committedEntries.map(({ pluginId, version, etag }) => ({
              pluginId,
              version,
              etag
            }))
          }
        : {}),
      failed: allFailed
    });
  }

  return TeamPkgEmptyResponseSchema.parse(undefined);
}

export default NextAPI(handler);
