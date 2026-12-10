import z from 'zod';
import { strictEnum } from '@fastgpt/global/common/zod/enum';
import {
  DatasetIndexScaleValues,
  DatasetSearchModeFilterValues,
  isSafeOpsPerfPathKey,
  SearchEngineMetricValues
} from '@fastgpt/global/common/opsPerf/constants';
import {
  DatasetEmbeddingDimsSchema,
  DatasetQueryExtensionDimsSchema,
  DatasetRerankDimsSchema,
  DatasetSearchDimsSchema
} from '@fastgpt/global/common/opsPerf/type';
import { nullishToDefault } from '../../parse';

/** 安全阶段/直方图/指标键校验：禁止点号、`$` 操作符与原型污染键。 */
export const SafePathKeySchema = z.string().refine(isSafeOpsPerfPathKey, {
  message: 'Ops perf path key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
});

/**
 * Zod v4 的 `z.record` / `z.object` 可能静默忽略 JSON 解析产生的自有 `__proto__` 属性；
 * 在预校验入口显式遍历自有属性名，阻断原型污染与路径注入键。
 */
export const hasSafeOwnKeys = (val: unknown): boolean => {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.getOwnPropertyNames(val).every(isSafeOpsPerfPathKey);
};

const hasFiniteNumericOwnProps = (val: unknown): boolean => {
  if (typeof val !== 'object' || val === null || Array.isArray(val)) return false;
  return Object.values(val).every((item) => typeof item !== 'number' || Number.isFinite(item));
};

type SafeParseable<TOut> = {
  safeParse: (
    input: unknown
  ) => { success: true; data: TOut } | { success: false; error: { issues: z.core.$ZodIssue[] } };
};

const withOwnKeyGuard = <TOut, TIn = TOut>(params: {
  schema: SafeParseable<TOut>;
  predicate: (val: unknown) => boolean;
  message: string;
}): z.ZodType<TOut, TIn> =>
  z.custom<TIn>(params.predicate, { message: params.message }).transform((val, ctx): TOut => {
    const parsed = params.schema.safeParse(val);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: issue.path,
          message: issue.message
        });
      }
      return z.NEVER;
    }
    return parsed.data;
  });

export const createSafePathRecordSchema = <TOut, TIn = TOut>(
  valueSchema: z.ZodType<TOut, TIn>
): z.ZodType<Record<string, TOut>, Record<string, TIn>> =>
  withOwnKeyGuard<Record<string, TOut>, Record<string, TIn>>({
    schema: z.record(SafePathKeySchema, valueSchema),
    predicate: hasSafeOwnKeys,
    message: 'Ops perf path key must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
  });

/**
 * 基于 `@fastgpt/global` 可选对象 Schema 的键集合派生严格写契约，并将所有成员替换为更严格的写 Schema：
 * - 键集合直接取自 `sourceSchema.shape`，避免 DAL 写边界重复维护阶段/字段清单导致跨层漂移；
 * - 保留自有键安全校验、未知键拒绝与成员严格写入校验。
 */
export const withStrictDerivedValues = <
  TShape extends z.ZodRawShape,
  TEntryOut,
  TEntryIn = TEntryOut
>(params: {
  sourceSchema: z.ZodObject<TShape>;
  entrySchema: z.ZodType<TEntryOut, TEntryIn>;
}): z.ZodType<
  Partial<Record<keyof TShape & string, TEntryOut>>,
  Partial<Record<keyof TShape & string, TEntryIn>>
> => {
  const entryOptionalSchema = params.entrySchema.optional();
  const allowedShape = params.sourceSchema.shape;
  const derivedShape: Record<string, typeof entryOptionalSchema> = {};
  for (const key of Object.keys(allowedShape)) {
    derivedShape[key] = entryOptionalSchema;
  }
  const strictSchema = z.object(derivedShape).strict();
  return withOwnKeyGuard<
    Partial<Record<keyof TShape & string, TEntryOut>>,
    Partial<Record<keyof TShape & string, TEntryIn>>
  >({
    schema: {
      safeParse: (input: unknown) => {
        const parsed = strictSchema.safeParse(input);
        if (!parsed.success) {
          return parsed;
        }
        const out: Partial<Record<keyof TShape & string, TEntryOut>> = {};
        for (const key of Object.keys(allowedShape)) {
          const entry = parsed.data[key];
          if (Object.hasOwn(parsed.data, key) && entry !== undefined) {
            Reflect.set(out, key, entry);
          }
        }
        return { success: true, data: out };
      }
    },
    predicate: hasSafeOwnKeys,
    message: 'Ops perf object keys must match /^[a-zA-Z0-9_]+$/ and exclude prototype keys'
  });
};

