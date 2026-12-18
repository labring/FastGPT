import { describe, expect, it } from 'vitest';
import {
  ToolParamJsonSchemaSchema,
  parseToolParamJsonSchema
} from '@fastgpt/global/core/app/jsonschema';

describe('ToolParamJsonSchemaSchema strict primitive type boundary', () => {
  it.each(['string', 'number', 'integer', 'boolean', 'object', 'null'] as const)(
    'accepts standard JSON Schema primitive type %s',
    (type) => {
      const parsed = parseToolParamJsonSchema(
        JSON.stringify({ type, description: `Field of type ${type}` })
      );
      expect(parsed.schema.type).toBe(type);
    }
  );

  it('accepts array with valid nested items and rejects unknown primitive types', () => {
    const parsed = parseToolParamJsonSchema(
      JSON.stringify({
        type: 'array',
        description: 'List of strings',
        items: { type: 'string' }
      })
    );
    expect(parsed.schema.type).toBe('array');

    for (const invalidType of ['bigint', 'unknown', '']) {
      const topLevel = ToolParamJsonSchemaSchema.safeParse({
        type: invalidType,
        description: 'Invalid type'
      });
      expect(topLevel.success).toBe(false);
      if (!topLevel.success) {
        expect(topLevel.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: ['type']
            })
          ])
        );
      }

      expect(() =>
        parseToolParamJsonSchema(JSON.stringify({ type: invalidType, description: 'Invalid type' }))
      ).toThrow(
        expect.objectContaining({
          issues: expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: ['type']
            })
          ])
        })
      );

      expect(() =>
        parseToolParamJsonSchema(
          JSON.stringify({
            type: 'array',
            description: 'Invalid item type',
            items: { type: invalidType }
          })
        )
      ).toThrow(
        expect.objectContaining({
          issues: expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: ['items', 'type']
            })
          ])
        })
      );
    }
  });
});
