'use client';
import React, { useState } from 'react';
import { Box, Button, Checkbox, HStack, Text, VStack } from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import type { SandboxArchiveRun } from '@fastgpt/global/core/ai/sandbox/type';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { useToast } from '@fastgpt/web/hooks/useToast';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyModal from '@fastgpt/web/components/v2/common/MyModal';
import { dispatchAgentSandboxOpsArchive } from '@/web/admin/ops/agentSandboxApi';
import { TABULAR_NUMS_SX } from './utils';

type BatchArchiveModalProps = {
  stoppedCount: number;
  runningCount: number;
  onClose: () => void;
  onDispatched: (run: SandboxArchiveRun) => void;
  onRefresh: () => void;
};

/** 一键批量冷归档确认弹窗（默认仅归档已暂停实例，可选同时包含运行中实例）。 */
export default function BatchArchiveModal({
  stoppedCount,
  runningCount,
  onClose,
  onDispatched,
  onRefresh
}: BatchArchiveModalProps) {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const [includeRunning, setIncludeRunning] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const targetCount = includeRunning ? stoppedCount + runningCount : stoppedCount;

  const handleConfirm = async () => {
    setSubmitting(true);
    try {
      const res = await dispatchAgentSandboxOpsArchive({
        scope: 'batch',
        includeRunning
      });
      onClose();

      if (res.outcome === 'empty') {
        toast({
          status: 'info',
          title: t('admin:ops_sandbox_batch_archive_empty')
        });
        onRefresh();
        return;
      }

      if (res.outcome === 'busy') {
        toast({
          status: 'warning',
          title: t('admin:ops_sandbox_batch_archive_busy')
        });
        onRefresh();
        return;
      }

      toast({
        status: 'success',
        title: t('admin:ops_sandbox_batch_archive_dispatched', { count: res.run.matchedCount })
      });
      onDispatched(res.run);
    } catch (error) {
      toast({
        status: 'error',
        title: getErrText(error)
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <MyModal
      isOpen
      isCentered
      w={'460px'}
      closeOnOverlayClick={!submitting}
      closeOnEsc={!submitting}
      onClose={() => {
        if (!submitting) onClose();
      }}
      title={
        <HStack spacing={2.5}>
          <MyIcon name={'common/archive'} w={'18px'} h={'18px'} color={'primary.600'} />
          <Box as={'span'}>{t('admin:ops_sandbox_batch_archive_modal_title')}</Box>
        </HStack>
      }
      footer={
        <>
          <Button size={'sm'} variant={'whiteBase'} isDisabled={submitting} onClick={onClose}>
            {t('common:Cancel')}
          </Button>
          <Button
            size={'sm'}
            variant={'primary'}
            isDisabled={targetCount === 0}
            isLoading={submitting}
            onClick={() => void handleConfirm()}
          >
            {t('admin:ops_sandbox_batch_archive_confirm', { count: targetCount })}
          </Button>
        </>
      }
    >
      <VStack align={'stretch'} spacing={3.5}>
        <Text fontSize={'sm'} color={'myGray.600'} lineHeight={'1.6'}>
          {t('admin:ops_sandbox_batch_archive_modal_desc')}
        </Text>

        <Box
          px={3.5}
          py={3}
          borderRadius={'8px'}
          bg={'myGray.50'}
          border={'1px solid'}
          borderColor={'myGray.200'}
        >
          <VStack align={'stretch'} spacing={2.5}>
            <Text fontSize={'sm'} fontWeight={'500'} color={'myGray.900'} sx={TABULAR_NUMS_SX}>
              {t('admin:ops_sandbox_batch_archive_stopped_summary', { count: stoppedCount })}
            </Text>

            <Box pt={2} borderTop={'1px solid'} borderColor={'myGray.150'}>
              <Checkbox
                size={'sm'}
                isChecked={includeRunning}
                isDisabled={runningCount === 0 || submitting}
                onChange={(e) => setIncludeRunning(e.target.checked)}
              >
                <Text fontSize={'sm'} color={'myGray.800'} sx={TABULAR_NUMS_SX}>
                  {t('admin:ops_sandbox_batch_archive_include_running', { count: runningCount })}
                </Text>
              </Checkbox>
              <Text
                mt={1}
                pl={5}
                fontSize={'xs'}
                color={includeRunning ? 'yellow.700' : 'myGray.500'}
                lineHeight={'1.5'}
              >
                {t('admin:ops_sandbox_batch_archive_include_running_tip')}
              </Text>
            </Box>
          </VStack>
        </Box>

        {targetCount === 0 && runningCount > 0 && (
          <Text fontSize={'xs'} color={'myGray.500'}>
            {t('admin:ops_sandbox_batch_archive_no_stopped_hint')}
          </Text>
        )}
      </VStack>
    </MyModal>
  );
}
