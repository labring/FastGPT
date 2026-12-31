import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig
} from 'axios';

/**
 * 构造携带真实 AxiosHeaders、响应状态与载荷的 AxiosError 测试夹具，
 * 供 STT / Rerank / 模型连通性测试等单测复用，避免各测试文件重复拼装。
 */
export const createAxiosError = ({
  status,
  data,
  code = AxiosError.ERR_BAD_REQUEST,
  statusText = 'Error',
  authHeader = 'Bearer sk-test-secret',
  headers = {}
}: {
  status: number;
  data: unknown;
  code?: string;
  statusText?: string;
  authHeader?: string;
  headers?: AxiosResponse['headers'];
}): AxiosError => {
  const config: InternalAxiosRequestConfig = {
    headers: new AxiosHeaders(authHeader ? { Authorization: authHeader } : {})
  };
  const response: AxiosResponse = {
    status,
    statusText,
    headers,
    config,
    data
  };
  return new AxiosError(
    `Request failed with status code ${status}`,
    code,
    config,
    undefined,
    response
  );
};
