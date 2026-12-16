import { authDatasetCollection } from '@fastgpt/service/support/permission/dataset/auth';
import { getPublicDatasetDataIndexStatus } from '@fastgpt/global/core/dataset/data/utils';
import { batchRun } from '@fastgpt/global/common/system/utils';
import { NextAPI } from '@/service/middleware/entry';
import { ReadPermissionVal } from '@fastgpt/global/support/permission/constant';
import type { ApiRequestProps } from '@fastgpt/next/type';
import { parsePaginationRequest } from '@fastgpt/service/common/api/pagination';
import { hasLegacyMongoSource } from '@fastgpt/service/common/db/dialect';
import { MongoDatasetImageSchema } from '@fastgpt/service/core/dataset/image/schema';
import { readFromSecondary } from '@fastgpt/service/common/mongo/utils';
import { getS3DatasetSource } from '@fastgpt/service/common/s3/sources/dataset';
import { isS3ObjectKey } from '@fastgpt/service/common/s3/utils';
import { replaceS3KeysToPreviewUrls } from '@fastgpt/service/common/s3/utils/preview';
import {
  GetDatasetDataListBodySchema,
  GetDatasetDataListResponseSchema,
  type GetDatasetDataListResponse
} from '@fastgpt/global/openapi/core/dataset/data/api';
import { S3Buckets } from '@fastgpt/service/common/s3/config/constants';
import { parseApiInput } from '@fastgpt/service/common/zod/requestParseError';
import { injectRepo } from '@fastgpt/dal/db/container';
import { DatasetDataRepoToken } from '@fastgpt/dal/db/repos/datasetData/repo';
import { createS3DownloadAccessUrl } from '@fastgpt/service/common/s3/accessLink';
import {
  getCollectionPageBoundaries,
  getDataPageLines,
  getDataPageRange,
  resolvePageRange
} from '@fastgpt/service/core/dataset/pageRange';
import {
  createDatasetFileS3KeyFilter,
  isAuthorizedDatasetFileS3Key
} from '@fastgpt/service/common/s3/sources/dataset/key';

async function handler(req: ApiRequestProps): Promise<GetDatasetDataListResponse> {
  const { searchText = '', collectionId } = parseApiInput({
    req,
    bodySchema: GetDatasetDataListBodySchema
  }).body;
  const { offset, pageSize: rawPageSize } = parsePaginationRequest(req);

  const pageSize = Math.min(rawPageSize, 30);

  const { teamId, collection } = await authDatasetCollection({
    req,
    authToken: true,
    authApiKey: true,
    collectionId,
    per: ReadPermissionVal
  });

  const { list, total } = await injectRepo(DatasetDataRepoToken).listPage({
    teamId: String(teamId),
    datasetId: String(collection.datasetId),
    collectionId: String(collectionId),
    searchText,
    offset,
    limit: pageSize
  });

  const previewTexts = list.flatMap(({ q, a }) => (a ? [q, a] : [q]));
  const previewTextsWithUrls = await replaceS3KeysToPreviewUrls({
    documentQuoteTexts: previewTexts,
    expiry: { ttlMs: 60 * 60 * 1000 },
    options: {
      filter: createDatasetFileS3KeyFilter(collection.datasetId)
    }
  });
  let previewTextIndex = 0;
  list.forEach((item) => {
    item.q = previewTextsWithUrls[previewTextIndex++] ?? item.q;
    if (item.a) {
      item.a = previewTextsWithUrls[previewTextIndex++] ?? item.a;
    }
  });

  const imageIds = list.map((item) => item.imageId!).filter(Boolean);
  const imageSizeMap = new Map<string, number>();

  if (imageIds.length > 0) {
    // 无伴生历史 Mongo 数据源（纯 OceanBase 模式）时跳过旧版 GridFS 图片体积查询；混合模式照常回源，S3 图片元信息始终回填。
    if (hasLegacyMongoSource()) {
      const imageInfos = await MongoDatasetImageSchema.find(
        { _id: { $in: imageIds.filter((id) => !isS3ObjectKey(id, 'dataset')) } },
        '_id length',
        {
          ...readFromSecondary
        }
      ).lean();

      imageInfos.forEach((item) => {
        imageSizeMap.set(String(item._id), item.length);
      });
    }

    const s3ImageIds = imageIds.filter(
      (id) =>
        isS3ObjectKey(id, 'dataset') &&
        isAuthorizedDatasetFileS3Key({ key: id, datasetId: collection.datasetId })
    );
    await batchRun({
      arr: s3ImageIds,
      fn: async (id) => {
        const metadata = await getS3DatasetSource().getFileMetadata(id);
        if (metadata?.contentLength) {
          imageSizeMap.set(id, metadata.contentLength);
        }
      },
      batchSize: 5
    });
  }

  const formatList = await Promise.all(
    list.map(async (item) => {
      const imageSize = item.imageId ? imageSizeMap.get(String(item.imageId)) : undefined;
      const imagePreviewUrl =
        item.imageId &&
        isS3ObjectKey(item.imageId, 'dataset') &&
        isAuthorizedDatasetFileS3Key({ key: item.imageId, datasetId: collection.datasetId })
          ? await createS3DownloadAccessUrl({
              objectKey: item.imageId,
              bucketName: S3Buckets.private,
              ttlMs: 60 * 60 * 1000
            })
          : undefined;

      return {
        ...item,
        // 历史数据没有 createTime 字段，用 ObjectId 的生成时间兜底，避免要求用户先做数据迁移。
        createTime:
          item.createTime ?? new Date(Number.parseInt(String(item._id).slice(0, 8), 16) * 1000),
        indexStatus: getPublicDatasetDataIndexStatus(item),
        imageSize,
        imagePreviewUrl
      };
    })
  );

  // 分块页码。写入时已定稿（metadata.pageStart/pageEnd）直接读；
  // 老数据（只有 startLine/startChar）回退用 collection.metadata.pageBoundaries 换算。
  const pageBoundaries = getCollectionPageBoundaries(collection.metadata);
  const listWithPages = formatList.map((item) => {
    const range =
      getDataPageRange(item.metadata) ??
      (pageBoundaries
        ? resolvePageRange({ pageBoundaries, ...getDataPageLines(item.metadata) })
        : null);
    return { ...item, pageStart: range?.pageStart ?? null, pageEnd: range?.pageEnd ?? null };
  });

  return GetDatasetDataListResponseSchema.parse({
    total,
    list: listWithPages
  });
}

export default NextAPI(handler);
