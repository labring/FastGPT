import {
  createTestWorkflowFileContext,
  runWithTestWorkflowContext as runWithContext
} from '@fastgpt/service/test/core/workflow/dispatch/context/fixtures';
import type { AppRepository } from '@fastgpt/dal/db/repos/app/repo.type';
import { beforeEach, describe, it, expect, vi } from 'vitest';

import {
  getWorkflowResponseWrite,
  getWorkflowChildResponseWrite,
  filterOrphanEdges,
  filterToolNodeIdByEdges,
  getAgentLoopHistories,
  getHistories,
  removeUnfinishedInteractiveHistories,
  checkQuoteQAValue,
  filterSystemVariables,
  formatHttpError,
  rewriteRuntimeWorkFlow as rewriteRuntimeWorkFlowRaw,
  getNodeErrResponse,
  safePoints
} from '@fastgpt/service/core/workflow/dispatch/utils';

const rewriteRuntimeWorkFlow = (
  params: Parameters<typeof rewriteRuntimeWorkFlowRaw>[0]
): ReturnType<typeof rewriteRuntimeWorkFlowRaw> =>
  rewriteRuntimeWorkFlowRaw({
    hasVerifiedMember: true,
    ...params
  });
import {
  summarizeRuntimeNodeResponses,
  createNodeSummary,
  createWorkflowRuntimeSummary,
  mergeWorkflowRuntimeSummary,
  runtimeSummaryToNodeSummary,
  stripNodeSummaryErrorFields
} from '@fastgpt/service/core/workflow/dispatch/utils/summary';
import { responseWrite } from '@fastgpt/service/common/response';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { isUserConfigError, UserConfigError } from '@fastgpt/global/common/error/utils';
import { NodeOutputKeyEnum } from '@fastgpt/global/core/workflow/constants';
import {
  SseResponseEventEnum,
  DispatchNodeResponseKeyEnum
} from '@fastgpt/global/core/workflow/runtime/constants';
import { workflowSseEvent } from '@fastgpt/global/core/workflow/runtime/sse';
import {
  FlowNodeInputTypeEnum,
  FlowNodeTypeEnum
} from '@fastgpt/global/core/workflow/node/constant';
import type { RuntimeEdgeItemType } from '@fastgpt/global/core/workflow/type/edge';
import type { RuntimeNodeItemType } from '@fastgpt/global/core/workflow/runtime/type';

const mockGetSystemToolRunTimeNodeFromSystemToolset = vi.fn();
vi.mock('@fastgpt/service/core/workflow/utils', () => ({
  getSystemToolRunTimeNodeFromSystemToolset: (...args: any[]) =>
    mockGetSystemToolRunTimeNodeFromSystemToolset(...args)
}));

const mockAuthAppByTmbId = vi.fn();
vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authAppByTmbId: (...args: any[]) => mockAuthAppByTmbId(...args)
}));

const mockAppLookupOne = vi.fn();
const mockAppLookupMany = vi.fn((_query?: unknown) => ({ lean: vi.fn().mockResolvedValue([]) }));

vi.mock('@fastgpt/dal/db/container', async (importOriginal) => {
  const [{ createDalRepoContainerMock }, actual] = await Promise.all([
    import('@fastgpt/service/test/utils/dalRepoMock'),
    importOriginal<typeof import('@fastgpt/dal/db/container')>()
  ]);
  return createDalRepoContainerMock({
    actual,
    tokenName: 'AppRepository',
    overrides: {
      findActiveById: (async ({ id }) => {
        const query = mockAppLookupOne({ _id: id });
        return query?.lean ? ((await query.lean()) ?? null) : null;
      }) as AppRepository['findActiveById']
    }
  });
});

const mockGetMCPChildren = vi.fn();
vi.mock('@fastgpt/service/core/app/mcp', () => ({
  getMCPChildren: (...args: any[]) => mockGetMCPChildren(...args)
}));

const mockGetHTTPToolList = vi.fn();
vi.mock('@fastgpt/service/core/app/http', () => ({
  getHTTPToolList: (...args: any[]) => mockGetHTTPToolList(...args)
}));

describe('getWorkflowResponseWrite', () => {
  const mockRes = () => {
    const res: any = { closed: false };
    return res;
  };

  it('should return a function', () => {
    const fn = getWorkflowResponseWrite({ detail: true, streamResponse: true });
    expect(typeof fn).toBe('function');
  });

  it('should not write when res is undefined', () => {
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ detail: true, streamResponse: true });
    fn(workflowSseEvent.answerDelta('hi'));
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should not write when res.closed is true', () => {
    const res = mockRes();
    res.closed = true;
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: true, streamResponse: true });
    fn(workflowSseEvent.answerDelta('hi'));
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should not write when streamResponse is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: true, streamResponse: false });
    fn(workflowSseEvent.answerDelta('hi'));
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should write answer event even when detail is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: false, streamResponse: true });
    fn(workflowSseEvent.answerDelta('hi'));
    expect(responseWrite).toHaveBeenCalled();
  });

  it('should write fastAnswer event even when detail is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: false, streamResponse: true });
    fn(workflowSseEvent.fastAnswerDelta('hi'));
    expect(responseWrite).toHaveBeenCalled();
  });

  it('should skip non-answer events when detail is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: false, streamResponse: true });
    fn(workflowSseEvent.flowNodeStatus('test node'));
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should skip status events when showNodeStatus is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({
      res,
      detail: true,
      streamResponse: true,
      showNodeStatus: false
    });
    fn(workflowSseEvent.flowNodeStatus('test node'));
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should skip toolCall events when showNodeStatus is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({
      res,
      detail: true,
      streamResponse: true,
      showNodeStatus: false
    });
    fn(
      workflowSseEvent.toolCall({
        id: 'tool-call-id',
        toolName: 'tool',
        toolAvatar: '',
        functionName: 'tool',
        params: ''
      })
    );
    expect(responseWrite).not.toHaveBeenCalled();
  });

  it('should include responseValueId when detail is true', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({
      res,
      detail: true,
      streamResponse: true,
      id: 'test-id'
    });
    fn(workflowSseEvent.answerDelta('hi', 'rid'));
    expect(responseWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        res,
        event: SseResponseEventEnum.answer
      })
    );
    const callData = JSON.parse(vi.mocked(responseWrite).mock.calls[0][0].data as string);
    expect(callData.responseValueId).toBe('rid');
  });

  it('should not include event in data when detail is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: false, streamResponse: true });
    fn(workflowSseEvent.answerDelta('hi'));
    expect(responseWrite).toHaveBeenCalledWith(expect.objectContaining({ event: undefined }));
  });

  it('should keep chatTitle event name when detail is false', () => {
    const res = mockRes();
    vi.mocked(responseWrite).mockClear();
    const fn = getWorkflowResponseWrite({ res, detail: false, streamResponse: true });
    fn(workflowSseEvent.chatTitle('Generated Title'));
    expect(responseWrite).toHaveBeenCalledWith(
      expect.objectContaining({
        event: SseResponseEventEnum.chatTitle
      })
    );
  });

  it('should continue mirroring direct chunks after response is closed', () => {
    const res = mockRes();
    res.closed = true;
    const enqueueRaw = vi.fn();
    vi.mocked(responseWrite).mockClear();

    const fn = getWorkflowResponseWrite({
      res,
      detail: true,
      streamResponse: true,
      streamResumeMirror: {
        enqueueRaw
      }
    });

    fn({
      event: SseResponseEventEnum.answer,
      data: '[DONE]'
    });

    expect(enqueueRaw).toHaveBeenCalledWith(expect.stringContaining('data: [DONE]'));
    expect(responseWrite).not.toHaveBeenCalled();
  });
});

describe('getWorkflowChildResponseWrite', () => {
  it('should return undefined when fn is undefined', () => {
    const result = getWorkflowChildResponseWrite({ id: 'id' });
    expect(result).toBeUndefined();
  });

  it('should return a wrapper function that passes id', () => {
    const mockFn = vi.fn();
    const wrapped = getWorkflowChildResponseWrite({
      id: 'child-id',
      fn: mockFn as any
    });
    expect(wrapped).toBeDefined();
    wrapped!(workflowSseEvent.answerDelta('hi'));
    expect(mockFn).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'child-id',
        event: SseResponseEventEnum.answer
      })
    );
  });

  it('should preserve explicit child event id', () => {
    const mockFn = vi.fn();
    const wrapped = getWorkflowChildResponseWrite({
      id: 'node-response-id',
      fn: mockFn as any
    });

    wrapped!(
      workflowSseEvent.toolParams({
        id: 'tool-call-id',
        params: 'delta'
      })
    );

    expect(mockFn).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'tool-call-id',
        event: SseResponseEventEnum.toolParams
      })
    );
  });
});

