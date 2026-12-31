import { describe, expect, it } from 'vitest';
import { WorkflowCheckIssueCodeEnum } from '@fastgpt/global/core/workflow/diagnostic/constants';
import { AppErrEnum } from '@fastgpt/global/common/error/code/app';
import { PluginErrEnum } from '@fastgpt/global/common/error/code/plugin';
import { ERROR_RESPONSE } from '@fastgpt/global/common/error/errorCode';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import {
  checkAgentResourceIssues,
  checkAgentSandboxIssues,
  checkWorkflowNodeResourceRules,
  resolvePluginDataErrorIssueCode
} from '@fastgpt/workflow-core/validation/resource';
import { formatWorkflowRuleIssue } from '@/web/core/workflow/check/message';

describe('shared workflow resource rules', () => {
  it('keeps sandbox defaults and disabled states on the existing form issue contract', () => {
    expect(
      checkAgentSandboxIssues({
        useAgentSandbox: false,
        hasSkills: false
      })
    ).toEqual([]);
    expect(
      checkAgentSandboxIssues({
        useAgentSandbox: true,
        hasSkills: false
      })
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.sandboxSystemUnavailable,
        inputKey: NodeInputKeyEnum.useAgentSandbox
      }
    ]);
    expect(
      checkAgentSandboxIssues({
        useAgentSandbox: false,
        hasSkills: true,
        showSandbox: true,
        enableSandbox: true
      })
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.sandboxSkillUnavailable,
        inputKey: NodeInputKeyEnum.skills
      }
    ]);
  });

  it('preserves permission and missing resource codes plus specialized Agent messages', () => {
    expect(
      checkAgentResourceIssues({
        datasets: [{ error: 'resource_no_permission' }, { error: 'resource_missing' }],
        skills: [{ error: 'resource_no_permission' }]
      })
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.resourceNoPermission,
        inputKey: NodeInputKeyEnum.datasetSelectList,
        params: { resourceKind: 'dataset' },
        messageCode: WorkflowCheckIssueCodeEnum.agentDatasetAbnormal
      },
      {
        code: WorkflowCheckIssueCodeEnum.resourceMissing,
        inputKey: NodeInputKeyEnum.datasetSelectList,
        params: { resourceKind: 'dataset' },
        messageCode: WorkflowCheckIssueCodeEnum.agentDatasetAbnormal
      },
      {
        code: WorkflowCheckIssueCodeEnum.resourceNoPermission,
        inputKey: NodeInputKeyEnum.skills,
        params: { resourceKind: 'skill' },
        messageCode: WorkflowCheckIssueCodeEnum.agentSkillAbnormal
      }
    ]);
  });

  it('uses datasetParams as the sole Agent dataset snapshot when present', () => {
    const data: FlowNodeItemType = {
      id: 'agent',
      nodeId: 'agent',
      flowNodeType: FlowNodeTypeEnum.agent,
      name: 'Agent',
      inputs: [
        {
          label: 'Params',
          renderTypeList: [],
          key: NodeInputKeyEnum.datasetParams,
          value: { datasets: [{ error: 'resource_no_permission' }] }
        },
        {
          label: 'Datasets',
          renderTypeList: [],
          key: NodeInputKeyEnum.datasetSelectList,
          value: [{ error: 'resource_missing' }]
        }
      ],
      outputs: []
    };

    expect(
      checkWorkflowNodeResourceRules({ data }).filter(
        (issue) =>
          issue.code === WorkflowCheckIssueCodeEnum.resourceNoPermission ||
          issue.code === WorkflowCheckIssueCodeEnum.resourceMissing
      )
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.resourceNoPermission,
        inputKey: NodeInputKeyEnum.datasetParams,
        params: { resourceKind: 'dataset' },
        messageCode: WorkflowCheckIssueCodeEnum.agentDatasetAbnormal
      }
    ]);
  });

  it('shares plugin permission and missing classification while preserving app issue codes', () => {
    expect(resolvePluginDataErrorIssueCode(AppErrEnum.unAuthApp)).toBe(
      WorkflowCheckIssueCodeEnum.resourceNoPermission
    );
    expect(resolvePluginDataErrorIssueCode(ERROR_RESPONSE[PluginErrEnum.unAuth]!.message)).toBe(
      WorkflowCheckIssueCodeEnum.resourceNoPermission
    );
    expect(resolvePluginDataErrorIssueCode(AppErrEnum.unExist)).toBe(
      WorkflowCheckIssueCodeEnum.toolMissing
    );
    expect(resolvePluginDataErrorIssueCode('unrecognized plugin failure')).toBe(
      WorkflowCheckIssueCodeEnum.toolLoadFailed
    );
  });

  it('reports multiEmbeddingRerankUnconfigured when autoRerankStatus is unconfigured for multi-embedding non-fullText nodes', () => {
    const multiDatasets = [
      { datasetId: 'ds-a', vectorModel: { modelId: 'embed-a', model: 'bge-m3' } },
      { datasetId: 'ds-b', vectorModel: { modelId: 'embed-b', model: 'text-embedding-3' } }
    ];
    const searchNode = {
      nodeId: 'ds-search-1',
      name: 'Dataset Search',
      flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
      inputs: [
        {
          key: NodeInputKeyEnum.datasetSelectList,
          label: 'datasets',
          renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
          value: multiDatasets
        },
        {
          key: NodeInputKeyEnum.datasetSearchMode,
          label: 'mode',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: 'embedding'
        },
        {
          key: NodeInputKeyEnum.datasetSearchUsingReRank,
          label: 'rerank',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          value: false
        }
      ],
      outputs: []
    };

    expect(
      checkWorkflowNodeResourceRules({ data: searchNode, autoRerankStatus: 'unconfigured' })
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.multiEmbeddingRerankUnconfigured,
        inputKey: NodeInputKeyEnum.datasetSelectList
      }
    ]);
    expect(
      checkWorkflowNodeResourceRules({ data: searchNode, autoRerankStatus: 'available' })
    ).toEqual([]);

    const explicitRerankNode = {
      ...searchNode,
      inputs: searchNode.inputs.map((input) =>
        input.key === NodeInputKeyEnum.datasetSearchUsingReRank ? { ...input, value: true } : input
      )
    };
    expect(
      checkWorkflowNodeResourceRules({ data: explicitRerankNode, autoRerankStatus: 'unconfigured' })
    ).toEqual([]);

    const pluginNode = {
      nodeId: 'plugin-ds-1',
      name: 'Dataset Plugin',
      flowNodeType: FlowNodeTypeEnum.tool,
      inputs: [
        {
          key: 'datasets',
          label: 'Datasets',
          renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
          value: multiDatasets
        }
      ],
      outputs: []
    };
    expect(
      checkWorkflowNodeResourceRules({ data: pluginNode, autoRerankStatus: 'unconfigured' })
    ).toEqual([
      {
        code: WorkflowCheckIssueCodeEnum.multiEmbeddingRerankUnconfigured,
        inputKey: 'datasets'
      }
    ]);
  });

  it('preserves toolIncompatible issue code and final upgrade message for incompatible Agent selectedTools', () => {
    const incompatibleTools = [
      {
        id: 'systemTool-demo-high',
        pluginId: 'systemTool-demo-high',
        name: 'Demo High',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        compatible: false
      },
      {
        id: 'systemTool-demo-high-plugin-data',
        pluginId: 'systemTool-demo-high-plugin-data',
        name: 'Demo High PluginData',
        avatar: '',
        flowNodeType: FlowNodeTypeEnum.tool,
        inputs: [],
        outputs: [],
        pluginData: {
          compatible: false
        }
      }
    ] as Parameters<typeof checkAgentResourceIssues>[0]['selectedTools'];

    const issues = checkAgentResourceIssues({ selectedTools: incompatibleTools });
    expect(issues).toHaveLength(2);
    expect(issues.map((item) => item.code)).toEqual([
      WorkflowCheckIssueCodeEnum.toolIncompatible,
      WorkflowCheckIssueCodeEnum.toolIncompatible
    ]);

    const t = ((key: string) =>
      key === 'app:toolkit_plugin_version_too_low' ? '插件版本过低请升级' : key) as Parameters<
      typeof formatWorkflowRuleIssue
    >[0]['t'];
    expect(issues.map((issue) => formatWorkflowRuleIssue({ issue, t }).message)).toEqual([
      '插件版本过低请升级',
      '插件版本过低请升级'
    ]);
  });
});
