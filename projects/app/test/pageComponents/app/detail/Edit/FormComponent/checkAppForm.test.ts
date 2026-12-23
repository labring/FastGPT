import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkAppFormBeforePublish,
  checkAppFormResourceIssues,
  checkAppFormSandboxIssues
} from '@/pageComponents/app/detail/Edit/FormComponent/checkAppForm';
import { getWorkflowModelCheckData } from '@/web/core/workflow/modelData';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { PluginStatusEnum } from '@fastgpt/global/core/plugin/type';

import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import type { TFunction } from 'next-i18next';
import * as resourceChecks from '@fastgpt/workflow-core/validation/resource';
import { agentForm2AppWorkflow } from '@/pageComponents/app/detail/Edit/ChatAgent/utils';

afterEach(() => vi.restoreAllMocks());

vi.mock('@/web/core/workflow/modelData', () => ({
  getWorkflowModelCheckData: vi.fn().mockResolvedValue({ references: [], defaultModelIds: {} })
}));

const mockT: TFunction = ((key: string) => {
  const map: Record<string, string> = {
    'common:core.workflow.check.resource_no_permission': '无权限访问该资源，请检查权限',
    'common:core.workflow.check.tool_no_permission': '当前账号无权限访问该资源',
    'common:core.workflow.check.tool_offline': '引用工具已下线，请删除',
    'common:core.workflow.check.tool_missing': '该工具不存在或已被删除',
    'common:core.workflow.check.tool_load_failed': '工具加载失败，请稍后重试',
    'common:core.workflow.check.resource_missing': '引用的知识库或技能已删除或不可用，请删除',
    'app:app.error.publish_unExist_app': '发布失败，请检查工具配置是否正确',
    'skill:sandbox_skill_unavailable_toast': '包含技能时需配置并开启虚拟机',
    'skill:sandbox_system_not_configured_toast': '系统未配置虚拟机',
    'app:sandbox_free_not_support': '免费版不支持虚拟机',
    'common:core.workflow.Check Failed': '检查未通过'
  };
  return map[key] || key;
}) as any;

const createMockTool = (overrides: Partial<SelectedToolItemType> = {}): SelectedToolItemType => ({
  id: 'tool-1',
  pluginId: 'tool-1',
  name: 'Tool 1',
  avatar: '',
  intro: '',
  flowNodeType: FlowNodeTypeEnum.tool,
  showStatus: false,
  inputs: [],
  outputs: [],
  templateType: 'personalTool',
  ...overrides
});

