import DatasetParamsModal from '@/components/core/app/DatasetParamsModal';
import SearchParamsTip from '@/components/core/dataset/SearchParamsTip';
import { AppContext } from '@/pageComponents/app/detail/context';
import { Flex, useDisclosure } from '@chakra-ui/react';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { useTranslation } from 'next-i18next';
import React, { useMemo } from 'react';
import { useContextSelector } from 'use-context-selector';
import { normalizeSelectedDatasets } from '@fastgpt/global/common/workflow/input';
import { NodeInputKeyEnum, WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { DatasetTypeEnum } from '@fastgpt/global/core/dataset/constants';
import { hasMultipleDatasetEmbeddingModels } from '@fastgpt/global/core/dataset/search/utils';
import { isSingleExternalDatasetOnly } from '@/web/core/dataset/search';
import type {
  FlowNodeInputItemType,
  SelectedDatasetType
} from '@fastgpt/global/core/workflow/type/io';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { useNode, useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { datasetSearchUsesLegacyFilter } from '@/global/core/workflow/datasetFilter';
import { useWorkflowQuoteLimit } from '../../../../hooks/useWorkflowQuoteLimit';
import type { RenderInputProps } from '../type';
import { useReference } from './Reference';
import {
  getDatasetSearchParamInputs,
  getDatasetSearchParams,
  getStaticDatasetIds
} from './SelectDatasetParams.utils';

const emptyInputs: FlowNodeInputItemType[] = [];

const SelectDatasetParam = ({ nodeId }: RenderInputProps) => {
  const nodeActions = useNodeActions(nodeId);
  const currentInputs =
    useNode<FlowNodeInputItemType[]>(nodeId, (node) => node?.data.inputs) ?? emptyInputs;
  const appId = useContextSelector(AppContext, (v) => v.appId);
  const llmMaxQuoteContext = useWorkflowQuoteLimit();
  const { feConfigs } = useSystemStore();
  const { referenceList } = useReference({
    nodeId,
    valueType: WorkflowIOValueTypeEnum.any
  });
  // 与画布卡片同源判断过滤版本：旧版节点未升级时，弹窗不开放新模式入口。
  const isLegacyTagFilter = useMemo(
    () => datasetSearchUsesLegacyFilter(currentInputs),
    [currentInputs]
  );
  const { t } = useTranslation();
  const data = useMemo(() => {
    const getValue = (key: string) => currentInputs.find((input) => input.key === key)?.value;
    return getDatasetSearchParams(
      [
        NodeInputKeyEnum.datasetSearchMode,
        NodeInputKeyEnum.datasetSearchEmbeddingWeight,
        NodeInputKeyEnum.datasetMaxTokens,
        NodeInputKeyEnum.datasetSimilarity,
        NodeInputKeyEnum.datasetSearchUsingReRank,
        NodeInputKeyEnum.datasetSearchRerankModelId,
        NodeInputKeyEnum.datasetSearchRerankModel,
        NodeInputKeyEnum.datasetSearchRerankWeight,
        NodeInputKeyEnum.datasetSearchUsingExtensionQuery,
        NodeInputKeyEnum.datasetSearchExtensionModelId,
        NodeInputKeyEnum.datasetSearchExtensionModel,
        NodeInputKeyEnum.datasetSearchExtensionBg,
        NodeInputKeyEnum.collectionFilterMatch
      ].map((key) => ({ key, value: getValue(key) })) as Pick<
        FlowNodeInputItemType,
        'key' | 'value'
      >[]
    );
  }, [currentInputs]);

  const datasetsInput = useMemo(
    () => currentInputs.find((input) => input.key === NodeInputKeyEnum.datasetSelectList),
    [currentInputs]
  );
  const { hasMultiEmbeddingModels, hasExternalDataset, isSingleExternalOnly } = useMemo(() => {
    const selected = Array.isArray(datasetsInput?.value)
      ? (datasetsInput.value as SelectedDatasetType[])
      : [];
    const normalized = normalizeSelectedDatasets(selected);
    const externalSelected = normalized.some((d) => d?.type === DatasetTypeEnum.externalDataset);
    return {
      hasMultiEmbeddingModels: hasMultipleDatasetEmbeddingModels(normalized),
      hasExternalDataset: externalSelected,
      isSingleExternalOnly: isSingleExternalDatasetOnly(normalized)
    };
  }, [datasetsInput]);
  const datasetIds = useMemo(() => getStaticDatasetIds(datasetsInput), [datasetsInput]);

  const { isOpen, onOpen, onClose } = useDisclosure();

  if (isSingleExternalOnly) return null;

  return (
    <>
      {/* label */}
      <Flex alignItems={'center'} mb={3} fontWeight={'medium'} color={'myGray.600'}>
        {t('common:core.dataset.search.Params Setting')}
        <MyIcon
          name={'common/settingLight'}
          ml={2}
          w={'16px'}
          cursor={'pointer'}
          _hover={{
            color: 'primary.600'
          }}
          onClick={onOpen}
        />
      </Flex>
      <SearchParamsTip
        searchMode={data.searchMode}
        similarity={data.similarity}
        limit={data.limit}
        usingReRank={data.usingReRank}
        hasMultiEmbeddingModels={hasMultiEmbeddingModels}
        hasExternalDataset={hasExternalDataset}
        usingExtensionQuery={data.datasetSearchUsingExtensionQuery}
        queryExtensionModel={data.datasetSearchExtensionModelId}
        // 旧版节点的过滤值由旧编辑器维护，摘要不展示三态（避免把有效旧值显示成关闭）。
        showTagFilter={!!feConfigs?.isPlus && !isLegacyTagFilter}
        collectionFilterMatch={data.collectionFilterMatch}
      />

      {isOpen && (
        <DatasetParamsModal
          {...data}
          appId={appId || undefined}
          maxTokens={llmMaxQuoteContext}
          hasMultiEmbeddingModels={hasMultiEmbeddingModels}
          hasExternalDataset={hasExternalDataset}
          showTagFilter={!!feConfigs?.isPlus}
          isLegacyTagFilter={isLegacyTagFilter}
          canSwitchTagFilterMode
          autoTagFilterTip={t('workflow:tag_filter_auto_tip')}
          datasetIds={datasetIds}
          tagFilterReferenceList={referenceList}
          onClose={onClose}
          onSuccess={(e) => {
            // 记录级增改：以派发瞬间的 inputs 为基准合并后一次提交，避免逐条提交产生多条历史。
            nodeActions?.updateNode((current) => {
              const nextInputs = [...current.inputs];
              getDatasetSearchParamInputs({ inputs: current.inputs, values: e }).forEach(
                (input) => {
                  const index = nextInputs.findIndex((item) => item.key === input.key);
                  if (index >= 0) nextInputs[index] = input;
                  else nextInputs.push(input);
                }
              );
              return { inputs: nextInputs };
            });
          }}
        />
      )}
    </>
  );
};

export default React.memo(SelectDatasetParam);
