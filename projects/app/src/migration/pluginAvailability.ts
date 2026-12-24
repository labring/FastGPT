import z from 'zod';
import {
  type SystemMigrationPluginAvailabilityResponse,
  type SystemMigrationPluginCategorySummary
} from '@fastgpt/global/migration/schema';
import {
  GetMarketplaceToolVersionsResponseSchema,
  MARKETPLACE_PLUGIN_VERSION_HEADER
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { getTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { PluginEnginesType } from '@fastgpt/global/sdk/fastgpt-plugin';
import { buildSameOriginUrl } from '@fastgpt/service/common/security/network';
import { SystemToolRepo } from '@fastgpt/service/core/app/tool/systemTool/systemTool.repo';
import { getAdminModerationPluginList } from '@fastgpt/service/core/plugin/moderation/service';
import { teamInstalledPluginService } from '@fastgpt/service/core/plugin/teamInstalledPlugin/service';
import { serviceEnv } from '@fastgpt/service/env';
import { pluginClient } from '@fastgpt/service/thirdProvider/fastgptPlugin';
import {
  getPluginServerVersion,
  isInstalledPluginCompatible
} from '@fastgpt/service/thirdProvider/fastgptPlugin/version';
import { appEnv } from '@/env';

const MARKETPLACE_PROBE_TIMEOUT_MS = 3_000;
const TEAM_SOURCE_BATCH_SIZE = 50;

const MarketplaceApiEnvelopeSchema = z.object({
  code: z.number(),
  data: z.unknown().optional()
});

type InstalledAvailabilityRecord = {
  pluginId: string;
  version?: string;
  etag?: string;
  compatible: boolean;
};

type MarketplaceVersionEntry = {
  toolId: string;
  version: string;
  etag?: string;
};

export type PluginAvailabilityDeps = {
  getServerVersion?: () => Promise<string | undefined>;
  listSystemTools?: () => Promise<InstalledAvailabilityRecord[]>;
  listTeamTools?: (serverVersion?: string) => Promise<InstalledAvailabilityRecord[]>;
  listModerationPlugins?: () => Promise<InstalledAvailabilityRecord[]>;
  fetchMarketplaceVersions?: (params: {
    type: 'tool' | 'moderation';
    serverVersion?: string;
  }) => Promise<MarketplaceVersionEntry[] | null>;
};

const summarizeCategory = ({
  items,
  marketplaceVersions
}: {
  items: readonly InstalledAvailabilityRecord[];
  marketplaceVersions: ReadonlyMap<string, MarketplaceVersionEntry> | null;
}): SystemMigrationPluginCategorySummary => {
  let available = 0;
  let incompatible = 0;
  let updatable = 0;

  for (const item of items) {
    if (item.compatible) {
      available += 1;
    } else {
      incompatible += 1;
    }

    if (!marketplaceVersions) continue;
    const market = marketplaceVersions.get(item.pluginId);
    if (!market) continue;

    // 市场返回的已是当前 serverVersion 下的最高兼容版本：
    // 版本不同（含降级后可切换回兼容旧版）或同版 ETag 变化均视为可更新/可切换处理。
    const hasDifferentVersion = Boolean(item.version && market.version && item.version !== market.version);
    const hasDifferentEtag = Boolean(
      item.version === market.version && item.etag && market.etag && item.etag !== market.etag
    );
    if (hasDifferentVersion || hasDifferentEtag) {
      updatable += 1;
    }
  }

  return {
    total: items.length,
    available,
    incompatible,
    updatable
  };
};

const defaultFetchMarketplaceVersions = async ({
  type,
  serverVersion
}: {
  type: 'tool' | 'moderation';
  serverVersion?: string;
}): Promise<MarketplaceVersionEntry[] | null> => {
  if (appEnv.DISABLE_MARKETPLACE) {
    return null;
  }

  const marketplaceUrl = serviceEnv.MARKETPLACE_URL?.trim();
  if (!marketplaceUrl) {
    return null;
  }

  try {
    const targetUrl = buildSameOriginUrl(`/api/tool/versions?type=${type}`, marketplaceUrl);
    const headers: Record<string, string> = {};
    if (serverVersion) {
      headers[MARKETPLACE_PLUGIN_VERSION_HEADER] = serverVersion;
    }

    const response = await fetch(targetUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(MARKETPLACE_PROBE_TIMEOUT_MS)
    });
    if (!response.ok) return null;

    const rawJson: unknown = await response.json().catch(() => null);
    const envelope = MarketplaceApiEnvelopeSchema.safeParse(rawJson);
    if (!envelope.success || envelope.data.code >= 400) return null;

    const parsed = GetMarketplaceToolVersionsResponseSchema.safeParse(envelope.data.data);
    if (!parsed.success) return null;

    return parsed.data.flatMap((entry) =>
      entry.toolId && entry.version
        ? [
            {
              toolId: entry.toolId,
              version: entry.version,
              etag: entry.etag
            }
          ]
        : []
    );
  } catch {
    return null;
  }
};

const defaultListSystemTools = async (): Promise<InstalledAvailabilityRecord[]> => {
  const tools = await SystemToolRepo.getInstance().getSystemToolList({
    sources: ['system'],
    includeDisabled: false
  });

  return tools
    .filter((tool) => tool.status !== PluginStatusEnum.Offline)
    .map((tool) => ({
      pluginId: SystemToolCodec.getPluginIdFromDB(tool.id),
      version: tool.version,
      etag: tool.etag,
      compatible: tool.compatible !== false
    }));
};

const defaultListTeamTools = async (
  serverVersion?: string
): Promise<InstalledAvailabilityRecord[]> => {
  const installedPolicies = await teamInstalledPluginService.listAllInstalled();
  if (installedPolicies.length === 0) return [];

  const uniqueSources = Array.from(
    new Set(installedPolicies.map((policy) => getTeamPluginSource(policy.teamId)))
  );
  const toolMetadataMap = new Map<
    string,
    { version?: string; etag?: string; engines?: PluginEnginesType }
  >();

  for (let idx = 0; idx < uniqueSources.length; idx += TEAM_SOURCE_BATCH_SIZE) {
    const batchSources = uniqueSources.slice(idx, idx + TEAM_SOURCE_BATCH_SIZE);
    const batchTools = await pluginClient.listTools({ sources: batchSources }).catch(() => []);
    for (const tool of batchTools) {
      toolMetadataMap.set(`${tool.source}::${tool.pluginId}`, {
        version: tool.version,
        etag: tool.etag,
        engines: tool.engines
      });
    }
  }

  return installedPolicies.map((policy) => {
    const source = getTeamPluginSource(policy.teamId);
    const meta = toolMetadataMap.get(`${source}::${policy.pluginId}`);
    return {
      pluginId: policy.pluginId,
      version: meta?.version ?? policy.version,
      etag: meta?.etag ?? policy.etag,
      compatible: isInstalledPluginCompatible({
        engines: meta?.engines,
        serverVersion
      })
    };
  });
};

const defaultListModerationPlugins = async (): Promise<InstalledAvailabilityRecord[]> => {
  const plugins = await getAdminModerationPluginList({ includeDeleted: false });
  return plugins
    .filter((plugin) => !plugin.deleted)
    .map((plugin) => ({
      pluginId: plugin.pluginId,
      version: plugin.version,
      etag: plugin.etag,
      compatible: plugin.compatible !== false
    }));
};

/**
 * 汇总当前已安装的系统工具、团队工具与内容审查插件可用性状态，并探测 Marketplace 连通性与可更新数量。
 */
export const getSystemMigrationPluginAvailability = async (
  deps: PluginAvailabilityDeps = {}
): Promise<SystemMigrationPluginAvailabilityResponse> => {
  const resolveServerVersion = deps.getServerVersion ?? getPluginServerVersion;
  const listSystemTools = deps.listSystemTools ?? defaultListSystemTools;
  const listTeamTools = deps.listTeamTools ?? defaultListTeamTools;
  const listModerationPlugins = deps.listModerationPlugins ?? defaultListModerationPlugins;
  const fetchMarketplaceVersions = deps.fetchMarketplaceVersions ?? defaultFetchMarketplaceVersions;

  const serverVersion = await resolveServerVersion();

  const [systemItems, teamItems, moderationItems, marketToolVersions, marketModerationVersions] =
    await Promise.all([
      listSystemTools().catch(() => [] as InstalledAvailabilityRecord[]),
      listTeamTools(serverVersion).catch(() => [] as InstalledAvailabilityRecord[]),
      listModerationPlugins().catch(() => [] as InstalledAvailabilityRecord[]),
      fetchMarketplaceVersions({ type: 'tool', serverVersion }),
      fetchMarketplaceVersions({ type: 'moderation', serverVersion })
    ]);

  const marketplaceConnected = marketToolVersions !== null || marketModerationVersions !== null;
  const toolVersionMap = marketToolVersions
    ? new Map(marketToolVersions.map((item) => [item.toolId, item]))
    : null;
  const moderationVersionMap = marketModerationVersions
    ? new Map(marketModerationVersions.map((item) => [item.toolId, item]))
    : null;

  return {
    ...(serverVersion ? { serverVersion } : {}),
    marketplaceConnected,
    systemTools: summarizeCategory({
      items: systemItems,
      marketplaceVersions: toolVersionMap
    }),
    teamTools: summarizeCategory({
      items: teamItems,
      marketplaceVersions: toolVersionMap
    }),
    moderation: summarizeCategory({
      items: moderationItems,
      marketplaceVersions: moderationVersionMap
    })
  };
};
