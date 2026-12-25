export type MediaSegmentItem = {
  id: string;
  chunkIndex: number;
  startSeconds: number;
  endSeconds: number;
  title?: string;
  /** 为 true 时在完整时间轴中以置灰样式展示（例如引用抽屉里未被当前回答引用的片段）。 */
  muted?: boolean;
};

export type MediaTimelineTrackItem =
  | {
      kind: 'gap';
      key: string;
      duration: number;
    }
  | {
      kind: 'segment';
      key: string;
      segment: MediaSegmentItem;
      idx: number;
      startSeconds: number;
      endSeconds: number;
      duration: number;
      /** 当该片段时间区间已完全被更早片段覆盖时为 true，保留自身定位区间且不再重复计入播放时长。 */
      covered?: boolean;
    };

export type ResolvedMediaSegmentBounds = {
  startSeconds: number;
  endSeconds: number;
  duration: number;
  isOpenEnded: boolean;
};

const OPEN_SEGMENT_FALLBACK_SECONDS = 1;
const MIN_SEGMENT_DURATION_SECONDS = 0.5;

/**
 * 统一解析单个媒体片段的播放起止区间，供全片时间轴（full）、单段切片（slice）与多段拼接（clips）共用：
 * 1. `startSeconds` 归一为非负值并在已知 `mediaDuration` 时钳位至 `[0, mediaDuration]`；
 * 2. 显式闭合区间（`endSeconds > startSeconds`）取 `[startSeconds, endSeconds]`，并在存在更晚后段起点时收敛至不重叠；
 * 3. 开放区间（`endSeconds <= startSeconds`，如末段缺失/倒置终点或纯文本降级 `0–0`）：
 *    - 存在更晚后段起点 `nextStartSeconds > startSeconds` 时封口至 `nextStartSeconds`；
 *    - 否则在已知 `mediaDuration > startSeconds` 时延伸至片尾 `mediaDuration`；
 *    - 媒体时长尚未加载时以 `startSeconds + 1` 作为未知时长占位。
 */
export const resolveMediaSegmentBounds = ({
  startSeconds: rawStart,
  endSeconds: rawEnd,
  nextStartSeconds,
  mediaDuration = 0
}: {
  startSeconds: number;
  endSeconds: number;
  nextStartSeconds?: number;
  mediaDuration?: number;
}): ResolvedMediaSegmentBounds => {
  const safeDuration = Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : 0;
  const rawSafeStart = Number.isFinite(rawStart) && rawStart > 0 ? rawStart : 0;
  const startSeconds = safeDuration > 0 ? Math.min(safeDuration, rawSafeStart) : rawSafeStart;

  const hasLaterNext =
    typeof nextStartSeconds === 'number' &&
    Number.isFinite(nextStartSeconds) &&
    nextStartSeconds > startSeconds;
  const clampedNext = hasLaterNext
    ? safeDuration > 0
      ? Math.min(safeDuration, nextStartSeconds)
      : nextStartSeconds
    : undefined;

  const rawSafeEnd = Number.isFinite(rawEnd) && rawEnd > 0 ? rawEnd : 0;
  const isExplicitClosed = rawSafeEnd > rawSafeStart;

  let resolvedEnd: number;
  let isOpenEnded = false;

  if (isExplicitClosed) {
    const cappedByMedia = safeDuration > 0 ? Math.min(safeDuration, rawSafeEnd) : rawSafeEnd;
    resolvedEnd =
      clampedNext !== undefined && clampedNext > startSeconds
        ? Math.min(cappedByMedia, clampedNext)
        : cappedByMedia;
  } else if (clampedNext !== undefined && clampedNext > startSeconds) {
    resolvedEnd = clampedNext;
  } else if (safeDuration > startSeconds) {
    resolvedEnd = safeDuration;
    isOpenEnded = true;
  } else {
    resolvedEnd = startSeconds + OPEN_SEGMENT_FALLBACK_SECONDS;
    isOpenEnded = true;
  }

  const endSeconds = Math.max(startSeconds, resolvedEnd);
  return {
    startSeconds,
    endSeconds,
    duration: Math.max(MIN_SEGMENT_DURATION_SECONDS, endSeconds - startSeconds),
    isOpenEnded
  };
};

const findNextLaterStart = <T extends { startSeconds: number }>(
  sorted: ReadonlyArray<T>,
  currentIndex: number
): number | undefined => {
  const currentStart = Math.max(0, sorted[currentIndex].startSeconds);
  for (let i = currentIndex + 1; i < sorted.length; i += 1) {
    const candidate = Math.max(0, sorted[i].startSeconds);
    if (candidate > currentStart) return candidate;
  }
  return undefined;
};

