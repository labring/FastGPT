import CostTooltip from '@/components/core/app/tool/CostTooltip';
import { useSystemStore } from '@/web/common/system/useSystemStore';
import { getModelDefault } from '@/web/core/ai/model/modelData';
import {
  getNewToolPreviewNode,
  isUnknownTeamAppTemplate,
  type TeamAppTemplateListItemType
} from '@/web/core/app/api/tool';
import { nodeTemplate2FlowNode } from '@/web/core/workflow/utils';
import { applyWorkflowStartInputAutoFill } from '@fastgpt/global/common/workflow/editor/startAutoFill';
import {
  Accordion,
  AccordionButton,
  AccordionIcon,
  AccordionItem,
  AccordionPanel,
  Box,
  Flex,
  Grid,
  HStack,
  css
} from '@chakra-ui/react';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { selectPluginText } from '@fastgpt/global/common/i18n/utils';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import { isEmptyModelValue } from '@fastgpt/global/core/ai/model/reference';
import { getToolIdentityKey, isDebugToolSource } from '@fastgpt/global/core/app/tool/utils';
import {
  FlowNodeTemplateTypeEnum,
  NodeOutputKeyEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum,
  isNestedParentNodeType
} from '@fastgpt/global/core/workflow/node/constant';
import { moduleTemplatesFlat } from '@fastgpt/global/core/workflow/template/constants';
import { translateNodeContainerCheckError } from '@fastgpt/global/core/workflow/template/context';
import { LoopEndNode } from '@fastgpt/global/core/workflow/template/system/loop/loopEnd';
import { LoopStartNode } from '@fastgpt/global/core/workflow/template/system/loop/loopStart';
import { LoopRunStartNode } from '@fastgpt/global/core/workflow/template/system/loopRun/loopRunStart';
import { HttpToolSetNode } from '@fastgpt/global/core/workflow/template/system/httpToolSet';
import { McpToolSetNode } from '@fastgpt/global/core/workflow/template/system/mcpToolSet';
import type {
  FlowNodeItemType,
  NodeTemplateListItemType,
  NodeTemplateListType
} from '@fastgpt/global/core/workflow/type/node';
import { getSelectedInputRenderType } from '@fastgpt/global/common/workflow/reference';
import MyAvatar from '@fastgpt/web/components/common/Avatar';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyTooltip from '@fastgpt/web/components/common/MyTooltip';
import DebugToolTag from '@fastgpt/web/components/core/plugin/tool/DebugToolTag';
import SystemToolTag from '@fastgpt/web/components/core/plugin/tool/SystemToolTag';
import { workflowSystemNodeTemplateList } from '@fastgpt/web/core/workflow/constants';
import { getColorSchemaByFlowNodeType } from '@fastgpt/web/core/workflow/utils';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { useLocalStorageState, useMemoizedFn } from 'ahooks';
import { useTranslation } from 'next-i18next';
import React, { useCallback, useMemo } from 'react';
import type { Node } from '@xyflow/react';
import { useReactFlow } from '@xyflow/react';
import type { WorkflowDispatchResult } from '@fastgpt/global/core/workflow/editor/types';
import { useDocumentGetNodeById } from '../../nodes/render/useWorkflowDocument';
import { useWorkflowModalValue } from '../../panels/workflowPanelState';
import {
  useWorkflowCanvasRendererValue,
  useWorkflowCanvasValue
} from '../../canvas/workflowCanvasContext';
import { areNodeRectsIntersecting, getNodeRect } from '../../canvas/nodeDimensions';
import { useWorkflowUtils } from '../../hooks/useUtils';
import { sliderWidth } from '../../NodeTemplatesModal';
import { TemplateTypeEnum } from './header';
import { normalizeFlowNodeInputType } from '@fastgpt/global/core/app/formEdit/utils';
import type { ScrollListType } from '@fastgpt/web/hooks/useScrollPagination';

