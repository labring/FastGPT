import { describe, expect, it, vi } from 'vitest';
import { buildAgentExportWorkflow } from '@/pageComponents/app/detail/Edit/ChatAgent/export';
import { parseDashboardImportConfig } from '@/pageComponents/dashboard/agent/utils/appTemplateParse';
import { filterSensitiveChatConfig } from '@/web/core/workflow/utils';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import type { SelectedToolItemType } from '@fastgpt/global/core/app/formEdit/type';
import { AgentToolInputModeEnum } from '@fastgpt/global/core/app/tool/constants';
import { getDefaultAppForm } from '@fastgpt/global/core/app/utils';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { storeNodes2RuntimeNodes } from '@fastgpt/global/common/workflow/runtime';
import {
  getWorkflowEntryNodeIds,
  storeEdges2RuntimeEdges
} from '@fastgpt/global/core/workflow/runtime/utils';
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { runGraph } from '@fastgpt/service/test/core/workflow/dispatch/testUtils/workflowGraph';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';

const t = (key: string) => key;
const reference = { ref: [VARIABLE_NODE_ID, 'token'] as [string, string] };
const legacySecret = { value: 'old-plain', secret: 'old-cipher' };
const mixedReference = { ...reference, value: 'mixed-reference-secret' };
const headers = {
  plaintext: { value: 'header-plain' },
  ciphertext: { secret: 'header-cipher' },
  legacy: legacySecret,
  mixed: mixedReference,
  reference
};
const dataset = { datasetId: 'test-dataset', name: 'Dataset', vectorModel: { model: 'embed' } };
const datasetReference = [VARIABLE_NODE_ID, 'datasets'];
const prompt = 'Run {{@plugin:system:search@}} with {{@skill:team:triage@}}';

const createTool = (tool: Partial<SelectedToolItemType>): SelectedToolItemType => ({
  id: 'systemTool-search',
  source: 'system',
  name: 'Search',
  version: '',
  flowNodeType: FlowNodeTypeEnum.tool,
  inputs: [],
  outputs: [],
  ...tool
});

