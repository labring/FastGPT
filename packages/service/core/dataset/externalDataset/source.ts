import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetRepoToken } from '@fastgpt/dal/db/repos/dataset/repo';
import { UserConfigError } from '@fastgpt/global/common/error/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type {
  ExternalQuoteChunkItemType,
  GetExternalQuoteChunksResponseType,
  GetExternalQuoteSourceResponseType
} from '@fastgpt/global/openapi/core/chat/record/api';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import type { ExternalDatasetConfigType } from '@fastgpt/global/core/dataset/type';
import type { ExternalDatasetDetailType } from '@fastgpt/global/sdk/fastgpt-plugin';
import { decryptSecret } from '../../../common/secret/aes256gcm';
import {
  getExternalDatasetChunks,
  getExternalDatasetDocument
} from '../../../thirdProvider/fastgptPlugin/externalDataset';
import {
  buildExternalDatasetTargetFingerprint,
  decryptExternalDatasetSecrets,
  getExternalDatasetSecretKeys
} from './config';
import type { ExternalQuoteChunkLookupInput } from '../../../common/response/externalQuote';
import {
  buildExternalDatasetSystemVar,
  DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS,
  resolveActiveExternalDatasetPluginDetail
} from './runtime';

const DEFAULT_EXTERNAL_CHUNK_TIMEOUT_MS = 15_000;
const MAX_EXTERNAL_CHUNK_CONCURRENCY = 4;

type VerifiedExternalDatasetRuntime = {
  config: ExternalDatasetConfigType;
  pluginSource: string;
  pluginDetail: ExternalDatasetDetailType;
  currentTargetFingerprint: string;
  decryptedSecrets?: Record<string, unknown>;
};

const loadExternalDatasetRuntime = async ({
  teamId,
  datasetId
}: {
  teamId: string;
  datasetId: string;
}): Promise<VerifiedExternalDatasetRuntime> => {
  const dataset = await injectRepo(DatasetRepoToken).findActiveSearchTargetById({
    datasetId,
    teamId
  });
  if (!dataset || dataset.type !== DatasetTypeEnum.externalDataset) {
    throw new UserConfigError(
      'External dataset not found or no longer active',
      i18nT('dataset:external_dataset_missing_config')
    );
  }

  const config = dataset.externalDatasetConfig;
  if (!config?.pluginId) {
    throw new UserConfigError(
      'External dataset is missing plugin configuration',
      i18nT('dataset:external_dataset_plugin_unavailable')
    );
  }

  const pluginSource = config.source || 'system';
  const pluginDetail = await resolveActiveExternalDatasetPluginDetail({
    pluginId: config.pluginId,
    source: pluginSource
  });

  const currentTargetFingerprint = buildExternalDatasetTargetFingerprint({
    config,
    secretSchema: pluginDetail.secretSchema
  });
  const secretKeys = getExternalDatasetSecretKeys(pluginDetail.secretSchema);
  const decryptedSecrets = decryptExternalDatasetSecrets({
    secrets: config.secrets,
    secretKeys,
    decrypt: decryptSecret
  });

  return {
    config,
    pluginSource,
    pluginDetail,
    currentTargetFingerprint,
    decryptedSecrets
  };
};

const loadExternalDocumentRuntime = async ({
  teamId,
  datasetId,
  expectedTargetFingerprint
}: {
  teamId: string;
  datasetId: string;
  expectedTargetFingerprint?: string;
}) => {
  const unsupported = i18nT('dataset:external_dataset_source_unsupported');
  const fingerprint = expectedTargetFingerprint?.trim();
  if (!fingerprint) {
    throw new UserConfigError(
      'External quote snapshot is missing target identity binding',
      unsupported
    );
  }

  const runtime = await loadExternalDatasetRuntime({ teamId, datasetId });
  if (runtime.currentTargetFingerprint !== fingerprint) {
    throw new UserConfigError(
      'External dataset target configuration has changed since this citation was recorded',
      unsupported
    );
  }
  if (!runtime.pluginDetail.supportedEvents.includes('getDocument')) {
    throw new UserConfigError(
      `External dataset plugin "${runtime.config.pluginId}" does not support getDocument`,
      unsupported
    );
  }
  return runtime;
};

