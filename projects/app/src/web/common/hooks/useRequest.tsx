import { useToast } from '@fastgpt/web/hooks/useToast';
import { useMutation } from '@tanstack/react-query';
import type { UseMutationOptions } from '@tanstack/react-query';
import { getErrText, ToastHandledError } from '@fastgpt/global/common/error/utils';
import { useSafeTranslation } from '@fastgpt/web/hooks/useSafeTranslation';

type Props = UseMutationOptions<any, any, any, any> & {
  successToast?: string | null;
  errorToast?: string | null;
};

export const useRequest = ({ successToast, errorToast, onSuccess, onError, ...props }: Props) => {
  const { toast } = useToast();
  const { t } = useSafeTranslation();
  const mutation = useMutation<unknown, unknown, any, unknown>({
    ...props,
    onSuccess(res, variables: void, context: unknown) {
      onSuccess?.(res, variables, context);
      successToast &&
        toast({
          title: successToast,
          status: 'success'
        });
    },
    onError(err: any, variables: void, context: unknown) {
      onError?.(err, variables, context);
      if (err instanceof ToastHandledError) return;

      if (errorToast !== undefined) {
        const errText = t(getErrText(err, errorToast || ''));
        if (errText) {
          toast({
            title: errText,
            status: 'error'
          });
        }
      }
    }
  });

  return mutation;
};
