import z from 'zod';
import type { ZodOpenApiMetadata } from 'zod-openapi';

/** 字符串枚举通用未知回退哨兵值。 */
export const UNKNOWN_ENUM_VALUE = 'unknown' as const;
export type UnknownEnumValue = typeof UNKNOWN_ENUM_VALUE;

/** 按枚举值构造的只读映射类型，保证公开 `.unwrap().enum` 键集合与运行时值集合一致。 */
type ValueEnumRecord<V extends string> = {
  readonly [K in V]: K;
};

type StringEnumRecord = Record<string, string>;
type AnyEnumRecord = Record<string, string | number>;
type NumericEnumValue<T extends AnyEnumRecord> = Extract<T[keyof T], number>;

export type StrictEnumOptions = {
  /** 说明为何此枚举边界不可静默降级（如写路径变更、权限/计费入参、判别联合键、协议强校验）。 */
  reason: string;
  /** 可选自定义校验失败提示文案（透传给 `z.enum(values, { error })`）。 */
  error?: string;
};

const isTupleValues = (
  values: readonly [string, ...string[]] | AnyEnumRecord
): values is readonly [string, ...string[]] => Array.isArray(values);

/** 收口 Zod v4 元组与枚举对象两套重载，输入已在公开重载处约束为非空元组或枚举对象。 */
function createBaseEnum(
  values: readonly [string, ...string[]] | StringEnumRecord,
  error?: string
): z.ZodEnum<StringEnumRecord>;
function createBaseEnum(
  values: readonly [string, ...string[]] | AnyEnumRecord,
  error?: string
): z.ZodEnum<AnyEnumRecord>;
function createBaseEnum(values: readonly [string, ...string[]] | AnyEnumRecord, error?: string) {
  const params = error !== undefined ? { error } : undefined;
  return isTupleValues(values) ? z.enum(values, params) : z.enum(values, params);
}

const extractStringValues = (
  values: readonly [string, ...string[]] | StringEnumRecord
): string[] => {
  const raw = isTupleValues(values) ? [...values] : Object.values(values);
  return Array.from(new Set(raw));
};

const buildExtendedStringValues = (
  values: readonly [string, ...string[]] | StringEnumRecord,
  fallback: string
): [string, ...string[]] => {
  const unique = extractStringValues(values);
  if (!unique.includes(fallback)) {
    unique.push(fallback);
  }
  const [first, ...rest] = unique;
  return first !== undefined ? [first, ...rest] : [fallback];
};

const createFallbackStringEnum = (
  values: readonly [string, ...string[]] | StringEnumRecord,
  fallback?: string
) => {
  if (fallback !== undefined) {
    return createBaseEnum(values).catch(fallback);
  }

  // 按源枚举的值集合扩展 'unknown'，避免源成员名为 unknown（但值非 'unknown'）时覆盖合法值，
  // 同时保证大小写不同的 Unknown = 'unknown' 在运行时键名与公开类型完全一致。
  const extended = buildExtendedStringValues(values, UNKNOWN_ENUM_VALUE);
  return z.enum(extended).catch(UNKNOWN_ENUM_VALUE);
};

/**
 * 必有值回退字符串枚举（读路径 / 持久化 / 响应 / 配置首选）。
 *
 * - 保持源 TS `enum` 纯净，不污染核心业务类型；不传 `fallback` 时在 Zod 输出层按值集合扩展 `'unknown'`，
 *   输出 `E | 'unknown'`，由 TypeScript 编译器强制消费入口显式处理 `'unknown'` 后再收窄传入核心引擎。
 * - 仅在无副作用的安全默认值场景（如 `'auto'`、`'offline'`、`'desc'`）才显式传入 `fallback`。
 * - 若字段本身允许缺失，应在外层显式调用 `.optional()` 或改用 `optionalFallbackEnum`，
 *   避免缺失字段被 `.catch()` 虚构为 `'unknown'`。
 */
export function fallbackEnum<const T extends readonly [string, ...string[]]>(
  values: T
): z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[number] | UnknownEnumValue>>>;
export function fallbackEnum<
  const T extends readonly [string, ...string[]],
  const F extends T[number]
>(values: T, fallback: F): z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[number]>>>;
export function fallbackEnum<const T extends StringEnumRecord>(
  entries: T
): z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[keyof T] | UnknownEnumValue>>>;
export function fallbackEnum<const T extends StringEnumRecord, const F extends T[keyof T]>(
  entries: T,
  fallback: F
): z.ZodCatch<z.ZodEnum<T>>;
export function fallbackEnum(
  values: readonly [string, ...string[]] | StringEnumRecord,
  fallback?: string
) {
  return createFallbackStringEnum(values, fallback);
}

