import React from 'react';
import { Button, Flex, HStack, Tag, Text, type FlexProps } from '@chakra-ui/react';

type AdminTestResult = {
  status: 'success' | 'warning' | 'error';
  label: string;
  detail?: React.ReactNode;
};

type AdminTestActionButtonProps = {
  label: string;
  variant?: string;
  isLoading?: boolean;
  isDisabled?: boolean;
  onClick: () => void;
};

const RESULT_COLOR = { success: 'green', warning: 'orange', error: 'red' } as const;

export const AdminTestResultBadge = ({ status, label, detail }: AdminTestResult) => (
  <HStack spacing={2} alignItems={'center'} maxW={'100%'}>
    <Tag size={'sm'} colorScheme={RESULT_COLOR[status]} variant={'subtle'} flexShrink={0}>
      {label}
    </Tag>
    {detail && (
      <Text
        fontSize={'xs'}
        color={status === 'error' ? 'red.500' : 'myGray.500'}
        wordBreak={'break-word'}
      >
        {detail}
      </Text>
    )}
  </HStack>
);

export const AdminTestActionButton = ({
  label,
  variant = 'outline',
  isLoading = false,
  isDisabled = false,
  onClick
}: AdminTestActionButtonProps) => (
  <Button
    type={'button'}
    colorScheme={'blue'}
    variant={variant}
    flexShrink={0}
    px={5}
    isLoading={isLoading}
    isDisabled={isDisabled}
    onClick={onClick}
  >
    {label}
  </Button>
);

/** 管理后台统一的右对齐测试操作栏（测试中提示/结果徽标 + 标准样式测试按钮）。 */
const AdminTestActionBar = ({
  loadingTip,
  result,
  mt,
  wrapButton,
  ...buttonProps
}: AdminTestActionButtonProps & {
  loadingTip?: string;
  result?: AdminTestResult;
  mt?: FlexProps['mt'];
  wrapButton?: (button: React.ReactNode) => React.ReactNode;
}) => {
  const button = <AdminTestActionButton {...buttonProps} />;

  return (
    <Flex justifyContent={'flex-end'} alignItems={'center'} flexWrap={'wrap'} gap={3} mt={mt}>
      {buttonProps.isLoading && loadingTip ? (
        <Text fontSize={'xs'} color={'myGray.500'}>
          {loadingTip}
        </Text>
      ) : (
        result && <AdminTestResultBadge {...result} />
      )}
      {wrapButton ? wrapButton(button) : button}
    </Flex>
  );
};

export default React.memo(AdminTestActionBar);
