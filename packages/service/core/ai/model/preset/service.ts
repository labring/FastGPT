import { successMarkerCache } from '@fastgpt/dal/redis/caches';
import {
  GetMarketplaceDownloadUrlResponseSchema,
  GetMarketplaceToolVersionsResponseSchema,
  type MarketplaceToolVersionType
} from '@fastgpt/global/openapi/core/plugin/marketplace/api';
import type {
  GetModelPresetStatusResponse,
  SyncModelPresetsResponse,
  UploadModelPresetsResponse
} from '@fastgpt/global/openapi/core/ai/model/preset';
import { AdminAuditEventEnum } from '@fastgpt/global/support/user/audit/constants';
import { ApiHttpError } from '../../../../common/http/apiError';
import { getLogger, LogCategories } from '../../../../common/logger';
import { buildSameOriginUrl } from '../../../../common/security/network';
import { serviceEnv } from '../../../../env';
import { writeSystemModelAudit, type ModelAuditActor } from '../audit';
import { refreshModelProvidersClusterCache } from '../provider/version';
import {
  getPluginModelPresetMeta,
  installPluginModelPresets,
  PluginModelPresetError,
  type ModelPresetUploadPayloadFile
} from './pluginClient';

export const MAX_MODEL_PRESET_UPLOAD_BYTES = 30 * 1024 * 1024;
export const MAX_SINGLE_MODEL_PRESET_PKG_BYTES = 5 * 1024 * 1024;
export const MODEL_PRESET_SYNC_TIMEOUT_MS = 15_000;
export const MODEL_PRESET_DOWNLOAD_CONCURRENCY = 4;

const REACHABILITY_TTL_MS = 2 * 60 * 60 * 1000;
const REACHABLE_MARKER = {
  scope: 'model-preset-marketplace',
  segments: ['reachable']
} as const;
const UNREACHABLE_MARKER = {
  scope: 'model-preset-marketplace',
  segments: ['unreachable']
} as const;

let localReachability: { reachable: boolean; updatedAt: number } | null = null;

const getPresetLogger = () => getLogger(LogCategories.MODULE.AI.CONFIG);

export const resetModelPresetRuntimeStateForTest = () => {
  localReachability = null;
};

const getLocalReachability = (): boolean | null => {
  if (!localReachability) return null;
  if (Date.now() - localReachability.updatedAt > REACHABILITY_TTL_MS) {
    localReachability = null;
    return null;
  }
  return localReachability.reachable;
};

const recordMarketplaceReachability = async (reachable: boolean): Promise<void> => {
  localReachability = { reachable, updatedAt: Date.now() };
  try {
    if (reachable) {
      await Promise.all([
        successMarkerCache.mark({ params: REACHABLE_MARKER, ttlMs: REACHABILITY_TTL_MS }),
        successMarkerCache.clear(UNREACHABLE_MARKER)
      ]);
    } else {
      await Promise.all([
        successMarkerCache.mark({ params: UNREACHABLE_MARKER, ttlMs: REACHABILITY_TTL_MS }),
        successMarkerCache.clear(REACHABLE_MARKER)
      ]);
    }
  } catch (error) {
    getPresetLogger()?.warn('Failed to persist model preset marketplace reachability state', {
      reachable,
      error
    });
  }
};

export const getMarketplaceReachability = async (): Promise<boolean | null> => {
  try {
    const [reachable, unreachable] = await Promise.all([
      successMarkerCache.has(REACHABLE_MARKER),
      successMarkerCache.has(UNREACHABLE_MARKER)
    ]);
    if (unreachable && !reachable) return false;
    if (reachable && !unreachable) return true;
  } catch (error) {
    getPresetLogger()?.warn('Failed to read model preset marketplace reachability state', {
      error
    });
  }
  return getLocalReachability();
};

export const isMarketplaceEnabledForPresets = ({
  disableMarketplace = false
}: {
  disableMarketplace?: boolean;
} = {}): boolean => {
  if (disableMarketplace) return false;
  return Boolean(serviceEnv.MARKETPLACE_URL?.trim());
};

