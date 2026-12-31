import type { NextApiRequest, NextApiResponse } from 'next';
import { increaseDownloadCount } from '@/service/downloadCount';
import { getLogger, LogCategories } from '@/service/logger';
import {
  buildOrGetAggregatedModelPresetZip,
  getLatestModelPresetZipMeta
} from '@/service/modelPreset/zip';

const logger = getLogger(LogCategories.MODULE.API);

const MODEL_PRESETS_ZIP_FILENAME = 'fastgpt-model-presets.zip';

const isIfNoneMatchHit = (headerValue: string | string[] | undefined, etag: string): boolean => {
  if (!headerValue) return false;
  const raw = Array.isArray(headerValue) ? headerValue.join(',') : headerValue;
  return raw
    .split(',')
    .map((item) => item.trim().replace(/^W\//, '').replace(/^"|"$/g, ''))
    .some((candidate) => candidate === '*' || candidate === etag);
};

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  res.setHeader('Access-Control-Expose-Headers', 'ETag, Content-Disposition');

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).json({ code: 405, message: 'Method not allowed' });
    return;
  }

  try {
    const meta = await getLatestModelPresetZipMeta();
    if (!meta) {
      res.status(404).json({ code: 404, message: 'No model presets available' });
      return;
    }

    const quotedEtag = `"${meta.etag}"`;
    res.setHeader('ETag', quotedEtag);
    res.setHeader('Cache-Control', 'public, max-age=60');

    if (isIfNoneMatchHit(req.headers['if-none-match'], meta.etag)) {
      res.status(304).end();
      return;
    }

    const zipResult = await buildOrGetAggregatedModelPresetZip(meta);
    if (!zipResult) {
      res.status(404).json({ code: 404, message: 'No model presets available' });
      return;
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${MODEL_PRESETS_ZIP_FILENAME}"`);
    res.setHeader('Content-Length', String(zipResult.buffer.length));

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    void Promise.allSettled(
      zipResult.pluginIds.map((pluginId) => increaseDownloadCount(pluginId, 'model'))
    ).catch((error) => {
      logger.warning('Failed to record model preset zip download counts', { error });
    });

    // 使用 res.end 直接输出二进制，避免 Next.js res.send 重新生成并覆盖聚合 ETag 导致 304 失效。
    res.status(200).end(zipResult.buffer);
  } catch (error) {
    logger.error('Failed to build aggregated model preset zip', { error });
    res.status(500).json({
      code: 500,
      message: error instanceof Error ? error.message : 'Internal Server Error'
    });
  }
}