/** 将全局可选/明细对象 Schema 收紧为写契约：拒绝未知字段、危险键名与 `NaN`/`Infinity`。 */
export const withStrictSafeWriteObject = <TShape extends z.ZodRawShape>(
  schema: z.ZodObject<TShape>
): z.ZodType<z.output<z.ZodObject<TShape>>, z.input<z.ZodObject<TShape>>> =>
  withOwnKeyGuard<z.output<z.ZodObject<TShape>>, z.input<z.ZodObject<TShape>>>({
    schema: schema.strict(),
    predicate: (val) => hasSafeOwnKeys(val) && hasFiniteNumericOwnProps(val),
    message: 'Ops perf write object must contain only safe path keys and finite numeric values'
  });

export const EmptyObjectWriteSchema = withStrictSafeWriteObject(z.object({}));

export const nullishEmptyObject = <TSchema extends z.ZodObject<z.ZodRawShape>>(schema: TSchema) =>
  schema.nullish().transform((value): z.output<TSchema> => value ?? schema.parse({}));

const stripNullishOwnProps = (val: unknown): unknown => {
  if (val === undefined || val === null) {
    return {};
  }
  if (typeof val !== 'object' || Array.isArray(val)) {
    return val;
  }
  const cleaned: Partial<Record<string, unknown>> = {};
  for (const key of Object.keys(val)) {
    const prop = Reflect.get(val, key);
    if (prop !== null && prop !== undefined) {
      cleaned[key] = prop;
    }
  }
  return cleaned;
};

/**
 * 基于 `@fastgpt/global` 可选字段对象 Schema 派生宽容读契约：
 * - 外层 `null`/`undefined` 归一为 `{}`；
 * - 剥离历史文档中的 `null`/`undefined` 属性再交由全局 Schema 校验，避免字段重复定义与口径漂移。
 */
export const toNullishOptionalObjectReadSchema = <
  TShape extends z.ZodRawShape,
  TEntrySchema extends z.ZodTypeAny = z.ZodTypeAny
>(
  schema: z.ZodObject<TShape>,
  entryReadSchema?: TEntrySchema
) =>
  z.preprocess((val) => {
    const stripped = stripNullishOwnProps(val);
    if (
      entryReadSchema === undefined ||
      typeof stripped !== 'object' ||
      stripped === null ||
      Array.isArray(stripped)
    ) {
      return stripped;
    }
    const normalized: Partial<Record<string, unknown>> = {};
    for (const key of Object.keys(stripped)) {
      const rawEntry = Reflect.get(stripped, key);
      const parsedEntry = entryReadSchema.safeParse(rawEntry);
      normalized[key] = parsedEntry.success ? parsedEntry.data : rawEntry;
    }
    return normalized;
  }, schema);

export const EmptyObjectReadSchema = toNullishOptionalObjectReadSchema(z.object({}));

/* ==================== Shared Dims Read / Write Schemas ==================== */

export const DatasetSearchDimsReadSchema = nullishEmptyObject(
  z.object({
    searchMode: DatasetSearchDimsSchema.shape.searchMode,
    indexScale: DatasetSearchDimsSchema.shape.indexScale,
    usingReRank: nullishToDefault(z.boolean(), false),
    usingExtension: nullishToDefault(z.boolean(), false),
    searchEngine: DatasetSearchDimsSchema.shape.searchEngine
  })
);

export const DatasetEmbeddingDimsReadSchema = nullishEmptyObject(
  z.object({
    model: nullishToDefault(DatasetEmbeddingDimsSchema.shape.model, 'unknown')
  })
);

export const DatasetRerankDimsReadSchema = nullishEmptyObject(
  z.object({
    model: nullishToDefault(DatasetRerankDimsSchema.shape.model, 'unknown'),
    hasSynonym: nullishToDefault(DatasetRerankDimsSchema.shape.hasSynonym, false)
  })
);

export const DatasetQueryExtensionDimsReadSchema = nullishEmptyObject(
  z.object({
    model: nullishToDefault(DatasetQueryExtensionDimsSchema.shape.model, 'unknown')
  })
);

export const DatasetSearchDimsWriteSchema = withStrictSafeWriteObject(
  z.object({
    searchMode: strictEnum(DatasetSearchModeFilterValues, {
      reason: 'DAL 性能指标写入契约严进校验检索模式维度'
    }),
    indexScale: strictEnum(DatasetIndexScaleValues, {
      reason: 'DAL 性能指标写入契约严进校验索引规模分桶维度'
    }),
    usingReRank: z.boolean(),
    usingExtension: z.boolean(),
    searchEngine: strictEnum(SearchEngineMetricValues, {
      reason: 'DAL 性能指标写入契约严进校验检索引擎维度'
    })
  })
);

export const DatasetEmbeddingDimsWriteSchema = withStrictSafeWriteObject(
  DatasetEmbeddingDimsSchema
);
export const DatasetRerankDimsWriteSchema = withStrictSafeWriteObject(DatasetRerankDimsSchema);
export const DatasetQueryExtensionDimsWriteSchema = withStrictSafeWriteObject(
  DatasetQueryExtensionDimsSchema
);