describe('filterOrphanEdges', () => {
  const makeNode = (nodeId: string): RuntimeNodeItemType => ({
    nodeId,
    name: nodeId,
    flowNodeType: FlowNodeTypeEnum.textEditor,
    inputs: [],
    outputs: []
  });
  const makeEdge = (source: string, target: string): RuntimeEdgeItemType => ({
    source,
    target,
    sourceHandle: 's',
    targetHandle: 't',
    status: 'waiting'
  });

  it('should filter edge when source node is missing', () => {
    const nodes = [makeNode('n2')];
    const edges = [makeEdge('missing', 'n2')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result.length).toBe(0);
  });

  it('should filter edge when target node is missing', () => {
    const nodes = [makeNode('n1')];
    const edges = [makeEdge('n1', 'missing')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result.length).toBe(0);
  });

  it('should filter edge when both source and target are missing', () => {
    const nodes = [makeNode('n1')];
    const edges = [makeEdge('missing1', 'missing2')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result.length).toBe(0);
  });

  it('should collect orphan edges in debug mode', () => {
    const nodes = [makeNode('n1'), makeNode('n2')];
    const edges = [makeEdge('n1', 'n2'), makeEdge('n1', 'missing'), makeEdge('missing', 'n2')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result).toEqual([edges[0]]);
    expect(result.length).toBe(1);
  });

  it('should not collect orphan edges when mode is not debug', () => {
    const nodes = [makeNode('n1'), makeNode('n2')];
    const edges = [makeEdge('n1', 'missing')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result.length).toBe(0);
  });

  it('should not log debug details when debug mode has no orphan edges', () => {
    const nodes = [makeNode('n1'), makeNode('n2')];
    const edges = [makeEdge('n1', 'n2')];
    const result = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(result.length).toBe(1);
  });

  it('should warn when filtering takes significant time', () => {
    const originalDateNow = Date.now;
    let callCount = 0;
    // First call returns 0, second call returns 200 (simulating >100ms duration)
    Date.now = () => {
      callCount++;
      return callCount === 1 ? 0 : 200;
    };

    const nodes = [makeNode('n1')];
    const edges = [makeEdge('n1', 'missing')];
    try {
      const filtered = filterOrphanEdges({ edges, nodes, workflowId: 'slow-test' });
      expect(filtered).toHaveLength(0);
    } finally {
      Date.now = originalDateNow;
    }
  });

  it('should handle empty nodes array', () => {
    const nodes: RuntimeNodeItemType[] = [];
    const edges: RuntimeEdgeItemType[] = [
      { source: 'node1', target: 'node2', sourceHandle: 's', targetHandle: 't' } as any
    ];
    const filteredEdges = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(filteredEdges.length).toBe(0);
  });

  it('should handle empty edges array', () => {
    const nodes: RuntimeNodeItemType[] = [
      { nodeId: 'node1', flowNodeType: 'test', inputs: [], outputs: [] } as any
    ];
    const edges: RuntimeEdgeItemType[] = [];
    const filteredEdges = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(filteredEdges.length).toBe(0);
  });

  it('should handle no orphan edges', () => {
    const nodes: RuntimeNodeItemType[] = [
      { nodeId: 'n1', flowNodeType: 't', inputs: [], outputs: [] } as any,
      { nodeId: 'n2', flowNodeType: 't', inputs: [], outputs: [] } as any
    ];
    const edges: RuntimeEdgeItemType[] = [
      { source: 'n1', target: 'n2', sourceHandle: 's', targetHandle: 't' } as any
    ];
    const filteredEdges = filterOrphanEdges({ edges, nodes, workflowId: 'test' });
    expect(filteredEdges.length).toBe(1);
  });

  it('Performance test: 1000 nodes and edges', () => {
    const nodeCount = 1000;
    const nodes: RuntimeNodeItemType[] = [];
    const edges: RuntimeEdgeItemType[] = [];

    // Create 1000 nodes
    for (let i = 0; i < nodeCount; i++) {
      nodes.push({ nodeId: `node${i}`, flowNodeType: 'test', inputs: [], outputs: [] } as any);
    }

    // Create edges: 50% valid, 50% orphan
    for (let i = 0; i < nodeCount; i++) {
      if (i % 2 === 0) {
        // Valid edge
        edges.push({
          source: `node${i}`,
          target: `node${(i + 1) % nodeCount}`,
          sourceHandle: 's',
          targetHandle: 't'
        } as any);
      } else {
        // Orphan edge
        edges.push({
          source: `node${i}`,
          target: `non-existent-node`,
          sourceHandle: 's',
          targetHandle: 't'
        } as any);
      }
    }

    const start = Date.now();
    const filteredEdges = filterOrphanEdges({ edges, nodes, workflowId: 'perf-test' });
    const duration = Date.now() - start;

    expect(filteredEdges.length).toBe(nodeCount / 2);
    expect(duration).toBeLessThan(100);
  });
});

describe('filterToolNodeIdByEdges', () => {
  const makeEdge = (source: string, target: string, targetHandle: string): RuntimeEdgeItemType =>
    ({ source, target, sourceHandle: 'out', targetHandle }) as any;

  it('should return targets connected via selectedTools handle', () => {
    const edges = [
      makeEdge('node1', 'tool1', NodeOutputKeyEnum.selectedTools),
      makeEdge('node1', 'tool2', NodeOutputKeyEnum.selectedTools)
    ];
    const result = filterToolNodeIdByEdges({ nodeId: 'node1', edges });
    expect(result).toEqual(['tool1', 'tool2']);
  });

  it('should return empty array when no matching edges', () => {
    const edges = [makeEdge('node2', 'tool1', NodeOutputKeyEnum.selectedTools)];
    const result = filterToolNodeIdByEdges({ nodeId: 'node1', edges });
    expect(result).toEqual([]);
  });

  it('should filter by targetHandle selectedTools only', () => {
    const edges = [
      makeEdge('node1', 'tool1', NodeOutputKeyEnum.selectedTools),
      makeEdge('node1', 'other1', 'otherHandle')
    ];
    const result = filterToolNodeIdByEdges({ nodeId: 'node1', edges });
    expect(result).toEqual(['tool1']);
  });

  it('should return empty array for empty edges', () => {
    const result = filterToolNodeIdByEdges({ nodeId: 'node1', edges: [] });
    expect(result).toEqual([]);
  });
});

