import type { JSONSchemaInputType } from '../../jsonschema';
import { resolveLocalJsonSchemaRef, validateToolPropertyValue } from '../runtime';
import { SystemToolSecretInputTypeEnum } from './constants';

const isSchemaRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonStringTypedSchema = ({
  schema,
  rootSchema,
  visitedRefs = new Set<string>()
}: {
  schema: unknown;
  rootSchema?: Record<string, unknown>;
  visitedRefs?: ReadonlySet<string>;
}): boolean => {
  if (!isSchemaRecord(schema)) return false;
  if (typeof schema.type === 'string') return schema.type !== 'string';

  if (Array.isArray(schema.type)) {
    const types = schema.type.filter((item): item is string => typeof item === 'string');
    if (types.length > 0 && !types.includes('string')) return true;
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (typeof schema.const !== 'string') return true;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((item) => typeof item === 'string')) return true;
  }

  if (
    Array.isArray(schema.anyOf) &&
    schema.anyOf.length > 0 &&
    schema.anyOf.every((branch) =>
      isNonStringTypedSchema({ schema: branch, rootSchema, visitedRefs })
    )
  ) {
    return true;
  }
  if (
    Array.isArray(schema.oneOf) &&
    schema.oneOf.length > 0 &&
    schema.oneOf.every((branch) =>
      isNonStringTypedSchema({ schema: branch, rootSchema, visitedRefs })
    )
  ) {
    return true;
  }
  if (
    Array.isArray(schema.allOf) &&
    schema.allOf.length > 0 &&
    schema.allOf.some((branch) =>
      isNonStringTypedSchema({ schema: branch, rootSchema, visitedRefs })
    )
  ) {
    return true;
  }

  if (typeof schema.$ref === 'string' && !visitedRefs.has(schema.$ref)) {
    const resolved = resolveLocalJsonSchemaRef({ rootSchema, ref: schema.$ref });
    if (resolved !== undefined) {
      const nextVisited = new Set(visitedRefs);
      nextVisited.add(schema.$ref);
      return isNonStringTypedSchema({
        schema: resolved,
        rootSchema,
        visitedRefs: nextVisited
      });
    }
  }

  return false;
};

/**
 * 清理系统工具顶层非必填字段中的无效空值，避免 Zod `.optional()` 因收到 `null` 或非字符串字段的 `''` 而校验失败。
 *
 * - 缺少 `inputSchema` 或 `properties` 时原样透传；
 * - 必填字段（`required`）保留原值，由插件侧校验处理；
 * - 对 `null` 使用完整根 Schema 上下文的 AJV 校验，仅在确定拒绝 `null` 时移除，
 *   保留 `.nullable()`、`$ref`（含同级 `#/properties/...`）、带注解分支的 `allOf`、无类型限制属性以及无法编译的 Schema 原值；
 * - 对 `''` 在同一根 Schema 上下文中解析本地 `$ref`，仅在声明类型不包含 `string` 时移除，保留可选文本字段的空字符串及其长度/枚举校验。
 */
export const stripUnsetOptionalToolInputs = ({
  input,
  inputSchema
}: {
  input: Record<string, any>;
  inputSchema?: JSONSchemaInputType;
}): Record<string, any> => {
  if (!inputSchema || !isSchemaRecord(inputSchema.properties)) {
    return input;
  }

  const requiredKeys = new Set(Array.isArray(inputSchema.required) ? inputSchema.required : []);
  const properties = inputSchema.properties;

  return Object.fromEntries(
    Object.entries(input).filter(([key, value]) => {
      if (requiredKeys.has(key)) return true;

      const propSchema = properties[key];
      if (propSchema === undefined) return true;
      if (isSchemaRecord(propSchema) && propSchema.required === true) return true;

      if (value === undefined) return false;
      if (value === null) {
        return (
          validateToolPropertyValue({
            rootSchema: inputSchema,
            propertyKey: key,
            propertySchema: propSchema,
            value: null
          }) !== 'invalid'
        );
      }
      if (value === '' && isNonStringTypedSchema({ schema: propSchema, rootSchema: inputSchema })) {
        return false;
      }

      return true;
    })
  );
};

/** 构造新的显式未激活系统工具凭据配置（每次返回独立对象，避免调用方原地修改共享空表）。 */
export const createUnconfiguredSystemToolInputConfig = () => ({
  type: SystemToolSecretInputTypeEnum.manual,
  value: {} as Record<string, unknown>,
  unconfigured: true as const
});

/**
 * 判断 system_input_config 是否为显式未激活态。
 * 兼容 `{ type: 'manual', value: {}, unconfigured: true }`（v4.18.1 滚动升级安全写法）以及防御性兼容 `{ type: 'unconfigured' }`。
 */
export const isUnconfiguredSystemToolInputConfig = (value: unknown): boolean => {
  if (!isSchemaRecord(value)) return false;
  return (
    value.type === 'unconfigured' ||
    (value.type === SystemToolSecretInputTypeEnum.manual && value.unconfigured === true)
  );
};

/**
 * 统一导出脱敏系统工具凭据配置（简易应用与工作流共用同一契约）：
 * - `system`：保留平台系统密钥模式，清理历史残留的多余 `value`/`secretId`；
 * - `team` / 显式未激活态 / 未知结构：重置为显式未激活态，防止泄露 `secretId` 或导入后回退平台密钥；
 * - `manual`：清除明文与密文值，仅保留 `secret` 字段上的工作流变量引用 `ref`。
 */
export const sanitizeSystemToolInputConfigForExport = (
  value: unknown,
  inputList?: Array<{ key: string; inputType?: string }>
): Record<string, unknown> => {
  if (!isSchemaRecord(value)) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (isUnconfiguredSystemToolInputConfig(value)) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (value.type === SystemToolSecretInputTypeEnum.system) {
    return { type: SystemToolSecretInputTypeEnum.system };
  }
  if (value.type === SystemToolSecretInputTypeEnum.team) {
    return createUnconfiguredSystemToolInputConfig();
  }
  if (value.type === SystemToolSecretInputTypeEnum.manual) {
    const configValue = value.value;
    if (!isSchemaRecord(configValue)) {
      return { type: SystemToolSecretInputTypeEnum.manual, value: {} };
    }
    const secretKeys = new Set(
      (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    const sanitizedEntries = Object.entries(configValue).filter(
      ([key, fieldVal]) => secretKeys.has(key) && isSchemaRecord(fieldVal) && 'ref' in fieldVal
    );
    return {
      type: SystemToolSecretInputTypeEnum.manual,
      value: Object.fromEntries(sanitizedEntries)
    };
  }
  return createUnconfiguredSystemToolInputConfig();
};