/**
 * 基于 Pass 1 已解析好的有效终点，为非开放区间查找可安全截齐的后续更晚起点：
 * 仅当后续存在起点落在 `(currentStart, currentEffectiveEnd)` 且自身有效终点不早于 `currentEffectiveEnd`
 * （或本身无更晚起点、延伸至片尾）的片段时，才将当前段截齐至该后续起点；
 * 已被后续起点封口的中间缺终点片段不视为覆盖外层长段尾部，避免丢失外层长段的后半段有效内容。
 */
const findCoveringOverlapSplitStart = (
  entries: ReadonlyArray<{
    startSeconds: number;
    effectiveEndSeconds: number;
    extendsToMediaEnd: boolean;
  }>,
  currentIndex: number
): number | undefined => {
  const current = entries[currentIndex];
  for (let i = currentIndex + 1; i < entries.length; i += 1) {
    const candidate = entries[i];
    if (candidate.startSeconds <= current.startSeconds) continue;
    if (candidate.startSeconds >= current.effectiveEndSeconds) return undefined;
    if (
      candidate.extendsToMediaEnd ||
      candidate.effectiveEndSeconds >= current.effectiveEndSeconds
    ) {
      return candidate.startSeconds;
    }
  }
  return undefined;
};

type SortedSegmentRangeInput<T> = {
  item: T;
  originalIndex: number;
  startSeconds: number;
  rawEndSeconds?: number;
};

type EffectiveSegmentRange<T> = {
  item: T;
  originalIndex: number;
  startSeconds: number;
  endSeconds: number;
  extendsToMediaEnd: boolean;
};

/**
 * 解析落库与播放共用的两阶段有效边界求解器：
 * 1. Pass 1 先为每段独立解析有效终点：显式闭合段取自身终点，缺终点/倒置段若有更晚起点则封口至下一起点，
 *    仅无更晚起点的末段标记 `extendsToMediaEnd`；
 * 2. Pass 2 再基于同一组有效终点执行部分重叠截齐，确保中间缺终点短段与显式终点短段对外层长段产生完全一致的边界。
 */
const resolveEffectiveSegmentRanges = <T>({
  sorted,
  mediaDuration = 0,
  openTailFallbackSeconds = 0
}: {
  sorted: ReadonlyArray<SortedSegmentRangeInput<T>>;
  mediaDuration?: number;
  openTailFallbackSeconds?: number;
}): EffectiveSegmentRange<T>[] => {
  const safeDuration = Number.isFinite(mediaDuration) && mediaDuration > 0 ? mediaDuration : 0;

  const withEffectiveEnd = sorted.map((entry, idx) => {
    const startSeconds =
      safeDuration > 0 ? Math.min(safeDuration, entry.startSeconds) : entry.startSeconds;
    const isExplicitClosed =
      typeof entry.rawEndSeconds === 'number' &&
      Number.isFinite(entry.rawEndSeconds) &&
      entry.rawEndSeconds > entry.startSeconds;

    if (isExplicitClosed) {
      const cappedEnd =
        safeDuration > 0 ? Math.min(safeDuration, entry.rawEndSeconds!) : entry.rawEndSeconds!;
      return {
        ...entry,
        startSeconds,
        effectiveEndSeconds: Math.max(startSeconds, cappedEnd),
        extendsToMediaEnd: false
      };
    }

    const nextLaterStart = findNextLaterStart(sorted, idx);
    if (nextLaterStart !== undefined) {
      const cappedNext = safeDuration > 0 ? Math.min(safeDuration, nextLaterStart) : nextLaterStart;
      if (cappedNext > startSeconds) {
        return {
          ...entry,
          startSeconds,
          effectiveEndSeconds: cappedNext,
          extendsToMediaEnd: false
        };
      }
    }

    // 真正无更晚起点的末段开放区间：已知总时长时延伸至片尾；未知时长时由调用方决定保留 `start` 还是占位时长。
    const effectiveEndSeconds =
      safeDuration > startSeconds
        ? safeDuration
        : safeDuration > 0
          ? startSeconds
          : startSeconds + openTailFallbackSeconds;
    return {
      ...entry,
      startSeconds,
      effectiveEndSeconds,
      extendsToMediaEnd: true
    };
  });

  return withEffectiveEnd.map((entry, idx) => {
    if (entry.extendsToMediaEnd) {
      return {
        item: entry.item,
        originalIndex: entry.originalIndex,
        startSeconds: entry.startSeconds,
        endSeconds: entry.effectiveEndSeconds,
        extendsToMediaEnd: true
      };
    }
    const splitStart = findCoveringOverlapSplitStart(withEffectiveEnd, idx);
    const endSeconds =
      splitStart !== undefined
        ? Math.max(entry.startSeconds, Math.min(entry.effectiveEndSeconds, splitStart))
        : entry.effectiveEndSeconds;
    return {
      item: entry.item,
      originalIndex: entry.originalIndex,
      startSeconds: entry.startSeconds,
      endSeconds,
      extendsToMediaEnd: false
    };
  });
};

