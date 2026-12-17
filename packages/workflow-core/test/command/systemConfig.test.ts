import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { applyWorkflowCommand } from '../../src/command/apply';
import { builtinTemplateProvider } from '../template/provider';
import { createDefaultWorkflowDocument } from '../../src/domain/defaults';
import { describe, expect, it } from 'vitest';

const dependencies = { templateProvider: builtinTemplateProvider, locale: 'en' };

describe('default workflow structure without legacy systemConfig node', () => {
  it('creates only workflow start as the default workflow structure', async () => {
    const result = await createDefaultWorkflowDocument({
      app: { name: 'Default workflow' },
      dependencies
    });

    expect(result.nodeIds).toEqual(['start']);
    expect(result.document.nodes).toEqual([
      expect.objectContaining({
        nodeId: 'start',
        flowNodeType: FlowNodeTypeEnum.workflowStart
      })
    ]);
  });

  it('keeps variables in chatConfig without creating a legacy config node', async () => {
    const { document } = await createDefaultWorkflowDocument({ dependencies });
    const result = await applyWorkflowCommand({
      document,
      command: {
        type: 'variable.add',
        variable: {
          key: 'tenantId',
          label: 'Tenant ID',
          description: '',
          type: VariableInputEnum.input,
          valueType: WorkflowIOValueTypeEnum.string,
          required: true
        }
      },
      dependencies
    });

    expect(result.document.chatConfig.variables).toEqual([
      expect.objectContaining({ key: 'tenantId' })
    ]);
    expect(result.document.nodes).toHaveLength(1);
  });
});
