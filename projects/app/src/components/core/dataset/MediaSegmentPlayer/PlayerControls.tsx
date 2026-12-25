import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Flex, IconButton } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';

const PLAYBACK_RATES = [0.5, 1, 1.25, 2] as const;
const PLAYBACK_RATE_MENU_OPTIONS = [...PLAYBACK_RATES].reverse();

const formatPlaybackRate = (rate: number) =>
  Number.isInteger(rate) ? `${rate.toFixed(1)}x` : `${rate}x`;

const resolveShouldOpenUpward = (el: HTMLElement | null) => {
  if (!el || typeof window === 'undefined') return false;
  const rect = el.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom;
  const spaceAbove = rect.top;
  return spaceBelow < 185 && spaceAbove > spaceBelow;
};

/** 固定 40×24 尺寸的倍速切换控件，支持 hover 与点击呼出，避免倍速文字变化引起进度条移位。 */
export const SpeedControl = React.memo(function SpeedControl({
  isLight,
  playbackRate,
  speedLabel,
  isOpen,
  onOpenChange,
  onSelectRate
}: {
  isLight: boolean;
  playbackRate: number;
  speedLabel: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectRate: (rate: number) => void;
}) {
  const controlRef = useRef<HTMLDivElement | null>(null);
  const openedByHoverRef = useRef(false);
  const [openUpward, setOpenUpward] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      openedByHoverRef.current = false;
      return;
    }
    const handleDocPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (controlRef.current && !controlRef.current.contains(target)) {
        openedByHoverRef.current = false;
        onOpenChange(false);
      }
    };
    document.addEventListener('pointerdown', handleDocPointerDown);
    return () => {
      document.removeEventListener('pointerdown', handleDocPointerDown);
    };
  }, [isOpen, onOpenChange]);

  const effectiveUpward = !isLight || openUpward;
  const buttonLabel = playbackRate === 1 ? speedLabel : formatPlaybackRate(playbackRate);

  return (
    <Box
      ref={controlRef}
      position={'relative'}
      flexShrink={0}
      onMouseEnter={() => {
        if (!isOpen) {
          openedByHoverRef.current = true;
        }
        if (isLight) {
          setOpenUpward(resolveShouldOpenUpward(controlRef.current));
        }
        onOpenChange(true);
      }}
      onMouseLeave={() => {
        openedByHoverRef.current = false;
        onOpenChange(false);
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {isOpen && (
        <Box
          position={'absolute'}
          {...(effectiveUpward ? { bottom: '100%', pb: 1.5 } : { top: '100%', pt: 1.5 })}
          left={'50%'}
          transform={'translateX(-50%)'}
          zIndex={30}
        >
          <Flex
            flexDir={'column'}
            py={1}
            px={1}
            minW={'54px'}
            borderRadius={'6px'}
            bg={isLight ? 'white' : 'rgba(17, 24, 36, 0.88)'}
            border={'1px solid'}
            borderColor={isLight ? '#E8EBF0' : 'whiteAlpha.200'}
            boxShadow={
              isLight
                ? '0px 4px 10px 0px rgba(19, 51, 107, 0.12), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
                : '0px 6px 16px rgba(0, 0, 0, 0.35)'
            }
            backdropFilter={isLight ? undefined : 'blur(8px)'}
            gap={0.5}
          >
            {PLAYBACK_RATE_MENU_OPTIONS.map((rate) => {
              const isSelected = playbackRate === rate;
              return (
                <Box
                  key={rate}
                  as={'button'}
                  type={'button'}
                  px={2}
                  py={1}
                  borderRadius={'4px'}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  lineHeight={'16px'}
                  textAlign={'center'}
                  whiteSpace={'nowrap'}
                  color={
                    isSelected
                      ? isLight
                        ? 'primary.600'
                        : '#6B9BFF'
                      : isLight
                        ? 'myGray.700'
                        : 'white'
                  }
                  bg={isSelected ? (isLight ? 'primary.50' : 'whiteAlpha.200') : 'transparent'}
                  _hover={{
                    bg: isLight ? 'myGray.100' : 'whiteAlpha.200'
                  }}
                  onClick={(e: React.MouseEvent) => {
                    e.stopPropagation();
                    openedByHoverRef.current = false;
                    onSelectRate(rate);
                  }}
                >
                  {formatPlaybackRate(rate)}
                </Box>
              );
            })}
          </Flex>
        </Box>
      )}
      <Flex
        as={'button'}
        type={'button'}
        w={'40px'}
        h={'24px'}
        minW={'40px'}
        maxW={'40px'}
        alignItems={'center'}
        justifyContent={'center'}
        px={0}
        py={0}
        borderRadius={'4px'}
        fontSize={'12px'}
        fontWeight={'500'}
        lineHeight={'16px'}
        letterSpacing={'0.5px'}
        textAlign={'center'}
        whiteSpace={'nowrap'}
        color={isLight ? '#667085' : 'white'}
        _hover={{ bg: isLight ? 'myGray.100' : 'whiteAlpha.200' }}
        transition={'background-color 0.15s'}
        onClick={(e: React.MouseEvent) => {
          e.stopPropagation();
          if (openedByHoverRef.current) {
            openedByHoverRef.current = false;
            onOpenChange(true);
            return;
          }
          if (isLight) {
            setOpenUpward(resolveShouldOpenUpward(controlRef.current));
          }
          onOpenChange(!isOpen);
        }}
      >
        {buttonLabel}
      </Flex>
    </Box>
  );
});