/**
 * 在解析落库阶段统一规整多段媒体区间，保证落库元数据与播放时间轴语义完全一致：
 * - 按 `startSeconds` 升序排列（同起点按原顺序稳定排序）；
 * - 缺失终点或终点倒置（`endSeconds <= startSeconds`）：存在更晚后段时封口至下一段起点；末段保留 `endSeconds = startSeconds`（语义为延伸至片尾）；
 * - 部分重叠（后续更晚起点且其有效终点延伸至/超过当前终点）：将前段终点收敛至后段起点；嵌套短段（含缺终点被下一起点封口的嵌套短段）不截断外层长段；
 * - 同起点或跨段覆盖：后段延伸超出已覆盖区间时顺延其起点至已覆盖终点；完全被更早片段包含或与前段区间相等时保留自身定位区间（不压成零长度且不丢正文），播放层按并集只计一次。
 */
export const normalizeMediaSegmentRanges = <
  T extends { startSeconds: number; endSeconds?: number }
>(
  items: ReadonlyArray<T>
): Array<Omit<T, 'startSeconds' | 'endSeconds'> & { startSeconds: number; endSeconds: number }> => {
  if (items.length === 0) return [];

  const sorted: SortedSegmentRangeInput<T>[] = items
    .map((item, originalIndex) => {
      const startSeconds =
        Number.isFinite(item.startSeconds) && item.startSeconds > 0
          ? Math.floor(item.startSeconds)
          : 0;
      const rawEndSeconds =
        typeof item.endSeconds === 'number' &&
        Number.isFinite(item.endSeconds) &&
        item.endSeconds > 0
          ? Math.floor(item.endSeconds)
          : undefined;
      return {
        item,
        originalIndex,
        startSeconds,
        rawEndSeconds
      };
    })
    .sort((a, b) => a.startSeconds - b.startSeconds || a.originalIndex - b.originalIndex);

  const effective = resolveEffectiveSegmentRanges({
    sorted,
    openTailFallbackSeconds: 0
  });
  const normalized = effective.map((entry) => ({
    ...entry.item,
    startSeconds: entry.startSeconds,
    endSeconds: entry.endSeconds
  }));

  // 维护单调已覆盖终点：
  // - 同起点/重叠且后段超出已覆盖区间时顺延其起点至已覆盖终点，消除重复计时；
  // - 开放尾段（`extendsToMediaEnd`）视作覆盖至片尾（Infinity），避免后续同起点闭合段顺延出新的更晚起点反向截断该开放尾段；
  // - 完全被前序覆盖（同区间或长段包含短段）时保留自身真实起止定位，由播放时间轴按并集去重计时。
  let coveredEnd = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const curr = normalized[i];
    if (effective[i].extendsToMediaEnd) {
      if (coveredEnd < Infinity && curr.startSeconds < coveredEnd) {
        curr.startSeconds = coveredEnd;
        curr.endSeconds = coveredEnd;
      }
      coveredEnd = Infinity;
      continue;
    }
    if (curr.endSeconds > curr.startSeconds) {
      if (curr.startSeconds < coveredEnd && curr.endSeconds > coveredEnd) {
        curr.startSeconds = coveredEnd;
      }
      if (curr.endSeconds > coveredEnd) {
        coveredEnd = curr.endSeconds;
      }
    } else if (curr.startSeconds < coveredEnd) {
      curr.startSeconds = coveredEnd;
      curr.endSeconds = coveredEnd;
    }
  }

  return normalized;
};

type PlannedTimelineSegment = {
  segment: MediaSegmentItem;
  originalIndex: number;
  /** 对外展示、定位与播放的起止秒数（被前序完全覆盖时保留其真实区间，不压扁为前段终点）。 */
  startSeconds: number;
  endSeconds: number;
  /** 计入时间轴/拼接总时长的净播放秒数；被前序区间完全覆盖时为 0。 */
  playDuration: number;
  coveredByPrevious: boolean;
};

