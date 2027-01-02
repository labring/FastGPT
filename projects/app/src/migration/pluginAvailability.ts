import z from 'zod';
import {
  type SystemMigrationPluginAvailabilityResponse,
  type SystemMigrationPluginCategoryStatus,
  type SystemMigrationPluginCategorySummary
} from '@fastgpt/global/migration/schema';
import {
  GetMarketplaceToolVersionsResponseSchema,
  MARKETPLACE_PLUGIN_VERSION_HEADER
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';
import { hasMarketplaceToolUpdate } from '@fastgpt/global/core/plugin/utils';
import { SystemToolCodec } from '@fastgpt/global/core/app/tool/systemTool/codec';
import { getTeamPluginSource } from '@fastgpt/global/core/app/tool/utils';
import type { PluginEnginesType } from '@fastgpt/global/sdk/fastgpt-plugin';
import type { TeamInstalledPluginAvailabilityDTO } from '@fastgpt/dal/db/repos/teamInstalledPlugin/repo.type';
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
const TEAM_POLICY_PAGE_SIZE = 100;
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
  unknown?: boolean;
};

type MarketplaceVersionEntry = {
  toolId: string;
  version: string;
  etag?: string;
};

type CategoryAccumulator = {
  total: number;
  available: number;
  incompatible: number;
  updatable: number;
  unknown: number;
  hasFailure: boolean;
};

export type PluginAvailabilityDeps = {
  getServerVersion?: () => Promise<string | undefined>;
  listSystemTools?: () => Promise<InstalledAvailabilityRecord[]>;
  listTeamToolPage?: (params?: {
    afterId?: string;
    limit?: number;
  }) => Promise<{
    items: TeamInstalledPluginAvailabilityDTO[];
    nextCursor?: string;
  }>;
  listPluginToolsBySources?: (sources: string[]) => Promise<
    Array<{
      source?: string;
      pluginId: string;
      version?: string;
      etag?: string;
      engines?: PluginEnginesType;
    }>
  >;
  listModerationPlugins?: () => Promise<InstalledAvailabilityRecord[]>;
  fetchMarketplaceVersions?: (params: {
    type: 'tool' | 'moderation';
    serverVersion?: string;
  }) => Promise<MarketplaceVersionEntry[] | null>;
};

const createCategoryAccumulator = (): CategoryAccumulator => ({
  total: 0,
  available: 0,
  incompatible: 0,
  updatable: 0,
  unknown: 0,
  hasFailure: false
});

const accumulateAvailabilityRecord = ({
  acc,
  item,
  marketplaceVersions
}: {
  acc: CategoryAccumulator;
  item: InstalledAvailabilityRecord;
  marketplaceVersions: ReadonlyMap<string, MarketplaceVersionEntry> | null;
}) => {
  acc.total += 1;

  if (item.unknown) {
    acc.unknown += 1;
    acc.hasFailure = true;
    return;
  }

  if (item.compatible) {
    acc.available += 1;
  } else {
    acc.incompatible += 1;
  }

  if (!marketplaceVersions) return;
  const market = marketplaceVersions.get(item.pluginId);
  if (!market) return;

  if (
    hasMarketplaceToolUpdate({
      installedVersion: item.version,
      installedEtag: item.etag,
      installedCompatible: item.compatible,
      marketplaceVersion: market.version,
      marketplaceEtag: market.etag
    })
  ) {
    acc.updatable += 1;
  }
};

const finalizeCategorySummary = ({
  acc,
  marketplaceConnected,
  fatalError = false
}: {
  acc: CategoryAccumulator;
  marketplaceConnected: boolean;
  fatalError?: boolean;
}): SystemMigrationPluginCategorySummary => {
  const status: SystemMigrationPluginCategoryStatus = fatalError
    ? 'error'
    : acc.hasFailure || acc.unknown > 0
      ? acc.total > 0 && acc.unknown === acc.total
        ? 'error'
        : 'partial'
      : 'ok';

  return {
    total: acc.total,
    available: acc.available,
    incompatible: acc.incompatible,
    updatable: acc.updatable,
    unknown: acc.unknown,
    status,
    marketplaceConnected
  };
};

const summarizeCategory = ({
  items,
  marketplaceVersions
}: {
  items: readonly InstalledAvailabilityRecord[];
  marketplaceVersions: ReadonlyMap<string, MarketplaceVersionEntry> | null;
}): SystemMigrationPluginCategorySummary => {
  const acc = createCategoryAccumulator();
  for (const item of items) {
    accumulateAvailabilityRecord({ acc, item, marketplaceVersions });
  }
  return finalizeCategorySummary({
    acc,
    marketplaceConnected: marketplaceVersions !== null
  });
};

const createErrorCategorySummary = (
  marketplaceConnected: boolean
): SystemMigrationPluginCategorySummary => ({
  total: 0,
  available: 0,
  incompatible: 0,
  updatable: 0,
  unknown: 0,
  status: 'error',
  marketplaceConnected
});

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
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }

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

