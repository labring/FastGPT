import React, { useCallback, useMemo } from 'react';
import NodeCard from '../render/NodeCard';
import type { CanvasNodeProps } from '@/web/core/workflow/editor/canvas/canvasTypes';
import { useTranslation } from 'next-i18next';
import { Box, Button, Flex } from '@chakra-ui/react';
import { type TUpdateListItem } from '@fastgpt/global/core/workflow/template/system/variableUpdate/type';
import {
  NodeInputKeyEnum,
  VARIABLE_NODE_ID,
  VariableInputEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import { useContextSelector } from 'use-context-selector';
import {
  FlowNodeInputTypeEnum,
  workflowSystemVariables
} from '@fastgpt/global/core/workflow/node/constant';
import Container from '../../components/Container';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { SmallAddIcon } from '@chakra-ui/icons';
import type { ReferenceItemValueType } from '@fastgpt/global/core/workflow/type/io';
import { isOptionalVariableUpdateText } from '@fastgpt/global/common/workflow/variableUpdate';
import { getRefData } from '@/web/core/workflow/utils';
import { AppContext } from '@/pageComponents/app/detail/context';
import type { AppChatConfigType } from '@fastgpt/global/core/app/type';
import { getEditorVariables } from '../../../utils';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import {
  valueTypeToInputType,
  variableInputTypeToInputType
} from '@/components/core/app/formRender/utils';
import { InputTypeEnum } from '@/components/core/app/formRender/constant';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { useMemoizedFn } from 'ahooks';
import ValueTypeLabel from '../render/ValueTypeLabel';
import FormLabel from '@fastgpt/web/components/common/MyBox/FormLabel';
import NodeInputSelect from '@fastgpt/web/components/core/workflow/NodeInputSelect';
import VariableSelector from './VariableSelector';
import ValueRenderer from './ValueRenderer';
import { useNodeWorkflowDocument } from '../render/useWorkflowDocument';
import { useField } from '@/web/core/workflow/editor/react/useField';
import { useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { WorkflowFieldScope } from '@/web/core/workflow/editor/WorkflowFieldScope';

/** 切换目标变量时按新类型初始化操作。布尔默认值和手动输入模式必须一起写入。 */
const getDefaultsForValueType = (valueType?: WorkflowIOValueTypeEnum): Partial<TUpdateListItem> => {
  const isArray = typeof valueType === 'string' && valueType.startsWith('array');
  const isBoolean = valueType === WorkflowIOValueTypeEnum.boolean;
  return {
    valueType,
    ...(isBoolean ? { renderType: FlowNodeInputTypeEnum.input } : {}),
    numberOperator: valueType === WorkflowIOValueTypeEnum.number ? '=' : undefined,
    booleanMode: isBoolean ? 'true' : undefined,
    arrayMode: isArray ? 'equal' : undefined,
    value: isBoolean ? ['', true] : undefined
  };
};

const NodeVariableUpdate = ({ data, selected }: CanvasNodeProps) => {
  const { nodeId } = data;
  const { t } = useTranslation();

  // 变量列表只读本节点与其上游来源闭包：窄订阅让无关字段的提交不重算也不重渲染。
  const { workflow, getNodeById, graph } = useNodeWorkflowDocument({ nodeId });
  const updateListInput = useField(
    { nodeId, fieldKey: NodeInputKeyEnum.updateList, kind: 'input' },
    (field) => field?.data.input
  );
  const nodeActions = useNodeActions(nodeId);
  const appDetail = useContextSelector(AppContext, (v) => v.appDetail);
  const chatConfig = (workflow?.chatConfig ?? appDetail.chatConfig) as AppChatConfigType;

  const variables = useMemoEnhance(() => {
    if (!workflow || !graph) return [];
    return getEditorVariables({
      nodeId,
      getNodeById,
      chatConfig: workflow.chatConfig,
      t,
      getSourceNodeIds: (sourceNodeId) => graph.getSourceNodeIds({ nodeId: sourceNodeId })
    });
  }, [nodeId, getNodeById, graph, workflow, t]);
  const { feConfigs } = useSystemStore();
  const externalProviderWorkflowVariables = useMemo(() => {
    return (
      feConfigs?.externalProviderWorkflowVariables?.map((item) => ({
        key: item.key,
        label: item.name
      })) || []
    );
  }, [feConfigs?.externalProviderWorkflowVariables]);

  const updateListValue = updateListInput?.value;
  const updateList = useMemo(() => (updateListValue as TUpdateListItem[]) || [], [updateListValue]);

  /** 更新列表整体就是 updateList 字段的值：增删改都按完整数组提交，一次交互一条历史。 */
  const onUpdateList = useCallback(
    (update: (items: TUpdateListItem[]) => TUpdateListItem[]) => {
      nodeActions?.updateNode((current) => ({
        inputs: current.inputs.map((input) =>
          input.key === NodeInputKeyEnum.updateList
            ? {
                ...input,
                value: update((input.value as TUpdateListItem[] | undefined) ?? [])
              }
            : input
        )
      }));
    },
    [nodeActions]
  );

  const ValueRow = useMemoizedFn(
    ({ updateItem, index }: { updateItem: TUpdateListItem; index: number }) => {
      // 根据目标变量推断 string 分支的 inputType 与表单参数（select options 等）
      const {
        inputType,
        formParams = {},
        variableType
      } = (() => {
        const value = updateItem.variable;
        if (!value) {
          return { inputType: InputTypeEnum.input };
        }
        if (value[0] === VARIABLE_NODE_ID) {
          if (workflowSystemVariables.some(({ key }) => key === value[1])) {
            return { inputType: InputTypeEnum.input };
          }
          const variableList = chatConfig.variables || [];
          const variable = variableList.find((item) => item.key === value[1]);
          if (variable) {
            // 文件类型在变量更新节点中使用文本框（无运行时上下文）
            const it =
              variable.type === VariableInputEnum.file
                ? InputTypeEnum.textarea
                : variableInputTypeToInputType(variable.type, variable.valueType);
            return {
              inputType: it,
              variableType: variable.type,
              formParams: {
                appId: appDetail._id,
                maxLength: variable.maxLength,
                minLength: variable.minLength,
                min: variable.min,
                max: variable.max,
                list: variable.list,
                timeGranularity: variable.timeGranularity,
                timeRangeStart: variable.timeRangeStart,
                timeRangeEnd: variable.timeRangeEnd,
                maxFiles: variable.maxFiles,
                canSelectFile: variable.canSelectFile,
                canSelectImg: variable.canSelectImg,
                canSelectVideo: variable.canSelectVideo,
                canSelectAudio: variable.canSelectAudio,
                canSelectCustomFileExtension: variable.canSelectCustomFileExtension,
                customFileExtensionList: variable.customFileExtensionList
              }
            };
          }
        } else if (value[0] && value[1]) {
          const output = getNodeById(value[0])?.outputs.find((o) => o.id === value[1]);
          if (output) return { inputType: valueTypeToInputType(output.valueType) };
        }
        return { inputType: InputTypeEnum.input };
      })();

      const { valueType } = getRefData({
        variable: updateItem.variable,
        getNodeById,
        chatConfig
      });

      const optionalText = isOptionalVariableUpdateText(updateItem, {
        valueType,
        type: variableType
      });
      const applyPatch = (patch: Partial<TUpdateListItem>) => {
        onUpdateList((current) =>
          current.map((update, i) => (i === index ? { ...update, ...patch } : update))
        );
      };

      return (
        <Container w={'full'} mx={0} pt={4}>
          {/* 目标变量 */}
          <Flex className="nodrag" cursor={'default'} alignItems={'center'} position={'relative'}>
            <Flex alignItems={'center'} position={'relative'} fontWeight={'medium'}>
              <FormLabel required color={'myGray.600'}>
                {t('common:core.workflow.variable')}
              </FormLabel>
            </Flex>
          </Flex>

          <Flex mt={2} alignItems={'center'} w="full">
            <Box flex={1} w={0}>
              <VariableSelector
                nodeId={nodeId}
                variable={updateItem.variable}
                onSelect={(value) => {
                  const newValueType = getRefData({
                    variable: value as ReferenceItemValueType,
                    getNodeById,
                    chatConfig
                  }).valueType;
                  applyPatch({
                    variable: value as ReferenceItemValueType,
                    ...getDefaultsForValueType(newValueType)
                  });
                }}
              />
            </Box>
            <ValueTypeLabel valueType={valueType} />
          </Flex>

          {/* 值 */}
          <Flex mt={4} className="nodrag" cursor={'default'} alignItems={'center'}>
            <FormLabel required={!optionalText} color={'myGray.600'}>
              {t('common:value')}
            </FormLabel>
            <Box ml={2}>
              <NodeInputSelect
                renderTypeList={[inputType, FlowNodeInputTypeEnum.reference]}
                selectedType={
                  updateItem.renderType === FlowNodeInputTypeEnum.reference
                    ? FlowNodeInputTypeEnum.reference
                    : inputType
                }
                onChange={(e) => {
                  const nt =
                    e === FlowNodeInputTypeEnum.reference
                      ? FlowNodeInputTypeEnum.reference
                      : FlowNodeInputTypeEnum.input;
                  applyPatch(
                    nt === FlowNodeInputTypeEnum.reference
                      ? {
                          renderType: nt,
                          value: undefined,
                          numberOperator: undefined,
                          booleanMode: undefined,
                          arrayMode: undefined
                        }
                      : { renderType: nt, ...getDefaultsForValueType(valueType) }
                  );
                }}
              />
            </Box>
          </Flex>

          <Box mt={2} w={'full'} className="nodrag">
            <ValueRenderer
              nodeId={nodeId}
              valueType={valueType}
              stringInputType={inputType}
              stringFormParams={formParams}
              value={optionalText && updateItem.value?.[1] === null ? undefined : updateItem.value}
              renderType={updateItem.renderType}
              numberOperator={updateItem.numberOperator}
              booleanMode={updateItem.booleanMode}
              arrayMode={updateItem.arrayMode}
              variables={[...variables, ...externalProviderWorkflowVariables]}
              variableLabels={variables}
              onChange={applyPatch}
            />
          </Box>

          {updateList.length > 1 && (
            <MyIcon
              className="delete"
              name={'delete'}
              w={'14px'}
              color={'myGray.600'}
              cursor={'pointer'}
              _hover={{ color: 'red.500' }}
              position={'absolute'}
              top={3}
              right={3}
              onClick={() => onUpdateList((current) => current.filter((_, i) => i !== index))}
            />
          )}
        </Container>
      );
    }
  );

  const Render = useMemo(() => {
    return (
      <NodeCard selected={selected} minW={'524px'} maxW={'1000px'} {...data}>
        <Box px={4} pb={4}>
          <WorkflowFieldScope nodeId={nodeId} fieldKey={NodeInputKeyEnum.updateList}>
            <Flex flexDirection={'column'} gap={4}>
              {updateList.map((updateItem, index) => (
                <ValueRow key={index} updateItem={updateItem} index={index} />
              ))}
            </Flex>
          </WorkflowFieldScope>
          <Flex className="nodrag" alignItems={'center'} mt={4}>
            <Button
              variant={'whiteBase'}
              leftIcon={<SmallAddIcon />}
              iconSpacing={1}
              w={'full'}
              size={'sm'}
              onClick={() => {
                onUpdateList((current) => [
                  ...current,
                  {
                    variable: ['', ''],
                    renderType: FlowNodeInputTypeEnum.input
                  }
                ]);
              }}
            >
              {t('common:add_new')}
            </Button>
          </Flex>
        </Box>
      </NodeCard>
    );
  }, [ValueRow, data, nodeId, onUpdateList, selected, t, updateList]);

  return Render;
};

export default React.memo(NodeVariableUpdate);
