import type { JSONSchemaInputType } from '../../jsonschema';
import { resolveLocalJsonSchemaRef, validateToolPropertyValue } from '../runtime';
import { getSecretReferenceValue } from '../../../../common/secret/utils';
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

/**
 * 构造新的显式未激活系统工具凭据配置（每次返回独立对象，避免调用方原地修改共享空表）。
 * 持久化为 `{ type: 'manual', value: {} }`，不引入新枚举值也不附加额外顶层字段：
 * - 新版通过 `isUnconfiguredSystemToolInputConfig` 识别为空手动配置（显式未激活态），区别于历史缺省 `undefined`；
 * - 旧版（v4.18.1）在同库滚动升级或回滚期间，执行器落入 `manual` 分支且 `value` 为空（不回退平台密钥、不计系统密钥费），
 *   同时旧版 `workflow-core` 的 `additionalProperties: false` 画布校验器也能正常通过试运行与发布。
 */
export const createUnconfiguredSystemToolInputConfig = () => ({
  type: SystemToolSecretInputTypeEnum.manual,
  value: {} as Record<string, unknown>
});

/**
 * 判断 system_input_config 是否为显式未激活态。
 * 识别 `{ type: 'manual', value: {} }`（v4.18.1 运行时与画布校验双兼容写法），并防御性兼容历史过渡写法。
 */
export const isUnconfiguredSystemToolInputConfig = (value: unknown): boolean => {
  if (!isSchemaRecord(value)) return false;
  if (value.type === 'unconfigured') return true;
  if (value.type !== SystemToolSecretInputTypeEnum.manual) return false;
  if (value.unconfigured === true) return true;
  return isSchemaRecord(value.value) && Object.keys(value.value).length === 0;
};

/**
 * 统一导出脱敏系统工具凭据配置（简易应用与工作流共用同一契约）：
 * - `system`：保留平台系统密钥模式，清理历史残留的多余 `value`/`secretId`；
 * - `team` / 显式未激活态 / 未知结构：重置为显式未激活态，防止泄露 `secretId` 或导入后回退平台密钥；
 * - `manual`：清除明文与密文值，仅通过 `getSecretReferenceValue` 将合法引用重建为 `{ ref }` 保留。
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
      return createUnconfiguredSystemToolInputConfig();
    }
    const secretKeys = new Set(
      (inputList ?? []).filter((item) => item.inputType === 'secret').map((item) => item.key)
    );
    const sanitizedEntries = Object.entries(configValue).flatMap(([key, fieldVal]) => {
      if (!secretKeys.has(key)) return [];
      const ref = getSecretReferenceValue(fieldVal);
      return ref ? [[key, { ref }] as const] : [];
    });
    return {
      type: SystemToolSecretInputTypeEnum.manual,
      value: Object.fromEntries(sanitizedEntries)
    };
  }
  return createUnconfiguredSystemToolInputConfig();
};
