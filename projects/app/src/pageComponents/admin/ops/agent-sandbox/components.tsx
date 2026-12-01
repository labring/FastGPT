'use client';
import React from 'react';
import { Box, Button, Flex, HStack, Text, type BoxProps } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  getUsageColorScheme,
  USAGE_BAR_COLOR_MAP
} from './utils';

type EllipsisTextProps = Omit<BoxProps, 'children'> & {
  text: string;
  tooltip?: string;
  showOnlyWhenOverflow?: boolean;
  tooltipDisabled?: boolean;
  type?: 'button' | 'submit' | 'reset';
};

/** 统一单行省略文本组件：默认仅横向截断时弹出 Tooltip。 */
export const EllipsisText = ({
  text,
  tooltip,
  showOnlyWhenOverflow = true,
  tooltipDisabled = false,
  ...boxProps
}: EllipsisTextProps) => {
  const label = tooltip ?? text;
  return (
    <MyTooltip
      label={label}
      showOnlyWhenOverflow={showOnlyWhenOverflow}
      shouldWrapChildren={showOnlyWhenOverflow ? undefined : false}
      isDisabled={tooltipDisabled || !label}
    >
      <Box
        minW={0}
        overflow={'hidden'}
        textOverflow={'ellipsis'}
        whiteSpace={'nowrap'}
        {...boxProps}
      >
        {text}
      </Box>
    </MyTooltip>
  );
};

type CopyIconButtonProps = Omit<BoxProps, 'onClick'> & {
  value: string;
  label?: string;
  boxSize?: string;
  iconSize?: string;
  dangerHover?: boolean;
  stopPropagation?: boolean;
};

/** 沙盒运维页内复用的原生 button 复制图标按钮。 */
export const CopyIconButton = ({
  value,
  label,
  boxSize = '20px',
  iconSize = '12px',
  dangerHover = false,
  stopPropagation = false,
  ...boxProps
}: CopyIconButtonProps) => {
  const { t } = useSafeTranslation();
  const { copyData } = useCopyData();
  const ariaLabel = label ?? t('common:Copy');
  return (
    <MyTooltip label={ariaLabel} shouldWrapChildren={false} placement={'bottom'} offset={[0, 6]}>
      <Box
        as={'button'}
        type={'button'}
        aria-label={ariaLabel}
        display={'inline-flex'}
        alignItems={'center'}
        justifyContent={'center'}
        w={boxSize}
        h={boxSize}
        flexShrink={0}
        borderRadius={'xs'}
        color={'myGray.500'}
        transition={FAST_TRANSITION}
        _hover={
          dangerHover
            ? { color: 'red.600', bg: 'red.50' }
            : { color: 'primary.600', bg: 'myGray.100' }
        }
        _focusVisible={FOCUS_VISIBLE_SX}
        onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
          if (stopPropagation) e.stopPropagation();
          copyData(value);
        }}
        {...boxProps}
      >
        <MyIcon name={'copy'} w={iconSize} h={iconSize} />
      </Box>
    </MyTooltip>
  );
};

/** 资源/配额占用微进度条，按 80% / 100% 阈值切换蓝/黄/红配色。 */
export const UsageBar = ({
  ratio,
  h = '5px',
  mt,
  animated = false
}: {
  ratio: number;
  h?: string;
  mt?: BoxProps['mt'];
  animated?: boolean;
}) => (
  <Box mt={mt} w={'100%'} h={h} borderRadius={'full'} bg={'myGray.150'} overflow={'hidden'}>
    <Box
      h={'100%'}
      w={`${Math.min(100, Math.max(0, Math.round(ratio * 100)))}%`}
      bg={USAGE_BAR_COLOR_MAP[getUsageColorScheme(ratio)]}
      borderRadius={'full'}
      transition={animated ? FAST_TRANSITION : undefined}
    />
  </Box>
);

/** 概览与详情共用的红底细线错误重试条。 */
export const ErrorBanner = ({
  message,
  onRetry,
  singleLine = false
}: {
  message: string;
  onRetry: () => void;
  singleLine?: boolean;
}) => {
  const { t } = useSafeTranslation();
  return (
    <Flex
      px={4}
      py={3}
      borderRadius={'8px'}
      bg={'red.25'}
      border={'1px solid'}
      borderColor={'red.200'}
      alignItems={'center'}
      justifyContent={'space-between'}
      gap={3}
    >
      <HStack spacing={2} minW={0} flex={1}>
        <MyIcon name={'common/warn'} w={'15px'} color={'red.600'} flexShrink={0} />
        {singleLine ? (
          <EllipsisText flex={1} fontSize={'xs'} color={'red.700'} text={message} />
        ) : (
          <Text fontSize={'xs'} color={'red.700'} wordBreak={'break-word'}>
            {message}
          </Text>
        )}
      </HStack>
      <Button size={'xs'} variant={'whiteBase'} flexShrink={0} onClick={onRetry}>
        {t('admin:ops_sandbox_retry')}
      </Button>
    </Flex>
  );
};
