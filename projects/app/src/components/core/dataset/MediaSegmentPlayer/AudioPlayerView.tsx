import React from 'react';
import { Box, Flex, HStack, Spinner } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';

/** 音频播放器浅色卡片视图（含顶部文件名/当前片段常驻栏、主播控行与可选底部分段条）。 */
export const AudioPlayerView = React.memo(function AudioPlayerView({
  containerRef,
  mediaRef,
  elevateZIndex,
  shouldLoadMedia,
  src,
  retryNonce,
  sharedMediaEvents,
  showFilenameRow,
  sourceName,
  currentSegmentBannerText,
  isPlaying,
  urlLoading,
  isBuffering,
  playLabel,
  pauseLabel,
  timeDisplayText,
  onTogglePlay,
  controlsSlot,
  bottomSegmentBar
}: {
  containerRef: React.RefObject<HTMLDivElement>;
  mediaRef: React.RefObject<HTMLVideoElement | HTMLAudioElement>;
  elevateZIndex: boolean;
  shouldLoadMedia: boolean;
  src: string;
  retryNonce: number;
  sharedMediaEvents: React.AudioHTMLAttributes<HTMLAudioElement>;
  showFilenameRow: boolean;
  sourceName?: string;
  currentSegmentBannerText: string;
  isPlaying: boolean;
  urlLoading: boolean;
  isBuffering: boolean;
  playLabel: string;
  pauseLabel: string;
  timeDisplayText: string;
  onTogglePlay: () => void;
  controlsSlot: React.ReactNode;
  bottomSegmentBar: React.ReactNode;
}) {
  return (
    <Box
      ref={containerRef}
      position={'relative'}
      zIndex={elevateZIndex ? 20 : undefined}
      w={'100%'}
      borderRadius={'8px'}
      bg={'white'}
      whiteSpace={'normal'}
      wordBreak={'normal'}
      boxShadow={
        '0px 4px 10px 0px rgba(19, 51, 107, 0.10), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
      }
      overflow={'visible'}
    >
      {shouldLoadMedia && src && (
        <Box as={'span'} display={'none'}>
          <audio
            key={`${src}#${retryNonce}`}
            ref={mediaRef as React.RefObject<HTMLAudioElement>}
            src={src}
            preload={'metadata'}
            {...sharedMediaEvents}
          />
        </Box>
      )}

      {/* 顶行：音频的「当前片段：xxx」常驻显示，不自动隐藏 */}
      {(showFilenameRow || currentSegmentBannerText) && (
        <Flex
          alignItems={'center'}
          justifyContent={'space-between'}
          h={'32px'}
          px={3}
          gap={3}
          borderTopRadius={'8px'}
        >
          {showFilenameRow ? (
            <>
              <HStack spacing={2} minW={0} flexShrink={1}>
                <MyIcon name={'file/fill/audio'} w={'20px'} h={'20px'} flexShrink={0} />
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
              </HStack>
              {currentSegmentBannerText && (
                <Box
                  as={'span'}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  lineHeight={'16px'}
                  letterSpacing={'0.5px'}
                  color={'#667085'}
                  noOfLines={1}
                  minW={0}
                  flexShrink={1}
                  textAlign={'right'}
                >
                  {currentSegmentBannerText}
                </Box>
              )}
            </>
          ) : (
            <Box
              as={'span'}
              fontSize={'14px'}
              fontWeight={'500'}
              lineHeight={'20px'}
              letterSpacing={'0.1px'}
              color={'#111824'}
              noOfLines={1}
              minW={0}
            >
              {currentSegmentBannerText}
            </Box>
          )}
        </Flex>
      )}

      {/* 音频控制行 */}
      <Flex alignItems={'center'} gap={2} px={3} py={2}>
        <MyTooltip
          shouldWrapChildren={false}
          placement={'top'}
          offset={[0, 8]}
          label={isPlaying ? pauseLabel : playLabel}
        >
          <Flex
            as={'button'}
            type={'button'}
            aria-label={isPlaying ? pauseLabel : playLabel}
            w={'24px'}
            h={'24px'}
            borderRadius={'full'}
            bg={'#3370FF'}
            color={'white'}
            alignItems={'center'}
            justifyContent={'center'}
            flexShrink={0}
            boxShadow={'0px 4px 5px rgba(19, 51, 107, 0.10), 0px 0px 0.5px rgba(19, 51, 107, 0.10)'}
            _hover={{ bg: '#2B5FD9' }}
            transition={'background-color 0.15s'}
            onClick={(e: React.MouseEvent) => {
              e.stopPropagation();
              onTogglePlay();
            }}
          >
            {urlLoading || isBuffering ? (
              <Spinner color={'white'} size={'xs'} />
            ) : (
              <MyIcon
                name={isPlaying ? 'core/dataset/media/pause' : 'core/dataset/media/play'}
                w={'13px'}
                h={'13px'}
              />
            )}
          </Flex>
        </MyTooltip>

        <Box
          as={'span'}
          fontSize={'12px'}
          fontWeight={'500'}
          lineHeight={'16px'}
          letterSpacing={'0.5px'}
          color={'#8A95A7'}
          flexShrink={0}
          minW={'74px'}
          whiteSpace={'nowrap'}
          sx={{ fontVariantNumeric: 'tabular-nums' }}
        >
          {timeDisplayText}
        </Box>

        {controlsSlot}
      </Flex>

      {bottomSegmentBar}
    </Box>
  );
});
