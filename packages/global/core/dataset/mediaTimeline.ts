export type MediaSegmentItem = {
  id: string;
  chunkIndex: number;
  startSeconds: number;
  endSeconds: number;
  startTime: string;
  endTime: string;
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
      duration: number;
    };

/**
 * 将分段列表按时间顺序转为 Flex 轨道序列（含真实空隙占位），
 * 保证所有相邻分段在时间比例准确的前提下共享完全一致的像素间隙，避免绝对定位百分比取整或重叠导致的间隙不均。
 */
export const buildMediaTimelineTracks = (
  segments: MediaSegmentItem[],
  totalDuration: number
): MediaTimelineTrackItem[] => {
  if (segments.length === 0 || totalDuration <= 0) return [];
  const sorted = segments
    .map((segment, idx) => ({ segment, idx }))
    .sort(
      (a, b) =>
        a.segment.startSeconds - b.segment.startSeconds ||
        a.segment.chunkIndex - b.segment.chunkIndex ||
        a.idx - b.idx
    );

  const items: MediaTimelineTrackItem[] = [];
  let cursor = 0;

  for (const { segment, idx } of sorted) {
    const clampedStart = Math.min(totalDuration, Math.max(0, segment.startSeconds));
    const clampedEnd = Math.min(
      totalDuration,
      Math.max(
        clampedStart,
        segment.endSeconds > segment.startSeconds ? segment.endSeconds : clampedStart + 1
      )
    );

    if (clampedStart - cursor > 1) {
      items.push({
        kind: 'gap',
        key: `gap-${cursor}-${clampedStart}`,
        duration: clampedStart - cursor
      });
    }

    const effectiveStart = Math.max(cursor, clampedStart);
    const duration = Math.max(0.5, clampedEnd - effectiveStart);
    items.push({
      kind: 'segment',
      key: segment.id,
      segment,
      idx,
      duration
    });
    cursor = Math.max(cursor, clampedEnd);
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
};

export type StitchedClipTimeline = {
  clips: StitchedClipItem[];
  totalDuration: number;
};

/**
 * 将命中片段按时间顺序虚拟拼接为连续时间轴（不含未命中的视频空白区间），
 * 用于对话正文内联视频卡片：控制条总时长仅等于所有命中片段时长之和，跨段播放自动无缝续播。
 */
export const buildStitchedClipTimeline = (
  segments: MediaSegmentItem[],
  mediaDuration = 0
): StitchedClipTimeline => {
  if (segments.length === 0) return { clips: [], totalDuration: 0 };

  const sorted = segments
    .map((segment, originalIndex) => ({ segment, originalIndex }))
    .sort(
      (a, b) =>
        a.segment.startSeconds - b.segment.startSeconds ||
        a.segment.chunkIndex - b.segment.chunkIndex ||
        a.originalIndex - b.originalIndex
    );

  const clips: StitchedClipItem[] = [];
  let cursor = 0;

  sorted.forEach(({ segment }, index) => {
    const startSeconds = Math.max(0, segment.startSeconds);
    const rawEnd =
      segment.endSeconds > startSeconds
        ? segment.endSeconds
        : mediaDuration > startSeconds
          ? mediaDuration
          : startSeconds + 1;
    const endSeconds =
      mediaDuration > 0 ? Math.max(startSeconds, Math.min(rawEnd, mediaDuration)) : rawEnd;
    const duration = Math.max(0.5, endSeconds - startSeconds);
    const virtualStart = cursor;
    const virtualEnd = cursor + duration;

    clips.push({
      segment,
      index,
      startSeconds,
      endSeconds,
      duration,
      virtualStart,
      virtualEnd
    });
    cursor = virtualEnd;
  });

  return { clips, totalDuration: cursor };
};

/** 将虚拟拼接时间轴上的秒数映射为具体命中片段与原视频真实播放位置。 */
export const mapVirtualTimeToClip = (
  timeline: StitchedClipTimeline,
  virtualTime: number
): { clip: StitchedClipItem; mediaTime: number } | null => {
  const { clips, totalDuration } = timeline;
  if (clips.length === 0) return null;

  const clamped = Math.min(totalDuration, Math.max(0, virtualTime));
  const clip =
    clips.find((item, idx) =>
      idx === clips.length - 1 ? clamped <= item.virtualEnd : clamped < item.virtualEnd
    ) ?? clips[clips.length - 1];
  const offset = Math.max(0, Math.min(clip.duration, clamped - clip.virtualStart));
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
    clips.find((item) => mediaTime >= item.startSeconds && mediaTime <= item.endSeconds) ??
    clips[0];
  const clamped = Math.max(activeClip.startSeconds, Math.min(activeClip.endSeconds, mediaTime));
  return activeClip.virtualStart + (clamped - activeClip.startSeconds);
};
