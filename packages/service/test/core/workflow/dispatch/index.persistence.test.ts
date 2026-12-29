import {
  createTestWorkflowDispatch,
  runWithTestWorkflowContext,
  createTestWorkflowFileContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import { describe, expect, it, vi } from 'vitest';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import {
  FlowNodeInputTypeEnum,
  FlowNodeOutputTypeEnum,
  FlowNodeTypeEnum,
  LoopRunModeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import {
  NodeInputKeyEnum,
  NodeOutputKeyEnum,
  WorkflowIOValueTypeEnum
} from '@fastgpt/global/core/workflow/constants';
import {
  DispatchNodeResponseKeyEnum,
  SseResponseEventEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { runWorkflow as runWorkflowWithoutContext } from '@fastgpt/service/core/workflow/dispatch';

const runWorkflow = createTestWorkflowDispatch(runWorkflowWithoutContext, { newWorkflow: true });
import { callbackMap } from '@fastgpt/service/core/workflow/dispatch/constants';
import { WorkflowVariableState } from '@fastgpt/service/core/workflow/dispatch/context/variables';
import {
  composeNodeResponseDetail,
  createWorkflowNodeResponseWriter,
  getChatItemResponseData
} from '@fastgpt/service/core/chat/nodeResponseStorage';
import {
  findChatItemResponseDocs,
  findOneChatItemResponseDoc
} from '@test/utils/chatItemResponseFixture';
import { getHandleId } from '@fastgpt/global/common/workflow/reference';
import { ChatSourceTypeEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import type { WorkflowResponseType } from '@fastgpt/global/core/workflow/runtime/sse';
import { createWorkflowEntryNodeResponseSink } from '@fastgpt/service/core/workflow/dispatch/context/nodeResponse';
import { getWorkflowContext } from '@fastgpt/service/core/workflow/dispatch/context';

const createTestNodeResponseSink = ({
  writer,
  apiVersion = 'v2'
}: {
  writer: Awaited<ReturnType<typeof createWorkflowNodeResponseWriter>>;
  apiVersion?: 'v1' | 'v2';
}) =>
  createWorkflowEntryNodeResponseSink({
    writer,
    apiVersion,
    responseAllData: true,
    responseDetail: true
  });

/** 真实变量 Context 共用空配置；各场景仍显式提供自身的运行身份。 */
const createTestVariableContext = ({
  runningAppInfo,
  chatId,
  responseChatItemId
}: Pick<
  Parameters<typeof WorkflowVariableState.create>[0],
  'runningAppInfo' | 'chatId' | 'responseChatItemId'
>) =>
  WorkflowVariableState.create({
    timezone: 'Asia/Shanghai',
    runningAppInfo,
    uid: 'test-user',
    chatId,
    responseChatItemId,
    histories: [],
    variablesConfig: [],
    inputVariables: {},
    externalVariables: {}
  });

/** 仅收集结构完整的节点详情；原始字符串事件不属于节点详情。 */
const collectNodeResponses =
  (responses: ChatHistoryItemResType[]): WorkflowResponseType =>
  (event) => {
    if (event.event !== SseResponseEventEnum.flowNodeResponse || typeof event.data === 'string') {
      return;
    }
    const isNodeResponse = (value: unknown): value is ChatHistoryItemResType =>
      typeof value === 'object' &&
      value !== null &&
      'id' in value &&
      typeof value.id === 'string' &&
      'nodeId' in value &&
      typeof value.nodeId === 'string' &&
      'moduleName' in value &&
      typeof value.moduleName === 'string' &&
      'moduleType' in value &&
      typeof value.moduleType === 'string';
    if (!isNodeResponse(event.data)) throw new Error('Invalid node response event');
    responses.push(event.data);
  };

const makeInput = ({
  key,
  value,
  valueType = WorkflowIOValueTypeEnum.any,
  renderTypeList = [FlowNodeInputTypeEnum.input],
  canEdit
}: {
  key: string;
  value?: unknown;
  valueType?: WorkflowIOValueTypeEnum;
  renderTypeList?: FlowNodeInputTypeEnum[];
  canEdit?: boolean;
}) =>
  ({
    key,
    label: key,
    value,
    valueType,
    renderTypeList,
    canEdit
  }) as RuntimeNodeItemType['inputs'][number];

const makeOutput = ({
  key,
  valueType = WorkflowIOValueTypeEnum.any,
  type = FlowNodeOutputTypeEnum.static
}: {
  key: string;
  valueType?: WorkflowIOValueTypeEnum;
  type?: FlowNodeOutputTypeEnum;
}) =>
  ({
    id: key,
    key,
    label: key,
    valueType,
    type
  }) as RuntimeNodeItemType['outputs'][number];

const makeNode = (
  nodeId: string,
  flowNodeType: FlowNodeTypeEnum,
  overrides: Partial<RuntimeNodeItemType> = {}
): RuntimeNodeItemType => ({
  nodeId,
  name: nodeId,
  avatar: '',
  flowNodeType,
  showStatus: false,
  isEntry: false,
  catchError: false,
  inputs: [],
  outputs: [],
  ...overrides
});

const makeEdge = (source: string, target: string): RuntimeEdgeItemType => ({
  source,
  target,
  sourceHandle: `${source}-source-right`,
  targetHandle: `${target}-target-left`,
  status: 'waiting'
});

const createLoopRunWorkflow = (loopItems = ['alpha', 'beta']) => {
  const runtimeNodes: RuntimeNodeItemType[] = [
    makeNode('loop', FlowNodeTypeEnum.loopRun, {
      isEntry: true,
      inputs: [
        makeInput({
          key: NodeInputKeyEnum.loopRunMode,
          value: LoopRunModeEnum.array,
          valueType: WorkflowIOValueTypeEnum.string
        }),
        makeInput({
          key: NodeInputKeyEnum.loopRunInputArray,
          value: loopItems,
          valueType: WorkflowIOValueTypeEnum.arrayString
        }),
        makeInput({
          key: NodeInputKeyEnum.childrenNodeIdList,
          value: ['start', 'concat', 'end'],
          valueType: WorkflowIOValueTypeEnum.arrayString
        }),
        makeInput({
          key: 'answer',
          value: ['concat', NodeOutputKeyEnum.text],
          valueType: WorkflowIOValueTypeEnum.string,
          renderTypeList: [FlowNodeInputTypeEnum.reference],
          canEdit: true
        })
      ],
      outputs: [
        makeOutput({
          key: 'answer',
          valueType: WorkflowIOValueTypeEnum.string,
          type: FlowNodeOutputTypeEnum.dynamic
        })
      ]
    }),
    makeNode('start', FlowNodeTypeEnum.loopRunStart, {
      inputs: [
        makeInput({
          key: NodeInputKeyEnum.loopRunMode,
          value: LoopRunModeEnum.array,
          valueType: WorkflowIOValueTypeEnum.string
        }),
        makeInput({
          key: NodeInputKeyEnum.nestedStartInput
        }),
        makeInput({
          key: NodeInputKeyEnum.nestedStartIndex,
          valueType: WorkflowIOValueTypeEnum.number
        })
      ],
      outputs: [
        makeOutput({ key: NodeOutputKeyEnum.currentItem }),
        makeOutput({
          key: NodeOutputKeyEnum.currentIndex,
          valueType: WorkflowIOValueTypeEnum.number
        })
      ]
    }),
    makeNode('concat', FlowNodeTypeEnum.textEditor, {
      inputs: [
        makeInput({
          key: NodeInputKeyEnum.textareaInput,
          value: 'item={{$start.currentItem$}}',
          valueType: WorkflowIOValueTypeEnum.string,
          renderTypeList: [FlowNodeInputTypeEnum.textarea]
        }),
        makeInput({
          key: NodeInputKeyEnum.addInputParam,
          value: {},
          valueType: WorkflowIOValueTypeEnum.dynamic,
          renderTypeList: [FlowNodeInputTypeEnum.addInputParam]
        })
      ],
      outputs: [
        makeOutput({ key: NodeOutputKeyEnum.text, valueType: WorkflowIOValueTypeEnum.string })
      ]
    }),
    makeNode('end', FlowNodeTypeEnum.nestedEnd, {
      inputs: [
        makeInput({
          key: NodeInputKeyEnum.nestedEndInput,
          value: ['concat', NodeOutputKeyEnum.text],
          valueType: WorkflowIOValueTypeEnum.string,
          renderTypeList: [FlowNodeInputTypeEnum.reference]
        })
      ]
    })
  ];

  const runtimeEdges = [makeEdge('start', 'concat'), makeEdge('concat', 'end')];

  return { runtimeNodes, runtimeEdges };
};

describe('runWorkflow node response persistence', () => {
  const mockTextEditorWithModuleChildResponses = (
    parentNodeResponse: Partial<ChatHistoryItemResType> = {
      textOutput: 'parent output'
    },
    options: { publishChildResponse?: boolean; includeInlineChild?: boolean } = {}
  ) => {
    const originalTextEditorDispatch = callbackMap[FlowNodeTypeEnum.textEditor];
    callbackMap[FlowNodeTypeEnum.textEditor] = vi.fn(async ({ nodeResponseParentId }) => {
      const { nodeResponseSink } = getWorkflowContext();
      const childResponse = {
        id: 'module-child-response',
        nodeId: 'module-child-node',
        moduleName: 'Module Child',
        moduleType: FlowNodeTypeEnum.agent,
        runningTime: 1,
        totalPoints: 2
      } as ChatHistoryItemResType;

      if (options.publishChildResponse) {
        await nodeResponseSink?.publish([
          { response: childResponse, parentId: nodeResponseParentId }
        ]);
      }

      return {
        data: {
          [NodeOutputKeyEnum.text]: 'parent output'
        },
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          ...parentNodeResponse,
          ...(options.includeInlineChild || !options.publishChildResponse
            ? { childrenResponses: [childResponse] }
            : {})
        }
      };
    });

    return () => {
      callbackMap[FlowNodeTypeEnum.textEditor] = originalTextEditorDispatch;
    };
  };

  const runTextEditorWorkflowWithModuleChild = async ({
    apiVersion,
    chatId,
    responseChatItemId,
    persistToDb = true,
    retainInMemory = false,
    workflowStreamResponse
  }: {
    apiVersion: 'v1' | 'v2';
    chatId: string;
    responseChatItemId: string;
    persistToDb?: boolean;
    retainInMemory?: boolean;
    workflowStreamResponse?: WorkflowResponseType;
  }) => {
    const appId = '67e0d5535c02d1d5cdede721';
    const runningAppInfo = {
      id: appId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      name: 'Workflow Module Child App',
      teamId: '654a4107c32f3bf5f998452f',
      tmbId: '65ab7007462ada7dbb899948'
    };
    const runtimeNodes: RuntimeNodeItemType[] = [
      makeNode('parent_text_editor', FlowNodeTypeEnum.textEditor, {
        isEntry: true,
        inputs: [],
        outputs: [
          makeOutput({
            key: NodeOutputKeyEnum.text,
            valueType: WorkflowIOValueTypeEnum.string
          })
        ]
      })
    ];
    const nodeResponseWriter = await createWorkflowNodeResponseWriter({
      teamId: '654a4107c32f3bf5f998452f',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: responseChatItemId,
      persistToDb,
      retainInMemory,
      guardParentChat: false
    });

    const result = await runWorkflow({
      apiVersion,
      mode: 'chat',
      chatId,
      responseChatItemId,
      runningAppInfo,
      runningUserInfo: {
        teamId: '654a4107c32f3bf5f998452f',
        tmbId: '65ab7007462ada7dbb899948',
        teamName: 'team',
        memberName: 'member',
        contact: '',
        username: 'user'
      },
      uid: 'test-user',
      lang: 'zh-CN',
      histories: [],
      query: [{ type: 'text', text: { content: 'run module child' } }],
      variables: {},
      chatConfig: {},
      runtimeNodes,
      runtimeEdges: [],
      variableContext: await createTestVariableContext({
        runningAppInfo,
        chatId,
        responseChatItemId
      }),
      externalProvider: {},
      workflowDispatchDeep: 0,
      maxRunTimes: 20,
      stream: false,
      responseAllData: true,
      responseDetail: true,
      nodeResponseSink: createTestNodeResponseSink({
        writer: nodeResponseWriter,
        apiVersion
      }),
      workflowStreamResponse
    } as any);

    await nodeResponseWriter.close();
    return { appId, result, nodeResponseWriter };
  };

  it('attaches module child nodeResponses to the current node response when writer is enabled', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses();

    try {
      const chatId = 'workflow-module-child-chat';
      const responseChatItemId = 'workflow-module-child-ai-item';
      const { appId, result } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId,
        responseChatItemId
      });

      expect('flowResponses' in result).toBe(false);

      const detail = await getChatItemResponseData({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: responseChatItemId
      });

      expect(detail).toHaveLength(1);
      expect(detail[0]).toMatchObject({
        nodeId: 'parent_text_editor',
        childResponseCount: 1
      });
      expect(Reflect.get(detail[0], 'childTotalPoints')).toBeUndefined();
      expect(detail[0].childrenResponses).toEqual([
        expect.objectContaining({
          id: 'module-child-response',
          moduleName: 'Module Child'
        })
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('streams both parent and separately published child responses', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses(
      { textOutput: 'parent output' },
      { publishChildResponse: true }
    );

    try {
      const streamedNodeResponses: ChatHistoryItemResType[] = [];
      const { nodeResponseWriter } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId: 'workflow-module-child-stream-chat',
        responseChatItemId: 'workflow-module-child-stream-ai-item',
        retainInMemory: true,
        workflowStreamResponse: collectNodeResponses(streamedNodeResponses)
      });

      expect(streamedNodeResponses).toEqual([
        expect.objectContaining({
          id: 'module-child-response',
          parentId: expect.any(String)
        }),
        expect.objectContaining({
          nodeId: 'parent_text_editor',
          textOutput: 'parent output'
        })
      ]);
      expect(nodeResponseWriter.getFlatNodeResponses().map((response) => response.id)).toEqual(
        streamedNodeResponses.map((response) => response.id)
      );
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('deduplicates a child that is both published separately and included by the parent', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses(
      { textOutput: 'parent output' },
      { publishChildResponse: true, includeInlineChild: true }
    );

    try {
      const streamedNodeResponses: ChatHistoryItemResType[] = [];
      const { appId, nodeResponseWriter } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId: 'workflow-module-child-duplicate-chat',
        responseChatItemId: 'workflow-module-child-duplicate-ai-item',
        retainInMemory: true,
        workflowStreamResponse: collectNodeResponses(streamedNodeResponses)
      });

      const flatResponses = nodeResponseWriter.getFlatNodeResponses();
      expect(flatResponses).toHaveLength(2);
      expect(flatResponses.map((response) => response.id)).toEqual([
        'module-child-response',
        expect.any(String)
      ]);
      expect(streamedNodeResponses).toHaveLength(2);
      expect(streamedNodeResponses.map((response) => response.id)).toEqual([
        'module-child-response',
        expect.any(String)
      ]);
      expect(streamedNodeResponses[1].childrenResponses).toBeUndefined();

      const detail = await getChatItemResponseData({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId: 'workflow-module-child-duplicate-chat',
        chatItemDataId: 'workflow-module-child-duplicate-ai-item'
      });

      expect(detail).toHaveLength(1);
      expect(detail[0].childResponseCount).toBe(1);
      expect(detail[0].childrenResponses).toEqual([
        expect.objectContaining({
          id: 'module-child-response',
          nodeId: 'module-child-node'
        })
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('streams a node response with inline child details when children were not published separately', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses({
      textOutput: 'parent output'
    });

    try {
      const streamedNodeResponses: ChatHistoryItemResType[] = [];
      await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId: 'workflow-module-child-inline-chat',
        responseChatItemId: 'workflow-module-child-inline-ai-item',
        workflowStreamResponse: collectNodeResponses(streamedNodeResponses)
      });

      expect(streamedNodeResponses).toEqual([
        expect.objectContaining({
          nodeId: 'parent_text_editor',
          childrenResponses: [
            expect.objectContaining({
              id: 'module-child-response',
              moduleName: 'Module Child'
            })
          ]
        })
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('keeps separately published parent and child rows in the v1 final response', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses(
      { textOutput: 'parent output' },
      { publishChildResponse: true }
    );

    try {
      const { result, nodeResponseWriter } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v1',
        chatId: 'workflow-v1-module-child-stream-chat',
        responseChatItemId: 'workflow-v1-module-child-stream-ai-item',
        retainInMemory: true
      });

      expect('flowResponses' in result).toBe(false);
      expect(nodeResponseWriter.getFlatNodeResponses().map((response) => response.id)).toEqual([
        'module-child-response',
        expect.any(String)
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('streams the parent error with inline module child details', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses({
      error: 'parent agent failed'
    });

    try {
      const streamedNodeResponses: ChatHistoryItemResType[] = [];
      await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId: 'workflow-module-child-error-chat',
        responseChatItemId: 'workflow-module-child-error-ai-item',
        workflowStreamResponse: collectNodeResponses(streamedNodeResponses)
      });

      expect(streamedNodeResponses).toEqual([
        expect.objectContaining({
          nodeId: 'parent_text_editor',
          error: 'parent agent failed',
          childResponseCount: 1,
          childrenResponses: [
            expect.objectContaining({
              id: 'module-child-response',
              moduleName: 'Module Child'
            })
          ]
        })
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('drops root flowResponses for v1 while also writing flat rows', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses();

    try {
      const chatId = 'workflow-v1-module-child-chat';
      const responseChatItemId = 'workflow-v1-module-child-ai-item';
      const { appId, result } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v1',
        chatId,
        responseChatItemId
      });

      expect('flowResponses' in result).toBe(false);

      const detail = await getChatItemResponseData({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: responseChatItemId
      });

      expect(detail).toHaveLength(1);
      expect(detail[0].childrenResponses?.map((item) => item.id)).toEqual([
        'module-child-response'
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('allows final responseData callers to collect flat nodeResponses from writer memory', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses();

    try {
      const { result, nodeResponseWriter } = await runTextEditorWorkflowWithModuleChild({
        apiVersion: 'v2',
        chatId: 'workflow-listener-chat',
        responseChatItemId: 'workflow-listener-ai-item',
        persistToDb: false,
        retainInMemory: true
      });

      expect('flowResponses' in result).toBe(false);
      const detail = composeNodeResponseDetail(
        nodeResponseWriter.getFlatNodeResponses().map((response) => ({ data: response }))
      );
      expect(detail).toEqual([
        expect.objectContaining({
          nodeId: 'parent_text_editor',
          childResponseCount: 1,
          childrenResponses: [
            expect.objectContaining({
              id: 'module-child-response',
              nodeId: 'module-child-node'
            })
          ]
        })
      ]);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('collects debug nodeResponses through a no-op writer without writing chat rows', async () => {
    const restoreTextEditorDispatch = mockTextEditorWithModuleChildResponses();

    try {
      const appId = '67e0d5535c02d1d5cdede722';
      const chatId = 'workflow-debug-no-record-chat';
      const runtimeNodes: RuntimeNodeItemType[] = [
        makeNode('parent_text_editor', FlowNodeTypeEnum.textEditor, {
          isEntry: true,
          inputs: [],
          outputs: [
            makeOutput({
              key: NodeOutputKeyEnum.text,
              valueType: WorkflowIOValueTypeEnum.string
            })
          ]
        })
      ];
      const runningAppInfo = {
        id: appId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        name: 'Workflow Debug App',
        teamId: '654a4107c32f3bf5f998452f',
        tmbId: '65ab7007462ada7dbb899948'
      };
      const nodeResponseWriter = await createWorkflowNodeResponseWriter({
        teamId: runningAppInfo.teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: 'workflow-debug-ai-item',
        persistToDb: false,
        retainInMemory: true
      });

      await runWorkflow({
        apiVersion: 'v2',
        mode: 'debug',
        chatId,
        responseChatItemId: 'workflow-debug-ai-item',
        runningAppInfo,
        runningUserInfo: {
          teamId: '654a4107c32f3bf5f998452f',
          tmbId: '65ab7007462ada7dbb899948',
          teamName: 'team',
          memberName: 'member',
          contact: '',
          username: 'user'
        },
        uid: 'test-user',
        lang: 'zh-CN',
        histories: [],
        query: [{ type: 'text', text: { content: 'debug run' } }],
        variables: {},
        chatConfig: {},
        runtimeNodes,
        runtimeEdges: [],
        variableContext: await createTestVariableContext({ runningAppInfo, chatId }),
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 20,
        stream: false,
        responseAllData: true,
        responseDetail: true,
        nodeResponseSink: createTestNodeResponseSink({ writer: nodeResponseWriter })
      } as any);
      await nodeResponseWriter.close();

      const detail = composeNodeResponseDetail(
        nodeResponseWriter.getFlatNodeResponses().map((response) => ({ data: response }))
      );
      const parentResponse = detail[0];
      const childResponse = parentResponse.childrenResponses?.[0];
      expect(parentResponse).toMatchObject({
        nodeId: 'parent_text_editor',
        moduleType: FlowNodeTypeEnum.textEditor,
        childResponseCount: 1,
        childrenResponses: [expect.objectContaining({ nodeId: 'module-child-node' })]
      });
      expect(childResponse).toMatchObject({
        nodeId: 'module-child-node'
      });

      const rows = await findChatItemResponseDocs({
        appId,
        chatId
      });
      expect(rows).toHaveLength(0);
    } finally {
      restoreTextEditorDispatch();
    }
  });

  it('persists caught workflow errors in detail without marking runtime summary as failed', async () => {
    const originalTextEditorDispatch = callbackMap[FlowNodeTypeEnum.textEditor];
    callbackMap[FlowNodeTypeEnum.textEditor] = vi
      .fn()
      .mockResolvedValueOnce({
        rawError: new Error('upstream timeout'),
        error: { [NodeOutputKeyEnum.errorText]: 'upstream timeout' },
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          errorText: 'upstream timeout'
        }
      })
      .mockResolvedValueOnce({
        data: {
          [NodeOutputKeyEnum.text]: 'fallback answer'
        },
        [DispatchNodeResponseKeyEnum.nodeResponse]: {
          textOutput: 'fallback answer'
        }
      });

    try {
      const appId = '67e0d5535c02d1d5cdede725';
      const chatId = 'workflow-caught-error-chat';
      const responseChatItemId = 'workflow-caught-error-ai-item';
      const runningAppInfo = {
        id: appId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        name: 'Workflow Caught Error App',
        teamId: '654a4107c32f3bf5f998452f',
        tmbId: '65ab7007462ada7dbb899948'
      };
      const runtimeNodes: RuntimeNodeItemType[] = [
        makeNode('error_node', FlowNodeTypeEnum.textEditor, {
          isEntry: true,
          catchError: true,
          outputs: [makeOutput({ key: NodeOutputKeyEnum.text })]
        }),
        makeNode('fallback_node', FlowNodeTypeEnum.textEditor, {
          outputs: [makeOutput({ key: NodeOutputKeyEnum.text })]
        })
      ];
      const runtimeEdges: RuntimeEdgeItemType[] = [
        {
          ...makeEdge('error_node', 'fallback_node'),
          sourceHandle: getHandleId({ nodeId: 'error_node', type: 'source_catch', key: 'right' })
        }
      ];
      const nodeResponseWriter = await createWorkflowNodeResponseWriter({
        teamId: runningAppInfo.teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: responseChatItemId,
        guardParentChat: false
      });

      const result = await runWorkflow({
        apiVersion: 'v2',
        mode: 'chat',
        chatId,
        responseChatItemId,
        runningAppInfo,
        runningUserInfo: {
          teamId: runningAppInfo.teamId,
          tmbId: runningAppInfo.tmbId,
          teamName: 'team',
          memberName: 'member',
          contact: '',
          username: 'user'
        },
        uid: 'test-user',
        lang: 'zh-CN',
        histories: [],
        query: [{ type: 'text', text: { content: 'recover' } }],
        variables: {},
        chatConfig: {},
        runtimeNodes,
        runtimeEdges,
        variableContext: await createTestVariableContext({
          runningAppInfo,
          chatId,
          responseChatItemId
        }),
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 20,
        stream: false,
        isToolCall: true,
        responseAllData: true,
        responseDetail: true,
        nodeResponseSink: createTestNodeResponseSink({ writer: nodeResponseWriter })
      } as any);
      await nodeResponseWriter.close();

      const detail = await getChatItemResponseData({
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: responseChatItemId
      });

      expect(result.workflowRuntimeSummary).toMatchObject({
        errorCount: 0
      });
      expect(result.workflowRuntimeSummary.errorText).toBeUndefined();
      expect(detail).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            nodeId: 'error_node',
            errorText: 'upstream timeout',
            errorCaptured: true
          }),
          expect.objectContaining({
            nodeId: 'fallback_node',
            textOutput: 'fallback answer'
          })
        ])
      );
    } finally {
      callbackMap[FlowNodeTypeEnum.textEditor] = originalTextEditorDispatch;
    }
  });

  it('returns the runtime node response id when workflow pauses on an interactive node', async () => {
    const appId = '67e0d5535c02d1d5cdede723';
    const chatId = 'workflow-interactive-node-response-chat';
    const responseChatItemId = 'workflow-interactive-node-response-ai-item';
    const runningAppInfo = {
      id: appId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      name: 'Workflow Interactive App',
      teamId: '654a4107c32f3bf5f998452f',
      tmbId: '65ab7007462ada7dbb899948'
    };
    const runtimeNodes: RuntimeNodeItemType[] = [
      makeNode('select_node', FlowNodeTypeEnum.userSelect, {
        isEntry: true,
        inputs: [
          makeInput({
            key: NodeInputKeyEnum.description,
            value: 'Choose one',
            valueType: WorkflowIOValueTypeEnum.string
          }),
          makeInput({
            key: NodeInputKeyEnum.userSelectOptions,
            value: [
              {
                key: 'a',
                value: 'A'
              }
            ],
            valueType: WorkflowIOValueTypeEnum.arrayObject
          })
        ]
      })
    ];
    const nodeResponseWriter = await createWorkflowNodeResponseWriter({
      teamId: runningAppInfo.teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: responseChatItemId,
      guardParentChat: false
    });

    const result = await runWorkflow({
      apiVersion: 'v2',
      mode: 'chat',
      chatId,
      responseChatItemId,
      runningAppInfo,
      runningUserInfo: {
        teamId: runningAppInfo.teamId,
        tmbId: runningAppInfo.tmbId,
        teamName: 'team',
        memberName: 'member',
        contact: '',
        username: 'user'
      },
      uid: 'test-user',
      lang: 'zh-CN',
      histories: [],
      query: [{ type: 'text', text: { content: 'pause' } }],
      variables: {},
      chatConfig: {},
      runtimeNodes,
      runtimeEdges: [],
      variableContext: await createTestVariableContext({
        runningAppInfo,
        chatId,
        responseChatItemId
      }),
      externalProvider: {},
      workflowDispatchDeep: 0,
      maxRunTimes: 20,
      stream: false,
      responseAllData: true,
      responseDetail: true,
      nodeResponseSink: createTestNodeResponseSink({ writer: nodeResponseWriter })
    } as any);
    await nodeResponseWriter.close();

    const interactive = result.workflowInteractiveResponse;
    expect(interactive).toEqual(
      expect.objectContaining({
        type: 'userSelect',
        interruptId: expect.any(String),
        status: 'pending'
      })
    );
    expect(result.workflowSuspendResult?.pendingInterrupts).toEqual([
      expect.objectContaining({
        sourceNodeId: 'select_node',
        scopePath: 'root/select_node'
      })
    ]);
    const rows = await findChatItemResponseDocs({
      appId,
      chatId,
      chatItemDataId: responseChatItemId
    });
    expect(rows).toHaveLength(0);
  });

  it('bubbles nested child interrupts flatly to root without wrapping', async () => {
    const originalToolCallDispatch = callbackMap[FlowNodeTypeEnum.toolCall];
    const childInterrupt = {
      interruptId: 'int_child_select',
      scopePath: 'root/tool_call_node/call_search/select_node',
      rootEntryNodeId: 'tool_call_node',
      sourceNodeId: 'select_node',
      priority: 1 as const,
      parentToolCallId: 'call_search',
      prompt: {
        type: 'userSelect' as const,
        params: {
          description: 'Choose one',
          userSelectOptions: []
        }
      }
    };
    callbackMap[FlowNodeTypeEnum.toolCall] = vi.fn(async () => ({
      [DispatchNodeResponseKeyEnum.interactive]: {
        type: 'suspended' as const,
        pendingInterrupts: [childInterrupt]
      },
      [DispatchNodeResponseKeyEnum.nodeResponse]: {
        totalPoints: 0
      }
    }));

    try {
      const appId = '67e0d5535c02d1d5cdede724';
      const chatId = 'workflow-nested-interactive-node-response-chat';
      const responseChatItemId = 'workflow-nested-interactive-node-response-ai-item';
      const runningAppInfo = {
        id: appId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        name: 'Workflow Nested Interactive App',
        teamId: '654a4107c32f3bf5f998452f',
        tmbId: '65ab7007462ada7dbb899948'
      };
      const runtimeNodes: RuntimeNodeItemType[] = [
        makeNode('tool_call_node', FlowNodeTypeEnum.toolCall, {
          isEntry: true
        })
      ];
      const nodeResponseWriter = await createWorkflowNodeResponseWriter({
        teamId: runningAppInfo.teamId,
        sourceType: ChatSourceTypeEnum.app,
        sourceId: appId,
        chatId,
        chatItemDataId: responseChatItemId,
        guardParentChat: false
      });

      const result = await runWorkflow({
        apiVersion: 'v2',
        mode: 'chat',
        chatId,
        responseChatItemId,
        runningAppInfo,
        runningUserInfo: {
          teamId: runningAppInfo.teamId,
          tmbId: runningAppInfo.tmbId,
          teamName: 'team',
          memberName: 'member',
          contact: '',
          username: 'user'
        },
        uid: 'test-user',
        lang: 'zh-CN',
        histories: [],
        query: [{ type: 'text', text: { content: 'pause' } }],
        variables: {},
        chatConfig: {},
        runtimeNodes,
        runtimeEdges: [],
        variableContext: await createTestVariableContext({
          runningAppInfo,
          chatId,
          responseChatItemId
        }),
        externalProvider: {},
        workflowDispatchDeep: 0,
        maxRunTimes: 20,
        stream: false,
        responseAllData: true,
        responseDetail: true,
        nodeResponseSink: createTestNodeResponseSink({ writer: nodeResponseWriter })
      } as any);
      await nodeResponseWriter.close();

      const interactive = result.workflowInteractiveResponse;
      expect(interactive).toEqual(
        expect.objectContaining({
          type: 'userSelect',
          interruptId: 'int_child_select',
          status: 'pending'
        })
      );
      expect(result.workflowSuspendResult?.pendingInterrupts).toEqual([
        {
          ...childInterrupt,
          nodeName: 'tool_call_node'
        }
      ]);
    } finally {
      callbackMap[FlowNodeTypeEnum.toolCall] = originalToolCallDispatch;
    }
  });

  it('persists Share citation metadata before filtering it from SSE', async () => {
    const appId = '67e0d5535c02d1d5cdede726';
    const chatId = 'workflow-share-private-cite-chat';
    const responseChatItemId = 'workflow-share-private-cite-ai-item';
    const nodeResponseWriter = await createWorkflowNodeResponseWriter({
      teamId: '654a4107c32f3bf5f998452f',
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      chatId,
      chatItemDataId: responseChatItemId,
      guardParentChat: false
    });
    const responseEvents: ChatHistoryItemResType[] = [];
    const nodeResponseSink = createWorkflowEntryNodeResponseSink({
      writer: nodeResponseWriter,
      apiVersion: 'v2',
      responseAllData: false,
      responseDetail: false
    });
    await runWithTestWorkflowContext(
      {
        fileContext: await createTestWorkflowFileContext(),
        mcpClientMemory: {},
        checkIsStopping: () => false,
        workflowStreamResponse: collectNodeResponses(responseEvents)
      },
      () =>
        nodeResponseSink.publish([
          {
            response: {
              id: 'share-dataset-response',
              parentId: 'share-agent-response',
              nodeId: 'share-dataset-node',
              moduleName: 'Dataset Search',
              moduleType: FlowNodeTypeEnum.datasetSearchNode,
              runningTime: 1,
              quoteList: [
                {
                  id: 'share-quote',
                  datasetId: 'share-dataset',
                  collectionId: 'share-collection',
                  sourceId: 'share-source',
                  sourceName: 'private-source-name',
                  q: 'private question',
                  a: 'private answer',
                  updateTime: new Date('2026-01-01T00:00:00Z'),
                  chunkIndex: 0,
                  score: []
                }
              ],
              toolInput: { secret: true }
            } as ChatHistoryItemResType
          }
        ])
    );
    await nodeResponseSink.close();

    const row = await findOneChatItemResponseDoc({
      appId,
      chatId,
      chatItemDataId: responseChatItemId
    });
    expect(row?.data).toMatchObject({
      id: 'share-dataset-response',
      parentId: 'share-agent-response',
      quoteList: [
        {
          id: 'share-quote',
          datasetId: 'share-dataset',
          collectionId: 'share-collection',
          sourceId: 'share-source',
          sourceName: 'private-source-name'
        }
      ],
      toolInput: { secret: true }
    });
    expect(row?.data?.quoteList?.[0]).not.toHaveProperty('q');
    expect(row?.data?.quoteList?.[0]).not.toHaveProperty('a');
    expect(responseEvents).toEqual([
      {
        id: 'share-dataset-response',
        parentId: 'share-agent-response',
        nodeId: 'share-dataset-node',
        moduleName: 'Dataset Search',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        runningTime: 1
      }
    ]);
  });

  it('streams batched node responses into v2 flat rows and composes childrenResponses on detail read', async () => {
    const loopItems = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'];
    const { runtimeNodes, runtimeEdges } = createLoopRunWorkflow(loopItems);
    const responseEvents: unknown[] = [];
    const chatId = 'workflow-persistence-chat';
    const responseChatItemId = 'workflow-persistence-ai-item';
    const appId = '67e0d5535c02d1d5cdede71f';
    const runningAppInfo = {
      id: appId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: appId,
      name: 'Workflow Persistence App',
      teamId: '654a4107c32f3bf5f998452f',
      tmbId: '65ab7007462ada7dbb899948'
    };
    const nodeResponseWriter = await createWorkflowNodeResponseWriter({
      teamId: runningAppInfo.teamId,
      sourceType: ChatSourceTypeEnum.app,
      sourceId: runningAppInfo.id,
      chatId,
      chatItemDataId: responseChatItemId,
      guardParentChat: false
    });
    const workflowStreamResponse: WorkflowResponseType = (event) => {
      if (event.data && event.event) {
        responseEvents.push(event.data);
      }
    };

    const result = await runWorkflow({
      apiVersion: 'v2',
      mode: 'chat',
      chatId,
      responseChatItemId,
      runningAppInfo,
      runningUserInfo: {
        teamId: runningAppInfo.teamId,
        tmbId: runningAppInfo.tmbId,
        teamName: 'team',
        memberName: 'member',
        contact: '',
        username: 'user'
      },
      uid: 'test-user',
      lang: 'zh-CN',
      histories: [],
      query: [{ type: 'text', text: { content: 'run loop' } }],
      variables: {},
      chatConfig: {},
      runtimeNodes,
      runtimeEdges,
      variableContext: await createTestVariableContext({
        runningAppInfo,
        chatId,
        responseChatItemId
      }),
      externalProvider: {},
      workflowDispatchDeep: 0,
      maxRunTimes: 20,
      stream: true,
      responseAllData: true,
      responseDetail: true,
      nodeResponseSink: createTestNodeResponseSink({ writer: nodeResponseWriter }),

      workflowStreamResponse
    } as any);
    await nodeResponseWriter.close();

    expect('flowResponses' in result).toBe(false);
    expect(result.workflowRuntimeSummary).toMatchObject({
      citeCollectionIds: [],
      errorCount: 0,
      totalPoints: 0,
      llmInputTokens: expect.any(Number),
      llmOutputTokens: expect.any(Number)
    });

    const rows = await findChatItemResponseDocs(
      {
        appId: runningAppInfo.id,
        chatId,
        chatItemDataId: responseChatItemId
      },
      { sort: { _id: 1 } }
    );
    expect(rows).toHaveLength(1 + loopItems.length * 4);
    const moduleTypeCounts = rows.reduce<Record<string, number>>((acc, row) => {
      const moduleType = row.data!.moduleType;
      acc[moduleType] = (acc[moduleType] || 0) + 1;
      return acc;
    }, {});
    expect(moduleTypeCounts).toMatchObject({
      [FlowNodeTypeEnum.loopRun]: 1 + loopItems.length,
      [FlowNodeTypeEnum.loopRunStart]: loopItems.length,
      [FlowNodeTypeEnum.textEditor]: loopItems.length,
      [FlowNodeTypeEnum.nestedEnd]: loopItems.length
    });

    const rootRow = rows.find((row) => !row.data?.parentId)!;
    const rootData = rootRow.data!;
    expect(rootData.parentId).toBeUndefined();
    expect(rootData.childrenResponses).toBeUndefined();
    expect(rootData.childResponseCount).toBe(loopItems.length * 4);
    expect(Reflect.get(rootData, 'childTotalPoints')).toBeUndefined();

    rows
      .filter(
        (row) => row.data?.moduleType === FlowNodeTypeEnum.loopRun && row.data.id !== rootData.id
      )
      .forEach((row) => {
        expect(Reflect.get(row.data!, 'childTotalPoints')).toBeUndefined();
      });

    const detail = await getChatItemResponseData({
      sourceType: ChatSourceTypeEnum.app,
      sourceId: runningAppInfo.id,
      chatId,
      chatItemDataId: responseChatItemId
    });

    expect(detail).toHaveLength(1);
    expect(detail[0]).toMatchObject({
      moduleType: FlowNodeTypeEnum.loopRun,
      loopRunIterations: loopItems.length,
      childResponseCount: loopItems.length * 4
    });
    expect(Reflect.get(detail[0], 'childTotalPoints')).toBeUndefined();
    expect(detail[0].childrenResponses).toHaveLength(loopItems.length);
    expect(detail[0].childrenResponses?.map((item) => item.moduleType)).toEqual(
      Array(loopItems.length).fill(FlowNodeTypeEnum.loopRun)
    );
    detail[0].childrenResponses?.forEach((iterationResponse, index) => {
      const iterationChildren: ChatHistoryItemResType[] = iterationResponse.childrenResponses ?? [];
      expect(iterationResponse.childResponseCount).toBe(3);
      expect(iterationChildren.map((item) => item.moduleType)).toEqual([
        FlowNodeTypeEnum.loopRunStart,
        FlowNodeTypeEnum.textEditor,
        FlowNodeTypeEnum.nestedEnd
      ]);
      expect(iterationResponse.loopOutputValue).toEqual({
        answer: `item=${loopItems[index]}`
      });
    });

    const streamedNodeResponses = responseEvents.filter(
      (item: any) => item?.id && item?.moduleType
    ) as Array<{ id: string; parentId?: string; nodeId: string; moduleType: FlowNodeTypeEnum }>;
    expect(streamedNodeResponses.some((item) => item.moduleType === FlowNodeTypeEnum.loopRun)).toBe(
      true
    );
    const streamedIterationWrappers = streamedNodeResponses.filter(
      (item) => item.moduleType === FlowNodeTypeEnum.loopRun && item.nodeId === item.id
    );
    expect(streamedIterationWrappers).toHaveLength(loopItems.length);
    expect(streamedIterationWrappers.map((item) => item.parentId)).toEqual(
      Array(loopItems.length).fill(rootData.id)
    );
    expect(
      streamedNodeResponses.filter((item) => item.moduleType === FlowNodeTypeEnum.loopRunStart)
    ).toHaveLength(loopItems.length);
    expect(
      streamedNodeResponses.filter((item) => item.moduleType === FlowNodeTypeEnum.textEditor)
    ).toHaveLength(loopItems.length);
    expect(
      streamedNodeResponses.filter((item) => item.moduleType === FlowNodeTypeEnum.nestedEnd)
    ).toHaveLength(loopItems.length);
    expect(streamedNodeResponses.every((item) => item.id)).toBe(true);
  });
});
