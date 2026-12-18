import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { VariableItemTypeSchema } from '@fastgpt/global/core/app/variable/type';
import {
  normalizeAndParseVariableList,
  normalizeVariableValueType
} from '@fastgpt/global/core/app/variable/utils';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';

describe('normalizeVariableValueType', () => {
  it.each([
    [VariableInputEnum.input, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.textarea, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.password, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.numberInput, WorkflowIOValueTypeEnum.number],
    [VariableInputEnum.select, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.multipleSelect, WorkflowIOValueTypeEnum.arrayString],
    [VariableInputEnum.switch, WorkflowIOValueTypeEnum.boolean],
    [VariableInputEnum.timePointSelect, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.timeRangeSelect, WorkflowIOValueTypeEnum.arrayString],
    [VariableInputEnum.llmSelect, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.file, WorkflowIOValueTypeEnum.arrayString],
    [VariableInputEnum.custom, WorkflowIOValueTypeEnum.string],
    [VariableInputEnum.internal, WorkflowIOValueTypeEnum.string]
  ])('maps empty %s valueType to %s', (type, expected) => {
    expect(normalizeVariableValueType({ type, valueType: undefined })).toBe(expected);
    expect(normalizeVariableValueType({ type, valueType: null })).toBe(expected);
    expect(normalizeVariableValueType({ type, valueType: '' })).toBe(expected);
  });

  it('keeps an existing valid valueType', () => {
    expect(
      normalizeVariableValueType({
        type: VariableInputEnum.input,
        valueType: WorkflowIOValueTypeEnum.object
      })
    ).toBe(WorkflowIOValueTypeEnum.object);
  });

  it.each([
    { type: VariableInputEnum.datasetSelect, valueType: undefined },
    { type: 'removed-input-type', valueType: null },
    { type: VariableInputEnum.input, valueType: 'removed-value-type' }
  ])('falls back to any when the value type cannot be resolved', (input) => {
    expect(normalizeVariableValueType(input)).toBe(WorkflowIOValueTypeEnum.any);
  });
});

describe('normalizeAndParseVariableList', () => {
  it('returns variables with required normalized valueType values', () => {
    const result = normalizeAndParseVariableList([
      {
        key: 'query',
        label: 'Query',
        description: '',
        type: VariableInputEnum.textarea,
        valueType: null
      },
      {
        key: 'count',
        label: 'Count',
        description: '',
        type: VariableInputEnum.numberInput
      }
    ]);

    expect(result.map((item) => item.valueType)).toEqual([
      WorkflowIOValueTypeEnum.string,
      WorkflowIOValueTypeEnum.number
    ]);
  });

  it('rejects data that cannot be safely repaired', () => {
    expect(() =>
      normalizeAndParseVariableList([
        {
          key: 'query',
          type: VariableInputEnum.input
        }
      ])
    ).toThrow();
    expect(() => normalizeAndParseVariableList({})).toThrow();
  });

  it('strictly rejects unknown variable input types without silently downgrading them', () => {
    for (const invalidType of ['future_secret', UNKNOWN_ENUM_VALUE, '']) {
      const candidate = {
        key: 'secret_token',
        label: 'Secret Token',
        description: '',
        type: invalidType,
        valueType: WorkflowIOValueTypeEnum.string
      };
      const parsed = VariableItemTypeSchema.safeParse(candidate);
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: ['type']
            })
          ])
        );
      }

      try {
        normalizeAndParseVariableList([candidate]);
        expect.unreachable('should reject invalid variable type');
      } catch (error) {
        expect(error).toBeInstanceOf(ZodError);
        expect((error as ZodError).issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              code: 'invalid_value',
              path: [0, 'type']
            })
          ])
        );
      }
    }
  });
});
