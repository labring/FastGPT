import React from 'react';
import { Button } from '@chakra-ui/react';
import { useTranslation } from 'next-i18next';
import BaseBatchActionBar from '@fastgpt/web/components/common/BatchActionBar';

export type BatchActionBarProps = {
  isAllSelected: boolean;
  isIndeterminate: boolean;
  selectedCount: number;
  onSelectAll: (checked: boolean) => void;
  onBatchMove: () => void;
  onBatchDelete: () => void;
};

/**
 * 工作台资源列表批量管理悬浮操作栏（Floating Action Bar）：
 * 复用 `@fastgpt/web/components/common/BatchActionBar` 并提供「批量移动」与「批量删除」。
 */
const BatchActionBar = ({
  isAllSelected,
  isIndeterminate,
  selectedCount,
  onSelectAll,
  onBatchMove,
  onBatchDelete
}: BatchActionBarProps) => {
  const { t } = useTranslation();

  return (
    <BaseBatchActionBar
      isAllSelected={isAllSelected}
      isIndeterminate={isIndeterminate}
      selectedCount={selectedCount}
      onSelectAll={onSelectAll}
      actions={
        <>
          <Button
            size={'sm'}
            variant={'whiteBase'}
            isDisabled={selectedCount === 0}
            onClick={onBatchMove}
          >
            {t('common:batch_move')}
          </Button>
          <Button
            size={'sm'}
            variant={'whiteBase'}
            isDisabled={selectedCount === 0}
            onClick={onBatchDelete}
          >
            {t('common:batch_delete')}
          </Button>
        </>
      }
    />
  );
};

export default React.memo(BatchActionBar);
