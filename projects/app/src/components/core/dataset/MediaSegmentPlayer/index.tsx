import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'next-i18next';
import type { MediaSegmentItem } from '@fastgpt/global/core/dataset/mediaTimeline';
import type { MediaSourceAuth } from './useCollectionMediaUrl';
import { ProgressScrubber, SpeedControl, VolumeControl } from './PlayerControls';
import { SegmentTrackBar } from './SegmentTrackBar';
import { FullscreenSegmentDrawer } from './FullscreenSegmentDrawer';
import { AudioPlayerView } from './AudioPlayerView';
import { VideoPlayerView } from './VideoPlayerView';
import { MediaPlaybackFallbackBar, resolveMediaFallbackActions } from './MediaPlaybackFallbackBar';
import { useMediaTimelineMapping } from './useMediaTimelineMapping';
import { useMediaPlaybackEngine } from './useMediaPlaybackEngine';
import { useMediaControlsOverlay } from './useMediaControlsOverlay';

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
  // full / clips mode props
  segments?: MediaSegmentItem[];
  activeSegmentId?: string;
  onSelectSegment?: (segmentId: string) => void;
  onActiveSegmentChange?: (segmentId: string) => void;
  // slice mode props
  startSeconds?: number;
  endSeconds?: number;
  title?: string;
  compact?: boolean;
  /** 隐藏播放器顶栏（例如知识库详情页、分块弹窗、整片抽屉顶栏已承载文件名时避免重复）。 */
  hideHeader?: boolean;
  /** 视频画面高度按真实宽高比自适应（默认开启，确保竖屏视频在各场景不被 16:9 裁切出大面积黑边）。 */
  adaptiveAspectRatio?: boolean;
  /** 非全屏竖屏/近方形视频的最大画面高度覆盖（如详情页左栏 `calc(100vh - 270px)`）。 */
  maxPortraitHeight?: string;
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
  title,
  compact = false,
  hideHeader = false,
  adaptiveAspectRatio = true,
  maxPortraitHeight,
  playTrigger,
  pauseTrigger,
  onPlayingChange
}: MediaSegmentPlayerProps) => {
  const { t } = useTranslation();
  const resetControlsIdleRef = useRef<() => void>(() => {});
  const handlePlaybackPaused = useCallback(() => {
    resetControlsIdleRef.current();
  }, []);

  const engine = useMediaPlaybackEngine({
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
    onPlaybackPaused: handlePlaybackPaused
  });

  const timeline = useMediaTimelineMapping({
    mode,
    segments,
    activeSegmentId,
    startSeconds,
    endSeconds,
    title,
    mediaDuration: engine.mediaDuration,
    currentTime: engine.currentTime,
    onCommitSeek: engine.commitSeek
  });

  const overlay = useMediaControlsOverlay({
    mediaRef: engine.mediaRef,
    isPlaying: engine.isPlaying,
    isDragging: timeline.isDragging
  });
  useEffect(() => {
    resetControlsIdleRef.current = overlay.resetControlsIdle;
  }, [overlay.resetControlsIdle]);

  const { handleTogglePlay, handleRetryLoad, sharedMediaEvents } = engine.createPlaybackHandlers({
    stitchedTimeline: timeline.stitchedTimeline,
    activeClipIndex: timeline.activeClipIndex,
    activeClip: timeline.activeClip,
    sliceBounds: timeline.sliceBounds,
    isSliceLocked: timeline.isSliceLocked,
    computeBufferedPercent: timeline.computeBufferedPercent,
    findFullSegmentAtTime: timeline.findFullSegmentAtTime
  });

  const handleSelectRateWithClose = useCallback(
    (nextRate: number) => {
      engine.handleSelectRate(nextRate);
      overlay.setIsSpeedOpen(false);
    },
    [engine, overlay]
  );

  const currentSegmentBannerText = useMemo(
    () =>
      timeline.currentSegmentTitle
        ? t('common:media_current_segment', { title: timeline.currentSegmentTitle })
        : '',
    [t, timeline.currentSegmentTitle]
  );

  const fullscreenPanelSegments = useMemo(() => {
    if (mode === 'clips') return timeline.stitchedTimeline.clips.map((c) => c.segment);
    if (mode === 'full') return segments;
    return [];
  }, [mode, segments, timeline.stitchedTimeline.clips]);

  const hasFullscreenSegmentPanel =
    mediaType === 'video' &&
    overlay.isFullscreen &&
    ((mode === 'full' && fullscreenPanelSegments.length > 0) ||
      (mode === 'clips' && fullscreenPanelSegments.length > 1));

  if (!canDownloadSource) {
    return null;
  }

  if (engine.urlError || engine.decodeError) {
    const { canOpenSourceFile, canRetryLoad } = resolveMediaFallbackActions({
      urlError: engine.urlError,
      urlErrorKind: engine.urlErrorKind,
      decodeErrorKind: engine.decodeErrorKind,
      src: engine.src
    });
    const fallbackMessage =
      engine.urlErrorKind === 'notFound'
        ? t('common:error_collection_not_exist')
        : engine.urlErrorKind === 'unauthorized'
          ? t('common:core.dataset.error.unAuthDatasetFile')
          : engine.urlError || engine.decodeErrorKind === 'network'
            ? t('common:load_failed')
            : engine.decodeErrorKind === 'sourceFailed'
              ? t('common:media_playback_load_or_unsupported')
              : t('common:media_playback_unsupported');

    return (
      <MediaPlaybackFallbackBar
        mediaType={mediaType}
        fallbackMessage={fallbackMessage}
        canOpenSourceFile={canOpenSourceFile}
        canRetryLoad={canRetryLoad}
        src={engine.src}
        openSourceLabel={t('common:media_playback_open_source')}
        retryLabel={t('common:media_playback_retry')}
        onRetryLoad={handleRetryLoad}
      />
    );
  }

  const hasBottomSegmentBar =
    (mode === 'clips' && timeline.stitchedTimeline.clips.length > 1) ||
    (mode === 'full' && segments.length > 0);

  const bottomSegmentBar = hasBottomSegmentBar ? (
    <SegmentTrackBar
      mode={mode}
      isFullscreen={overlay.isFullscreen}
      clips={timeline.stitchedTimeline.clips}
      activeClipId={timeline.activeClip?.segment.id}
      segments={segments}
      activeSegmentId={activeSegmentId}
      currentTime={engine.currentTime}
      canPositionTimelineByTime={timeline.canPositionTimelineByTime}
      timelineTracks={timeline.timelineTracks}
      tooltipPortalProps={overlay.tooltipPortalProps}
      onSelectSegment={engine.handleSelectFullSegment}
    />
  ) : null;

  const speedLabel = t('common:media_playback_speed');
  const playLabel = t('common:media_play');
  const pauseLabel = t('common:media_pause');

  const renderSharedControls = (isLight: boolean) => (
    <>
      <ProgressScrubber
        isLight={isLight}
        barRef={timeline.progressBarRef}
        progressPercent={timeline.progressPercent}
        bufferedPercent={engine.bufferedPercent}
        isDragging={timeline.isDragging}
        hoverScrub={timeline.hoverScrub}
        onPointerDown={timeline.handleProgressPointerDown}
        onPointerMove={timeline.handleProgressPointerMove}
        onPointerUp={timeline.handleProgressPointerUp}
        onPointerCancel={timeline.handleProgressPointerCancel}
        onPointerLeave={timeline.handleProgressPointerLeave}
      />
      <SpeedControl
        isLight={isLight}
        playbackRate={engine.playbackRate}
        speedLabel={speedLabel}
        isOpen={overlay.isSpeedOpen}
        onOpenChange={overlay.setIsSpeedOpen}
        onSelectRate={handleSelectRateWithClose}
      />
      <VolumeControl
        isLight={isLight}
        compact={compact}
        effectiveVolume={engine.effectiveVolume}
        isMuted={engine.isMuted}
        isOpen={overlay.isVolumeOpen}
        isDragging={overlay.isVolumeDragging}
        onOpenChange={overlay.setIsVolumeOpen}
        onDraggingChange={overlay.setIsVolumeDragging}
        onApplyVolume={engine.applyVolume}
        onToggleMute={engine.handleToggleMute}
      />
    </>
  );

  if (mediaType === 'audio') {
    return (
      <AudioPlayerView
        containerRef={overlay.containerRef}
        mediaRef={engine.mediaRef}
        elevateZIndex={overlay.isSpeedOpen || overlay.isVolumeOpen || overlay.isVolumeDragging}
        shouldLoadMedia={engine.shouldLoadMedia}
        src={engine.src}
        retryNonce={engine.retryNonce}
        sharedMediaEvents={sharedMediaEvents}
        showFilenameRow={!hideHeader && Boolean(sourceName)}
        sourceName={sourceName}
        currentSegmentBannerText={currentSegmentBannerText}
        isPlaying={engine.isPlaying}
        urlLoading={engine.urlLoading}
        isBuffering={engine.isBuffering}
        playLabel={playLabel}
        pauseLabel={pauseLabel}
        timeDisplayText={timeline.timeDisplayText}
        onTogglePlay={handleTogglePlay}
        controlsSlot={renderSharedControls(true)}
        bottomSegmentBar={bottomSegmentBar}
      />
    );
  }

  const showVideoHeaderBar = !hideHeader && Boolean(sourceName) && !overlay.isFullscreen;
  const fullscreenDrawerSlot =
    hasFullscreenSegmentPanel && overlay.isFullscreenPanelOpen ? (
      <FullscreenSegmentDrawer
        title={t('common:media_segments')}
        mode={mode}
        segments={fullscreenPanelSegments}
        activeClipId={timeline.activeClip?.segment.id}
        activeSegmentId={activeSegmentId}
        tooltipPortalProps={overlay.tooltipPortalProps}
        onSelectSegment={engine.handleSelectFullSegment}
        onClose={() => overlay.setIsFullscreenPanelOpen(false)}
      />
    ) : null;

  return (
    <VideoPlayerView
      containerRef={overlay.containerRef}
      mediaRef={engine.mediaRef}
      mode={mode}
      compact={compact}
      isFullscreen={overlay.isFullscreen}
      showVideoHeaderBar={showVideoHeaderBar}
      hasBottomSegmentBar={hasBottomSegmentBar}
      adaptiveAspectRatio={adaptiveAspectRatio}
      videoNaturalRatio={engine.videoNaturalRatio}
      maxPortraitHeight={maxPortraitHeight}
      sourceName={sourceName}
      shouldLoadMedia={engine.shouldLoadMedia}
      src={engine.src}
      retryNonce={engine.retryNonce}
      sharedMediaEvents={sharedMediaEvents}
      currentSegmentBannerText={currentSegmentBannerText}
      showVideoOverlays={overlay.showVideoOverlays}
      isPlaying={engine.isPlaying}
      urlLoading={engine.urlLoading}
      isBuffering={engine.isBuffering}
      isFullscreenPanelOpen={overlay.isFullscreenPanelOpen}
      hasFullscreenSegmentPanel={hasFullscreenSegmentPanel}
      tooltipPortalProps={overlay.tooltipPortalProps}
      timeDisplayText={timeline.timeDisplayText}
      playLabel={playLabel}
      pauseLabel={pauseLabel}
      segmentsLabel={t('common:media_segments')}
      enterFullscreenLabel={t('common:enter_fullscreen')}
      exitFullscreenLabel={t('common:exit_fullscreen')}
      onMouseEnter={overlay.handleStageMouseEnter}
      onMouseMove={overlay.handleStageMouseMove}
      onMouseLeave={overlay.handleStageMouseLeave}
      onFocus={overlay.handleStageFocus}
      onBlur={overlay.handleStageBlur}
      onStageClick={(e) => {
        e.stopPropagation();
        overlay.wakeVideoControls();
        handleTogglePlay();
      }}
      onTogglePlay={handleTogglePlay}
      onToggleFullscreenPanel={() => overlay.setIsFullscreenPanelOpen((prev) => !prev)}
      onToggleFullscreen={overlay.handleFullscreen}
      controlsSlot={renderSharedControls(false)}
      fullscreenDrawerSlot={fullscreenDrawerSlot}
      bottomSegmentBar={bottomSegmentBar}
    />
  );
};

export default React.memo(MediaSegmentPlayer);
