import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { Box, Flex, HStack, Link } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';
import { formatMediaSecondsToTime } from '@fastgpt/global/core/dataset/utils';
import {
  buildMediaTimelineTracks,
  buildStitchedClipTimeline,
  mapMediaTimeToVirtualTime,
  mapVirtualTimeToClip,
  type MediaSegmentItem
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
import { ProgressScrubber, SpeedControl, VolumeControl } from './PlayerControls';
import { SegmentTrackBar } from './SegmentTrackBar';
import { FullscreenSegmentDrawer } from './FullscreenSegmentDrawer';
import { AudioPlayerView } from './AudioPlayerView';
import { VideoPlayerView } from './VideoPlayerView';

type MediaSegmentPlayerProps = {
  mediaType: 'audio' | 'video';
  /**
   * - `full`：完整原视频/原音频 + 全部分段章节轴（知识库详情页、引用抽屉）；
   * - `slice`：单片段锁播（分块编辑弹窗、搜索测试）；
   * - `clips`：仅将传入的命中片段虚拟拼接连播，不展示未命中部分与整片时长（对话正文内联卡片）。
   */
  mode: 'full' | 'slice' | 'clips';
  collectionId: string;
  sourceName?: string;
  sourceAuth?: MediaSourceAuth;
  canDownloadSource?: boolean;
  externalSrc?: string;
  /** 为 true 时未点击播放前不签发 S3 链接、不预载媒体头，避免列表/检索页并发风暴与多余审计日志。 */
  lazyLoad?: boolean;
  // full mode props
  segments?: MediaSegmentItem[];
  activeSegmentId?: string;
  onSelectSegment?: (segmentId: string) => void;
  onActiveSegmentChange?: (segmentId: string) => void;
  // slice mode props
  startSeconds?: number;
  endSeconds?: number;
  startTime?: string;
  endTime?: string;
  title?: string;
  compact?: boolean;
  /** 隐藏播放器顶栏（例如知识库详情页、分块弹窗、整片抽屉顶栏已承载文件名时避免重复）。 */
  hideHeader?: boolean;
  /** 视频画面高度按真实宽高比自适应（例如知识库详情页左栏竖屏视频自动拉高，宽度不变）。 */
  adaptiveAspectRatio?: boolean;
  /** 外部递增触发自动定位播放（例如点击分块/角标切换片段）。 */
  playTrigger?: number;
  /** 外部递增触发暂停播放（例如点击分块卡片上的“暂停”按钮）。 */
  pauseTrigger?: number;
  /** 播放/暂停状态变化回调，供外部同步分块按钮“播放 / 暂停”双态。 */
  onPlayingChange?: (playing: boolean) => void;
};

const MediaSegmentPlayer = ({
  mediaType,
  mode,
  collectionId,
  sourceName,
  sourceAuth,
  canDownloadSource = true,
  externalSrc,
  lazyLoad = false,
  segments = [],
  activeSegmentId,
  onSelectSegment,
  onActiveSegmentChange,
  startSeconds = 0,
  endSeconds = 0,
  startTime,
  endTime,
  title,
  compact = false,
  hideHeader = false,
  adaptiveAspectRatio = false,
  playTrigger,
  pauseTrigger,
  onPlayingChange
}: MediaSegmentPlayerProps) => {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const progressBarRef = useRef<HTMLDivElement | null>(null);
  const controlsIdleTimerRef = useRef<number>();
  const pendingSeekPlayRef = useRef<{ time: number; autoPlay: boolean } | null>(null);
  const autoRecoveryAttemptedRef = useRef(false);
  const lastHandledPlayTriggerRef = useRef(playTrigger ?? 0);
  const lastHandledPauseTriggerRef = useRef(pauseTrigger ?? 0);
  const isDraggingRef = useRef(false);

  const [activated, setActivated] = useState(!lazyLoad);
  const [retryNonce, setRetryNonce] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isFullscreenPanelOpen, setIsFullscreenPanelOpen] = useState(false);
  const [isControlsIdle, setIsControlsIdle] = useState(false);
  const [isVideoHovered, setIsVideoHovered] = useState(false);
  const [isVideoFocused, setIsVideoFocused] = useState(false);
  const [isSpeedOpen, setIsSpeedOpen] = useState(false);
  const [isVolumeOpen, setIsVolumeOpen] = useState(false);
  const [isVolumeDragging, setIsVolumeDragging] = useState(false);
  const audioState = useSyncExternalStore(
    subscribeGlobalMediaAudioState,
    getGlobalMediaAudioState,
    getServerGlobalMediaAudioState
  );
  const { volume, isMuted } = audioState;
  const [videoNaturalRatio, setVideoNaturalRatio] = useState<number | null>(null);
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

  const [isPlaying, setIsPlaying] = useState(false);
  const isPlayingRef = useRef(false);
  const [isBuffering, setIsBuffering] = useState(false);
  const [bufferedPercent, setBufferedPercent] = useState(0);
  const [hoverScrub, setHoverScrub] = useState<{
    ratio: number;
    label: string;
  } | null>(null);
  const [dragTarget, setDragTarget] = useState<{
    mediaTime: number;
    virtualTime?: number;
    clipId?: string;
  } | null>(null);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [mediaDuration, setMediaDuration] = useState(0);

  const updatePlayingState = useCallback(
    (nextPlaying: boolean) => {
      if (isPlayingRef.current !== nextPlaying) {
        isPlayingRef.current = nextPlaying;
        setIsPlaying(nextPlaying);
        if (!nextPlaying) {
          setIsControlsIdle(false);
        }
      }
      onPlayingChange?.(nextPlaying);
    },
    [onPlayingChange]
  );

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

  const initialFullStart =
    (mode === 'full' || mode === 'clips') && activeSegmentId
      ? (segments.find((s) => s.id === activeSegmentId)?.startSeconds ?? 0)
      : mode === 'clips'
        ? (stitchedTimeline.clips[0]?.startSeconds ?? 0)
        : 0;
  const [currentTime, setCurrentTime] = useState(
    mode === 'slice' ? startSeconds : initialFullStart
  );
  const [decodeErrorSrc, setDecodeErrorSrc] = useState('');
  const decodeError = Boolean(src) && decodeErrorSrc === src;

  // 若模型返回 endSeconds 超出媒体真实总时长，钳位到真实时长避免控制条无法到达终点。
  const effectiveEndSeconds = useMemo(() => {
    if (mode !== 'slice' || endSeconds <= startSeconds) return endSeconds;
    if (mediaDuration > 0) {
      return Math.max(startSeconds, Math.min(endSeconds, mediaDuration));
    }
    return endSeconds;
  }, [endSeconds, mediaDuration, mode, startSeconds]);

  const isSliceLocked = mode === 'slice' && effectiveEndSeconds > startSeconds;
  const sliceDuration = useMemo(() => {
    if (mode === 'clips') return stitchedTimeline.totalDuration;
    if (isSliceLocked) return Math.max(0, effectiveEndSeconds - startSeconds);
    if (mode === 'slice') return Math.max(0, mediaDuration - startSeconds);
    return mediaDuration;
  }, [
    effectiveEndSeconds,
    isSliceLocked,
    mediaDuration,
    mode,
    startSeconds,
    stitchedTimeline.totalDuration
  ]);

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
      const clamped = Math.max(startSeconds, displayTime);
      const bounded = isSliceLocked ? Math.min(effectiveEndSeconds, clamped) : clamped;
      return Math.max(0, bounded - startSeconds);
    }
    return Math.max(0, displayTime);
  }, [
    activeClip?.segment.id,
    currentTime,
    displayTime,
    dragTarget?.virtualTime,
    effectiveEndSeconds,
    isSliceLocked,
    mode,
    startSeconds,
    stitchedTimeline
  ]);

  const progressPercent = useMemo(() => {
    if (sliceDuration <= 0) return 0;
    return Math.min(100, Math.max(0, (relativeCurrent / sliceDuration) * 100));
  }, [relativeCurrent, sliceDuration]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      const nextFullscreen = Boolean(
        containerRef.current && document.fullscreenElement === containerRef.current
      );
      setIsFullscreen(nextFullscreen);
      setIsControlsIdle(false);
      if (!nextFullscreen) {
        setIsFullscreenPanelOpen(false);
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  useEffect(() => {
    const el = mediaRef.current;
    if (!el) return;
    el.volume = isMuted ? 0 : volume;
    el.muted = isMuted;
  }, [isMuted, retryNonce, shouldLoadMedia, src, volume]);

  const shouldAutoHideControls =
    isPlaying && dragTarget === null && !isSpeedOpen && !isVolumeOpen && !isVolumeDragging;

  useEffect(() => {
    if (controlsIdleTimerRef.current !== undefined) {
      window.clearTimeout(controlsIdleTimerRef.current);
      controlsIdleTimerRef.current = undefined;
    }
    if (!shouldAutoHideControls || isControlsIdle) return;
    controlsIdleTimerRef.current = window.setTimeout(() => {
      setIsControlsIdle(true);
    }, 2500);
    return () => {
      if (controlsIdleTimerRef.current !== undefined) {
        window.clearTimeout(controlsIdleTimerRef.current);
        controlsIdleTimerRef.current = undefined;
      }
    };
  }, [isControlsIdle, shouldAutoHideControls]);

  const wakeVideoControls = useCallback(() => {
    setIsControlsIdle(false);
    if (controlsIdleTimerRef.current !== undefined) {
      window.clearTimeout(controlsIdleTimerRef.current);
      controlsIdleTimerRef.current = undefined;
    }
    if (shouldAutoHideControls) {
      controlsIdleTimerRef.current = window.setTimeout(() => {
        setIsControlsIdle(true);
      }, 2500);
    }
  }, [shouldAutoHideControls]);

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

  const handleProgress = useCallback(() => {
    const el = mediaRef.current;
    if (!el || sliceDuration <= 0 || el.buffered.length === 0) return;
    const now = Number.isFinite(el.currentTime) ? el.currentTime : 0;
    let bufferedEnd = 0;
    for (let i = 0; i < el.buffered.length; i++) {
      const start = el.buffered.start(i);
      const end = el.buffered.end(i);
      if (now >= start - 0.5 && now <= end + 0.5) {
        bufferedEnd = Math.max(bufferedEnd, end);
      }
    }
    if (bufferedEnd === 0) {
      bufferedEnd = el.buffered.end(el.buffered.length - 1);
    }
    const relativeBuffered =
      mode === 'clips' && activeClip
        ? activeClip.virtualStart +
          Math.max(0, Math.min(activeClip.duration, bufferedEnd - activeClip.startSeconds))
        : mode === 'slice'
          ? Math.max(
              0,
              Math.min(
                sliceDuration,
                (isSliceLocked ? Math.min(effectiveEndSeconds, bufferedEnd) : bufferedEnd) -
                  startSeconds
              )
            )
          : Math.max(0, Math.min(sliceDuration, bufferedEnd));
    setBufferedPercent(Math.min(100, (relativeBuffered / sliceDuration) * 100));
  }, [activeClip, effectiveEndSeconds, isSliceLocked, mode, sliceDuration, startSeconds]);

  const handleLoadedMetadata = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    autoRecoveryAttemptedRef.current = false;
    setIsBuffering(false);
    setDecodeErrorSrc('');
    if (Number.isFinite(el.duration)) {
      setMediaDuration(el.duration);
    }
    if (mediaType === 'video' && 'videoWidth' in el && el.videoWidth > 0 && el.videoHeight > 0) {
      setVideoNaturalRatio(el.videoWidth / el.videoHeight);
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
  }, [
    activeClip,
    activeSegmentId,
    isMuted,
    mediaType,
    mode,
    playbackRate,
    segments,
    startSeconds,
    volume
  ]);

  const handleTimeUpdate = useCallback(() => {
    const el = mediaRef.current;
    if (!el) return;
    const now = el.currentTime;

    if (mode === 'clips' && activeClip) {
      if (now < activeClip.startSeconds - 0.15) {
        el.currentTime = activeClip.startSeconds;
        setCurrentTime(activeClip.startSeconds);
        return;
      }
      if (now >= activeClip.endSeconds) {
        const nextClip = stitchedTimeline.clips[activeClipIndex + 1];
        if (nextClip) {
          onActiveSegmentChange?.(nextClip.segment.id);
          // 相邻连续片段（如 16:05-17:30 与 17:30-18:10）无需强制重复 seek，避免二次缓冲卡顿。
          if (now < nextClip.startSeconds - 0.15 || now >= nextClip.endSeconds) {
            el.currentTime = nextClip.startSeconds;
            setCurrentTime(nextClip.startSeconds);
          } else {
            setCurrentTime(now);
          }
          return;
        }
        el.pause();
        el.currentTime = activeClip.endSeconds;
        setCurrentTime(activeClip.endSeconds);
        updatePlayingState(false);
        return;
      }
      setCurrentTime(now);
      return;
    }

    if (mode === 'slice') {
      if (now < startSeconds - 0.15) {
        el.currentTime = startSeconds;
        setCurrentTime(startSeconds);
        return;
      }
      if (isSliceLocked && now >= effectiveEndSeconds) {
        el.pause();
        el.currentTime = effectiveEndSeconds;
        setCurrentTime(effectiveEndSeconds);
        updatePlayingState(false);
        return;
      }
    } else if (onActiveSegmentChange && segments.length > 0) {
      const matched = segments.find(
        (seg) =>
          now >= seg.startSeconds &&
          (seg.endSeconds > seg.startSeconds ? now < seg.endSeconds : true)
      );
      if (matched && matched.id !== activeSegmentId) {
        onActiveSegmentChange(matched.id);
      }
    }
    setCurrentTime(now);
  }, [
    activeClip,
    activeClipIndex,
    activeSegmentId,
    effectiveEndSeconds,
    isSliceLocked,
    mode,
    onActiveSegmentChange,
    segments,
    startSeconds,
    stitchedTimeline.clips,
    updatePlayingState
  ]);

  const handleTogglePlay = useCallback(() => {
    const activeFullSegment =
      mode === 'full' && activeSegmentId
        ? segments.find((seg) => seg.id === activeSegmentId)
        : undefined;
    const targetStart =
      mode === 'clips'
        ? (activeClip?.startSeconds ?? 0)
        : mode === 'slice'
          ? startSeconds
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
      // 元数据未就绪前不直接从 00:00 闪播，等 loadedmetadata 精确定位到 startSeconds 再起播。
      if (el.readyState < 1) {
        pendingSeekPlayRef.current = { time: targetStart, autoPlay: true };
        return;
      }
      if (mode === 'clips' && activeClip) {
        const isAtStitchedEnd =
          activeClipIndex === stitchedTimeline.clips.length - 1 &&
          el.currentTime >= activeClip.endSeconds - 0.1;
        if (isAtStitchedEnd) {
          const firstClip = stitchedTimeline.clips[0];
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
          el.currentTime < startSeconds - 0.1 ||
          (isSliceLocked && el.currentTime >= effectiveEndSeconds - 0.1)
        ) {
          el.currentTime = startSeconds;
          setCurrentTime(startSeconds);
        }
      }
      el.play().catch(() => {});
    } else {
      el.pause();
    }
  }, [
    activeClip,
    activeClipIndex,
    activeSegmentId,
    effectiveEndSeconds,
    isSliceLocked,
    mode,
    onActiveSegmentChange,
    segments,
    shouldLoadMedia,
    src,
    startSeconds,
    stitchedTimeline.clips
  ]);

  const handleSelectRate = useCallback((nextRate: number) => {
    setPlaybackRate(nextRate);
    setIsSpeedOpen(false);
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

  const handleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const target = containerRef.current ?? mediaRef.current;
    if (target && 'requestFullscreen' in target && typeof target.requestFullscreen === 'function') {
      target.requestFullscreen().catch(() => {});
    }
  }, []);

  const handleRetryLoad = useCallback(() => {
    autoRecoveryAttemptedRef.current = false;
    invalidateMediaUrlCache(cacheKey);
    setDecodeErrorSrc('');
    setActivated(true);
    const fallbackStart =
      mode === 'clips' ? (activeClip?.startSeconds ?? 0) : mode === 'slice' ? startSeconds : 0;
    const resumeTime = mediaDuration > 0 && currentTime > 0 ? currentTime : fallbackStart;
    pendingSeekPlayRef.current = { time: resumeTime, autoPlay: true };
    setRetryNonce((n) => n + 1);
  }, [activeClip?.startSeconds, cacheKey, currentTime, mediaDuration, mode, startSeconds]);

  // 区分临时断流/302 预签名过期与真正的编码不支持：
  // 1. 忽略浏览器因快速拖动主动取消旧 Range 请求触发的 MEDIA_ERR_ABORTED(1)；
  // 2. 已成功加载过元数据或明确为网络错误 MEDIA_ERR_NETWORK(2) 时，自动无感续签重载一次并回到原时间点。
  const handleMediaError = useCallback(
    (e: React.SyntheticEvent<HTMLVideoElement | HTMLAudioElement>) => {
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
          mode === 'clips' ? (activeClip?.startSeconds ?? 0) : mode === 'slice' ? startSeconds : 0
        );
        pendingSeekPlayRef.current = { time: resumeAt, autoPlay: isPlaying };
        invalidateMediaUrlCache(cacheKey);
        setDecodeErrorSrc('');
        setRetryNonce((n) => n + 1);
        return;
      }

      invalidateMediaUrlCache(cacheKey);
      setIsBuffering(false);
      if (src) setDecodeErrorSrc(src);
    },
    [
      activeClip?.startSeconds,
      cacheKey,
      currentTime,
      isPlaying,
      mediaDuration,
      mode,
      src,
      startSeconds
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
      const targetTime = mode === 'slice' ? startSeconds + relativeSec : relativeSec;
      const matchedSeg =
        mode === 'full'
          ? segments.find(
              (seg) =>
                targetTime >= seg.startSeconds &&
                (seg.endSeconds > seg.startSeconds ? targetTime < seg.endSeconds : false)
            )
          : undefined;
      const timeText = formatMediaSecondsToTime(relativeSec);
      const label = matchedSeg?.title ? `${timeText} · ${matchedSeg.title}` : timeText;

      return { ratio, targetTime, virtualTime: undefined, clipId: undefined, label };
    },
    [mode, segments, sliceDuration, startSeconds, stitchedTimeline]
  );

  const commitSeek = useCallback(
    (targetTime: number, clipId?: string) => {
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
        commitSeek(finalMediaTime, finalClipId);
      }
    },
    [commitSeek, dragTarget, resolveScrubPoint]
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

  const handleSelectFullSegment = useCallback(
    (seg: MediaSegmentItem) => {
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

  const handleMediaPlay = useCallback(
    (e: React.SyntheticEvent<HTMLMediaElement>) => {
      registerActiveMediaElement(e.currentTarget);
      pauseAllMediaPlayers(e.currentTarget);
      updatePlayingState(true);
    },
    [updatePlayingState]
  );

  const currentSegmentTitle = useMemo(() => {
    if (mode === 'clips') {
      const seg = activeClip?.segment;
      if (!seg) return title || '';
      return seg.title || (seg.startTime && seg.endTime ? `${seg.startTime} - ${seg.endTime}` : '');
    }
    if (mode === 'full') {
      const seg =
        (activeSegmentId && segments.find((s) => s.id === activeSegmentId)) || segments[0];
      if (!seg) return title || '';
      return seg.title || (seg.startTime && seg.endTime ? `${seg.startTime} - ${seg.endTime}` : '');
    }
    return title || (startTime && endTime ? `${startTime} - ${endTime}` : '');
  }, [activeClip?.segment, activeSegmentId, endTime, mode, segments, startTime, title]);

  const currentSegmentBannerText = useMemo(
    () =>
      currentSegmentTitle ? t('common:media_current_segment', { title: currentSegmentTitle }) : '',
    [currentSegmentTitle, t]
  );

  const fullscreenPanelSegments = useMemo(() => {
    if (mode === 'clips') return stitchedTimeline.clips.map((c) => c.segment);
    if (mode === 'full') return segments;
    return [];
  }, [mode, segments, stitchedTimeline.clips]);

  const hasFullscreenSegmentPanel =
    mediaType === 'video' &&
    isFullscreen &&
    ((mode === 'full' && fullscreenPanelSegments.length > 0) ||
      (mode === 'clips' && fullscreenPanelSegments.length > 1));

  const effectiveVolume = isMuted ? 0 : volume;
  const speedLabel = t('common:media_playback_speed');

  // 视频画面内三层叠加（顶部「当前片段：xxx」+ 中央播/停按钮 + 底部渐层控制栏）共享同一显隐状态：
  // 默认不常驻：播放期间鼠标移出立即隐藏，悬停/聚焦在画面内无操作 2.5s 后自动隐藏（含全屏打开右侧片段抽屉时）；暂停、拖拽或展开倍速/音量浮层时保持可见。
  const showVideoOverlays =
    !isPlaying ||
    dragTarget !== null ||
    isSpeedOpen ||
    isVolumeOpen ||
    isVolumeDragging ||
    (!isControlsIdle && (isFullscreen || isVideoHovered || isVideoFocused));

  const totalForSegments = useMemo(() => {
    if (mediaDuration > 0) return mediaDuration;
    const maxEnd = segments.reduce((acc, s) => Math.max(acc, s.endSeconds), 0);
    return maxEnd > 0 ? maxEnd : segments.length || 1;
  }, [mediaDuration, segments]);

  // 全屏时将 Tooltip Portal 挂载到全屏容器内部，避免挂在 document.body 上被浏览器 top-layer 遮挡。
  const tooltipPortalProps = useMemo(
    () => (isFullscreen ? { containerRef } : undefined),
    [isFullscreen]
  );

  const canPositionTimelineByTime = useMemo(
    () => totalForSegments > 0 && segments.some((s) => s.endSeconds > s.startSeconds),
    [segments, totalForSegments]
  );

  const timelineTracks = useMemo(
    () => (canPositionTimelineByTime ? buildMediaTimelineTracks(segments, totalForSegments) : []),
    [canPositionTimelineByTime, segments, totalForSegments]
  );

  if (!canDownloadSource) {
    return null;
  }

  if (urlError || decodeError) {
    const isTerminalSourceError = urlErrorKind === 'notFound' || urlErrorKind === 'unauthorized';
    const fallbackMessage =
      urlErrorKind === 'notFound'
        ? t('common:error_collection_not_exist')
        : urlErrorKind === 'unauthorized'
          ? t('common:core.dataset.error.unAuthDatasetFile')
          : t('common:media_playback_unsupported');

    return (
      <Flex
        alignItems={'center'}
        justifyContent={'space-between'}
        px={3}
        py={2.5}
        bg={'myGray.50'}
        borderRadius={'md'}
        border={'1px solid'}
        borderColor={'borderColor.low'}
        gap={3}
      >
        <HStack spacing={2} minW={0}>
          <MyIcon
            name={mediaType === 'audio' ? 'file/fill/audio' : 'file/fill/video'}
            w={'18px'}
            flexShrink={0}
          />
          <Box as={'span'} fontSize={'xs'} color={'myGray.600'} noOfLines={1}>
            {fallbackMessage}
          </Box>
        </HStack>
        {!isTerminalSourceError && (
          <HStack spacing={3} flexShrink={0}>
            <Link
              fontSize={'xs'}
              color={'myGray.700'}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                handleRetryLoad();
              }}
            >
              {t('common:media_playback_retry')}
            </Link>
          </HStack>
        )}
      </Flex>
    );
  }

  const hasBottomSegmentBar =
    (mode === 'clips' && stitchedTimeline.clips.length > 1) ||
    (mode === 'full' && segments.length > 0);

  const isPortraitAdaptiveVideo =
    adaptiveAspectRatio && !isFullscreen && videoNaturalRatio !== null && videoNaturalRatio < 1;

  const bottomSegmentBar = hasBottomSegmentBar ? (
    <SegmentTrackBar
      mode={mode}
      isFullscreen={isFullscreen}
      clips={stitchedTimeline.clips}
      activeClipId={activeClip?.segment.id}
      segments={segments}
      activeSegmentId={activeSegmentId}
      currentTime={currentTime}
      canPositionTimelineByTime={canPositionTimelineByTime}
      timelineTracks={timelineTracks}
      tooltipPortalProps={tooltipPortalProps}
      onSelectSegment={handleSelectFullSegment}
    />
  ) : null;

  const sharedMediaEvents = {
    onLoadedMetadata: handleLoadedMetadata,
    onProgress: handleProgress,
    onWaiting: () => setIsBuffering(true),
    onSeeking: () => setIsBuffering(true),
    onCanPlay: () => {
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
    onPlaying: () => {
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

  const timeDisplayText =
    sliceDuration > 0
      ? `${formatMediaSecondsToTime(relativeCurrent)} / ${formatMediaSecondsToTime(sliceDuration)}`
      : formatMediaSecondsToTime(relativeCurrent);

  const renderSharedControls = (isLight: boolean) => (
    <>
      <ProgressScrubber
        isLight={isLight}
        barRef={progressBarRef}
        progressPercent={progressPercent}
        bufferedPercent={bufferedPercent}
        isDragging={dragTarget !== null}
        hoverScrub={hoverScrub}
        onPointerDown={handleProgressPointerDown}
        onPointerMove={handleProgressPointerMove}
        onPointerUp={handleProgressPointerUp}
        onPointerCancel={handleProgressPointerCancel}
        onPointerLeave={handleProgressPointerLeave}
      />
      <SpeedControl
        isLight={isLight}
        playbackRate={playbackRate}
        speedLabel={speedLabel}
        isOpen={isSpeedOpen}
        onOpenChange={setIsSpeedOpen}
        onSelectRate={handleSelectRate}
      />
      <VolumeControl
        isLight={isLight}
        compact={compact}
        effectiveVolume={effectiveVolume}
        isMuted={isMuted}
        isOpen={isVolumeOpen}
        isDragging={isVolumeDragging}
        onOpenChange={setIsVolumeOpen}
        onDraggingChange={setIsVolumeDragging}
        onApplyVolume={applyVolume}
        onToggleMute={handleToggleMute}
      />
    </>
  );

  const playLabel = t('common:media_play');
  const pauseLabel = t('common:media_pause');

  if (mediaType === 'audio') {
    return (
      <AudioPlayerView
        containerRef={containerRef}
        mediaRef={mediaRef}
        elevateZIndex={isSpeedOpen || isVolumeOpen || isVolumeDragging}
        shouldLoadMedia={shouldLoadMedia}
        src={src}
        retryNonce={retryNonce}
        sharedMediaEvents={sharedMediaEvents}
        showFilenameRow={!hideHeader && Boolean(sourceName)}
        sourceName={sourceName}
        currentSegmentBannerText={currentSegmentBannerText}
        isPlaying={isPlaying}
        urlLoading={urlLoading}
        isBuffering={isBuffering}
        playLabel={playLabel}
        pauseLabel={pauseLabel}
        timeDisplayText={timeDisplayText}
        onTogglePlay={handleTogglePlay}
        controlsSlot={renderSharedControls(true)}
        bottomSegmentBar={bottomSegmentBar}
      />
    );
  }

  const showVideoHeaderBar = !hideHeader && Boolean(sourceName) && !isFullscreen;
  const fullscreenDrawerSlot =
    hasFullscreenSegmentPanel && isFullscreenPanelOpen ? (
      <FullscreenSegmentDrawer
        title={t('common:media_segments')}
        mode={mode}
        segments={fullscreenPanelSegments}
        activeClipId={activeClip?.segment.id}
        activeSegmentId={activeSegmentId}
        tooltipPortalProps={tooltipPortalProps}
        onSelectSegment={handleSelectFullSegment}
        onClose={() => setIsFullscreenPanelOpen(false)}
      />
    ) : null;

  return (
    <VideoPlayerView
      containerRef={containerRef}
      mediaRef={mediaRef}
      mode={mode}
      compact={compact}
      isFullscreen={isFullscreen}
      showVideoHeaderBar={showVideoHeaderBar}
      hasBottomSegmentBar={hasBottomSegmentBar}
      adaptiveAspectRatio={adaptiveAspectRatio}
      videoNaturalRatio={videoNaturalRatio}
      isPortraitAdaptiveVideo={isPortraitAdaptiveVideo}
      sourceName={sourceName}
      shouldLoadMedia={shouldLoadMedia}
      src={src}
      retryNonce={retryNonce}
      sharedMediaEvents={sharedMediaEvents}
      currentSegmentBannerText={currentSegmentBannerText}
      showVideoOverlays={showVideoOverlays}
      isPlaying={isPlaying}
      urlLoading={urlLoading}
      isBuffering={isBuffering}
      isFullscreenPanelOpen={isFullscreenPanelOpen}
      hasFullscreenSegmentPanel={hasFullscreenSegmentPanel}
      tooltipPortalProps={tooltipPortalProps}
      timeDisplayText={timeDisplayText}
      playLabel={playLabel}
      pauseLabel={pauseLabel}
      segmentsLabel={t('common:media_segments')}
      enterFullscreenLabel={t('common:enter_fullscreen')}
      exitFullscreenLabel={t('common:exit_fullscreen')}
      onMouseEnter={() => {
        setIsVideoHovered(true);
        wakeVideoControls();
      }}
      onMouseMove={() => {
        if (!isVideoHovered) {
          setIsVideoHovered(true);
        }
        wakeVideoControls();
      }}
      onMouseLeave={() => {
        setIsVideoHovered(false);
        // 点击播放/倍速/音量按钮后浏览器仍保留按钮焦点，移出画面时主动解除焦点态以免控件锁死常驻。
        setIsVideoFocused(false);
        if (!isVolumeDragging) {
          setIsVolumeOpen(false);
        }
        setIsSpeedOpen(false);
      }}
      onFocus={() => {
        setIsVideoFocused(true);
        wakeVideoControls();
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setIsVideoFocused(false);
        }
      }}
      onStageClick={(e) => {
        e.stopPropagation();
        wakeVideoControls();
        handleTogglePlay();
      }}
      onTogglePlay={handleTogglePlay}
      onToggleFullscreenPanel={() => setIsFullscreenPanelOpen((prev) => !prev)}
      onToggleFullscreen={handleFullscreen}
      controlsSlot={renderSharedControls(false)}
      fullscreenDrawerSlot={fullscreenDrawerSlot}
      bottomSegmentBar={bottomSegmentBar}
    />
  );
};

export default React.memo(MediaSegmentPlayer);
