import { describe, expect, it } from 'vitest';
import { createSchema } from 'zod-openapi';
import { openApiDocumentOptions } from '../../../openapi/generation';
import { FlowNodeInputTypeEnum } from '../../../core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '../../../core/workflow/constants';
import { normalizeUserInputFormItem } from '../../../core/workflow/template/system/interactive/constants';
import {
  ClientInteractiveCardSchema,
  FormInputConfigItemSchema,
  PaymentPauseInteractiveSchema,
  PersistedInteractiveCardSchema,
  PersistedInteractiveCardWriteSchema,
  UserInputFormItemSchema,
  UserInputInteractiveSchema,
  UserSelectInteractiveSchema
} from '../../../core/workflow/template/system/interactive/type';

describe('UserInputFormItemSchema & FormInputConfigItemSchema', () => {
  it('preserves file upload method configuration and strips editor-only fields from runtime UserInputFormItemSchema', () => {
    const parsedRuntime = UserInputFormItemSchema.parse({
      type: FlowNodeInputTypeEnum.fileSelect,
      key: 'attachment',
      label: 'Attachment',
      value: [],
      valueType: WorkflowIOValueTypeEnum.arrayString,
      listInputType: FlowNodeInputTypeEnum.input,
      listReference: ['node-1', 'out'],
      required: false,
      canSelectFile: true,
      canLocalUpload: false,
      canUrlUpload: true
    });
    expect(parsedRuntime).toMatchObject({
      canSelectFile: true,
      canLocalUpload: false,
      canUrlUpload: true
    });
    expect(parsedRuntime).not.toHaveProperty('valueType');
    expect(parsedRuntime).not.toHaveProperty('listInputType');
    expect(parsedRuntime).not.toHaveProperty('listReference');

    const parsedConfig = FormInputConfigItemSchema.parse({
      type: FlowNodeInputTypeEnum.select,
      key: 'choice',
      label: 'Choice',
      valueType: WorkflowIOValueTypeEnum.string,
      listInputType: FlowNodeInputTypeEnum.reference,
      listReference: [['node-1', 'options']],
      required: true
    });
    expect(parsedConfig).toMatchObject({
      valueType: WorkflowIOValueTypeEnum.string,
      listInputType: FlowNodeInputTypeEnum.reference,
      listReference: [['node-1', 'options']]
    });
  });

  it('accepts a JSON-persisted form item without a value property', () => {
    const parsed = UserInputFormItemSchema.parse({
      type: FlowNodeInputTypeEnum.input,
      key: 'name',
      label: 'Name',
      required: false,
      defaultValue: 'Alice'
    });
    expect(parsed).toMatchObject({ key: 'name', defaultValue: 'Alice' });
    expect(parsed).not.toHaveProperty('value');
  });

  it('normalizes optional numeric limits while keeping omitted keys absent, preserving 0, and rejecting invalid values', () => {
    const normalized = normalizeUserInputFormItem({
      type: FlowNodeInputTypeEnum.numberInput,
      key: 'count',
      label: 'Count',
      required: false,
      min: '',
      max: 0,
      minLength: null
    });

    expect(Object.hasOwn(normalized, 'valueType')).toBe(false);
    expect(Object.hasOwn(normalized, 'min')).toBe(false);
    expect(normalized.max).toBe(0);
    expect(Object.hasOwn(normalized, 'minLength')).toBe(false);
    expect(Object.hasOwn(normalized, 'maxLength')).toBe(false);
    expect(UserInputFormItemSchema.parse(normalized)).toMatchObject({
      max: 0
    });

    const invalid = normalizeUserInputFormItem({
      type: FlowNodeInputTypeEnum.numberInput,
      key: 'bad',
      label: 'Bad',
      required: false,
      min: 'not-a-number'
    });
    expect(UserInputFormItemSchema.safeParse(invalid).success).toBe(false);
  });
});

describe('interactive description', () => {
  it.each([undefined, null, '', '说明'])('normalizes description %s', (description) => {
    expect(
      UserSelectInteractiveSchema.parse({
        type: 'userSelect',
        params: { description, userSelectOptions: [{ key: 'option1', value: 'Confirm' }] }
      })
    ).toMatchObject({ params: { description: description ?? '' } });

    expect(
      UserInputInteractiveSchema.parse({
        type: 'userInput',
        params: { description, inputForm: [] }
      })
    ).toMatchObject({ params: { description: description ?? '' } });

    expect(
      PaymentPauseInteractiveSchema.parse({
        type: 'paymentPause',
        params: description === undefined ? {} : { description }
      }).params
    ).toEqual(description === undefined ? {} : { description: description ?? '' });
  });
  it.each([123, {}, []])('rejects an invalid description %s', (description) => {
    expect(
      UserInputInteractiveSchema.safeParse({
        type: 'userInput',
        params: { description, inputForm: [] }
      }).success
    ).toBe(false);
    expect(
      UserSelectInteractiveSchema.safeParse({
        type: 'userSelect',
        params: { description, userSelectOptions: [] }
      }).success
    ).toBe(false);
    expect(
      PaymentPauseInteractiveSchema.safeParse({ type: 'paymentPause', params: { description } })
        .success
    ).toBe(false);
  });

  it('allows deprecated params.submitted only on ClientInteractiveCardSchema and documents OpenAPI metadata', () => {
    const rawCard = {
      type: 'userInput' as const,
      interruptId: 'int-form-1',
      status: 'submitted' as const,
      params: { description: 'Fill', inputForm: [], submitted: true }
    };
    const client = ClientInteractiveCardSchema.parse(rawCard);
    expect(client.type === 'userInput' && client.params.submitted).toBe(true);
    for (const s of [PersistedInteractiveCardSchema, PersistedInteractiveCardWriteSchema]) {
      const persisted = s.parse(rawCard);
      expect(persisted.type === 'userInput' && 'submitted' in persisted.params).toBe(false);
    }

    const { schema } = createSchema(ClientInteractiveCardSchema, {
      io: 'output',
      opts: openApiDocumentOptions
    });
    const branches = ('anyOf' in schema && schema.anyOf) || ('oneOf' in schema && schema.oneOf);
    expect(branches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          properties: expect.objectContaining({
            params: expect.objectContaining({
              properties: expect.objectContaining({
                submitted: expect.objectContaining({ type: 'boolean', deprecated: true })
              })
            })
          })
        })
      ])
    );
  });
});
