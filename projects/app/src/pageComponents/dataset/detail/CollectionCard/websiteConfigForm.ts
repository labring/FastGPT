import type { UpdateDatasetBody } from '@fastgpt/global/openapi/core/dataset/api';

type WebsiteConfig = NonNullable<UpdateDatasetBody['websiteConfig']>;

/** 根据弹窗打开时的配置生成提交给更新接口的站点配置。 */
export const buildWebsiteConfigUpdate = (
  { url, selector, saveUrlPrefix }: WebsiteConfig & { saveUrlPrefix: string },
  { limitPath, initialPrefix }: { limitPath: boolean; initialPrefix?: string }
): WebsiteConfig => {
  const nextPrefix = limitPath ? saveUrlPrefix.trim() : '';
  // 只改选择器时省略路径，避免覆盖其他窗口刚保存的限制。
  return {
    url,
    selector,
    ...(nextPrefix !== (initialPrefix ?? '') && { saveUrlPrefix: nextPrefix || null })
  };
};