const unwrapMarketplaceJson = (payload: unknown): unknown => {
  if (payload && typeof payload === 'object' && 'data' in payload) {
    const record = payload as { code?: unknown; message?: unknown; data: unknown };
    if (typeof record.code === 'number' && record.code !== 200) {
      throw new ApiHttpError(
        502,
        typeof record.message === 'string' && record.message
          ? record.message
          : `Marketplace returned code ${record.code}`
      );
    }
    return record.data;
  }
  return payload;
};

const assertHttpUrl = (rawUrl: string): URL => {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiHttpError(502, 'Invalid marketplace download URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ApiHttpError(502, `Unsupported download URL protocol: ${parsed.protocol}`);
  }
  return parsed;
};

const fetchMarketplaceModelPresetVersions = async ({
  marketplaceUrl,
  fetchImpl
}: {
  marketplaceUrl: string;
  fetchImpl: typeof globalThis.fetch;
}): Promise<MarketplaceToolVersionType[]> => {
  const url = buildSameOriginUrl('/api/tool/versions?type=model', marketplaceUrl);
  const response = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(MODEL_PRESET_SYNC_TIMEOUT_MS)
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiHttpError(
      502,
      `Failed to fetch marketplace model preset versions (${response.status})`
    );
  }

  const payload = await response.json();
  const data = unwrapMarketplaceJson(payload);
  return GetMarketplaceToolVersionsResponseSchema.parse(data);
};