const summarizeTeamToolsByPages = async ({
  serverVersion,
  marketplaceVersions,
  listTeamToolPage,
  listPluginToolsBySources
}: {
  serverVersion?: string;
  marketplaceVersions: ReadonlyMap<string, MarketplaceVersionEntry> | null;
  listTeamToolPage: NonNullable<PluginAvailabilityDeps['listTeamToolPage']>;
  listPluginToolsBySources: NonNullable<PluginAvailabilityDeps['listPluginToolsBySources']>;
}): Promise<SystemMigrationPluginCategorySummary> => {
  const acc = createCategoryAccumulator();
  let afterId: string | undefined;

  while (true) {
    const page = await listTeamToolPage({
      afterId,
      limit: TEAM_POLICY_PAGE_SIZE
    });

    if (page.items.length > 0) {
      const uniqueSources = Array.from(
        new Set(page.items.map((policy) => getTeamPluginSource(policy.teamId)))
      );
      const toolMetadataMap = new Map<
        string,
        { version?: string; etag?: string; engines?: PluginEnginesType }
      >();
      const failedSources = new Set<string>();

      for (let idx = 0; idx < uniqueSources.length; idx += TEAM_SOURCE_BATCH_SIZE) {
        const batchSources = uniqueSources.slice(idx, idx + TEAM_SOURCE_BATCH_SIZE);
        try {
          const batchTools = await listPluginToolsBySources(batchSources);
          for (const tool of batchTools) {
            if (!tool.source) continue;
            toolMetadataMap.set(`${tool.source}::${tool.pluginId}`, {
              version: tool.version,
              etag: tool.etag,
              engines: tool.engines
            });
          }
        } catch {
          for (const source of batchSources) {
            failedSources.add(source);
          }
        }
      }

      for (const policy of page.items) {
        const source = getTeamPluginSource(policy.teamId);
        if (failedSources.has(source)) {
          accumulateAvailabilityRecord({
            acc,
            item: {
              pluginId: policy.pluginId,
              version: policy.version,
              etag: policy.etag,
              compatible: false,
              unknown: true
            },
            marketplaceVersions
          });
          continue;
        }

        const meta = toolMetadataMap.get(`${source}::${policy.pluginId}`);
        if (!meta) {
          // 读取成功但运行态查无该插件元数据，与「成功读到且 engines 缺省的旧包」区分，归入未知状态而非误判可用。
          accumulateAvailabilityRecord({
            acc,
            item: {
              pluginId: policy.pluginId,
              version: policy.version,
              etag: policy.etag,
              compatible: false,
              unknown: true
            },
            marketplaceVersions
          });
          continue;
        }

        accumulateAvailabilityRecord({
          acc,
          item: {
            pluginId: policy.pluginId,
            version: meta.version ?? policy.version,
            etag: meta.etag ?? policy.etag,
            compatible: isInstalledPluginCompatible({
              engines: meta.engines,
              serverVersion
            })
          },
          marketplaceVersions
        });
      }
    }

    if (!page.nextCursor) {
      break;
    }
    afterId = page.nextCursor;
  }

  return finalizeCategorySummary({
    acc,
    marketplaceConnected: marketplaceVersions !== null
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
 * 按分类保留读取失败与未知状态，避免将查询失败误判为空数据或全部可用。
 */
export const getSystemMigrationPluginAvailability = async (
  deps: PluginAvailabilityDeps = {}
): Promise<SystemMigrationPluginAvailabilityResponse> => {
  const resolveServerVersion = deps.getServerVersion ?? getPluginServerVersion;
  const listSystemTools = deps.listSystemTools ?? defaultListSystemTools;
  const listModerationPlugins = deps.listModerationPlugins ?? defaultListModerationPlugins;
  const fetchMarketplaceVersions = deps.fetchMarketplaceVersions ?? defaultFetchMarketplaceVersions;
  const listTeamToolPage =
    deps.listTeamToolPage ?? ((params) => teamInstalledPluginService.listInstalledPage(params));
  const listPluginToolsBySources =
    deps.listPluginToolsBySources ?? ((sources) => pluginClient.listTools({ sources }));

  const serverVersion = await resolveServerVersion();

  const [marketToolVersions, marketModerationVersions] = await Promise.all([
    fetchMarketplaceVersions({ type: 'tool', serverVersion }),
    fetchMarketplaceVersions({ type: 'moderation', serverVersion })
  ]);

  const toolMarketplaceConnected = marketToolVersions !== null;
  const moderationMarketplaceConnected = marketModerationVersions !== null;
  const marketplaceConnected = toolMarketplaceConnected && moderationMarketplaceConnected;

  const toolVersionMap = marketToolVersions
    ? new Map(marketToolVersions.map((item) => [item.toolId, item]))
    : null;
  const moderationVersionMap = marketModerationVersions
    ? new Map(marketModerationVersions.map((item) => [item.toolId, item]))
    : null;

  const [systemTools, teamTools, moderation] = await Promise.all([
    listSystemTools()
      .then((items) =>
        summarizeCategory({
          items,
          marketplaceVersions: toolVersionMap
        })
      )
      .catch(() => createErrorCategorySummary(toolMarketplaceConnected)),
    summarizeTeamToolsByPages({
      serverVersion,
      marketplaceVersions: toolVersionMap,
      listTeamToolPage,
      listPluginToolsBySources
    }).catch(() => createErrorCategorySummary(toolMarketplaceConnected)),
    listModerationPlugins()
      .then((items) =>
        summarizeCategory({
          items,
          marketplaceVersions: moderationVersionMap
        })
      )
      .catch(() => createErrorCategorySummary(moderationMarketplaceConnected))
  ]);

  return {
    ...(serverVersion ? { serverVersion } : {}),
    marketplaceConnected,
    systemTools,
    teamTools,
    moderation
  };
};
