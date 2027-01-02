import React, { useMemo, type ReactNode } from 'react';
import { Box, Flex, type BoxProps } from '@chakra-ui/react';
import Markdown from '@/components/Markdown';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import markdownStyles from '../../ChatContainer/ChatBox/components/AIChatBubble/index.module.scss';

export const responseRowValueBoxStyles: BoxProps = {
  minH: '32px',
  px: 3,
  py: 2,
  border: '1px solid',
  borderColor: 'myGray.200',
  color: 'myGray.900',
  bg: 'myGray.50'
};

const RowRender = ({
  children,
  label,
  labelRight,
  ...props
}: {
  children: ReactNode;
  label: string;
  labelRight?: ReactNode;
} & BoxProps) => {
  const labelNode = (
    <Box
      fontSize={'12px'}
      lineHeight={'18px'}
      color={'myGray.900'}
      fontWeight={500}
      letterSpacing={'0.5px'}
    >
      {label}
    </Box>
  );

  return (
    <Box>
      {labelRight ? (
        <Flex alignItems={'center'} justifyContent={'space-between'} gap={2} mb={2}>
          {labelNode}
          {labelRight}
        </Flex>
      ) : (
        <Box mb={2}>{labelNode}</Box>
      )}
      <Box borderRadius={'6px'} fontSize={'12px'} bg={'myGray.50'} {...props}>
        {children}
      </Box>
    </Box>
  );
};

export const Row = ({
  label,
  labelRight,
  value,
  rawDom,
  rawDomBoxProps,
  contentBoxProps,
  renderStringAsMarkdown = true
}: {
  label: string;
  labelRight?: ReactNode;
  value?: string | number | boolean | object;
  rawDom?: ReactNode;
  rawDomBoxProps?: BoxProps;
  contentBoxProps?: BoxProps;
  renderStringAsMarkdown?: boolean;
}) => {
  const { t } = useSafeTranslation();
  const val = value || rawDom;
  const isObject = typeof value === 'object';

  const formatValue = useMemo(() => {
    if (isObject) {
      return `~~~json\n${JSON.stringify(value, null, 2)}\n~~~`;
    }
    if (typeof value === 'string') {
      return renderStringAsMarkdown ? t(value) : value;
    }
    return `${value}`;
  }, [isObject, renderStringAsMarkdown, t, value]);

  if (rawDom) {
    return (
      <RowRender label={label} labelRight={labelRight} bg={'transparent'} {...rawDomBoxProps}>
        {rawDom}
      </RowRender>
    );
  }

  if (val === undefined || val === '' || val === 'undefined') return null;

  return (
    <RowRender
      label={label}
      labelRight={labelRight}
      {...(isObject
        ? { bg: 'transparent' }
        : {
            ...responseRowValueBoxStyles,
            display: 'flex',
            alignItems: 'flex-start'
          })}
    >
      <Box
        {...contentBoxProps}
        minW={0}
        w={'100%'}
        sx={{
          '& .markdown': { fontSize: '12px !important' },
          '& .markdown pre': { fontSize: '12px !important' },
          ...contentBoxProps?.sx
        }}
      >
        {typeof value === 'string' && !renderStringAsMarkdown ? (
          <Box whiteSpace={'pre-wrap'} overflowWrap={'anywhere'}>
            {formatValue}
          </Box>
        ) : (
          <Markdown className={markdownStyles.markdown} source={formatValue} />
        )}
      </Box>
    </RowRender>
  );
};
