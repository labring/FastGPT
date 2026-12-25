import React from 'react';
import { Box, Flex, IconButton, Spinner } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

const MIN_PORTRAIT_PLAYER_WIDTH_PX = 260;

/**
 * 计算视频播放器外层宽度与舞台尺寸：
 * - 竖屏或近方形视频在非全屏态按真实比例收敛外层宽度（保底 260px 以确保底栏控件不溢出），避免宽容器下左右大面积黑边；
 * - 横屏与全屏维持既有 100% 宽度布局。
 */
export const resolveVideoStageLayout = ({
  isFullscreen,
  adaptiveAspectRatio,
  videoNaturalRatio,
  compact,
  mode,
  maxPortraitHeight
}: {
  isFullscreen: boolean;
  adaptiveAspectRatio: boolean;
  videoNaturalRatio: number | null;
  compact: boolean;
  mode: 'full' | 'slice' | 'clips';
  maxPortraitHeight?: string;
}) => {
  if (isFullscreen) {
    return {
      isPortraitOrSquare: false,
      containerMaxW: '100%',
      containerMarginX: undefined as 'auto' | undefined,
      stageMaxH: 'none',
      stageAspectRatio: undefined as number | undefined
    };
  }

  const isPortraitOrSquare =
    adaptiveAspectRatio && videoNaturalRatio !== null && videoNaturalRatio < 1.05;

  if (isPortraitOrSquare && videoNaturalRatio) {
    const stageMaxH =
      maxPortraitHeight ?? (compact ? '300px' : mode === 'clips' ? '440px' : '380px');
    const trimmed = stageMaxH.trim();
    const heightExpr =
      trimmed.startsWith('calc(') && trimmed.endsWith(')') ? trimmed.slice(5, -1) : trimmed;
    return {
      isPortraitOrSquare: true,
      containerMaxW: `max(${MIN_PORTRAIT_PLAYER_WIDTH_PX}px, calc((${heightExpr}) * ${videoNaturalRatio}))`,
      containerMarginX: mode === 'clips' ? undefined : ('auto' as const),
      stageMaxH,
      stageAspectRatio: videoNaturalRatio
    };
  }

  return {
    isPortraitOrSquare: false,
    containerMaxW: '100%',
    containerMarginX: undefined as 'auto' | undefined,
    stageMaxH: compact ? '200px' : mode === 'clips' ? '280px' : '320px',
    stageAspectRatio: adaptiveAspectRatio && videoNaturalRatio ? videoNaturalRatio : 16 / 9
  };
};

