import { i18nT } from '../../../../common/i18n/utils';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import type { JSONSchemaInputType } from '../../jsonschema';
import { resolveLocalJsonSchemaRef, validateToolPropertyValue } from '../runtime';
import { SystemToolSystemSecretStatusEnum } from './constants';
import type { SystemToolSystemSecretStatusRead } from './type/base';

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
 * 将系统工具密钥配置状态收敛为单处展示映射：
 * - `none` 无需系统密钥，返回空标签供表格展示占位符；
 * - `configured` / `unconfigured` 映射对应已配置/未配置文案与颜色；
 * - 跨版本未知状态（`unknown`）显式映射为未知文案，防止落入 `else` 分支误显示为“未配置”。
 */
export const getSystemToolSecretStatusDisplay = (
  status: SystemToolSystemSecretStatusRead
): {
  labelKey?: ReturnType<typeof i18nT>;
  color?: 'green.600' | 'myGray.500';
} => {
  switch (status) {
    case SystemToolSystemSecretStatusEnum.none:
      return {};
    case SystemToolSystemSecretStatusEnum.configured:
      return {
        labelKey: i18nT('app:toolkit_system_key_configured'),
        color: 'green.600'
      };
    case SystemToolSystemSecretStatusEnum.unconfigured:
      return {
        labelKey: i18nT('app:toolkit_system_key_not_configured'),
        color: 'myGray.500'
      };
    case UNKNOWN_ENUM_VALUE:
    default:
      return {
        labelKey: i18nT('common:UnKnow'),
        color: 'myGray.500'
      };
  }
};
