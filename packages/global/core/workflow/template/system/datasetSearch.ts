import {
  datasetQuoteValueDesc,
  datasetSelectValueDesc,
  datasetTagFilterValueDesc,
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum
} from '../../node/constant';
import { type FlowNodeTemplateType } from '../../type/node';
import {
  WorkflowIOValueTypeEnum,
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  FlowNodeTemplateTypeEnum
} from '../../constants';
import { Input_Template_Dataset_Tag_Filter_Version, Input_Template_UserChatInput } from '../input';
import { DatasetSearchModeEnum } from '../../../dataset/constants';
import { rerankCandidateNumRange } from '../../../dataset/search/utils';
import { i18nT } from '../../../../common/i18n/utils';
import { Output_Template_Error_Message } from '../output';

export const Dataset_SEARCH_DESC = i18nT('workflow:template.dataset_search_intro');

export const DatasetSearchModule: FlowNodeTemplateType = {
  id: FlowNodeTypeEnum.datasetSearchNode,
  templateType: FlowNodeTemplateTypeEnum.ai,
  flowNodeType: FlowNodeTypeEnum.datasetSearchNode,
  showSourceHandle: true,
  showTargetHandle: true,
  avatar: 'core/workflow/template/datasetSearch',
  avatarLinear: 'core/workflow/template/datasetSearchLinear',
  colorSchema: 'blueLight',
  name: i18nT('workflow:template.dataset_search'),
  intro: Dataset_SEARCH_DESC,
  showStatus: true,
  isTool: true,
  catchError: false,
  courseUrl: '/guide/build/workflow/nodes/dataset_search',
  version: '4.17.0',
  inputs: [
    {
      key: NodeInputKeyEnum.datasetSelectList,
      renderTypeList: [FlowNodeInputTypeEnum.selectDataset, FlowNodeInputTypeEnum.reference],
      label: i18nT('common:core.module.input.label.Select dataset'),
      value: [],
      valueType: WorkflowIOValueTypeEnum.selectDataset,
      required: true,
      valueDesc: datasetSelectValueDesc
    },
    {
      key: NodeInputKeyEnum.datasetSimilarity,
      renderTypeList: [FlowNodeInputTypeEnum.selectDatasetParamsModal],
      label: '',
      value: 0.4,
      valueType: WorkflowIOValueTypeEnum.number
    },
    // setting from modal
    {
      key: NodeInputKeyEnum.datasetMaxTokens,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      value: 5000,
      valueType: WorkflowIOValueTypeEnum.number
    },
    {
      key: NodeInputKeyEnum.datasetSearchMode,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string,
      value: DatasetSearchModeEnum.embedding
    },
    {
      key: NodeInputKeyEnum.datasetSearchEmbeddingWeight,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.number,
      value: 0.5
    },
    // Rerank
    {
      key: NodeInputKeyEnum.datasetSearchUsingReRank,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: false
    },
    {
      key: NodeInputKeyEnum.datasetSearchRerankModelId,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    {
      key: NodeInputKeyEnum.datasetSearchRerankWeight,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.number,
      value: 0.5
    },
    {
      key: NodeInputKeyEnum.datasetSearchRerankCandidateNum,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.number,
      value: rerankCandidateNumRange.default
    },
    // Query Extension
    {
      key: NodeInputKeyEnum.datasetSearchUsingExtensionQuery,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: false
    },
    {
      key: NodeInputKeyEnum.datasetSearchExtensionModelId,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string
    },
    {
      key: NodeInputKeyEnum.datasetSearchExtensionBg,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.string,
      value: ''
    },

    {
      key: NodeInputKeyEnum.authTmbId,
      renderTypeList: [FlowNodeInputTypeEnum.hidden],
      label: '',
      valueType: WorkflowIOValueTypeEnum.boolean,
      value: false
    },
    {
      ...Input_Template_UserChatInput,
      label: i18nT('workflow:search_query'),
      key: NodeInputKeyEnum.datasetSearchInput,
      valueType: WorkflowIOValueTypeEnum.arrayString,
      toolDescription: i18nT('workflow:content_to_search')
    },
    Input_Template_Dataset_Tag_Filter_Version,
    {
      key: NodeInputKeyEnum.collectionFilterMatch,
      renderTypeList: [
        FlowNodeInputTypeEnum.datasetTagFilter,
        FlowNodeInputTypeEnum.datasetTagFilterAuto,
        FlowNodeInputTypeEnum.off,
        FlowNodeInputTypeEnum.reference
      ],
      label: i18nT('workflow:tag_filter'),
      valueType: WorkflowIOValueTypeEnum.string,
      isPro: true,
      description: i18nT('workflow:tag_filter_description'),
      valueDesc: datasetTagFilterValueDesc
    },
    {
      key: NodeInputKeyEnum.collectionFilterModelId,
      renderTypeList: [FlowNodeInputTypeEnum.selectLLMModel],
      label: i18nT('workflow:collection_filter_model'),
      description: i18nT('workflow:collection_filter_model_tip'),
      valueType: WorkflowIOValueTypeEnum.string,
      isPro: true,
      canAgentGenerated: false
    }
  ],
  outputs: [
    {
      id: NodeOutputKeyEnum.datasetQuoteQA,
      key: NodeOutputKeyEnum.datasetQuoteQA,
      label: i18nT('common:core.module.Dataset quote.label'),
      description: i18nT('workflow:special_array_format'),
      type: FlowNodeOutputTypeEnum.static,
      valueType: WorkflowIOValueTypeEnum.datasetQuote,
      valueDesc: datasetQuoteValueDesc
    },
    Output_Template_Error_Message
  ]
};