describe('getHistories', () => {
  const MockHistories: ChatItemMiniType[] = [
    {
      obj: ChatRoleEnum.System,
      value: [
        {
          text: {
            content: '你好'
          }
        }
      ]
    },
    {
      obj: ChatRoleEnum.Human,
      value: [
        {
          text: {
            content: '你好'
          }
        }
      ]
    },
    {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: '你好2'
          }
        }
      ]
    },
    {
      obj: ChatRoleEnum.Human,
      value: [
        {
          text: {
            content: '你好3'
          }
        }
      ]
    },
    {
      obj: ChatRoleEnum.AI,
      value: [
        {
          text: {
            content: '你好4'
          }
        }
      ]
    }
  ];

  it('getHistories', async () => {
    // Number
    expect(getHistories(1, MockHistories)).toEqual([
      ...MockHistories.slice(0, 1),
      ...MockHistories.slice(-2)
    ]);
    expect(getHistories(2, MockHistories)).toEqual([...MockHistories.slice(0)]);
    expect(getHistories(4, MockHistories)).toEqual([...MockHistories.slice(0)]);

    // Array
    expect(
      getHistories(
        [
          {
            obj: ChatRoleEnum.Human,
            value: [
              {
                text: {
                  content: '你好'
                }
              }
            ]
          }
        ],
        MockHistories
      )
    ).toEqual([
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            text: {
              content: '你好'
            }
          }
        ]
      }
    ]);
  });

  it('should return empty array when history is undefined', () => {
    expect(getHistories(undefined, MockHistories)).toEqual([]);
  });

  it('should return empty array when history is 0', () => {
    expect(getHistories(0, MockHistories)).toEqual([]);
  });

  it('keeps only the pending interactive round when agent history is 0', () => {
    const pendingRound: ChatItemMiniType[] = [
      ...MockHistories,
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'need a choice' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'agentAsk',
              interruptId: 'ask_1',
              status: 'pending',
              params: {
                toolCallId: 'ask_1',
                arguments: JSON.stringify({
                  reason: 'Choose one',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Choose one?',
                      options: [
                        { summary: 'A', value: 'A' },
                        { summary: 'B', value: 'B' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      }
    ];

    expect(getAgentLoopHistories(0, pendingRound)).toEqual(pendingRound.slice(-2));
  });

  it('keeps only the pending child-tool round when agent history is 0', () => {
    const pendingRound: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'run the tool' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'userSelect',
              interruptId: 'int_tool_select',
              status: 'pending',
              parentToolCallId: 'tool_1',
              params: {
                description: 'Choose one',
                userSelectOptions: []
              }
            }
          }
        ]
      }
    ];

    expect(getAgentLoopHistories(0, pendingRound)).toEqual(pendingRound);
  });

  it('does not retain completed or non-interactive history when agent history is 0', () => {
    const completedRound: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'need a choice' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          {
            interactive: {
              type: 'agentAsk',
              interruptId: 'ask_1',
              status: 'submitted',
              params: {
                toolCallId: 'ask_1',
                arguments: JSON.stringify({
                  reason: '',
                  blockerType: 'user_choice',
                  questions: [
                    {
                      question: 'Choose one',
                      options: [
                        { summary: 'A', value: 'A' },
                        { summary: 'B', value: 'B' },
                        { summary: 'C', value: 'C' }
                      ]
                    }
                  ]
                })
              }
            }
          }
        ]
      }
    ];

    completedRound.push(
      {
        obj: ChatRoleEnum.Human,
        value: [
          {
            select: {
              type: 'agentAsk',
              questions: [{ question: 'Choose one', value: 'A' }]
            }
          }
        ]
      },
      { obj: ChatRoleEnum.AI, value: [{ text: { content: 'Done' } }] }
    );
    expect(getAgentLoopHistories(0, completedRound)).toEqual([]);
    expect(getAgentLoopHistories(0, MockHistories)).toEqual([]);
  });

  it('keeps configured agent history unchanged when history is not 0', () => {
    expect(getAgentLoopHistories(1, MockHistories)).toEqual(getHistories(1, MockHistories));
  });

  it.each([0, 1])('honors history=%s for completed model response groups', (history) => {
    const histories: ChatItemMiniType[] = Array.from({ length: 3 }, (_, index) => [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: `question-${index}` } }] },
      {
        obj: ChatRoleEnum.AI,
        value: [{ modelResponseId: `response-${index}`, text: { content: `answer-${index}` } }]
      }
    ]).flat();

    expect(getAgentLoopHistories(history, histories)).toEqual(
      history === 0 ? [] : histories.slice(-2)
    );
  });

  it.each([0, 1])('keeps the complete pending interaction chain with history=%s', (history) => {
    const ask: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [
        {
          modelResponseId: 'ask-response',
          interactive: {
            type: 'agentAsk',
            interruptId: 'ask-1',
            status: 'pending',
            params: {
              toolCallId: 'ask-1',
              arguments: JSON.stringify({
                reason: '',
                blockerType: 'user_choice',
                questions: [
                  {
                    question: 'Choose?',
                    options: [
                      { summary: 'A', value: 'A' },
                      { summary: 'B', value: 'B' }
                    ]
                  }
                ]
              })
            }
          }
        }
      ]
    };
    const pendingRound: ChatItemMiniType[] = [
      { obj: ChatRoleEnum.Human, value: [{ text: { content: 'start current task' } }] },
      ask,
      {
        obj: ChatRoleEnum.Human,
        value: [{ select: { type: 'agentAsk', questions: [{ question: 'Choose?', value: 'A' }] } }]
      },
      {
        ...ask,
        value: [
          {
            ...ask.value[0],
            modelResponseId: 'next-ask-response'
          }
        ]
      }
    ];
    expect(getAgentLoopHistories(history, [...MockHistories, ...pendingRound])).toEqual(
      history === 0 ? pendingRound : [MockHistories[0], ...MockHistories.slice(-2), ...pendingRound]
    );
    expect(getAgentLoopHistories([ask], pendingRound)).toEqual([ask]);
    expect(getAgentLoopHistories(0, [ask])).toEqual([ask]);
    const checkpointAsk: ChatItemMiniType = {
      ...ask,
      value: [{ contextCheckpoint: 'compressed current task' }, ...ask.value]
    };
    expect(getAgentLoopHistories(0, [...pendingRound.slice(0, -1), checkpointAsk])).toEqual([
      checkpointAsk
    ]);
    expect(removeUnfinishedInteractiveHistories([...MockHistories, ...pendingRound])).toEqual(
      MockHistories
    );
    expect(removeUnfinishedInteractiveHistories(MockHistories)).toEqual(MockHistories);
  });

  it('should use default empty histories', () => {
    expect(getHistories(1)).toEqual([]);
  });

  it('should keep the latest context checkpoint even when it is outside the recent window', () => {
    const histories: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.System,
        value: [{ text: { content: 'system prompt' } }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'old question' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'old answer' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [
          { text: { content: 'before checkpoint' } },
          { contextCheckpoint: '<context_checkpoint>compressed history</context_checkpoint>' }
        ]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'recent question 1' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'recent answer 1' } }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'recent question 2' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'recent answer 2' } }]
      }
    ];

    expect(getHistories(1, histories)).toEqual([histories[0], ...histories.slice(3)]);
  });

  it('should ignore non-AI checkpoint-shaped values when applying recent window', () => {
    const histories = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ contextCheckpoint: '<context_checkpoint>invalid</context_checkpoint>' }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'old answer' } }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'recent question' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ text: { content: 'recent answer' } }]
      }
    ];

    expect(Reflect.apply(getHistories, undefined, [1, histories])).toEqual(histories.slice(-2));
  });

  it('should keep only histories from the latest context checkpoint', () => {
    const histories: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.System,
        value: [{ text: { content: 'system prompt' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ contextCheckpoint: '<context_checkpoint>first</context_checkpoint>' }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'after first checkpoint' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ contextCheckpoint: '<context_checkpoint>latest</context_checkpoint>' }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'after latest checkpoint' } }]
      }
    ];

    expect(getHistories(10, histories)).toEqual([histories[0], ...histories.slice(3)]);
  });

  it('should keep checkpoint histories when there are no leading system histories', () => {
    const histories: ChatItemMiniType[] = [
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'old question' } }]
      },
      {
        obj: ChatRoleEnum.AI,
        value: [{ contextCheckpoint: '<context_checkpoint>latest</context_checkpoint>' }]
      },
      {
        obj: ChatRoleEnum.Human,
        value: [{ text: { content: 'after latest checkpoint' } }]
      }
    ];

    expect(getHistories(1, histories)).toEqual(histories.slice(1));
  });
});

describe('checkQuoteQAValue', () => {
  it('should return undefined when quoteQA is undefined', () => {
    expect(checkQuoteQAValue(undefined)).toBeUndefined();
  });

  it('should return empty array when quoteQA is empty', () => {
    expect(checkQuoteQAValue([])).toEqual([]);
  });

  it('should return undefined when items are not objects', () => {
    expect(checkQuoteQAValue(['not-object'] as any)).toBeUndefined();
  });

  it('should return undefined when items are missing q field', () => {
    expect(checkQuoteQAValue([{ a: 'test' }] as any)).toBeUndefined();
  });

  it('should return the array when items are valid', () => {
    const data = [{ q: 'question', a: 'answer' }] as any;
    expect(checkQuoteQAValue(data)).toEqual(data);
  });

  it('should return undefined when some items are invalid', () => {
    const data = [{ q: 'question' }, { a: 'no-q' }] as any;
    expect(checkQuoteQAValue(data)).toBeUndefined();
  });
});

describe('filterSystemVariables', () => {
  it('should return only system variables', () => {
    const variables = {
      userId: 'u1',
      appId: 'a1',
      chatId: 'c1',
      responseChatItemId: 'r1',
      histories: [{ obj: 'Human', value: [] }],
      cTime: '2024-01-01',
      customVar: 'should-not-appear'
    };
    const result = filterSystemVariables(variables);
    expect(result).toEqual({
      userId: 'u1',
      appId: 'a1',
      chatId: 'c1',
      responseChatItemId: 'r1',
      histories: [{ obj: 'Human', value: [] }],
      cTime: '2024-01-01'
    });
    expect((result as any).customVar).toBeUndefined();
  });

  it('should handle missing system variables', () => {
    const result = filterSystemVariables({});
    expect(result.userId).toBeUndefined();
    expect(result.appId).toBeUndefined();
  });
});

