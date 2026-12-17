import {
  ApiDatasetTypeMap,
  DatasetCollectionSyncResultMap,
  DatasetCollectionTagTypeEnum,
  DatasetCollectionTagTypeMap,
  DatasetCollectionTypeEnum,
  DatasetCollectionTypeMap,
  DatasetTypeEnum,
  DatasetTypeMap,
  TrainingModeEnum
} from './constants';
import { getFileIcon } from '../../common/file/icon';
import { i18nT } from '../../common/i18n/utils';
import { strIsLink } from '../../common/string/tools';
import { UNKNOWN_ENUM_VALUE } from '../../common/zod/enum';
import type {
  DatasetCollectionSyncResultRead,
  DatasetCollectionTagTypeRead,
  DatasetCollectionTypeRead,
  DatasetTypeRead
} from './type';

const KNOWN_DATASET_TYPE_SET = new Set<string>(Object.values(DatasetTypeEnum));
const KNOWN_DATASET_COLLECTION_TYPE_SET = new Set<string>(Object.values(DatasetCollectionTypeEnum));
const KNOWN_DATASET_COLLECTION_TAG_TYPE_SET = new Set<string>(
  Object.values(DatasetCollectionTagTypeEnum)
);
const KNOWN_TRAINING_MODE_SET = new Set<string>(Object.values(TrainingModeEnum));

/** 判断是否为当前版本受支持的已知知识库类型（白名单判定，fail-closed）。 */
export function isKnownDatasetType(type: unknown): type is DatasetTypeEnum {
  return typeof type === 'string' && KNOWN_DATASET_TYPE_SET.has(type);
}

/** 判断是否为当前版本受支持的已知集合类型（白名单判定，fail-closed）。 */
export function isKnownDatasetCollectionType(type: unknown): type is DatasetCollectionTypeEnum {
  return typeof type === 'string' && KNOWN_DATASET_COLLECTION_TYPE_SET.has(type);
}

/** 判断是否为当前版本受支持的已知集合标签类型（白名单判定，fail-closed）。 */
export function isKnownDatasetCollectionTagType(
  type: unknown
): type is DatasetCollectionTagTypeEnum {
  return typeof type === 'string' && KNOWN_DATASET_COLLECTION_TAG_TYPE_SET.has(type);
}

/** 判断是否为当前版本受支持的已知训练阶段模式（白名单判定，fail-closed）。 */
export function isKnownTrainingMode(mode: unknown): mode is TrainingModeEnum {
  return typeof mode === 'string' && KNOWN_TRAINING_MODE_SET.has(mode);
}

const UNKNOWN_DATASET_TYPE_META = {
  icon: 'common/info',
  avatar: 'common/info',
  label: i18nT('common:UnKnow'),
  collectionLabel: i18nT('common:UnKnow')
};

/** 获取知识库类型展示元数据：未知高版本类型返回中性兜底，不误报为通用知识库。 */
export function getDatasetTypeMeta(type: DatasetTypeRead): {
  icon: string;
  avatar: string;
  label: any;
  collectionLabel: string;
  courseUrl?: string;
} {
  if (type === UNKNOWN_ENUM_VALUE) {
    return UNKNOWN_DATASET_TYPE_META;
  }
  return DatasetTypeMap[type] ?? UNKNOWN_DATASET_TYPE_META;
}

/** 判断是否为已知第三方 API 知识库类型；未知类型默认按否处理（fail-closed）。 */
export function isApiDatasetType(type: DatasetTypeRead): boolean {
  return type !== UNKNOWN_ENUM_VALUE && type in ApiDatasetTypeMap;
}

/** 获取集合类型展示名称；未知集合类型返回中性未知文案。 */
export function getDatasetCollectionTypeName(type: DatasetCollectionTypeRead) {
  if (type === UNKNOWN_ENUM_VALUE) {
    return i18nT('common:UnKnow');
  }
  return DatasetCollectionTypeMap[type]?.name ?? i18nT('common:UnKnow');
}

/** 获取集合同步结果展示文案；未知同步结果返回中性未知文案。 */
export function getDatasetCollectionSyncResultLabel(result: DatasetCollectionSyncResultRead) {
  if (result === UNKNOWN_ENUM_VALUE) {
    return i18nT('common:UnKnow');
  }
  return DatasetCollectionSyncResultMap[result]?.label ?? i18nT('common:UnKnow');
}

/** 获取集合标签类型展示文案；未知标签类型返回中性未知文案。 */
export function getDatasetCollectionTagTypeLabel(tagType: DatasetCollectionTagTypeRead) {
  if (tagType === UNKNOWN_ENUM_VALUE) {
    return i18nT('common:UnKnow');
  }
  return DatasetCollectionTagTypeMap[tagType]?.label ?? i18nT('common:UnKnow');
}

export function getCollectionIcon({
  type = DatasetCollectionTypeEnum.file,
  name = '',
  sourceId
}: {
  type?: DatasetCollectionTypeRead;
  name?: string;
  sourceId?: string;
}) {
  if (type === UNKNOWN_ENUM_VALUE) {
    return 'file/fill/file';
  }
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
