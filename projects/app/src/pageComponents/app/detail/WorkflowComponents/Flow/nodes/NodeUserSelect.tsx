import React, { useCallback, useMemo } from 'react';
import { Position } from '@xyflow/react';
import type { CanvasNodeProps } from '@/web/core/workflow/editor/canvas/canvasTypes';
import { Box } from '@chakra-ui/react';
import NodeCard from './render/NodeCard';
import type { WorkflowNodeData } from '@fastgpt/global/core/workflow/editor/types';
import Container from '../components/Container';
import RenderInput from './render/RenderInput';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  MAX_SELECT_OPTION_COUNT,
  MAX_SELECT_OPTION_LENGTH
} from '@fastgpt/global/core/workflow/optionLimit';
import { useTranslation } from 'next-i18next';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MySourceHandle } from './render/Handle';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { type UserSelectOptionItemType } from '@fastgpt/global/core/workflow/template/system/interactive/type';
import IOTitle from '../components/IOTitle';
import RenderOutput from './render/RenderOutput';
import { useNodeHandleDrag } from './render/Handle/useNodeHandleDrag';
import DraggableInputList from '@/components/core/app/DraggableInputList';
import { getOutputDisconnectCommands } from '@/web/core/workflow/utils';
import { useNode, useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { useWorkflowActions } from '@/web/core/workflow/editor/react/useWorkflow';

/** 选项源柄的平移量：模块级常量，避免每次渲染换数组身份打穿 MySourceHandle 的 React.memo。 */
const optionHandleTranslate = [9, 0] as [number, number];

const NodeUserSelect = ({ data, selected }: CanvasNodeProps) => {
  const { t } = useTranslation();
  const { nodeId } = data;
  const { inputs = [], outputs = [] } =
    useNode<WorkflowNodeData>(nodeId, (node) => node?.data) ?? {};
  const nodeActions = useNodeActions(nodeId);
  const { onBeforeCapture, onDragEnd, draggingHandle } = useNodeHandleDrag(nodeId);
  // 边集合只在删除选项的回调里读，走非订阅 getter：点击时取当前值，组件不订阅结构变更。
  const { getEdges } = useWorkflowActions();
  const updateOptions = useCallback(
    (
      optionKey: string,
      update: (current: UserSelectOptionItemType[]) => UserSelectOptionItemType[]
    ) =>
      nodeActions?.updateNode((current) => ({
        inputs: current.inputs.map((input) =>
          input.key === optionKey
            ? {
                ...input,
                value: update((input.value as UserSelectOptionItemType[] | undefined) ?? [])
              }
            : input
        )
      })),
    [nodeActions]
  );
  const CustomComponent = useMemo(
    () => ({
      [NodeInputKeyEnum.userSelectOptions]: (v: FlowNodeInputItemType) => {
        const { key: optionKey, value } = v;
        const options = value as UserSelectOptionItemType[];

        return (
          <Box>
            <DraggableInputList<UserSelectOptionItemType>
              items={options}
              onBeforeCapture={onBeforeCapture}
              onDragFinish={onDragEnd}
              maxLength={MAX_SELECT_OPTION_LENGTH}
              maxItems={MAX_SELECT_OPTION_COUNT}
              addText={t('common:core.module.Add_option')}
              onDragEnd={(list) => {
                updateOptions(optionKey, () => list);
              }}
              onChange={(key, value) => {
                updateOptions(optionKey, (current) =>
                  current.map((val) => (val.key === key ? { ...val, value } : val))
                );
              }}
              onAdd={() => {
                updateOptions(optionKey, (current) =>
                  current.concat({ value: '', key: getNanoid() })
                );
              }}
              onDelete={(key) => {
                // 删除选项要同时断开该分支 handle 上的连线：同一事务提交，撤销只需一步。
                nodeActions?.updateNode(
                  (current) => ({
                    inputs: current.inputs.map((input) =>
                      input.key === optionKey
                        ? {
                            ...input,
                            value: ((input.value as typeof options | undefined) ?? []).filter(
                              (option) => option.key !== key
                            )
                          }
                        : input
                    )
                  }),
                  {
                    disconnectEdges: getOutputDisconnectCommands({
                      edges: getEdges(),
                      nodeId,
                      outputKey: key
                    })
                  }
                );
              }}
              renderRight={(item, snapshot) =>
                !snapshot.isDragging && (
                  <MySourceHandle
                    nodeId={nodeId}
                    handleId={getHandleId({ nodeId, type: 'source', key: item.key })}
                    position={Position.Right}
                    translate={optionHandleTranslate}
                    nodeAnchored
                  />
                )
              }
            />
          </Box>
        );
      }
    }),
    [getEdges, nodeActions, nodeId, onBeforeCapture, onDragEnd, t, updateOptions]
  );

  return (
    <>
      <NodeCard minW={'524px'} selected={selected} {...data}>
        <Container>
          <RenderInput nodeId={nodeId} flowInputList={inputs} CustomComponent={CustomComponent} />
        </Container>
        <Container>
          <IOTitle text={t('common:Output')} />
          <RenderOutput nodeId={nodeId} flowOutputList={outputs} />
        </Container>
      </NodeCard>
      {draggingHandle}
    </>
  );
};
export default React.memo(NodeUserSelect);
