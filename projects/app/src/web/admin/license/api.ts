import { GET, POST } from '@/web/admin/common/request';
import { GET as appGET } from '@/web/common/api/request';
import { RuntimeLicenseDataSchema } from '@fastgpt/global/common/system/license/schema';
import type { LicenseDataType } from '@fastgpt/global/common/system/types';

export type LicenseAuthResponse = LicenseDataType | undefined;

/** 只有 Pro 明确返回 null 才表示未激活，不能把请求失败降级为空授权。 */
export const getLicenseData = async (): Promise<LicenseAuthResponse> => {
  const res = await appGET<unknown>({ url: '/proApi/admin/license/auth' });
  return res === null ? undefined : RuntimeLicenseDataSchema.parse(res);
};

export const postActiveLicense = (data: { license: string }) =>
  POST({ url: '/proApi/admin/license/active', data });
/** 获取当前部署实例 ID（决策版激活：客户提供 instanceId 给官方签发绑定 license） */
export const getInstanceId = async (): Promise<string | undefined> => {
  const res = await GET<{ instanceId?: string }, undefined>({
    url: '/proApi/admin/license/instanceId',
    config: { fallback: undefined }
  });
  return res?.instanceId;
};
