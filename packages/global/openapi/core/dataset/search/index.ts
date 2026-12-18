import type { OpenAPIPath } from '../../../type';
import { DevApiTagsMap, SystemOpenApiTagMap } from '../../../tag';
import { SearchDatasetBodySchema, SearchDatasetResponseSchema } from './api';

export const DatasetSearchPath: OpenAPIPath = {
  '/core/dataset/search': {
    post: {
      summary: '知识库搜索',
      description:
        '使用 API Key 或登录态联合检索多个可读知识库，支持不同 embedding 模型的知识库联合检索（单次检索最多支持 10 种不同的索引模型）；结果按集合权限过滤。跨多索引模型联合检索（非全文检索且含文本查询）在省略 rerank 时自动使用有权调用的默认重排模型融合（无可用默认模型或无权限时优雅降级为 RRF），显式传入 rerank.enabled=false 时关闭自动重排仅走 RRF 融合且不产生重排计费。result.topk 与 result.maxTokens 二选一；都不传时默认 topk=20，不设置 token 预算。topk 返回排序后的前 1–100 条，不做 token 过滤；maxTokens 按完整数据块 token 预算截断，无业务上限。为兼容同时传入两种预算的请求，HTTP 入口优先保留 topk 并忽略 maxTokens。响应 meta 只包含实际执行信息。',
      tags: [DevApiTagsMap.datasetCommon, SystemOpenApiTagMap.datasetSearch],
      'x-fastgpt-sdk': {
        resource: 'datasets',
        method: 'search'
      },
      requestBody: { content: { 'application/json': { schema: SearchDatasetBodySchema } } },
      responses: {
        200: {
          description: '命中片段和实际检索配置',
          content: { 'application/json': { schema: SearchDatasetResponseSchema } }
        }
      }
    }
  }
};