/**
 * 统一规划全片时间轴（full）与多段拼接（clips）的播放覆盖区间：
 * - 与 `normalizeMediaSegmentRanges` 复用同一两阶段有效边界求解器；
 * - 所有片段的 ID、正文与定位区间均被保留；
 * - 同起点相等、长段在前包含短段、短段在前及三段嵌套（含中间段缺终点）场景按时间并集只计一次播放时长，避免回跳或丢失区间。
 */
const resolveTimelineSegmentPlan = (
  segments: ReadonlyArray<MediaSegmentItem>,
  mediaDuration = 0
): PlannedTimelineSegment[] => {
  if (segments.length === 0) return [];

  const sorted: SortedSegmentRangeInput<MediaSegmentItem>[] = segments
    .map((segment, originalIndex) => ({
      item: segment,
      originalIndex,
      startSeconds:
        Number.isFinite(segment.startSeconds) && segment.startSeconds > 0
          ? segment.startSeconds
          : 0,
      rawEndSeconds:
        Number.isFinite(segment.endSeconds) && segment.endSeconds > 0
          ? segment.endSeconds
          : undefined
    }))
    .sort(
      (a, b) =>
        a.startSeconds - b.startSeconds ||
        a.item.chunkIndex - b.item.chunkIndex ||
        a.originalIndex - b.originalIndex
    );

  const intrinsic = resolveEffectiveSegmentRanges({
    sorted,
    mediaDuration,
    openTailFallbackSeconds: OPEN_SEGMENT_FALLBACK_SECONDS
  });

  const planned: PlannedTimelineSegment[] = [];
  let coveredEnd = 0;

  for (let i = 0; i < intrinsic.length; i += 1) {
    const { item: segment, originalIndex, startSeconds, endSeconds } = intrinsic[i];
    if (i > 0 && endSeconds <= coveredEnd) {
      planned.push({
        segment,
        originalIndex,
        startSeconds,
        endSeconds,
        playDuration: 0,
        coveredByPrevious: true
      });
      continue;
    }

    const effectiveStart = i > 0 ? Math.max(coveredEnd, startSeconds) : startSeconds;
    const effectiveEnd = Math.max(effectiveStart, endSeconds);
    const rawSpan = effectiveEnd - effectiveStart;
    const playDuration =
      rawSpan > 0 ? Math.max(MIN_SEGMENT_DURATION_SECONDS, rawSpan) : MIN_SEGMENT_DURATION_SECONDS;

    planned.push({
      segment,
      originalIndex,
      startSeconds: effectiveStart,
      endSeconds: effectiveEnd,
      playDuration,
      coveredByPrevious: false
    });
    coveredEnd = Math.max(coveredEnd, effectiveEnd);
  }

  return planned;
};

/**
 * 将分段列表按时间顺序转为 Flex 轨道序列（含真实空隙占位），
 * 与 `buildStitchedClipTimeline`、`resolveMediaSegmentBounds` 共用同一套并集覆盖语义。
 */
export const buildMediaTimelineTracks = (
  segments: MediaSegmentItem[],
  totalDuration: number
): MediaTimelineTrackItem[] => {
  if (segments.length === 0 || totalDuration <= 0) return [];
  const planned = resolveTimelineSegmentPlan(segments, totalDuration);
  const items: MediaTimelineTrackItem[] = [];
  let cursor = 0;

  for (const entry of planned) {
    if (entry.coveredByPrevious) {
      items.push({
        kind: 'segment',
        key: entry.segment.id,
        segment: entry.segment,
        idx: entry.originalIndex,
        startSeconds: entry.startSeconds,
        endSeconds: entry.endSeconds,
        duration: 0,
        covered: true
      });
      continue;
    }

    if (entry.startSeconds - cursor > 1) {
      items.push({
        kind: 'gap',
        key: `gap-${cursor}-${entry.startSeconds}`,
        duration: entry.startSeconds - cursor
      });
    }

    items.push({
      kind: 'segment',
      key: entry.segment.id,
      segment: entry.segment,
      idx: entry.originalIndex,
      startSeconds: entry.startSeconds,
      endSeconds: entry.endSeconds,
      duration: entry.playDuration
    });
    cursor = Math.max(cursor, entry.endSeconds);
  }

  if (totalDuration - cursor > 1) {
    items.push({
      kind: 'gap',
      key: `gap-tail-${cursor}`,
      duration: totalDuration - cursor
    });
  }

  return items;
};

export type StitchedClipItem = {
  segment: MediaSegmentItem;
  index: number;
  startSeconds: number;
  endSeconds: number;
  duration: number;
  virtualStart: number;
  virtualEnd: number;
  /** 为 true 时表示该引文时间段已完全包含在前序拼接区间内：保留点击定位与高亮，不重复累加总时长或回跳播放。 */
  coveredByPrevious?: boolean;
};

