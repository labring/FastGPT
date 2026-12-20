import { describe, expect, it } from 'vitest';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import { SystemToolSystemSecretStatusEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import {
  getSystemToolSecretStatusDisplay,
  stripUnsetOptionalToolInputs
} from '@fastgpt/global/core/app/tool/systemTool/utils';
import {
  JSONSchemaInputTypeSchema,
  type JSONSchemaInputType
} from '@fastgpt/global/core/app/jsonschema';

describe('stripUnsetOptionalToolInputs', () => {
  it('passes input through unchanged when inputSchema or properties is missing', () => {
    const input = { count: null, text: '', flag: undefined };

    expect(stripUnsetOptionalToolInputs({ input })).toEqual(input);
    expect(
      stripUnsetOptionalToolInputs({
        input,
        inputSchema: { type: 'object' }
      })
    ).toEqual(input);
  });

  it('keeps null and empty string on required fields', () => {
    const inputSchema: JSONSchemaInputType = {
      type: 'object',
      properties: {
        requiredText: { type: 'string' },
        requiredNumber: { type: 'number' }
      },
      required: ['requiredText', 'requiredNumber']
    };

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          requiredText: null,
          requiredNumber: ''
        },
        inputSchema
      })
    ).toEqual({
      requiredText: null,
      requiredNumber: ''
    });
  });

  it('drops null and undefined on optional non-nullable fields while keeping 0 and false', () => {
    const inputSchema: JSONSchemaInputType = {
      type: 'object',
      properties: {
        count: { type: 'number' },
        zeroCount: { type: 'number' },
        enabled: { type: 'boolean' },
        disabled: { type: 'boolean' },
        text: { type: 'string' },
        omitMe: { type: 'string' }
      }
    };

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          count: null,
          zeroCount: 0,
          enabled: null,
          disabled: false,
          text: null,
          omitMe: undefined
        },
        inputSchema
      })
    ).toEqual({
      zeroCount: 0,
      disabled: false
    });
  });

  it('drops empty string only when declared type does not allow string', () => {
    const inputSchema: JSONSchemaInputType = {
      type: 'object',
      properties: {
        optionalText: { type: 'string' },
        optionalNumber: { type: 'number' },
        optionalInt: { type: 'integer' },
        optionalBool: { type: 'boolean' },
        optionalObj: { type: 'object' },
        optionalArr: { type: 'array' },
        nullableNumber: { type: ['number', 'null'] },
        nullableText: { type: ['string', 'null'] },
        unionNumber: { anyOf: [{ type: 'number' }, { type: 'null' }] },
        unionMixed: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        untyped: {}
      }
    };

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          optionalText: '',
          optionalNumber: '',
          optionalInt: '',
          optionalBool: '',
          optionalObj: '',
          optionalArr: '',
          nullableNumber: '',
          nullableText: '',
          unionNumber: '',
          unionMixed: '',
          untyped: ''
        },
        inputSchema
      })
    ).toEqual({
      optionalText: '',
      nullableText: '',
      unionMixed: '',
      untyped: ''
    });
  });

  it('keeps null when schema explicitly allows null', () => {
    const inputSchema: JSONSchemaInputType = {
      type: 'object',
      properties: {
        typeArray: { type: ['number', 'null'] },
        anyOfNull: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        oneOfNull: { oneOf: [{ type: 'object' }, { type: 'null' }] },
        nullableFlag: { type: 'object', nullable: true },
        constNull: { const: null },
        enumNull: { enum: ['auto', null] }
      }
    };

    const input = {
      typeArray: null,
      anyOfNull: null,
      oneOfNull: null,
      nullableFlag: null,
      constNull: null,
      enumNull: null
    };

    expect(stripUnsetOptionalToolInputs({ input, inputSchema })).toEqual(input);
  });

  it('keeps null for allOf with annotation branch, $ref to nullable definitions/$defs, untyped properties, and unresolvable $ref', () => {
    const draft7Schema = JSONSchemaInputTypeSchema.parse({
      $id: 'https://fastgpt.example.com/tool-draft7.json',
      type: 'object',
      definitions: {
        nullableSetting: { type: ['object', 'null'] },
        strictNumber: { type: 'number' }
      },
      properties: {
        allOfAnnotatedNullable: {
          allOf: [{ type: ['object', 'null'] }, { description: 'Override setting' }]
        },
        allOfStrictObject: {
          allOf: [{ type: ['object', 'null'] }, { type: 'object' }]
        },
        refNullable: { $ref: '#/definitions/nullableSetting' },
        refStrictNumber: { $ref: '#/definitions/strictNumber' },
        unresolvableRef: { $ref: '#/definitions/missing' },
        untypedEmpty: {},
        untypedAnnotated: { description: 'Any value' }
      }
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          allOfAnnotatedNullable: null,
          allOfStrictObject: null,
          refNullable: null,
          refStrictNumber: null,
          unresolvableRef: null,
          untypedEmpty: null,
          untypedAnnotated: null
        },
        inputSchema: draft7Schema
      })
    ).toEqual({
      allOfAnnotatedNullable: null,
      refNullable: null,
      unresolvableRef: null,
      untypedEmpty: null,
      untypedAnnotated: null
    });

    const draft2020Schema = JSONSchemaInputTypeSchema.parse({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      $defs: {
        nullableSetting: { anyOf: [{ type: 'object' }, { type: 'null' }] },
        strictString: { type: 'string' }
      },
      properties: {
        refNullable: { $ref: '#/$defs/nullableSetting' },
        refStrictString: { $ref: '#/$defs/strictString' }
      }
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          refNullable: null,
          refStrictString: null
        },
        inputSchema: draft2020Schema
      })
    ).toEqual({
      refNullable: null
    });
  });

  it('resolves sibling property and $defs/definitions $ref consistently for both null and empty string', () => {
    const siblingRefSchema = JSONSchemaInputTypeSchema.parse({
      type: 'object',
      required: ['priority'],
      properties: {
        priority: { type: 'number' },
        fallbackPriority: { $ref: '#/properties/priority' },
        legacyRequiredOther: { type: 'string', required: true },
        label: { type: 'string', minLength: 1 },
        fallbackLabel: { $ref: '#/properties/label' }
      }
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          priority: 1,
          fallbackPriority: null,
          fallbackLabel: ''
        },
        inputSchema: siblingRefSchema
      })
    ).toEqual({
      priority: 1,
      fallbackLabel: ''
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          priority: 1,
          fallbackPriority: '',
          fallbackLabel: null
        },
        inputSchema: siblingRefSchema
      })
    ).toEqual({
      priority: 1
    });

    const defsRefSchema = JSONSchemaInputTypeSchema.parse({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      $defs: {
        limit: { type: 'number' },
        nonEmptyText: { type: 'string', minLength: 1 },
        statusEnum: { enum: ['active', 'paused'] },
        cyclic: { $ref: '#/$defs/cyclic' }
      },
      properties: {
        limit: { $ref: '#/$defs/limit' },
        nullableLimit: { anyOf: [{ $ref: '#/$defs/limit' }, { type: 'null' }] },
        title: { $ref: '#/$defs/nonEmptyText' },
        status: { $ref: '#/$defs/statusEnum' },
        cyclicField: { $ref: '#/$defs/cyclic' },
        missingRef: { $ref: '#/$defs/missing' }
      }
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          limit: '',
          nullableLimit: '',
          title: '',
          status: '',
          cyclicField: '',
          missingRef: ''
        },
        inputSchema: defsRefSchema
      })
    ).toEqual({
      title: '',
      status: '',
      cyclicField: '',
      missingRef: ''
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          limit: null,
          nullableLimit: null,
          title: null
        },
        inputSchema: defsRefSchema
      })
    ).toEqual({
      nullableLimit: null
    });
  });

  it('ignores root-level $ref object constraints when checking whether an optional property accepts null', () => {
    const rootRefSchema = JSONSchemaInputTypeSchema.parse({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $ref: '#/$defs/common',
      $defs: {
        common: {
          type: 'object',
          required: ['action']
        }
      },
      type: 'object',
      properties: {
        action: { type: 'string' },
        setting: { type: ['string', 'null'] },
        count: { type: 'number' }
      }
    });

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          action: 'send',
          setting: null,
          count: null
        },
        inputSchema: rootRefSchema
      })
    ).toEqual({
      action: 'send',
      setting: null
    });
  });

  it('does not touch unknown keys outside schema properties', () => {
    const inputSchema: JSONSchemaInputType = {
      type: 'object',
      properties: {
        known: { type: 'number' }
      }
    };

    expect(
      stripUnsetOptionalToolInputs({
        input: {
          known: null,
          unknown: null
        },
        inputSchema
      })
    ).toEqual({
      unknown: null
    });
  });
});

describe('getSystemToolSecretStatusDisplay', () => {
  it('maps known statuses and renders unknown explicitly instead of mislabeling as not configured', () => {
    expect(getSystemToolSecretStatusDisplay(SystemToolSystemSecretStatusEnum.none)).toEqual({});
    expect(getSystemToolSecretStatusDisplay(SystemToolSystemSecretStatusEnum.configured)).toEqual({
      labelKey: 'app:toolkit_system_key_configured',
      color: 'green.600'
    });
    expect(getSystemToolSecretStatusDisplay(SystemToolSystemSecretStatusEnum.unconfigured)).toEqual(
      {
        labelKey: 'app:toolkit_system_key_not_configured',
        color: 'myGray.500'
      }
    );
    expect(getSystemToolSecretStatusDisplay(UNKNOWN_ENUM_VALUE)).toEqual({
      labelKey: 'common:UnKnow',
      color: 'myGray.500'
    });
  });
});
