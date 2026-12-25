import { normalizeEntityId } from '../../common/string/entityId';
import type { SearchDataResponseQuoteListItemType } from './type';
import { parseDatasetDataMediaMeta, resolveQuoteMediaType } from './utils';

export const MEDIA_CITE_IDS_ATTR = 'data-cite-ids';
export const MEDIA_CITE_IDS_HAST_PROP = 'dataCiteIds';

export type MediaCitationSegment = {
  id: string;
  chunkIndex: number;
  startSeconds: number;
  endSeconds: number;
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

const OBJECT_ID_REGEX = /[0-9a-f]{24}/gi;
const MEDIA_CITE_ATTR_CHECK_REGEX = /\bdata-cite-ids\s*=/i;

/**
 * 匹配携带 `data-cite-ids` 属性的 `<video>` / `<audio>` 媒体引用标签（兼容自闭合、空白闭合、短回退文本闭合及未闭合形态），
 * 严禁匹配不带 `data-cite-ids` 的普通外链 `<video src="...">` / `<audio src="...">`。
 */
const MEDIA_CITE_TAG_REGEX =
  /<(video|audio)\b([^>]*\bdata-cite-ids\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*)(?:\/>|>(?:[^<]{0,200}<\/\1\s*>)?)/gi;

/** 匹配流式末尾尚未闭合的媒体引用标签残片，供剥离与流式隐藏复用。 */
const TRAILING_INCOMPLETE_MEDIA_CITE_TAG_REGEX =
  /<(?:video|audio)\b[^>]*\bdata-cite-ids(?:\s*=[^>]*)?$/i;

/**
 * 解析、规范化并去重 24 位十六进制引文 ID（统一小写，保留首次出现顺序）。
 * 支持字符串（逗号/空白/换行分隔）或字符串数组输入。
 */
export const normalizeMediaCiteIds = (raw?: string | readonly string[] | null): string[] => {
  if (!raw) return [];
  const source = typeof raw === 'string' ? raw : raw.join(',');
  const matches = source.match(OBJECT_ID_REGEX);
  if (!matches) return [];
  return Array.from(new Set(matches.map((id) => normalizeEntityId(id))));
};

/**
 * 从回答正文中提取全部 `<video data-cite-ids="...">` / `<audio data-cite-ids="...">` 媒体引用 ID（去重、小写）。
 * 供历史消息、引用鉴权、totalQuoteList 推导与渲染校验共用同一规则。
 */
export const extractMediaCiteIdsFromText = (text: string): string[] => {
  if (!text) return [];

  const ids = new Set<string>();
  for (const match of text.matchAll(MEDIA_CITE_TAG_REGEX)) {
    const rawAttrVal = match[3] ?? match[4] ?? match[5] ?? '';
    for (const id of normalizeMediaCiteIds(rawAttrVal)) {
      ids.add(id);
    }
  }
  return Array.from(ids);
};

/**
 * 从文本中剥离所有媒体引用标签（含闭合、自闭合与流式尾部残缺标签），
 * 同时保留普通外链 `<video src="...">` / `<audio src="...">` 与正文换行结构。
 */
export const stripMediaCiteTags = (text: string): string => {
  if (!text) return '';

  const leadingLineRe = new RegExp(
    `^(?:[ \\t]*${MEDIA_CITE_TAG_REGEX.source}[ \\t]*\\r?\\n)+`,
    'gi'
  );
  const ownLineRe = new RegExp(
    `(?:\\r?\\n[ \\t]*)${MEDIA_CITE_TAG_REGEX.source}[ \\t]*(?=\\r?\\n|$)`,
    'gi'
  );
  const inlineRe = new RegExp(MEDIA_CITE_TAG_REGEX.source, 'gi');

  return text
    .replace(leadingLineRe, '')
    .replace(ownLineRe, '')
    .replace(inlineRe, '')
    .replace(TRAILING_INCOMPLETE_MEDIA_CITE_TAG_REGEX, '');
};

/**
 * 检测文本末尾是否存在尚未完整的 `<video data-cite-ids=...>` / `<audio data-cite-ids=...>` 流式残片，
 * 返回残片起始下标供流式 Markdown 隐藏，避免原始 HTML 属性在打字过程中闪烁。
 */
export const findIncompleteMediaCiteTagTailStart = (text: string, maxLength = 2048): number => {
  if (!text) return -1;
  const windowStart = Math.max(0, text.length - maxLength);
  const tail = text.slice(windowStart);
  const lastLt = tail.lastIndexOf('<');
  if (lastLt === -1) return -1;

  const checkOpenedMediaCiteTail = (startInTail: number): number => {
    const slice = tail.slice(startInTail);
    const openMatch = slice.match(/^<(video|audio)\b([^>]*)>([\s\S]*)$/i);
    if (!openMatch) return -1;
    const tagName = openMatch[1].toLowerCase();
    const attrs = openMatch[2];
    const afterOpen = openMatch[3];
    if (!MEDIA_CITE_ATTR_CHECK_REGEX.test(attrs)) return -1;
    if (attrs.trimEnd().endsWith('/')) return -1;
    if (!afterOpen || /^\s*$/.test(afterOpen)) {
      return windowStart + startInTail;
    }
    const closePrefix = `</${tagName}>`;
    const trimmedAfter = afterOpen.trimStart().toLowerCase();
    if (
      trimmedAfter &&
      (closePrefix.startsWith(trimmedAfter) ||
        new RegExp(`^<\\/${tagName}\\s*$`, 'i').test(trimmedAfter))
    ) {
      return windowStart + startInTail;
    }
    return -1;
  };

  const candidate = tail.slice(lastLt);
  if (candidate.includes('>')) {
    return checkOpenedMediaCiteTail(lastLt);
  }

  // 起始标签已完整闭合，末尾正在流式输出半截结束标签（如 `</`、`</vid`、`</audio `）。
  if (candidate.startsWith('</')) {
    const prevLt = tail.lastIndexOf('<', lastLt - 1);
    if (prevLt !== -1) {
      return checkOpenedMediaCiteTail(prevLt);
    }
    return -1;
  }

  const lower = candidate.toLowerCase();
  if (
    '<video'.startsWith(lower) ||
    '<audio'.startsWith(lower) ||
    (/^<(?:video|audio)(?:\s[\s\S]*)?$/i.test(candidate) && !/\bsrc\s*=/i.test(candidate))
  ) {
    return windowStart + lastLt;
  }

  return -1;
};

/**
 * 流式媒体引用标签过滤器（关闭引用展示时使用）：
 * - 精准剥离跨分片切分的 `<video data-cite-ids="..."></video>` / `<audio data-cite-ids="..."></audio>`；
 * - 对不携带 `data-cite-ids` 的普通外链 `<video src="...">` / `<audio src="...">` 原样透传。
 */
export const createMediaCiteTagStreamFilter = (maxBufferLength = 4096) => {
  let buffer = '';
  let lastEmittedAtLineStart = true;
  let pendingDropBreak: 'none' | 'crlf' | 'lf' = 'none';

  const recordEmitted = (emitted: string): string => {
    if (emitted.length > 0) {
      lastEmittedAtLineStart = emitted.endsWith('\n');
    }
    return emitted;
  };

  const feed = ({
    text,
    retainDatasetCite,
    isStreamEnd
  }: {
    text: string;
    retainDatasetCite: boolean;
    isStreamEnd: boolean;
  }): string => {
    if (retainDatasetCite) {
      return recordEmitted(text);
    }

    let incoming = text;
    if (pendingDropBreak !== 'none' && incoming.length > 0) {
      if (pendingDropBreak === 'crlf') {
        if (incoming.startsWith('\r\n')) {
          incoming = incoming.slice(2);
          pendingDropBreak = 'none';
        } else if (incoming.startsWith('\r')) {
          incoming = incoming.slice(1);
          pendingDropBreak = 'lf';
        } else if (incoming.startsWith('\n')) {
          incoming = incoming.slice(1);
          pendingDropBreak = 'none';
        } else {
          pendingDropBreak = 'none';
        }
      } else if (pendingDropBreak === 'lf') {
        if (incoming.startsWith('\n')) {
          incoming = incoming.slice(1);
        }
        pendingDropBreak = 'none';
      }
    }

    if (!buffer && !incoming.includes('<')) {
      return recordEmitted(incoming);
    }

    const buf = buffer + incoming;
    buffer = '';

    let out = '';
    let pos = 0;

    const currentAtLineStart = () => (out.length > 0 ? out.endsWith('\n') : lastEmittedAtLineStart);

    const consumeAdjacentLineBreak = (nextPos: number): number => {
      if (out.endsWith('\r\n')) {
        out = out.slice(0, -2);
        return nextPos;
      }
      if (out.endsWith('\n')) {
        out = out.slice(0, -1);
        return nextPos;
      }
      if (!currentAtLineStart()) {
        return nextPos;
      }
      if (buf.startsWith('\r\n', nextPos)) {
        return nextPos + 2;
      }
      if (buf.startsWith('\n', nextPos)) {
        return nextPos + 1;
      }
      if (buf.startsWith('\r', nextPos)) {
        if (nextPos + 1 === buf.length) {
          pendingDropBreak = 'lf';
        }
        return nextPos + 1;
      }
      if (nextPos === buf.length) {
        pendingDropBreak = 'crlf';
      }
      return nextPos;
    };

    while (pos < buf.length) {
      const ltIdx = buf.indexOf('<', pos);
      if (ltIdx === -1) {
        out += buf.slice(pos);
        break;
      }

      out += buf.slice(pos, ltIdx);
      const rest = buf.slice(ltIdx);
      const lowerRest = rest.toLowerCase();

      if (rest.length < 6) {
        if ('<video'.startsWith(lowerRest) || '<audio'.startsWith(lowerRest)) {
          buffer = rest;
          break;
        }
        out += '<';
        pos = ltIdx + 1;
        continue;
      }

      const isVideo = lowerRest.startsWith('<video');
      const isAudio = lowerRest.startsWith('<audio');
      if (!isVideo && !isAudio) {
        out += '<';
        pos = ltIdx + 1;
        continue;
      }

      if (rest.length === 6) {
        buffer = rest;
        break;
      }

      if (!/[\s/>]/.test(rest[6])) {
        out += rest.slice(0, 6);
        pos = ltIdx + 6;
        continue;
      }

      const tagName = isVideo ? 'video' : 'audio';
      const gtIdx = rest.indexOf('>');
      if (gtIdx === -1) {
        if (rest.length >= maxBufferLength) {
          if (!MEDIA_CITE_ATTR_CHECK_REGEX.test(rest)) {
            out += rest;
          }
          break;
        }
        buffer = rest;
        break;
      }

      const openTag = rest.slice(0, gtIdx + 1);
      if (!MEDIA_CITE_ATTR_CHECK_REGEX.test(openTag)) {
        out += openTag;
        pos = ltIdx + gtIdx + 1;
        continue;
      }

      if (openTag.endsWith('/>')) {
        pos = consumeAdjacentLineBreak(ltIdx + gtIdx + 1);
        continue;
      }

      const afterOpen = rest.slice(gtIdx + 1);
      const closeRe = new RegExp(`^[^<]{0,200}<\\/${tagName}\\s*>`, 'i');
      const closeMatch = afterOpen.match(closeRe);
      if (closeMatch) {
        pos = consumeAdjacentLineBreak(ltIdx + gtIdx + 1 + closeMatch[0].length);
        continue;
      }

      const nextLt = afterOpen.indexOf('<');
      if (nextLt !== -1) {
        const afterNextLt = afterOpen.slice(nextLt).toLowerCase();
        const closePrefix = `</${tagName}>`;
        if (
          nextLt <= 200 &&
          (closePrefix.startsWith(afterNextLt) ||
            new RegExp(`^<\\/${tagName}\\s*$`, 'i').test(afterNextLt))
        ) {
          buffer = rest;
          break;
        }
        // 后方已出现非配对标签，视为未闭合媒体引用标签，立即剥离起始标签并继续处理后续文本。
        pos = consumeAdjacentLineBreak(ltIdx + gtIdx + 1);
        continue;
      }

      // 起始标签已结束，若后面尚为空白或未输出正文则短暂等待配对结束标签 `</video>` / `</audio>`。
      if (afterOpen.length <= 16 && /^\s*$/.test(afterOpen)) {
        buffer = rest;
        break;
      }

      // 起始标签后已直接出现非空白正文，不再阻塞流输出，直接剥离起始标签。
      pos = consumeAdjacentLineBreak(ltIdx + gtIdx + 1);
    }

    if (isStreamEnd && buffer) {
      out += stripMediaCiteTags(buffer);
      buffer = '';
    }

    return recordEmitted(out);
  };

  return { feed };
};

/**
 * 从当前消息权威引用列表中构建可播放音视频引文查找表，供文中 `<video>` / `<audio>` 引用标签校验与渲染。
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

    const key = normalizeEntityId(item.id);
    if (!map.has(key)) {
      map.set(key, {
        id: item.id,
        chunkIndex: typeof item.chunkIndex === 'number' ? item.chunkIndex : 0,
        collectionId: item.collectionId,
        sourceName: item.sourceName,
        mediaType,
        startSeconds: mediaMeta.startSeconds,
        endSeconds: mediaMeta.endSeconds,
        title: mediaMeta.title
      });
    }
  }

  return map.size > 0 ? map : undefined;
};

/**
 * 将模型在单个媒体引用标签中声明的引文 ID 解析并按 collectionId 融合分组；
 * 非法、编造或非音视频 ID 自动忽略，同文件多片段按开始时间与分块顺序升序排列。
 */
export const resolveMediaCitationGroups = (
  ids: readonly string[],
  quoteMap?: ReadonlyMap<string, MediaCitationQuoteItem>
): MediaCitationGroup[] => {
  if (!ids.length || !quoteMap || quoteMap.size === 0) return [];

  const normalizedIds = normalizeMediaCiteIds(ids);
  const groupMap = new Map<string, MediaCitationGroup>();
  for (const normalizedId of normalizedIds) {
    const item = quoteMap.get(normalizedId);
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

    if (!group.segments.some((seg) => normalizeEntityId(seg.id) === normalizedId)) {
      group.segments.push({
        id: item.id,
        chunkIndex: item.chunkIndex,
        startSeconds: item.startSeconds,
        endSeconds: item.endSeconds,
        title: item.title
      });
    }
  }

  return Array.from(groupMap.values()).map((group) => ({
    ...group,
    segments: [...group.segments].sort(
      (a, b) => a.startSeconds - b.startSeconds || a.chunkIndex - b.chunkIndex
    )
  }));
};
