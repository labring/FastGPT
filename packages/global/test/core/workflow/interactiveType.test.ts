import { describe, expect, it } from 'vitest';
import { FlowNodeInputTypeEnum } from '../../../core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '../../../core/workflow/constants';
import { normalizeUserInputFormItem } from '../../../core/workflow/template/system/interactive/constants';
import {
  UserInputFormItemSchema,
  UserInputInteractiveSchema,
  UserSelectInteractiveSchema
} from '../../../core/workflow/template/system/interactive/type';

describe('UserInputFormItemSchema', () => {
  it('preserves file upload method configuration', () => {
    expect(
      UserInputFormItemSchema.parse({
        type: FlowNodeInputTypeEnum.fileSelect,
        key: 'attachment',
        label: 'Attachment',
        value: [],
        valueType: WorkflowIOValueTypeEnum.arrayString,
        required: false,
        canSelectFile: true,
        canLocalUpload: false,
        canUrlUpload: true
      })
    ).toMatchObject({
      canSelectFile: true,
      canLocalUpload: false,
      canUrlUpload: true
    });
  });

  it('accepts a JSON-persisted form item without a value property', () => {
    const parsed = UserInputFormItemSchema.parse({
      type: FlowNodeInputTypeEnum.input,
      key: 'name',
      label: 'Name',
      valueType: WorkflowIOValueTypeEnum.string,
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

    expect(normalized.valueType).toBe(WorkflowIOValueTypeEnum.number);
    expect(normalized.min).toBeUndefined();
    expect(normalized.max).toBe(0);
    expect(normalized.minLength).toBeUndefined();
    expect(Object.hasOwn(normalized, 'maxLength')).toBe(false);
    expect(UserInputFormItemSchema.parse(normalized)).toMatchObject({
      valueType: WorkflowIOValueTypeEnum.number,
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
  });
});
