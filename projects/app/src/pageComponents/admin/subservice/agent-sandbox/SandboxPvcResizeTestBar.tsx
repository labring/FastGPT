import React, { useMemo, useRef, useState } from 'react';
import { Box, Flex, Text } from '@chakra-ui/react';
import { useFormState, type Control } from 'react-hook-form';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { getErrorMessage } from '@fastgpt/global/common/error/utils';
import type { SystemInstanceConfigDomainMap } from '@fastgpt/global/common/system/config/schema';
import type { TestSandboxPvcResizeResponse } from '@fastgpt/global/openapi/admin/system/instanceConfig/testSandboxPvcResize';
import { POST } from '@/web/common/api/request';
import {
  AdminTestActionButton,
  AdminTestResultBadge
} from '@/pageComponents/admin/settings/AdminTestActionBar';
import { hasDirtyFields } from '@/pageComponents/admin/utils';

type SubserviceConfigForm = SystemInstanceConfigDomainMap['subservice'];

type SandboxPvcResizeTestBarProps = {
  control: Control<SubserviceConfigForm>;
  savedSnapshot?: SubserviceConfigForm['agentSandbox'];
  isSavedConfigReady: boolean;
};

const formatProbeMiB = (bytes?: number) =>
  bytes !== undefined ? `${Math.round(bytes / (1024 * 1024))} MiB` : '';

/** Kubernetes 动态 PVC 扩容端到端实测操作栏（置于开关正下方，仅测试已保存配置；结果在按钮下方展示）。 */
const SandboxPvcResizeTestBar = ({
  control,
  savedSnapshot,
  isSavedConfigReady
}: SandboxPvcResizeTestBarProps) => {
  const { t } = useSafeTranslation();
  const { dirtyFields } = useFormState({ control });
  const { enableDynamicPvcResize: _ignored, ...opensandboxDirty } =
    dirtyFields.agentSandbox?.opensandbox ?? {};
  const canRunTest =
    isSavedConfigReady && !dirtyFields.agentSandbox?.enabled && !hasDirtyFields(opensandboxDirty);

  const probeContext = useMemo(() => ({ savedSnapshot, canRunTest }), [savedSnapshot, canRunTest]);
  const [testState, setTestState] = useState<{
    context: typeof probeContext;
    status: 'testing' | 'complete';
    result?: TestSandboxPvcResizeResponse;
  }>();
  const requestIdRef = useRef(0);

  const currentState = testState?.context === probeContext ? testState : undefined;
  const isTesting = currentState?.status === 'testing';
  const result = currentState?.result;

  const handleTest = async () => {
    if (!canRunTest || isTesting) return;
    const requestId = ++requestIdRef.current;
    setTestState({ context: probeContext, status: 'testing' });

    try {
      const res = await POST<TestSandboxPvcResizeResponse>({
        url: '/admin/system/config/testSandboxPvcResize',
        data: {},
        config: { timeout: 180_000 }
      });
      if (requestIdRef.current !== requestId) return;
      setTestState({ context: probeContext, status: 'complete', result: res });
    } catch (err: unknown) {
      if (requestIdRef.current !== requestId) return;
      setTestState({
        context: probeContext,
        status: 'complete',
        result: {
          supported: false,
          responseTimeMs: 0,
          error: getErrorMessage(err, t('admin:probe_request_failed'))
        }
      });
    }
  };

  return (
    <Box>
      <Flex justifyContent={'flex-end'}>
        <MyTooltip
          label={t('admin:sandbox_pvc_resize_test_disabled_tip')}
          isDisabled={canRunTest || isTesting}
        >
          <AdminTestActionButton
            label={t('admin:sandbox_pvc_resize_test_button')}
            isLoading={isTesting}
            isDisabled={!canRunTest}
            onClick={handleTest}
          />
        </MyTooltip>
      </Flex>
      {isTesting ? (
        <Text fontSize={'xs'} color={'myGray.500'} mt={1.5} textAlign={'right'}>
          {t('admin:sandbox_pvc_resize_testing_tip')}
        </Text>
      ) : (
        result && (
          <Flex justifyContent={'flex-end'} mt={1.5}>
            <AdminTestResultBadge
              status={result.supported ? 'success' : 'error'}
              label={
                result.supported
                  ? t('admin:sandbox_pvc_resize_test_supported')
                  : t('admin:sandbox_pvc_resize_test_failed')
              }
              detail={
                result.supported
                  ? [
                      [formatProbeMiB(result.initialBytes), formatProbeMiB(result.resizedBytes)]
                        .filter(Boolean)
                        .join(' → '),
                      `(${(result.responseTimeMs / 1000).toFixed(1)}s)`
                    ]
                      .filter(Boolean)
                      .join(' ')
                  : result.error || t('admin:probe_request_failed')
              }
            />
          </Flex>
        )
      )}
    </Box>
  );
};

export default React.memo(SandboxPvcResizeTestBar);
