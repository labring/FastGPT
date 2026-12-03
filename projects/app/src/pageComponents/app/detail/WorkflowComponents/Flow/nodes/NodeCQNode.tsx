import React, { useCallback, useMemo } from 'react';
import { Position } from '@xyflow/react';
import type { CanvasNodeProps } from '@/web/core/workflow/editor/canvas/canvasTypes';
import { Box, Button, Flex, Textarea } from '@chakra-ui/react';
import NodeCard from './render/NodeCard';
import type { FlowNodeItemType } from '@fastgpt/global/core/workflow/type/node';
import Container from '../components/Container';
import RenderInput from './render/RenderInput';
import type { ClassifyQuestionAgentItemType } from '@fastgpt/global/core/workflow/template/system/classifyQuestion/type';
import MyIcon from '@fastgpt/web/components/common/Icon';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { useTranslation } from 'next-i18next';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import type { FlowNodeInputItemType } from '@fastgpt/global/core/workflow/type/io';
import { getNanoid } from '@fastgpt/global/common/string/tools';
import { MySourceHandle } from './render/Handle';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { getOutputDisconnectCommands, splitToolInputsByMode } from '@/web/core/workflow/utils';
import { useIsToolNode } from './render/useWorkflowDocument';
import { useNode, useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { useWorkflowActions } from '@/web/core/workflow/editor/react/useWorkflow';

/** 分类源柄的平移量：模块级常量，避免每次渲染换数组身份打穿 MySourceHandle 的 React.memo。 */
const sourceTranslate = [9, 0] as [number, number];
const NodeCQNode = ({ data, selected }: CanvasNodeProps) => {
  const { t } = useTranslation();
  const { nodeId } = data;
  const inputs = useNode<FlowNodeItemType['inputs']>(nodeId, (node) => node?.data.inputs) ?? [];
  const nodeActions = useNodeActions(nodeId);
  // 边集合只在删除分类的回调里读，走非订阅 getter：点击时取当前值，组件不订阅结构变更。
  const { getEdges } = useWorkflowActions();
  const updateAgents = useCallback(
    (
      agentKey: string,
      update: (current: ClassifyQuestionAgentItemType[]) => ClassifyQuestionAgentItemType[]
    ) =>
      nodeActions?.updateNode((current) => ({
        inputs: current.inputs.map((input) =>
          input.key === agentKey
            ? {
                ...input,
                value: update(Array.isArray(input.value) ? input.value : [])
              }
            : input
        )
      })),
    [nodeActions]
  );
  const isTool = useIsToolNode(nodeId);
  const { commonInputs } = useMemoEnhance(
    () => splitToolInputsByMode(inputs, isTool),
    [inputs, isTool]
  );

  const CustomComponent = useMemo(
    () => ({
      [NodeInputKeyEnum.agents]: ({ key: agentKey, value = [] }: FlowNodeInputItemType) => {
        const agents = value as ClassifyQuestionAgentItemType[];
        return (
          <Box>
            {agents.map((item, i) => (
              <Box key={item.key} mb={4}>
                <Flex alignItems={'center'}>
                  <MyTooltip label={t('common:Delete')}>
                    <MyIcon
                      mt={1}
                      mr={2}
                      name={'circleMinus'}
                      w={'12px'}
                      cursor={'pointer'}
                      color={'myGray.600'}
                      _hover={{ color: 'red.600' }}
                      onClick={() => {
                        // 删除分类要同时断开该分支 handle 上的连线：同一事务提交，撤销只需一步。
                        nodeActions?.updateNode(
                          (current) => ({
                            inputs: current.inputs.map((input) =>
                              input.key === agentKey
                                ? {
                                    ...input,
                                    value: (Array.isArray(input.value) ? input.value : []).filter(
                                      (agent) => agent.key !== item.key
                                    )
                                  }
                                : input
                            )
                          }),
                          {
                            disconnectEdges: getOutputDisconnectCommands({
                              edges: getEdges(),
                              nodeId,
                              outputKey: item.key
                            })
                          }
                        );
                      }}
                    />
                  </MyTooltip>
                  <Box flex={1} color={'myGray.600'} fontWeight={'medium'}>
                    {t('common:classification') + (i + 1)}
                  </Box>
                </Flex>
                <Box position={'relative'}>
                  <Textarea
                    rows={2}
                    mt={1}
                    value={item.value}
                    bg={'white'}
                    fontSize={'sm'}
                    onChange={(e) => {
                      updateAgents(agentKey, (current) =>
                        current.map((agent) =>
                          agent.key === item.key ? { ...agent, value: e.target.value } : agent
                        )
                      );
                    }}
                  />
                  <MySourceHandle
                    nodeId={nodeId}
                    handleId={getHandleId({ nodeId, type: 'source', key: item.key })}
                    position={Position.Right}
                    translate={sourceTranslate}
                    nodeAnchored
                  />
                </Box>
              </Box>
            ))}
            <Button
              fontSize={'sm'}
              onClick={() => {
                const key = getNanoid();

                updateAgents(agentKey, (current) => current.concat({ value: '', key }));
              }}
            >
              {t('common:core.module.Add question type')}
            </Button>
          </Box>
        );
      }
    }),
    [getEdges, nodeActions, nodeId, t, updateAgents]
  );

  const Render = useMemo(() => {
    return (
      <NodeCard minW={'524px'} selected={selected} {...data}>
        <Container>
          <RenderInput
            nodeId={nodeId}
            flowInputList={commonInputs}
            CustomComponent={CustomComponent}
            isTool={isTool}
          />
        </Container>
      </NodeCard>
    );
  }, [CustomComponent, commonInputs, data, isTool, nodeId, selected]);

  return Render;
};
export default React.memo(NodeCQNode);
