import React, { useMemo } from 'react';
import type { RenderInputProps } from '../type';
import { Box, Button, useDisclosure } from '@chakra-ui/react';
import { getErrText, ToastHandledError } from '@fastgpt/global/common/error/utils';
import { parseLocale } from '@fastgpt/global/common/i18n/utils';
import type { SelectAppItemType } from '@fastgpt/global/core/workflow/template/system/abandoned/runApp/type';
import Avatar from '@fastgpt/web/components/common/Avatar';
import { useToast } from '@fastgpt/web/hooks/useToast';
import SelectAppModal from '../../../../SelectAppModal';
import { useTranslation } from 'next-i18next';
import { useContextSelector } from 'use-context-selector';
import { useQuery } from '@tanstack/react-query';
import { getAppDetailById } from '@/web/core/app/api';
import { useField, useFieldActions } from '@/web/core/workflow/editor/react/useField';
import { AppContext } from '@/pageComponents/app/detail/context';
import { useWorkflowCanvasValue } from '../../../../canvas/workflowCanvasContext';

const SelectAppRender = ({ item, nodeId }: RenderInputProps) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const currentAppId = useContextSelector(AppContext, (ctx) => ctx.appDetail._id);
  const isMeasuring = useWorkflowCanvasValue((ctx) => ctx.measurementNodeIds.includes(nodeId));
  const currentInput = useField(
    { nodeId, fieldKey: item.key, kind: 'input' },
    (field) => field?.data.input
  );
  const fieldActions = useFieldActions({ nodeId, fieldKey: item.key, kind: 'input' });

  const {
    isOpen: isOpenSelectApp,
    onOpen: onOpenSelectApp,
    onClose: onCloseSelectApp
  } = useDisclosure();

  const value = currentInput?.value as SelectAppItemType | undefined;
  const { data: appDetail, isLoading } = useQuery({
    queryKey: ['workflow', 'app-detail', value?.id],
    queryFn: () => (value?.id ? getAppDetailById(value.id) : Promise.resolve(null)),
    enabled: !!value?.id && !isMeasuring,
    staleTime: 5 * 60 * 1000,
    cacheTime: 5 * 60 * 1000,
    onError(error: unknown) {
      fieldActions.setValue(undefined);
      if (error instanceof ToastHandledError) return;
      const errorText = getErrText(error, {
        def: 'common:Error',
        lang: parseLocale(i18n?.language)
      });
      if (errorText) toast({ title: errorText, status: 'error' });
    }
  });
  const loading = !!value?.id && !isMeasuring && isLoading;

  const Render = useMemo(() => {
    return (
      <>
        <Box onClick={onOpenSelectApp}>
          {!value ? (
            <Button variant={'whiteBase'} w={'100%'}>
              {t('common:core.module.Select app')}
            </Button>
          ) : (
            <Button
              isLoading={loading}
              w={'100%'}
              justifyContent={loading ? 'center' : 'flex-start'}
              variant={'whiteBase'}
              leftIcon={<Avatar src={appDetail?.avatar} w={6} />}
            >
              {appDetail?.name}
            </Button>
          )}
        </Box>

        {isOpenSelectApp && (
          <SelectAppModal
            value={value}
            filterAppIds={[currentAppId]}
            onClose={onCloseSelectApp}
            onSuccess={(e) => {
              fieldActions.setValue(e);
            }}
          />
        )}
      </>
    );
  }, [
    appDetail?.avatar,
    appDetail?.name,
    currentAppId,
    fieldActions,
    isOpenSelectApp,
    loading,
    onCloseSelectApp,
    onOpenSelectApp,
    t,
    value
  ]);

  if (!currentInput) return null;

  return Render;
};

export default React.memo(SelectAppRender);