describe('formatHttpError', () => {
  it('should format error with all fields', () => {
    const error = {
      message: 'Request failed',
      response: { data: { detail: 'not found' } },
      name: 'AxiosError',
      config: { method: 'GET' },
      code: 'ERR_BAD_REQUEST',
      status: 400
    };
    const result = formatHttpError(error);
    expect(result.message).toBe('Request failed');
    expect(result.data).toEqual({ detail: 'not found' });
    expect(result.rawText).toBe('Request failed\n{"detail":"not found"}');
    expect(result.name).toBe('AxiosError');
    expect(result.method).toBe('GET');
    expect(result.code).toBe('ERR_BAD_REQUEST');
    expect(result.status).toBe(400);
  });

  it('should handle error with missing fields', () => {
    const result = formatHttpError({});
    expect(result.message).toBe('');
    expect(result.rawText).toBe('');
    expect(result.data).toBeUndefined();
    expect(result.name).toBeUndefined();
    expect(result.method).toBeUndefined();
    expect(result.code).toBeUndefined();
    expect(result.status).toBeUndefined();
  });

  it('should handle string error', () => {
    const result = formatHttpError('something went wrong');
    expect(result.message).toBe('something went wrong');
    expect(result.rawText).toBe('something went wrong');
  });

  it.each([
    { name: 'string', data: 'sku missing', text: 'sku missing' },
    { name: 'array', data: ['sku missing'], text: '["sku missing"]' },
    { name: 'number', data: 42, text: '42' },
    { name: 'boolean', data: false, text: 'false' },
    { name: 'undefined', data: undefined, text: '' },
    { name: 'null', data: null, text: '' },
    { name: 'empty string', data: '', text: '' },
    { name: 'whitespace', data: ' \n ', text: '' },
    { name: 'empty serialization', data: { toJSON: () => undefined }, text: '' }
  ])('formats a $name response body', ({ data, text }) => {
    const result = formatHttpError({ message: 'Request failed', response: { data } });
    expect(result.rawText).toBe(text ? `Request failed\n${text}` : 'Request failed');
    expect(result.data).toBe(data);
  });

  it('uses the response body when the error summary is empty', () => {
    expect(formatHttpError({ response: { data: { detail: 'sku missing' } } }).rawText).toBe(
      '{"detail":"sku missing"}'
    );
  });

  it.each(['message', 'msg'])('does not repeat a %s-only body, including long messages', (key) => {
    const message = 'x'.repeat(2500);
    const result = formatHttpError({ response: { data: { [key]: message } } });
    expect(result.rawText).toBe(message);
  });

  it.each([2000, 2001])(
    'limits response body snippets at the boundary: %s characters',
    (length) => {
      const data = 'x'.repeat(length);
      const result = formatHttpError({ message: 'Request failed', response: { data } });
      expect(result.rawText).toBe(
        `Request failed\n${'x'.repeat(2000)}${length > 2000 ? '...' : ''}`
      );
      expect(result.data).toBe(data);
    }
  );

  it('keeps the summary when the response body cannot be serialized', () => {
    const data: { self?: unknown } = {};
    data.self = data;
    const result = formatHttpError({ message: 'Request failed', response: { data } });
    expect(result.rawText).toBe('Request failed');
    expect(result.data).toBe(data);
  });
});

