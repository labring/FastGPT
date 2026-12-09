import { GET, POST } from '@/web/admin/common/request';
import type { LicenseDataType } from '@fastgpt/global/common/system/types';

export type LicenseAuthResponse = LicenseDataType | undefined;

/**
 * 读取 license 状态。pro 服务未配置/不可达或返回未激活 null 时均归一为 undefined，
 * 由管理员主页展示激活入口。
 */
export const getLicenseData = async (): Promise<LicenseAuthResponse> => {
  const res = await GET<LicenseDataType | null, undefined>({
    url: '/proApi/admin/license/auth',
    config: { fallback: undefined }
  });
  return res ?? undefined;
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
