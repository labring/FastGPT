import { expect, it } from 'vitest';
import { graphNode, graphEdge, runGraph } from './testUtils/workflowGraph';
import {
  FlowNodeTypeEnum,
  FlowNodeInputTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import { WorkflowIOValueTypeEnum } from '@fastgpt/global/core/workflow/constants';
import { storeEdges2RuntimeEdges } from '@fastgpt/global/core/workflow/runtime/utils';
import { ChatRoleEnum, ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { HistoricalChatItemType, UserChatItemType } from '@fastgpt/global/core/chat/type';
import { countChatItemDocs } from '@test/utils/chatItemFixture';
import { getChatItems } from '@fastgpt/service/core/chat/controller';
import { preChatRound } from '@fastgpt/service/core/chat/utils/prepare';
import { finalizeChatRound, updateInteractiveChat } from '@fastgpt/service/core/chat/saveChat';
import { createWorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/context';
import { workflowCheckpointService } from '@fastgpt/service/core/workflow/checkpoint/service';
import { prepareWorkflowFileContext } from '@fastgpt/service/core/workflow/dispatch/context/file';

it('resumes persisted form and select in one round via WorkflowCheckpoint', async () => {
  // 对应用户导出的“回复 → 表单 → 用户选择 → 回复”：两个交互均未填写说明文字。
  const nodes = [
    graphNode({
      id: 'answer',
      type: FlowNodeTypeEnum.answerNode,
      params: { text: '我是子工作流' },
      isEntry: true
    }),
    graphNode({
      id: 'form',
      type: FlowNodeTypeEnum.formInput,
      params: {
        description: undefined,
        userInputForms: [
          {
            type: FlowNodeInputTypeEnum.input,
            key: '表单',
            label: '表单',
            valueType: WorkflowIOValueTypeEnum.string,
            required: false,
            defaultValue: '22'
          }
        ]
      }
    }),
    graphNode({
      id: 'select',
      type: FlowNodeTypeEnum.userSelect,
      params: {
        description: undefined,
        userSelectOptions: [
          { key: 'yes', value: 'Confirm' },
          { key: 'no', value: 'Cancel' }
        ]
      }
    }),
    graphNode({ id: 'end', type: FlowNodeTypeEnum.answerNode, params: { text: '子工作流结束' } })
  ];
  const edges = [
    graphEdge({ source: 'answer', target: 'form' }),
    graphEdge({ source: 'form', target: 'select' }),
    ...['yes', 'no'].map((handle) => graphEdge({ source: 'select', target: 'end', handle }))
  ];
  nodes.forEach((node) => {
    if (node.flowNodeType === FlowNodeTypeEnum.answerNode) {
      node.inputs[0].selectedType = FlowNodeInputTypeEnum.textarea;
      node.inputs[0].renderTypeList = [FlowNodeInputTypeEnum.textarea];
    }
  });
  const source = {
    sourceType: ChatSourceTypeEnum.app,
    sourceId: '67e0d5535c02d1d5cdede721',
    chatId: 'interactive-checkpoint-round'
  };
  const props = {
    ...source,
    teamId: '654a4107c32f3bf5f998452f',
    tmbId: '65ab7007462ada7dbb899948',
    source: 'test' as const,
    responseChatItemId: 'round-id',
    fixedTitle: 'interactive test'
  };
  const input = (text: string): UserChatItemType => ({
    obj: ChatRoleEnum.Human,
    value: [{ text: { content: text } }]
  });

  /** 从数据库 checkpoint 恢复交互，并经过与 API 相同的占位准备、执行、结果保存流程。 */
  const runRound = async (text: string, histories: readonly HistoricalChatItemType[] = []) => {
    const userContent = input(text);
    const { histories: preparedHistories } = await prepareWorkflowFileContext({
      query: userContent.value,
      histories,
      scope: {
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        uid: props.tmbId,
        chatId: source.chatId
      },
      maxFileAmount: 20
    });
    const prepared = await preChatRound({
      ...props,
      userContent,
      resolveInteractiveCheckpoint: true
    });
    try {
      await prepared.titleGeneration;
      expect(prepared.responseChatItemId).toBe('round-id');
      expect(prepared.shouldFinalizePreparedRound).toBe(histories.length === 0);
      const isResume = Boolean(prepared.activeCheckpoint && prepared.answeringInterrupt);
      const checkpointContext = isResume
        ? createWorkflowCheckpointContext({
            checkpoint: prepared.activeCheckpoint,
            answeringInterrupt: prepared.answeringInterrupt
          })
        : createWorkflowCheckpointContext();
      const { result, responses } = await runGraph({
        nodes: structuredClone(nodes).map((node) => ({
          ...node,
          isEntry: isResume ? false : node.nodeId === 'answer'
        })),
        edges: storeEdges2RuntimeEdges(edges),
        overrides: {
          checkpointContext,
          histories: preparedHistories,
          query: userContent.value
        }
      });
      expect(result.workflowRuntimeSummary.errorCount, JSON.stringify(responses)).toBe(0);
      const pending = result.workflowInteractiveResponse;
      if (pending?.type === 'userInput' || pending?.type === 'userSelect') {
        expect(pending.params.description).toBe('');
      }
      const saveProps = {
        ...props,
        nodes: [],
        userContent,
        aiContent: {
          obj: ChatRoleEnum.AI as const,
          dataId: prepared.responseChatItemId,
          value: result.assistantResponses
        },
        variables: {},
        durationSeconds: 1,
        workflowSuspendResult: result.workflowSuspendResult
      };
      if (prepared.activeCheckpoint && prepared.answeringInterrupt) {
        await updateInteractiveChat({
          ...saveProps,
          activeCheckpoint: prepared.activeCheckpoint,
          answeringInterrupt: prepared.answeringInterrupt
        });
      } else {
        await finalizeChatRound(saveProps);
      }
      const saved = await getChatItems({ ...source, offset: 0, limit: 20, field: 'obj value' });
      return saved.histories;
    } finally {
      await prepared.releaseGenerationLease?.();
    }
  };

  const awaitingForm = await runRound('1');
  const cpAfterForm = await workflowCheckpointService.findActiveByChat(source);
  expect(cpAfterForm?.pendingInterrupts[0]?.prompt.type).toBe('userInput');
  expect(awaitingForm.at(-1)?.value.at(-1)?.interactive).toMatchObject({
    type: 'userInput',
    status: 'pending'
  });

  const awaitingChoice = await runRound(JSON.stringify({ 表单: '22' }), awaitingForm);
  const cpAfterSelect = await workflowCheckpointService.findActiveByChat(source);
  expect(cpAfterSelect?.pendingInterrupts[0]?.prompt.type).toBe('userSelect');
  expect(awaitingChoice.at(-1)?.value.at(-1)?.interactive).toMatchObject({
    type: 'userSelect',
    status: 'pending'
  });

  const completed = await runRound('Confirm', awaitingChoice);
  expect(await workflowCheckpointService.findActiveByChat(source)).toBeNull();
  expect(completed.at(-1)?.value).toContainEqual({ text: { content: '\n子工作流结束' } });
  expect(await countChatItemDocs({ appId: source.sourceId, chatId: source.chatId })).toBe(2);
}, 40_000); // 三轮交互均执行真实 Mongo 读写，为冷启动和并发套件留出余量。
