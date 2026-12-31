import { createWorkflowEditor } from '@fastgpt/workflow-core/editor/runtime';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInstance, type TFunction } from 'i18next';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { WorkflowIssueCode } from '@fastgpt/global/core/workflow/editor/issueCode';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { WorkflowDiagnosticCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { DatasetConcatModule } from '@fastgpt/global/core/workflow/template/system/datasetConcat';
import { FormInputNode } from '@fastgpt/global/core/workflow/template/system/interactive/formInput';
import type { WorkflowCheckIssue } from '@fastgpt/global/core/workflow/type/node';
import {
  getWorkflowIssueUIStatus,
  renderWorkflowIssueMessage,
  summarizeWorkflowIssues
} from '@/web/core/workflow/issueView';
import { getToolErrorMessage } from '@/web/core/workflow/check/message';

const i18nRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../../packages/web/i18n'
);
const languages = ['zh-CN', 'en', 'zh-Hant', 'ko-KR'] as const;

const NamespaceSchema = z.record(z.string(), z.string());
const namespaceCache = new Map<string, Record<string, string>>();
const readNamespace = (language: string, namespace: string) => {
  const cacheKey = `${language}/${namespace}`;
  const cached = namespaceCache.get(cacheKey);
  if (cached) return cached;
  const parsed = NamespaceSchema.parse(
    JSON.parse(readFileSync(resolve(i18nRoot, language, `${namespace}.json`), 'utf8')) as unknown
  );
  namespaceCache.set(cacheKey, parsed);
  return parsed;
};

/** 假 t：把 key 与插值参数原样拼出来，便于断言 inputName 是否被解析。 */
const t = ((key: string, params?: Record<string, string>) => {
  if (key === 'common:core.ai.Model') return '模型';
  return params
    ? `${key}|${Object.entries(params)
        .map(([name, value]) => `${name}=${value}`)
        .join(',')}`
    : key;
}) as TFunction;

const createIssue = (issue: Omit<WorkflowCheckIssue, 'nodeId' | 'level'>): WorkflowCheckIssue => ({
  nodeId: 'node',
  level: 'error',
  ...issue
});

it('uses one configuration label for special fields and keeps only two distinct issue descriptions', async () => {
  const i18n = createInstance();
  await i18n.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { workflow: readNamespace('zh-CN', 'workflow') } }
  });
  const issues = [
    WorkflowIssueCode.ifElseIncomplete,
    WorkflowIssueCode.userSelectEmpty,
    WorkflowIssueCode.userSelectValueEmpty,
    WorkflowIssueCode.formInputEmpty,
    WorkflowIssueCode.classifyQuestionEmpty,
    WorkflowIssueCode.classifyQuestionValueEmpty,
    WorkflowIssueCode.codeInputIncomplete,
    WorkflowIssueCode.httpUrlEmpty,
    WorkflowIssueCode.unreachableFromStart,
    WorkflowIssueCode.invalidReference
  ].map((code) => createIssue({ code }));
  expect(summarizeWorkflowIssues(issues, i18n.getFixedT('zh-CN'))).toBe('配置不完整；连线异常');
});

describe('getToolErrorMessage', () => {
  it('translates known errors and falls back for whitespace', () => {
    const translate = ((key: string) => `translated:${key}`) as TFunction;
    expect(getToolErrorMessage({ error: 'invalidAppType', t: translate })).toBe(
      'translated:common:code_error.app_error.invalid_app_type'
    );
    expect(getToolErrorMessage({ error: '   ', t: translate })).toBe(
      'translated:common:core.workflow.check.tool_load_failed'
    );
  });
});