describe('rewriteRuntimeWorkFlow', () => {
  beforeEach(() => {
    mockAuthAppByTmbId.mockReset();
    mockAppLookupOne.mockReset();
    mockAppLookupMany.mockReset();
    mockAppLookupMany.mockReturnValue({ lean: vi.fn().mockResolvedValue([]) });
    mockAuthAppByTmbId.mockImplementation(async ({ appId }: { appId: string }) => {
      const findOneQuery = mockAppLookupOne({ _id: appId });
      if (findOneQuery) {
        const app = await findOneQuery.lean();
        if (app) return { app };
      }

      const findQuery = mockAppLookupMany({ _id: { $in: [appId] } });
      const [app] = await findQuery.lean();
      if (app) return { app };
      throw new Error('app not found');
    });
    mockGetMCPChildren.mockReset();
    mockGetHTTPToolList.mockReset();

    mockGetMCPChildren.mockImplementation(
      async (app: { modules?: Array<{ toolConfig?: any }> }) => {
        const toolSet = app.modules?.[0]?.toolConfig?.mcpToolSet;
        return toolSet && Array.isArray(toolSet.toolList) ? toolSet.toolList : [];
      }
    );
    mockGetHTTPToolList.mockImplementation(
      async (app: { modules?: Array<{ toolConfig?: any }> }) => {
        const toolSet = app.modules?.[0]?.toolConfig?.httpToolSet;
        return toolSet && Array.isArray(toolSet.toolList) ? toolSet.toolList : [];
      }
    );
  });

  const makeNode = (
    nodeId: string,
    flowNodeType: string,
    extra: Partial<RuntimeNodeItemType> = {}
  ): RuntimeNodeItemType =>
    ({
      nodeId,
      name: nodeId,
      flowNodeType,
      inputs: [],
      outputs: [],
      ...extra
    }) as any;

  const makeEdge = (
    source: string,
    target: string,
    opts: Partial<RuntimeEdgeItemType> = {}
  ): RuntimeEdgeItemType =>
    ({
      source,
      target,
      sourceHandle: 'out',
      targetHandle: 'in',
      status: 'waiting',
      ...opts
    }) as any;

  it.each(['mcp', 'http'] as const)(
    'fills a standalone %s child schema outside the snapshot tool selection',
    async (source) => {
      const schema = {
        type: 'object',
        properties: { query: { type: 'string', isToolParam: true } }
      };
      const node = makeNode('child', FlowNodeTypeEnum.tool, {
        toolConfig: {
          [source === 'mcp' ? 'mcpTool' : 'httpTool']: { toolId: `${source}-toolset-1/memberTool` }
        }
      });
      mockAppLookupOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({
          _id: 'toolset-1',
          modules: [
            {
              toolConfig: {
                [source === 'mcp' ? 'mcpToolSet' : 'httpToolSet']: {
                  toolList: [
                    {
                      name: 'memberTool',
                      description: 'Member tool',
                      inputSchema: schema,
                      requestSchema: schema
                    }
                  ]
                }
              }
            }
          ]
        })
      });

      await runWithContext(
        {
          checkIsStopping: () => false,
          fileContext: await createTestWorkflowFileContext(),

          mcpClientMemory: {},
          resourceContext: {
            isRoot: false,
            resourceMap: new Map([
              [
                'tool:toolset-1',
                {
                  type: 'tool',
                  id: 'toolset-1',
                  data: { toolNames: ['staticTool'] }
                }
              ]
            ])
          }
        },
        () =>
          rewriteRuntimeWorkFlow({
            teamId: 'team1',
            tmbId: 'tmb1',
            nodes: [node],
            edges: []
          })
      );

      expect(node.jsonSchema).toEqual(schema);
      expect(node.inputs).toContainEqual(expect.objectContaining({ key: 'query' }));
    }
  );

  it('should return early when no toolSet nodes', async () => {
    const nodes = [makeNode('n1', FlowNodeTypeEnum.chatNode)];
    const edges = [makeEdge('n1', 'n2')];
    const originalNodesLen = nodes.length;
    const originalEdgesLen = edges.length;
    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });
    expect(nodes.length).toBe(originalNodesLen);
    expect(edges.length).toBe(originalEdgesLen);
  });

  it('should handle systemTool toolSet nodes', async () => {
    const toolSetNode = makeNode('ts1', FlowNodeTypeEnum.toolSet, {
      toolConfig: { systemToolSet: { toolId: 'sys-tool-1' } }
    } as any);
    const parentNode = makeNode('parent', FlowNodeTypeEnum.chatNode);
    const nodes = [parentNode, toolSetNode];
    const edges = [
      makeEdge('parent', 'ts1', { sourceHandle: 'out', targetHandle: 'selectedTools' })
    ];

    const childNode = makeNode('child1', 'systemTool');
    mockGetSystemToolRunTimeNodeFromSystemToolset.mockResolvedValue([childNode]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(nodes.find((n) => n.nodeId === 'ts1')).toBeUndefined();
    expect(nodes.find((n) => n.nodeId === 'child1')).toBeDefined();
    expect(edges.find((e) => e.target === 'ts1')).toBeUndefined();
    expect(edges.find((e) => e.target === 'child1')).toBeDefined();
  });

  it('should handle MCP toolSet nodes', async () => {
    const toolSetNode = makeNode('ts2', FlowNodeTypeEnum.toolSet, {
      pluginId: 'mcp-app-1',
      name: 'MCPTool',
      avatar: 'avatar.png',
      toolConfig: {
        mcpToolSet: { toolId: 'mcp-app-1' }
      }
    } as any);
    const parentNode = makeNode('parent', FlowNodeTypeEnum.chatNode);
    const nodes = [parentNode, toolSetNode];
    const edges = [
      makeEdge('parent', 'ts2', { sourceHandle: 'out', targetHandle: 'selectedTools' })
    ];

    mockAppLookupOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: 'mcp-app-1',
        name: 'TestApp',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: []
              }
            }
          }
        ]
      })
    });
    mockGetMCPChildren.mockResolvedValue([
      { name: 'tool1', description: 'desc', inputSchema: {}, url: 'https://mcp.example.com' }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(nodes.find((n) => n.nodeId === 'ts2')).toBeUndefined();
    const childNodeId = edges.find((edge) => edge.source === 'parent')?.target;
    expect(childNodeId).toBe('ts20');
    expect(nodes.find((n) => n.nodeId === childNodeId)).toMatchObject({
      intro: 'desc',
      toolConfig: {
        mcpTool: {
          toolId: 'mcp-mcp-app-1/tool1'
        }
      }
    });
    expect(edges.find((e) => e.target === 'ts2')).toBeUndefined();
    expect(edges.find((e) => e.target === childNodeId)).toBeDefined();
  });

  it('should keep resumed MCP toolSet memory edge after child node is rebuilt', async () => {
    const toolSetNode = makeNode('ts2', FlowNodeTypeEnum.toolSet, {
      pluginId: 'mcp-app-1',
      name: 'MCPTool',
      avatar: 'avatar.png',
      toolConfig: {
        // 模拟前端 preview 后的 ToolSet 节点：保留工具名，但没有完整 inputSchema。
        mcpToolSet: { toolId: 'mcp-tool-1', toolList: [{ name: 'tool1', description: 'desc' }] }
      }
    } as any);
    const parentNode = makeNode('parent', FlowNodeTypeEnum.toolCall);
    const nodes = [parentNode, toolSetNode];
    // 交互暂停会保存 ToolSet 展开后的运行态边；续跑时 store nodes 里仍只有 ToolSet。
    const edges = [
      makeEdge('parent', 'ts20', { sourceHandle: 'selectedTools', targetHandle: 'selectedTools' })
    ];

    const fullSchema = {
      type: 'object',
      properties: { city: { type: 'string', isToolParam: false } }
    };
    mockAppLookupOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue({
        _id: 'mcp-app-1',
        name: 'TestApp',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: []
              }
            }
          }
        ]
      })
    });
    mockGetMCPChildren.mockResolvedValue([
      {
        name: 'tool1',
        description: 'desc',
        inputSchema: fullSchema,
        url: 'https://mcp.example.com'
      }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });
    const filteredEdges = filterOrphanEdges({ nodes, edges, workflowId: 'workflow-app' });

    expect(edges[0].target).toBe('ts20');
    expect(nodes.find((n) => n.nodeId === edges[0].target)?.jsonSchema).toEqual(fullSchema);
    expect(nodes.find((n) => n.nodeId === edges[0].target)?.toolConfig).not.toHaveProperty(
      'mcpToolSet'
    );
    expect(nodes.find((n) => n.nodeId === edges[0].target)?.inputs[0]).toMatchObject({
      key: 'city',
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
    expect(filteredEdges).toHaveLength(1);
    expect(filteredEdges[0].target).toBe(edges[0].target);
  });

  it('should skip MCP toolSet when app not found', async () => {
    const toolSetNode = makeNode('ts3', FlowNodeTypeEnum.toolSet, {
      pluginId: 'missing-app',
      toolConfig: {
        mcpToolSet: { toolId: 'mcp-tool-1' }
      }
    } as any);
    const nodes = [toolSetNode];
    const edges: RuntimeEdgeItemType[] = [];

    mockAppLookupOne.mockReturnValue({
      lean: vi.fn().mockResolvedValue(null)
    });

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(nodes.find((n) => n.nodeId === 'ts3')).toBeUndefined();
  });

  it.each([undefined, '', 'http-plugin-1'])(
    'should handle HTTP toolSet nodes with legacy id %j',
    async (toolId) => {
      const toolSetNode = makeNode('ts4', FlowNodeTypeEnum.toolSet, {
        pluginId: 'http-plugin-1',
        name: 'HTTPTool',
        avatar: 'avatar.png',
        toolConfig: {
          httpToolSet: { toolId }
        }
      } as any);
      const parentNode = makeNode('parent', FlowNodeTypeEnum.chatNode);
      const nodes = [parentNode, toolSetNode];
      const edges = [
        makeEdge('parent', 'ts4', { sourceHandle: 'out', targetHandle: 'selectedTools' })
      ];

      mockAppLookupOne.mockReturnValue({
        lean: vi.fn().mockResolvedValue({ _id: 'http-plugin-1', name: 'HTTPApp' })
      });
      mockGetHTTPToolList.mockResolvedValue([
        {
          name: 'api1',
          description: 'desc1',
          url: 'http://example.com/api1',
          inputSchema: {
            type: 'object',
            properties: {
              manual: { type: 'string', isToolParam: false },
              generated: { type: 'string', isToolParam: true }
            },
            required: ['manual', 'generated']
          },
          requestSchema: {
            type: 'object',
            properties: {
              manual: { type: 'string', isToolParam: true },
              generated: { type: 'string', isToolParam: true }
            },
            required: ['manual', 'generated']
          }
        },
        { name: 'api2', description: 'desc2', url: 'http://example.com/api2' }
      ]);

      await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

      expect(nodes.find((n) => n.nodeId === 'ts4')).toBeUndefined();
      const childNodeIds = edges.map((edge) => edge.target);
      expect(childNodeIds).toEqual(['ts40', 'ts41']);
      expect(nodes.find((n) => n.nodeId === childNodeIds[0])?.inputs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: 'manual',
            selectedType: FlowNodeInputTypeEnum.input
          }),
          expect.objectContaining({
            key: 'generated',
            selectedType: FlowNodeInputTypeEnum.agentGenerated
          })
        ])
      );
      expect(nodes.find((n) => n.nodeId === childNodeIds[1])).toBeDefined();
      expect(nodes.find((n) => n.nodeId === childNodeIds[0])?.intro).toBe('desc1');
      expect(nodes.find((n) => n.nodeId === childNodeIds[1])?.intro).toBe('desc2');
      expect(edges.filter((e) => childNodeIds.includes(e.target)).length).toBe(2);
    }
  );

  it('should prefer saved MCP and HTTP toolSet child descriptions', async () => {
    const mcpToolSetNode = makeNode('mcpToolSet', FlowNodeTypeEnum.toolSet, {
      pluginId: 'mcp-app-1',
      name: 'MCP ToolSet',
      toolConfig: {
        mcpToolSet: {
          toolList: [{ name: 'search', description: 'Saved MCP description' }]
        }
      }
    } as any);
    const httpToolSetNode = makeNode('httpToolSet', FlowNodeTypeEnum.toolSet, {
      pluginId: 'http-app-1',
      name: 'HTTP ToolSet',
      toolConfig: {
        httpToolSet: {
          toolList: [{ name: 'search', description: 'Saved HTTP description' }]
        }
      }
    } as any);
    const nodes = [mcpToolSetNode, httpToolSetNode];
    const edges: RuntimeEdgeItemType[] = [];

    mockAppLookupOne.mockImplementation(({ _id }: { _id: string }) => ({
      lean: vi.fn().mockResolvedValue(
        _id === 'mcp-app-1'
          ? {
              _id,
              modules: [
                { toolConfig: { mcpToolSet: { url: 'https://mcp.example.com', toolList: [] } } }
              ]
            }
          : { _id }
      )
    }));
    mockGetMCPChildren.mockResolvedValue([
      { name: 'search', description: 'Default MCP description', inputSchema: {} }
    ]);
    mockGetHTTPToolList.mockResolvedValue([
      {
        name: 'search',
        description: 'Default HTTP description',
        path: '/search',
        method: 'GET'
      }
    ]);

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(nodes.find((node) => node.name === 'MCP ToolSet/search')?.intro).toBe(
      'Saved MCP description'
    );
    expect(nodes.find((node) => node.name === 'HTTP ToolSet/search')?.intro).toBe(
      'Saved HTTP description'
    );
  });

  // Helper: route toolset responses by the toolsetId queried by the auth mock, since
  // parseMcpTool and parseHttpTool may resolve toolsets in parallel.
  const setupFindByIdMap = (idToDoc: Record<string, any>) => {
    mockAppLookupMany.mockImplementation((query: any) => {
      const ids: string[] = query?._id?.$in ?? [];
      const docs = ids.map((id) => idToDoc[id]).filter(Boolean);
      return { lean: vi.fn().mockResolvedValue(docs) };
    });
  };

  it('should inject jsonSchema and intro for standalone MCP tool nodes', async () => {
    const mcpToolNode = makeNode('mcp1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        mcpTool: { toolId: 'mcp-toolset-1/toolA' }
      },
      inputs: [
        {
          key: 'x',
          valueType: 'string',
          required: true,
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.input
        }
      ]
    } as any);
    const nodes = [mcpToolNode];
    const edges: RuntimeEdgeItemType[] = [];

    const toolAInputSchema = {
      type: 'object',
      properties: { x: { type: 'string', isToolParam: true } }
    };
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'toolA',
                    description: 'tool A description',
                    inputSchema: toolAInputSchema
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(mcpToolNode.jsonSchema).toEqual(toolAInputSchema);
    expect(mcpToolNode.intro).toBe('tool A description');
    expect(mcpToolNode.inputs[0]).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.input,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.input,
        FlowNodeInputTypeEnum.reference
      ]
    });
  });

  it('defaults newly discovered MCP inputs to AI while preserving saved input choices', async () => {
    const node = makeNode('mcp1', FlowNodeTypeEnum.tool, {
      toolConfig: { mcpTool: { toolId: 'mcp-toolset-1/toolA' } },
      inputs: [
        {
          key: 'query',
          valueType: 'string',
          required: true,
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference],
          selectedType: FlowNodeInputTypeEnum.input,
          value: 'fixed query'
        }
      ]
    } as any);
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                toolList: [
                  {
                    name: 'toolA',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string' }, locale: { type: 'string' } },
                      required: ['query', 'locale']
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes: [node], edges: [] });

    expect(node.inputs.find((input) => input.key === 'query')).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.input,
      value: 'fixed query'
    });
    expect(node.inputs.find((input) => input.key === 'locale')).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      required: true
    });
  });

  it('should inject jsonSchema and intro for standalone HTTP tool nodes', async () => {
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        httpTool: { toolId: 'http-toolset-1/toolB' }
      },
      inputs: [
        {
          key: 'y',
          valueType: 'number',
          required: true,
          renderTypeList: [
            FlowNodeInputTypeEnum.agentGenerated,
            FlowNodeInputTypeEnum.numberInput,
            FlowNodeInputTypeEnum.reference
          ],
          selectedType: FlowNodeInputTypeEnum.agentGenerated
        }
      ]
    } as any);
    const nodes = [httpToolNode];
    const edges: RuntimeEdgeItemType[] = [];

    const toolBInputSchema = {
      type: 'object',
      properties: { y: { type: 'number', isToolParam: false } }
    };
    const toolBRequestSchema = {
      type: 'object',
      properties: { y: { type: 'number', isToolParam: false } }
    };
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                toolList: [
                  {
                    name: 'toolB',
                    description: 'tool B description',
                    inputSchema: toolBInputSchema,
                    requestSchema: toolBRequestSchema
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(httpToolNode.jsonSchema).toEqual(toolBRequestSchema);
    expect(httpToolNode.intro).toBe('tool B description');
    expect(httpToolNode.inputs[0]).toMatchObject({
      selectedType: FlowNodeInputTypeEnum.agentGenerated,
      renderTypeList: [
        FlowNodeInputTypeEnum.agentGenerated,
        FlowNodeInputTypeEnum.numberInput,
        FlowNodeInputTypeEnum.reference
      ]
    });
  });

  it('should preserve saved intro for standalone MCP and HTTP tool nodes', async () => {
    const mcpToolNode = makeNode('mcp1', FlowNodeTypeEnum.tool, {
      intro: 'Saved MCP intro',
      toolConfig: { mcpTool: { toolId: 'mcp-toolset-1/toolA' } }
    } as any);
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      intro: 'Saved HTTP intro',
      toolConfig: { httpTool: { toolId: 'http-toolset-1/toolB' } }
    } as any);
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'toolA',
                    description: 'Remote MCP intro',
                    inputSchema: { type: 'object', properties: {} }
                  }
                ]
              },
              httpToolSet: {
                toolList: [
                  {
                    name: 'toolB',
                    description: 'Remote HTTP intro',
                    inputSchema: { type: 'object', properties: {} },
                    requestSchema: { type: 'object', properties: {} }
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({
      teamId: 'team1',
      tmbId: 'tmb1',
      nodes: [mcpToolNode, httpToolNode],
      edges: []
    });

    expect(mcpToolNode.intro).toBe('Saved MCP intro');
    expect(httpToolNode.intro).toBe('Saved HTTP intro');
  });

  it('should use the remote default only when a saved tool input has no selection', async () => {
    const mcpToolNode = makeNode('mcp1', FlowNodeTypeEnum.tool, {
      toolConfig: { mcpTool: { toolId: 'mcp-toolset-1/toolA' } },
      inputs: [
        {
          key: 'query',
          valueType: 'string',
          required: true,
          renderTypeList: [FlowNodeInputTypeEnum.input, FlowNodeInputTypeEnum.reference]
        }
      ]
    } as any);
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: { httpTool: { toolId: 'http-toolset-1/toolB' } },
      inputs: [
        {
          key: 'count',
          valueType: 'number',
          required: true,
          renderTypeList: [FlowNodeInputTypeEnum.numberInput, FlowNodeInputTypeEnum.reference]
        }
      ]
    } as any);
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              mcpToolSet: {
                url: 'https://mcp.example.com',
                toolList: [
                  {
                    name: 'toolA',
                    inputSchema: {
                      type: 'object',
                      properties: { query: { type: 'string', isToolParam: true } }
                    }
                  }
                ]
              },
              httpToolSet: {
                toolList: [
                  {
                    name: 'toolB',
                    inputSchema: {
                      type: 'object',
                      properties: { count: { type: 'number', isToolParam: false } }
                    },
                    requestSchema: { type: 'object', properties: {} }
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({
      teamId: 'team1',
      tmbId: 'tmb1',
      nodes: [mcpToolNode, httpToolNode],
      edges: []
    });

    expect(mcpToolNode.inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.agentGenerated);
    expect(httpToolNode.inputs[0].selectedType).toBe(FlowNodeInputTypeEnum.numberInput);
  });

  it('should fall back to inputSchema for legacy scalar HTTP request schemas', async () => {
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        httpTool: { toolId: 'http-toolset-1/toolLegacy' }
      }
    } as any);
    const inputSchema = {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query']
    };
    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                toolList: [
                  {
                    name: 'toolLegacy',
                    description: 'legacy HTTP tool',
                    inputSchema,
                    requestSchema: { type: 'string' }
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({
      teamId: 'team1',
      tmbId: 'tmb1',
      nodes: [httpToolNode],
      edges: []
    });

    expect(httpToolNode.jsonSchema).toEqual(inputSchema);
  });

  it('should preserve tool names containing slashes when injecting schema', async () => {
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        httpTool: { toolId: 'http-toolset-1/namespace/toolC' }
      }
    } as any);
    const nodes = [httpToolNode];
    const edges: RuntimeEdgeItemType[] = [];

    setupFindByIdMap({
      'toolset-1': {
        _id: 'toolset-1',
        modules: [
          {
            toolConfig: {
              httpToolSet: {
                toolList: [
                  {
                    name: 'namespace/toolC',
                    description: 'nested tool',
                    requestSchema: { type: 'object' }
                  }
                ]
              }
            }
          }
        ]
      }
    });

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(httpToolNode.jsonSchema).toEqual({ type: 'object' });
    expect(httpToolNode.intro).toBe('nested tool');
  });

  it('should skip schema injection when toolset is not found', async () => {
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        httpTool: { toolId: 'http-missing/toolX' }
      },
      intro: 'original',
      jsonSchema: { type: 'original' }
    } as any);
    const nodes = [httpToolNode];
    const edges: RuntimeEdgeItemType[] = [];

    setupFindByIdMap({});

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(httpToolNode.jsonSchema).toEqual({ type: 'original' });
    expect(httpToolNode.intro).toBe('original');
  });

  it('should skip schema injection when toolId prefix does not match', async () => {
    const httpToolNode = makeNode('http1', FlowNodeTypeEnum.tool, {
      toolConfig: {
        httpTool: { toolId: 'mcp-toolset-1/toolA' }
      },
      intro: 'original',
      jsonSchema: { type: 'original' }
    } as any);
    const nodes = [httpToolNode];
    const edges: RuntimeEdgeItemType[] = [];

    setupFindByIdMap({});

    await rewriteRuntimeWorkFlow({ teamId: 'team1', tmbId: 'tmb1', nodes, edges });

    expect(httpToolNode.jsonSchema).toEqual({ type: 'original' });
    expect(httpToolNode.intro).toBe('original');
  });
});

