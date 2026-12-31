import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { DeepReadonly } from '@fastgpt/global/core/workflow/editor/types';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { DatasetTagFilterVersionEnum } from '@fastgpt/global/core/dataset/constants';
import { resolveDatasetTagFilterVersion } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import { Input_Template_Dataset_Tag_Filter_Version } from '@fastgpt/global/core/workflow/template/input';
import { collectionFilterModelInputKeys } from '@fastgpt/global/core/workflow/model/constants';
import type { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { isWorkflowSystemModelInput } from '@fastgpt/global/common/workflow/model/parse';

/** 从节点输入读取唯一的过滤版本来源，不检查 collectionFilterMatch 的值形状。 */
export const getDatasetSearchFilterVersion = (
  inputs: readonly DeepReadonly<FlowNodeInputItemType>[]
) =>
  resolveDatasetTagFilterVersion({
    version: inputs.find((input) => input.key === NodeInputKeyEnum.collectionFilterVersion)?.value,
    filterValue: inputs.find((input) => input.key === NodeInputKeyEnum.collectionFilterMatch)?.value
  });

export const datasetSearchUsesLegacyFilter = (inputs: FlowNodeInputItemType[]) =>
  getDatasetSearchFilterVersion(inputs) === DatasetTagFilterVersionEnum.legacy;

/**
 * 标签过滤模型输入框是否隐藏：只有自动过滤生效时才需要标签模型。
 * 稳定 ID 与旧名两个通道都按同一份判定，导入场景残留旧名键时不再多出一个模型选择器。
 * 判定只作用于知识库检索节点的系统槽位：外部工具可以自由声明同名参数，
 * 隐藏它们会让必填输入在画布上无从填写，而校验层仍要求该参数有值。
 */
export const isCollectionFilterModelInputHidden = ({
  input,
  isAutoCollectionFilter,
  flowNodeType
}: {
  input: FlowNodeInputItemType;
  isAutoCollectionFilter: boolean;
  flowNodeType?: FlowNodeTypeEnum;
}) => {
  if (isAutoCollectionFilter) return false;
  if (!flowNodeType) return false;
  return (
    collectionFilterModelInputKeys.includes(input.key) &&
    isWorkflowSystemModelInput({ node: { flowNodeType }, input })
  );
};

/** 替换筛选配置和版本参数，保留其余输入的顺序和值。 */
export const upgradeLegacyDatasetSearchInputs = ({
  inputs,
  filterInput
}: {
  inputs: readonly DeepReadonly<FlowNodeInputItemType>[];
  filterInput: FlowNodeInputItemType;
}) => {
  if (filterInput.key !== NodeInputKeyEnum.collectionFilterMatch) {
    throw new Error('Dataset search filter upgrade received an invalid filter input');
  }
  const structuredVersionInput = {
    ...Input_Template_Dataset_Tag_Filter_Version,
    value: DatasetTagFilterVersionEnum.structured
  };
  return inputs
    .filter(
      (input) =>
        input.key !== NodeInputKeyEnum.collectionFilterVersion &&
        input.key !== NodeInputKeyEnum.collectionFilterMatch
    )
    .concat(structuredVersionInput, filterInput);
};
