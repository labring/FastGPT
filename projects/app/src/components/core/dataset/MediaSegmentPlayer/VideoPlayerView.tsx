import React from 'react';
import { Box, Flex, IconButton, Spinner } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

/** 视频播放器视图（含文件名顶栏、自适应比例画面、三层同步显隐叠层、底栏控制与全屏片段抽屉插槽）。 */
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
  isPortraitAdaptiveVideo,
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
  isPortraitAdaptiveVideo: boolean;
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
  const videoOuterBg =
    isFullscreen || (!showVideoHeaderBar && !hasBottomSegmentBar) ? '#0F172A' : 'white';

  return (
    <Box
      ref={containerRef}
      w={'100%'}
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
      {/* 仅对话内联等未隐藏顶栏场景显示单行简洁文件名（对齐 Figma 3397:10400：h=32、16px 图标、#FBFBFC 底色） */}
      {showVideoHeaderBar && (
        <Flex
          alignItems={'center'}
          h={'32px'}
          px={3}
          bg={'#FBFBFC'}
          borderBottom={'1px solid'}
          borderColor={'#E8EBF0'}
          borderTopRadius={'8px'}
          gap={2}
          flexShrink={0}
        >
          <MyIcon name={'file/fill/video'} w={'16px'} h={'16px'} flexShrink={0} />
          <Box
            as={'span'}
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
        </Flex>
      )}

      {/* 视频画面容器：支持竖屏自适应拉长，三层叠加（当前片段 / 中央按钮 / 底部渐层控制栏）同步显隐 */}
      <Box
        position={'relative'}
        w={'100%'}
        bg={'#0F172A'}
        flex={isFullscreen ? 1 : undefined}
        minH={isFullscreen ? 0 : undefined}
        maxH={
          isFullscreen
            ? 'none'
            : isPortraitAdaptiveVideo
              ? 'calc(100vh - 270px)'
              : compact
                ? '200px'
                : mode === 'clips'
                  ? '280px'
                  : '320px'
        }
        aspectRatio={
          isFullscreen
            ? undefined
            : adaptiveAspectRatio && videoNaturalRatio
              ? videoNaturalRatio
              : 16 / 9
        }
        borderTopRadius={isFullscreen || showVideoHeaderBar ? 0 : '8px'}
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
          borderTopRadius={isFullscreen || showVideoHeaderBar ? 0 : '8px'}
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

          {/* 顶层渐层叠加：当前片段标题（与中央按钮、底部控制栏同步显隐） */}
          {currentSegmentBannerText && (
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
          gap={2}
          px={3}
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
            fontSize={'12px'}
            fontWeight={'500'}
            lineHeight={'16px'}
            letterSpacing={'0.5px'}
            color={'white'}
            flexShrink={0}
            minW={'74px'}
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
