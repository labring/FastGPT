import SwaggerParser from '@apidevtools/swagger-parser';
import yaml from 'js-yaml';
import { getErrorMessage, isUserConfigError, UserConfigError } from '../error/utils';

const INVALID_OPENAPI_SCHEMA_MESSAGE = 'Schema is not a valid OpenAPI API definition';
const EXTERNAL_REF_ERROR_MESSAGE = 'Unable to resolve $ref pointer: external $ref is not supported';
const SUPPORTED_OPENAPI_HTTP_METHODS = new Set(['get', 'post', 'put', 'delete', 'patch']);

const isPlainObject = (value: unknown): value is Record<string, any> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type YamlScalarValue = boolean | number | null;

/**
 * 未加引号的 YAML 类型化标量包装（布尔、有限数值、null）。
 *
 * js-yaml 的隐式类型规则不区分映射键与值，而 OpenAPI 映射键（如组件名 `TRUE`、状态码 `200`）
 * 和根版本字段（未加引号的 `swagger: 2.0`、`openapi: 3.0`、`info.version: 1.0`）必须保留原文字符串。
 * 解析阶段先保留原文本与目标值（js-yaml 用 `String(key)` 生成映射键），
 * 再由 `unboxYamlScalars` 仅在非版本路径的值位置拆箱为原生 JS 类型。
 */
class YamlTypedScalar {
  constructor(
    readonly source: string,
    readonly value: YamlScalarValue
  ) {}

  // js-yaml 只对带 Symbol.toStringTag 的对象调用自定义 toString，否则映射键会退化成 "[object Object]"。
  get [Symbol.toStringTag]() {
    return 'YamlTypedScalar';
  }

  toString() {
    return this.source;
  }
}

const YAML_BOOL_PATTERN = /^(?:true|True|TRUE|false|False|FALSE)$/;
const YAML_NULL_PATTERN = /^(?:~|null|Null|NULL)$/;
const YAML_DEC_INT_PATTERN = /^[-+]?[0-9]+$/;
const YAML_RADIX_INT_PATTERN = /^([-+]?)0([box])([0-9a-fA-F]+)$/;
const YAML_FLOAT_PATTERN = /^[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?$/;
const YAML_INT_RADIX_MAP: Record<string, { radix: number; pattern: RegExp }> = {
  b: { radix: 2, pattern: /^[01]+$/ },
  o: { radix: 8, pattern: /^[0-7]+$/ },
  x: { radix: 16, pattern: /^[0-9a-fA-F]+$/ }
};

const normalizeFiniteNumber = (value: number): number | undefined => {
  if (!Number.isFinite(value)) return undefined;
  return Object.is(value, -0) ? 0 : value;
};

const parseYamlBool = (data: string): boolean | undefined =>
  YAML_BOOL_PATTERN.test(data) ? data.toLowerCase() === 'true' : undefined;

const parseYamlInteger = (data: string): number | undefined => {
  if (YAML_DEC_INT_PATTERN.test(data)) {
    return normalizeFiniteNumber(Number(data));
  }

  const radixMatch = YAML_RADIX_INT_PATTERN.exec(data);
  if (!radixMatch) return undefined;
  const [, signText, prefix, digits] = radixMatch;
  const spec = YAML_INT_RADIX_MAP[prefix];
  if (!spec || !spec.pattern.test(digits)) return undefined;

  const sign = signText === '-' ? -1 : 1;
  return normalizeFiniteNumber(sign * Number.parseInt(digits, spec.radix));
};

const parseYamlFloat = (data: string): number | undefined => {
  if (!YAML_FLOAT_PATTERN.test(data)) return undefined;
  return normalizeFiniteNumber(Number.parseFloat(data));
};

const createYamlScalarType = <T extends YamlScalarValue>(
  tag: string,
  parse: (data: string) => T | undefined
) =>
  new yaml.Type(tag, {
    kind: 'scalar',
    resolve: (data: unknown) => typeof data === 'string' && parse(data) !== undefined,
    construct: (data: unknown) => {
      const source = typeof data === 'string' ? data : '';
      const parsed = parse(source);
      return parsed === undefined ? source : new YamlTypedScalar(source, parsed);
    }
  });

/**
 * YAML 文档的标量类型规则：值位置的布尔、有限数字与 null 按 JSON/YAML 1.2 语义解析。
 *
 * 排除 `.inf`/`.nan` 等非有限浮点，确保解析结果可安全序列化为 JSON 并通过 Zod `z.number()` 校验；
 * `yes`/`no`/`on`/`off` 等 YAML 1.1 别名保持文本，避免国家码等枚举被误转。
 */
const OPENAPI_YAML_SCHEMA = yaml.FAILSAFE_SCHEMA.extend({
  implicit: [
    new yaml.Type('tag:yaml.org,2002:null', {
      kind: 'scalar',
      resolve: (data: unknown) =>
        data === null || (typeof data === 'string' && YAML_NULL_PATTERN.test(data)),
      construct: (data: unknown) => {
        if (data === null) return null;
        return new YamlTypedScalar(typeof data === 'string' ? data : '', null);
      }
    }),
    createYamlScalarType('tag:yaml.org,2002:bool', parseYamlBool),
    createYamlScalarType('tag:yaml.org,2002:int', parseYamlInteger),
    createYamlScalarType('tag:yaml.org,2002:float', parseYamlFloat)
  ]
});

const ROOT_VERSION_KEYS = ['swagger', 'openapi', 'info'] as const;
const ROOT_VERSION_KEY_SET: ReadonlySet<string> = new Set(ROOT_VERSION_KEYS);

/**
 * 把 YAML 解析结果中值位置的 `YamlTypedScalar` 拆箱为原生 JS 值，映射键不受影响。
 * 顶层 `swagger`、`openapi` 与 `info.version` 下的数值标量保留原始文本以兼容无引号版本号。
 */
const unboxYamlScalars = (root: unknown): unknown => {
  // 锚点别名会让同一个容器出现多次，甚至自引用。
  const visited = new WeakSet<object>();

  const setOwnProperty = ({
    target,
    key,
    value
  }: {
    target: Record<string, unknown>;
    key: string;
    value: unknown;
  }) => {
    if (key === '__proto__') {
      Object.defineProperty(target, key, {
        value,
        writable: true,
        enumerable: true,
        configurable: true
      });
      return;
    }
    target[key] = value;
  };

  const unbox = (
    node: unknown,
    options: { isRoot?: boolean; isRootInfo?: boolean; preserveNumericString?: boolean } = {}
  ): unknown => {
    if (node instanceof YamlTypedScalar) {
      if (options.preserveNumericString && typeof node.value === 'number') {
        return node.source;
      }
      return node.value;
    }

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

      const keys = options.isRoot
        ? [
            ...ROOT_VERSION_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(node, key)),
            ...Object.keys(node).filter((key) => !ROOT_VERSION_KEY_SET.has(key))
          ]
        : Object.keys(node);

      for (const key of keys) {
        const nextOptions = options.isRoot
          ? {
              isRootInfo: key === 'info',
              preserveNumericString: key === 'swagger' || key === 'openapi'
            }
          : options.isRootInfo && key === 'version'
            ? { preserveNumericString: true }
            : undefined;
        setOwnProperty({ target: node, key, value: unbox(node[key], nextOptions) });
      }
    }

    return node;
  };

  return unbox(root, { isRoot: true });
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
        return unboxYamlScalars(yaml.load(schemaText, { schema: OPENAPI_YAML_SCHEMA }));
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
