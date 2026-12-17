import React from 'react';
import { Box, Flex, IconButton } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type { MediaSegmentItem } from '@fastgpt/global/core/dataset/mediaTimeline';

/** 全屏右侧「片段」半透明深色覆盖抽屉（通底至 bottom:0，底栏 zIndex=25 浮于其上）。 */
export const FullscreenSegmentDrawer = React.memo(function FullscreenSegmentDrawer({
  title,
  mode,
  segments,
  activeClipId,
  activeSegmentId,
  tooltipPortalProps,
  onSelectSegment,
  onClose
}: {
  title: string;
  mode: 'full' | 'slice' | 'clips';
  segments: MediaSegmentItem[];
  activeClipId?: string;
  activeSegmentId?: string;
  tooltipPortalProps?: { containerRef: React.RefObject<HTMLElement | null> };
  onSelectSegment: (seg: MediaSegmentItem) => void;
  onClose: () => void;
}) {
  return (
    <Flex
      position={'absolute'}
      top={0}
      right={0}
      bottom={0}
      w={'360px'}
      maxW={'85vw'}
      flexDir={'column'}
      bg={'rgba(17, 24, 36, 0.80)'}
      backdropFilter={'blur(12px)'}
      zIndex={20}
      cursor={'default'}
      onMouseMove={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <Flex
        alignItems={'center'}
        justifyContent={'space-between'}
        minH={'56px'}
        pl={'24px'}
        pr={'16px'}
        flexShrink={0}
      >
        <Box as={'span'} fontSize={'16px'} fontWeight={'500'} lineHeight={'16px'} color={'white'}>
          {title}
        </Box>
        <IconButton
          aria-label={'Close'}
          size={'sm'}
          w={'30px'}
          h={'30px'}
          minW={'30px'}
          borderRadius={'8px'}
          variant={'ghost'}
          color={'white'}
          _hover={{ bg: 'whiteAlpha.200' }}
          icon={<MyIcon name={'common/closeLight'} w={'20px'} />}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
        />
      </Flex>
      <Flex
        flex={1}
        minH={0}
        flexDir={'column'}
        gap={'4px'}
        px={'12px'}
        pb={'52px'}
        overflowY={'auto'}
      >
        {segments.map((seg, idx) => {
          const isSelected =
            mode === 'clips'
              ? activeClipId === seg.id
              : activeSegmentId === seg.id || (!activeSegmentId && seg.id === segments[0]?.id);
          const textColor = isSelected ? '#2B5FD9' : seg.muted ? '#8A95A7' : '#E8EBF0';
          const drawerTitle =
            seg.title || (mode === 'clips' ? `#${idx + 1}` : `${seg.startTime} - ${seg.endTime}`);
          return (
            <Flex
              key={seg.id}
              as={'button'}
              type={'button'}
              w={'100%'}
              textAlign={'left'}
              border={'none'}
              outline={'none'}
              aria-current={isSelected ? 'true' : undefined}
              _focusVisible={{ boxShadow: '0 0 0 2px #3370FF' }}
              alignItems={'center'}
              gap={'8px'}
              px={'12px'}
              py={'10px'}
              borderRadius={'8px'}
              bg={isSelected ? '#F0F4FF' : 'transparent'}
              _hover={isSelected ? undefined : { bg: '#1D2532' }}
              cursor={'pointer'}
              transition={'background-color 0.15s'}
              flexShrink={0}
              onClick={() => onSelectSegment(seg)}
            >
              <MyTooltip
                label={drawerTitle}
                showOnlyWhenOverflow
                shouldWrapChildren={false}
                portalProps={tooltipPortalProps}
              >
                <Box
                  as={'span'}
                  flex={1}
                  minW={0}
                  fontSize={'14px'}
                  fontWeight={isSelected || !seg.muted ? '500' : '400'}
                  lineHeight={'20px'}
                  color={textColor}
                  noOfLines={1}
                >
                  {drawerTitle}
                </Box>
              </MyTooltip>
              {mode !== 'clips' && (
                <Box
                  as={'span'}
                  fontSize={'12px'}
                  fontWeight={'500'}
                  lineHeight={'16px'}
                  letterSpacing={'0.5px'}
                  color={textColor}
                  flexShrink={0}
                  whiteSpace={'nowrap'}
                  sx={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {seg.startTime} - {seg.endTime}
                </Box>
              )}
            </Flex>
          );
        })}
      </Flex>
    </Flex>
  );
});
