import { createHash } from 'node:crypto';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { createZipBuffer } from '@fastgpt/service/common/file/zip';
import type { MarketplaceToolIndexSchemaType } from '../mongo/models/tool';
import { compareVersions, pluginRepo } from '../plugin/repo';
import { downloadBufferFromS3, getPkgObjectKey } from '../s3';

const DOWNLOAD_CONCURRENCY = 6;

export type AggregatedModelPresetZip = {
  etag: string;
  buffer: Buffer;
  providerCount: number;
  pluginIds: string[];
};

type CachedModelPresetZip = AggregatedModelPresetZip;

declare global {
  var marketplaceModelPresetZipCache: CachedModelPresetZip | undefined;
}

export const invalidateModelPresetZipCache = () => {
  global.marketplaceModelPresetZipCache = undefined;
};

const selectLatestIndexes = (
  indexes: MarketplaceToolIndexSchemaType[]
): MarketplaceToolIndexSchemaType[] => {
  const latestByPluginId = new Map<string, MarketplaceToolIndexSchemaType>();

  for (const index of indexes) {
    const existing = latestByPluginId.get(index.pluginId);
    if (!existing || compareVersions(index.version, existing.version) > 0) {
      latestByPluginId.set(index.pluginId, index);
    }
  }

  return Array.from(latestByPluginId.values()).sort((a, b) => a.pluginId.localeCompare(b.pluginId));
};

export const computeModelPresetAggregateEtag = (
  indexes: readonly Pick<MarketplaceToolIndexSchemaType, 'pluginId' | 'version' | 'etag'>[]
): string => {
  const hash = createHash('md5');
  const sorted = [...indexes].sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  for (const item of sorted) {
    hash.update(`${item.pluginId}@${item.version}@${item.etag}\n`);
  }
  return hash.digest('hex').slice(0, 16);
};

export const getLatestModelPresetZipMeta = async (): Promise<{
  etag: string;
  indexes: MarketplaceToolIndexSchemaType[];
} | null> => {
  const allIndexes = await pluginRepo.listToolIndexes({ type: 'model' });
  const latestIndexes = selectLatestIndexes(allIndexes);
  if (latestIndexes.length === 0) {
    return null;
  }

  return {
    etag: computeModelPresetAggregateEtag(latestIndexes),
    indexes: latestIndexes
  };
};

export const buildOrGetAggregatedModelPresetZip = async (prefetchedMeta?: {
  etag: string;
  indexes: MarketplaceToolIndexSchemaType[];
}): Promise<AggregatedModelPresetZip | null> => {
  const meta = prefetchedMeta ?? (await getLatestModelPresetZipMeta());
  if (!meta) {
    return null;
  }

  const cached = global.marketplaceModelPresetZipCache;
  if (cached && cached.etag === meta.etag) {
    return cached;
  }

  const entries = await batchRun({
    arr: meta.indexes,
    batchSize: DOWNLOAD_CONCURRENCY,
    fn: async (index) => {
      const buffer = await downloadBufferFromS3(getPkgObjectKey(index));
      return {
        name: `${index.pluginId}.pkg`,
        content: buffer
      };
    }
  });

  const zipBuffer = await createZipBuffer(entries, { compression: 'STORE' });
  const result: AggregatedModelPresetZip = {
    etag: meta.etag,
    buffer: zipBuffer,
    providerCount: meta.indexes.length,
    pluginIds: meta.indexes.map((item) => item.pluginId)
  };

  global.marketplaceModelPresetZipCache = result;
  return result;
};