describe('renderWorkflowIssueMessage', () => {
  it.each([
    { label: 'Billing:Region', inputKey: 'custom', expected: 'Billing:Region' },
    { label: 'common:Confirm', inputKey: 'custom', expected: 'common:Confirm' },
    {
      label: 'workflow:concatenation_text',
      inputKey: NodeInputKeyEnum.textareaInput,
      expected: readNamespace('en', 'workflow').concatenation_text
    }
  ])('renders $label in a reference issue', async ({ label, inputKey, expected }) => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'en',
      fallbackLng: 'en',
      defaultNS: 'common',
      resources: {
        en: { common: readNamespace('en', 'common'), workflow: readNamespace('en', 'workflow') }
      }
    });

    const editor = createWorkflowEditor({
      nodes: [
        {
          nodeId: 'target',
          name: 'Target',
          flowNodeType: FlowNodeTypeEnum.textEditor,
          outputs: [],
          inputs: [
            {
              key: inputKey,
              label,
              canEdit: inputKey === 'custom',
              renderTypeList: [FlowNodeInputTypeEnum.reference],
              valueType: WorkflowIOValueTypeEnum.number,
              value: [VARIABLE_NODE_ID, 'text']
            }
          ]
        }
      ],
      edges: [],
      chatConfig: {
        variables: [
          {
            key: 'text',
            label: 'Text',
            description: '',
            type: VariableInputEnum.input,
            valueType: WorkflowIOValueTypeEnum.string
          }
        ]
      }
    });
    try {
      const issue = editor
        .getWorkflowIssues()
        .issues.find(({ code }) => code === WorkflowIssueCode.invalidReferenceType);
      expect(issue?.params).toEqual(
        inputKey === 'custom' ? { inputName: label } : { inputNameKey: label }
      );
      expect(renderWorkflowIssueMessage(issue!, i18n.getFixedT('en'))).toContain(expected);
    } finally {
      editor.dispose();
    }
  });

  it('renders localized dataset quote and form dynamic-option names instead of internal keys', async () => {
    const i18n = createInstance();
    await i18n.init({
      lng: 'zh-CN',
      fallbackLng: 'en',
      defaultNS: 'common',
      resources: {
        'zh-CN': { common: readNamespace('zh-CN', 'common') },
        en: { common: readNamespace('en', 'common') }
      }
    });

    const editor = createWorkflowEditor({
      nodes: [
        {
          nodeId: 'concat',
          name: '知识库搜索引用合并',
          flowNodeType: DatasetConcatModule.flowNodeType,
          inputs: DatasetConcatModule.inputs,
          outputs: DatasetConcatModule.outputs
        },
        {
          nodeId: 'form',
          name: '表单输入',
          flowNodeType: FormInputNode.flowNodeType,
          inputs: FormInputNode.inputs.map((input) =>
            input.key === NodeInputKeyEnum.userInputForms
              ? {
                  ...input,
                  value: [
                    {
                      key: 'city',
                      label: '城市',
                      type: FlowNodeInputTypeEnum.select,
                      listInputType: FlowNodeInputTypeEnum.reference,
                      listReference: []
                    },
                    {
                      key: 'confirm',
                      label: 'common:Confirm',
                      type: FlowNodeInputTypeEnum.select,
                      listInputType: FlowNodeInputTypeEnum.reference,
                      listReference: []
                    }
                  ]
                }
              : input
          ),
          outputs: FormInputNode.outputs
        }
      ],
      edges: [],
      chatConfig: {}
    });

    try {
      const issues = editor.getWorkflowIssues().issues;
      const concatIssue = issues.find(
        (issue) => issue.nodeId === 'concat' && issue.inputKey === NodeInputKeyEnum.datasetQuoteList
      );
      expect(concatIssue).toBeDefined();
      expect(renderWorkflowIssueMessage(concatIssue!, i18n.getFixedT('zh-CN'))).toBe(
        '需填写必填项 知识库引用'
      );
      expect(renderWorkflowIssueMessage(concatIssue!, i18n.getFixedT('en'))).toContain(
        readNamespace('en', 'common')['core.workflow.Dataset quote']
      );
      expect(renderWorkflowIssueMessage(concatIssue!, i18n.getFixedT('zh-CN'))).not.toContain(
        NodeInputKeyEnum.datasetQuoteList
      );

      const formIssues = issues.filter(
        (issue) =>
          issue.nodeId === 'form' &&
          issue.code === WorkflowIssueCode.requiredInputEmpty &&
          issue.inputKey === NodeInputKeyEnum.userInputForms
      );
      expect(
        formIssues.map((issue) => renderWorkflowIssueMessage(issue, i18n.getFixedT('zh-CN')))
      ).toEqual(['需填写必填项 城市', '需填写必填项 common:Confirm']);
    } finally {
      editor.dispose();
    }
  });

  it('uses agent-specific resource messages for dataset and skill failures', () => {
    expect(
      renderWorkflowIssueMessage(
        createIssue({
          code: WorkflowIssueCode.resourceMissing,
          params: { resourceKind: 'dataset' }
        }),
        t
      )
    ).toBe('common:core.workflow.check.agent_dataset_abnormal');
    expect(
      renderWorkflowIssueMessage(
        createIssue({
          code: WorkflowIssueCode.resourceNoPermission,
          params: { resourceKind: 'skill' }
        }),
        t
      )
    ).toBe('common:core.workflow.check.agent_skill_abnormal');
  });
  it('renders the runtime reference type mismatch without missing placeholders', () => {
    expect(
      renderWorkflowIssueMessage(
        createIssue({
          code: WorkflowIssueCode.invalidReferenceType,
          message: 'stale translated message',
          params: { inputNameKey: 'common:core.ai.Model' }
        }),
        t
      )
    ).toBe('common:core.workflow.check.invalid_reference_type|inputName=模型');
  });

  it('renders a diagnostic reference type mismatch with expected and actual types', () => {
    expect(
      renderWorkflowIssueMessage(
        createIssue({
          code: WorkflowDiagnosticCodeEnum.referenceTypeMismatch,
          params: {
            inputName: '模型',
            expected: 'string',
            actual: 'number'
          }
        }),
        t
      )
    ).toBe(
      'common:core.workflow.check.reference_type_mismatch|inputName=模型,expected=string,actual=number'
    );
  });

  it('keeps non-translatable params as raw data', () => {
    const message = renderWorkflowIssueMessage(
      createIssue({
        code: WorkflowIssueCode.modelUnavailable,
        params: { model: 'gpt-4o', nodeName: 'AI 对话', inputNameKey: 'common:core.ai.Model' }
      }),
      t
    );

    expect(message).toContain('model=gpt-4o');
    // nodeName 是文档里已翻译的节点名，不再过 t。
    expect(message).toContain('nodeName=AI 对话');
  });

  it('renders codes without params as the bare key', () => {
    expect(renderWorkflowIssueMessage(createIssue({ code: WorkflowIssueCode.noUpstream }), t)).toBe(
      'common:core.workflow.check.no_upstream'
    );
  });

  it.each([
    WorkflowDiagnosticCodeEnum.cliArgumentInvalid,
    WorkflowDiagnosticCodeEnum.nodeNotReachable
  ])('keeps the original diagnostic message for %s', (code) => {
    expect(
      renderWorkflowIssueMessage(
        createIssue({
          code,
          message: 'Original diagnostic'
        }),
        t
      )
    ).toBe('Original diagnostic');
  });
});

describe('getWorkflowIssueUIStatus', () => {
  it('marks external dependency failures as pending_handle', () => {
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.invalidReference)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.resourceMissing)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.resourceNoPermission)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.toolOffline)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.toolIncompatible)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowDiagnosticCodeEnum.referenceTypeMismatch)).toBe(
      'pending_handle'
    );
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.sandboxNotConfigured)).toBe('pending_handle');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.sandboxSkillUnavailable)).toBe(
      'pending_handle'
    );
  });

  it('marks everything else as pending_improve', () => {
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.requiredInputEmpty)).toBe('pending_improve');
    expect(getWorkflowIssueUIStatus(WorkflowIssueCode.ifElseIncomplete)).toBe('pending_improve');
  });
});

describe('workflow issue translations', () => {
  it.each(languages)('has a translation for every issue code in %s', (language) => {
    const translate = ((key: string) => key) as TFunction;
    const missing = Object.values(WorkflowIssueCode).filter((code) => {
      const [namespace, ...rest] = renderWorkflowIssueMessage(
        createIssue({ code }),
        translate
      ).split(':');
      return rest.length === 0 || !(rest.join(':') in readNamespace(language, namespace));
    });

    expect(missing).toEqual([]);
  });
});
