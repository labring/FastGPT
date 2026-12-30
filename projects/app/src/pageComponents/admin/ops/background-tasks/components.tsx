'use client';
import React from 'react';
import { Box, Button, Flex, HStack, Text, type BoxProps } from '@chakra-ui/react';
import type { OpsEventLevelRead } from '@fastgpt/global/common/opsEvent/type';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useCopyData } from '@fastgpt/web/hooks/useCopyData';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { FAST_TRANSITION, FOCUS_VISIBLE_SX, getQueueEventLevelLabelKey } from './utils';

/** 浅冷灰画布上统一的纯白细线容器表面规范（外圆角 12px，8% 极细中性边线 + 轻阴影）。 */
export const SURFACE_CARD_PROPS = {
  bg: 'white',
  border: '1px solid',
  borderColor: 'myGray.200',
  borderRadius: '12px',
  boxShadow: '0 1px 2px rgba(17, 24, 36, 0.03)'
} as const;

export const FILTER_WRAP_PROPS = { flex: ['1 1 140px', '0 0 auto'], minW: 0 };

type EllipsisTextProps = Omit<BoxProps, 'children'> & {
  text: string;
  tooltip?: string;
  showOnlyWhenOverflow?: boolean;
  tooltipDisabled?: boolean;
  type?: 'button' | 'submit' | 'reset';
};

/** 单行省略文本组件：默认仅在实际截断时显示完整内容 Tooltip。 */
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

/** 原生 button 复制图标按钮，支持键盘焦点、延时提示（防抽屉首焦误弹）与短暂对勾反馈。 */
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
  const [copied, setCopied] = React.useState(false);
  const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const ariaLabel = label ?? t('common:Copy');

  React.useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <MyTooltip
      label={ariaLabel}
      shouldWrapChildren={false}
      placement={'bottom'}
      offset={[0, 6]}
      openDelay={300}
    >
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
        borderRadius={'4px'}
        color={copied ? 'green.600' : 'myGray.500'}
        transition={FAST_TRANSITION}
        _hover={
          copied
            ? { color: 'green.600' }
            : dangerHover
              ? { color: 'red.600', bg: 'red.50' }
              : { color: 'myGray.800', bg: 'myGray.100' }
        }
        _focusVisible={FOCUS_VISIBLE_SX}
        onClick={(e: React.MouseEvent<HTMLButtonElement>) => {
          if (stopPropagation) e.stopPropagation();
          copyData(value);
          setCopied(true);
          if (timerRef.current) clearTimeout(timerRef.current);
          timerRef.current = setTimeout(() => setCopied(false), 1200);
        }}
        {...boxProps}
      >
        <MyIcon name={copied ? 'common/check' : 'copy'} w={iconSize} h={iconSize} />
      </Box>
    </MyTooltip>
  );
};

/** 极简平铺中性状态标记（如「已暂停」「残留」「已删除」），无胶囊圆角与彩色装饰。 */
export const NeutralTag = ({ children }: { children: React.ReactNode }) => (
  <Box
    as={'span'}
    display={'inline-flex'}
    alignItems={'center'}
    px={1.5}
    py={'1px'}
    borderRadius={'4px'}
    bg={'myGray.100'}
    border={'1px solid'}
    borderColor={'myGray.200'}
    color={'myGray.600'}
    fontSize={'11px'}
    fontWeight={'500'}
    lineHeight={'1.35'}
    whiteSpace={'nowrap'}
    flexShrink={0}
  >
    {children}
  </Box>
);

/** 6px 队列实时状态指示灯（失败红 / 排队或暂停琥珀 / 运行中蓝 / 空闲或仅计划延迟中性灰）。 */
export const QueueStatusDot = ({ status }: { status: 'error' | 'waiting' | 'active' | 'idle' }) => {
  const colorMap = {
    error: 'red.500',
    waiting: 'yellow.500',
    active: 'primary.500',
    idle: 'myGray.300'
  } as const;

  return (
    <Box
      as={'span'}
      aria-hidden={'true'}
      display={'inline-block'}
      w={'6px'}
      h={'6px'}
      borderRadius={'full'}
      bg={colorMap[status]}
      flexShrink={0}
    />
  );
};

/** 错误提示与重试横条。 */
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
      borderRadius={'10px'}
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
        {t('admin:ops_queue_retry')}
      </Button>
    </Flex>
  );
};

/** 6px 极简事件级别色圆点（红=error，琥珀=warn，灰=unknown）。 */
export const EventLevelDot = ({ level }: { level: OpsEventLevelRead }) => {
  const { t } = useSafeTranslation();
  return (
    <Box
      as={'span'}
      role={'img'}
      aria-label={t(getQueueEventLevelLabelKey(level))}
      display={'inline-block'}
      w={'6px'}
      h={'6px'}
      borderRadius={'full'}
      bg={level === 'error' ? 'red.500' : level === 'warn' ? 'yellow.500' : 'myGray.400'}
      flexShrink={0}
    />
  );
};