const resolvePackageDownloadUrl = async ({
  item,
  marketplaceUrl,
  fetchImpl
}: {
  item: MarketplaceToolVersionType;
  marketplaceUrl: string;
  fetchImpl: typeof globalThis.fetch;
}): Promise<string> => {
  if (item.downloadUrl) {
    return item.downloadUrl;
  }

  const query = new URLSearchParams({
    toolId: item.toolId,
    version: item.version,
    type: 'model'
  });
  const url = buildSameOriginUrl(`/api/tool/getDownloadUrl?${query.toString()}`, marketplaceUrl);
  const response = await fetchImpl(url, {
    method: 'GET',
    signal: AbortSignal.timeout(MODEL_PRESET_SYNC_TIMEOUT_MS)
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiHttpError(
      502,
      `Failed to resolve download URL for ${item.toolId} (${response.status})`
    );
  }
  const payload = await response.json();
  return GetMarketplaceDownloadUrlResponseSchema.parse(unwrapMarketplaceJson(payload));
};

const readBoundedResponseBuffer = async ({
  response,
  maxBytes,
  label
}: {
  response: Response;
  maxBytes: number;
  label: string;
}): Promise<Buffer> => {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new ApiHttpError(502, `Downloaded model preset ${label} exceeds size limit`);
  }

  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new ApiHttpError(502, `Downloaded model preset ${label} exceeds size limit`);
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiHttpError(502, `Downloaded model preset ${label} exceeds size limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, total);
};

const mapWithConcurrency = async <T, R>({
  items,
  concurrency,
  worker
}: {
  items: T[];
  concurrency: number;
  worker: (item: T) => Promise<R>;
}): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, items.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await worker(items[index]);
      }
    })
  );

  return results;
};

const sanitizePkgFilename = (toolId: string): string => {
  const safe = toolId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return safe.endsWith('.pkg') ? safe : `${safe}.pkg`;
};

const hasAllowedPresetExtension = (filename: string): boolean => {
  const lower = filename.trim().toLowerCase();
  return lower.endsWith('.pkg') || lower.endsWith('.zip');
};

export const getModelPresetStatus = async ({
  marketplaceEnabled,
  fetchImpl = globalThis.fetch
}: {
  marketplaceEnabled: boolean;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<GetModelPresetStatusResponse> => {
  const [meta, marketplaceReachable] = await Promise.all([
    getPluginModelPresetMeta({ fetchImpl }),
    marketplaceEnabled ? getMarketplaceReachability() : Promise.resolve(null)
  ]);

  return {
    ...(meta.updatedAt ? { updatedAt: meta.updatedAt } : {}),
    modelCount: meta.modelCount,
    providerCount: meta.providerCount,
    marketplaceEnabled,
    marketplaceReachable
  };
};

export type SyncModelPresetsResult =
  | SyncModelPresetsResponse
  | {
      status: 'skipped' | 'failed';
      updatedProviders: string[];
    };

export const syncModelPresetsFromMarketplace = async ({
  trigger,
  marketplaceEnabled,
  audit,
  fetchImpl = globalThis.fetch
}: {
  trigger: 'cron' | 'manual';
  marketplaceEnabled: boolean;
  audit?: ModelAuditActor;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<SyncModelPresetsResult> => {
  const marketplaceUrl = serviceEnv.MARKETPLACE_URL?.trim();
  if (!marketplaceEnabled || !marketplaceUrl) {
    if (trigger === 'cron') {
      return { status: 'skipped', updatedProviders: [] };
    }
    throw new ApiHttpError(400, 'Marketplace is disabled or not configured');
  }

  let localMeta;
  let remoteVersions: MarketplaceToolVersionType[];
  try {
    [localMeta, remoteVersions] = await Promise.all([
      getPluginModelPresetMeta({ fetchImpl }),
      fetchMarketplaceModelPresetVersions({ marketplaceUrl, fetchImpl })
    ]);
  } catch (error) {
    // 只有非插件服务本身错误才将插件市场标记为不可达
    if (!(error instanceof PluginModelPresetError)) {
      await recordMarketplaceReachability(false);
    }
    if (trigger === 'cron') {
      getPresetLogger()?.warn('Scheduled model preset sync skipped due to upstream failure', {
        error
      });
      return { status: 'failed', updatedProviders: [] };
    }
    if (error instanceof ApiHttpError) throw error;
    throw new ApiHttpError(
      502,
      error instanceof Error ? error.message : 'Failed to reach marketplace'
    );
  }

  // 每个 pluginId 仅保留市场返回的首条最新版本记录
  const latestRemoteByToolId = new Map<string, MarketplaceToolVersionType>();
  for (const item of remoteVersions) {
    if (!latestRemoteByToolId.has(item.toolId)) {
      latestRemoteByToolId.set(item.toolId, item);
    }
  }

  const localEtagByPluginId = new Map(
    localMeta.providers.map((provider) => [provider.pluginId, provider.etag] as const)
  );

  const changedItems = Array.from(latestRemoteByToolId.values()).filter((item) => {
    const localEtag = localEtagByPluginId.get(item.toolId);
    if (!localEtag) return true;
    return !item.etag || localEtag !== item.etag;
  });

  if (changedItems.length === 0) {
    await recordMarketplaceReachability(true);
    return {
      status: 'not_modified',
      updatedProviders: [],
      modelCount: localMeta.modelCount,
      providerCount: localMeta.providerCount,
      ...(localMeta.updatedAt ? { updatedAt: localMeta.updatedAt } : {})
    };
  }

  let downloadedFiles: ModelPresetUploadPayloadFile[];
  try {
    downloadedFiles = await mapWithConcurrency({
      items: changedItems,
      concurrency: MODEL_PRESET_DOWNLOAD_CONCURRENCY,
      worker: async (item) => {
        const rawUrl = await resolvePackageDownloadUrl({ item, marketplaceUrl, fetchImpl });
        const targetUrl = assertHttpUrl(rawUrl);
        const response = await fetchImpl(targetUrl, {
          method: 'GET',
          signal: AbortSignal.timeout(MODEL_PRESET_SYNC_TIMEOUT_MS)
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new ApiHttpError(
            502,
            `Failed to download model preset ${item.toolId} (${response.status})`
          );
        }
        const buffer = await readBoundedResponseBuffer({
          response,
          maxBytes: MAX_SINGLE_MODEL_PRESET_PKG_BYTES,
          label: item.toolId
        });
        return {
          filename: sanitizePkgFilename(item.toolId),
          buffer,
          mimetype: 'application/octet-stream'
        };
      }
    });
  } catch (error) {
    await recordMarketplaceReachability(false);
    if (trigger === 'cron') {
      getPresetLogger()?.warn('Scheduled model preset download failed', { error });
      return { status: 'failed', updatedProviders: [] };
    }
    if (error instanceof ApiHttpError) throw error;
    throw new ApiHttpError(
      502,
      error instanceof Error ? error.message : 'Failed to download model preset package'
    );
  }

  const totalDownloadedBytes = downloadedFiles.reduce(
    (sum, item) => sum + item.buffer.byteLength,
    0
  );
  if (totalDownloadedBytes > MAX_MODEL_PRESET_UPLOAD_BYTES) {
    const sizeError = new ApiHttpError(
      502,
      'Downloaded model preset batch exceeds 30 MB safety limit'
    );
    if (trigger === 'cron') {
      getPresetLogger()?.warn(sizeError.message, { totalDownloadedBytes });
      return { status: 'failed', updatedProviders: [] };
    }
    throw sizeError;
  }

  let installed;
  try {
    installed = await installPluginModelPresets({
      files: downloadedFiles,
      source: 'marketplace',
      fetchImpl
    });
  } catch (error) {
    if (trigger === 'cron') {
      getPresetLogger()?.warn('Scheduled model preset install failed', { error });
      return { status: 'failed', updatedProviders: [] };
    }
    if (error instanceof PluginModelPresetError && error.statusCode >= 400 && error.statusCode < 500) {
      throw new ApiHttpError(400, error.message);
    }
    throw error;
  }

  await refreshModelProvidersClusterCache();
  await recordMarketplaceReachability(true);

  if (trigger === 'manual' && audit) {
    await writeSystemModelAudit({
      audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
      params: {
        source: 'marketplace',
        updatedProviders: installed.updatedProviders,
        modelCount: installed.meta.modelCount,
        providerCount: installed.meta.providerCount
      }
    });
  }

  return {
    status: 'updated',
    updatedProviders: installed.updatedProviders,
    modelCount: installed.meta.modelCount,
    providerCount: installed.meta.providerCount,
    ...(installed.meta.updatedAt ? { updatedAt: installed.meta.updatedAt } : {})
  };
};

export const uploadModelPresetPackages = async ({
  files,
  audit,
  fetchImpl = globalThis.fetch
}: {
  files: ModelPresetUploadPayloadFile[];
  audit?: ModelAuditActor;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<UploadModelPresetsResponse> => {
  if (files.length === 0) {
    throw new ApiHttpError(400, 'Please upload at least one .zip or .pkg model preset file');
  }

  let totalBytes = 0;
  for (const file of files) {
    if (!hasAllowedPresetExtension(file.filename)) {
      throw new ApiHttpError(400, `Unsupported preset file type: ${file.filename}`);
    }
    totalBytes += file.buffer.byteLength;
    if (totalBytes > MAX_MODEL_PRESET_UPLOAD_BYTES) {
      throw new ApiHttpError(400, 'Uploaded model preset files exceed 30 MB limit');
    }
  }

  let installed;
  try {
    installed = await installPluginModelPresets({
      files,
      source: 'upload',
      fetchImpl
    });
  } catch (error) {
    if (error instanceof PluginModelPresetError && error.statusCode >= 400 && error.statusCode < 500) {
      throw new ApiHttpError(400, error.message);
    }
    throw error;
  }

  await refreshModelProvidersClusterCache();

  if (audit) {
    await writeSystemModelAudit({
      audit,
      event: AdminAuditEventEnum.ADMIN_UPDATE_MODEL_PRESETS,
      params: {
        source: 'upload',
        updatedProviders: installed.updatedProviders,
        modelCount: installed.meta.modelCount,
        providerCount: installed.meta.providerCount
      }
    });
  }

  return {
    updatedProviders: installed.updatedProviders,
    modelCount: installed.meta.modelCount,
    providerCount: installed.meta.providerCount,
    ...(installed.meta.updatedAt ? { updatedAt: installed.meta.updatedAt } : {})
  };
};
