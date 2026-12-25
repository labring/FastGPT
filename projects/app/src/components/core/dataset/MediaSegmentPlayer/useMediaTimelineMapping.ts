import { useCallback, useMemo, useRef, useState } from 'react';
import { formatMediaSecondsToTime, formatMediaTimeRange } from '@fastgpt/global/core/dataset/utils';
import {
  buildMediaTimelineTracks,
  buildStitchedClipTimeline,
  mapMediaTimeToVirtualTime,
  mapVirtualTimeToClip,
  resolveMediaSegmentBounds,
  type MediaSegmentItem
} from '@fastgpt/global/core/dataset/mediaTimeline';

type DragTargetState = {
  mediaTime: number;
  virtualTime?: number;
  clipId?: string;
};

/**
 * 负责播放器的时间映射与拖动跳播（full / slice / clips 三模式共用统一区间语义）：
 * - 计算虚拟拼接时间轴、单段有效起止边界、全片分段轨道与当前进度百分比；
 * - 管理进度条指针拖拽与悬停预览，提交最终 seek 目标，不直接持有媒体元素生命周期。
 */
export const useMediaTimelineMapping = ({
  mode,
  segments,
  activeSegmentId,
  startSeconds,
  endSeconds,
  title,
  mediaDuration,
  currentTime,
  onCommitSeek
}: {
  mode: 'full' | 'slice' | 'clips';
  segments: MediaSegmentItem[];
  activeSegmentId?: string;
  startSeconds: number;
  endSeconds: number;
  title?: string;
  mediaDuration: number;
  currentTime: number;
  onCommitSeek: (targetTime: number, clipId?: string) => void;
}) => {
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const [hoverScrub, setHoverScrub] = useState<{ ratio: number; label: string } | null>(null);
  const [dragTarget, setDragTarget] = useState<DragTargetState | null>(null);

  const stitchedTimeline = useMemo(
    () =>
      mode === 'clips'
        ? buildStitchedClipTimeline(segments, mediaDuration)
        : { clips: [], totalDuration: 0 },
    [mediaDuration, mode, segments]
  );

  const activeClipIndex = useMemo(() => {
    if (mode !== 'clips' || stitchedTimeline.clips.length === 0) return -1;
    if (activeSegmentId) {
      const idx = stitchedTimeline.clips.findIndex((item) => item.segment.id === activeSegmentId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [activeSegmentId, mode, stitchedTimeline.clips]);

  const activeClip = activeClipIndex >= 0 ? stitchedTimeline.clips[activeClipIndex] : undefined;

  const sliceBounds = useMemo(
    () =>
      resolveMediaSegmentBounds({
        startSeconds,
        endSeconds,
        mediaDuration
      }),
    [endSeconds, mediaDuration, startSeconds]
  );

  // 仅当片段为显式闭合区间（非开放末段）且终点大于起点时在终点主动暂停锁播；开放区间可播至片尾。
  const isSliceLocked =
    mode === 'slice' &&
    !sliceBounds.isOpenEnded &&
    sliceBounds.endSeconds > sliceBounds.startSeconds;

  const sliceDuration = useMemo(() => {
    if (mode === 'clips') return stitchedTimeline.totalDuration;
    if (mode === 'slice') {
      if (isSliceLocked) return Math.max(0, sliceBounds.endSeconds - sliceBounds.startSeconds);
      return Math.max(0, mediaDuration - sliceBounds.startSeconds);
    }
    return mediaDuration;
  }, [
    isSliceLocked,
    mediaDuration,
    mode,
    sliceBounds.endSeconds,
    sliceBounds.startSeconds,
    stitchedTimeline.totalDuration
  ]);

  const totalForSegments = useMemo(() => {
    if (mediaDuration > 0) return mediaDuration;
    const maxEnd = segments.reduce(
      (acc, seg) => Math.max(acc, seg.endSeconds, seg.startSeconds + 1),
      0
    );
    return maxEnd > 0 ? maxEnd : segments.length || 1;
  }, [mediaDuration, segments]);

  const timelineTracks = useMemo(
    () => (mode === 'full' ? buildMediaTimelineTracks(segments, totalForSegments) : []),
    [mode, segments, totalForSegments]
  );

  const canPositionTimelineByTime = useMemo(
    () => totalForSegments > 0 && timelineTracks.some((entry) => entry.kind === 'segment'),
    [timelineTracks, totalForSegments]
  );

  const resolvedFullSegmentRanges = useMemo(
    () =>
      timelineTracks.flatMap((entry) =>
        entry.kind === 'segment' && !entry.covered
          ? [
              {
                segment: entry.segment,
                startSeconds: entry.startSeconds,
                endSeconds: entry.endSeconds
              }
            ]
          : []
      ),
    [timelineTracks]
  );

  const findFullSegmentAtTime = useCallback(
    (timeSeconds: number): MediaSegmentItem | undefined => {
      if (resolvedFullSegmentRanges.length === 0) return undefined;
      for (let i = 0; i < resolvedFullSegmentRanges.length; i += 1) {
        const entry = resolvedFullSegmentRanges[i];
        const isLast = i === resolvedFullSegmentRanges.length - 1;
        if (
          timeSeconds >= entry.startSeconds &&
          (isLast ? timeSeconds <= entry.endSeconds : timeSeconds < entry.endSeconds)
        ) {
          return entry.segment;
        }
      }
      return undefined;
    },
    [resolvedFullSegmentRanges]
  );

  const displayTime = dragTarget?.mediaTime ?? currentTime;
  const relativeCurrent = useMemo(() => {
    if (mode === 'clips') {
      if (dragTarget?.virtualTime !== undefined) {
        return Math.max(0, Math.min(stitchedTimeline.totalDuration, dragTarget.virtualTime));
      }
      return mapMediaTimeToVirtualTime({
        timeline: stitchedTimeline,
        activeClipId: activeClip?.segment.id,
        mediaTime: currentTime
      });
    }
    if (mode === 'slice') {
      const clamped = Math.max(sliceBounds.startSeconds, displayTime);
      const bounded = isSliceLocked ? Math.min(sliceBounds.endSeconds, clamped) : clamped;
      return Math.max(0, bounded - sliceBounds.startSeconds);
    }
    return Math.max(0, displayTime);
  }, [
    activeClip?.segment.id,
    currentTime,
    displayTime,
    dragTarget?.virtualTime,
    isSliceLocked,
    mode,
    sliceBounds.endSeconds,
    sliceBounds.startSeconds,
    stitchedTimeline
  ]);

  const progressPercent = useMemo(() => {
    if (sliceDuration <= 0) return 0;
    return Math.min(100, Math.max(0, (relativeCurrent / sliceDuration) * 100));
  }, [relativeCurrent, sliceDuration]);

  const computeBufferedPercent = useCallback(
    (bufferedEnd: number): number => {
      if (sliceDuration <= 0) return 0;
      const relativeBuffered =
        mode === 'clips' && activeClip
          ? activeClip.virtualStart +
            Math.max(0, Math.min(activeClip.duration, bufferedEnd - activeClip.startSeconds))
          : mode === 'slice'
            ? Math.max(
                0,
                Math.min(
                  sliceDuration,
                  (isSliceLocked ? Math.min(sliceBounds.endSeconds, bufferedEnd) : bufferedEnd) -
                    sliceBounds.startSeconds
                )
              )
            : Math.max(0, Math.min(sliceDuration, bufferedEnd));
      return Math.min(100, (relativeBuffered / sliceDuration) * 100);
    },
    [
      activeClip,
      isSliceLocked,
      mode,
      sliceBounds.endSeconds,
      sliceBounds.startSeconds,
      sliceDuration
    ]
  );

  const resolveScrubPoint = useCallback(
    (clientX: number) => {
      const bar = progressBarRef.current;
      if (!bar || sliceDuration <= 0) return null;
      const rect = bar.getBoundingClientRect();
      if (rect.width <= 0) return null;

      const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
      const relativeSec = ratio * sliceDuration;
      if (mode === 'clips') {
        const mapped = mapVirtualTimeToClip(stitchedTimeline, relativeSec);
        if (!mapped) return null;
        const timeText = formatMediaSecondsToTime(relativeSec);
        const label = mapped.clip.segment.title
          ? `${timeText} · ${mapped.clip.segment.title}`
          : timeText;
        return {
          ratio,
          targetTime: mapped.mediaTime,
          virtualTime: relativeSec,
          clipId: mapped.clip.segment.id,
          label
        };
      }
      const targetTime = mode === 'slice' ? sliceBounds.startSeconds + relativeSec : relativeSec;
      const matchedSeg = mode === 'full' ? findFullSegmentAtTime(targetTime) : undefined;
      const timeText = formatMediaSecondsToTime(relativeSec);
      const label = matchedSeg?.title ? `${timeText} · ${matchedSeg.title}` : timeText;

      return { ratio, targetTime, virtualTime: undefined, clipId: undefined, label };
    },
    [findFullSegmentAtTime, mode, sliceBounds.startSeconds, sliceDuration, stitchedTimeline]
  );

  const handleProgressPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      const point = resolveScrubPoint(e.clientX);
      if (!point) return;
      isDraggingRef.current = true;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      setDragTarget({
        mediaTime: point.targetTime,
        virtualTime: point.virtualTime,
        clipId: point.clipId
      });
      setHoverScrub({ ratio: point.ratio, label: point.label });
    },
    [resolveScrubPoint]
  );

  const handleProgressPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const point = resolveScrubPoint(e.clientX);
      if (!point) return;
      setHoverScrub({ ratio: point.ratio, label: point.label });
      if (isDraggingRef.current) {
        setDragTarget({
          mediaTime: point.targetTime,
          virtualTime: point.virtualTime,
          clipId: point.clipId
        });
      }
    },
    [resolveScrubPoint]
  );

  const handleProgressPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const point = resolveScrubPoint(e.clientX);
      const finalMediaTime = point?.targetTime ?? dragTarget?.mediaTime ?? null;
      const finalClipId = point?.clipId ?? dragTarget?.clipId;
      setDragTarget(null);
      if (e.pointerType === 'touch') {
        setHoverScrub(null);
      }
      if (finalMediaTime !== null) {
        onCommitSeek(finalMediaTime, finalClipId);
      }
    },
    [dragTarget, onCommitSeek, resolveScrubPoint]
  );

  const handleProgressPointerCancel = useCallback(() => {
    isDraggingRef.current = false;
    setDragTarget(null);
    setHoverScrub(null);
  }, []);

  const handleProgressPointerLeave = useCallback(() => {
    if (!isDraggingRef.current) {
      setHoverScrub(null);
    }
  }, []);

  const currentSegmentTitle = useMemo(() => {
    if (mode === 'clips') {
      const seg = activeClip?.segment;
      if (!seg) return title || '';
      return (
        seg.title ||
        formatMediaTimeRange({
          startSeconds: seg.startSeconds,
          endSeconds: seg.endSeconds,
          mediaDuration
        })
      );
    }
    if (mode === 'full') {
      const seg =
        (activeSegmentId && segments.find((s) => s.id === activeSegmentId)) || segments[0];
      if (!seg) return title || '';
      return (
        seg.title ||
        formatMediaTimeRange({
          startSeconds: seg.startSeconds,
          endSeconds: seg.endSeconds,
          mediaDuration
        })
      );
    }
    return title || formatMediaTimeRange({ startSeconds, endSeconds, mediaDuration });
  }, [
    activeClip?.segment,
    activeSegmentId,
    endSeconds,
    mediaDuration,
    mode,
    segments,
    startSeconds,
    title
  ]);

  const timeDisplayText =
    sliceDuration > 0
      ? `${formatMediaSecondsToTime(relativeCurrent)} / ${formatMediaSecondsToTime(sliceDuration)}`
      : formatMediaSecondsToTime(relativeCurrent);

  return {
    progressBarRef,
    stitchedTimeline,
    activeClipIndex,
    activeClip,
    sliceBounds,
    isSliceLocked,
    sliceDuration,
    timelineTracks,
    canPositionTimelineByTime,
    findFullSegmentAtTime,
    progressPercent,
    computeBufferedPercent,
    hoverScrub,
    isDragging: dragTarget !== null,
    currentSegmentTitle,
    timeDisplayText,
    handleProgressPointerDown,
    handleProgressPointerMove,
    handleProgressPointerUp,
    handleProgressPointerCancel,
    handleProgressPointerLeave
  };
};
