import { TrainingModeEnum, DatasetCollectionTypeEnum } from './constants';
import { getFileIcon } from '../../common/file/icon';
import { strIsLink } from '../../common/string/tools';

export function getCollectionIcon({
  type = DatasetCollectionTypeEnum.file,
  name = '',
  sourceId
}: {
  type?: DatasetCollectionTypeEnum;
  name?: string;
  sourceId?: string;
}) {
  if (type === DatasetCollectionTypeEnum.folder) {
    return 'common/folderFill';
  }
  if (type === DatasetCollectionTypeEnum.link) {
    return 'common/linkBlue';
  }
  if (type === DatasetCollectionTypeEnum.virtual) {
    return 'file/fill/manual';
  }
  if (type === DatasetCollectionTypeEnum.images) {
    return 'core/dataset/imageFill';
  }
  return getSourceNameIcon({ sourceName: name, sourceId });
}
export function getSourceNameIcon({
  sourceName,
  sourceId
}: {
  sourceName: string;
  sourceId?: string;
}) {
  try {
    const fileIcon = getFileIcon(decodeURIComponent(sourceName.replace(/%/g, '%25')), '');
    if (fileIcon) {
      return fileIcon;
    }
    if (strIsLink(sourceId)) {
      return 'common/linkBlue';
    }
  } catch {}

  return 'file/fill/file';
}

export const predictDataLimitLength = (mode: TrainingModeEnum, data: { length: number }) => {
  if (mode === TrainingModeEnum.qa) return data.length * 20;
  if (mode === TrainingModeEnum.auto) return data.length * 5;
  if (mode === TrainingModeEnum.image) return data.length * 2;
  return data.length;
};

export const isDatasetFileObjectKey = (url: string) => /^(temp|chat|dataset)\//i.test(url);

/** 无额外 Buffer 分配地计算字符串 UTF-8 字节长度（Node 与浏览器通用）。 */
const utf8ByteLength = (str: string): number => {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // UTF-16 代理对对应 4 字节 UTF-8
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

/** 估算单条知识库分块的 UTF-8 负载字节开销，作为流式解析、分页暂存与游标转正的单一事实源。 */
export const estimateDatasetChunkPayloadBytes = (item: {
  q?: string;
  a?: string;
  imageId?: string;
  indexes?: ReadonlyArray<string | { text: string }>;
  metadata?: Record<string, unknown>;
}): number => {
  let bytes = 256;
  if (item.q) bytes += utf8ByteLength(item.q);
  if (item.a) bytes += utf8ByteLength(item.a);
  if (item.imageId) bytes += utf8ByteLength(item.imageId);
  if (item.indexes) {
    for (const idx of item.indexes) {
      const text = typeof idx === 'string' ? idx : idx.text;
      bytes += 32 + utf8ByteLength(text);
    }
  }
  if (item.metadata !== undefined) {
    try {
      bytes += utf8ByteLength(JSON.stringify(item.metadata));
    } catch {
      bytes += 256;
    }
  }
  return bytes;
};
