import { useToast } from './useToast';
import { getErrText, ToastHandledError } from '@fastgpt/global/common/error/utils';
import type { localeType } from '@fastgpt/global/common/i18n/type';
import { useSafeTranslation } from './useSafeTranslation';
import { useRequest as ahooksUseRequest } from 'ahooks';

type UseRequestFunProps<TData, TParams extends any[]> = Parameters<
  typeof ahooksUseRequest<TData, TParams>
>;

export const useRequest = <TData, TParams extends any[]>(
  server: UseRequestFunProps<TData, TParams>[0],
  options: UseRequestFunProps<TData, TParams>[1] & {
    errorToast?: string;
    successToast?: string;
    plugin?: UseRequestFunProps<TData, TParams>[2];
  } = {}
) => {
  const { t, i18n } = useSafeTranslation();
  const { errorToast = 'common:Error', successToast, plugin, ...rest } = options || {};
  const { toast } = useToast();

  const res = ahooksUseRequest<TData, TParams>(
    server,
    {
      manual: true,
      ...rest,
      onError: (err, params) => {
        rest?.onError?.(err, params);
        if (err instanceof ToastHandledError) return;
        if (errorToast !== '') {
          const errText = t(
            getErrText(err, {
              def: errorToast || '',
              lang: i18n?.language as localeType | undefined
            })
          );
          if (errText) {
            toast({
              title: errText,
              status: 'error'
            });
          }
        }
      },
      onSuccess: (res, params) => {
        rest?.onSuccess?.(res, params);
        if (successToast) {
          toast({
            title: successToast,
            status: 'success'
          });
        }
      }
    },
    plugin
  );

  return res;
};