/** 音量调节控件：hover 呼出竖向音量滑块，上下拖动联动解除静音，点击按钮切换静音态。 */
export const VolumeControl = React.memo(function VolumeControl({
  isLight,
  compact,
  effectiveVolume,
  isMuted,
  isOpen,
  isDragging,
  onOpenChange,
  onDraggingChange,
  onApplyVolume,
  onToggleMute
}: {
  isLight: boolean;
  compact: boolean;
  effectiveVolume: number;
  isMuted: boolean;
  isOpen: boolean;
  isDragging: boolean;
  onOpenChange: (open: boolean) => void;
  onDraggingChange: (dragging: boolean) => void;
  onApplyVolume: (nextVolume: number) => void;
  onToggleMute: () => void;
}) {
  const controlRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const isDraggingRef = useRef(false);
  const [openUpward, setOpenUpward] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const handleDocPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!isDraggingRef.current && controlRef.current && !controlRef.current.contains(target)) {
        onOpenChange(false);
      }
    };
    document.addEventListener('pointerdown', handleDocPointerDown);
    return () => {
      document.removeEventListener('pointerdown', handleDocPointerDown);
    };
  }, [isOpen, onOpenChange]);

  const updateVolumeFromClientY = useCallback(
    (clientY: number) => {
      const bar = barRef.current;
      if (!bar) return;
      const rect = bar.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = 1 - Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      onApplyVolume(ratio);
    },
    [onApplyVolume]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      isDraggingRef.current = true;
      onDraggingChange(true);
      e.currentTarget.setPointerCapture?.(e.pointerId);
      updateVolumeFromClientY(e.clientY);
    },
    [onDraggingChange, updateVolumeFromClientY]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!isDraggingRef.current) return;
      e.stopPropagation();
      updateVolumeFromClientY(e.clientY);
    },
    [updateVolumeFromClientY]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.stopPropagation();
      if (!isDraggingRef.current) return;
      isDraggingRef.current = false;
      onDraggingChange(false);
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      const rect = controlRef.current?.getBoundingClientRect();
      const isInside =
        Boolean(rect) &&
        e.clientX >= rect!.left &&
        e.clientX <= rect!.right &&
        e.clientY >= rect!.top &&
        e.clientY <= rect!.bottom;
      if (!isInside) {
        onOpenChange(false);
      }
    },
    [onDraggingChange, onOpenChange]
  );

  const effectiveUpward = !isLight || openUpward;
  const volumePercent = Math.round(effectiveVolume * 100);

  return (
    <Box
      ref={controlRef}
      position={'relative'}
      flexShrink={0}
      onMouseEnter={() => {
        if (isLight) {
          setOpenUpward(resolveShouldOpenUpward(controlRef.current));
        }
        onOpenChange(true);
      }}
      onMouseLeave={() => {
        if (!isDraggingRef.current) {
          onOpenChange(false);
        }
      }}
      onClick={(e) => e.stopPropagation()}
    >
      {(isOpen || isDragging) && (
        <Box
          position={'absolute'}
          {...(effectiveUpward ? { bottom: '100%', pb: '4px' } : { top: '100%', pt: '4px' })}
          left={'50%'}
          transform={'translateX(-50%)'}
          zIndex={30}
        >
          <Flex
            flexDir={'column'}
            alignItems={'center'}
            gap={'8px'}
            h={compact ? '128px' : '160px'}
            minW={'36px'}
            px={'4px'}
            py={'8px'}
            borderRadius={'4px'}
            bg={isLight ? 'white' : 'rgba(17, 24, 36, 0.56)'}
            border={isLight ? '1px solid' : 'none'}
            borderColor={isLight ? '#E8EBF0' : undefined}
            boxShadow={
              isLight
                ? '0px 4px 10px 0px rgba(19, 51, 107, 0.12), 0px 0px 1px 0px rgba(19, 51, 107, 0.10)'
                : 'none'
            }
            backdropFilter={isLight ? undefined : 'blur(12px)'}
          >
            <Box
              ref={barRef}
              flex={1}
              w={'16px'}
              display={'flex'}
              justifyContent={'center'}
              position={'relative'}
              cursor={'pointer'}
              userSelect={'none'}
              sx={{ touchAction: 'none' }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            >
              <Box
                w={'4px'}
                h={'100%'}
                borderRadius={'full'}
                bg={isLight ? '#F4F4F7' : 'rgba(255, 255, 255, 0.16)'}
                position={'relative'}
              >
                <Box
                  position={'absolute'}
                  left={0}
                  bottom={0}
                  w={'4px'}
                  h={`${volumePercent}%`}
                  borderRadius={'full'}
                  bg={isLight ? '#487FFF' : 'rgba(255, 255, 255, 0.42)'}
                />
                <Box
                  position={'absolute'}
                  left={'50%'}
                  bottom={`${volumePercent}%`}
                  transform={'translate(-50%, 50%)'}
                  w={'8px'}
                  h={'8px'}
                  borderRadius={'full'}
                  bg={isLight ? '#3370FF' : 'white'}
                  pointerEvents={'none'}
                />
              </Box>
            </Box>
            <Box
              as={'span'}
              fontSize={'12px'}
              fontWeight={'500'}
              lineHeight={'16px'}
              letterSpacing={'0.5px'}
              color={isLight ? '#667085' : 'white'}
              textAlign={'center'}
              whiteSpace={'nowrap'}
              sx={{ fontVariantNumeric: 'tabular-nums' }}
              userSelect={'none'}
            >
              {volumePercent}%
            </Box>
          </Flex>
        </Box>
      )}
      <IconButton
        aria-label={isMuted ? 'Unmute' : 'Mute'}
        size={'xs'}
        minW={'24px'}
        h={'24px'}
        borderRadius={'6px'}
        variant={'ghost'}
        color={isLight ? '#667085' : 'white'}
        _hover={{ bg: isLight ? 'myGray.100' : 'whiteAlpha.200' }}
        icon={
          <MyIcon
            name={
              effectiveVolume <= 0.001
                ? 'core/dataset/media/volumeMute'
                : 'core/dataset/media/volume'
            }
            w={'16px'}
            h={'16px'}
          />
        }
        onClick={(e) => {
          e.stopPropagation();
          onToggleMute();
        }}
      />
    </Box>
  );
});