export type TemplateListProps = {
  /** 返回本次添加的 dispatch 结果；被拒时由列表统一按 error.reason 出提示。 */
  onAddNode: ({
    newNodes
  }: {
    newNodes: Node<FlowNodeItemType, FlowNodeTypeEnum>[];
  }) => Promise<WorkflowDispatchResult | undefined>;
  isPopover?: boolean;
  templates: TeamAppTemplateListItemType[];
  templateType: TemplateTypeEnum;
  onUpdateParentId: (parentId: string, source?: string) => void;
  ScrollData?: ScrollListType;
};

type ToolSetTemplate = Pick<NodeTemplateListItemType, 'id' | 'flowNodeType' | 'templateType'>;

const isLocalToolSetTemplate = (template: ToolSetTemplate) =>
  template.templateType === FlowNodeTemplateTypeEnum.toolCall &&
  (template.id === McpToolSetNode.id || template.id === HttpToolSetNode.id);

/** 本地 MCP/HTTP 工具集可直接添加；其他工具集需先选择。 */
export const canDirectAddToolSet = ({
  template,
  isPopover,
  isToolSelector
}: {
  template: ToolSetTemplate;
  isPopover?: boolean;
  isToolSelector: boolean;
}) =>
  template.flowNodeType === FlowNodeTypeEnum.toolSet &&
  (isToolSelector || (!isPopover && isLocalToolSetTemplate(template)));