describe('checkAppFormResourceIssues', () => {
  it('should return undefined when all resources are valid', () => {
    const appForm = getDefaultAppForm();
    appForm.selectedTools = [createMockTool()];
    appForm.selectedAgentSkills = [
      {
        skillId: 'skill-1',
        name: 'Skill 1',
        description: ''
      }
    ];
    appForm.dataset.datasets = [
      {
        datasetId: 'dataset-1',
        name: 'Dataset 1',
        avatar: '',
        vectorModel: { model: 'text-embedding-3-small' }
      }
    ];

    const result = checkAppFormResourceIssues({ appForm, t: mockT });
    expect(result).toBeUndefined();
  });

  describe('tool checks', () => {
    it.each([
      ['resource_no_permission', '无权限访问该资源，请检查权限'],
      ['tool_missing', '该工具不存在或已被删除']
    ])('should return correct issue message for tool %s error', (error, expected) => {
      const appForm = getDefaultAppForm();
      appForm.selectedTools = [createMockTool({ pluginData: { error } })];

      const result = checkAppFormResourceIssues({ appForm, t: mockT });
      expect(result).toBe(expected);
    });

    it('should return tool_missing when tool is offline', () => {
      const appForm = getDefaultAppForm();
      appForm.selectedTools = [
        createMockTool({
          status: PluginStatusEnum.Offline
        })
      ];

      const result = checkAppFormResourceIssues({ appForm, t: mockT });
      expect(result).toBe('该工具不存在或已被删除');
    });

    it('blocks incomplete required inputs and accepts the tool after they are configured', () => {
      const appForm = getDefaultAppForm();
      const tool = createMockTool({
        inputs: [
          {
            key: 'token',
            label: 'Token',
            renderTypeList: [FlowNodeInputTypeEnum.input],
            selectedType: FlowNodeInputTypeEnum.input,
            required: true,
            value: ''
          }
        ]
      });
      appForm.selectedTools = [tool];
      expect(checkAppFormResourceIssues({ appForm, t: mockT })).toBe(
        '发布失败，请检查工具配置是否正确'
      );
      tool.inputs[0].value = 'configured-token';
      expect(checkAppFormResourceIssues({ appForm, t: mockT })).toBeUndefined();
    });
  });

  describe('dataset and skill resource checks', () => {
    it('should return resource_no_permission when skill has resource_no_permission error', () => {
      const appForm = getDefaultAppForm();
      appForm.selectedAgentSkills = [
        {
          skillId: 'skill-1',
          name: 'Skill 1',
          description: '',
          error: 'resource_no_permission'
        }
      ];

      const result = checkAppFormResourceIssues({ appForm, t: mockT });
      expect(result).toBe('无权限访问该资源，请检查权限');
    });

    it('should return resource_missing when dataset has resource_missing error', () => {
      const appForm = getDefaultAppForm();
      appForm.dataset.datasets = [
        {
          datasetId: 'dataset-1',
          name: 'Dataset 1',
          avatar: '',
          vectorModel: { model: 'text-embedding-3-small' },
          error: 'resource_missing'
        }
      ];

      const result = checkAppFormResourceIssues({ appForm, t: mockT });
      expect(result).toBe('引用的知识库或技能已删除或不可用，请删除');
    });
  });

  describe('sandbox checks', () => {
    it.each([
      [{ showSandbox: false, enableSandbox: true }, '系统未配置虚拟机'],
      [{ showSandbox: true, enableSandbox: false }, '免费版不支持虚拟机']
    ])('returns %s sandbox issue when useAgentSandbox is enabled', (sandbox, expected) => {
      const appForm = getDefaultAppForm();
      appForm.aiSettings.useAgentSandbox = true;

      expect(
        checkAppFormSandboxIssues({
          appForm,
          ...sandbox,
          t: mockT
        })
      ).toBe(expected);
    });
  });

  describe('checkAppFormBeforePublish integrated checks', () => {
    it('checks the original Agent resources and sandbox once, then still validates the model', async () => {
      const sandboxCheck = vi.spyOn(resourceChecks, 'checkAgentSandboxIssues');
      const resourceCheck = vi.spyOn(resourceChecks, 'checkAgentResourceIssues');
      const appForm = getDefaultAppForm();
      appForm.aiSettings.modelId = '';
      const result = await checkAppFormBeforePublish({
        appForm,
        form2WorkflowFn: agentForm2AppWorkflow,
        showSandbox: true,
        enableSandbox: true,
        t: mockT
      });
      expect(sandboxCheck).toHaveBeenCalledOnce();
      expect(resourceCheck).toHaveBeenCalledOnce();
      expect(result).toEqual({ error: 'common:core.workflow.check.model_required_short' });
    });

    it('should prioritize sandbox error if sandbox is unavailable', async () => {
      const appForm = getDefaultAppForm();
      appForm.aiSettings.useAgentSandbox = true;

      const result = await checkAppFormBeforePublish({
        appForm,
        form2WorkflowFn: () => ({ nodes: [], edges: [], chatConfig: appForm.chatConfig }),
        showSandbox: false,
        enableSandbox: true,
        t: mockT
      });
      expect(result).toEqual({ error: '系统未配置虚拟机' });
    });

    it('should prioritize resource error when tool has permissionDenied', async () => {
      const appForm = getDefaultAppForm();
      appForm.selectedTools = [
        createMockTool({
          pluginData: { error: 'resource_no_permission' }
        })
      ];

      const result = await checkAppFormBeforePublish({
        appForm,
        form2WorkflowFn: () => ({ nodes: [], edges: [], chatConfig: appForm.chatConfig }),
        showSandbox: true,
        enableSandbox: true,
        t: mockT
      });
      expect(result).toEqual({ error: '无权限访问该资源，请检查权限' });
    });

    it('should return undefined when all validations pass', async () => {
      const appId = '68ad85a7463006c963799a05';
      const appForm = getDefaultAppForm();
      const workflow = {
        nodes: [
          {
            nodeId: 'start',
            name: 'Start',
            flowNodeType: FlowNodeTypeEnum.workflowStart,
            inputs: [],
            outputs: []
          },
          {
            nodeId: 'answer',
            name: 'Answer',
            flowNodeType: FlowNodeTypeEnum.answerNode,
            inputs: [
              {
                key: 'text',
                label: 'Answer',
                renderTypeList: [FlowNodeInputTypeEnum.input],
                valueType: WorkflowIOValueTypeEnum.string,
                value: 'Ready'
              }
            ],
            outputs: []
          }
        ],
        edges: [
          {
            source: 'start',
            target: 'answer',
            sourceHandle: 'start-source-right',
            targetHandle: 'answer-target-left'
          }
        ]
      };
      const result = await checkAppFormBeforePublish({
        appId,
        appForm,
        form2WorkflowFn: () => ({ ...workflow, chatConfig: appForm.chatConfig }),
        showSandbox: true,
        enableSandbox: true,
        t: mockT
      });
      expect(result).toEqual({ hasUpcomingModelDeprecation: false });
      expect(getWorkflowModelCheckData).toHaveBeenLastCalledWith({
        nodes: expect.arrayContaining([
          expect.objectContaining({ id: 'start' }),
          expect.objectContaining({ id: 'answer' })
        ]),
        chatConfig: appForm.chatConfig,
        appId
      });
    });

    it('should intercept error when chatConfig has invalid model configuration', async () => {
      const appForm = getDefaultAppForm();
      appForm.chatConfig.ttsConfig = { type: 'model', modelId: 'non-existent-tts-model' };
      const result = await checkAppFormBeforePublish({
        appForm,
        form2WorkflowFn: () => ({ nodes: [], edges: [], chatConfig: appForm.chatConfig }),
        showSandbox: true,
        enableSandbox: true,
        t: mockT
      });
      expect(result).toHaveProperty('error');
    });
  });
});
