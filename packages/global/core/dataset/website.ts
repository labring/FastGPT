import { isValidHttpUrl, isValidServiceBaseUrl } from '../../common/string/url';

/** 入库地址必须在爬虫能发现的站点内，查询参数和锚点不参与路径匹配。 */
export const isValidWebsiteSaveUrl = (root: string, prefix: string) =>
  isValidHttpUrl(root) &&
  isValidServiceBaseUrl(prefix) &&
  new URL(root).host === new URL(prefix).host;
