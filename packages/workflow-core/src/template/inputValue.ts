import { mapSelectedDatasetsToIds } from '@fastgpt/global/common/workflow/input';
import {
  getSelectedInputRenderType,
  getWorkflowDatasetFilterInputKind,
  isLegacyWorkflowDatasetFilterReference,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import { formatCollectionFilterMatchParam } from '@fastgpt/global/core/dataset/search/tagFilter/normalizer';
import { parseDatasetTagFilterValue } from '@fastgpt/global/core/dataset/search/tagFilter/type';
import {
  FlowNodeInputTypeEnum,
  type FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { SystemToolSecretInputTypeEnum } from '@fastgpt/global/core/app/tool/systemTool/constants';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import type { NodeInputAutomationMeta } from '@fastgpt/global/core/workflow/template/type';
import { getNodeInputValueSchema } from './valueSchema';

/** 校验识别引用控件和旧版整项标签筛选引用，其他控件的字面量数组保留原义。 */
export const isWorkflowInputReferenceForValidation = ({
  input,
  flowNodeType,
  value
}: {
  input: FlowNodeInputItemType;
  flowNodeType: FlowNodeTypeEnum;
  value: unknown;
}) =>
  nodeInputIsReference(input) ||
  (getWorkflowDatasetFilterInputKind(input, flowNodeType) === 'direct' &&
    isLegacyWorkflowDatasetFilterReference(value));

/**
 * 将编辑态输入投影为校验使用的运行时值，不修改原对象。
 * 标签过滤空条件视为空字符串；平台授权移除不消费的 value，兼容旧表单残留。
 * 手动凭证及其他字段保留原样，继续由严格 Schema 校验。
 * selectDataset 仅在目标 Schema 声明元素为字符串 ID 时投影为 ID 列表，避免系统节点对象数组契约错配。
 */
export const getWorkflowInputValueForValidation = ({
  input,
  value,
  automationMeta
}: {
  input: FlowNodeInputItemType;
  value: unknown;
  automationMeta?: NodeInputAutomationMeta;
}): unknown => {
  if (
    input.key === NodeInputKeyEnum.systemInputConfig &&
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'type' in value &&
    (value.type === SystemToolSecretInputTypeEnum.system ||
      value.type === SystemToolSecretInputTypeEnum.team) &&
    'value' in value
  ) {
    const { value: _unusedValue, ...config } = value;
    return config;
  }
  if (
    input.key === NodeInputKeyEnum.collectionFilterMatch ||
    getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.datasetTagFilter
  ) {
    const parsedTagFilter = parseDatasetTagFilterValue(value);
    if (parsedTagFilter) {
      return formatCollectionFilterMatchParam({ value: parsedTagFilter }) ?? '';
    }
  }
  if (
    getSelectedInputRenderType(input) === FlowNodeInputTypeEnum.selectDataset &&
    Array.isArray(value)
  ) {
    const valueSchema = getNodeInputValueSchema({ input, automationMeta });
    const items = valueSchema?.items;
    if (
      items !== null &&
      typeof items === 'object' &&
      !Array.isArray(items) &&
      'type' in items &&
      items.type === 'string'
    ) {
      return mapSelectedDatasetsToIds(value);
    }
  }
  return value;
};