describe('getNodeErrResponse', () => {
  it('should return proper error response structure', () => {
    const result = getNodeErrResponse({ error: 'test error' });
    expect(result.rawError).toBe('test error');
    expect(result.error[NodeOutputKeyEnum.errorText]).toBe('test error');
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toHaveProperty(
      'errorText',
      'test error'
    );
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toHaveProperty('error', 'test error');
  });

  it('should include customErr in error and toolResponse', () => {
    const result = getNodeErrResponse({
      error: 'fail',
      customErr: { code: 500, detail: 'internal' }
    });
    expect(result.error).toEqual({
      [NodeOutputKeyEnum.errorText]: 'fail',
      code: 500,
      detail: 'internal'
    });
    expect(result[DispatchNodeResponseKeyEnum.toolResponse]).toEqual({
      error: 'fail',
      code: 500,
      detail: 'internal'
    });
  });

  it('keeps classification on the raw exception and excludes it from display details', () => {
    const error = new UserConfigError('Invalid MCP URL');
    const result = getNodeErrResponse({ error });

    expect(result.rawError).toBe(error);
    expect(result.error).toEqual({ [NodeOutputKeyEnum.errorText]: 'Invalid MCP URL' });
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toMatchObject({
      errorText: 'Invalid MCP URL'
    });
    expect(isUserConfigError(result.rawError)).toBe(true);
  });

  it('should include responseData in nodeResponse', () => {
    const result = getNodeErrResponse({
      error: 'fail',
      responseData: { extra: 'info' }
    });
    expect(result[DispatchNodeResponseKeyEnum.nodeResponse]).toEqual({
      errorText: 'fail',
      extra: 'info'
    });
  });

  it('should pass through optional fields', () => {
    const result = getNodeErrResponse({
      error: 'fail',
      runTimes: 3,
      system_memories: { mem: 'val' }
    });
    expect(result[DispatchNodeResponseKeyEnum.runTimes]).toBe(3);
    expect(
      (result as Record<string, unknown>)[DispatchNodeResponseKeyEnum.newVariables]
    ).toBeUndefined();
    expect(result[DispatchNodeResponseKeyEnum.memories]).toEqual({ mem: 'val' });
  });

  it('should handle non-object customErr gracefully', () => {
    const result = getNodeErrResponse({
      error: 'fail',
      customErr: 'not-object' as any
    });
    expect(result.error).toEqual({
      [NodeOutputKeyEnum.errorText]: 'fail'
    });
  });

  it('keeps the original exception while allowing a sanitized display message', () => {
    const cause = new Error('upstream failure');
    const error = new Error('private transport details', { cause });
    const result = getNodeErrResponse({ error, errorText: 'HTTP 400: missing input' });

    expect(result.rawError).toBe(error);
    expect(result.error).toEqual({ system_error_text: 'HTTP 400: missing input' });
    expect(result.responseData).toEqual({ errorText: 'HTTP 400: missing input' });
    expect(result.toolResponse).toEqual({ error: 'HTTP 400: missing input' });
    expect(JSON.stringify(result.responseData)).not.toContain('private transport details');
    expect(JSON.stringify(result.responseData)).not.toContain('upstream failure');
  });
});

