import React, { useMemo, useRef } from 'react';
import { Box, Flex } from '@chakra-ui/react';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { formatMediaTimeRange } from '@fastgpt/global/core/dataset/utils';
import type {
  MediaSegmentItem,
  MediaTimelineTrackItem,
  StitchedClipItem
} from '@fastgpt/global/core/dataset/mediaTimeline';

const DENSE_SEGMENT_THRESHOLD = 40;

/** 播放器底部分段胶囊轨道（支持 clips 拼接模式、full 整片比例/等分模式与长文件密集紧凑轨，含单 Tab 方向键漫游）。 */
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
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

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

  // 全片轨道过滤掉已被前序完全覆盖的零时长项，保证比例条总宽严格等于 100%。
  const visibleFullTracks = useMemo(
    () =>
      timelineTracks.filter(
        (entry) => entry.kind === 'gap' || (!entry.covered && entry.duration > 0)
      ),
    [timelineTracks]
  );

  const handleRovingKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    currentIndex: number,
    list: ReadonlyArray<{ segment: MediaSegmentItem; seekStart?: number }>,
    focusButton = true
  ) => {
    if (list.length === 0) return;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextIndex = Math.min(list.length - 1, currentIndex + 1);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextIndex = Math.max(0, currentIndex - 1);
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = list.length - 1;
    }
    if (nextIndex === null) return;
    e.preventDefault();
    const target = list[nextIndex];
    if (!target) return;
    if (focusButton) {
      buttonRefs.current[nextIndex]?.focus();
    }
    onSelectSegment(
      target.seekStart !== undefined
        ? { ...target.segment, startSeconds: target.seekStart }
        : target.segment
    );
  };

  if (mode === 'clips') {
    const isDenseClips = clips.length > DENSE_SEGMENT_THRESHOLD;
    const activeIdx = Math.max(
      0,
      clips.findIndex((clip) => clip.segment.id === activeClipId)
    );
    const clipTargets = clips.map((clip) => ({
      segment: clip.segment,
      seekStart: clip.startSeconds
    }));

    return (
      <Box
        px={3}
        py={'6px'}
        bg={containerBg}
        borderTop={isDarkBar ? 'none' : '1px solid'}
        borderColor={isDarkBar ? undefined : '#E8EBF0'}
        borderBottomRadius={isFullscreen ? 0 : '8px'}
        flexShrink={0}
      >
        <Flex
          role={'group'}
          gap={isDenseClips ? '1px' : '2px'}
          w={'100%'}
          h={'12px'}
          p={'2px'}
          alignItems={'center'}
          overflow={'hidden'}
        >
          {clips.map((clip, idx) => {
            const seg = clip.segment;
            const isActive = activeClipId === seg.id;
            const segTitle = seg.title?.trim() || '';
            const flexWeight = clip.duration > 0 ? clip.duration : 1;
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
                  ref={(el: HTMLButtonElement | null) => {
                    buttonRefs.current[idx] = el;
                  }}
                  as={'button'}
                  type={'button'}
                  tabIndex={idx === activeIdx ? 0 : -1}
                  aria-label={segTitle || `#${idx + 1}`}
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{
                    boxShadow: 'inset 0 0 0 1px #FFFFFF, 0 0 0 2px #3370FF',
                    h: '8px'
                  }}
                  flex={`${flexWeight} 1 0%`}
                  minW={isDenseClips ? 0 : '8px'}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={isActive ? '#3370FF' : '#94B5FF'}
                  _hover={{ bg: '#487FFF', h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onKeyDown={(e: React.KeyboardEvent<HTMLButtonElement>) =>
                    handleRovingKeyDown(e, idx, clipTargets)
                  }
                  onClick={() => onSelectSegment({ ...seg, startSeconds: clip.startSeconds })}
                />
              </MyTooltip>
            );
          })}
        </Flex>
      </Box>
    );
  }

  const effectiveFullActiveId = activeSegmentId || segments[0]?.id;
  const fullSegmentEntries = visibleFullTracks.filter(
    (entry): entry is Extract<MediaTimelineTrackItem, { kind: 'segment' }> =>
      entry.kind === 'segment'
  );
  const isDenseFull =
    (canPositionTimelineByTime ? fullSegmentEntries.length : segments.length) >
    DENSE_SEGMENT_THRESHOLD;

  if (isDenseFull) {
    const denseList = canPositionTimelineByTime
      ? fullSegmentEntries.map((entry) => ({
          segment: entry.segment,
          startSeconds: entry.startSeconds,
          endSeconds: entry.endSeconds,
          duration: entry.duration
        }))
      : segments.map((seg) => ({
          segment: seg,
          startSeconds: seg.startSeconds,
          endSeconds: seg.endSeconds,
          duration: 1
        }));
    const activeIdx = Math.max(
      0,
      denseList.findIndex(
        (entry) =>
          entry.segment.id === effectiveFullActiveId ||
          (!activeSegmentId && currentTime >= entry.startSeconds && currentTime < entry.endSeconds)
      )
    );
    const activeEntry = denseList[activeIdx];
    const activeLabel = activeEntry
      ? activeEntry.segment.title?.trim() ||
        formatMediaTimeRange({
          startSeconds: activeEntry.startSeconds,
          endSeconds: activeEntry.endSeconds
        })
      : '';
    const totalTrackWeight = (canPositionTimelineByTime ? visibleFullTracks : denseList).reduce(
      (sum, entry) => sum + Math.max(0, entry.duration),
      0
    );

    const handleDenseTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (denseList.length === 0 || totalTrackWeight <= 0) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (rect.width <= 0) return;
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      const targetWeight = ratio * totalTrackWeight;

      if (canPositionTimelineByTime) {
        let acc = 0;
        let lastSeg: MediaSegmentItem | undefined;
        for (const entry of visibleFullTracks) {
          acc += Math.max(0, entry.duration);
          if (entry.kind === 'segment') {
            lastSeg = entry.segment;
            if (targetWeight <= acc) {
              onSelectSegment(entry.segment);
              return;
            }
          }
        }
        if (lastSeg) onSelectSegment(lastSeg);
        return;
      }

      const idx = Math.min(denseList.length - 1, Math.floor(ratio * denseList.length));
      if (denseList[idx]) {
        onSelectSegment(denseList[idx].segment);
      }
    };

    // 长文件（> 40 段）改用容器内连续轨：零水平溢出，提供单一 Tab 停靠点并用左右方向键切段。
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
        <Flex
          role={'slider'}
          tabIndex={0}
          aria-label={activeLabel || `1 / ${denseList.length}`}
          aria-valuemin={1}
          aria-valuemax={denseList.length}
          aria-valuenow={activeIdx + 1}
          aria-valuetext={activeLabel}
          w={'100%'}
          h={'8px'}
          borderRadius={'3px'}
          overflow={'hidden'}
          alignItems={'center'}
          cursor={'pointer'}
          outline={'none'}
          _focusVisible={{ boxShadow: '0 0 0 2px #3370FF' }}
          onClick={handleDenseTrackClick}
          onKeyDown={(e: React.KeyboardEvent<HTMLDivElement>) =>
            handleRovingKeyDown(
              e,
              activeIdx,
              denseList.map((entry) => ({ segment: entry.segment })),
              false
            )
          }
        >
          {canPositionTimelineByTime
            ? visibleFullTracks.map((entry) => {
                if (entry.kind === 'gap') {
                  return (
                    <Box
                      key={entry.key}
                      flex={`${entry.duration} 1 0%`}
                      minW={0}
                      h={'6px'}
                      bg={isDarkBar ? 'whiteAlpha.200' : 'myGray.150'}
                      pointerEvents={'none'}
                    />
                  );
                }
                const isActive =
                  effectiveFullActiveId === entry.segment.id ||
                  (!activeSegmentId &&
                    currentTime >= entry.startSeconds &&
                    currentTime < entry.endSeconds);
                const { bg } = resolveBarColors(entry.segment, isActive);
                return (
                  <Box
                    key={entry.key}
                    flex={`${entry.duration} 1 0%`}
                    minW={0}
                    h={isActive ? '8px' : '6px'}
                    bg={bg}
                    pointerEvents={'none'}
                  />
                );
              })
            : denseList.map((entry) => {
                const isActive = effectiveFullActiveId === entry.segment.id;
                const { bg } = resolveBarColors(entry.segment, isActive);
                return (
                  <Box
                    key={entry.segment.id}
                    flex={'1 1 0%'}
                    minW={0}
                    h={isActive ? '8px' : '6px'}
                    bg={bg}
                    pointerEvents={'none'}
                  />
                );
              })}
        </Flex>
      </Box>
    );
  }

  const rovingTargets = (
    canPositionTimelineByTime ? fullSegmentEntries.map((entry) => entry.segment) : segments
  ).map((segment) => ({ segment }));
  const activeRovingIdx = Math.max(
    0,
    rovingTargets.findIndex((entry) => entry.segment.id === effectiveFullActiveId)
  );
  let segmentButtonCursor = 0;

  return (
    <Box
      px={3}
      py={'6px'}
      bg={containerBg}
      borderTop={isDarkBar ? 'none' : '1px solid'}
      borderColor={isDarkBar ? undefined : '#E8EBF0'}
      borderBottomRadius={isFullscreen ? 0 : '8px'}
      flexShrink={0}
    >
      {canPositionTimelineByTime ? (
        <Flex
          role={'group'}
          gap={'2px'}
          w={'100%'}
          h={'12px'}
          p={'2px'}
          alignItems={'center'}
          overflow={'hidden'}
        >
          {visibleFullTracks.map((entry) => {
            if (entry.kind === 'gap') {
              return (
                <Box
                  key={entry.key}
                  flex={`${entry.duration} 1 0%`}
                  minW={0}
                  h={'6px'}
                  borderRadius={'3px'}
                  bg={isDarkBar ? 'whiteAlpha.200' : 'myGray.150'}
                  pointerEvents={'none'}
                />
              );
            }

            const { segment: seg, duration, startSeconds, endSeconds } = entry;
            const buttonIdx = segmentButtonCursor;
            segmentButtonCursor += 1;
            const isActive =
              effectiveFullActiveId === seg.id ||
              (!activeSegmentId && currentTime >= startSeconds && currentTime < endSeconds);

            const { bg, hoverBg } = resolveBarColors(seg, isActive);
            const segTitle = seg.title?.trim() || '';
            const timeLabel = formatMediaTimeRange({ startSeconds, endSeconds });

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
                  ref={(el: HTMLButtonElement | null) => {
                    buttonRefs.current[buttonIdx] = el;
                  }}
                  as={'button'}
                  type={'button'}
                  tabIndex={buttonIdx === activeRovingIdx ? 0 : -1}
                  aria-label={segTitle ? `${timeLabel} ${segTitle}` : timeLabel}
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{
                    boxShadow: 'inset 0 0 0 1px #FFFFFF, 0 0 0 2px #3370FF',
                    h: '8px'
                  }}
                  flex={`${duration} 1 0%`}
                  minW={'6px'}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={bg}
                  _hover={{ bg: hoverBg, h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onKeyDown={(e: React.KeyboardEvent<HTMLButtonElement>) =>
                    handleRovingKeyDown(e, buttonIdx, rovingTargets)
                  }
                  onClick={() => onSelectSegment(seg)}
                />
              </MyTooltip>
            );
          })}
        </Flex>
      ) : (
        <Flex
          role={'group'}
          gap={'2px'}
          w={'100%'}
          h={'12px'}
          p={'2px'}
          alignItems={'center'}
          overflow={'hidden'}
        >
          {segments.map((seg, idx) => {
            const isActive = effectiveFullActiveId === seg.id;
            const { bg, hoverBg } = resolveBarColors(seg, isActive);
            const segTitle = seg.title?.trim() || '';
            const timeLabel = formatMediaTimeRange({
              startSeconds: seg.startSeconds,
              endSeconds: seg.endSeconds
            });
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
                  ref={(el: HTMLButtonElement | null) => {
                    buttonRefs.current[idx] = el;
                  }}
                  as={'button'}
                  type={'button'}
                  tabIndex={idx === activeRovingIdx ? 0 : -1}
                  aria-label={segTitle ? `${timeLabel} ${segTitle}` : timeLabel}
                  aria-pressed={isActive}
                  p={0}
                  border={'none'}
                  outline={'none'}
                  _focusVisible={{
                    boxShadow: 'inset 0 0 0 1px #FFFFFF, 0 0 0 2px #3370FF',
                    h: '8px'
                  }}
                  flex={'1 1 0%'}
                  minW={0}
                  h={isActive ? '8px' : '6px'}
                  borderRadius={'3px'}
                  bg={bg}
                  _hover={{ bg: hoverBg, h: '8px' }}
                  transition={'background-color 0.15s, height 0.15s'}
                  cursor={'pointer'}
                  onKeyDown={(e: React.KeyboardEvent<HTMLButtonElement>) =>
                    handleRovingKeyDown(e, idx, rovingTargets)
                  }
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
