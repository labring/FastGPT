import SwaggerParser from '@apidevtools/swagger-parser';
import yaml from 'js-yaml';
import { getErrorMessage, isUserConfigError, UserConfigError } from '../error/utils';

const INVALID_OPENAPI_SCHEMA_MESSAGE = 'Schema is not a valid OpenAPI API definition';
const EXTERNAL_REF_ERROR_MESSAGE = 'Unable to resolve $ref pointer: external $ref is not supported';
const SUPPORTED_OPENAPI_HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

/**
 * 未加引号的 YAML 布尔标量。
 *
 * js-yaml 的隐式类型规则不区分映射键和值，而映射键必须保持原文：
 * 组件名、响应码等键区分大小写，`TRUE` 被改写成 `true` 后文档内 `$ref` 会解析失败。
 * 因此解析阶段先保留原始拼写（js-yaml 用 `String(key)` 生成映射键），
 * 再由 `unboxYamlBooleans` 只把值位置换成布尔值。
 */
class YamlBooleanScalar {
  constructor(private readonly source: string) {}

  // js-yaml 只对带 toStringTag 的对象调用自定义 toString，否则键会变成 "[object Object]"。
  get [Symbol.toStringTag]() {
    return 'YamlBooleanScalar';
  }

  get value() {
    return this.source.toLowerCase() === 'true';
  }

  toString() {
    return this.source;
  }
}

/**
 * YAML 文档的标量类型规则：值位置的布尔值按 YAML 语义解析，其余标量保持文本。
 *
 * `deprecated`、`required`、`nullable` 等字段在下游按布尔值判断，文本 "false" 会被当成真值。
 * 数字与 null 不做类型转换：未加引号的 `swagger: 2.0`、`version: 1.0` 转成数字后会被 swagger-parser 拒绝，
 * 而已保存的 YAML Schema 在每次工具运行时都会重新解析。
 */
const OPENAPI_YAML_SCHEMA = yaml.FAILSAFE_SCHEMA.extend({
  implicit: [
    new yaml.Type('tag:yaml.org,2002:bool', {
      kind: 'scalar',
      resolve: (data: unknown) =>
        typeof data === 'string' && /^(?:true|True|TRUE|false|False|FALSE)$/.test(data),
      construct: (data: string) => new YamlBooleanScalar(data)
    })
  ]
});

const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** 把 YAML 解析结果中值位置的 `YamlBooleanScalar` 换成布尔值，映射键不受影响。 */
const unboxYamlBooleans = (root: unknown): unknown => {
  // 锚点别名会让同一个容器出现多次，甚至自引用。
  const visited = new WeakSet<object>();

  const unbox = (node: unknown): unknown => {
    if (node instanceof YamlBooleanScalar) return node.value;
    if (Array.isArray(node)) {
      if (visited.has(node)) return node;
      visited.add(node);
      node.forEach((item, index) => {
        node[index] = unbox(item);
      });
      return node;
    }
    if (isPlainObject(node)) {
      if (visited.has(node)) return node;
      visited.add(node);
      for (const key of Object.keys(node)) {
        node[key] = unbox(node[key]);
      }
    }
    return node;
  };

  return unbox(root);
};

const escapeJsonPointerToken = (token: string) => token.replace(/~/g, '~0').replace(/\//g, '~1');

const resolveDocumentObject = (
  $refs: Pick<SwaggerParser['$refs'], 'get'>,
  value: unknown
): unknown => {
  const visitedRefs = new Set<string>();
  let current = value;

  while (
    isPlainObject(current) &&
    typeof current.$ref === 'string' &&
    current.$ref.startsWith('#')
  ) {
    if (visitedRefs.has(current.$ref)) return undefined;
    visitedRefs.add(current.$ref);
    try {
      current = $refs.get(current.$ref);
    } catch {
      return undefined;
    }
  }

  return current;
};

/**
 * 在调用 SwaggerParser 前拦截非文档内 `$ref`（如相对文件、file:// 或 http(s)://），
 * 避免依赖按进程 cwd 解析相对路径并在错误文案中泄露服务端目录。
 */
const assertNoExternalOpenAPIRefs = (schema: Record<string, any>) => {
  const visited = new WeakSet<object>();

  const walk = (node: unknown, segments: string[]) => {
    if (typeof node !== 'object' || node === null) return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, [...segments, String(index)]));
      return;
    }

    if (
      '$ref' in node &&
      typeof node.$ref === 'string' &&
      node.$ref.length > 0 &&
      !node.$ref.startsWith('#')
    ) {
      const pointer = segments.length > 0 ? `#/${segments.join('/')}` : '#';
      throw new UserConfigError(
        `Unable to resolve $ref pointer at ${pointer}: external $ref is not supported`
      );
    }

    for (const [key, value] of Object.entries(node)) {
      walk(value, [...segments, escapeJsonPointerToken(key)]);
    }
  };

  walk(schema, []);
};

/**
 * 校验工具转换与运行时 `str2OpenApiSchema` 依赖的最小文档结构，
 * 避免 `paths: null` 等可通过 swagger-parser 基础解析的无效文档进入后续执行链路。
 */