/** 视频播放器视图（含文件名与当前片段顶栏、自适应比例画面、控制栏与全屏片段抽屉插槽）。 */
export const VideoPlayerView = React.memo(function VideoPlayerView({
  containerRef,
  mediaRef,
  mode,
  compact,
  isFullscreen,
  showVideoHeaderBar,
  hasBottomSegmentBar,
  adaptiveAspectRatio,
  videoNaturalRatio,
  maxPortraitHeight,
  sourceName,
  shouldLoadMedia,
  src,
  retryNonce,
  sharedMediaEvents,
  currentSegmentBannerText,
  showVideoOverlays,
  isPlaying,
  urlLoading,
  isBuffering,
  isFullscreenPanelOpen,
  hasFullscreenSegmentPanel,
  tooltipPortalProps,
  timeDisplayText,
  playLabel,
  pauseLabel,
  segmentsLabel,
  enterFullscreenLabel,
  exitFullscreenLabel,
  onMouseEnter,
  onMouseMove,
  onMouseLeave,
  onFocus,
  onBlur,
  onStageClick,
  onTogglePlay,
  onToggleFullscreenPanel,
  onToggleFullscreen,
  controlsSlot,
  fullscreenDrawerSlot,
  bottomSegmentBar
}: {
  containerRef: React.RefObject<HTMLDivElement>;
  mediaRef: React.RefObject<HTMLVideoElement | HTMLAudioElement>;
  mode: 'full' | 'slice' | 'clips';
  compact: boolean;
  isFullscreen: boolean;
  showVideoHeaderBar: boolean;
  hasBottomSegmentBar: boolean;
  adaptiveAspectRatio: boolean;
  videoNaturalRatio: number | null;
  maxPortraitHeight?: string;
  sourceName?: string;
  shouldLoadMedia: boolean;
  src: string;
  retryNonce: number;
  sharedMediaEvents: React.VideoHTMLAttributes<HTMLVideoElement>;
  currentSegmentBannerText: string;
  showVideoOverlays: boolean;
  isPlaying: boolean;
  urlLoading: boolean;
  isBuffering: boolean;
  isFullscreenPanelOpen: boolean;
  hasFullscreenSegmentPanel: boolean;
  tooltipPortalProps?: { containerRef: React.RefObject<HTMLElement> };
  timeDisplayText: string;
  playLabel: string;
  pauseLabel: string;
  segmentsLabel: string;
  enterFullscreenLabel: string;
  exitFullscreenLabel: string;
  onMouseEnter: () => void;
  onMouseMove: () => void;
  onMouseLeave: () => void;
  onFocus: () => void;
  onBlur: (e: React.FocusEvent<HTMLDivElement>) => void;
  onStageClick: (e: React.MouseEvent<HTMLDivElement>) => void;
  onTogglePlay: () => void;
  onToggleFullscreenPanel: () => void;
  onToggleFullscreen: () => void;
  controlsSlot: React.ReactNode;
  fullscreenDrawerSlot: React.ReactNode;
  bottomSegmentBar: React.ReactNode;
}) {
  const layout = resolveVideoStageLayout({
    isFullscreen,
    adaptiveAspectRatio,
    videoNaturalRatio,
    compact,
    mode,
    maxPortraitHeight
  });
  // 非全屏态把「当前片段：...」置于视频画布之外的轻量顶栏，避免静态暂停首帧被顶部渐变条遮挡；
  // 全屏态仍保留画面顶部浮层随控制栏显隐。
  const showExternalSegmentBar = !isFullscreen && Boolean(currentSegmentBannerText);
  const hasTopBar = !isFullscreen && (showVideoHeaderBar || showExternalSegmentBar);
  const videoOuterBg = isFullscreen || (!hasTopBar && !hasBottomSegmentBar) ? '#0F172A' : 'white';

  return (
    <Box
      ref={containerRef}
      w={'100%'}
      maxW={layout.containerMaxW}
      mx={layout.containerMarginX}
      h={isFullscreen ? '100%' : undefined}
      display={isFullscreen ? 'flex' : 'block'}
      flexDirection={isFullscreen ? 'column' : undefined}
      borderRadius={isFullscreen ? 0 : '8px'}
      border={isFullscreen ? 'none' : '1px solid'}
      borderColor={'#E8EBF0'}
      bg={videoOuterBg}
      whiteSpace={'normal'}
      wordBreak={'normal'}
      overflow={'visible'}
    >
      {/* 非全屏顶栏：文件名与当前片段标题均渲染在视频画面外，不遮挡视频内容 */}
      {hasTopBar && (
        <Box
          bg={'#FBFBFC'}
          borderBottom={'1px solid'}
          borderColor={'#E8EBF0'}
          borderTopRadius={'8px'}
          flexShrink={0}
        >
          {showVideoHeaderBar && (
            <Flex alignItems={'center'} h={'32px'} px={3} gap={2}>
              <MyIcon name={'file/fill/video'} w={'16px'} h={'16px'} flexShrink={0} />
              <MyTooltip label={sourceName} showOnlyWhenOverflow shouldWrapChildren={false}>
                <Box
                  as={'span'}
                  flex={1}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  lineHeight={'16px'}
                  letterSpacing={'0.5px'}
                  color={'#111824'}
                  noOfLines={1}
                  minW={0}
                >
                  {sourceName}
                </Box>
              </MyTooltip>
            </Flex>
          )}
          {showExternalSegmentBar && (
            <Flex
              alignItems={'center'}
              h={showVideoHeaderBar ? '26px' : '32px'}
              px={3}
              pb={showVideoHeaderBar ? '4px' : 0}
            >
              <MyTooltip
                label={currentSegmentBannerText}
                showOnlyWhenOverflow
                shouldWrapChildren={false}
              >
                <Box
                  as={'span'}
                  flex={1}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  lineHeight={'16px'}
                  letterSpacing={'0.2px'}
                  color={showVideoHeaderBar ? '#667085' : '#111824'}
                  noOfLines={1}
                  minW={0}
                >
                  {currentSegmentBannerText}
                </Box>
              </MyTooltip>
            </Flex>
          )}
        </Box>
      )}

      {/* 视频画面容器：支持竖屏按真实宽高比自适应尺寸，避免宽容器产生大面积左右黑边 */}
      <Box
        position={'relative'}
        w={'100%'}
        bg={'#0F172A'}
        flex={isFullscreen ? 1 : undefined}
        minH={isFullscreen ? 0 : undefined}
        maxH={layout.stageMaxH}
        aspectRatio={layout.stageAspectRatio}
        borderTopRadius={isFullscreen || hasTopBar ? 0 : '8px'}
        borderBottomRadius={isFullscreen || hasBottomSegmentBar ? 0 : '8px'}
        display={'flex'}
        alignItems={'center'}
        justifyContent={'center'}
        cursor={isFullscreen && !showVideoOverlays && !isFullscreenPanelOpen ? 'none' : 'pointer'}
        onMouseEnter={onMouseEnter}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
        onFocus={onFocus}
        onBlur={onBlur}
        onClick={onStageClick}
      >
        {/* 内层裁剪画面圆角，保证上方/下方弹出的倍速与音量浮层不受 overflow:hidden 裁切 */}
        <Box
          position={'absolute'}
          inset={0}
          overflow={'hidden'}
          borderTopRadius={isFullscreen || hasTopBar ? 0 : '8px'}
          borderBottomRadius={isFullscreen || hasBottomSegmentBar ? 0 : '8px'}
          display={'flex'}
          alignItems={'center'}
          justifyContent={'center'}
        >
          {urlLoading ? (
            <Spinner color={'white'} size={'sm'} />
          ) : shouldLoadMedia && src ? (
            <Box
              key={`${src}#${retryNonce}`}
              as={'video'}
              ref={mediaRef as React.RefObject<HTMLVideoElement>}
              src={src}
              preload={'metadata'}
              playsInline
              w={'100%'}
              h={'100%'}
              objectFit={'contain'}
              {...sharedMediaEvents}
            />
          ) : null}

          {/* 全屏模式顶部渐层叠加：当前片段标题（与底部控制栏同步显隐） */}
          {isFullscreen && currentSegmentBannerText && (
            <Flex
              position={'absolute'}
              top={0}
              left={0}
              right={0}
              h={'40px'}
              px={3}
              alignItems={'center'}
              bg={'linear-gradient(180deg, rgba(0, 0, 0, 0.58) 0%, rgba(0, 0, 0, 0) 100%)'}
              opacity={showVideoOverlays ? 1 : 0}
              transition={'opacity 0.2s ease'}
              pointerEvents={'none'}
              zIndex={5}
            >
              <Box
                as={'span'}
                fontSize={'14px'}
                fontWeight={'500'}
                lineHeight={'20px'}
                letterSpacing={'0.1px'}
                color={'white'}
                noOfLines={1}
                minW={0}
              >
                {currentSegmentBannerText}
              </Box>
            </Flex>
          )}
        </Box>

        {/* 中央缓冲 / 暂停态播放圆形按钮（播放期间不展示中央暂停图标，避免遮挡视频画面） */}
        {!urlLoading && isBuffering && (
          <Flex
            position={'absolute'}
            alignItems={'center'}
            justifyContent={'center'}
            w={compact ? '36px' : '44px'}
            h={compact ? '36px' : '44px'}
            borderRadius={'full'}
            bg={'blackAlpha.600'}
            pointerEvents={'none'}
            zIndex={6}
          >
            <Spinner color={'white'} size={'sm'} />
          </Flex>
        )}
        {!urlLoading && !isBuffering && (
          <Flex
            position={'absolute'}
            alignItems={'center'}
            justifyContent={'center'}
            w={compact ? '36px' : '44px'}
            h={compact ? '36px' : '44px'}
            borderRadius={'full'}
            bg={'#3370FF'}
            color={'white'}
            boxShadow={
              '0px 4px 10px 0px rgba(19, 51, 107, 0.10), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
            }
            opacity={!isPlaying ? 1 : 0}
            transition={'opacity 0.2s ease, transform 0.15s ease'}
            pointerEvents={'none'}
            zIndex={6}
          >
            <MyIcon
              name={'core/dataset/media/play'}
              w={compact ? '18px' : '24px'}
              h={compact ? '18px' : '24px'}
            />
          </Flex>
        )}

        {fullscreenDrawerSlot}

        {/* 底部渐层叠加控制栏（与顶部当前片段、中央按钮同步显隐；zIndex=25 确保全屏下音量/倍速浮层高于右侧片段抽屉） */}
        <Flex
          position={'absolute'}
          left={0}
          right={0}
          bottom={0}
          h={'40px'}
          alignItems={'center'}
          gap={layout.isPortraitOrSquare ? 1.5 : 2}
          px={layout.isPortraitOrSquare ? 2 : 3}
          py={2}
          bg={'linear-gradient(0deg, rgba(0, 0, 0, 0.72) 0%, rgba(0, 0, 0, 0) 100%)'}
          borderBottomRadius={isFullscreen || hasBottomSegmentBar ? 0 : '8px'}
          color={'white'}
          opacity={showVideoOverlays ? 1 : 0}
          pointerEvents={showVideoOverlays ? 'auto' : 'none'}
          transition={'opacity 0.2s ease'}
          zIndex={25}
          onClick={(e) => e.stopPropagation()}
        >
          <MyTooltip
            shouldWrapChildren={false}
            placement={'top'}
            offset={[0, 8]}
            portalProps={tooltipPortalProps}
            label={isPlaying ? pauseLabel : playLabel}
          >
            <IconButton
              aria-label={isPlaying ? pauseLabel : playLabel}
              size={'xs'}
              minW={'24px'}
              h={'24px'}
              borderRadius={'6px'}
              variant={'ghost'}
              color={'white'}
              _hover={{ bg: 'whiteAlpha.200' }}
              isLoading={urlLoading}
              icon={
                <MyIcon
                  name={isPlaying ? 'core/dataset/media/pause' : 'core/dataset/media/play'}
                  w={isPlaying ? '18px' : '22px'}
                  h={isPlaying ? '18px' : '22px'}
                />
              }
              onClick={(e) => {
                e.stopPropagation();
                onTogglePlay();
              }}
            />
          </MyTooltip>

          <Box
            as={'span'}
            fontSize={layout.isPortraitOrSquare ? '11px' : '12px'}
            fontWeight={'500'}
            lineHeight={'16px'}
            letterSpacing={layout.isPortraitOrSquare ? '0.2px' : '0.5px'}
            color={'white'}
            flexShrink={0}
            minW={layout.isPortraitOrSquare ? '66px' : '74px'}
            whiteSpace={'nowrap'}
            sx={{ fontVariantNumeric: 'tabular-nums' }}
          >
            {timeDisplayText}
          </Box>

          {controlsSlot}

          {hasFullscreenSegmentPanel && (
            <MyTooltip
              shouldWrapChildren={false}
              placement={'top'}
              offset={[0, 8]}
              portalProps={tooltipPortalProps}
              label={segmentsLabel}
            >
              <IconButton
                aria-label={segmentsLabel}
                size={'xs'}
                minW={'24px'}
                h={'24px'}
                borderRadius={'6px'}
                variant={'ghost'}
                color={isFullscreenPanelOpen ? '#6B9BFF' : 'white'}
                bg={isFullscreenPanelOpen ? 'whiteAlpha.200' : 'transparent'}
                _hover={{ bg: 'whiteAlpha.200' }}
                icon={<MyIcon name={'core/dataset/media/segmentsPanel'} w={'16px'} h={'16px'} />}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFullscreenPanel();
                }}
              />
            </MyTooltip>
          )}

          <MyTooltip
            shouldWrapChildren={false}
            placement={'top'}
            offset={[0, 8]}
            portalProps={tooltipPortalProps}
            label={isFullscreen ? exitFullscreenLabel : enterFullscreenLabel}
          >
            <IconButton
              aria-label={isFullscreen ? exitFullscreenLabel : enterFullscreenLabel}
              size={'xs'}
              minW={'24px'}
              h={'24px'}
              borderRadius={'6px'}
              variant={'ghost'}
              color={'white'}
              _hover={{ bg: 'whiteAlpha.200' }}
              icon={
                <MyIcon
                  name={
                    isFullscreen
                      ? 'core/dataset/media/fullscreenExit'
                      : 'core/dataset/media/fullscreenEnter'
                  }
                  w={'16px'}
                  h={'16px'}
                />
              }
              onClick={(e) => {
                e.stopPropagation();
                onToggleFullscreen();
              }}
            />
          </MyTooltip>
        </Flex>
      </Box>

      {/* 底部分段蓝条：始终常显（含全屏模式） */}
      {bottomSegmentBar}
    </Box>
  );
});
