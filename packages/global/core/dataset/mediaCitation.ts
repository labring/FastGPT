import type { SearchDataResponseQuoteListItemType } from './type';
import { parseDatasetDataMediaMeta, resolveQuoteMediaType } from './utils';

export type MediaCitationSegment = {
  id: string;
  chunkIndex: number;
  startSeconds: number;
  endSeconds: number;
  startTime: string;
  endTime: string;
  title?: string;
};

export type MediaCitationQuoteItem = MediaCitationSegment & {
  collectionId: string;
  sourceName: string;
  mediaType: 'audio' | 'video';
};

export type MediaCitationGroup = {
  collectionId: string;
  sourceName: string;
  mediaType: 'audio' | 'video';
  segments: MediaCitationSegment[];
};

const OBJECT_ID_REGEX = /[a-f0-9]{24}/gi;

/**
 * 从 ```media-cite 代码块正文中提取去重后的 24 位引文 ID（兼容换行、逗号、列表符或 JSON 数组写法）。
 */
export const parseMediaCiteBlockIds = (rawText: string): string[] => {
  if (!rawText) return [];
  const matches = rawText.match(OBJECT_ID_REGEX);
  if (!matches) return [];
  return Array.from(new Set(matches.map((id) => id.toLowerCase())));
};

/**
 * 从当前消息权威引用列表中构建可播放音视频引文查找表，供文中 media-cite 代码块校验与渲染。
 */
export const buildMediaQuoteMap = (
  quoteList?: SearchDataResponseQuoteListItemType[]
): ReadonlyMap<string, MediaCitationQuoteItem> | undefined => {
  if (!quoteList || quoteList.length === 0) return undefined;

  const map = new Map<string, MediaCitationQuoteItem>();
  for (const item of quoteList) {
    if (!item?.id || !item.collectionId) continue;
    const mediaMeta = parseDatasetDataMediaMeta(item.metadata);
    if (!mediaMeta) continue;

    const mediaType = resolveQuoteMediaType({
      collectionType: item.collectionType,
      sourceId: item.sourceId,
      sourceName: item.sourceName,
      hasMediaMeta: true
    });
    if (!mediaType) continue;

    const key = item.id.toLowerCase();
    if (!map.has(key)) {
      map.set(key, {
        id: item.id,
        chunkIndex: typeof item.chunkIndex === 'number' ? item.chunkIndex : 0,
        collectionId: item.collectionId,
        sourceName: item.sourceName,
        mediaType,
        startSeconds: mediaMeta.startSeconds,
        endSeconds: mediaMeta.endSeconds,
        startTime: mediaMeta.startTime,
        endTime: mediaMeta.endTime,
        title: mediaMeta.title
      });
    }
  }

  return map.size > 0 ? map : undefined;
};

/**
 * 将模型在单个 media-cite 块中声明的引文 ID 解析并按 collectionId 融合分组；
 * 非法、编造或非音视频 ID 自动忽略，同文件多片段按开始时间升序排列。
 */
export const resolveMediaCitationGroups = (
  ids: string[],
  quoteMap?: ReadonlyMap<string, MediaCitationQuoteItem>
): MediaCitationGroup[] => {
  if (!ids.length || !quoteMap || quoteMap.size === 0) return [];

  const groupMap = new Map<string, MediaCitationGroup>();
  for (const rawId of ids) {
    const item = quoteMap.get(rawId.toLowerCase());
    if (!item) continue;

    let group = groupMap.get(item.collectionId);
    if (!group) {
      group = {
        collectionId: item.collectionId,
        sourceName: item.sourceName,
        mediaType: item.mediaType,
        segments: []
      };
      groupMap.set(item.collectionId, group);
    }

    if (!group.segments.some((seg) => seg.id === item.id)) {
      group.segments.push({
        id: item.id,
        chunkIndex: item.chunkIndex,
        startSeconds: item.startSeconds,
        endSeconds: item.endSeconds,
        startTime: item.startTime,
        endTime: item.endTime,
        title: item.title
      });
    }
  }

  return Array.from(groupMap.values()).map((group) => ({
    ...group,
    segments: [...group.segments].sort((a, b) => a.startSeconds - b.startSeconds)
  }));
};
