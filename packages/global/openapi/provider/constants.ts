import type { OpenAPIPath } from '../type';

export type DefinedOpenAPIPath = NonNullable<OpenAPIPath>;
export type DefinedOpenAPIPathItem = NonNullable<DefinedOpenAPIPath[string]>;
export const HTTP_METHOD_KEYS = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace'
] as const;

export type HttpMethodKey = (typeof HTTP_METHOD_KEYS)[number];
