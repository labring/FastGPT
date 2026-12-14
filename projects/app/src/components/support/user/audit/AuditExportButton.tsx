import React, { useRef } from 'react';
import { Box, Button } from '@chakra-ui/react';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import PopoverConfirm from '@fastgpt/web/components/common/MyPopover/PopoverConfirm';

type AuditExportButtonProps = {
  total: number;
  isLoading: boolean;
  onExport: () => Promise<void>;
};

/** 审计日志导出按钮：有数据时弹出带记录数的确认框，空数据时禁用并展示提示。 */
const AuditExportButton = ({ total, isLoading, onExport }: AuditExportButtonProps) => {
  const { t } = useSafeTranslation();
  const exportInProgress = useRef(false);
  const isDisabled = isLoading || total === 0;

  // 失败提示和 loading 由 PopoverConfirm 统一处理，避免重复 toast；ref 兜底防并发重入。
  const handleConfirm = async () => {
    if (exportInProgress.current) return;
    exportInProgress.current = true;
    try {
      await onExport();
    } finally {
      exportInProgress.current = false;
    }
  };

  if (isDisabled) {
    return (
      <MyTooltip label={total === 0 && !isLoading ? t('account_team:audit_empty') : ''}>
        <Box>
          <Button variant={'whitePrimary'} isDisabled>
            {t('common:Export')}
          </Button>
        </Box>
      </MyTooltip>
    );
  }

  return (
    <PopoverConfirm
      Trigger={<Button variant={'whitePrimary'}>{t('common:Export')}</Button>}
      showCancel
      placement={'bottom-end'}
      content={t('account_team:audit_export_confirm_tip', { total })}
      onConfirm={handleConfirm}
    />
  );
};

export default React.memo(AuditExportButton);