const NodeTemplateListItem = ({
  template,
  templateType,
  handleAddNode,
  isPopover,
  onUpdateParentId
}: {
  template: TeamAppTemplateListItemType;
  templateType: TemplateTypeEnum;
  handleAddNode: (e: {
    template: TeamAppTemplateListItemType;
    position: { x: number; y: number };
  }) => void;
  isPopover?: boolean;
  onUpdateParentId: (parentId: string, source?: string) => void;
}) => {
  const { t, i18n } = useTranslation();
  const { feConfigs } = useSystemStore();

  const { screenToFlowPosition } = useReactFlow();
  const handleParams = useWorkflowModalValue((v) => v.handleParams);
  const isSystemTool = templateType === TemplateTypeEnum.systemTools;
  const isUnknownAppType = isUnknownTeamAppTemplate(template);
  const isIncompatible = template.compatible === false;
  const isBlockedTemplate = isUnknownAppType || isIncompatible;
  const isToolSet = template.flowNodeType === FlowNodeTypeEnum.toolSet;
  const isToolSelector = handleParams?.handleId === NodeOutputKeyEnum.selectedTools;
  const isLocalToolSet = isLocalToolSetTemplate(template);
  const allowDirectAddToolSet = canDirectAddToolSet({ template, isPopover, isToolSelector });
  const canDragCreateNode =
    !isBlockedTemplate &&
    !isPopover &&
    (!template.isFolder || isToolSet) &&
    (!isToolSet || allowDirectAddToolSet);
  const showExpandArrow =
    !isBlockedTemplate && (template.isFolder || isToolSet) && !isLocalToolSet;
  const isDebugTool = isDebugToolSource(template.source);
  const isSystemSource = template.source === 'system';

  return (
    <MyTooltip
      placement={'right'}
      label={
        isIncompatible ? (
          <Box py={1}>{t('app:toolkit_plugin_version_too_low')}</Box>
        ) : (
          <Box py={2} minW={['auto', '250px']}>
            <Flex alignItems={'center'}>
              <MyAvatar
                src={template.avatar}
                w={'1.75rem'}
                objectFit={'contain'}
                borderRadius={'sm'}
              />
              <Flex alignItems={'center'} gap={2} ml={3} flex={'1'} minW={0}>
                <Box fontWeight={'bold'} color={'myGray.900'} className="textEllipsis">
                  {t(selectPluginText(template.name, i18n.language))}
                </Box>
                {isDebugTool && <DebugToolTag />}
              </Flex>
              {isSystemTool && (
                <Box color={'myGray.500'}>By {template.author || feConfigs?.systemTitle}</Box>
              )}
            </Flex>
            <Box mt={2} color={'myGray.500'} maxH={'100px'} overflow={'hidden'}>
              {isUnknownAppType
                ? t('app:unknown_app_type_tip')
                : t(selectPluginText(template.intro, i18n.language)) ||
                  t('common:core.workflow.Not intro')}
            </Box>
            {isSystemTool && (
              <CostTooltip
                cost={template.currentCost}
                hasTokenFee={template.hasTokenFee}
                isFolder={template.isFolder}
              />
            )}
          </Box>
        )
      }
      shouldWrapChildren={false}
    >
      <Flex
        w={'100%'}
        alignItems={'center'}
        py={isPopover ? 2 : 3}
        px={isPopover ? 2 : 3}
        cursor={isBlockedTemplate ? 'not-allowed' : 'pointer'}
        opacity={isBlockedTemplate ? 0.5 : 1}
        aria-disabled={isBlockedTemplate || undefined}
        _hover={
          isBlockedTemplate
            ? undefined
            : {
                bg: 'myWhite.600',
                '& .arrowIcon': {
                  display: 'flex'
                }
              }
        }
        borderRadius={'sm'}
        whiteSpace={'nowrap'}
        overflow={'hidden'}
        textOverflow={'ellipsis'}
        draggable={canDragCreateNode}
        onDragEnd={(e) => {
          if (!canDragCreateNode) return;
          if (e.clientX < sliderWidth) return;
          const nodePosition = screenToFlowPosition({ x: e.clientX, y: e.clientY });
          handleAddNode({
            template,
            position: { x: nodePosition.x - 100, y: nodePosition.y - 20 }
          });
        }}
        onClick={() => {
          if (isBlockedTemplate) return;
          if (isToolSet && !allowDirectAddToolSet) {
            onUpdateParentId(template.id, template.source);
            return;
          }
          // Team folder
          if (template.isFolder && template.flowNodeType === FlowNodeTypeEnum.pluginModule) {
            onUpdateParentId(template.id);
            return;
          }
          const position =
            isPopover && handleParams
              ? handleParams.addNodePosition
              : screenToFlowPosition({ x: sliderWidth * 1.5, y: 200 });

          handleAddNode({ template, position });
        }}
      >
        <MyAvatar
          src={template.avatar}
          w={isPopover ? '1.5rem' : '1.75rem'}
          objectFit={'contain'}
          borderRadius={'sm'}
          flexShrink={0}
        />
        <Box flex={'1 0 0'} ml={3} minW={0}>
          <Flex alignItems={'center'} gap={2} minW={0}>
            <Box
              color={'myGray.900'}
              fontWeight={'500'}
              fontSize={isPopover ? 'xs' : 'sm'}
              className="textEllipsis"
            >
              {t(selectPluginText(template.name, i18n.language))}
            </Box>
            {isIncompatible && (
              <Box
                px={1.5}
                py={0.5}
                borderRadius={'4px'}
                bg={'orange.50'}
                color={'orange.700'}
                border={'1px solid'}
                borderColor={'orange.200'}
                fontSize={'10px'}
                fontWeight={'medium'}
                flexShrink={0}
              >
                {t('app:toolkit_no_available_version')}
              </Box>
            )}
            {feConfigs?.enable_team_plugin_upload === true && isSystemSource && <SystemToolTag />}
            {isDebugTool && <DebugToolTag />}
          </Flex>
        </Box>
        {showExpandArrow && (
          <Box
            color={'myGray.500'}
            _hover={{
              bg: 'var(--light-general-surface-opacity-005, rgba(17, 24, 36, 0.05))',
              color: 'primary.600'
            }}
            p={1}
            rounded={'sm'}
            className="arrowIcon"
            display="none"
            onClick={(e) => {
              e.stopPropagation();
              onUpdateParentId(template.id, template.source);
            }}
          >
            <MyIcon name="common/arrowRight" w={isPopover ? '16px' : '20px'} />
          </Box>
        )}
        {/* Author */}
        {!isPopover && template.authorAvatar && template.author && isSystemTool && (
          <HStack spacing={1} maxW={'120px'} flexShrink={0}>
            <MyAvatar src={template.authorAvatar} w={'1rem'} borderRadius={'50%'} />
            <Box fontSize={'xs'} className="textEllipsis">
              {template.author}
            </Box>
          </HStack>
        )}
      </Flex>
    </MyTooltip>
  );
};

