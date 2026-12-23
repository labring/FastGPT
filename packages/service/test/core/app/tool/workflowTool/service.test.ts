import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';

const mocks = vi.hoisted(() => ({
  findAppById: vi.fn<AppRepository['findById']>(),
  getAppLatestVersion: vi.fn()
}));

vi.mock('@fastgpt/dal/db/container', async () => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    vi.importActual<typeof import('@fastgpt/dal/db/container')>('@fastgpt/dal/db/container')
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: { findById: mocks.findAppById }
  });
});

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppLatestVersion: mocks.getAppLatestVersion
}));

import {
  serverGetWorkflowToolRunUserQuery,
  updateWorkflowToolInputByVariables
} from '@fastgpt/service/core/app/tool/workflowTool/utils';
import { validateSystemToolWorkflowAssociation } from '@fastgpt/service/core/app/tool/workflowTool/service';

const createNodes = (renderTypeList: FlowNodeInputTypeEnum[]) => [
  {
    flowNodeType: FlowNodeTypeEnum.pluginInput,
    inputs: [{ key: 'input', renderTypeList }]
  }
];

describe('validateSystemToolWorkflowAssociation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findAppById.mockResolvedValue({ _id: 'app-id' } as any);
  });

  it('allows supported inputs and internal variables', async () => {
    mocks.getAppLatestVersion.mockResolvedValueOnce({
      versionId: 'published-version',
      nodes: [
        {
          flowNodeType: FlowNodeTypeEnum.pluginInput,
          inputs: [
            { key: 'input', renderTypeList: [FlowNodeInputTypeEnum.input] },
            { key: 'internal', renderTypeList: [FlowNodeInputTypeEnum.hidden] }
          ]
        }
      ]
    });

    await expect(validateSystemToolWorkflowAssociation('app-id')).resolves.toBeUndefined();
  });

  it.each([
    FlowNodeInputTypeEnum.fileSelect,
    FlowNodeInputTypeEnum.selectDataset,
    FlowNodeInputTypeEnum.selectDatasetParamsModal,
    FlowNodeInputTypeEnum.settingDatasetQuotePrompt,
    FlowNodeInputTypeEnum.selectLLMModel,
    FlowNodeInputTypeEnum.settingLLMModel,
    FlowNodeInputTypeEnum.customVariable,
    FlowNodeInputTypeEnum.addInputParam
  ])('rejects unsupported input type %s', async (renderType) => {
    mocks.getAppLatestVersion.mockResolvedValueOnce({
      versionId: 'published-version',
      nodes: createNodes([renderType])
    });

    await expect(validateSystemToolWorkflowAssociation('app-id')).rejects.toThrow(
      '系统工具暂不支持关联包含文件、知识库、模型或外部动态输入的工作流'
    );
  });

  it('does not allow a legacy workflow without a published version to be newly linked', async () => {
    mocks.getAppLatestVersion.mockResolvedValueOnce({
      nodes: createNodes([FlowNodeInputTypeEnum.input])
    });

    await expect(validateSystemToolWorkflowAssociation('app-id')).rejects.toMatchObject({
      name: 'UserConfigError',
      message: 'app:custom_plugin_associated_plugin_unpublished'
    });
  });

  it('rejects a missing workflow app', async () => {
    mocks.findAppById.mockResolvedValueOnce(null);

    await expect(validateSystemToolWorkflowAssociation('missing-app')).rejects.toThrow(
      'Workflow app not found'
    );
    expect(mocks.getAppLatestVersion).not.toHaveBeenCalled();
  });
});

describe('workflow tool internal inputs', () => {
  it('decodes legacy form values and keeps internal inputs out of the query', () => {
    const nodes: RuntimeNodeItemType[] = [
      {
        nodeId: 'tool-input',
        name: 'Tool inputs',
        flowNodeType: FlowNodeTypeEnum.pluginInput,
        inputs: [
          {
            key: 'internal',
            label: 'Internal',
            defaultValue: 'internal default',
            renderTypeList: [FlowNodeInputTypeEnum.hidden]
          },
          {
            key: 'query',
            label: 'Query',
            value: 'old query',
            renderTypeList: [FlowNodeInputTypeEnum.input]
          },
          {
            key: 'pin',
            label: 'PIN',
            renderTypeList: [FlowNodeInputTypeEnum.password]
          },
          {
            key: 'legacyJson',
            label: 'Legacy JSON',
            valueType: WorkflowIOValueTypeEnum.any,
            renderTypeList: [FlowNodeInputTypeEnum.JSONEditor]
          },
          {
            key: 'legacyNull',
            label: 'Legacy null',
            valueType: WorkflowIOValueTypeEnum.any,
            renderTypeList: [FlowNodeInputTypeEnum.JSONEditor],
            value: null,
            defaultValue: 'configured default'
          }
        ],
        outputs: []
      }
    ];

    const runtimeNodes = updateWorkflowToolInputByVariables({
      nodes,
      variables: {
        internal: 'external value',
        query: 'new query',
        pin: '123456',
        legacyJson: 'false',
        legacyNull: 'null'
      },
      inputFormat: 'legacyForm'
    });
    const runtimeInput = runtimeNodes[0].inputs;

    expect(runtimeInput).toEqual([
      expect.objectContaining({ key: 'internal', value: 'internal default' }),
      expect.objectContaining({ key: 'query', value: 'new query' }),
      expect.objectContaining({ key: 'pin', value: '123456' }),
      expect.objectContaining({ key: 'legacyJson', value: false }),
      expect.objectContaining({ key: 'legacyNull', value: 'configured default' })
    ]);

    const query = serverGetWorkflowToolRunUserQuery({
      pluginInputs: runtimeInput,
      variables: { internal: 'external value', query: 'new query' }
    });
    expect(JSON.stringify(query.value)).not.toContain('internal');
  });
});
