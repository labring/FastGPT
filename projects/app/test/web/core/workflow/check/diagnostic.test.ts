import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { describe, expect, it } from 'vitest';
import { formatWorkflowDiagnostic } from '@/web/core/workflow/check/diagnostic';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { TextEditorNode } from '@fastgpt/global/core/workflow/template/system/textEditor';
import { renderWorkflowIssueMessage } from '@/web/core/workflow/issueView';
import workflowZh from '@fastgpt/web/i18n/zh-CN/workflow.json';
import commonZh from '@fastgpt/web/i18n/zh-CN/common.json';
import type { TFunction } from 'next-i18next';

describe('formatWorkflowDiagnostic', () => {
  const t = ((key: string, params?: Record<string, unknown>) => {
    const resources = key.startsWith('workflow:') ? workflowZh : commonZh;
    const text =
      (resources as Record<string, string>)[key.replace(/^(common|workflow):/, '')] ?? key;
    return text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(params?.[name] ?? ''));
  }) as TFunction;
  const node: FlowNodeItemType = {
    id: 'target',
    nodeId: 'target',
    name: 'Target',
    flowNodeType: FlowNodeTypeEnum.chatNode,
    inputs: [],
    outputs: []
  };

  it('explains that an existing tool attachment must be removed before reassignment', () => {
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.toolTargetAlreadyAttached,
          severity: 'error',
          nodeId: 'target',
          params: { ownerNodeId: 'caller-a' }
        },
        node,
        t
      })
    ).toMatchObject({ level: 'error', message: workflowZh.tool_target_already_attached });
  });

  it('explains why a cycle without a branch is forbidden', () => {
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.edgeCreatesCycle,
          severity: 'error',
          params: {
            edge: {
              source: { kind: 'next', nodeId: 'B' },
              target: { kind: 'target', nodeId: 'A' }
            }
          }
        },
        node,
        t
      }).message
    ).toBe('节点 B 到 A 的连线会形成纯串行回环，请通过条件或异常分支控制回流');
  });

  it('keeps existing variable-update and model field labels while preserving severity', () => {
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.variableUpdateTargetMissing,
          severity: 'error',
          inputKey: NodeInputKeyEnum.updateList
        },
        node,
        t
      }).message
    ).toBe('需填写必填项 变量');
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.variableUpdateValueMissing,
          severity: 'error',
          inputKey: NodeInputKeyEnum.updateList
        },
        node,
        t
      }).message
    ).toBe('需填写必填项 值');
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.templateParameterSchemaMissing,
          severity: 'warning',
          inputKey: 'payload'
        },
        node,
        t
      })
    ).toMatchObject({ level: 'warning', message: '输入项 payload 缺少结构校验定义' });
  });

  it('uses the precise duplicate model input from the diagnostic path', () => {
    const duplicateNode = {
      ...node,
      inputs: [
        {
          key: NodeInputKeyEnum.aiModelId,
          label: '第一个模型',
          renderTypeList: [FlowNodeInputTypeEnum.hidden]
        },
        {
          key: NodeInputKeyEnum.aiModelId,
          label: '第二个模型',
          renderTypeList: [FlowNodeInputTypeEnum.hidden]
        }
      ]
    };
    expect(
      formatWorkflowDiagnostic({
        node: duplicateNode,
        t,
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.modelRequired,
          severity: 'error',
          inputKey: NodeInputKeyEnum.aiModelId,
          path: ['nodes', 1, 'inputs', 1, 'value']
        }
      }).message
    ).toBe('未配置[第二个模型]模型');
  });

  it('reports structural branch/form details instead of saying a configured value is empty', () => {
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.branchConfigurationInvalid,
          severity: 'error',
          params: { reason: 'invalid_keys' }
        },
        node: { ...node, flowNodeType: FlowNodeTypeEnum.userSelect },
        t
      }).message
    ).toBe('选项或分类的键名缺失或重复，请检查配置');
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.formInputConfigurationInvalid,
          severity: 'error',
          params: { reason: 'invalid_field', fieldKeys: ['missingOutput'] }
        },
        node,
        t
      }).message
    ).toBe('表单字段的键名或对应输出配置不完整：missingOutput');
  });

  it('preserves the exact reason and parameters for registered but unmapped diagnostics', () => {
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.outputReferencesRemain,
          severity: 'error',
          params: { reason: 'original error detail' }
        },
        t
      }).message
    ).toBe('original error detail');
    expect(
      formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.outputReferencesRemain,
          severity: 'warning',
          params: { expected: 2 }
        },
        t
      })
    ).toMatchObject({
      level: 'warning',
      nodeId: '__workflow__',
      message: `${WorkflowDiagnosticCodeEnum.outputReferencesRemain}: {"expected":2}`
    });
    expect(
      formatWorkflowDiagnostic({
        diagnostic: { code: WorkflowDiagnosticCodeEnum.outputReferencesRemain, severity: 'error' }
      }).message
    ).toBe(WorkflowDiagnosticCodeEnum.outputReferencesRemain);
  });

  it.each(['问题', 'common:Confirm'])(
    'renders reference type mismatches for the literal label %s',
    (inputName) => {
      const issue = formatWorkflowDiagnostic({
        diagnostic: {
          code: WorkflowDiagnosticCodeEnum.referenceTypeMismatch,
          severity: 'error',
          nodeId: 'target',
          inputKey: 'question',
          params: { expected: 'string', actual: 'number' }
        },
        node: {
          ...node,
          inputs: [
            {
              key: 'question',
              label: inputName,
              renderTypeList: [FlowNodeInputTypeEnum.reference]
            }
          ]
        },
        t
      });
      expect(issue.message).toBe(
        `输入项 ${inputName} 引用的变量类型不匹配，应为 string，实际为 number`
      );
      expect(issue.params).toEqual({
        expected: 'string',
        actual: 'number',
        inputName,
        nodeId: 'target'
      });
    }
  );

  it('retains a template label key until the reference diagnostic is rendered', () => {
    const issue = formatWorkflowDiagnostic({
      diagnostic: {
        code: WorkflowDiagnosticCodeEnum.referenceTypeMismatch,
        severity: 'error',
        nodeId: 'target',
        inputKey: NodeInputKeyEnum.textareaInput,
        params: { expected: 'string', actual: 'number' }
      },
      node: { ...node, flowNodeType: TextEditorNode.flowNodeType, inputs: TextEditorNode.inputs }
    });

    expect(issue.params).toMatchObject({ inputNameKey: TextEditorNode.inputs[0].label });
    expect(renderWorkflowIssueMessage(issue, t)).toContain(workflowZh.concatenation_text);
  });

  it('uses shared field-name params for dataset concat, form dynamic options, and row reference mismatches', () => {
    const concatIssue = formatWorkflowDiagnostic({
      diagnostic: {
        code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
        severity: 'error',
        nodeId: 'concat',
        inputKey: NodeInputKeyEnum.datasetQuoteList
      },
      node: {
        ...node,
        nodeId: 'concat',
        flowNodeType: FlowNodeTypeEnum.datasetConcatNode,
        inputs: [
          {
            key: NodeInputKeyEnum.datasetQuoteList,
            label: '',
            renderTypeList: [FlowNodeInputTypeEnum.custom]
          }
        ]
      },
      t
    });
    expect(concatIssue.params).toEqual({ inputNameKey: 'common:core.workflow.Dataset quote' });
    expect(concatIssue.message).toBe('需填写必填项 知识库引用');

    const formIssue = formatWorkflowDiagnostic({
      diagnostic: {
        code: WorkflowDiagnosticCodeEnum.requiredInputMissing,
        severity: 'error',
        nodeId: 'form',
        inputKey: NodeInputKeyEnum.userInputForms,
        params: { fieldKey: 'city', fieldLabel: '城市', index: 0 }
      },
      node: {
        ...node,
        nodeId: 'form',
        flowNodeType: FlowNodeTypeEnum.formInput,
        inputs: [
          {
            key: NodeInputKeyEnum.userInputForms,
            label: '表单配置',
            renderTypeList: [FlowNodeInputTypeEnum.custom]
          }
        ]
      },
      t
    });
    expect(formIssue.params).toEqual({ inputName: '城市' });
    expect(formIssue.message).toBe('需填写必填项 城市');

    const rowMismatchIssue = formatWorkflowDiagnostic({
      diagnostic: {
        code: WorkflowDiagnosticCodeEnum.referenceTypeMismatch,
        severity: 'error',
        nodeId: 'update',
        inputKey: `${NodeInputKeyEnum.updateList}[0].variable`,
        params: { expected: 'string', actual: 'number' }
      },
      node: { ...node, nodeId: 'update', flowNodeType: FlowNodeTypeEnum.variableUpdate },
      t
    });
    expect(rowMismatchIssue.message).toBe(
      '输入项 变量 引用的变量类型不匹配，应为 string，实际为 number'
    );
  });
});