const NodeTemplateList = ({
  onAddNode,
  isPopover = false,
  templates,
  templateType,
  onUpdateParentId,
  ScrollData
}: TemplateListProps) => {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const { createNodeNameAllocator } = useWorkflowUtils();
  const handleParams = useWorkflowModalValue((v) => v.handleParams);
  const isToolSelector = handleParams?.handleId === NodeOutputKeyEnum.selectedTools;
  const getCanvasNodes = useWorkflowCanvasRendererValue((v) => v.getNodes);
  const getNodeDimension = useWorkflowCanvasValue((v) => v.getNodeDimension);
  // 落点归属读文档：只用来解析来源节点的父容器，容器合法性由 runtime 判定。
  const getNodeById = useDocumentGetNodeById();
  const [lastSelectedModelId] = useLocalStorageState<string>('workflow_default_llm_model', {
    defaultValue: ''
  });

  const handleAddNode = useCallback(
    async ({
      template,
      position
    }: {
      template: TeamAppTemplateListItemType;
      position: { x: number; y: number };
    }) => {
      if (isUnknownTeamAppTemplate(template)) return;
      try {
        const templateNode = await (async () => {
          try {
            const baseTemplate = moduleTemplatesFlat.find((item) => item.id === template.id);
            const isLocalToolSet =
              template.id === McpToolSetNode.id || template.id === HttpToolSetNode.id;
            if (isLocalToolSet && baseTemplate) return { ...baseTemplate };

            const shouldLoadPreviewNode = [
              FlowNodeTypeEnum.tool,
              FlowNodeTypeEnum.toolSet,
              FlowNodeTypeEnum.appModule,
              FlowNodeTypeEnum.pluginModule
            ].includes(template.flowNodeType);

            if (shouldLoadPreviewNode) {
              const node = await getNewToolPreviewNode({
                appId: template.id,
                source: template.source
              });
              return {
                ...node,
                flowNodeType:
                  template.flowNodeType === FlowNodeTypeEnum.toolSet
                    ? FlowNodeTypeEnum.toolSet
                    : node.flowNodeType,
                isFolder: template.flowNodeType === FlowNodeTypeEnum.toolSet ? true : node.isFolder,
                colorSchema: node.colorSchema ?? getColorSchemaByFlowNodeType(node.flowNodeType)
              };
            }

            if (baseTemplate) return { ...baseTemplate };

            throw new Error('baseTemplate not found');
          } catch (e) {
            toast({
              status: 'error',
              title: t(getErrText(e, t('common:core.plugin.Get Plugin Module Detail Failed')))
            });
            return Promise.reject(e);
          }
        })();

        const currentNode = getNodeById(handleParams?.nodeId);
        // 工具选择器保留历史可选项；未声明 isTool 的节点按普通节点初始化输入类型。
        const isToolMode = isToolSelector && templateNode.isTool === true;

        // 快捷添加继承源节点所在容器；侧边栏添加（点击/拖拽）没有源节点，按落点命中容器。
        // 这里只决定落点，不做容器校验：拖入容器与快捷添加走同一套 runtime 规则，无法通过拖拽绕过。
        let effectiveParentNodeId: string | undefined = currentNode?.parentNodeId;
        if (!effectiveParentNodeId && !handleParams) {
          const dropRect = getNodeRect({ id: 'template-drop', position }, { width: 1, height: 1 })!;
          const dropContainer = getCanvasNodes().find((n) => {
            if (n.data?.isFolded || !isNestedParentNodeType(n.type ?? '')) return false;
            const containerRect = getNodeRect(n, getNodeDimension(n.id));
            return !!containerRect && areNodeRectsIntersecting(dropRect, containerRect);
          });
          if (dropContainer) {
            effectiveParentNodeId = dropContainer.id;
          }
        }

        const preparedInputs = templateNode.inputs
          .filter((input) => input.deprecated !== true)
          .map((input) => ({
            ...input,
            value: input.value ?? input.defaultValue,
            valueDesc: input.valueDesc ? t(input.valueDesc) : undefined,
            label: t(input.label),
            description: input.description ? t(input.description) : undefined,
            placeholder: input.placeholder ? t(input.placeholder) : undefined,
            debugLabel: input.debugLabel ? t(input.debugLabel) : undefined,
            toolDescription: input.toolDescription ? t(input.toolDescription) : undefined,
            list: Array.isArray(input.list)
              ? input.list.map((opt) => ({
                  ...opt,
                  label: opt?.label ? t(opt.label) : opt?.label
                }))
              : input.list
          }));
        const inputsWithAutoFill =
          currentNode?.flowNodeType === FlowNodeTypeEnum.workflowStart
            ? applyWorkflowStartInputAutoFill({
                inputs: preparedInputs,
                workflowStartNodeId: currentNode.nodeId,
                workflowStartOutputs: currentNode.outputs
              })
            : preparedInputs;

        const needsInitialModel =
          templateNode.flowNodeType !== FlowNodeTypeEnum.datasetSearchNode &&
          inputsWithAutoFill.some((input) => {
            const type = getSelectedInputRenderType(input);
            return (
              isEmptyModelValue(input.value) &&
              (type === FlowNodeInputTypeEnum.selectLLMModel ||
                type === FlowNodeInputTypeEnum.settingLLMModel)
            );
          });
        const initialModel = needsInitialModel
          ? await getModelDefault({
              modelType: ModelTypeEnum.llm,
              businessDefaultModelId: lastSelectedModelId
            })
          : undefined;
        const newNode = nodeTemplate2FlowNode({
          initialModelId: initialModel?.modelId,
          template: {
            ...templateNode,
            name: selectPluginText(templateNode.name, i18n.language),
            intro: t(selectPluginText(templateNode.intro, i18n.language)),
            inputs: inputsWithAutoFill.map((input) =>
              normalizeFlowNodeInputType(input, {
                isTool: isToolMode,
                // 插件预览中的 selectedType 是定义侧控件，不代表画布上的最终选择。
                forceDefaultMode: isToolMode
              })
            ),
            outputs: templateNode.outputs
              .filter((output) => output.deprecated !== true)
              .map((output) => ({
                ...output,
                valueDesc: t(output.valueDesc ?? ''),
                label: t(output.label),
                description: t(output.description ?? '')
              }))
          },
          position,
          selected: true,
          parentNodeId: effectiveParentNodeId,
          t,
          formatName: createNodeNameAllocator()
        });

        const newNodes = [newNode];

        if (isNestedParentNodeType(templateNode.flowNodeType)) {
          // loopRun uses its own Start node and no End node.
          if (templateNode.flowNodeType === FlowNodeTypeEnum.loopRun) {
            const startNode = nodeTemplate2FlowNode({
              template: LoopRunStartNode,
              position: { x: position.x + 60, y: position.y + 280 },
              parentNodeId: newNode.id,
              t
            });
            newNodes.push(startNode);
          } else {
            const startNode = nodeTemplate2FlowNode({
              template: LoopStartNode,
              position: { x: position.x + 60, y: position.y + 280 },
              parentNodeId: newNode.id,
              t
            });
            const endNode = nodeTemplate2FlowNode({
              template: LoopEndNode,
              position: { x: position.x + 420, y: position.y + 680 },
              parentNodeId: newNode.id,
              t
            });
            newNodes.push(startNode, endNode);
          }
        }

        if (newNodes && newNodes.length > 0) {
          // 拒绝原因由 dispatch 结果携带，app 只负责翻译。
          const reason = (await onAddNode({ newNodes }))?.error?.reason;
          if (reason) {
            toast({
              status: 'warning',
              title: translateNodeContainerCheckError(reason, t)
            });
          }
        }
      } catch (error) {
        console.error('Failed to create node template:', error);
      }
    },
    [
      createNodeNameAllocator,
      i18n.language,
      getNodeById,
      handleParams,
      isToolSelector,
      getCanvasNodes,
      getNodeDimension,
      onAddNode,
      lastSelectedModelId,
      t,
      toast
    ]
  );

  const formatTemplatesArrayData = useMemo(() => {
    const data = (() => {
      if (templateType === TemplateTypeEnum.basic) {
        const map = workflowSystemNodeTemplateList.reduce<
          Record<
            string,
            {
              list: NodeTemplateListItemType[];
              label: string;
            }
          >
        >((acc, item) => {
          acc[item.type] = {
            list: [],
            label: t(item.label)
          };
          return acc;
        }, {});

        templates.forEach((item) => {
          if (item.templateType && map[item.templateType]) {
            map[item.templateType].list.push({
              ...item,
              name: t(selectPluginText(item.name, i18n.language)),
              intro: t(selectPluginText(item.intro, i18n.language))
            });
          }
        });

        return [
          {
            label: '',
            list: Object.entries(map)
              .map(([type, { list, label }]) => ({
                type,
                label,
                list
              }))
              .filter((item) => item.list.length > 0)
          }
        ];
      }

      return [
        {
          label: '',
          list: [
            {
              type: '',
              label: '',
              list: templates.map((item) => ({
                ...item,
                name: t(selectPluginText(item.name, i18n.language)),
                intro: t(selectPluginText(item.intro, i18n.language))
              }))
            }
          ]
        }
      ];
    })();
    return data.filter(({ list }) => list.length > 0);
  }, [templateType, templates, t, i18n.language]);

  const renderNodeList = useMemoizedFn((list: NodeTemplateListType = []) => {
    return (
      <>
        {list.map((item) => {
          return (
            <Box
              key={item.type}
              css={css({
                span: {
                  display: 'block'
                }
              })}
            >
              {!!item.label && (
                <Box
                  fontSize={isPopover ? '12.8px' : 'sm'}
                  my={2}
                  fontWeight={'500'}
                  flex={1}
                  color={isPopover ? 'myGray.600' : 'myGray.900'}
                >
                  {t(item.label)}
                </Box>
              )}

              <Grid
                gridTemplateColumns={
                  templateType === TemplateTypeEnum.myTools ||
                  templateType === TemplateTypeEnum.agent
                    ? ['1fr']
                    : ['1fr', '1fr 1fr']
                }
                rowGap={2}
              >
                {item.list.map((template) => (
                  <NodeTemplateListItem
                    key={getToolIdentityKey(template.id, template.source)}
                    template={template}
                    templateType={templateType}
                    handleAddNode={handleAddNode}
                    isPopover={isPopover}
                    onUpdateParentId={onUpdateParentId}
                  />
                ))}
              </Grid>
            </Box>
          );
        })}
      </>
    );
  });

  const listContent = (
    <Accordion defaultIndex={[0]} allowMultiple reduceMotion>
      {formatTemplatesArrayData.length > 1 ? (
        <>
          {formatTemplatesArrayData.map(({ list, label }, index) => (
            <AccordionItem key={index} border={'none'}>
              <AccordionButton
                fontSize={'sm'}
                fontWeight={'500'}
                color={'myGray.900'}
                justifyContent={'space-between'}
                alignItems={'center'}
                borderRadius={'md'}
                px={3}
              >
                {t(label)}
                <AccordionIcon />
              </AccordionButton>
              <AccordionPanel py={0}>{renderNodeList(list)}</AccordionPanel>
            </AccordionItem>
          ))}
        </>
      ) : (
        <>{renderNodeList(formatTemplatesArrayData?.[0]?.list)}</>
      )}
    </Accordion>
  );

  if (ScrollData) {
    return (
      <ScrollData flex={1} minH={0}>
        <Box flexShrink={0} px={formatTemplatesArrayData.length > 1 ? 2 : 5}>
          {listContent}
        </Box>
      </ScrollData>
    );
  }

  return (
    <Box
      flex={'1 0 0'}
      minH={0}
      overflow={'overlay'}
      px={formatTemplatesArrayData.length > 1 ? 2 : 5}
    >
      {listContent}
    </Box>
  );
};

export default React.memo(NodeTemplateList);
