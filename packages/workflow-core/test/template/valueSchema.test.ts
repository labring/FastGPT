import { getAutomationMeta } from '@fastgpt/global/core/workflow/template/automationMeta';
import { getNodeInputValueSchema, valueMatchesSchema } from '../../src/template/valueSchema';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeInputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { describe, expect, it } from 'vitest';

describe('getNodeInputValueSchema', () => {
  const input: FlowNodeInputItemType = {
    key: NodeInputKeyEnum.systemInputConfig,
    label: '',
    renderTypeList: [FlowNodeInputTypeEnum.hidden],
    inputList: [
      { key: 'appId', label: 'App ID', inputType: 'input', required: true },
      { key: 'appSecret', label: 'App secret', inputType: 'secret', required: true },
      { key: 'limit', label: 'Limit', inputType: 'numberInput' },
      { key: 'enabled', label: 'Enabled', inputType: 'switch' },
      { key: 'region', label: 'Region', inputType: 'select', list: [{ label: 'US', value: 'us' }] },
      { key: 'custom', label: 'Custom', inputType: 'select' }
    ]
  };

  it.each([
    { type: 'system' },
    { type: 'manual', value: {}, unconfigured: true },
    { type: 'manual', value: {} },
    { type: 'manual', value: { appId: { value: 'demo-app' } } },
    { type: 'manual', value: { appSecret: { value: '', secret: 'existing-ciphertext' } } },
    { type: 'manual', value: { appSecret: { value: 'demo-secret', secret: '' } } },
    { type: 'manual', value: { limit: { value: 0 }, enabled: { value: false } } },
    {
      type: 'manual',
      value: { appId: { ref: ['node', 'output'] }, limit: { ref: [['node', 'output']] } }
    },
    { type: 'manual', value: { region: { value: 'us' }, custom: { value: 'custom' } } },
    {
      type: 'manual',
      value: { limit: { value: '' }, enabled: { value: '' }, region: { value: '' } }
    }
  ])('accepts canvas authorization values, including pending fields: %j', (value) => {
    expect(valueMatchesSchema(value, getNodeInputValueSchema({ input })!)).toBe(true);
  });

  it('accepts team secretId shape and rejects empty or malformed team shapes', () => {
    const schema = getNodeInputValueSchema({ input })!;
    expect(valueMatchesSchema({ type: 'team', secretId: '68ad85a7463006c963799a10' }, schema)).toBe(
      true
    );
    expect(valueMatchesSchema({ type: 'team', secretId: '' }, schema)).toBe(false);
    expect(
      valueMatchesSchema({ type: 'team', secretId: '68ad85a7463006c963799a10', value: {} }, schema)
    ).toBe(false);
  });

  it.each([
    { type: 'team' },
    { type: 'manual', value: {}, unconfigured: false },
    { type: 'unconfigured' },
    { type: 'unconfigured', secretId: '68ad85a7463006c963799a10' },
    {
      type: 'system',
      value: Object.fromEntries(input.inputList!.map(({ key }) => [key, { secret: '', value: '' }]))
    },
    { type: 'system', value: { appSecret: { value: 'would-be-discarded' } } },
    { type: 'system', value: { appSecret: { secret: 'would-be-discarded' } } },
    { type: 'system', value: { unknownKey: { secret: '', value: '' } } },
    { type: 'manual' },
    { type: 'manual', value: { appSecret: 'not-a-secret-wrapper' } },
    { type: 'manual', value: { appSecret: { secret: 42 } } },
    { type: 'manual', value: { appId: { ref: [] } } },
    { type: 'manual', value: { appId: { ref: ['node'] } } },
    { type: 'manual', value: { appId: { ref: ['node', ''] } } },
    { type: 'manual', value: { appId: { ref: ['node', 'output'], value: 'mixed' } } },
    { type: 'manual', value: { appId: { ref: ['node', 'output'], secret: 'mixed' } } },
    { type: 'manual', value: { unknownKey: { value: 'unknown-field' } } },
    { type: 'manual', value: { limit: { value: 'not-a-number' } } },
    { type: 'manual', value: { enabled: { value: 'not-a-boolean' } } },
    { type: 'manual', value: { region: { value: 'unknown-region' } } }
  ])('rejects shapes the authorization runtime cannot consume: %j', (value) => {
    expect(valueMatchesSchema(value, getNodeInputValueSchema({ input })!)).toBe(false);
  });

  it('preserves explicit schemas and leaves unrelated inputs unchanged', () => {
    const customJsonSchema = { type: 'object' };
    expect(getNodeInputValueSchema({ input: { ...input, customJsonSchema } })).toBe(
      customJsonSchema
    );
    const valueSchema = { const: 'explicit-contract' };
    expect(
      getNodeInputValueSchema({
        input: { ...input, customJsonSchema },
        automationMeta: { valueSchema }
      })
    ).toBe(valueSchema);
    expect(getNodeInputValueSchema({ input: { ...input, key: 'ordinary' } })).toBeUndefined();
  });
});