describe('summarizeRuntimeNodeResponses', () => {
  it('keeps tool execution errors out of the workflow error summary', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'tool-error',
        nodeId: 'tool-node',
        moduleType: FlowNodeTypeEnum.tool,
        errorText: 'tool failed'
      },
      {
        id: 'workflow-error',
        nodeId: 'workflow-node',
        moduleType: FlowNodeTypeEnum.chatNode,
        errorText: 'workflow failed'
      }
    ] as ChatHistoryItemResType[]);

    expect(summary).toMatchObject({
      errorCount: 1,
      errorText: 'workflow failed'
    });
  });

  it('keeps errors from non-tool child responses in the workflow summary', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'loop-child-error',
        parentId: 'loop-iteration',
        nodeId: 'workflow-node',
        moduleType: FlowNodeTypeEnum.chatNode,
        errorText: 'child workflow failed'
      }
    ] as ChatHistoryItemResType[]);

    expect(summary).toMatchObject({
      errorCount: 1,
      errorText: 'child workflow failed'
    });
  });

  it('summarizes failure display text without persisting classification', () => {
    const userConfigOnly = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'config-error',
        nodeId: 'tool-node',
        moduleType: FlowNodeTypeEnum.toolCall,
        errorText: 'Invalid MCP URL'
      }
    ] as ChatHistoryItemResType[]);

    expect(userConfigOnly).toMatchObject({
      errorCount: 1,
      errorText: 'Invalid MCP URL'
    });

    const withSystemError = summarizeRuntimeNodeResponses(userConfigOnly, [
      {
        id: 'system-error',
        nodeId: 'chat-node',
        moduleType: FlowNodeTypeEnum.chatNode,
        errorText: 'database unavailable'
      }
    ] as ChatHistoryItemResType[]);

    expect(withSystemError).toMatchObject({
      errorText: 'database unavailable',
      errorCount: 2
    });
  });

  it('ignores captured errors in the workflow error summary', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'catch-http',
        nodeId: 'http-node',
        moduleType: FlowNodeTypeEnum.httpRequest468,
        errorText: 'Network timeout',
        errorCaptured: true
      },
      {
        id: 'root-llm',
        nodeId: 'chat-node',
        moduleType: FlowNodeTypeEnum.chatNode,
        errorText: 'Rate limit'
      }
    ] as ChatHistoryItemResType[]);

    expect(summary).toMatchObject({
      errorCount: 1,
      errorText: 'Rate limit'
    });
  });

  it('preserves standalone canvas pluginModule error in the workflow error summary', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'canvas-plugin',
        nodeId: 'plugin-node',
        moduleName: 'Plugin',
        moduleType: FlowNodeTypeEnum.pluginModule,
        toolInput: { query: 'test' },
        errorText: 'Plugin failed'
      }
    ] as ChatHistoryItemResType[]);

    expect(summary).toMatchObject({
      errorCount: 1,
      errorText: 'Plugin failed'
    });
  });

  it('deduplicates parent-child errorCount across orders, depth, batches, and inline children', () => {
    const err = (id: string, extra?: Partial<ChatHistoryItemResType>): ChatHistoryItemResType => ({
      id,
      nodeId: id,
      moduleName: id,
      moduleType: FlowNodeTypeEnum.agent,
      errorText: `${id} failed`,
      ...extra
    });
    const [c1, c2, p1] = [err('c1', { parentId: 'p1' }), err('c2', { parentId: 'p1' }), err('p1')];
    const [gp, mid] = [
      err('gp', { moduleType: FlowNodeTypeEnum.parallelRun }),
      err('p1', { parentId: 'gp' })
    ];
    const tool = err('t1', { parentId: 'p1', moduleType: FlowNodeTypeEnum.tool });
    const inline = (children: ChatHistoryItemResType[]) => [
      err('p1', { childrenResponses: children })
    ];

    for (const [expected, batch] of [
      [1, [c1, p1]],
      [1, [p1, c1]],
      [1, inline([err('c1')])],
      [1, [c1, mid, gp]],
      [1, [gp, c1, mid]],
      [1, [gp, mid, c1]],
      [1, [tool, p1]],
      [2, [c1, c2, p1]],
      [2, [p1, c1, c2]],
      [2, [c1, p1, c2]],
      [2, inline([err('c1'), err('c2')])]
    ] as const) {
      expect(summarizeRuntimeNodeResponses(undefined, [...batch]).errorCount).toBe(expected);
    }

    const afterC1 = summarizeRuntimeNodeResponses(undefined, [c1]);
    expect(summarizeRuntimeNodeResponses(afterC1, [p1]).errorCount).toBe(1);
    expect(summarizeRuntimeNodeResponses(afterC1, [c2]).errorCount).toBe(2);
    expect(
      summarizeRuntimeNodeResponses(summarizeRuntimeNodeResponses(undefined, [p1]), [c1]).errorCount
    ).toBe(1);
  });

  it('collects new citations from incremental and nested responses', () => {
    const firstSummary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'dataset-response',
        nodeId: 'dataset-node',
        moduleType: FlowNodeTypeEnum.datasetSearchNode
      }
    ] as ChatHistoryItemResType[]);
    const summary = summarizeRuntimeNodeResponses(firstSummary, [
      {
        id: 'dataset-response',
        nodeId: 'dataset-node',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        quoteList: [{ collectionId: 'collection-1' }],
        childrenResponses: [
          {
            id: 'nested-dataset-response',
            nodeId: 'nested-dataset-node',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            quoteList: [{ collectionId: 'collection-2' }]
          }
        ]
      }
    ] as ChatHistoryItemResType[]);

    expect(summary.citeCollectionIds).toEqual(['collection-1', 'collection-2']);
  });

  it('deduplicates flattened child rows that are already included in parent child stats', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'parent',
        nodeId: 'parent-node',
        moduleName: 'Parent',
        moduleType: FlowNodeTypeEnum.agent,
        totalPoints: 1,
        childResponseCount: 1
      },
      {
        id: 'child',
        parentId: 'parent',
        nodeId: 'child-node',
        moduleName: 'Child',
        moduleType: FlowNodeTypeEnum.tool,
        totalPoints: 2
      }
    ]);

    expect(summary.totalPoints).toBe(3);
    expect(summary.childResponseCount).toBe(2);
  });

  it('deduplicates child stats when child and parent are published in different batches', () => {
    const childSummary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'child',
        parentId: 'parent',
        nodeId: 'child-node',
        moduleName: 'Child',
        moduleType: FlowNodeTypeEnum.tool
      }
    ]);
    const summary = summarizeRuntimeNodeResponses(childSummary, [
      {
        id: 'parent',
        nodeId: 'parent-node',
        moduleName: 'Parent',
        moduleType: FlowNodeTypeEnum.agent,
        childResponseCount: 1
      }
    ]);

    expect(summary.childResponseCount).toBe(2);
  });

  it('counts nested children when only an in-memory child tree is available', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'parent',
        nodeId: 'parent-node',
        moduleName: 'Parent',
        moduleType: FlowNodeTypeEnum.agent,
        totalPoints: 1,
        childrenResponses: [
          {
            id: 'child',
            nodeId: 'child-node',
            moduleName: 'Child',
            moduleType: FlowNodeTypeEnum.tool,
            totalPoints: 2
          }
        ]
      }
    ]);

    expect(summary.totalPoints).toBe(3);
    expect(summary.childResponseCount).toBe(2);
  });

  it('does not count the same response id again across incremental summaries', () => {
    const firstSummary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'repeat',
        nodeId: 'repeat-node',
        moduleName: 'Repeat',
        moduleType: FlowNodeTypeEnum.chatNode,
        runningTime: 1,
        totalPoints: 2
      }
    ]);
    const nextSummary = summarizeRuntimeNodeResponses(firstSummary, [
      {
        id: 'repeat',
        nodeId: 'repeat-node',
        moduleName: 'Repeat',
        moduleType: FlowNodeTypeEnum.chatNode,
        runningTime: 1,
        totalPoints: 2
      },
      {
        id: 'next',
        nodeId: 'next-node',
        moduleName: 'Next',
        moduleType: FlowNodeTypeEnum.chatNode,
        runningTime: 3,
        totalPoints: 4
      }
    ]);

    expect(nextSummary.responseIds).toEqual(['repeat', 'next']);
    expect(nextSummary.finishedNodeIds).toEqual(['repeat-node', 'next-node']);
    expect(nextSummary).not.toHaveProperty('runningTime');
    expect(nextSummary.totalPoints).toBe(6);
    expect(nextSummary.childResponseCount).toBe(2);
  });

  it('extracts direct nodeResponse LLM tokens once', () => {
    const response = {
      id: 'chat-response',
      nodeId: 'chat-node',
      moduleType: FlowNodeTypeEnum.chatNode,
      inputTokens: 12,
      outputTokens: 5
    } as any;

    const firstSummary = summarizeRuntimeNodeResponses(undefined, [response]);
    const nextSummary = summarizeRuntimeNodeResponses(firstSummary, [response]);

    expect(firstSummary).toMatchObject({ llmInputTokens: 12, llmOutputTokens: 5 });
    expect(nextSummary).toMatchObject({ llmInputTokens: 12, llmOutputTokens: 5 });
  });

  it('counts toolCall model tokens but does not recurse into tool details', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'tool-call',
        nodeId: 'tool-call-node',
        moduleType: FlowNodeTypeEnum.toolCall,
        toolCallInputTokens: 20,
        toolCallOutputTokens: 8,
        toolDetail: [
          {
            id: 'child-tool',
            nodeId: 'child-tool-node',
            inputTokens: 100,
            outputTokens: 40
          }
        ]
      } as any
    ]);

    expect(summary).toMatchObject({ llmInputTokens: 20, llmOutputTokens: 8 });
  });

  it('counts dataset LLM children, excluding embedding and rerank tokens', () => {
    const summary = summarizeRuntimeNodeResponses(undefined, [
      {
        id: 'dataset-search',
        nodeId: 'dataset-node',
        moduleType: FlowNodeTypeEnum.datasetSearchNode,
        embeddingTokens: 700,
        reRankInputTokens: 300,
        childrenResponses: [
          {
            id: 'query-extension',
            nodeId: 'query-extension-node',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            inputTokens: 15,
            outputTokens: 6,
            embeddingTokens: 500
          }
        ]
      } as any
    ]);

    expect(summary).toMatchObject({ llmInputTokens: 15, llmOutputTokens: 6 });
  });

  it('deduplicates dataset child tokens when the child row arrives before its parent', () => {
    const child = {
      id: 'dataset-child',
      nodeId: 'dataset-child',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      inputTokens: 4,
      outputTokens: 2
    } as ChatHistoryItemResType;
    const parent = {
      id: 'dataset-parent',
      nodeId: 'dataset-parent',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      childrenResponses: [child]
    } as ChatHistoryItemResType;

    const summary = summarizeRuntimeNodeResponses(undefined, [child, parent]);

    expect(summary).toMatchObject({ llmInputTokens: 4, llmOutputTokens: 2 });
  });

  it('deduplicates dataset child tokens across summary batches', () => {
    const child = {
      id: 'dataset-child-batch',
      nodeId: 'dataset-child-batch',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      inputTokens: 4,
      outputTokens: 2
    } as ChatHistoryItemResType;
    const parent = {
      id: 'dataset-parent-batch',
      nodeId: 'dataset-parent-batch',
      moduleType: FlowNodeTypeEnum.datasetSearchNode,
      childrenResponses: [child]
    } as ChatHistoryItemResType;

    const firstBatch = summarizeRuntimeNodeResponses(undefined, [child]);
    const secondBatch = summarizeRuntimeNodeResponses(firstBatch, [parent]);

    expect(secondBatch).toMatchObject({ llmInputTokens: 4, llmOutputTokens: 2 });
  });
});

