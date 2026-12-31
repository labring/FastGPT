import {
  DatasetCollectionTagTypeEnum,
  DatasetTagFilterFieldEnum,
  UI_SUPPORTED_TAG_TYPES,
  tagFilterOperators,
  createTimeOperators,
  collectionIdOperators
} from '../../constants';
import { UNKNOWN_ENUM_VALUE } from '../../../../common/zod/enum';
import type { DatasetCollectionTagType, DatasetTagType } from '../../type';
import {
  type DatasetTagFilterField,
  type DatasetTagFilterCondition,
  type DatasetTagFilterRawValue,
  type WorkflowTagFilterOption,
  type WorkflowTagFilterTagType,
  createEmptyTagFilterCondition,
  isWorkflowTagFilterTagType
} from './type';
import { isAutoDatasetTagFilterValue } from './normalizer';

/** 只由外部接口/适配下发的标签类型：不进条件行下拉，界面无入口创建。 */
export const isInterfaceOnlyTagFilterTagType = (tagType?: DatasetCollectionTagType) =>
  tagType === DatasetCollectionTagTypeEnum.string;

export const isTagFilterAttributeField = (field?: DatasetTagFilterField | string) =>
  field === DatasetTagFilterFieldEnum.createTime ||
  field === DatasetTagFilterFieldEnum.collectionId;

export const getTagFilterOpsByType = (tagType?: WorkflowTagFilterTagType) => {
  return tagType ? (tagFilterOperators[tagType] ?? []) : [];
};

/** 文件属性只暴露检索载荷能准确表达的操作符，其余字段按标签类型选择。 */
export const getTagFilterOpsByCondition = (condition: DatasetTagFilterCondition) => {
  if (condition.field === DatasetTagFilterFieldEnum.createTime) {
    return createTimeOperators;
  }
  if (condition.field === DatasetTagFilterFieldEnum.collectionId) {
    return collectionIdOperators;
  }
  return getTagFilterOpsByType(condition.tagType);
};

export const formatTagOptionKey = (tag: string, tagType: string) => `${tag}\0${tagType}`;

export const parseTagOptionKey = (value: string) => {
  const splitIndex = value.indexOf('\0');
  if (splitIndex < 0) return;
  return {
    tag: value.slice(0, splitIndex),
    tagType: value.slice(splitIndex + 1) as WorkflowTagFilterOption['tagType']
  };
};

/**
 * 多知识库标签下拉：各库 number/datetime/array 标签按「名称 + 类型」取交集。
 * 只在部分库出现、或同名不同类型的项不进入下拉。array 的 options 取并集去重。
 * string 只由接口下发，同样不进入下拉。
 */
export const intersectWorkflowTagOptions = (
  tagLists: Pick<DatasetTagType, 'tag' | 'tagType' | 'options' | 'fromMigration'>[][]
): WorkflowTagFilterOption[] => {
  if (tagLists.length === 0) return [];

  const datasetMaps = tagLists.map((list) => {
    const map = new Map<string, WorkflowTagFilterOption>();
    for (const item of list) {
      if (
        item.tagType === UNKNOWN_ENUM_VALUE ||
        !isWorkflowTagFilterTagType(item.tagType) ||
        isInterfaceOnlyTagFilterTagType(item.tagType)
      ) {
        continue;
      }
      const key = formatTagOptionKey(item.tag, item.tagType);
      const prev = map.get(key);
      const options = Array.from(
        new Set([...(prev?.options ?? []), ...(item.options ?? []).filter(Boolean)])
      );
      map.set(key, { tag: item.tag, tagType: item.tagType, options });
    }
    return map;
  });

  const [firstMap, ...restMaps] = datasetMaps;
  if (!firstMap) return [];

  const result: WorkflowTagFilterOption[] = [];
  for (const [key, option] of firstMap) {
    if (!restMaps.every((item) => item.has(key))) continue;
    const mergedOptions = new Set(option.options);
    for (const item of restMaps) {
      const other = item.get(key);
      other?.options.forEach((value) => mergedOptions.add(value));
    }
    result.push({
      tag: option.tag,
      tagType: option.tagType,
      options: Array.from(mergedOptions)
    });
  }
  return result;
};

const uiSupportedTagTypeSet = new Set<string>(UI_SUPPORTED_TAG_TYPES);

/**
 * 知识库变动时裁剪条件行：仅剔除能正面确认已失效的 UI 受管自定义标签行（number/datetime/array）。
 * 文件属性、未知 field、未选择标签的空行、接口下发的 string 及未知/缺省 tagType 一律原样保留；
 * 自动过滤的条件恒为空（检索时按用户问题生成），不参与裁剪；
 * 无行被裁剪时直接返回原对象引用，不剥离原始扩展字段与未知枚举值。
 */
export const pruneTagFilterConditions = (
  value: DatasetTagFilterRawValue,
  options: WorkflowTagFilterOption[]
): DatasetTagFilterRawValue => {
  // 自动模式不得注入空手动行，否则会破坏「自动过滤 conditions 恒为空」的契约。
  if (isAutoDatasetTagFilterValue(value)) return value;
  const valid = new Set(options.map((item) => formatTagOptionKey(item.tag, item.tagType)));
  const conditions = value.conditions.filter((condition) => {
    const { field, tag, tagType } = condition;
    if (
      field !== undefined &&
      field !== null &&
      field !== '' &&
      field !== DatasetTagFilterFieldEnum.tag
    ) {
      return true;
    }
    if (!tag || typeof tagType !== 'string' || !uiSupportedTagTypeSet.has(tagType)) return true;
    return valid.has(formatTagOptionKey(tag, tagType));
  });
  if (conditions.length === value.conditions.length && conditions.length > 0) {
    return value;
  }
  return {
    ...value,
    conditions: conditions.length > 0 ? conditions : [createEmptyTagFilterCondition()]
  };
};