describe('valueMatchesSchema', () => {
  it('matches object constants and enum entries regardless of key order', () => {
    const expected = { name: 'tool', options: { enabled: true, limit: 1 } };
    const reordered = { options: { limit: 1, enabled: true }, name: 'tool' };

    expect(valueMatchesSchema(reordered, { const: expected })).toBe(true);
    expect(valueMatchesSchema(reordered, { enum: [expected] })).toBe(true);
    expect(valueMatchesSchema({ ...reordered, extra: true }, { const: expected })).toBe(false);
  });

  it('treats reordered objects as duplicates but preserves array order', () => {
    const schema = { type: 'array', uniqueItems: true };
    expect(
      valueMatchesSchema(
        [
          { a: 1, b: 2 },
          { b: 2, a: 1 }
        ],
        schema
      )
    ).toBe(false);
    expect(
      valueMatchesSchema(
        [
          { a: 1, b: 2 },
          { b: 3, a: 1 }
        ],
        schema
      )
    ).toBe(true);
    expect(
      valueMatchesSchema(
        [
          [1, 2],
          [2, 1]
        ],
        schema
      )
    ).toBe(true);
  });

  it('honors boolean schema branches and properties in tool input contracts', () => {
    expect(valueMatchesSchema('anything', true)).toBe(true);
    expect(valueMatchesSchema('anything', false)).toBe(false);
    const schema = {
      oneOf: [
        false,
        { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
      ]
    };
    expect(valueMatchesSchema({ name: 'Alice' }, schema)).toBe(true);
    expect(valueMatchesSchema({}, schema)).toBe(false);
    expect(
      valueMatchesSchema({ name: 'Alice' }, { type: 'object', properties: { name: false } })
    ).toBe(false);
  });

  it.each([true, false])(
    'treats legacy boolean required as an input flag, not an object-key list: %s',
    (required) => {
      expect(
        valueMatchesSchema(
          { name: 'Alice' },
          {
            type: 'object',
            required,
            properties: { name: { type: 'string' } }
          }
        )
      ).toBe(true);
      expect(
        valueMatchesSchema(
          { name: 1 },
          {
            type: 'object',
            required,
            properties: { name: { type: 'string' } }
          }
        )
      ).toBe(false);
    }
  );

  it('recognizes pattern properties before applying additional-property constraints', () => {
    const schema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      patternProperties: { '^value_': { type: 'number' }, _count$: { minimum: 0 } },
      additionalProperties: false
    };
    expect(valueMatchesSchema({ name: 'Alice', value_count: 1 }, schema)).toBe(true);
    expect(valueMatchesSchema({ value_count: -1 }, schema)).toBe(false);
    expect(valueMatchesSchema({ value_count: 'one' }, schema)).toBe(false);
    expect(valueMatchesSchema({ unknown: 1 }, schema)).toBe(false);
    expect(
      valueMatchesSchema(
        { name: 'Alice' },
        { ...schema, patternProperties: { '^name$': { minLength: 10 } } }
      )
    ).toBe(false);
    const additionalSchema = {
      type: 'object',
      patternProperties: { '^label_': { type: 'string' } },
      additionalProperties: { type: 'number' }
    };
    expect(valueMatchesSchema({ label_name: 'Alice', count: 0 }, additionalSchema)).toBe(true);
    expect(valueMatchesSchema({ label_name: 'Alice', count: 'zero' }, additionalSchema)).toBe(
      false
    );
  });

  it('validates nested objects, arrays and scalar constraints', () => {
    const schema = {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      uniqueItems: true,
      items: {
        type: 'object',
        required: ['key', 'score'],
        additionalProperties: false,
        properties: {
          key: { type: 'string', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' },
          score: { type: 'number', minimum: 0, maximum: 1 }
        }
      }
    };

    expect(valueMatchesSchema([{ key: 'ok', score: 0.5 }], schema)).toBe(true);
    expect(valueMatchesSchema([], schema)).toBe(false);
    expect(valueMatchesSchema([{ key: 'A', score: 2 }], schema)).toBe(false);
    expect(valueMatchesSchema([{ key: 'ok', score: 0.5, extra: true }], schema)).toBe(false);
    expect(
      valueMatchesSchema(
        [
          { key: 'ok', score: 0.5 },
          { key: 'ok', score: 0.5 }
        ],
        schema
      )
    ).toBe(false);
  });

  it('validates unions, constants, tuples and additional property schemas', () => {
    expect(valueMatchesSchema('x', { anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe(true);
    expect(valueMatchesSchema(true, { oneOf: [{ type: 'boolean' }, { const: true }] })).toBe(false);
    expect(valueMatchesSchema(2, { allOf: [{ type: 'integer' }, { minimum: 1 }] })).toBe(true);
    expect(valueMatchesSchema('blocked', { not: { const: 'blocked' } })).toBe(false);
    expect(
      valueMatchesSchema(['node', 'output'], {
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'string' }],
        items: false
      })
    ).toBe(true);
    expect(
      valueMatchesSchema(['node', 'output', 'extra'], {
        type: 'array',
        prefixItems: [{ type: 'string' }, { type: 'string' }],
        items: false
      })
    ).toBe(false);
    expect(
      valueMatchesSchema(
        { known: 'x', extra: 1 },
        {
          type: 'object',
          properties: { known: { type: 'string' } },
          additionalProperties: { type: 'integer' }
        }
      )
    ).toBe(true);
  });

  it('validates the complete branching, form and variable-update contracts', () => {
    const getInputSchema = (templateId: string, inputKey: string) =>
      getAutomationMeta(`builtin:${templateId}`)?.inputs?.[inputKey]?.valueSchema as Record<
        string,
        unknown
      >;

    const ifElseSchema = getInputSchema('if-else', 'ifElseList');
    expect(
      valueMatchesSchema(
        [
          {
            branchId: 'matched',
            condition: 'AND',
            list: [
              {
                variable: ['start', 'userChatInput'],
                condition: 'equalTo',
                value: ['', 'hello'],
                valueType: 'input'
              }
            ]
          }
        ],
        ifElseSchema
      )
    ).toBe(true);
    expect(
      valueMatchesSchema([{ condition: 'XOR', list: [{ condition: 'unknown' }] }], ifElseSchema)
    ).toBe(false);

    const formSchema = getInputSchema('form-input', 'userInputForms');
    expect(
      valueMatchesSchema(
        [
          {
            type: 'input',
            key: 'name',
            label: 'Name',
            value: '',
            valueType: 'string',
            required: true
          }
        ],
        formSchema
      )
    ).toBe(true);
    expect(valueMatchesSchema([{ key: 'name' }], formSchema)).toBe(false);

    const updateSchema = getInputSchema('variable-update', 'updateList');
    expect(
      valueMatchesSchema(
        [
          {
            variable: ['globalVariable', 'answer'],
            value: ['', 'done'],
            valueType: 'string',
            renderType: 'input'
          }
        ],
        updateSchema
      )
    ).toBe(true);
    expect(valueMatchesSchema([{ renderType: 'textarea' }], updateSchema)).toBe(false);
  });
});
