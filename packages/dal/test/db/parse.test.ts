import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { createEntityId, EntityIdSchema } from '@fastgpt/global/common/string/entityId';
import { optionalNullToUndefined } from '@fastgpt/global/common/zod';
import { DbRecordCorruptedError } from '@fastgpt/dal/db/errors';
import {
  NullableDisplayStringSchema,
  OptionalDisplayStringSchema,
  OptionalEntityIdSchema,
  PersistedBinarySchema,
  PersistedDateSchema,
  clampQueryLimit,
  clampQueryOffset,
  nullishToDefault,
  omitUndefinedFields,
  parseRepoRow,
  parseRepoRows
} from '@fastgpt/dal/db/parse';

const SampleReadSchema = z.object({
  _id: EntityIdSchema,
  name: z.string().min(1),
  ancestorIds: optionalNullToUndefined(z.array(EntityIdSchema)),
  publishedVersionId: optionalNullToUndefined(EntityIdSchema)
});

describe('@fastgpt/dal/db row parsers', () => {
  it('normalizes nested BSON ObjectId values, strips __v, and aligns PG null with Mongo undefined', () => {
    const id = createEntityId();
    const ancestorId = createEntityId();

    const mongoDoc = {
      _id: { toString: () => id },
      name: 'Agent A',
      ancestorIds: [{ toString: () => ancestorId }],
      __v: 3
    };
    const pgRow = {
      _id: id,
      name: 'Agent A',
      ancestorIds: [ancestorId],
      publishedVersionId: null
    };

    const parsedMongo = parseRepoRow({ table: 'apps', schema: SampleReadSchema, row: mongoDoc });
    const parsedPg = parseRepoRow({ table: 'apps', schema: SampleReadSchema, row: pgRow });

    expect(parsedMongo).toEqual(parsedPg);
    expect(parsedMongo).toEqual({
      _id: id,
      name: 'Agent A',
      ancestorIds: [ancestorId],
      publishedVersionId: undefined
    });
    expect('__v' in parsedMongo).toBe(false);
  });

  it('fails fast with DbRecordCorruptedError when a single row fails validation', () => {
    const logger = { error: vi.fn() };
    const badId = createEntityId();

    expect(() =>
      parseRepoRow({
        table: 'apps',
        schema: SampleReadSchema,
        row: { _id: badId, name: '' },
        logger
      })
    ).toThrow(DbRecordCorruptedError);

    expect(logger.error).toHaveBeenCalledWith(
      'Repository single row failed schema validation',
      expect.objectContaining({
        table: 'apps',
        recordId: badId
      })
    );
  });

  it('isolates and skips corrupted legacy rows in parseRepoRows (Warn & Skip) while returning valid rows', () => {
    const logger = { error: vi.fn() };
    const validId1 = createEntityId();
    const corruptedId = createEntityId();
    const validId2 = createEntityId();

    const rows = [
      { _id: validId1, name: 'Valid 1' },
      { _id: corruptedId, name: '' }, // Legacy corrupted row
      { _id: validId2, name: 'Valid 2' }
    ];

    const result = parseRepoRows({
      table: 'apps',
      schema: SampleReadSchema,
      rows,
      logger
    });

    expect(result).toHaveLength(2);
    expect(result.map((item) => item._id)).toEqual([validId1, validId2]);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Repository row failed schema validation, skipping corrupted record',
      expect.objectContaining({
        table: 'apps',
        recordId: corruptedId
      })
    );
  });

  it('validates PersistedDateSchema strictly as valid Date instances without coercing primitives', () => {
    const validDate = new Date('2026-11-30T10:00:00.000Z');
    expect(PersistedDateSchema.parse(validDate)).toEqual(validDate);

    for (const invalidValue of [
      null,
      undefined,
      '',
      '   ',
      '2026-11-30T10:00:00.000Z',
      'not-a-date',
      0,
      1700000000000,
      false,
      true,
      Number.NaN,
      new Date(Number.NaN)
    ]) {
      expect(PersistedDateSchema.safeParse(invalidValue).success).toBe(false);
    }
  });

  it('normalizes PersistedBinarySchema payloads to exact-slice Buffer instances and rejects non-binary values', () => {
    const rawBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const parsedBuffer = PersistedBinarySchema.parse(rawBuffer);
    expect(parsedBuffer).toBe(rawBuffer);
    expect(Object.getPrototypeOf(parsedBuffer)).toBe(Buffer.prototype);

    const slab = new Uint8Array([0x00, 0xff, 0xd8, 0xff, 0x99]);
    const sliced = slab.subarray(1, 4);
    const parsedSlice = PersistedBinarySchema.parse(sliced);
    expect(Buffer.isBuffer(parsedSlice)).toBe(true);
    expect(Object.getPrototypeOf(parsedSlice)).toBe(Buffer.prototype);
    expect(parsedSlice.equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
    expect(parsedSlice.byteLength).toBe(3);

    for (const invalidValue of [
      null,
      undefined,
      'binary',
      123,
      {},
      [1, 2, 3],
      new ArrayBuffer(4)
    ]) {
      expect(PersistedBinarySchema.safeParse(invalidValue).success).toBe(false);
    }
  });

  it('normalizes nullish defaults and safely clamps query limits and offsets', () => {
    const schema = z.object({
      retries: nullishToDefault(z.number().int(), 3),
      tags: nullishToDefault(z.array(z.string()), () => [])
    });
    expect(schema.parse({ retries: null, tags: undefined })).toEqual({ retries: 3, tags: [] });
    expect(schema.parse({ retries: undefined, tags: null })).toEqual({ retries: 3, tags: [] });
    expect(schema.parse({ retries: 5, tags: ['a'] })).toEqual({ retries: 5, tags: ['a'] });
    // 工厂默认值避免多次解析共享可变引用
    const first = schema.parse({});
    const second = schema.parse({});
    first.tags.push('mutated');
    expect(second.tags).toEqual([]);

    expect(clampQueryLimit(undefined, { defaultLimit: 50, maxLimit: 500 })).toBe(50);
    expect(clampQueryLimit(-10, { defaultLimit: 50, maxLimit: 500, minLimit: 0 })).toBe(0);
    expect(clampQueryLimit(0, { defaultLimit: 50, maxLimit: 500, minLimit: 1 })).toBe(1);
    expect(clampQueryLimit(9999, { defaultLimit: 50, maxLimit: 500 })).toBe(500);
    expect(clampQueryLimit(Number.NaN, { defaultLimit: 50, maxLimit: 500 })).toBe(50);
    expect(clampQueryLimit(12.9, { defaultLimit: 50, maxLimit: 500 })).toBe(12);

    expect(clampQueryOffset(undefined)).toBe(0);
    expect(clampQueryOffset(-5)).toBe(0);
    expect(clampQueryOffset(Number.NaN)).toBe(0);
    expect(clampQueryOffset(14.7)).toBe(14);
    expect(clampQueryOffset(1e20)).toBe(Number.MAX_SAFE_INTEGER);
    expect(clampQueryOffset(Number.MAX_SAFE_INTEGER + 100)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('omits undefined keys in omitUndefinedFields while preserving explicit null and falsy values', () => {
    const cleaned = omitUndefinedFields({
      keptNull: null,
      keptZero: 0,
      keptFalse: false,
      keptEmpty: '',
      keptValue: 'ok',
      dropped: undefined
    });

    expect(cleaned).toEqual({
      keptNull: null,
      keptZero: 0,
      keptFalse: false,
      keptEmpty: '',
      keptValue: 'ok'
    });
    expect(Object.hasOwn(cleaned, 'keptNull')).toBe(true);
    expect(Object.hasOwn(cleaned, 'dropped')).toBe(false);
  });

  it('normalizes optional/nullable display strings and optional entity IDs with legacy tolerance', () => {
    expect(OptionalDisplayStringSchema.parse('alpha')).toBe('alpha');
    expect(OptionalDisplayStringSchema.parse('')).toBe('');
    expect(OptionalDisplayStringSchema.parse(null)).toBeUndefined();
    expect(OptionalDisplayStringSchema.parse(undefined)).toBeUndefined();
    expect(OptionalDisplayStringSchema.parse(12345)).toBeUndefined();

    expect(NullableDisplayStringSchema.parse('notify@example.com')).toBe('notify@example.com');
    expect(NullableDisplayStringSchema.parse(null)).toBeNull();
    expect(NullableDisplayStringSchema.parse(undefined)).toBeUndefined();
    expect(NullableDisplayStringSchema.parse({ bad: true })).toBeUndefined();

    const validId = createEntityId().toUpperCase();
    expect(OptionalEntityIdSchema.parse(validId)).toBe(validId.toLowerCase());
    expect(OptionalEntityIdSchema.parse('invalid-id')).toBeUndefined();
    expect(OptionalEntityIdSchema.parse(null)).toBeUndefined();
    expect(OptionalEntityIdSchema.parse(undefined)).toBeUndefined();
  });
});