const assertValidOpenAPIToolDocument = (
  doc: Record<string, any>,
  $refs: Pick<SwaggerParser['$refs'], 'get'>
) => {
  if (!isPlainObject(doc.paths)) {
    throw new UserConfigError('Schema paths must be an object');
  }

  if (
    doc.servers !== undefined &&
    (!Array.isArray(doc.servers) || !doc.servers.every(isPlainObject))
  ) {
    throw new UserConfigError('Schema servers must be an array of objects');
  }

  for (const [pathKey, rawPathItem] of Object.entries(doc.paths)) {
    // OpenAPI Paths Object 允许以 x- 开头的扩展元数据（值可为标量、对象或 null），跳过不按路径项校验。
    if (pathKey.startsWith('x-')) continue;

    const pathPointer = `#/paths/${escapeJsonPointerToken(pathKey)}`;
    const pathItem = resolveDocumentObject($refs, rawPathItem);
    if (!isPlainObject(pathItem)) {
      throw new UserConfigError(`Invalid OpenAPI path item at ${pathPointer}`);
    }

    if (
      pathItem.parameters !== undefined &&
      (!Array.isArray(pathItem.parameters) ||
        !pathItem.parameters.every((item) => isPlainObject(resolveDocumentObject($refs, item))))
    ) {
      throw new UserConfigError(`Invalid OpenAPI parameters at ${pathPointer}/parameters`);
    }

    for (const [method, rawOperation] of Object.entries(pathItem)) {
      if (!SUPPORTED_OPENAPI_HTTP_METHODS.has(method.toLowerCase())) continue;

      const operationPointer = `${pathPointer}/${escapeJsonPointerToken(method)}`;
      const operation = resolveDocumentObject($refs, rawOperation);
      if (!isPlainObject(operation)) {
        throw new UserConfigError(`Invalid OpenAPI operation at ${operationPointer}`);
      }

      if (
        !operation.deprecated &&
        operation.parameters !== undefined &&
        (!Array.isArray(operation.parameters) ||
          !operation.parameters.every((item) => isPlainObject(resolveDocumentObject($refs, item))))
      ) {
        throw new UserConfigError(`Invalid OpenAPI parameters at ${operationPointer}/parameters`);
      }
    }
  }
};

const formatOpenAPISchemaErrorMessage = (error: unknown) => {
  const message = getErrorMessage(error, INVALID_OPENAPI_SCHEMA_MESSAGE);
  if (message.startsWith('[object Object] is not a valid ')) {
    return message.replace('[object Object]', 'Schema');
  }
  if (/Unable to resolve \$ref pointer\b/i.test(message)) {
    return EXTERNAL_REF_ERROR_MESSAGE;
  }
  if (typeof process !== 'undefined' && typeof process.cwd === 'function') {
    const cwd = process.cwd();
    if (cwd && message.includes(cwd)) {
      return INVALID_OPENAPI_SCHEMA_MESSAGE;
    }
  }
  return message;
};

/**
 * 解析用户导入的 OpenAPI 文档字符串。
 *
 * URL 导入场景会先由服务端受控下载文本，再交给该函数解析，避免把 URL
 * 直接传给 SwaggerParser 触发其内置远程 resolver。
 */
export const parseOpenAPISchemaString = (schemaText: string): Record<string, any> => {
  if (typeof schemaText !== 'string' || !schemaText.trim()) {
    throw new UserConfigError(INVALID_OPENAPI_SCHEMA_MESSAGE);
  }

  const parsed = (() => {
    try {
      return JSON.parse(schemaText);
    } catch {
      try {
        return unboxYamlBooleans(yaml.load(schemaText, { schema: OPENAPI_YAML_SCHEMA }));
      } catch (error) {
        throw new UserConfigError(
          getErrorMessage(error, INVALID_OPENAPI_SCHEMA_MESSAGE),
          undefined,
          { cause: error }
        );
      }
    }
  })();

  if (!isPlainObject(parsed)) {
    throw new UserConfigError(INVALID_OPENAPI_SCHEMA_MESSAGE);
  }

  return parsed;
};

/**
 * 仅对已取得的 OpenAPI 对象做本地 bundle 与工具结构校验。
 *
 * 禁止 SwaggerParser 的 file/http resolver，并在调用前拦截非文档内 `$ref`，
 * 防止 OpenAPI URL 导入后解析远程/本地文件引用或泄露服务端工作目录。
 */
export const bundleOpenAPISchema = async (schema: unknown): Promise<Record<string, any>> => {
  if (!isPlainObject(schema)) {
    throw new UserConfigError(INVALID_OPENAPI_SCHEMA_MESSAGE);
  }

  // swagger-parser 仅判断 info === undefined，info 为 null/标量时读取 info.version 会抛 TypeError，提前收口。
  if (schema.info !== undefined && !isPlainObject(schema.info)) {
    throw new UserConfigError(INVALID_OPENAPI_SCHEMA_MESSAGE);
  }

  assertNoExternalOpenAPIRefs(schema);

  const parser = new SwaggerParser();
  const bundled = await (async () => {
    try {
      return await parser.bundle(schema as any, {
        resolve: {
          file: false,
          http: false
        }
      });
    } catch (error) {
      if (isUserConfigError(error)) {
        throw error;
      }
      throw new UserConfigError(formatOpenAPISchemaErrorMessage(error), undefined, {
        cause: error
      });
    }
  })();

  if (!isPlainObject(bundled)) {
    throw new UserConfigError(INVALID_OPENAPI_SCHEMA_MESSAGE);
  }

  assertValidOpenAPIToolDocument(bundled, parser.$refs);

  return bundled;
};
