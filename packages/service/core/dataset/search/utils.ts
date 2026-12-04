import { queryExtension } from '../../ai/functions/queryExtension';
import { type ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { isHttpUrl } from '@fastgpt/global/common/string/url';
import { hashStr } from '@fastgpt/global/common/string/tools';
import { getLogger, LogCategories } from '../../../common/logger';
import {
  recordDatasetSearchQueryCount,
  trackDatasetQueryExtensionStage
} from '../../../common/opsPerf/datasetSearch';
import type { OpenaiAccountType } from '@fastgpt/global/support/user/team/type';
import {
  DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE,
  getImageBase64,
  toImageDataUri
} from '../../../common/file/image/utils';
import { getMultipleDataToBase64 } from '../../../common/system/constants';
import { isS3ObjectKey } from '../../../common/s3/utils';
import { S3Buckets } from '../../../common/s3/config/constants';
import { createS3DownloadAccessUrl } from '../../../common/s3/accessLink/downloadAlias/service';
import {
  isSelfIssuedDownloadUrl,
  readSelfAliasObjectBuffer,
  SelfAliasInlineBudgetExceededError
} from '../../../common/s3/accessLink/downloadAlias/selfRead';
import { isAuthorizedDatasetFileS3Key } from '../../../common/s3/sources/dataset/key';
import { getS3DatasetSource } from '../../../common/s3/sources/dataset';
import { DatasetDataIndexTypeEnum } from '@fastgpt/global/core/dataset/data/constants';
import type {
  EmbeddingModelDataType,
  LLMModelDataType
} from '@fastgpt/global/core/ai/model/schema';
import { getDatasetSynonymRuntimeConfig, isDatasetSynonymEnabled } from '../synonym/service';
import {
  buildSynonymMatcher,
  normalizeSynonymTerm,
  type DatasetSynonymMatcherMapping
} from '../synonym/utils';
import type { DatasetSynonymMappingMetadataType } from '@fastgpt/global/core/dataset/synonym';

const logger = getLogger(LogCategories.MODULE.DATASET.DATA);
const maxSynonymQueryCodePoints = 4096;

type DatasetSynonymQueryMatch = DatasetSynonymMappingMetadataType & {
  preserveOriginal: boolean;
  order: number;
};

/**
 * 合并多个知识库/版本对同一 query 的命中。同一 term 只有一个标准词时直接替换；
 * 标准词冲突或跨知识库搜索时保留原词并稳定追加全部标准词。
 */
export const mergeDatasetSynonymQueryMatches = ({
  query,
  matches
}: {
  query: string;
  matches: DatasetSynonymQueryMatch[];
}) => {
  const termMap = new Map<
    string,
    {
      matchedTerm: string;
      standards: Array<{ term: string; order: number }>;
      preserveOriginal: boolean;
    }
  >();

  for (const match of matches) {
    const key = normalizeSynonymTerm(match.matchedTerm);
    const item = termMap.get(key) ?? {
      matchedTerm: match.matchedTerm,
      standards: [],
      preserveOriginal: false
    };
    if (
      !item.standards.some(
        ({ term }) => normalizeSynonymTerm(term) === normalizeSynonymTerm(match.standardizedTerm)
      )
    ) {
      item.standards.push({ term: match.standardizedTerm, order: match.order });
    }
    item.preserveOriginal ||= match.preserveOriginal;
    termMap.set(key, item);
  }

  const mappings: DatasetSynonymMatcherMapping[] = [...termMap.entries()].map(
    ([normalizedTerm, item], index) => {
      item.standards.sort((a, b) => a.order - b.order || a.term.localeCompare(b.term));
      const standardTerms = item.standards.map(({ term }) => term);
      const preserveOriginal = item.preserveOriginal || standardTerms.length > 1;
      return {
        logicalMappingId: `query-${index}`,
        datasetId: 'query',
        fileVersion: 0,
        standardizedTerm: [preserveOriginal ? item.matchedTerm : '', ...standardTerms]
          .filter(Boolean)
          .join(' '),
        normalizedStandardizedTerm: `__synonym_query_expansion_${index}__`,
        synonymTerms: [item.matchedTerm],
        normalizedSynonymTerms: [normalizedTerm]
      };
    }
  );
  if (mappings.length === 0) return query;

  const transformed = buildSynonymMatcher(mappings).transform(query).transformedText;
  if (Array.from(transformed).length <= maxSynonymQueryCodePoints) return transformed;

  logger.warn('Dataset synonym query expansion exceeded limit', {
    originalLength: Array.from(query).length,
    transformedLength: Array.from(transformed).length,
    limit: maxSynonymQueryCodePoints
  });
  return query;
};

/** 依次按 datasetIds 和当前生效版本收集命中，保持冲突扩展顺序稳定。 */
export const standardizeDatasetSearchQueries = async ({
  teamId,
  datasetIds,
  queries
}: {
  teamId: string;
  datasetIds: string[];
  queries: string[];
}) => {
  if (!isDatasetSynonymEnabled()) return queries;

  const runtimeConfigs = await Promise.all(
    datasetIds.map((datasetId) => getDatasetSynonymRuntimeConfig({ teamId, datasetId }))
  );

  return queries.map((query) => {
    const matches: DatasetSynonymQueryMatch[] = [];
    runtimeConfigs.forEach((runtime, datasetOrder) => {
      if (!runtime) return;
      // 规则切换后历史向量最终一致，始终保留原词可覆盖新旧 embedding 混合阶段。
      const preserveOriginal = true;
      const versions = [runtime.active].filter(Boolean) as NonNullable<typeof runtime.active>[];
      versions.forEach((version, versionOrder) => {
        version.matcher.transform(query).usedMappings.forEach((mapping) => {
          matches.push({
            ...mapping,
            preserveOriginal,
            order: datasetOrder * 2 + versionOrder
          });
        });
      });
    });
    return mergeDatasetSynonymQueryMatches({ query, matches });
  });
};

/**
 * 计算多个 collection 过滤条件的交集。
 * `undefined` 表示当前过滤维度未启用，应被忽略；空数组表示该维度明确无命中，
 * 会参与交集并让最终结果为空。
 */
export const computeFilterIntersection = (lists: (string[] | undefined)[]) => {
  const validLists = lists.filter((list): list is string[] => list !== undefined);

  if (validLists.length === 0) return undefined;

  // reduce without initial value uses first element as accumulator
  return validLists.reduce((acc, list) => {
    const set = new Set(list);
    return acc.filter((id) => set.has(id));
  });
};

export const isValidImageEmbeddingSource = (imageUrl?: string) => {
  const url = imageUrl?.trim();
  if (!url) return false;

  if (url.startsWith('data:image/')) return true;
  if (isS3ObjectKey(url, 'dataset')) return true;
  if (isHttpUrl(url)) return true;

  return false;
};

/**
 * 按配置开关规范化图片输入。
 * data URL 已经是模型可读内容，始终原样返回；普通图片 URL 只有开关为 true 时才转成 base64。
 * 本实例签发的文件短链始终由服务端内联：图片理解/图片向量请求不能假设模型供应商能
 * 访问 FastGPT 的内部 URL（私有短链或未对供应商开放的内网域名），否则会直接报 400
 * 或丢失图片输入，且该行为不应依赖全局强制 Base64 开关。内联走验签直读存储，
 * 不经 HTTP 自取——相对短链与生产环境 SSRF 恒拒本机地址的部署都能正常覆盖。
 * FastGPT 内部对象 key 的鉴权和临时 URL 生成应在入口层完成，避免通用规范化函数
 * 混入业务权限和存储来源判断。
 * 这里不吞异常，由上层按图片粒度降级，避免一张坏图中断整次检索。
 *
 * toBase64 显式传入时批量调用应在入口一次求值后下传：管理员中途保存配置会触发
 * 快照重载，逐条读 getMultipleDataToBase64() 会出现部分转 base64、部分保留 URL 的混合形态。
 */
export const normalizeImageToBase64 = async (imageUrl: string, toBase64?: boolean) => {
  if (imageUrl.startsWith('data:image/')) {
    return imageUrl;
  }

  if (isSelfIssuedDownloadUrl(imageUrl)) {
    try {
      const { buffer, contentType } = await readSelfAliasObjectBuffer({
        url: imageUrl,
        maxBytes: DEFAULT_IMAGE_DOWNLOAD_MAX_SIZE
      });
      return toImageDataUri(buffer, contentType);
    } catch (error) {
      // 开关关闭时，超出内联预算的合法绝对短链回退透传，恢复既有行为；调用方按图粒度降级。
      if (
        error instanceof SelfAliasInlineBudgetExceededError &&
        !(toBase64 ?? getMultipleDataToBase64()) &&
        isHttpUrl(imageUrl)
      ) {
        return imageUrl;
      }
      throw error;
    }
  }

  if (!(toBase64 ?? getMultipleDataToBase64())) {
    return imageUrl;
  }

  const { completeBase64 } = await getImageBase64(imageUrl);
  return completeBase64;
};

export const isImageEmbeddingIndex = (index: { type?: string | number }) =>
  index.type === DatasetDataIndexTypeEnum.imageEmbedding;

/**
 * 将知识库图片索引转换为模型可读输入。
 *
 * 私有 S3 对象只允许读取绑定当前 datasetId 的 `dataset/*` key；只放行合法的
 * data URL 或外部 HTTP(S) 链接，其余格式（包括 temp/*、chat/*、本地路径等）一律拒绝。
 * toBase64 语义同 normalizeImageToBase64：批量入口一次求值下传，避免混合形态。
 */
export const normalizeDatasetIndexImageToModelInput = async ({
  imageUrl,
  datasetId,
  toBase64
}: {
  imageUrl: string;
  datasetId?: string;
  toBase64?: boolean;
}) => {
  if (isS3ObjectKey(imageUrl, 'dataset')) {
    // 知识库图片必须绑定当前 dataset；缺少 datasetId 时也拒绝读取，避免兼容分支绕过鉴权。
    if (!isAuthorizedDatasetFileS3Key({ key: imageUrl, datasetId: datasetId ?? '' })) {
      throw new Error('Invalid dataset file key');
    }
    // 与 normalizeImageToBase64 共用同一开关：Admin 切换后两条图片链路行为一致
    if (toBase64 ?? getMultipleDataToBase64()) {
      return getS3DatasetSource().getDatasetBase64Image(imageUrl);
    }
    return createS3DownloadAccessUrl({
      objectKey: imageUrl,
      bucketName: S3Buckets.private,
      ttlMs: 2 * 60 * 60 * 1000
    });
  }

  if (imageUrl.startsWith('data:image/') || isHttpUrl(imageUrl)) {
    // 透传 toBase64：同批 S3 key 与外部 URL 并存时保持单一快照，防混合形态
    return normalizeImageToBase64(imageUrl, toBase64);
  }

  throw new Error('Invalid dataset file key');
};

/**
 * 对文本查询做 query extension。
 * 调用方会先把多个文本 query 合并成一个字符串传入，这里始终按普通字符串处理，
 * 不再兼容旧的“query 已经是扩展结果 JSON”分支。扩展失败时返回原始 query，
 * 保证搜索主链路不被 LLM 扩展能力影响。
 */
export const datasetSearchQueryExtension = async ({
  query,
  llmModel,
  embeddingModel,
  userKey,
  teamId,
  extensionBg = '',
  histories = [],
  datasetIds = [],
  stopSignal
}: {
  query: string;
  llmModel?: LLMModelDataType;
  embeddingModel?: EmbeddingModelDataType;
  userKey?: OpenaiAccountType;
  teamId: string;
  extensionBg?: string;
  histories?: ChatItemMiniType[];
  datasetIds?: string[];
  stopSignal?: AbortSignal;
}) => {
  /**
   * query extension 结果可能与原 query 只有标点或空格差异。
   * 去重时忽略标点和空白，但保留原始文本，避免影响后续 embedding 和展示。
   */
  const filterSameQuery = (queries: string[]) => {
    const set = new Set<string>();
    const filterSameQueries = queries
      .map((item) => item.trim())
      .filter(Boolean)
      .filter((item) => {
        // 删除所有的标点符号与空格等，只对文本进行比较
        const str = hashStr(item.replace(/[^\p{L}\p{N}]/gu, ''));
        if (set.has(str)) return false;
        set.add(str);
        return true;
      });

    return filterSameQueries;
  };

  let queries = [query];
  let reRankQuery = query;

  // Use LLM to generate extension queries
  const aiExtensionResult =
    llmModel && embeddingModel && !stopSignal?.aborted
      ? await trackDatasetQueryExtensionStage(
          () =>
            queryExtension({
              chatBg: extensionBg,
              query,
              histories,
              llmModel,
              embeddingModel,
              userKey,
              teamId,
              signal: stopSignal
            }),
          (error) => {
            if (stopSignal?.aborted) return;
            logger.error('Failed to generate extension queries', { error });
          }
        )
      : undefined;

  if (stopSignal?.aborted) {
    return {
      searchQueries: queries,
      reRankQuery,
      aiExtensionResult
    };
  }

  if (aiExtensionResult && aiExtensionResult.extensionQueries.length > 0) {
    queries = filterSameQuery(queries.concat(aiExtensionResult.extensionQueries));
    reRankQuery = queries.join('\n');
    recordDatasetSearchQueryCount(queries.length);
  }

  queries = await standardizeDatasetSearchQueries({ teamId, datasetIds, queries });

  return {
    searchQueries: queries,
    reRankQuery,
    aiExtensionResult
  };
};
