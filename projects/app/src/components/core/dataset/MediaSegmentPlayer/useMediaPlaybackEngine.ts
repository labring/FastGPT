import type React from 'react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  MediaSegmentItem,
  ResolvedMediaSegmentBounds,
  StitchedClipItem,
  StitchedClipTimeline
} from '@fastgpt/global/core/dataset/mediaTimeline';
import {
  getGlobalMediaAudioState,
  getServerGlobalMediaAudioState,
  pauseAllMediaPlayers,
  registerActiveMediaElement,
  setGlobalMediaVolume,
  subscribeGlobalMediaAudioState,
  toggleGlobalMediaMute,
  unregisterActiveMediaElement
} from './audioStore';
import {
  invalidateMediaUrlCache,
  useCollectionMediaUrl,
  type MediaSourceAuth
} from './useCollectionMediaUrl';
import {
  classifyMediaElementError,
  isVideoTrackUnplayable,
  type MediaDecodeErrorKind
} from './MediaPlaybackFallbackBar';

const END_BOUNDARY_SNAP_EPSILON = 0.05;

/**
 * 判定播放到达片段/切片终点时的暂停与位置收口动作：
 * 仅在未于该终点完成过一次收口且越界超过容差时回写 `currentTime`，
 * 避免已暂停停在终点时 `seeked`/`timeupdate` 反复赋值形成定位死循环。
 */
export const resolveEndBoundaryAction = ({
  currentTime,
  endSeconds,
  paused,
  lastClampedEnd
}: {
  currentTime: number;
  endSeconds: number;
  paused: boolean;
  lastClampedEnd: number | null;
}): {
  shouldPause: boolean;
  shouldSeekToEnd: boolean;
  nextLastClampedEnd: number | null;
} => {
  if (currentTime < endSeconds) {
    return { shouldPause: false, shouldSeekToEnd: false, nextLastClampedEnd: null };
  }
  const alreadySettledAtEnd = paused && lastClampedEnd === endSeconds;
  return {
    shouldPause: !paused,
    shouldSeekToEnd:
      !alreadySettledAtEnd && Math.abs(currentTime - endSeconds) > END_BOUNDARY_SNAP_EPSILON,
    nextLastClampedEnd: endSeconds
  };
};

/**
 * 负责播放生命周期、媒体地址签发、音频状态同步、外部播停指令与错误自动恢复/手动重试。
 */
