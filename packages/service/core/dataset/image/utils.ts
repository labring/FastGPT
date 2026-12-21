import { isAuthorizedDatasetFileS3Key } from '../../../common/s3/sources/dataset/key';
import { isS3ObjectKey } from '../../../common/s3/utils';
import { parseChunkImageKey } from '../data/inlineImages/utils';

/**
 * 判断知识库分块 `imageId` 是否属于当前知识库、可随单条数据删除或取消预约 S3 TTL 回收的独立图片对象。
 * 正文受管内联图（`chunk-images/`）由集合级目录回收统一管理，不在此处按单条对象删除。
 */
export const isDeletableDatasetImageKey = (
  imageId: string | undefined,
  datasetId: string
): boolean =>
  Boolean(
    imageId &&
    !parseChunkImageKey(imageId) &&
    isS3ObjectKey(imageId, 'dataset') &&
    isAuthorizedDatasetFileS3Key({ key: imageId, datasetId: String(datasetId) })
  );
