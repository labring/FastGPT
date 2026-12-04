import React, { useContext, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { Handle, Position, useUpdateNodeInternals } from '@xyflow/react';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import { useTranslation } from 'next-i18next';
import { Box, Flex } from '@chakra-ui/react';
import { useWorkflowUIValue } from '../../../canvas/canvasState';
import { useWorkflowSelectionValue } from '../../../context/workflowSelectionContext';
import { useWorkflow } from '@/web/core/workflow/editor/react/useWorkflow';
import { WorkflowHandleRenderContext } from './handleRenderContext';
import { useNodeAnchoredHandle } from './useNodeHandleLayout';

const handleSizeConnected = 24;
const handleSizeConnecting = 32;
const handleAddIconSize = 24;
/** 右侧卡片边缘源端口偏移：与节点卡片右边缘对齐（兼容旧 translate={[9, 0]} 的 9 + 5 = 14px）。 */
const rightEdgeSourceTransform = 'translate(14px, -50%)';
/** 左侧卡片边缘目标端口偏移：与节点卡片左边缘对齐（兼容旧 translate={[-9, 0]} 的 -9 - 5 = -14px）。 */
const leftEdgeTargetTransform = 'translate(-14px, -50%)';

const sourceCommonStyle = {
  backgroundColor: 'white',
  borderRadius: '50%'
};

const handleConnectedStyle = {
  ...sourceCommonStyle,
  borderWidth: '3px',
  borderColor: '#94B5FF',
  width: handleSizeConnected,
  height: handleSizeConnected,
  zIndex: 15
};

const handleHighLightStyle = {
  ...sourceCommonStyle,
  borderWidth: '4px',
  borderColor: '#487FFF',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: handleSizeConnecting,
  height: handleSizeConnecting,
  zIndex: 15
};

// 保持 ReactFlow 实际端口尺寸稳定，避免视觉高亮改变连线坐标。
const handleBaseStyle: React.CSSProperties = {
  width: handleSizeConnected,
  height: handleSizeConnected,
  border: 'none',
  background: 'transparent',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  zIndex: 15
};

type SourceHandleProps = {
  nodeId: string;
  handleId: string;
  position: Position;
  showHandle?: boolean;
  /** 离屏展开态 shell 复用的实测端口中心坐标；传入后直接居中定位，不再叠加卡片右边缘偏移。 */
  anchor?: { left: number; top: number };
  /** 动态业务端口等首帧后挂到卡片右边缘；首帧保留局部内容供测量。 */
  nodeAnchored?: boolean;
};

type TargetHandleProps = {
  nodeId: string;
  handleId: string;
  position: Position;
  showHandle: boolean;
};

export const MySourceHandle = React.memo(function MySourceHandle({
  nodeId,
  handleId,
  position,
  showHandle = true,
  anchor,
  nodeAnchored = false
}: SourceHandleProps) {
  const { t } = useTranslation();
  const updateNodeInternals = useUpdateNodeInternals();
  const renderHandle = useContext(WorkflowHandleRenderContext);
  const connected = useWorkflow((_structure, graph) =>
    graph.isHandleConnected({ nodeId, handleId, direction: 'source' })
  );
  const selected = useWorkflowSelectionValue((value) => value.selectedNodesMap[nodeId]);
  const isConnectingSelf = useWorkflowUIValue(
    (value) => value.connectingEdge?.handleId === handleId
  );
  const isConnectingTool = useWorkflowUIValue(
    (value) => value.connectingEdge?.handleId === NodeOutputKeyEnum.selectedTools
  );
  const isConnecting = useWorkflowUIValue((value) => !!value.connectingEdge);
  const isConnectingNode = useWorkflowUIValue((value) => value.connectingEdge?.nodeId === nodeId);
  const nodeIsHover = useWorkflowUIValue((value) => value.hoverNodeId === nodeId);
  const active = nodeIsHover || !!selected || isConnectingSelf;
  const visible =
    showHandle && (!isConnecting || isConnectingNode) && !isConnectingTool && (active || connected);

  const { rowRef, anchor: nodeAnchor } = useNodeAnchoredHandle(nodeAnchored && renderHandle);

  useLayoutEffect(() => {
    if (nodeAnchored && nodeAnchor) updateNodeInternals(nodeId);
  }, [nodeAnchored, nodeAnchor, nodeId, updateNodeInternals]);

  if (!renderHandle) return null;

  const resolvedAnchor = nodeAnchored ? nodeAnchor : anchor;
  const resolvedPortalTarget = nodeAnchored ? nodeAnchor?.node : undefined;
  const hasMeasuredCenterAnchor = !nodeAnchored && anchor !== undefined;
  const handleTransform =
    !hasMeasuredCenterAnchor && position === Position.Right ? rightEdgeSourceTransform : undefined;
  const handle = (
    <MyTooltip
      label={
        <Box>
          <Flex>
            <Box color={'myGray.900'}>{t('workflow:Click')}</Box>
            <Box color={'myGray.600'}>{t('workflow:to_add_node')}</Box>
          </Flex>
          <Flex>
            <Box color={'myGray.900'}>{t('workflow:Drag')}</Box>
            <Box color={'myGray.600'}>{t('workflow:to_connect_node')}</Box>
          </Flex>
        </Box>
      }
      shouldWrapChildren={false}
    >
      <Box
        data-workflow-node-anchored={resolvedPortalTarget ? 'true' : undefined}
        position="absolute"
        right={resolvedAnchor ? undefined : 0}
        left={resolvedAnchor ? `${resolvedAnchor.left}px` : undefined}
        top={resolvedAnchor ? `${resolvedAnchor.top}px` : '50%'}
        w="0px"
        h="0px"
      >
        <Handle
          style={{
            ...handleBaseStyle,
            transform: handleTransform,
            visibility: visible ? 'visible' : 'hidden'
          }}
          type="source"
          id={handleId}
          data-workflow-source-handle-id={handleId}
          position={position}
          isConnectableEnd={false}
          isConnectableStart={showHandle}
        >
          <Box
            style={active ? handleHighLightStyle : handleConnectedStyle}
            flexShrink={0}
            pointerEvents={'none'}
          >
            {active && (
              <MyIcon
                name={'edgeAdd'}
                color={'primary.500'}
                pointerEvents={'none'}
                w={`${handleAddIconSize}px`}
                h={`${handleAddIconSize}px`}
              />
            )}
          </Box>
        </Handle>
      </Box>
    </MyTooltip>
  );
  if (!nodeAnchored) return handle;
  return (
    <>
      <span ref={rowRef} style={{ display: 'none' }} />
      {resolvedPortalTarget ? createPortal(handle, resolvedPortalTarget) : handle}
    </>
  );
});

export const MyTargetHandle = React.memo(function MyTargetHandle({
  nodeId,
  handleId,
  position,
  showHandle
}: TargetHandleProps) {
  const renderHandle = useContext(WorkflowHandleRenderContext);
  const connected = useWorkflow((_structure, graph) =>
    graph.isHandleConnected({ nodeId, handleId, direction: 'target' })
  );
  const isConnecting = useWorkflowUIValue((value) => !!value.connectingEdge);

  if (!renderHandle) return null;

  return (
    <Handle
      style={{
        ...handleBaseStyle,
        transform: position === Position.Left ? leftEdgeTargetTransform : undefined,
        visibility: (isConnecting || connected) && showHandle ? 'visible' : 'hidden'
      }}
      isConnectableEnd={showHandle}
      isConnectableStart={false}
      type="target"
      id={handleId}
      position={position}
    >
      <Box
        style={isConnecting ? handleHighLightStyle : handleConnectedStyle}
        flexShrink={0}
        pointerEvents={'none'}
      />
    </Handle>
  );
});
