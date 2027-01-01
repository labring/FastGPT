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
import { DatasetDataMediaMetaSchema, type DatasetDataMediaMetaType } from './type';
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
    return 'file/fill/file' as const;
  }
  if (type === DatasetCollectionTypeEnum.folder) {
    return 'common/folderFill' as const;
  }
  if (type === DatasetCollectionTypeEnum.link) {
    return 'common/linkBlue' as const;
  }
  if (type === DatasetCollectionTypeEnum.virtual) {
    return 'file/fill/manual' as const;
  }
  if (type === DatasetCollectionTypeEnum.images) {
    return 'core/dataset/imageFill' as const;
  }
  if (type === DatasetCollectionTypeEnum.audio) {
    return 'file/fill/audio' as const;
  }
  if (type === DatasetCollectionTypeEnum.video) {
    return 'file/fill/video' as const;
  }
  return getSourceNameIcon({ sourceName: name, sourceId });
}

/** 判断集合类型是否为音视频媒体集合（单一事实源，供存储读取、解析与播放器复用）。 */
export function isMediaCollectionType(
  type?: DatasetCollectionTypeEnum | string
): type is DatasetCollectionTypeEnum.audio | DatasetCollectionTypeEnum.video {
  return type === DatasetCollectionTypeEnum.audio || type === DatasetCollectionTypeEnum.video;
}

/** 根据引用项的集合类型或来源文件后缀推导音视频类型，未携带媒体元数据时忽略旧文本集合。 */
export function resolveQuoteMediaType({
  collectionType,
  sourceId,
  sourceName,
  hasMediaMeta
}: {
  collectionType?: DatasetCollectionTypeEnum;
  sourceId?: string;
  sourceName?: string;
  hasMediaMeta: boolean;
}): 'audio' | 'video' | undefined {
  if (collectionType === DatasetCollectionTypeEnum.audio) return 'audio';
  if (collectionType === DatasetCollectionTypeEnum.video) return 'video';
  if (!hasMediaMeta) return undefined;
  const icon = getSourceNameIcon({ sourceId, sourceName: sourceName ?? '' });
  if (icon === 'file/fill/audio') return 'audio';
  if (icon === 'file/fill/video') return 'video';
  return undefined;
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
      return 'common/linkBlue' as const;
    }
  } catch {}

  return 'file/fill/file' as const;
}

export const predictDataLimitLength = (mode: TrainingModeEnum, data: { length: number }) => {
  if (mode === TrainingModeEnum.qa) return data.length * 20;
  if (mode === TrainingModeEnum.auto) return data.length * 5;
  if (mode === TrainingModeEnum.image) return data.length * 2;
  return data.length;
};

export const isDatasetFileObjectKey = (url: string) => /^(temp|chat|dataset)\//i.test(url);

/** 无额外 Buffer 分配地计算字符串 UTF-8 字节长度（Node 与浏览器通用，与 Buffer.byteLength 一致）。 */
export const utf8ByteLength = (str: string): number => {
  let bytes = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        // UTF-16 代理对对应 4 字节 UTF-8
        bytes += 4;
        i += 1;
      } else {
        // 孤立高代理按 U+FFFD 计 3 字节
        bytes += 3;
      }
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

/** 从分块 metadata 解析音视频片段时间区间（白名单裁剪，仅保留时间轴与标题）；非媒体分块或结构非法时返回 undefined。 */
export const parseDatasetDataMediaMeta = (
  metadata?: Record<string, unknown> | null
): DatasetDataMediaMetaType | undefined => {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const parsed = DatasetDataMediaMetaSchema.safeParse(metadata);
  if (!parsed.success) return undefined;
  return parsed.data;
};

/** 将非负秒数格式化为 `mm:ss`（满 1 小时为 `hh:mm:ss`）。 */
export const formatMediaSecondsToTime = (rawSeconds: number): string => {
  const totalSeconds = Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.floor(rawSeconds) : 0;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
};

/**
 * 实时格式化媒体片段的时间区间展示文案：
 * - 显式闭合区间（`endSeconds > startSeconds`）返回 `mm:ss - mm:ss`；
 * - 开放区间（`endSeconds <= startSeconds`，如末段缺失终点或纯文本降级 `0–0`）在已知 `mediaDuration > startSeconds` 时展示到片尾，否则展示起点时间。
 */
export const formatMediaTimeRange = ({
  startSeconds,
  endSeconds,
  mediaDuration
}: {
  startSeconds: number;
  endSeconds: number;
  mediaDuration?: number;
}): string => {
  const safeStart =
    Number.isFinite(startSeconds) && startSeconds > 0 ? Math.floor(startSeconds) : 0;
  const safeEnd = Number.isFinite(endSeconds) && endSeconds > 0 ? Math.floor(endSeconds) : 0;
  const startLabel = formatMediaSecondsToTime(safeStart);

  if (safeEnd > safeStart) {
    return `${startLabel} - ${formatMediaSecondsToTime(safeEnd)}`;
  }

  const safeDuration =
    typeof mediaDuration === 'number' && Number.isFinite(mediaDuration) && mediaDuration > safeStart
      ? Math.floor(mediaDuration)
      : 0;
  if (safeDuration > safeStart) {
    return `${startLabel} - ${formatMediaSecondsToTime(safeDuration)}`;
  }

  return startLabel;
};

/**
 * 将媒体分块的元数据（起止秒数、标题）与纯正文 `q` 统一拼装为带时间与标题的检索/上下文文本。
 * 非媒体分块原样返回 `q`，供系统 `default` 索引、重排与模型引用上下文共用同一事实源。
 */
export const formatMediaChunkContextText = ({
  q,
  metadata
}: {
  q: string;
  metadata?: Record<string, unknown> | null;
}): string => {
  const mediaMeta = parseDatasetDataMediaMeta(metadata);
  if (!mediaMeta) return q ?? '';

  const timeRange = `[${formatMediaTimeRange({
    startSeconds: mediaMeta.startSeconds,
    endSeconds: mediaMeta.endSeconds
  })}]`;
  const cleanTitle = (mediaMeta.title ?? '').trim();
  const header = cleanTitle ? `${timeRange} ${cleanTitle}` : timeRange;
  const normalizedContent = (q ?? '').replace(/^\r?\n+/, '');
  return normalizedContent ? `${header}\n${normalizedContent}` : header;
};