export type StitchedClipTimeline = {
  clips: StitchedClipItem[];
  totalDuration: number;
};

const mapCoveredMediaTimeToVirtual = (
  mediaTime: number,
  playableClips: ReadonlyArray<StitchedClipItem>
): number => {
  for (const prev of playableClips) {
    if (mediaTime <= prev.startSeconds) return prev.virtualStart;
    if (mediaTime <= prev.endSeconds) {
      const span = Math.max(0, prev.virtualEnd - prev.virtualStart);
      return prev.virtualStart + Math.min(span, mediaTime - prev.startSeconds);
    }
  }
  return playableClips[playableClips.length - 1]?.virtualEnd ?? 0;
};

/**
 * 将命中片段按时间顺序虚拟拼接为连续时间轴（不含未命中的视频空白区间），
 * 与 `buildMediaTimelineTracks` 共用 `resolveTimelineSegmentPlan` 并集覆盖语义，避免缺终点、同起点或包含片段重复计时与回跳。
 */
export const buildStitchedClipTimeline = (
  segments: MediaSegmentItem[],
  mediaDuration = 0
): StitchedClipTimeline => {
  if (segments.length === 0) return { clips: [], totalDuration: 0 };

  const planned = resolveTimelineSegmentPlan(segments, mediaDuration);
  const clips: StitchedClipItem[] = [];
  const playableClips: StitchedClipItem[] = [];
  let cursor = 0;

  planned.forEach((entry, index) => {
    if (entry.coveredByPrevious) {
      const virtualStart = mapCoveredMediaTimeToVirtual(entry.startSeconds, playableClips);
      const virtualEnd = mapCoveredMediaTimeToVirtual(entry.endSeconds, playableClips);
      clips.push({
        segment: entry.segment,
        index,
        startSeconds: entry.startSeconds,
        endSeconds: entry.endSeconds,
        duration: 0,
        virtualStart,
        virtualEnd: Math.max(virtualStart, virtualEnd),
        coveredByPrevious: true
      });
      return;
    }

    const virtualStart = cursor;
    const virtualEnd = cursor + entry.playDuration;
    const clip: StitchedClipItem = {
      segment: entry.segment,
      index,
      startSeconds: entry.startSeconds,
      endSeconds: entry.endSeconds,
      duration: entry.playDuration,
      virtualStart,
      virtualEnd,
      coveredByPrevious: false
    };
    clips.push(clip);
    playableClips.push(clip);
    cursor = virtualEnd;
  });

  return { clips, totalDuration: cursor };
};

/** 将虚拟拼接时间轴上的秒数映射为具体命中片段与原视频真实播放位置（跳过已被前序覆盖的零时长引用）。 */
export const mapVirtualTimeToClip = (
  timeline: StitchedClipTimeline,
  virtualTime: number
): { clip: StitchedClipItem; mediaTime: number } | null => {
  const { clips, totalDuration } = timeline;
  const playableClips = clips.filter((item) => !item.coveredByPrevious && item.duration > 0);
  const candidates = playableClips.length > 0 ? playableClips : clips;
  if (candidates.length === 0) return null;

  const clamped = Math.min(totalDuration, Math.max(0, virtualTime));
  const clip =
    candidates.find((item, idx) =>
      idx === candidates.length - 1 ? clamped <= item.virtualEnd : clamped < item.virtualEnd
    ) ?? candidates[candidates.length - 1];
  const span = Math.max(0, clip.virtualEnd - clip.virtualStart);
  const offset = Math.max(0, Math.min(span, clamped - clip.virtualStart));
  const mediaTime = Math.min(clip.endSeconds, clip.startSeconds + offset);

  return { clip, mediaTime };
};

/** 将原视频当前播放时间映射回虚拟拼接时间轴上的秒数。 */
export const mapMediaTimeToVirtualTime = ({
  timeline,
  activeClipId,
  mediaTime
}: {
  timeline: StitchedClipTimeline;
  activeClipId: string | undefined;
  mediaTime: number;
}): number => {
  const { clips } = timeline;
  if (clips.length === 0) return 0;

  const activeClip =
    (activeClipId ? clips.find((item) => item.segment.id === activeClipId) : undefined) ??
    clips.find((item) => !item.coveredByPrevious && item.duration > 0) ??
    clips[0];
  const virtualSpan = Math.max(0, activeClip.virtualEnd - activeClip.virtualStart);
  const clampedOffset = Math.max(0, Math.min(virtualSpan, mediaTime - activeClip.startSeconds));
  return activeClip.virtualStart + clampedOffset;
};
