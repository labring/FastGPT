import { DispatchNodeResponseKeyEnum } from '@fastgpt/global/core/workflow/runtime/constants';
import type { DispatchNodeResultType, ModuleDispatchProps } from '../../types/runtime';
import { NodeInputKeyEnum, NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  getHandleId,
  isValidReferenceValueFormat,
  isWorkflowReferenceItem,
  nodeInputIsReference
} from '@fastgpt/global/common/workflow/reference';
import type { UserSelectOptionItemType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import { USER_SELECT_REFERENCE_HANDLE_KEY } from '@fastgpt/global/core/workflow/template/system/interactive/userSelect';
import type { ReferenceValueType } from '@fastgpt/global/core/workflow/type/io';
import { chatValue2RuntimePrompt } from '@fastgpt/global/core/chat/adapt';
import { getWorkflowContext, isWorkflowStopping } from '../context';
import { createDynamicOptionResolver } from './dynamicOptions';
import { i18nT } from '@fastgpt/global/common/i18n/utils';
import { checkOutputTextModeration } from '../../../plugin/moderation/output';
import { getNodeErrResponse } from '../utils';
import { getDispatchModerationContext } from '../utils/runtime';
import { MODERATION_BLOCKED_ERROR_MESSAGE } from '@fastgpt/global/core/plugin/moderation/constants';

type Props = ModuleDispatchProps<{
  [NodeInputKeyEnum.description]: string;
  [NodeInputKeyEnum.userSelectOptions]: UserSelectOptionItemType[] | ReferenceValueType;
}>;
type UserSelectResponse = DispatchNodeResultType<{
  [NodeOutputKeyEnum.selectResult]?: string;
}>;

/**
 * 首次执行时解析并展示选项，恢复时输出用户选择并激活对应分支。
 * 动态选项为空是可预期的业务失败，只返回错误输出和提示，不产生原始异常日志。
 */
export const dispatchUserSelect = async (props: Props): Promise<UserSelectResponse> => {
  const {
    histories,
    isDebugMode = getWorkflowContext().runtimeControl.mode === 'debug',
    node,
    runtimeNodesMap,
    params: { description, userSelectOptions },
    query,
    lastInteractive
  } = props;
  const { nodeId, isEntry } = node;

  const userSelectOptionInput = node.inputs.find(
    (input) => input.key === NodeInputKeyEnum.userSelectOptions
  );
  const isReferenceMode = !!userSelectOptionInput && nodeInputIsReference(userSelectOptionInput);

  // Interactive node is not the entry node, return interactive result
  if (!isEntry || lastInteractive?.type !== 'userSelect') {
    // 旧调试请求没有标记，保留直接传值的用法；有已知来源的单元组仍按引用展开。
    const debugValueOverride = userSelectOptionInput?.debugValueOverride;
    const isDebugLiteral =
      isDebugMode &&
      (debugValueOverride === true ||
        (debugValueOverride === undefined &&
          !isValidReferenceValueFormat(userSelectOptions, runtimeNodesMap) &&
          (!Array.isArray(userSelectOptions) || !userSelectOptions.some(isWorkflowReferenceItem))));
    const resolvedOptions: UserSelectOptionItemType[] = isReferenceMode
      ? createDynamicOptionResolver(props)(userSelectOptions, isDebugLiteral).map(
          (value, index) => ({
            key: `option_${index + 1}`,
            value
          })
        )
      : (userSelectOptions as UserSelectOptionItemType[]);

    if (isReferenceMode && resolvedOptions.length === 0) {
      const errorText = i18nT('workflow:user_select_no_available_options');
      return {
        error: { [NodeOutputKeyEnum.errorText]: errorText },
        [DispatchNodeResponseKeyEnum.nodeResponse]: { errorText }
      };
    }
    // 锚点 3：输出检查 - 用户选择选项与说明文字审查
    const workflowContext = getWorkflowContext();
    const { stopSignal } = workflowContext;
    const moderationContext = getDispatchModerationContext(props);

    if (description) {
      const checkDesc = await checkOutputTextModeration({
        text: description,
        targetField: 'userSelect.description',
        context: moderationContext,
        signal: stopSignal
      });
      if (checkDesc.aborted || isWorkflowStopping(workflowContext)) {
        return {};
      }
      if (!checkDesc.isPass) {
        return getNodeErrResponse({
          error: checkDesc.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
        });
      }
    }

    if (Array.isArray(resolvedOptions)) {
      for (const opt of resolvedOptions) {
        if (opt.value) {
          const checkOpt = await checkOutputTextModeration({
            text: opt.value,
            targetField: 'userSelect.option',
            context: moderationContext,
            signal: stopSignal
          });
          if (checkOpt.aborted || isWorkflowStopping(workflowContext)) {
            return {};
          }
          if (!checkOpt.isPass) {
            return getNodeErrResponse({
              error: checkOpt.blockErrorMessage || MODERATION_BLOCKED_ERROR_MESSAGE
            });
          }
        }
      }
    }

    return {
      [DispatchNodeResponseKeyEnum.interactive]: {
        type: 'userSelect',
        params: {
          description: description ?? '',
          userSelectOptions: resolvedOptions
        }
      }
    };
  }

  node.isEntry = false;

  const { text: userSelectedVal } = chatValue2RuntimePrompt(query);
  const manualOptions = userSelectOptions as UserSelectOptionItemType[];

  // Error status
  if (userSelectedVal === undefined) {
    return {
      [DispatchNodeResponseKeyEnum.skipHandleId]: isReferenceMode
        ? [getHandleId({ nodeId, type: 'source', key: USER_SELECT_REFERENCE_HANDLE_KEY })]
        : manualOptions.map((item) => getHandleId({ nodeId, type: 'source', key: item.key }))
    };
  }

  return {
    data: {
      [NodeOutputKeyEnum.selectResult]: userSelectedVal
    },
    [DispatchNodeResponseKeyEnum.rewriteHistories]: histories.slice(0, -2), // Removes the current session record as the history of subsequent nodes
    [DispatchNodeResponseKeyEnum.skipHandleId]: isReferenceMode
      ? []
      : manualOptions
          .filter((item) => item.value !== userSelectedVal)
          .map((item: any) => getHandleId({ nodeId, type: 'source', key: item.key })),
    [DispatchNodeResponseKeyEnum.nodeResponse]: {
      userSelectResult: userSelectedVal
    },
    [DispatchNodeResponseKeyEnum.toolResponse]: userSelectedVal
  };
};