/**
 * 服务端按需代理拉取外部知识库原文（仅用于已鉴权且命中当前消息引用白名单的文档）：
 * 1. 加载团队内活跃外部知识库并实时复核插件可用性与 `getDocument` 能力声明；
 * 2. 校验历史引用快照的目标身份指纹与当前知识库目标完全一致，防止管理员改绑后用新凭据跨目标错读旧 `documentId`；
 * 3. 在服务端解密密钥凭据并带 30s 超时调用插件 `getDocument`；
 * 4. 校验返回文档身份并对返回载荷做严格预览字段白名单映射（剥离任意 `chunks[].metadata` 及非法协议 URL）。
 */
export const getExternalDatasetSourceDocument = async ({
  teamId,
  tmbId,
  datasetId,
  documentId,
  expectedTargetFingerprint,
  canDownloadSource,
  chunkId,
  chunkIndex,
  page = 1,
  pageSize = 20,
  signal
}: {
  teamId: string;
  tmbId?: string;
  datasetId: string;
  documentId: string;
  expectedTargetFingerprint?: string;
  canDownloadSource?: boolean;
  chunkId?: string;
  chunkIndex?: number;
  page?: number;
  pageSize?: number;
  signal?: AbortSignal;
}): Promise<GetExternalQuoteSourceResponseType> => {
  const { config, pluginSource, decryptedSecrets } = await loadExternalDocumentRuntime({
    teamId,
    datasetId,
    expectedTargetFingerprint
  });

  const timeoutSignal = AbortSignal.timeout(DEFAULT_EXTERNAL_DATASET_TIMEOUT_MS);
  const effectiveSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const requestedDocumentId = documentId.trim();
  const result = await getExternalDatasetDocument(
    {
      pluginId: config.pluginId,
      source: pluginSource,
      ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
      secrets: decryptedSecrets,
      input: {
        documentId: requestedDocumentId,
        ...(chunkId ? { chunkId } : {}),
        ...(typeof chunkIndex === 'number' && Number.isInteger(chunkIndex) && chunkIndex >= 0
          ? { chunkIndex }
          : {}),
        page,
        pageSize
      },
      systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
    },
    { signal: effectiveSignal }
  );

  const returnedDocumentId = result.documentId?.trim() || '';
  if (!returnedDocumentId || returnedDocumentId !== requestedDocumentId) {
    throw new UserConfigError(
      'External dataset plugin returned a mismatched document identity',
      i18nT('dataset:external_dataset_source_unsupported')
    );
  }

  if (result.kind === 'url') {
    if (!canDownloadSource || !isValidHttpUrl(result.url)) {
      throw new UserConfigError(
        'External dataset source URL unavailable',
        i18nT('dataset:external_dataset_source_unsupported')
      );
    }
    return {
      kind: 'url',
      documentId: returnedDocumentId,
      ...(result.title !== undefined ? { title: result.title } : {}),
      url: result.url.trim()
    };
  }

  const safeSourceUrl =
    canDownloadSource && result.sourceUrl && isValidHttpUrl(result.sourceUrl)
      ? result.sourceUrl.trim()
      : undefined;

  if (result.kind === 'text') {
    return {
      kind: 'text',
      documentId: returnedDocumentId,
      ...(result.title !== undefined ? { title: result.title } : {}),
      ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
      content: result.content,
      ...(result.mimeType !== undefined ? { mimeType: result.mimeType } : {})
    };
  }

  return {
    kind: 'chunks',
    documentId: returnedDocumentId,
    ...(result.title !== undefined ? { title: result.title } : {}),
    ...(safeSourceUrl ? { sourceUrl: safeSourceUrl } : {}),
    chunks: result.chunks.map((chunk) => ({
      ...(chunk.id !== undefined ? { id: chunk.id } : {}),
      content: chunk.content,
      ...(chunk.chunkIndex !== undefined ? { chunkIndex: chunk.chunkIndex } : {}),
      ...(chunk.title !== undefined ? { title: chunk.title } : {})
    })),
    ...(result.total !== undefined ? { total: result.total } : {}),
    ...(result.page !== undefined ? { page: result.page } : {}),
    ...(result.pageSize !== undefined ? { pageSize: result.pageSize } : {}),
    ...(result.hasMore !== undefined ? { hasMore: result.hasMore } : {})
  };
};

