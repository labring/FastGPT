import { useCallback, useEffect, useMemo, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import type {
  GetEnterpriseAuthStatusResponseType,
  StartEnterpriseAuthBodyType
} from '@fastgpt/global/openapi/support/user/team/enterpriseAuth/api';
import { EnterpriseAuthErrEnum } from '@fastgpt/global/support/user/team/enterpriseAuth/constant';
import {
  getEnterpriseAuthBanks,
  getEnterpriseAuthCurrentTaskDetail,
  resetEnterpriseAuthTask,
  startEnterpriseAuth,
  verifyEnterpriseAuthAmount
} from '@/web/support/user/team/enterpriseAuth/api';
import {
  canEnterEnterpriseAuthAmountStep,
  canOpenEnterpriseAuthAmountStep,
  isEnterpriseAuthUnknownStatus,
  isEnterpriseAuthVerifiedStatus,
  shouldShowEnterpriseAuthAmountError
} from './utils';
import {
  formatEnterpriseAuthBankOptions,
  getErrorCode,
  parseEnterpriseAuthAmountCent,
  type AmountFormType
} from './shared';

type UseEnterpriseAuthFormFlowProps = {
  defaultStatus: GetEnterpriseAuthStatusResponseType;
  onClose: () => void;
  onNoRemainingTimes: () => void;
  onSuccess: () => void;
};

export const useEnterpriseAuthFormFlow = ({
  defaultStatus,
  onClose,
  onNoRemainingTimes,
  onSuccess
}: UseEnterpriseAuthFormFlowProps) => {
  const { t } = useSafeTranslation();
  const { toast } = useToast();
  const canOpenInitialAmountStep = canEnterEnterpriseAuthAmountStep({
    status: defaultStatus.status,
    taskStatus: defaultStatus.currentTask?.status
  });
  const [step, setStep] = useState<'form' | 'amount'>(
    defaultStatus.currentTask && canOpenInitialAmountStep ? 'amount' : 'form'
  );
  // 历史 amount_failed 只表示本任务曾填错金额；重新打开弹窗时不应继续展示上次的输入错误。
  const [showAmountError, setShowAmountError] = useState(false);
  const [hasSubmittedStartForm, setHasSubmittedStartForm] = useState(false);
  const startForm = useForm<StartEnterpriseAuthBodyType>({
    mode: 'onChange',
    defaultValues: {
      enterpriseName: '',
      unifiedCreditCode: '',
      legalPersonName: '',
      bankAccount: '',
      bankName: '',
      contactName: '',
      contactTitle: '',
      contactPhone: '',
      demand: ''
    }
  });
  const amountForm = useForm<AmountFormType>({
    mode: 'onChange',
    defaultValues: {
      amountYuan: ''
    }
  });

  const {
    data: banks = {},
    loading: loadingBanks,
    error: bankLoadError,
    run: reloadBanks
  } = useRequest(getEnterpriseAuthBanks, {
    manual: false,
    ready: step === 'form',
    errorToast: t('account_team:enterprise_auth_bank_load_failed')
  });

  const {
    data: taskDetail,
    runAsync: loadTaskDetail,
    loading: loadingTaskDetail
  } = useRequest(getEnterpriseAuthCurrentTaskDetail, {
    manual: !defaultStatus.currentTask,
    // 首次提交成功后也需要手动拉取任务详情，不能被初始 currentTask 为空的 ready 状态拦截。
    ready: true,
    errorToast: t('account_team:enterprise_auth_task_load_failed')
  });

  const { runAsync: onStart, loading: starting } = useRequest(startEnterpriseAuth, {
    errorToast: ''
  });
  const { runAsync: onVerify, loading: verifying } = useRequest(verifyEnterpriseAuthAmount, {
    errorToast: ''
  });
  const { runAsync: onReset, loading: resetting } = useRequest(resetEnterpriseAuthTask, {
    errorToast: t('account_team:enterprise_auth_operation_failed')
  });

  const bankOptions = useMemo(() => formatEnterpriseAuthBankOptions(banks), [banks]);
  const hasBankLoadError = !!bankLoadError && !bankOptions.length;
  const isBankLoading = loadingBanks;
  const amountYuanValue = useWatch({ control: amountForm.control, name: 'amountYuan' });
  const hasLoadedTaskDetail = !!taskDetail;
  const canOperateTaskDetail =
    hasLoadedTaskDetail && canOpenEnterpriseAuthAmountStep(taskDetail.status);
  const canSubmitAmount =
    canOperateTaskDetail &&
    parseEnterpriseAuthAmountCent(String(amountYuanValue ?? '')) !== undefined;
  const shouldShowAmountError = shouldShowEnterpriseAuthAmountError({
    taskStatus: taskDetail?.status,
    showCurrentSubmitError: showAmountError
  });

  useEffect(() => {
    if (
      !isEnterpriseAuthUnknownStatus({
        status: defaultStatus.status,
        taskStatus: defaultStatus.currentTask?.status
      }) &&
      (!defaultStatus.currentTask || canOpenInitialAmountStep)
    ) {
      return;
    }
    onClose();
  }, [canOpenInitialAmountStep, defaultStatus.currentTask, defaultStatus.status, onClose]);

  useEffect(() => {
    if (step !== 'amount' || !taskDetail || canOpenEnterpriseAuthAmountStep(taskDetail.status)) {
      return;
    }
    onSuccess();
    onClose();
  }, [onClose, onSuccess, step, taskDetail]);

  const handleStart = useCallback(
    async (data: StartEnterpriseAuthBodyType) => {
      const result = await onStart(data).catch((error) => {
        if (getErrorCode(error) === EnterpriseAuthErrEnum.noRemainingTimes) {
          onNoRemainingTimes();
          return;
        }

        toast({
          title: t(getErrText(error, t('account_team:enterprise_auth_submit_failed'))),
          status: 'error'
        });
      });
      if (!result) return;

      onSuccess();
      if (
        canEnterEnterpriseAuthAmountStep({
          status: result.status,
          taskStatus: result.currentTask?.status
        })
      ) {
        await loadTaskDetail();
        setStep('amount');
        setShowAmountError(false);
        return;
      }

      toast({
        title:
          result.message ||
          (isEnterpriseAuthUnknownStatus({
            status: result.status,
            taskStatus: result.currentTask?.status
          })
            ? t('common:UnKnow')
            : t('account_team:enterprise_auth_processing_label')),
        status: 'info'
      });
      onClose();
    },
    [loadTaskDetail, onClose, onNoRemainingTimes, onStart, onSuccess, t, toast]
  );

  /**
   * 点击开始认证时一次性校验全部字段，并禁止 react-hook-form 自动聚焦首个错误项。
   * 这样空值红框不会被“先聚焦企业信用代码/银行卡号”的流程卡住。
   */
  const handleStartClick = useCallback(async () => {
    setHasSubmittedStartForm(true);

    const isValid = await startForm.trigger(undefined, { shouldFocus: false });
    if (!isValid) return;

    await handleStart(startForm.getValues());
  }, [handleStart, startForm]);

  const handleVerify = useCallback(
    async ({ amountYuan }: AmountFormType) => {
      if (!canOperateTaskDetail) {
        toast({
          title: t('account_team:enterprise_auth_task_load_failed'),
          status: 'warning'
        });
        return;
      }

      const amountCent = parseEnterpriseAuthAmountCent(amountYuan);
      if (amountCent === undefined) {
        toast({
          title: t('account_team:enterprise_auth_invalid_amount_tip'),
          status: 'warning'
        });
        return;
      }

      try {
        const result = await onVerify({
          amountCent
        });
        toast(
          isEnterpriseAuthVerifiedStatus(result.status)
            ? {
                title: t('account_team:enterprise_auth_success_grant_tip'),
                status: 'success'
              }
            : {
                title: t('common:UnKnow'),
                status: 'info'
              }
        );
        onSuccess();
        onClose();
      } catch (error) {
        const errorCode = getErrorCode(error);

        if (errorCode === EnterpriseAuthErrEnum.amountError) {
          amountForm.reset({ amountYuan: '' });
          setShowAmountError(true);
          try {
            await loadTaskDetail();
          } catch {
            onSuccess();
            onClose();
          }
          return;
        }

        toast({
          title: t(getErrText(error, t('account_team:enterprise_auth_verify_failed'))),
          status: 'error'
        });
        onSuccess();
        onClose();
      }
    },
    [amountForm, canOperateTaskDetail, loadTaskDetail, onClose, onSuccess, onVerify, t, toast]
  );

  const handleReset = useCallback(async () => {
    if (!canOperateTaskDetail) return;
    await onReset();
    if (taskDetail) {
      startForm.reset({
        enterpriseName: taskDetail.enterpriseName,
        unifiedCreditCode: taskDetail.unifiedCreditCode,
        legalPersonName: taskDetail.legalPersonName,
        bankAccount: taskDetail.bankAccount,
        bankName: taskDetail.bankName,
        contactName: taskDetail.contactName,
        contactTitle: taskDetail.contactTitle,
        contactPhone: taskDetail.contactPhone,
        demand: taskDetail.demand
      });
    }
    amountForm.reset({ amountYuan: '' });
    setShowAmountError(false);
    setHasSubmittedStartForm(false);
    onSuccess();
    setStep('form');
  }, [amountForm, canOperateTaskDetail, onReset, onSuccess, startForm, taskDetail]);

  return {
    t,
    step,
    startForm,
    amountForm,
    bankOptions,
    hasBankLoadError,
    isBankLoading,
    reloadBanks,
    hasSubmittedStartForm,
    taskDetail,
    loadingTaskDetail,
    starting,
    verifying,
    resetting,
    hasLoadedTaskDetail,
    canOperateTaskDetail,
    canSubmitAmount,
    shouldShowAmountError,
    setShowAmountError,
    handleStart,
    handleStartClick,
    handleVerify,
    handleReset
  };
};