describe('stripNodeSummaryErrorFields', () => {
  it('keeps tool child usage and citations but removes promoted error fields', () => {
    expect(
      stripNodeSummaryErrorFields({
        llmInputTokens: 10,
        llmOutputTokens: 4,
        totalPoints: 2,
        citeCollectionIds: ['collection-1'],
        errorCount: 1,
        errorText: 'tool failed'
      })
    ).toEqual({
      llmInputTokens: 10,
      llmOutputTokens: 4,
      totalPoints: 2,
      citeCollectionIds: ['collection-1']
    });
  });
});

// ─── safePoints ───────────────────────────────────────────────────────────────
describe('safePoints', () => {
  it('正常数值 → 原样返回', () => {
    expect(safePoints(42)).toBe(42);
    expect(safePoints(0)).toBe(0);
    expect(safePoints(3.14)).toBe(3.14);
  });

  it('NaN → 0', () => {
    expect(safePoints(NaN)).toBe(0);
  });

  it('Infinity → 0', () => {
    expect(safePoints(Infinity)).toBe(0);
    expect(safePoints(-Infinity)).toBe(0);
  });

  it('null → 0', () => {
    expect(safePoints(null)).toBe(0);
  });

  it('undefined → 0', () => {
    expect(safePoints(undefined)).toBe(0);
  });
});

describe('mergeWorkflowRuntimeSummary', () => {
  it('累加节点与子 runtime，保留控制字段且不修改输入', () => {
    const current = {
      ...createWorkflowRuntimeSummary(),
      llmInputTokens: 10,
      llmOutputTokens: 2
    };
    const child = {
      ...createWorkflowRuntimeSummary(),
      llmInputTokens: 20,
      llmOutputTokens: 3,
      responseIds: ['child'],
      finishedNodeIds: ['end'],
      errorCount: 1,
      errorText: 'failed',
      hasLoopRunBreak: true,
      hasToolStop: true,
      hasNestedEnd: true,
      nestedEndOutput: 'output',
      pluginOutput: { answer: 1 },
      totalPoints: 4,
      childResponseCount: 2
    };
    const merged = mergeWorkflowRuntimeSummary({
      currentSummary: current,
      nodeSummary: { llmInputTokens: 1, llmOutputTokens: 1 },
      workflowRuntimeSummary: child
    });
    expect(merged).toEqual({ ...child, llmInputTokens: 31, llmOutputTokens: 6 });
    expect(current.llmInputTokens).toBe(10);
    expect(current.responseIds).toEqual([]);
    expect(child.llmInputTokens).toBe(20);
    expect(mergeWorkflowRuntimeSummary({})).toEqual(createWorkflowRuntimeSummary());
  });

  it('兼容恢复快照缺少 token 字段，并从 nodeResponse 提取 LLM token', () => {
    const legacy = { ...createWorkflowRuntimeSummary() } as Partial<
      ReturnType<typeof createWorkflowRuntimeSummary>
    >;
    delete legacy.llmInputTokens;
    delete legacy.llmOutputTokens;
    const merged = mergeWorkflowRuntimeSummary({
      currentSummary: legacy as any,
      nodeSummary: { llmInputTokens: 3, llmOutputTokens: 4 }
    });
    expect(merged.llmInputTokens).toBe(3);
    expect(merged.llmOutputTokens).toBe(4);
    const display = summarizeRuntimeNodeResponses(undefined, [
      { id: 'embedding', inputTokens: 900, outputTokens: 100 } as any
    ]);
    expect(display.llmInputTokens).toBe(900);
    expect(display.llmOutputTokens).toBe(100);
  });
});

describe('createNodeSummary', () => {
  it('每次执行独立采集，并通过统一入口累加 token', () => {
    const summary = createNodeSummary();
    summary.mergeNodeSummary({
      llmInputTokens: 5,
      llmOutputTokens: 2,
      errorCount: 1
    });
    summary.mergeNodeSummary({ llmInputTokens: 3 });
    summary.mergeNodeSummary({});
    expect(summary).toMatchObject({
      llmInputTokens: 8,
      llmOutputTokens: 2,
      errorCount: 1
    });
    expect(createNodeSummary()).toMatchObject({ llmInputTokens: 0, llmOutputTokens: 0 });
  });
});

describe('runtimeSummaryToNodeSummary', () => {
  it('只输出有值的 node summary 字段', () => {
    expect(runtimeSummaryToNodeSummary(createWorkflowRuntimeSummary())).toBeUndefined();

    expect(
      runtimeSummaryToNodeSummary({
        ...createWorkflowRuntimeSummary(),
        llmInputTokens: 13,
        llmOutputTokens: 7,
        errorCount: 1,
        errorText: 'failed'
      })
    ).toEqual({
      llmInputTokens: 13,
      llmOutputTokens: 7,
      errorCount: 1,
      errorText: 'failed'
    });
  });
});