/** 同一知识库只调一次插件。按远端文档和分块 ID 配对，结果不依赖插件返回顺序。 */
export const getExternalDatasetSourceChunks = async ({
  teamId,
  tmbId,
  items,
  signal
}: {
  teamId: string;
  tmbId?: string;
  items: readonly ExternalQuoteChunkLookupInput[];
  signal?: AbortSignal;
}): Promise<GetExternalQuoteChunksResponseType> => {
  const results = items.map(
    ({ quoteId, sourceName, chunkIndex }): ExternalQuoteChunkItemType => ({
      quoteId,
      status: 'unavailable',
      ...(sourceName !== undefined ? { sourceName } : {}),
      ...(chunkIndex !== undefined ? { chunkIndex } : {})
    })
  );
  const groups = Map.groupBy(items.keys(), (i) => items[i].datasetId);
  await batchRun({
    arr: Array.from(groups),
    batchSize: MAX_EXTERNAL_CHUNK_CONCURRENCY,
    fn: async ([datasetId, indices]) => {
      if (signal?.aborted) return;
      const runtime = await loadExternalDatasetRuntime({ teamId, datasetId }).catch(
        () => undefined
      );
      if (!runtime) return;
      const { config, pluginSource, decryptedSecrets, currentTargetFingerprint, pluginDetail } =
        runtime;
      const refs = new Map<string, { documentId?: string; chunkId: string }>();
      const requested = new Map<number, string>();
      for (const index of indices) {
        const item = items[index];
        if (
          !item.expectedTargetFingerprint ||
          item.expectedTargetFingerprint !== currentTargetFingerprint
        )
          continue;
        const documentId = item.documentId?.trim() || undefined;
        const chunkId = item.chunkId?.trim();
        if (!pluginDetail.supportedEvents.includes('getChunks') || !chunkId) {
          results[index].status = 'unsupported';
          continue;
        }
        const key = JSON.stringify([documentId, chunkId]);
        refs.set(key, { ...(documentId ? { documentId } : {}), chunkId });
        requested.set(index, key);
        results[index].status = 'error';
      }
      if (!refs.size || signal?.aborted) return;

      const timeout = AbortSignal.timeout(DEFAULT_EXTERNAL_CHUNK_TIMEOUT_MS);
      const response = await getExternalDatasetChunks(
        {
          pluginId: config.pluginId,
          source: pluginSource,
          ...(config.remoteDatasetId ? { remoteDatasetId: config.remoteDatasetId } : {}),
          secrets: decryptedSecrets,
          input: { items: Array.from(refs.values()) },
          systemVar: buildExternalDatasetSystemVar({ teamId, tmbId })
        },
        { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
      ).catch(() => undefined);
      if (!response) return;

      // 缺项、身份不匹配或同一引用有多条冲突结果，均不向调用方返回正文。
      const byRef = Map.groupBy(response.items, ({ documentId, chunkId }) =>
        JSON.stringify([documentId?.trim() || undefined, chunkId.trim()])
      );
      for (const [index, key] of requested) {
        const matched = byRef.get(key);
        if (matched?.length !== 1) continue;
        const [item] = matched;
        if (item.status === 'ok' && item.content.trim()) {
          results[index].status = 'ok';
          results[index].q = item.content;
        } else if (item.status !== 'error') {
          results[index].status = 'not_found';
        }
      }
    }
  });
  return { items: results };
};