const createForm = () => {
  const form = getDefaultAppForm();
  form.aiSettings.systemPrompt = prompt;
  form.selectedAgentSkills = [{ skillId: 'triage', name: 'Triage', description: '' }];
  form.dataset = {
    ...form.dataset,
    datasets: [dataset],
    authTmbId: true,
    searchMode: DatasetSearchModeEnum.mixedRecall,
    similarity: 0.76,
    limit: 1234,
    embeddingWeight: 0.8,
    usingReRank: true,
    rerankModelId: 'rerank',
    rerankWeight: 0.6,
    rerankCandidateNum: 32,
    datasetSearchUsingExtensionQuery: true,
    datasetSearchExtensionModelId: 'extension-model',
    datasetSearchExtensionBg: 'Expand with related terms'
  };
  form.selectedTools = [
    createTool({
      inputs: [
        {
          key: 'query',
          label: 'Query',
          renderTypeList: [FlowNodeInputTypeEnum.agentGenerated, FlowNodeInputTypeEnum.input],
          selectedType: FlowNodeInputTypeEnum.agentGenerated,
          value: 'stale-query'
        },
        {
          key: 'priority',
          label: 'Priority',
          renderTypeList: [FlowNodeInputTypeEnum.input],
          value: 'normal'
        },
        {
          key: 'dataset',
          label: 'Dataset',
          renderTypeList: [FlowNodeInputTypeEnum.selectDataset],
          value: [dataset]
        },
        {
          key: 'datasetReference',
          label: 'Shared dataset',
          renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.reference,
          value: datasetReference
        },
        ...Object.entries({
          password: 'password-raw',
          plain: { value: 'password-plain' },
          cipher: { secret: 'password-cipher' },
          legacy: legacySecret,
          mixedReference,
          badReference: { ref: ['node', ''] },
          passwordReference: reference
        }).map(([key, value]) => ({
          key,
          label: key,
          renderTypeList: [FlowNodeInputTypeEnum.password],
          value
        })),
        {
          key: NodeInputKeyEnum.systemInputConfig,
          label: '',
          renderTypeList: [FlowNodeInputTypeEnum.hidden],
          inputList: [
            ...['raw', 'plain', 'cipher', 'legacy', 'reference', 'mixed'].map((key) => ({
              key,
              label: key,
              inputType: 'secret' as const
            })),
            { key: 'retry', label: 'Retries', inputType: 'numberInput' },
            { key: 'active', label: 'Active', inputType: 'switch' }
          ],
          value: {
            type: 'manual',
            value: {
              raw: 'system-raw',
              plain: { value: 'system-plain' },
              cipher: { secret: 'system-cipher' },
              legacy: legacySecret,
              mixed: mixedReference,
              reference,
              retry: { value: 0 },
              active: { value: false }
            }
          }
        }
      ]
    }),
    createTool({
      id: 'missing-tool',
      rawInputs: [{ key: 'priority', mode: AgentToolInputModeEnum.manual }],
      pluginData: { error: 'plugin.not_found' },
      config: {
        priority: 'low',
        business: { value: 'ordinary' },
        businessList: [{ label: 'ordinary' }],
        dataset: [{ datasetId: dataset.datasetId }],
        datasetReference,
        savedPassword: { secret: 'saved-password' },
        legacyPassword: legacySecret,
        passwordReference: reference,
        [NodeInputKeyEnum.systemInputConfig]: { type: 'manual', value: headers },
        [NodeInputKeyEnum.headerSecret]: headers
      },
      toolConfig: {
        httpToolSet: {
          baseUrl: 'https://example.test',
          toolList: [{ name: 'lookup', description: '', path: '/lookup', method: 'GET' }]
        }
      }
    })
  ];
  // 模拟历史工具快照的混合凭据，当前配置 Schema 禁止继续写入这种格式。
  const toolSet = form.selectedTools[1].toolConfig?.httpToolSet;
  if (toolSet && 'toolList' in toolSet) {
    Object.assign(toolSet, { headerSecret: headers });
    Object.assign(toolSet.toolList?.[0] ?? {}, { headerSecret: { auth: legacySecret } });
  }
  form.chatConfig.variables = [
    {
      key: 'static',
      label: 'Static',
      type: VariableInputEnum.password,
      description: '',
      defaultValue: legacySecret
    },
    {
      key: 'linked',
      label: 'Linked',
      type: VariableInputEnum.password,
      description: '',
      defaultValue: reference
    },
    {
      key: 'name',
      label: 'Name',
      type: VariableInputEnum.input,
      description: '',
      defaultValue: 'Guest'
    }
  ];
  return form;
};

const getAgentInput = (
  workflow: Pick<ReturnType<typeof buildAgentExportWorkflow>, 'nodes'>,
  key: NodeInputKeyEnum
): unknown =>
  workflow.nodes
    .find((node) => node.flowNodeType === FlowNodeTypeEnum.agent)
    ?.inputs.find((input) => input.key === key)?.value;