export const useMediaPlaybackEngine = ({
  mediaType,
  mode,
  collectionId,
  sourceAuth,
  canDownloadSource,
  externalSrc,
  lazyLoad,
  segments,
  activeSegmentId,
  startSeconds,
  endSeconds,
  playTrigger,
  pauseTrigger,
  onSelectSegment,
  onActiveSegmentChange,
  onPlayingChange,
  onPlaybackPaused
}: {
  mediaType: 'audio' | 'video';
  mode: 'full' | 'slice' | 'clips';
  collectionId: string;
  sourceAuth?: MediaSourceAuth;
  canDownloadSource: boolean;
  externalSrc?: string;
  lazyLoad: boolean;
  segments: MediaSegmentItem[];
  activeSegmentId?: string;
  startSeconds: number;
  endSeconds: number;
  playTrigger?: number;
  pauseTrigger?: number;
  onSelectSegment?: (segmentId: string) => void;
  onActiveSegmentChange?: (segmentId: string) => void;
  onPlayingChange?: (playing: boolean) => void;
  onPlaybackPaused?: () => void;
}) => {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const pendingSeekPlayRef = useRef<{ time: number; autoPlay: boolean } | null>(null);
  const autoRecoveryAttemptedRef = useRef(false);
  const lastHandledPlayTriggerRef = useRef(playTrigger ?? 0);
  const lastHandledPauseTriggerRef = useRef(pauseTrigger ?? 0);
  const isPlayingRef = useRef(false);
  const lastEndClampTargetRef = useRef<number | null>(null);

  const [activated, setActivated] = useState(!lazyLoad);
  const [retryNonce, setRetryNonce] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [bufferedPercent, setBufferedPercent] = useState(0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [videoRatioState, setVideoRatioState] = useState<{ src: string; ratio: number } | null>(
    null
  );
  const [decodeErrorSrc, setDecodeErrorSrc] = useState('');
  const [decodeErrorKind, setDecodeErrorKind] = useState<MediaDecodeErrorKind>('sourceFailed');

  const initialFullStart =
    (mode === 'full' || mode === 'clips') && activeSegmentId
      ? (segments.find((s) => s.id === activeSegmentId)?.startSeconds ?? 0)
      : mode === 'clips'
        ? (segments[0]?.startSeconds ?? 0)
        : 0;
  const [currentTime, setCurrentTime] = useState(
    mode === 'slice' ? startSeconds : initialFullStart
  );

  const audioState = useSyncExternalStore(
    subscribeGlobalMediaAudioState,
    getGlobalMediaAudioState,
    getServerGlobalMediaAudioState
  );
  const { volume, isMuted } = audioState;
  const shouldLoadMedia = !lazyLoad || activated || Boolean(playTrigger);

  const {
    src,
    loading: urlLoading,
    error: urlError,
    errorKind: urlErrorKind,
    cacheKey
  } = useCollectionMediaUrl({
    collectionId,
    sourceAuth,
    externalSrc,
    enabled: canDownloadSource && shouldLoadMedia,
    retryNonce
  });

  const decodeError = Boolean(src) && decodeErrorSrc === src;
  const videoNaturalRatio =
    videoRatioState && videoRatioState.src === src ? videoRatioState.ratio : null;

  const updatePlayingState = useCallback(
    (nextPlaying: boolean) => {
      if (isPlayingRef.current !== nextPlaying) {
        isPlayingRef.current = nextPlaying;
        setIsPlaying(nextPlaying);
        if (!nextPlaying) {
          onPlaybackPaused?.();
        }
      }
      onPlayingChange?.(nextPlaying);
    },
    [onPlaybackPaused, onPlayingChange]
  );

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.volume = isMuted ? 0 : volume;
    el.muted = isMuted;
  }, [isMuted, retryNonce, shouldLoadMedia, src, volume]);

  useEffect(() => {
    if (!pauseTrigger || pauseTrigger === lastHandledPauseTriggerRef.current) return;
    lastHandledPauseTriggerRef.current = pauseTrigger;
    const el = mediaRef.current;
    if (el && !el.paused) {
      el.pause();
    }
  }, [pauseTrigger]);

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    registerActiveMediaElement(el);
    return () => {
      el.pause();
      unregisterActiveMediaElement(el);
    };
  }, [src, retryNonce, shouldLoadMedia]);

  // 片段起止变化时自动定位到新片段起点（片段锁播模式）。
  useEffect(() => {
    lastEndClampTargetRef.current = null;
    const el = mediaRef.current;
    if (!el || mode !== 'slice') return;
    if (el.readyState >= 1) {
      el.currentTime = startSeconds;
    }
  }, [mode, startSeconds, endSeconds, src]);

  // 仅当外部显式递增 playTrigger 时触发跳播（点击分块卡片或角标）；
  // 播放/拖动进度条触发的 activeSegmentId 联动或分页刷新 segments 不得再次改写 currentTime。
  useEffect(() => {
    if (!playTrigger || playTrigger === lastHandledPlayTriggerRef.current) return;
    lastHandledPlayTriggerRef.current = playTrigger;
    lastEndClampTargetRef.current = null;
    const targetSec =
      mode === 'slice'
        ? startSeconds
        : (segments.find((s) => s.id === activeSegmentId)?.startSeconds ?? 0);
    const el = mediaRef.current;
    if (el && el.readyState >= 1) {
      pendingSeekPlayRef.current = null;
      el.currentTime = targetSec;
      setCurrentTime(targetSec);
      el.play().catch(() => {});
    } else {
      pendingSeekPlayRef.current = { time: targetSec, autoPlay: true };
    }
  }, [activeSegmentId, mode, playTrigger, segments, startSeconds]);

  const checkVideoTrackPlayable = useCallback(
    (el: HTMLVideoElement | HTMLAudioElement | null): boolean => {
      if (mediaType !== 'video' || !el || !('videoWidth' in el)) return true;
      if (el.videoWidth > 0 && el.videoHeight > 0) {
        if (src) {
          setVideoRatioState({ src, ratio: el.videoWidth / el.videoHeight });
        }
        return true;
      }
      if (isVideoTrackUnplayable(mediaType, el)) {
        el.pause();
        updatePlayingState(false);
        setIsBuffering(false);
        if (src) {
          setDecodeErrorKind('unsupported');
          setDecodeErrorSrc(src);
        }
        return false;
      }
      return true;
    },
    [mediaType, src, updatePlayingState]
  );

  const commitSeek = useCallback(
    (targetTime: number, clipId?: string) => {
      lastEndClampTargetRef.current = null;
      if (clipId && clipId !== activeSegmentId) {
        onActiveSegmentChange?.(clipId);
      }
      const el = mediaRef.current;
      if (!shouldLoadMedia || !el || el.readyState < 1) {
        pendingSeekPlayRef.current = { time: targetTime, autoPlay: false };
        setActivated(true);
        setCurrentTime(targetTime);
        return;
      }
      el.currentTime = targetTime;
      setCurrentTime(targetTime);
    },
    [activeSegmentId, onActiveSegmentChange, shouldLoadMedia]
  );

  const handleSelectFullSegment = useCallback(
    (seg: MediaSegmentItem) => {
      lastEndClampTargetRef.current = null;
      const el = mediaRef.current;
      if (el && el.readyState >= 1) {
        el.currentTime = seg.startSeconds;
        setCurrentTime(seg.startSeconds);
        el.play().catch(() => {});
      } else {
        pendingSeekPlayRef.current = { time: seg.startSeconds, autoPlay: true };
        setActivated(true);
      }
      onSelectSegment?.(seg.id);
    },
    [onSelectSegment]
  );

  const handleSelectRate = useCallback((nextRate: number) => {
    setPlaybackRate(nextRate);
    const el = mediaRef.current;
    if (el) {
      el.playbackRate = nextRate;
    }
  }, []);

  const applyVolume = useCallback((nextVolume: number) => {
    const next = setGlobalMediaVolume(nextVolume);
    const el = mediaRef.current;
    if (el) {
      el.volume = next.isMuted ? 0 : next.volume;
      el.muted = next.isMuted;
    }
  }, []);

  const handleToggleMute = useCallback(() => {
    const next = toggleGlobalMediaMute();
    const el = mediaRef.current;
    if (el) {
      el.volume = next.isMuted ? 0 : next.volume;
      el.muted = next.isMuted;
    }
  }, []);

  const handleMediaPlay = useCallback(
    (e: React.SyntheticEvent<HTMLMediaElement>) => {
      lastEndClampTargetRef.current = null;
      registerActiveMediaElement(e.currentTarget);
      pauseAllMediaPlayers(e.currentTarget);
      updatePlayingState(true);
    },
    [updatePlayingState]
  );

  const createPlaybackHandlers = ({
    stitchedTimeline,
    activeClipIndex,
    activeClip,
    sliceBounds,
    isSliceLocked,
    computeBufferedPercent,
    findFullSegmentAtTime
  }: {
    stitchedTimeline: StitchedClipTimeline;
    activeClipIndex: number;
    activeClip?: StitchedClipItem;
    sliceBounds: ResolvedMediaSegmentBounds;
    isSliceLocked: boolean;
    computeBufferedPercent: (bufferedEnd: number) => number;
    findFullSegmentAtTime: (timeSeconds: number) => MediaSegmentItem | undefined;
  }) => {
    const handleProgress = () => {
      const el = mediaRef.current;
      if (!el || el.buffered.length === 0) return;
      const now = Number.isFinite(el.currentTime) ? el.currentTime : 0;
      let bufferedEnd = 0;
      for (let i = 0; i < el.buffered.length; i += 1) {
        const start = el.buffered.start(i);
        const end = el.buffered.end(i);
        if (now >= start - 0.5 && now <= end + 0.5) {
          bufferedEnd = Math.max(bufferedEnd, end);
        }
      }
      if (bufferedEnd === 0) {
        bufferedEnd = el.buffered.end(el.buffered.length - 1);
      }
      setBufferedPercent(computeBufferedPercent(bufferedEnd));
    };

    const handleLoadedMetadata = () => {
      const el = mediaRef.current;
      if (!el) return;
      autoRecoveryAttemptedRef.current = false;
      setIsBuffering(false);
      setDecodeErrorSrc('');
      if (Number.isFinite(el.duration)) {
        setMediaDuration(el.duration);
      }
      if (!checkVideoTrackPlayable(el)) {
        return;
      }
      el.playbackRate = playbackRate;
      el.volume = isMuted ? 0 : volume;
      el.muted = isMuted;
      const pendingTarget = pendingSeekPlayRef.current;
      if (pendingTarget !== null) {
        pendingSeekPlayRef.current = null;
        const clamped = Number.isFinite(el.duration)
          ? Math.min(pendingTarget.time, el.duration)
          : pendingTarget.time;
        el.currentTime = clamped;
        setCurrentTime(clamped);
        if (pendingTarget.autoPlay) {
          el.play().catch(() => {});
        }
        return;
      }
      if (mode === 'slice' && startSeconds > 0) {
        el.currentTime = Math.min(startSeconds, el.duration || startSeconds);
        setCurrentTime(el.currentTime);
      } else if (mode === 'clips' && activeClip) {
        const clamped = Number.isFinite(el.duration)
          ? Math.min(activeClip.startSeconds, el.duration)
          : activeClip.startSeconds;
        el.currentTime = clamped;
        setCurrentTime(clamped);
      } else if (mode === 'full' && activeSegmentId) {
        const activeSeg = segments.find((s) => s.id === activeSegmentId);
        if (activeSeg && activeSeg.startSeconds > 0) {
          const clamped = Number.isFinite(el.duration)
            ? Math.min(activeSeg.startSeconds, el.duration)
            : activeSeg.startSeconds;
          el.currentTime = clamped;
          setCurrentTime(clamped);
        }
      }
    };

    const handleTimeUpdate = () => {
      const el = mediaRef.current;
      if (!el) return;
      const now = el.currentTime;

      if (mode === 'clips' && activeClip) {
        if (now < activeClip.startSeconds - 0.15) {
          lastEndClampTargetRef.current = null;
          el.currentTime = activeClip.startSeconds;
          setCurrentTime(activeClip.startSeconds);
          return;
        }
        if (now >= activeClip.endSeconds) {
          // 跳过已被前序区间完全覆盖的零时长片段（同起点相等或长段包含短段），严禁回跳重复播放。
          const nextClip = stitchedTimeline.clips
            .slice(activeClipIndex + 1)
            .find((clip) => !clip.coveredByPrevious && clip.duration > 0);
          if (nextClip) {
            lastEndClampTargetRef.current = null;
            onActiveSegmentChange?.(nextClip.segment.id);
            // 相邻连续片段无需强制重复 seek，避免二次缓冲卡顿。
            if (now < nextClip.startSeconds - 0.15 || now >= nextClip.endSeconds) {
              el.currentTime = nextClip.startSeconds;
              setCurrentTime(nextClip.startSeconds);
            } else {
              setCurrentTime(now);
            }
            return;
          }
          const action = resolveEndBoundaryAction({
            currentTime: now,
            endSeconds: activeClip.endSeconds,
            paused: el.paused,
            lastClampedEnd: lastEndClampTargetRef.current
          });
          lastEndClampTargetRef.current = action.nextLastClampedEnd;
          if (action.shouldPause) {
            el.pause();
          }
          if (action.shouldSeekToEnd) {
            el.currentTime = activeClip.endSeconds;
          }
          setCurrentTime(activeClip.endSeconds);
          updatePlayingState(false);
          return;
        }
        lastEndClampTargetRef.current = null;
        setCurrentTime(now);
        return;
      }

      if (mode === 'slice') {
        if (now < sliceBounds.startSeconds - 0.15) {
          lastEndClampTargetRef.current = null;
          el.currentTime = sliceBounds.startSeconds;
          setCurrentTime(sliceBounds.startSeconds);
          return;
        }
        if (isSliceLocked && now >= sliceBounds.endSeconds) {
          const action = resolveEndBoundaryAction({
            currentTime: now,
            endSeconds: sliceBounds.endSeconds,
            paused: el.paused,
            lastClampedEnd: lastEndClampTargetRef.current
          });
          lastEndClampTargetRef.current = action.nextLastClampedEnd;
          if (action.shouldPause) {
            el.pause();
          }
          if (action.shouldSeekToEnd) {
            el.currentTime = sliceBounds.endSeconds;
          }
          setCurrentTime(sliceBounds.endSeconds);
          updatePlayingState(false);
          return;
        }
        lastEndClampTargetRef.current = null;
      } else if (onActiveSegmentChange && segments.length > 0) {
        const matched = findFullSegmentAtTime(now);
        if (matched && matched.id !== activeSegmentId) {
          onActiveSegmentChange(matched.id);
        }
      }
      setCurrentTime(now);
    };

    const handleTogglePlay = () => {
      const activeFullSegment =
        mode === 'full' && activeSegmentId
          ? segments.find((seg) => seg.id === activeSegmentId)
          : undefined;
      const targetStart =
        mode === 'clips'
          ? (activeClip?.startSeconds ?? 0)
          : mode === 'slice'
            ? sliceBounds.startSeconds
            : (activeFullSegment?.startSeconds ?? 0);
      if (!shouldLoadMedia) {
        pendingSeekPlayRef.current = { time: targetStart, autoPlay: true };
        setActivated(true);
        return;
      }

      const el = mediaRef.current;
      if (!el || !src) {
        pendingSeekPlayRef.current = { time: targetStart, autoPlay: true };
        return;
      }

      if (el.paused) {
        lastEndClampTargetRef.current = null;
        // 元数据未就绪前不直接从 00:00 闪播，等 loadedmetadata 精确定位到 startSeconds 再起播。
        if (el.readyState < 1) {
          pendingSeekPlayRef.current = { time: targetStart, autoPlay: true };
          return;
        }
        if (mode === 'clips' && activeClip) {
          const hasNextPlayableClip = stitchedTimeline.clips
            .slice(activeClipIndex + 1)
            .some((clip) => !clip.coveredByPrevious && clip.duration > 0);
          const isAtStitchedEnd =
            !hasNextPlayableClip && el.currentTime >= activeClip.endSeconds - 0.1;
          if (isAtStitchedEnd) {
            const firstClip =
              stitchedTimeline.clips.find((clip) => !clip.coveredByPrevious && clip.duration > 0) ??
              stitchedTimeline.clips[0];
            if (firstClip) {
              onActiveSegmentChange?.(firstClip.segment.id);
              el.currentTime = firstClip.startSeconds;
              setCurrentTime(firstClip.startSeconds);
            }
          } else if (
            el.currentTime < activeClip.startSeconds - 0.1 ||
            el.currentTime >= activeClip.endSeconds - 0.1
          ) {
            el.currentTime = activeClip.startSeconds;
            setCurrentTime(activeClip.startSeconds);
          }
        } else if (mode === 'slice') {
          if (
            el.currentTime < sliceBounds.startSeconds - 0.1 ||
            (isSliceLocked && el.currentTime >= sliceBounds.endSeconds - 0.1)
          ) {
            el.currentTime = sliceBounds.startSeconds;
            setCurrentTime(sliceBounds.startSeconds);
          }
        }
        el.play().catch(() => {});
      } else {
        el.pause();
      }
    };

    const handleRetryLoad = () => {
      autoRecoveryAttemptedRef.current = false;
      invalidateMediaUrlCache(cacheKey);
      setDecodeErrorSrc('');
      setActivated(true);
      const fallbackStart =
        mode === 'clips'
          ? (activeClip?.startSeconds ?? 0)
          : mode === 'slice'
            ? sliceBounds.startSeconds
            : (segments.find((s) => s.id === activeSegmentId)?.startSeconds ?? 0);
      const resumeTime = mediaDuration > 0 && currentTime > 0 ? currentTime : fallbackStart;
      pendingSeekPlayRef.current = { time: resumeTime, autoPlay: true };
      setRetryNonce((n) => n + 1);
    };

    // 区分临时断流/302 预签名过期、首次文件请求中断与明确编码不支持：
    // 1. 忽略浏览器因快速拖动主动取消旧 Range 请求触发的 MEDIA_ERR_ABORTED(1)；
    // 2. 已成功加载过元数据或明确为网络错误 MEDIA_ERR_NETWORK(2) 时，自动无感续签重载一次并回到原时间点；
    // 3. 首次请求文件失败（Chromium 报 code=4）时保留播放器内重试与打开原文件双入口，网络恢复后免刷新继续播放。
    const handleMediaError = (e: React.SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
      const el = e.currentTarget;
      const mediaErrCode = el.error?.code;
      if (mediaErrCode === 1) {
        return;
      }

      const canAutoRecover =
        !autoRecoveryAttemptedRef.current && (mediaDuration > 0 || mediaErrCode === 2);
      if (canAutoRecover) {
        autoRecoveryAttemptedRef.current = true;
        const resumeAt = Math.max(
          Number.isFinite(el.currentTime) ? el.currentTime : 0,
          currentTime,
          mode === 'clips'
            ? (activeClip?.startSeconds ?? 0)
            : mode === 'slice'
              ? sliceBounds.startSeconds
              : 0
        );
        pendingSeekPlayRef.current = { time: resumeAt, autoPlay: isPlaying };
        invalidateMediaUrlCache(cacheKey);
        setDecodeErrorSrc('');
        setRetryNonce((n) => n + 1);
        return;
      }

      invalidateMediaUrlCache(cacheKey);
      updatePlayingState(false);
      setIsBuffering(false);
      if (src) {
        setDecodeErrorKind(classifyMediaElementError(mediaErrCode));
        setDecodeErrorSrc(src);
      }
    };

    const sharedMediaEvents = {
      onLoadedMetadata: handleLoadedMetadata,
      onLoadedData: (e: React.SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
        checkVideoTrackPlayable(e.currentTarget);
      },
      onProgress: handleProgress,
      onWaiting: () => setIsBuffering(true),
      onSeeking: () => setIsBuffering(true),
      onCanPlay: (e: React.SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
        if (!checkVideoTrackPlayable(e.currentTarget)) return;
        setIsBuffering(false);
        handleProgress();
      },
      onTimeUpdate: handleTimeUpdate,
      onSeeked: () => {
        setIsBuffering(false);
        handleProgress();
        handleTimeUpdate();
      },
      onPlay: handleMediaPlay,
      onPlaying: (e: React.SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
        if (!checkVideoTrackPlayable(e.currentTarget)) return;
        setIsBuffering(false);
        updatePlayingState(true);
      },
      onPause: () => updatePlayingState(false),
      onEnded: () => {
        setIsBuffering(false);
        updatePlayingState(false);
      },
      onError: handleMediaError
    };

    return {
      handleTogglePlay,
      handleRetryLoad,
      sharedMediaEvents
    };
  };

  return {
    mediaRef,
    shouldLoadMedia,
    src,
    urlLoading,
    urlError,
    urlErrorKind,
    retryNonce,
    isPlaying,
    isBuffering,
    bufferedPercent,
    playbackRate,
    mediaDuration,
    currentTime,
    videoNaturalRatio,
    decodeError,
    decodeErrorKind,
    effectiveVolume: isMuted ? 0 : volume,
    isMuted,
    commitSeek,
    handleSelectFullSegment,
    handleSelectRate,
    applyVolume,
    handleToggleMute,
    createPlaybackHandlers
  };
};
