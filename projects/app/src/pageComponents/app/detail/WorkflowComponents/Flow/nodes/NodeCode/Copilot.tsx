import { useRouter } from 'next/router';
import Markdown from '@/components/Markdown';
import AIModelSelector from '@/components/Select/AIModelSelector';
import { onOptimizeCode } from '@/web/common/api/fetch';
import { getModelDefault } from '@/web/core/ai/model/modelData';
import { Box, Button, CloseButton, Flex } from '@chakra-ui/react';
import { ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { ChatCompletionMessageParam } from '@fastgpt/global/core/ai/llm/type';
import { NodeInputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import { FlowNodeOutputTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  JS_TEMPLATE,
  SandboxCodeTypeEnum
} from '@fastgpt/global/core/workflow/template/system/sandbox/constants';
import type {
  FlowNodeInputItemType,
  FlowNodeOutputItemType
} from '@fastgpt/global/core/workflow/type/io';
import type { DeepReadonly } from '@fastgpt/global/core/workflow/editor/types';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import MyIcon from '@fastgpt/web/components/common/Icon';
import MyPopover from '@fastgpt/web/components/common/MyPopover';
import PromptEditor from '@fastgpt/web/components/common/Textarea/PromptEditor';
import { useMemoEnhance } from '@fastgpt/web/hooks/useMemoEnhance';
import { useRequest } from '@fastgpt/web/hooks/useRequest';
import { useToast } from '@fastgpt/web/hooks/useToast';
import { nanoid } from 'nanoid';
import { useTranslation } from 'next-i18next';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getEditorVariables } from '../../../utils';
import { extractCodeFromMarkdown } from './parser';
import {
  getCopilotUpdatedInputs,
  getConcurrentWorkflowOutputKeys,
  getCopilotRemovedOutputKeys
} from './copilotUtils';
import { getOutputDisconnectCommands } from '@/web/core/workflow/utils';
import { useNodeWorkflowDocument } from '../render/useWorkflowDocument';
import { useNodeActions } from '@/web/core/workflow/editor/react/useNode';
import { useWorkflowActions } from '@/web/core/workflow/editor/react/useWorkflow';

export type OnOptimizeCodeProps = {
  appId?: string;
  optimizerInput: string;
  modelId: string;
  conversationHistory?: Array<ChatCompletionMessageParam>;
  onResult: (result: string) => void;
  abortController?: AbortController;
};

const NodeCopilot = ({
  nodeId,
  inputs: realTimeInputs,
  outputs: realTimeOutputs,
  trigger
}: {
  nodeId: string;
  inputs: FlowNodeInputItemType[];
  outputs: FlowNodeOutputItemType[];
  trigger: React.ReactNode;
}) => {
  const { t } = useTranslation();
  const { query, pathname } = useRouter();
  const { toast } = useToast();
  // 变量列表只读本节点与其上游来源闭包：窄订阅让无关字段的提交不重算也不重渲染。
  const { workflow, getNodeById, graph } = useNodeWorkflowDocument({ nodeId });
  const nodeActions = useNodeActions(nodeId);
  // 边集合只在应用生成代码的回调里读，走非订阅 getter：点击时取当前值，组件不订阅结构变更。
  const { getEdges } = useWorkflowActions();
  const getOutputConnectionSnapshot = (edges: ReturnType<typeof getEdges>, outputKey: string) =>
    JSON.stringify(
      edges
        .filter(
          (edge) =>
            edge.source === nodeId &&
            edge.sourceHandle === getHandleId({ nodeId, type: 'source', key: outputKey })
        )
        .map((edge) => `${edge.target}\0${edge.targetHandle ?? ''}`)
        .sort()
    );

  const [optimizerInput, setOptimizerInput] = useState('');
  const [codeResult, setCodeResult] = useState('');
  const requestedDynamicKeysRef = useRef<{
    inputs: ReadonlyMap<string, DeepReadonly<FlowNodeInputItemType>>;
    outputs: ReadonlyMap<string, DeepReadonly<FlowNodeOutputItemType>>;
    outputConnections: ReadonlyMap<string, string>;
  }>();
  const [selectedModel, setSelectedModel] = useState('');
  const [conversationHistory, setConversationHistory] = useState<ChatCompletionMessageParam[]>([]);
  const [abortController, setAbortController] = useState<AbortController | null>(null);
  const closePopoverRef = useRef<() => void>();

  const isInputEmpty = !optimizerInput.trim();

  const editorVariables = useMemoEnhance(() => {
    if (!workflow || !graph) return [];
    return getEditorVariables({
      nodeId,
      getNodeById,
      chatConfig: workflow.chatConfig,
      t,
      getSourceNodeIds: (sourceNodeId) => graph.getSourceNodeIds({ nodeId: sourceNodeId })
    }).filter((item) => item.parent.id !== nodeId);
  }, [nodeId, getNodeById, graph, workflow, t]);

  const { codeType, code, dynamicInputs, dynamicOutputs } = useMemo(() => {
    const codeTypeInput = realTimeInputs?.find((input) => input.key === NodeInputKeyEnum.codeType);
    const codeInput = realTimeInputs?.find((input) => input.key === NodeInputKeyEnum.code);

    return {
      codeType: codeTypeInput?.value || SandboxCodeTypeEnum.js,
      code: codeInput?.value || JS_TEMPLATE,
      dynamicInputs:
        realTimeInputs?.filter(
          (input) =>
            !['system_addInputParam', 'codeType', NodeInputKeyEnum.code].includes(input.key)
        ) || [],
      dynamicOutputs:
        realTimeOutputs?.filter(
          (output) => !['system_rawResponse', 'error', 'system_addOutputParam'].includes(output.key)
        ) || []
    };
  }, [realTimeInputs, realTimeOutputs]);

  useEffect(() => {
    if (conversationHistory.length === 0) {
      const configMessage = {
        role: 'user' as const,
        content: t('app:copilot_config_message', {
          codeType,
          code,
          inputs: dynamicInputs
            .map((input) => {
              const referenceInfo =
                input.value && Array.isArray(input.value) && input.value.length === 2
                  ? `[${input.value[0]}.${input.value[1]}]`
                  : '';
              return `- ${input.key} (${input.valueType}): ${referenceInfo}`;
            })
            .join('\n'),
          outputs: dynamicOutputs
            .map((output) => `- ${output.key} (${output.valueType})`)
            .join('\n')
        })
      };

      const confirmMessage = {
        role: 'assistant' as const,
        content: t('app:copilot_confirm_message')
      };

      const initialConversationHistory = [configMessage, confirmMessage];
      // eslint-disable-next-line react-hooks/set-state-in-effect -- 对话被主动清空后，需要基于最新节点配置重新建立首轮上下文
      setConversationHistory(initialConversationHistory);
    }
  }, [conversationHistory, codeType, code, dynamicInputs, dynamicOutputs, t]);

  const replaceVariables = (text: string): string => {
    const variableRegex = /(\{\{([^}]+)\}\}|\$([^$]+)\$)/g;

    return text.replace(variableRegex, (match) => {
      const cleanRef = match.replace(/^\{\{\$|\$\}\}$/g, '');
      const { nodeId, key } = cleanRef.includes('.')
        ? { nodeId: cleanRef.split('.')[0], key: cleanRef.split('.')[1] }
        : { nodeId: '', key: cleanRef };

      const variable = editorVariables.find((v) => {
        return nodeId ? v.key === key && v.parent.id === nodeId : v.key === key;
      });

      if (variable) {
        const currentNode = getNodeById(variable.parent.id);
        const outputVar = currentNode?.outputs?.find((output) => output.id === variable.key);
        const inputVar = currentNode?.inputs?.find((input) => input.key === variable.key);
        const variableType = outputVar?.valueType || inputVar?.valueType;
        // 选择器用输出 id 定位端口；提示词使用业务 key，原有引用标识保持不变。
        const parameterKey = outputVar?.key ?? inputVar?.key ?? variable.key;

        return `[param: {paramName:${parameterKey}, paramRefer:${cleanRef}, paramType:${variableType}}]`;
      }
      return match;
    });
  };
  const { runAsync: handleSendOptimization, loading } = useRequest(async () => {
    if (isInputEmpty) return;

    const requestNode = getNodeById(nodeId);
    if (requestNode) {
      const requestEdges = getEdges();
      const outputConnections = new Map(
        requestNode.outputs
          .filter(
            (output) =>
              !['system_rawResponse', 'error', 'system_addOutputParam'].includes(output.key)
          )
          .map((output) => [output.key, getOutputConnectionSnapshot(requestEdges, output.key)])
      );
      requestedDynamicKeysRef.current = {
        inputs: new Map(
          requestNode.inputs
            .filter(
              (input) =>
                ![
                  'system_addInputParam',
                  NodeInputKeyEnum.codeType,
                  NodeInputKeyEnum.code
                ].includes(input.key)
            )
            .map((input) => [input.key, input])
        ),
        outputs: new Map(
          requestNode.outputs
            .filter(
              (output) =>
                !['system_rawResponse', 'error', 'system_addOutputParam'].includes(output.key)
            )
            .map((output) => [output.key, output])
        ),
        outputConnections
      };
    }

    const processedInput = replaceVariables(optimizerInput);

    setCodeResult('');

    const newConversationHistory = [
      ...conversationHistory,
      {
        role: 'user' as const,
        content: processedInput
      }
    ];
    setConversationHistory(newConversationHistory);
    const controller = new AbortController();
    setAbortController(controller);

    let fullResponse = '';

    await onOptimizeCode({
      appId:
        pathname === '/app/detail' && typeof query.appId === 'string' ? query.appId : undefined,
      optimizerInput: processedInput,
      modelId: selectedModel,
      conversationHistory,
      onResult: (result: string) => {
        if (!controller.signal.aborted) {
          fullResponse += result;
          setCodeResult(fullResponse);
        }
      },
      abortController: controller
    });

    if (!controller.signal.aborted && fullResponse) {
      setConversationHistory([
        ...newConversationHistory,
        { role: 'assistant' as const, content: fullResponse }
      ]);
    }
    setAbortController(null);
  });
  /**
   * 应用 Copilot 生成的代码：代码、动态入参、动态出参一次改写。
   * 全部字段同一事务提交（被删出参的连线同事务断开），撤销一次回到应用前。
   */
  const handleApplyCode = () => {
    try {
      const latestNode = getNodeById(nodeId);
      if (!latestNode) throw new Error('Workflow node is unavailable');
      const extractedResult = extractCodeFromMarkdown(codeResult);
      const { outputs } = extractedResult;

      const requestedDynamicInputs =
        requestedDynamicKeysRef.current?.inputs ??
        new Map(dynamicInputs.map((input) => [input.key, input]));

      const requestedDynamicOutputs =
        requestedDynamicKeysRef.current?.outputs ??
        new Map(dynamicOutputs.map((output) => [output.key, output]));
      const currentEdges = getEdges();
      const requestedOutputConnections =
        requestedDynamicKeysRef.current?.outputConnections ??
        new Map(
          [...requestedDynamicOutputs.keys()].map((outputKey) => [
            outputKey,
            getOutputConnectionSnapshot(currentEdges, outputKey)
          ])
        );
      const currentOutputConnections = new Map(
        latestNode.outputs.map((output) => [
          output.key,
          getOutputConnectionSnapshot(currentEdges, output.key)
        ])
      );
      const concurrentOutputKeys = getConcurrentWorkflowOutputKeys({
        requested: requestedDynamicOutputs,
        current: latestNode.outputs,
        requestedConnections: requestedOutputConnections,
        currentConnections: currentOutputConnections
      });
      // 没有端口注解时保留现有输出和连线，避免将缺失的元数据当成删除指令。
      const removedOutputKeys =
        outputs.length > 0
          ? getCopilotRemovedOutputKeys({
              requested: requestedDynamicOutputs,
              current: latestNode.outputs,
              generatedKeys: new Set(outputs.map((output) => output.key)),
              concurrentKeys: concurrentOutputKeys
            })
          : [];
      const buildOutputs = (currentOutputs: readonly DeepReadonly<FlowNodeOutputItemType>[]) => {
        const existingOutputKeys = new Set(currentOutputs.map((output) => output.key));
        return currentOutputs
          .filter((output) => !removedOutputKeys.includes(output.key))
          .map((output) => {
            if (concurrentOutputKeys.has(output.key)) return output;
            const extracted = outputs.find((item) => item.key === output.key);
            if (!extracted) return output;
            return {
              ...output,
              type: FlowNodeOutputTypeEnum.dynamic,
              valueType: extracted.type,
              label: extracted.key,
              valueDesc: '',
              description: ''
            };
          })
          .concat(
            outputs
              .filter((output) => !concurrentOutputKeys.has(output.key))
              .filter((output) => !existingOutputKeys.has(output.key))
              .map((output) => ({
                id: nanoid(),
                type: FlowNodeOutputTypeEnum.dynamic,
                key: output.key,
                valueType: output.type,
                label: output.key,
                valueDesc: '',
                description: ''
              }))
          );
      };

      // 同一事务内逐条删边会移动后续下标，合并后统一按降序给出。
      const disconnectEdges = removedOutputKeys
        .flatMap((outputKey) =>
          getOutputDisconnectCommands({ edges: currentEdges, nodeId, outputKey })
        )
        .sort((a, b) => b.index - a.index);

      const result = nodeActions?.updateNode(
        (current) => ({
          inputs: getCopilotUpdatedInputs({
            current: current.inputs,
            requested: requestedDynamicInputs,
            result: extractedResult
          }),
          outputs: buildOutputs(current.outputs)
        }),
        {
          disconnectEdges
        }
      );
      if (!result?.ok) throw new Error(result?.error?.message ?? 'Workflow update is unavailable');
      setOptimizerInput('');

      toast({
        status: 'success',
        title: t('app:code_applied_successfully')
      });
    } catch {
      toast({
        status: 'error',
        title: t('app:apply_code_failed')
      });
    }
  };
  const handleStopRequest = () => {
    if (abortController) {
      abortController.abort();
      setAbortController(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      const typeaheadSelectors = [
        '[data-lexical-typeahead-menu]',
        '[role="listbox"]',
        '.typeahead-popover',
        '[data-cy="typeahead-menu"]'
      ];

      const hasActiveTypeahead = typeaheadSelectors.some((selector) =>
        document.querySelector(selector)
      );

      if (hasActiveTypeahead) {
        return;
      }

      e.preventDefault();
      if (!loading && !isInputEmpty) {
        handleSendOptimization();
      }
    }
  };

  return (
    <MyPopover
      onOpenFunc={() => {
        if (!selectedModel)
          getModelDefault({ modelType: ModelTypeEnum.llm })
            .then((model) => {
              if (model) setSelectedModel((current) => current || model.modelId);
            })
            .catch(() => {});
      }}
      Trigger={trigger}
      trigger="click"
      placement="right-start"
      w="482px"
      className="nowheel"
    >
      {({ onClose }) => {
        closePopoverRef.current = onClose;
        return (
          <Box p={4}>
            <Flex align="center" pb={2}>
              {
                <AIModelSelector
                  modelType={ModelTypeEnum.llm}
                  borderColor="transparent"
                  _hover={{ border: '1px solid', borderColor: 'primary.400' }}
                  size="sm"
                  value={selectedModel}
                  onChange={setSelectedModel}
                />
              }
              <Box flex={1} />
              <CloseButton
                onClick={() => {
                  setConversationHistory([]);
                  setCodeResult('');
                  onClose();
                }}
              />
            </Flex>

            <Box mb={3}>
              {codeResult && (
                <Box px={'10px'} maxHeight={'300px'} overflowY={'auto'} mb={4}>
                  <Markdown source={codeResult} />
                </Box>
              )}
              {loading && (
                <Flex mb={3} ml={4}>
                  <MyIcon name="common/ellipsis" w={6} color="myGray.400" />
                </Flex>
              )}
              <Flex
                gap={2}
                border="base"
                borderRadius="md"
                p={2}
                _focusWithin={{ borderColor: 'primary.600' }}
              >
                <MyIcon name="optimizer" alignSelf={'flex-start'} mt={0.5} w={5} />
                <Box flex={1}>
                  <PromptEditor
                    placeholder={t('app:code_function_describe')}
                    placeholderPadding="3px 4px"
                    value={optimizerInput}
                    onChange={setOptimizerInput}
                    variableLabels={editorVariables}
                    showOpenModal={false}
                    minH={24}
                    maxH={96}
                    isDisabled={loading}
                    onKeyDown={handleKeyDown}
                    boxStyle={{
                      border: 'none',
                      padding: '0',
                      boxShadow: 'none'
                    }}
                  />
                </Box>
                <MyIcon
                  name={loading ? 'stop' : 'core/chat/sendLight'}
                  w="1rem"
                  alignSelf="flex-end"
                  mb={1}
                  color={loading || !isInputEmpty ? 'primary.600' : 'gray.400'}
                  cursor={loading || !isInputEmpty ? 'pointer' : 'not-allowed'}
                  onClick={() => {
                    if (loading) {
                      handleStopRequest();
                    } else {
                      handleSendOptimization();
                    }
                  }}
                />
              </Flex>
            </Box>

            {codeResult && !loading && (
              <Flex gap={3} w="full" justifyContent={'end'}>
                <Button variant="primary" size="md" h={10} px={5} onClick={handleApplyCode}>
                  {t('app:apply_code')}
                </Button>
              </Flex>
            )}
          </Box>
        );
      }}
    </MyPopover>
  );
};

export default React.memo(NodeCopilot);
