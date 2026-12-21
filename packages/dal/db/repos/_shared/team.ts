import z from 'zod';

/** 企微席位等正整数增量参数校验 Schema（Mongo 与 OceanBase 双端复用）。 */
export const PositiveIntDeltaSchema = z.number().int().positive();

/** 企微待生效席位释放等非负整数增量参数校验 Schema（Mongo 与 OceanBase 双端复用）。 */
export const NonNegativeIntDeltaSchema = z.number().int().nonnegative();
