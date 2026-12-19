import React from 'react';
import { Box, Flex } from '@chakra-ui/react';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type {
  MediaSegmentItem,
  MediaTimelineTrackItem,
  StitchedClipItem
} from '@fastgpt/global/core/dataset/mediaTimeline';

/** 播放器底部分段胶囊轨道（支持 clips 拼接模式与 full 整片时间比例/等分模式，含全屏暗色态）。 */
export const SegmentTrackBar = React.memo(function SegmentTrackBar({
  mode,
  isFullscreen,
  clips,
  activeClipId,
  segments,
  activeSegmentId,
  currentTime,
  canPositionTimelineByTime,
  timelineTracks,
  tooltipPortalProps,
  onSelectSegment
}: {
  mode: 'full' | 'slice' | 'clips';
  isFullscreen: boolean;
  clips: StitchedClipItem[];
  activeClipId?: string;
  segments: MediaSegmentItem[];
  activeSegmentId?: string;
  currentTime: number;
  canPositionTimelineByTime: boolean;
  timelineTracks: MediaTimelineTrackItem[];
  tooltipPortalProps?: { containerRef: React.RefObject<HTMLElement | null> };
  onSelectSegment: (seg: MediaSegmentItem) => void;
}) {
  const isDarkBar = isFullscreen;
  const containerBg = isDarkBar ? '#000000' : '#FBFBFC';

  const resolveBarColors = (seg: MediaSegmentItem, isActive: boolean) => ({
    bg: isActive
      ? seg.muted
        ? 'myGray.500'
        : '#3370FF'
      : seg.muted
        ? isDarkBar
          ? 'whiteAlpha.300'
          : 'myGray.300'
        : '#94B5FF',
    hoverBg: seg.muted ? 'myGray.500' : '#487FFF'
  });

  if (mode === 'clips') {
    return (
      <Box
        px={3}
        py={2}
        bg={containerBg}
        borderTop={isDarkBar ? 'none' : '1px solid'}
        borderColor={isDarkBar ? undefined : '#E8EBF0'}
        borderBottomRadius={isFullscreen ? 0 : '8px'}
        flexShrink={0}
      >
        <Flex gap={'2px'} w={'100%'} h={'8px'} alignItems={'center'}>
          {clips.map((clip, idx) => {
            const seg = clip.segment;
            const isActive = activeClipId === seg.id;
            const segTitle = seg.title?.trim() || '';
            return (
              <MyTooltip
                key={seg.id}
                shouldWrapChildren={false}
                placement={'top'}
                offset={[0, 8]}
                portalProps={tooltipPortalProps}
                isDisabled={!segTitle}
                label={segTitle}
              >
                <Box
                  as={'button'}
                  type={'button'}
                  aria-label={segTitle || `#${idx + 1}`}
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{ boxShadow: '0 0 0 2px #3370FF', h: '8px' }}
                  flex={`${clip.duration} 0 0`}
                  minW={'8px'}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={isActive ? '#3370FF' : '#94B5FF'}
                  _hover={{ bg: '#487FFF', h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onClick={() => onSelectSegment(seg)}
                />
              </MyTooltip>
            );
          })}
        </Flex>
      </Box>
    );
  }

  return (
    <Box
      px={3}
      py={2}
      bg={containerBg}
      borderTop={isDarkBar ? 'none' : '1px solid'}
      borderColor={isDarkBar ? undefined : '#E8EBF0'}
      borderBottomRadius={isFullscreen ? 0 : '8px'}
      flexShrink={0}
    >
      {canPositionTimelineByTime ? (
        <Flex gap={'2px'} w={'100%'} h={'8px'} alignItems={'center'}>
          {timelineTracks.map((entry) => {
            if (entry.kind === 'gap') {
              return (
                <Box
                  key={entry.key}
                  flex={`${entry.duration} 0 0`}
                  h={'6px'}
                  borderRadius={'3px'}
                  bg={isDarkBar ? 'whiteAlpha.200' : 'myGray.150'}
                  pointerEvents={'none'}
                />
              );
            }

            const { segment: seg, duration } = entry;
            const effectiveFullActiveId = activeSegmentId || segments[0]?.id;
            const isActive =
              effectiveFullActiveId === seg.id ||
              (!activeSegmentId &&
                currentTime >= seg.startSeconds &&
                (seg.endSeconds <= seg.startSeconds || currentTime < seg.endSeconds));

            const { bg, hoverBg } = resolveBarColors(seg, isActive);
            const segTitle = seg.title?.trim() || '';

            return (
              <MyTooltip
                key={seg.id}
                shouldWrapChildren={false}
                placement={'top'}
                offset={[0, 8]}
                portalProps={tooltipPortalProps}
                isDisabled={!segTitle}
                label={segTitle}
              >
                <Box
                  as={'button'}
                  type={'button'}
                  aria-label={
                    segTitle
                      ? `${seg.startTime} - ${seg.endTime} ${segTitle}`
                      : `${seg.startTime} - ${seg.endTime}`
                  }
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{ boxShadow: '0 0 0 2px #3370FF', h: '8px' }}
                  flex={`${duration} 0 0`}
                  minW={'6px'}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={bg}
                  _hover={{ bg: hoverBg, h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onClick={() => onSelectSegment(seg)}
                />
              </MyTooltip>
            );
          })}
        </Flex>
      ) : (
        <Flex gap={'2px'} w={'100%'} h={'8px'} alignItems={'center'}>
          {segments.map((seg) => {
            const isActive = (activeSegmentId || segments[0]?.id) === seg.id;
            const { bg, hoverBg } = resolveBarColors(seg, isActive);
            const segTitle = seg.title?.trim() || '';
            return (
              <MyTooltip
                key={seg.id}
                shouldWrapChildren={false}
                placement={'top'}
                offset={[0, 8]}
                portalProps={tooltipPortalProps}
                isDisabled={!segTitle}
                label={segTitle}
              >
                <Box
                  as={'button'}
                  type={'button'}
                  aria-label={
                    segTitle
                      ? `${seg.startTime} - ${seg.endTime} ${segTitle}`
                      : `${seg.startTime} - ${seg.endTime}`
                  }
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{ boxShadow: '0 0 0 2px #3370FF', h: '8px' }}
                  flex={1}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={bg}
                  _hover={{ bg: hoverBg, h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onClick={() => onSelectSegment(seg)}
                />
              </MyTooltip>
            );
          })}
        </Flex>
      )}
    </Box>
  );
});
