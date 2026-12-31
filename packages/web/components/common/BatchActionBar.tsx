import React from 'react';
import { Box, Checkbox, Flex, HStack } from '@chakra-ui/react';
import { Trans, useTranslation } from 'next-i18next';

export type BatchActionBarProps = {
  isAllSelected: boolean;
  isIndeterminate: boolean;
  selectedCount: number;
  isSelectAllDisabled?: boolean;
  onSelectAll: (checked: boolean) => void;
  actions: React.ReactNode;
};

/**
 * 通用批量管理悬浮操作栏（Floating Action Bar）：
 * 1. 位于页面底部居中悬浮；
 * 2. 提供「全选筛选项」三态复选框与已选计数；
 * 3. 由调用方通过 `actions` 注入具体批量动作按钮。
 */
const BatchActionBar = ({
  isAllSelected,
  isIndeterminate,
  selectedCount,
  isSelectAllDisabled = false,
  onSelectAll,
  actions
}: BatchActionBarProps) => {
  const { t } = useTranslation();

  return (
    <Flex
      position={'fixed'}
      bottom={'16px'}
      left={'50%'}
      transform={'translateX(-50%)'}
      zIndex={100}
      bg={'white'}
      border={'1px solid'}
      borderColor={'myGray.200'}
      boxShadow={'2'}
      borderRadius={'md'}
      px={4}
      py={2}
      alignItems={'center'}
    >
      <HStack spacing={4} alignItems={'center'}>
        {/* 全选筛选项与三态复选框 */}
        <HStack spacing={2} fontSize={'sm'}>
          <Checkbox
            size={'sm'}
            isChecked={isAllSelected}
            isIndeterminate={isIndeterminate}
            isDisabled={isSelectAllDisabled}
            onChange={(e) => onSelectAll(e.target.checked)}
          >
            <Box color={'myGray.900'} userSelect={'none'}>
              {t('common:select_all_filtered')}
            </Box>
          </Checkbox>

          {/* 已选计数 */}
          <Box color={'myGray.700'} userSelect={'none'}>
            <Trans
              i18nKey={'common:selected_items'}
              values={{ count: selectedCount }}
              components={{
                bold: <Box as={'span'} color={'primary.600'} fontWeight={'medium'} />
              }}
            />
          </Box>
        </HStack>

        {/* 操作按钮组 */}
        <HStack spacing={2} alignItems={'center'}>
          {actions}
        </HStack>
      </HStack>
    </Flex>
  );
};

export default React.memo(BatchActionBar);
