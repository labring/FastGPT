import FormData from 'form-data';
import z from 'zod';
import { isValidHttpUrl } from '@fastgpt/global/common/string/url';
import type { IultmzhFileParseConfigType } from '@fastgpt/global/core/dataset/type';
import { axiosWithoutSSRF } from '../../api/axios';
import { appendIultmzhFileParseFields } from '../../../thirdProvider/sangfor/parseConfig';

/**
 * `page_boundaries` 是可选页码信息：任何形状非法的值都整体降级为 undefined，
 * 不能因为一个坏元素（如 [1, null]）触发 ZodError 把整次解析打挂。
 * 元素合法性（整数、严格递增、首元素 0/1）仍由 normalizePageBoundaries 判定。
 */
const OptionPageBoundariesSchema = z.preprocess(
  (value) =>
    Array.isArray(value) && value.every((item) => typeof item === 'number') ? value : undefined,
  z.array(z.number()).optional()
);

export const CustomPdfParseResponseSchema = z
  .object({
    pages: z.number().int().nonnegative(),
    markdown: z.string(),
    page_boundaries: OptionPageBoundariesSchema
  })
  .transform((response) =>
    response.page_boundaries && response.page_boundaries.length !== response.pages
      ? { ...response, page_boundaries: undefined }
      : response
  );

export type CustomPdfParseResponse = z.infer<typeof CustomPdfParseResponseSchema>;

/**
 * 向管理员配置的自建或深信服文档解析服务发起 multipart/form-data 请求并校验返回协议。
 *
 * 自建与深信服服务地址均由 root 管理员在系统配置中维护，允许指向内网或本机部署；
 * 运行时与后台「测试」统一复用 axiosWithoutSSRF（保留代理路由与响应体上限），
 * 解析结果 Markdown 中的图片 URL 仍由上层下载链路执行 SSRF 校验。
 */
export const requestMultipartDocumentParse = async ({
  url,
  key,
  fileBuffer,
  filename,
  contentType,
  timeoutMs,
  sangforFileParseConfig,
  signal
}: {
  url: string;
  key?: string;
  fileBuffer: Buffer;
  filename: string;
  contentType?: string;
  timeoutMs: number;
  sangforFileParseConfig?: IultmzhFileParseConfigType;
  signal?: AbortSignal;
}): Promise<CustomPdfParseResponse> => {
  const trimmedUrl = url.trim();
  if (!trimmedUrl || !isValidHttpUrl(trimmedUrl)) {
    throw new Error('Invalid parser service URL');
  }

  const form = new FormData();
  form.append('file', fileBuffer, {
    filename,
    ...(contentType ? { contentType } : {})
  });
  appendIultmzhFileParseFields(form, sangforFileParseConfig);

  const { data } = await axiosWithoutSSRF.post<unknown>(trimmedUrl, form, {
    timeout: timeoutMs,
    signal,
    headers: {
      ...form.getHeaders(),
      Authorization: key?.trim() ? `Bearer ${key.trim()}` : undefined
    }
  });

  if (data && typeof data === 'object' && 'error' in data && data.error) {
    throw data.error;
  }

  return CustomPdfParseResponseSchema.parse(data);
};
