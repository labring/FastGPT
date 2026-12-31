import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { AppFormEditFormType } from '@fastgpt/global/core/app/formEdit/type';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { SelectedDatasetType } from '@fastgpt/global/core/workflow/type/io';
import type { dispatchDatasetSearch } from '@fastgpt/service/core/workflow/dispatch/dataset/search';
import { createNodeSummary } from '@fastgpt/service/core/workflow/dispatch/utils/summary';

/**
 * 检索调度共享夹具。
 *
 * 入参与调度 props 的类型直接取自生产 dispatch 签名，测试不再另写一份残缺结构，
 * 也不需要用 `as any` 绕过类型检查：新增字段时由编译器提示补齐。
 */
export type DatasetSearchDispatchProps = Parameters<typeof dispatchDatasetSearch>[0];
export type DatasetSearchNodeParams = DatasetSearchDispatchProps['params'];

/** Agent 工具检索入参：与应用表单的知识库检索参数同源。 */
export type AgentDatasetParams = AppFormEditFormType['dataset'];

/** 构造检索节点运行时节点：字段与 RuntimeNodeItemType 必填项一致。 */
export const createDatasetSearchRuntimeNode = (
  overrides: Partial<RuntimeNodeItemType> = {}
): RuntimeNodeItemType => ({
  nodeId: 'node_dataset_search',
  name: 'Dataset Search',
  flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
  inputs: [],
  outputs: [],
  ...overrides
});

/** 构造知识库选择项：SelectedDatasetType 要求名称与向量模型信息齐备。 */
export const createSelectedDataset = (
  overrides: Partial<SelectedDatasetType> = {}
): SelectedDatasetType => ({
  datasetId: 'dataset_1',
  name: 'Dataset A',
  vectorModel: { model: 'embedding-model' },
  ...overrides
});

/** 检索节点入参：补齐全部必填字段，用例只写差异项。 */
export const createDatasetSearchParams = (
  overrides: Partial<DatasetSearchNodeParams> = {}
): DatasetSearchNodeParams => ({
  [NodeInputKeyEnum.datasetSelectList]: [],
  [NodeInputKeyEnum.datasetSimilarity]: 0.4,
  [NodeInputKeyEnum.datasetMaxTokens]: 5000,
  [NodeInputKeyEnum.datasetSearchMode]: DatasetSearchModeEnum.embedding,
  [NodeInputKeyEnum.datasetSearchUsingReRank]: false,
  [NodeInputKeyEnum.datasetSearchUsingExtensionQuery]: false,
  [NodeInputKeyEnum.datasetSearchExtensionBg]: '',
  [NodeInputKeyEnum.collectionFilterMatch]: undefined,
  ...overrides
});

/** 检索节点调度 props：字段与 ModuleDispatchProps 必填项一致。 */
export const createDatasetSearchDispatchProps = ({
  params,
  ...overrides
}: {
  params?: Partial<DatasetSearchNodeParams>;
} & Partial<Omit<DatasetSearchDispatchProps, 'params'>>): DatasetSearchDispatchProps => {
  const node = createDatasetSearchRuntimeNode();
  return {
    timezone: 'UTC',
    runningAppInfo: {
      sourceType: ChatSourceTypeEnum.app,
      sourceId: 'app_1',
      teamId: 'team_1',
      tmbId: 'owner_tmb',
      name: 'Test App'
    },
    runningUserInfo: {
      username: 'member',
      teamName: 'Team 1',
      memberName: 'Member',
      contact: '',
      teamId: 'team_1',
      tmbId: 'member_tmb'
    },
    uid: 'member_uid_1',
    chatId: 'chat_1',
    responseChatItemId: 'item_1',
    histories: [],
    query: [],
    stream: false,
    externalProvider: {},
    node,
    runtimeNodes: [node],
    runtimeNodesMap: new Map([[node.nodeId, node]]),
    runtimeEdges: [],
    params: createDatasetSearchParams(params),
    usagePush: () => {},
    nodeSummary: createNodeSummary(),
    ...overrides
  };
};

/** Agent 工具检索参数：与应用表单同源的完整结构。 */
export const createAgentDatasetParams = (
  overrides: Partial<AgentDatasetParams> = {}
): AgentDatasetParams => ({
  datasets: [],
  searchMode: DatasetSearchModeEnum.embedding,
  ...overrides
});

/** 构造类型完整的 LLM 模型数据：测试不再用 as any 强转残缺对象。 */
export const createTestLLMModelData = (
  overrides: Partial<LLMModelDataType> = {}
): LLMModelDataType => ({
  modelId: '68ad85a7463006c963799a43',
  provider: 'openai',
  model: 'gpt-main',
  name: 'gpt-main name',
  type: ModelTypeEnum.llm,
  scope: ModelScopeEnum.system,
  isActive: true,
  config: {
    maxContext: 1000,
    maxResponse: 1000,
    quoteMaxToken: 1000,
    reasoning: false,
    reasoningEffort: false
  },
  ...overrides
});
