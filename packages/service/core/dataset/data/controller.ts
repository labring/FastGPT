import {
  createS3KeysPreviewUrlMap,
  getS3ObjectKeysFromTexts,
  replaceS3KeysWithPreviewUrlMap
} from '../../../common/s3/utils/preview';
import { getStorageFileUrlTtlMs } from '../../../common/s3/config/constants';
import { addEndpointToImageUrl } from '../../../common/file/image/utils';
import type { DatasetDataQuoteItemDTO } from '@fastgpt/dal/db/repos/datasetData/repo.type';
import { parseDatasetDataMediaMeta } from '@fastgpt/global/core/dataset/utils';
import type { DatasetDataSchemaType } from '@fastgpt/global/core/dataset/type';
import { isS3ObjectKey } from '../../../common/s3/utils';
import { matchDatasetDataMarkdownImages } from './utils';
import { createDatasetFileS3KeyFilter } from '../../../common/s3/sources/dataset/key';
import { replaceMarkdownImageAltText } from '@fastgpt/global/common/string/markdown';

type FormatDatasetDataValueProps = {
  q: string;
  a?: string;
  imageId?: string;
  imageDescMap?: Record<string, string>;
};

type FormattedDatasetDataValue = {
  q: string;
  a?: string;
  imagePreivewUrl?: string;
};

/**
 * 整理数据块的图片描述和图片 endpoint，不签发访问链接。
 * 搜索候选阶段使用该函数，确保去重、相似度和 token 过滤前没有 Mongo IO。
 */
export const formatDatasetDataTextValue = ({
  q,
  a,
  imageDescMap
}: Pick<FormatDatasetDataValueProps, 'q' | 'a' | 'imageDescMap'>) => {
  // Add image description to image markdown
  if (imageDescMap) {
    // Helper function to replace image markdown with description
    const replaceImageMarkdown = (text: string): string => {
      const matches = matchDatasetDataMarkdownImages(text);
      let content = text;

      for (const item of matches.slice().reverse()) {
        const description = imageDescMap[item.url];
        if (description) {
          // Add description to alt text, keeping original if exists
          const newAltText = item.alt ? `${item.alt} - ${description}` : description;
          const replacement = replaceMarkdownImageAltText(item.raw, newAltText.replace(/\n/g, ''));
          content =
            content.slice(0, item.index) +
            replacement +
            content.slice(item.index + item.raw.length);
        }
      }

      return content;
    };

    // Apply replacement to both q and a
    q = replaceImageMarkdown(q);
    if (a) {
      a = replaceImageMarkdown(a);
    }
  }

  // Add image base url
  q = addEndpointToImageUrl(q);
  if (a) {
    a = addEndpointToImageUrl(a);
  }

  return { q, a };
};

export type FormatDatasetDataValuesOptions = {
  /** 已鉴权的数据集 ID，所有预览签发都必须绑定此范围。 */
  datasetIds: string[];
  filter?: (objectKey: string) => boolean;
};

/**
 * 批量格式化数据块，并让 q、a 与 imageId 中的重复对象键共用一次短链签发。
 *
 * 只为 `datasetId` 白名单内的 `dataset/*` key 签发短链；`chat/*`、`temp/*`
 * 以及其他未通过筛选的 key 保留原文，不在该数据链路中生成访问凭证。
 */
export const formatDatasetDataValues = async (
  items: FormatDatasetDataValueProps[],
  options: FormatDatasetDataValuesOptions
): Promise<FormattedDatasetDataValue[]> => {
  const keyFilter = options.filter ?? createDatasetFileS3KeyFilter(options.datasetIds);

  const normalizedItems = items.map(({ q, a, imageId, imageDescMap }) => ({
    ...formatDatasetDataTextValue({ q, a, imageDescMap }),
    imageId
  }));
  // 带独立 imageId 的分块仍可能通过编辑在 a 中写入内联图片，必须一并收集并签发。
  const rawTextObjectKeys = getS3ObjectKeysFromTexts(
    normalizedItems.flatMap((item) => (item.imageId ? [item.a] : [item.q, item.a]))
  );
  const rawImageObjectKeys = normalizedItems.flatMap(({ imageId }) =>
    imageId && isS3ObjectKey(imageId, 'dataset') ? [imageId] : []
  );

  const textObjectKeys = keyFilter ? rawTextObjectKeys.filter(keyFilter) : rawTextObjectKeys;
  const imageObjectKeys = keyFilter ? rawImageObjectKeys.filter(keyFilter) : rawImageObjectKeys;

  const previewUrlMap = await createS3KeysPreviewUrlMap({
    objectKeys: [...textObjectKeys, ...imageObjectKeys],
    ttlMs: getStorageFileUrlTtlMs()
  });

  return normalizedItems.map(({ q, a, imageId }) => {
    if (!imageId) {
      return {
        q: replaceS3KeysWithPreviewUrlMap(q, previewUrlMap),
        a: a ? replaceS3KeysWithPreviewUrlMap(a, previewUrlMap) : undefined
      };
    }

    // 未通过 datasetId 白名单的 dataset key 与文本路径保持一致：保留原始 key，而不是退化成空链接。
    // 这样既不产生下载 token，也能让调用方识别该图片未获得知识库预览授权。
    const imagePreivewUrl = isS3ObjectKey(imageId, 'dataset')
      ? (previewUrlMap.get(imageId) ?? imageId)
      : imageId;

    return {
      q: `![${q.replaceAll('\n', '')}](${imagePreivewUrl})`,
      a: a ? replaceS3KeysWithPreviewUrlMap(a, previewUrlMap) : a,
      imagePreivewUrl
    };
  });
};

/** 单条数据格式化兼容入口，复用批量实现以保持签发语义一致。 */
export const formatDatasetDataValue = async (
  item: FormatDatasetDataValueProps,
  options: FormatDatasetDataValuesOptions
): Promise<FormattedDatasetDataValue> => {
  const [result] = await formatDatasetDataValues([item], options);
  return result!;
};

export const getFormatDatasetCiteList = async (
  list: (Pick<
    DatasetDataSchemaType,
    '_id' | 'q' | 'a' | 'imageId' | 'updateTime' | 'chunkIndex'
  > & {
    metadata?: DatasetDataSchemaType['metadata'];
    history?: DatasetDataSchemaType['history'] | DatasetDataQuoteItemDTO['history'];
  })[],
  options: FormatDatasetDataValuesOptions
) => {
  const formattedValues = await formatDatasetDataValues(
    list.map((item) => ({
      q: item.q,
      a: item.a,
      imageId: item.imageId
    })),
    {
      datasetIds: options.datasetIds,
      filter: options.filter
    }
  );

  return list.map((item, index) => {
    const mediaMeta = parseDatasetDataMediaMeta(item.metadata);
    return {
      _id: item._id,
      ...formattedValues[index]!,
      ...(mediaMeta ? { metadata: mediaMeta } : {}),
      history: item.history,
      updateTime: item.updateTime,
      index: item.chunkIndex
    };
  });
};
