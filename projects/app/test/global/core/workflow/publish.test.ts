import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { migrateWorkflowToCurrent } from '@fastgpt/global/common/workflow/migration';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { describe, expect, it } from 'vitest';
import { prepareWorkflowPublication } from '@/global/core/workflow/publish';

const buildLegacyFormInputWorkflow = (fields: Array<Record<string, unknown>>) => ({
  nodes: [
    {
      nodeId: 'start',
      name: 'Workflow Start',
      flowNodeType: FlowNodeTypeEnum.workflowStart,
      inputs: [],
      outputs: [{ id: 'userChatInput', key: 'userChatInput', valueType: 'string', type: 'static' }]
    },
    {
      nodeId: 'form',
      name: 'Form Input',
      flowNodeType: FlowNodeTypeEnum.formInput,
      inputs: [
        {
          key: NodeInputKeyEnum.description,
          renderTypeList: [FlowNodeInputTypeEnum.textarea],
          valueType: WorkflowIOValueTypeEnum.string,
          value: ''
        },
        {
          key: NodeInputKeyEnum.userInputForms,
          renderTypeList: [FlowNodeInputTypeEnum.custom],
          valueType: WorkflowIOValueTypeEnum.any,
          value: fields
        }
      ],
      outputs: fields.map((field) => ({
        id: String(field.key),
        key: String(field.key),
        label: String(field.label),
        valueType: String(field.valueType),
        type: 'static'
      }))
    },
    {
      nodeId: 'answer',
      name: 'Answer',
      flowNodeType: FlowNodeTypeEnum.answerNode,
      inputs: [
        {
          key: NodeInputKeyEnum.answerText,
          renderTypeList: [FlowNodeInputTypeEnum.textarea],
          valueType: WorkflowIOValueTypeEnum.string,
          value: 'ok'
        }
      ],
      outputs: []
    }
  ],
  edges: [
    {
      source: 'start',
      target: 'form',
      sourceHandle: 'start-source-right',
      targetHandle: 'form-target-left'
    },
    {
      source: 'form',
      target: 'answer',
      sourceHandle: 'form-source-right',
      targetHandle: 'answer-target-left'
    }
  ],
  chatConfig: {}
});

describe('prepareWorkflowPublication', () => {
  it.each([
    ['clean string field', { type: 'input', valueType: 'string' }],
    ['maxLength empty string', { type: 'input', valueType: 'string', maxLength: '' }],
    ['maxLength null', { type: 'input', valueType: 'string', maxLength: null }],
    ['maxLength undefined own key', { type: 'input', valueType: 'string', maxLength: undefined }],
    ['minLength empty string', { type: 'password', valueType: 'string', minLength: '' }],
    ['minLength null', { type: 'password', valueType: 'string', minLength: null }],
    ['max empty string', { type: 'numberInput', valueType: 'number', max: '' }],
    ['max null', { type: 'numberInput', valueType: 'number', max: null }],
    ['min empty string', { type: 'numberInput', valueType: 'number', min: '' }],
    ['min null', { type: 'numberInput', valueType: 'number', min: null }],
    ['zero numeric limits', { type: 'numberInput', valueType: 'number', min: 0, max: 0 }],
    [
      'mixed empty/null and valid limits',
      {
        type: 'input',
        valueType: 'string',
        maxLength: 50,
        minLength: null,
        max: '',
        min: undefined
      }
    ]
  ])('publishes legacy formInput workflow after migration for %s', (_label, fieldOverride) => {
    const migrated = migrateWorkflowToCurrent(
      buildLegacyFormInputWorkflow([
        {
          key: 'field_1',
          label: 'Field 1',
          required: false,
          ...fieldOverride
        }
      ])
    );

    expect(prepareWorkflowPublication(migrated, AppTypeEnum.workflow)).toBeUndefined();
    const publishedForms = migrated.nodes[1].inputs.find(
      (input) => input.key === NodeInputKeyEnum.userInputForms
    )?.value;
    if (!Array.isArray(publishedForms)) throw new Error('expected userInputForms to be an array');
    for (const [limitKey, rawVal] of Object.entries(fieldOverride)) {
      if (
        ['maxLength', 'minLength', 'max', 'min'].includes(limitKey) &&
        (rawVal === '' || rawVal === null || rawVal === undefined)
      ) {
        expect(Object.hasOwn(publishedForms[0], limitKey)).toBe(false);
      }
    }
  });

  it.each([
    { maxLength: '100' },
    { minLength: 'bad' },
    { max: 'not-a-number' },
    { min: 'not-a-number' }
  ])('still rejects non-empty invalid numeric limit %o during publication', (invalidLimit) => {
    const migrated = migrateWorkflowToCurrent(
      buildLegacyFormInputWorkflow([
        {
          key: 'field_1',
          label: 'Field 1',
          type: 'numberInput',
          valueType: 'number',
          required: false,
          ...invalidLimit
        }
      ])
    );

    expect(prepareWorkflowPublication(migrated, AppTypeEnum.workflow)).toBe(
      i18nT('common:core.workflow.Check Failed')
    );
  });
});
