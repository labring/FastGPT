import { WorkflowIOValueTypeEnum } from '../../../constants';
import { FlowNodeInputTypeEnum } from '../../../node/constant';
import type { InteractiveContinuationMode, InteractivePromptPayload } from './type';

const VALID_WORKFLOW_IO_VALUE_TYPES = new Set<unknown>(Object.values(WorkflowIOValueTypeEnum));

const FORM_INPUT_DEFAULT_VALUE_TYPE_MAP: Partial<
  Record<FlowNodeInputTypeEnum, WorkflowIOValueTypeEnum>
> = {
  [FlowNodeInputTypeEnum.numberInput]: WorkflowIOValueTypeEnum.number,
  [FlowNodeInputTypeEnum.switch]: WorkflowIOValueTypeEnum.boolean,
  [FlowNodeInputTypeEnum.multipleSelect]: WorkflowIOValueTypeEnum.arrayString,
  [FlowNodeInputTypeEnum.timeRangeSelect]: WorkflowIOValueTypeEnum.arrayString,
  [FlowNodeInputTypeEnum.fileSelect]: WorkflowIOValueTypeEnum.arrayString,
  [FlowNodeInputTypeEnum.JSONEditor]: WorkflowIOValueTypeEnum.object
};

/** 表单输入控件的默认 IO 值类型（编辑器配置与运行时/读边界共享单一事实源）。 */
export const getFormInputDefaultValueType = (
  type?: FlowNodeInputTypeEnum | string
): WorkflowIOValueTypeEnum =>
  (typeof type === 'string'
    ? FORM_INPUT_DEFAULT_VALUE_TYPE_MAP[type as FlowNodeInputTypeEnum]
    : undefined) ?? WorkflowIOValueTypeEnum.string;

/** 归一化表单输入项的 valueType：合法枚举值原样保留，缺失或非法值按控件类型推导兜底。 */
export const resolveUserInputFormItemValueType = (item: {
  type?: unknown;
  valueType?: unknown;
}): WorkflowIOValueTypeEnum => {
  if (VALID_WORKFLOW_IO_VALUE_TYPES.has(item.valueType)) {
    return item.valueType as WorkflowIOValueTypeEnum;
  }
  return getFormInputDefaultValueType(typeof item.type === 'string' ? item.type : undefined);
};

/** 清理表单可选数值限制中的空串/null（如清空 MyNumberInput 产生的 ''），保留合法 0 与数值。 */
export const normalizeOptionalNumericLimit = <T>(value: T): Exclude<T, '' | null> | undefined =>
  value === '' || value === null ? undefined : (value as Exclude<T, '' | null>);

const OPTIONAL_NUMERIC_LIMIT_KEYS = ['maxLength', 'minLength', 'max', 'min'] as const;
type OptionalNumericLimitKey = (typeof OPTIONAL_NUMERIC_LIMIT_KEYS)[number];
type FormItemNumericLimitFields = Partial<Record<OptionalNumericLimitKey, unknown>>;

/** 归一化持久化/运行时表单输入项：补齐合法 valueType，并将空数值限制转为 undefined（保留 0）。 */
export const normalizeUserInputFormItem = <
  T extends FormItemNumericLimitFields & {
    type?: unknown;
    valueType?: unknown;
  }
>(
  item: T
) => {
  const normalizedLimits: {
    [K in OptionalNumericLimitKey]?: Exclude<T[K], '' | null> | undefined;
  } = {};
  const assignLimit = <K extends OptionalNumericLimitKey>(key: K) => {
    if (Object.hasOwn(item, key)) {
      normalizedLimits[key] = normalizeOptionalNumericLimit(item[key]);
    }
  };
  OPTIONAL_NUMERIC_LIMIT_KEYS.forEach(assignLimit);

  const rest: Omit<T, OptionalNumericLimitKey | 'valueType'> = item;
  return {
    ...rest,
    ...normalizedLimits,
    valueType: resolveUserInputFormItemValueType(item)
  };
};

/** 推导交互类型对应的续跑模式：Ask / Builder Preview 为 query（新建轮次），其余为 submit（原位合并）。 */
export const getInteractiveContinuationMode = (
  type: InteractivePromptPayload['type']
): InteractiveContinuationMode =>
  type === 'agentAsk' || type === 'workflowBuilderPreview' ? 'query' : 'submit';

/** 判断表单输入项是否为变量引用模式的单选/多选字段 */
export const isReferenceOptionFormItem = (item: { type: unknown; listInputType?: unknown }) =>
  (item.type === FlowNodeInputTypeEnum.select ||
    item.type === FlowNodeInputTypeEnum.multipleSelect) &&
  item.listInputType === FlowNodeInputTypeEnum.reference;