/**
 * 必有值回退数字枚举。
 *
 * - 严禁将数字枚举回退为字符串 `'unknown'`；若字段允许缺失，优先使用 `optionalFallbackEnum`。
 * - 确需必有数值状态时（如生成状态、渠道状态），显式传入语义安全的数字枚举成员作为 `fallback`。
 */
export function fallbackNumericEnum<const T extends AnyEnumRecord>(
  entries: T,
  fallback: NumericEnumValue<T>
): z.ZodCatch<z.ZodEnum<T>> {
  const schema = z.enum(entries);
  return schema.catch(() => fallback);
}

/**
 * 可选/可降级枚举：缺失值与无法识别的旧值统一回退为 `undefined`。
 *
 * - 同时支持字符串枚举、字符串元组与 TS 数字枚举。
 * - 适用于历史可选扩展字段、列表筛选查询参数、前端本地缓存及数字枚举降级，避免缺失值被虚构为 `'unknown'`。
 */
export function optionalFallbackEnum<const T extends readonly [string, ...string[]]>(
  values: T
): z.ZodCatch<z.ZodOptional<z.ZodEnum<ValueEnumRecord<T[number]>>>>;
export function optionalFallbackEnum<const T extends AnyEnumRecord>(
  entries: T
): z.ZodCatch<z.ZodOptional<z.ZodEnum<T>>>;
export function optionalFallbackEnum(values: readonly [string, ...string[]] | AnyEnumRecord) {
  return createBaseEnum(values).optional().catch(undefined);
}

/**
 * 必填但允许未知旧字符串降级的枚举（保留 OpenAPI `required: true` 与合法 `enum` 列表）。
 *
 * - 缺失、`null`、空串及非字符串输入直接校验失败（`safeParse(undefined).success === false`），
 *   不会破坏 `openApiDocumentOptions` 的必填探测。
 * - 非空未知字符串通过 `.pipe()` 降级为 `'unknown'` 或显式 `fallback`，交由业务侧处理。
 */
export function requiredFallbackEnum<const T extends readonly [string, ...string[]]>(
  values: T
): z.ZodPipe<z.ZodString, z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[number] | UnknownEnumValue>>>>;
export function requiredFallbackEnum<
  const T extends readonly [string, ...string[]],
  const F extends T[number]
>(
  values: T,
  fallback: F
): z.ZodPipe<z.ZodString, z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[number]>>>>;
export function requiredFallbackEnum<const T extends StringEnumRecord>(
  entries: T
): z.ZodPipe<z.ZodString, z.ZodCatch<z.ZodEnum<ValueEnumRecord<T[keyof T] | UnknownEnumValue>>>>;
export function requiredFallbackEnum<const T extends StringEnumRecord, const F extends T[keyof T]>(
  entries: T,
  fallback: F
): z.ZodPipe<z.ZodString, z.ZodCatch<z.ZodEnum<T>>>;
export function requiredFallbackEnum(
  values: readonly [string, ...string[]] | StringEnumRecord,
  fallback?: string
) {
  const inputValues = extractStringValues(values);
  const resolvedFallback = fallback ?? UNKNOWN_ENUM_VALUE;
  const outputValues = buildExtendedStringValues(values, resolvedFallback);
  const inner = createFallbackStringEnum(values, fallback);

  // `.pipe()` 在 zod-openapi 的 input 视角只输出左侧 string（无 enum），output 视角输出右侧 enum（带 catch default）。
  const openApiOverride: Pick<ZodOpenApiMetadata, 'override'> = {
    override: ({ jsonSchema }) => {
      jsonSchema.type = 'string';
      delete jsonSchema.minLength;
      if (jsonSchema.enum === undefined) {
        jsonSchema.enum = inputValues;
      } else {
        jsonSchema.enum = outputValues;
        delete jsonSchema.default;
      }
    }
  };

  return z.string().min(1).pipe(inner).meta(openApiOverride);
}

/**
 * 显式严格枚举：仅用于不可静默降级的架构或安全边界，调用方必须在调用处内联提供非空 `reason`。
 *
 * - 适用场景：写路径变更/权限/计费入参（配合 `parseApiInput` 返回 400）、
 *   `z.discriminatedUnion` 判别键、底层协议强校验、启动期 ENV 强校验。
 * - 原样返回 `z.ZodEnum`，完整保留判别联合、`.extract()` 与 OpenAPI 契约能力。
 */
export function strictEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options: StrictEnumOptions
): z.ZodEnum<ValueEnumRecord<T[number]>>;
export function strictEnum<const T extends AnyEnumRecord>(
  entries: T,
  options: StrictEnumOptions
): z.ZodEnum<T>;
export function strictEnum(
  values: readonly [string, ...string[]] | AnyEnumRecord,
  options: StrictEnumOptions
) {
  return createBaseEnum(values, options.error);
}
