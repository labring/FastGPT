import { createDocument, type oas31 } from 'zod-openapi';
import { openApiDocumentOptions } from '../generation';
import { setRequiredRequestExamples } from '../requiredExamples';
import { openAPIPaths, openAPITagGroups } from '../path';
import { SystemOpenApiTagMap } from '../tag';
import type { OpenAPIPath } from '../type';

type DefinedOpenAPIPath = NonNullable<OpenAPIPath>;
type DefinedOpenAPIPathItem = NonNullable<DefinedOpenAPIPath[string]>;
type HttpMethodKey = 'get' | 'put' | 'post' | 'delete' | 'options' | 'head' | 'patch' | 'trace';

const HTTP_METHOD_KEYS: readonly HttpMethodKey[] = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace'
];

/**
 * Dev API 是完整开发者文档，SystemOpenAPI 标签只作为 systemopenapi 的筛选标记。
 * 这里复制并过滤 operation tags，避免内部筛选标签展示到 Dev API 文档中。
 */
const omitSystemOpenApiTags = (paths: DefinedOpenAPIPath): DefinedOpenAPIPath => {
  const systemOpenApiTagSet = new Set<string>(Object.values(SystemOpenApiTagMap));
  const filteredPaths: DefinedOpenAPIPath = {};

  for (const [path, pathItem] of Object.entries(paths)) {
    const filteredPathItem: DefinedOpenAPIPathItem = { ...(pathItem ?? {}) };

    for (const method of HTTP_METHOD_KEYS) {
      const operation = pathItem?.[method];
      if (!operation?.tags) continue;
      filteredPathItem[method] = {
        ...operation,
        tags: operation.tags.filter((tag) => !systemOpenApiTagSet.has(tag))
      };
    }

    filteredPaths[path] = filteredPathItem;
  }

  return filteredPaths;
};

export const openAPIDocument: oas31.OpenAPIObject = setRequiredRequestExamples(
  createDocument(
    {
      openapi: '3.1.0',
      info: {
        title: 'FastGPT Dev API',
        version: '0.1.0',
        description: 'FastGPT 所有 API 的文档'
      },
      paths: omitSystemOpenApiTags(openAPIPaths),
      servers: [{ url: '/api' }],
      'x-tagGroups': openAPITagGroups
    },
    openApiDocumentOptions
  ),
  openAPIPaths
);
