import type { OpenAPIPath } from '../type';

export type DefinedOpenAPIPath = NonNullable<OpenAPIPath>;
export type DefinedOpenAPIPathItem = NonNullable<DefinedOpenAPIPath[string]>;
export type HttpMethodKey =
  | 'get'
  | 'put'
  | 'post'
  | 'delete'
  | 'options'
  | 'head'
  | 'patch'
  | 'trace';

export const HTTP_METHOD_KEYS: readonly HttpMethodKey[] = [
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace'
];
