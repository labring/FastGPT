'use client';
import React from 'react';
import { Box, Button, Flex, HStack, IconButton, Text, type BoxProps } from '@chakra-ui/react';
import type { SandboxEventLevelRead } from '@fastgpt/global/core/ai/sandbox/type';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import {
  FAST_TRANSITION,
  FOCUS_VISIBLE_SX,
  getSandboxEventLevelLabelKey,
  getUsageColorScheme,
  USAGE_BAR_COLOR_MAP
} from './utils';

export const TH_PROPS = {
  px: 3,
  textTransform: 'none',
  letterSpacing: 'normal',
  fontSize: 'xs',
  fontWeight: '500',
  color: 'myGray.600',
  whiteSpace: 'nowrap'
} as const;

export const FILTER_WRAP_PROPS = { flex: ['1 1 140px', '0 0 auto'], minW: 0 };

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
        transition={`${FAST_TRANSITION}, opacity 150ms ease`}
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

/** 筛选栏共用的当前选中筛选 Chip（团队 / 实例），支持一键清除。 */
export const SelectedFilterChip = ({
  label,
  value,
  mono = false,
  maxW = ['100%', '180px'],
  onClear
}: {
  label: string;
  value: string;
  mono?: boolean;
  maxW?: BoxProps['maxW'];
  onClear: () => void;
}) => {
  const { t } = useSafeTranslation();
  return (
    <Flex
      alignItems={'center'}
      gap={1.5}
      h={'36px'}
      px={2.5}
      borderRadius={'6px'}
      bg={'primary.50'}
      border={'1px solid'}
      borderColor={'primary.200'}
      maxW={maxW}
      minW={0}
      flexShrink={0}
    >
      <Text fontSize={'xs'} color={'primary.600'} flexShrink={0} whiteSpace={'nowrap'}>
        {label}:
      </Text>
      <EllipsisText
        fontSize={'xs'}
        fontWeight={'500'}
        fontFamily={mono ? 'mono' : undefined}
        className={mono ? 'notranslate' : undefined}
        color={'primary.700'}
        text={value}
      />
      <IconButton
        aria-label={t('common:Clear')}
        size={'xs'}
        variant={'ghost'}
        minW={'18px'}
        h={'18px'}
        color={'primary.500'}
        _hover={{ bg: 'primary.100', color: 'primary.700' }}
        icon={<MyIcon name={'close'} w={'10px'} />}
        onClick={onClear}
      />
    </Flex>
  );
};

/** 6px 极简事件级别色圆点（红=error，琥珀=warn，灰=unknown），替代重药丸标签。 */
export const EventLevelDot = ({ level }: { level: SandboxEventLevelRead }) => {
  const { t } = useSafeTranslation();
  return (
    <Box
      as={'span'}
      role={'img'}
      aria-label={t(getSandboxEventLevelLabelKey(level))}
      display={'inline-block'}
      w={'6px'}
      h={'6px'}
      borderRadius={'full'}
      bg={level === 'error' ? 'red.500' : level === 'warn' ? 'yellow.500' : 'myGray.400'}
      flexShrink={0}
    />
  );
};

/** 异常事件抽屉内复用的紧凑键值诊断字段（可选等宽与一键复制）。 */
export const EventDetailField = ({
  label,
  value,
  copyValue,
  copyLabel,
  mono = false
}: {
  label: string;
  value: string;
  copyValue?: string;
  copyLabel?: string;
  mono?: boolean;
}) => (
  <Flex alignItems={'center'} gap={1.5} minW={0} maxW={'100%'}>
    <Text fontSize={'11px'} color={'myGray.500'} flexShrink={0} whiteSpace={'nowrap'}>
      {label}:
    </Text>
    <EllipsisText
      fontSize={'11px'}
      fontFamily={mono ? 'mono' : undefined}
      color={'myGray.800'}
      className={mono ? 'notranslate' : undefined}
      text={value}
    />
    {copyLabel && (
      <CopyIconButton
        value={copyValue ?? value}
        label={copyLabel}
        boxSize={'18px'}
        iconSize={'11px'}
      />
    )}
  </Flex>
);
