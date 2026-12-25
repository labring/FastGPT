import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * 负责播放器的全屏切换、悬浮控件自动隐藏以及倍速/音量浮层交互状态，
 * 与底层播放生命周期和进度时间映射解耦。
 */
export const useMediaControlsOverlay = ({
  mediaRef,
  isPlaying,
  isDragging
}: {
  mediaRef: React.RefObject<HTMLVideoElement | HTMLAudioElement | null>;
  isPlaying: boolean;
  isDragging: boolean;
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const controlsIdleTimerRef = useRef<number>();

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isFullscreenPanelOpen, setIsFullscreenPanelOpen] = useState(false);
  const [isControlsIdle, setIsControlsIdle] = useState(false);
  const [isVideoHovered, setIsVideoHovered] = useState(false);
  const [isVideoFocused, setIsVideoFocused] = useState(false);
  const [isSpeedOpen, setIsSpeedOpen] = useState(false);
  const [isVolumeOpen, setIsVolumeOpen] = useState(false);
  const [isVolumeDragging, setIsVolumeDragging] = useState(false);

  const shouldAutoHideControls =
    isPlaying && !isDragging && !isSpeedOpen && !isVolumeOpen && !isVolumeDragging;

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

  const handleFullscreen = useCallback(() => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      return;
    }
    const target = containerRef.current ?? mediaRef.current;
    if (target && 'requestFullscreen' in target && typeof target.requestFullscreen === 'function') {
      target.requestFullscreen().catch(() => {});
    }
  }, [mediaRef]);

  // 视频画面内三层叠加（顶部「当前片段：xxx」+ 中央播/停按钮 + 底部渐层控制栏）共享同一显隐状态：
  // 播放期间鼠标移出立即隐藏，悬停/聚焦无操作 2.5s 后自动隐藏；暂停、拖拽或展开倍速/音量浮层时保持可见。
  const showVideoOverlays =
    !isPlaying ||
    isDragging ||
    isSpeedOpen ||
    isVolumeOpen ||
    isVolumeDragging ||
    (!isControlsIdle && (isFullscreen || isVideoHovered || isVideoFocused));

  // 全屏时将 Tooltip Portal 挂载到全屏容器内部，避免挂在 document.body 上被浏览器 top-layer 遮挡。
  const tooltipPortalProps = useMemo(
    () => (isFullscreen ? { containerRef } : undefined),
    [isFullscreen]
  );

  const handleStageMouseEnter = useCallback(() => {
    setIsVideoHovered(true);
    wakeVideoControls();
  }, [wakeVideoControls]);

  const handleStageMouseMove = useCallback(() => {
    if (!isVideoHovered) {
      setIsVideoHovered(true);
    }
    wakeVideoControls();
  }, [isVideoHovered, wakeVideoControls]);

  const handleStageMouseLeave = useCallback(() => {
    setIsVideoHovered(false);
    // 点击播放/倍速/音量按钮后浏览器仍保留按钮焦点，移出画面时主动解除焦点态以免控件锁死常驻。
    setIsVideoFocused(false);
    if (!isVolumeDragging) {
      setIsVolumeOpen(false);
    }
    setIsSpeedOpen(false);
  }, [isVolumeDragging]);

  const handleStageFocus = useCallback(() => {
    setIsVideoFocused(true);
    wakeVideoControls();
  }, [wakeVideoControls]);

  const handleStageBlur = useCallback((e: React.FocusEvent<HTMLDivElement>) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsVideoFocused(false);
    }
  }, []);

  const resetControlsIdle = useCallback(() => {
    setIsControlsIdle(false);
  }, []);

  return {
    containerRef,
    isFullscreen,
    isFullscreenPanelOpen,
    setIsFullscreenPanelOpen,
    isSpeedOpen,
    setIsSpeedOpen,
    isVolumeOpen,
    setIsVolumeOpen,
    isVolumeDragging,
    setIsVolumeDragging,
    showVideoOverlays,
    tooltipPortalProps,
    wakeVideoControls,
    resetControlsIdle,
    handleFullscreen,
    handleStageMouseEnter,
    handleStageMouseMove,
    handleStageMouseLeave,
    handleStageFocus,
    handleStageBlur
  };
};