describe('Agent V2 export', () => {
  it('passes the first user question to the Agent after importing a JSON export', async () => {
    const exported = buildAgentExportWorkflow({
      appForm: getDefaultAppForm(),
      filterSensitiveInfo: true,
      t
    });
    const { workflow } = await parseDashboardImportConfig({
      config: JSON.parse(JSON.stringify({ ...exported, type: AppTypeEnum.chatAgent })),
      scene: 'agent',
      t
    });
    const question = 'What is the order status?';
    const dispatchAgent = vi.spyOn(callbackMap, FlowNodeTypeEnum.agent).mockResolvedValue({});
    try {
      await runGraph({
        nodes: storeNodes2RuntimeNodes(workflow.nodes, getWorkflowEntryNodeIds(workflow.nodes)),
        edges: storeEdges2RuntimeEdges(workflow.edges),
        overrides: { query: [{ text: { content: question } }], chatConfig: workflow.chatConfig }
      });
      expect(dispatchAgent).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          params: expect.objectContaining({ [NodeInputKeyEnum.userChatInput]: question })
        })
      );
    } finally {
      dispatchAgent.mockRestore();
    }
  });

  it('exports current settings and keeps credential values with filtering turned off', () => {
    const form = createForm();
    const workflow = buildAgentExportWorkflow({ appForm: form, filterSensitiveInfo: false, t });

    expect(workflow.nodes.map(({ flowNodeType }) => flowNodeType)).toEqual([
      'workflowStart',
      'agent'
    ]);
    expect(workflow.edges).toEqual([
      expect.objectContaining({
        source: workflow.nodes[0].nodeId,
        target: workflow.nodes[1].nodeId
      })
    ]);
    expect(getAgentInput(workflow, NodeInputKeyEnum.datasetParams)).toMatchObject(form.dataset);
    expect(getAgentInput(workflow, NodeInputKeyEnum.selectedTools)).toMatchObject([
      { config: { dataset: [dataset], password: 'password-raw', legacy: legacySecret } },
      {
        config: {
          dataset: [{ datasetId: dataset.datasetId }],
          [NodeInputKeyEnum.headerSecret]: headers
        },
        toolConfig: { httpToolSet: { headerSecret: headers } }
      }
    ]);
    expect(workflow.chatConfig.variables).toEqual(form.chatConfig.variables);
  });

  it('filters a copy and reimports the export with references and ordinary settings', async () => {
    const form = createForm();
    const originalForm = structuredClone(form);
    const workflow = buildAgentExportWorkflow({ appForm: form, filterSensitiveInfo: true, t });
    const { datasets: _datasets, authTmbId: _authTmbId, ...tuning } = form.dataset;
    const exportedDatasetParams = JSON.parse(
      JSON.stringify(getAgentInput(workflow, NodeInputKeyEnum.datasetParams))
    );
    expect(exportedDatasetParams).toEqual({ ...tuning, datasets: [] });
    expect(getAgentInput(workflow, NodeInputKeyEnum.aiSystemPrompt)).toBe(prompt);
    expect(getAgentInput(workflow, NodeInputKeyEnum.skills)).toEqual(form.selectedAgentSkills);

    const exportedTools = JSON.parse(
      JSON.stringify(getAgentInput(workflow, NodeInputKeyEnum.selectedTools))
    );
    expect(exportedTools).toEqual([
      {
        id: 'systemTool-search',
        name: 'Search',
        version: '',
        source: 'system',
        inputs: [
          { key: 'query', mode: 'agentGenerated' },
          { key: 'priority', mode: 'manual' }
        ],
        config: {
          priority: 'normal',
          dataset: [],
          datasetReference,
          passwordReference: reference,
          [NodeInputKeyEnum.systemInputConfig]: {
            type: 'manual',
            value: { reference, retry: { value: 0 }, active: { value: false } }
          }
        }
      },
      {
        id: 'missing-tool',
        name: 'Search',
        version: '',
        source: 'system',
        inputs: [{ key: 'priority', mode: 'manual' }],
        config: {
          priority: 'low',
          business: { value: 'ordinary' },
          businessList: [{ label: 'ordinary' }],
          dataset: [],
          datasetReference,
          passwordReference: reference,
          [NodeInputKeyEnum.systemInputConfig]: { type: 'manual', value: { reference } },
          [NodeInputKeyEnum.headerSecret]: { reference }
        },
        toolConfig: {
          httpToolSet: {
            baseUrl: 'https://example.test',
            toolList: [{ name: 'lookup', description: '', path: '/lookup', method: 'GET' }],
            headerSecret: { reference }
          }
        }
      }
    ]);

    const chatConfig = filterSensitiveChatConfig(workflow.chatConfig);
    expect(chatConfig.variables).toEqual([
      { key: 'static', label: 'Static', type: VariableInputEnum.password, description: '' },
      {
        key: 'linked',
        label: 'Linked',
        type: VariableInputEnum.password,
        description: '',
        defaultValue: reference
      },
      {
        key: 'name',
        label: 'Name',
        type: VariableInputEnum.input,
        description: '',
        defaultValue: 'Guest'
      }
    ]);
    const { appType, workflow: imported } = await parseDashboardImportConfig({
      config: JSON.parse(JSON.stringify({ ...workflow, chatConfig, type: AppTypeEnum.chatAgent })),
      scene: 'agent',
      t
    });
    expect(appType).toBe(AppTypeEnum.chatAgent);
    expect(getAgentInput(imported, NodeInputKeyEnum.datasetParams)).toEqual(exportedDatasetParams);
    expect(form).toEqual(originalForm);
  });
});
