import type { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import type { MarketplacePluginType } from '@fastgpt/global/core/plugin/marketplace/type';
import { getToolList } from './data';
import { getPkgFallbackObjectKey } from '../s3';

export type MarketplaceArchiveEntry = {
  toolId: string;
  type: MarketplacePluginType;
  objectKey: string;
  entryName: string;
};

/**
 * 批量下载请求中包含未在插件市场找到的工具 ID 时抛出的 404 错误。
 */
export class MarketplaceToolsNotFoundError extends Error {
  readonly status = 404;

  constructor(missingToolIds: string[]) {
    super(`Marketplace tools not found: ${missingToolIds.join(', ')}`);
    this.name = 'MarketplaceToolsNotFoundError';
  }
}

const sanitizePkgBaseName = (rawName: string | undefined, fallbackId: string): string => {
  const candidate = (rawName || fallbackId).split(/[\\/]/).filter(Boolean).pop() ?? fallbackId;
  const withoutExt = candidate.replace(/\.pkg$/i, '');
  const sanitized = withoutExt
    .replace(/[^A-Za-z0-9._@-]/g, '_')
    .replace(/^[._]+|[._]+$/g, '')
    .slice(0, 120);

  return sanitized || 'plugin';
};

const createUniquePkgEntryName = ({
  rawName,
  fallbackId,
  usedNames
}: {
  rawName: string | undefined;
  fallbackId: string;
  usedNames: Set<string>;
}): string => {
  const baseName = sanitizePkgBaseName(rawName, fallbackId);
  let candidate = `${baseName}.pkg`;
  let suffix = 2;

  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${baseName}-${suffix}.pkg`;
    suffix += 1;
  }

  usedNames.add(candidate.toLowerCase());
  return candidate;
};

/**
 * 解析批量下载请求对应的插件包对象键与 ZIP 内安全文件名。
 * - 按传入顺序去重 toolId，任意缺失时直接抛出 404，避免生成残缺合集包；
 * - 按实际 S3 objectKey 去重（如同时选中父工具集与子工具时只打包一次）；
 * - 确保归档内所有条目均为平铺的 `.pkg` 文件，满足 fastgpt-plugin 解压校验。
 */
export const resolveBatchDownloadEntries = async ({
  toolIds,
  type
}: {
  toolIds: string[];
  type?: MarketplacePluginType;
}): Promise<MarketplaceArchiveEntry[]> => {
  const uniqueToolIds = Array.from(new Set(toolIds));
  if (uniqueToolIds.length === 0) {
    throw new MarketplaceToolsNotFoundError([]);
  }

  const toolList = await (type ? getToolList({ type }) : getToolList());
  const toolMap = new Map(toolList.map((item) => [item.toolId, item]));
  const missingToolIds: string[] = [];
  const seenObjectKeys = new Set<string>();
  const usedEntryNames = new Set<string>();
  const entries: MarketplaceArchiveEntry[] = [];

  for (const toolId of uniqueToolIds) {
    const tool = toolMap.get(toolId);
    if (!tool) {
      missingToolIds.push(toolId);
      continue;
    }

    const objectKey = tool.downloadObjectKey || getPkgFallbackObjectKey(tool.toolId);
    if (seenObjectKeys.has(objectKey)) {
      continue;
    }
    seenObjectKeys.add(objectKey);

    entries.push({
      toolId: tool.toolId,
      type: tool.type ?? type ?? 'tool',
      objectKey,
      entryName: createUniquePkgEntryName({
        rawName: tool.filename,
        fallbackId: tool.parentId || tool.toolId,
        usedNames: usedEntryNames
      })
    });
  }

  if (missingToolIds.length > 0 || entries.length === 0) {
    throw new MarketplaceToolsNotFoundError(missingToolIds);
  }

  return entries;
};

const getAbortReason = (signal: AbortSignal) =>
  signal.reason instanceof Error ? signal.reason : new Error('Marketplace archive aborted');

/**
 * 将多个 `.pkg` 文件流按无压缩（STORE）方式顺序写入 ZIP 输出流。
 * 严格等待前一个 S3 Readable 消费完成后再打开下一个，确保 HTTP 背压传导至对象存储且内存有界。
 */
export const writeMarketplacePluginsZip = async ({
  destination,
  entries,
  signal,
  openEntryStream,
  prefetchedFirstStream
}: {
  destination: Writable;
  entries: MarketplaceArchiveEntry[];
  signal: AbortSignal;
  openEntryStream: (objectKey: string, signal: AbortSignal) => Promise<Readable>;
  prefetchedFirstStream?: Readable;
}): Promise<void> => {
  const archive = new ZipArchive({ store: true });
  let currentStream: Readable | undefined;
  let unusedPrefetchedStream = prefetchedFirstStream;
  let stopped = false;
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => {
    rejectFailure = reject;
  });
  void failure.catch(() => undefined);

  // 取消或任一流失败时立即销毁当前读取流与归档器，防止后台继续拉取 S3 对象。
  const fail = (error: unknown) => {
    if (stopped) return;
    stopped = true;
    rejectFailure(error);
    unusedPrefetchedStream?.destroy();
    unusedPrefetchedStream = undefined;
    currentStream?.destroy();
    archive.unpipe(destination);
    archive.destroy();
  };

  const onAbort = () => fail(getAbortReason(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  archive.on('error', fail);
  archive.on('warning', fail);

  const destinationFinished = finished(destination, { cleanup: true, readable: false });
  void destinationFinished.catch(fail);

  try {
    if (signal.aborted) throw getAbortReason(signal);
    archive.pipe(destination);

    for (let index = 0; index < entries.length; index += 1) {
      if (signal.aborted) throw getAbortReason(signal);
      const entry = entries[index];

      if (index === 0 && unusedPrefetchedStream) {
        currentStream = unusedPrefetchedStream;
        unusedPrefetchedStream = undefined;
      } else {
        currentStream = await Promise.race([
          openEntryStream(entry.objectKey, signal).then((stream) => {
            currentStream = stream;
            if (stopped || signal.aborted) {
              stream.destroy();
            }
            return stream;
          }),
          failure
        ]);
      }

      if (signal.aborted) throw getAbortReason(signal);

      const sourceFinished = finished(currentStream, { cleanup: true });
      void sourceFinished.catch(fail);
      archive.append(currentStream, { name: entry.entryName, store: true });
      await Promise.race([sourceFinished, failure]);
      currentStream = undefined;
    }

    const finalized = archive.finalize();
    void finalized.catch(fail);
    await Promise.race([finalized, failure]);
    await Promise.race([destinationFinished, failure]);
  } catch (error) {
    fail(error);
    throw error;
  } finally {
    signal.removeEventListener('abort', onAbort);
    archive.off('error', fail);
    archive.off('warning', fail);
  }
};