/** 可拖拽进度条（含已缓冲进度、hover 时间/章节气泡与拖拽态圆点）。 */
export const ProgressScrubber = React.memo(function ProgressScrubber({
  isLight,
  barRef,
  progressPercent,
  bufferedPercent,
  isDragging,
  hoverScrub,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  onPointerLeave
}: {
  isLight: boolean;
  barRef: React.RefObject<HTMLDivElement>;
  progressPercent: number;
  bufferedPercent: number;
  isDragging: boolean;
  hoverScrub: { ratio: number; label: string } | null;
  onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: React.PointerEvent<HTMLDivElement>) => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
}) {
  return (
    <Box
      ref={barRef}
      position={'relative'}
      flex={1}
      h={'16px'}
      display={'flex'}
      alignItems={'center'}
      cursor={'pointer'}
      userSelect={'none'}
      sx={{ touchAction: 'none' }}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onPointerLeave={onPointerLeave}
    >
      {hoverScrub && (
        <Box
          position={'absolute'}
          bottom={'calc(100% + 6px)'}
          left={`${hoverScrub.ratio * 100}%`}
          transform={`translateX(${-hoverScrub.ratio * 100}%)`}
          px={2}
          py={0.5}
          borderRadius={'4px'}
          bg={'rgba(15, 23, 42, 0.92)'}
          color={'white'}
          fontSize={'11px'}
          fontFamily={'mono'}
          lineHeight={'16px'}
          whiteSpace={'nowrap'}
          maxW={'240px'}
          overflow={'hidden'}
          textOverflow={'ellipsis'}
          boxShadow={'md'}
          pointerEvents={'none'}
          zIndex={25}
        >
          {hoverScrub.label}
        </Box>
      )}
      <Box
        w={'100%'}
        h={hoverScrub ? '6px' : '4px'}
        borderRadius={'full'}
        bg={isLight ? '#F4F4F7' : 'rgba(255, 255, 255, 0.16)'}
        position={'relative'}
        overflow={'hidden'}
        transition={'height 0.12s ease'}
      >
        {bufferedPercent > 0 && (
          <Box
            position={'absolute'}
            left={0}
            top={0}
            h={'100%'}
            w={`${bufferedPercent}%`}
            bg={isLight ? '#C4CBD7' : 'rgba(255, 255, 255, 0.24)'}
            borderRadius={'full'}
            transition={'width 0.15s linear'}
          />
        )}
        <Box
          position={'relative'}
          h={'100%'}
          w={`${progressPercent}%`}
          bg={'#487FFF'}
          borderRadius={'full'}
          transition={isDragging ? 'none' : 'width 0.1s linear'}
        />
        {hoverScrub && (
          <Box
            position={'absolute'}
            top={0}
            bottom={0}
            left={`${hoverScrub.ratio * 100}%`}
            w={'2px'}
            transform={'translateX(-50%)'}
            bg={isLight ? '#487FFF' : 'whiteAlpha.800'}
            pointerEvents={'none'}
          />
        )}
      </Box>
      {(hoverScrub || isDragging) && (
        <Box
          position={'absolute'}
          left={`${progressPercent}%`}
          top={'50%'}
          transform={'translate(-50%, -50%)'}
          w={'10px'}
          h={'10px'}
          borderRadius={'full'}
          bg={'#487FFF'}
          border={'2px solid white'}
          boxShadow={'sm'}
          pointerEvents={'none'}
        />
      )}
    </Box>
  );
});
