import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkflowCheckpointContext } from '@fastgpt/service/core/workflow/checkpoint/type';
import { WORKFLOW_INTERRUPT_EXPIRED_ERROR } from '@fastgpt/service/core/workflow/checkpoint/service';
import { UserError } from '@fastgpt/global/common/error/utils';

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  authCert: vi.fn(),
  composeDebugNodeResponseMap: vi.fn(),
  createChatUsageRecord: vi.fn(),
  dispatchWorkFlow: vi.fn(),
  getNanoid: vi.fn(),
  getAppDraftWorkflow: vi.fn(),
  getAppDraftVersion: vi.fn(),
  getRunningUserInfoByTmbId: vi.fn(),
  getWorkflowFinalResponseData: vi.fn(),
  prepareAppWorkflowResources: vi.fn(),
  prepareWorkflowFileQuery: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({
  authApp: mocks.authApp
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

vi.mock('@fastgpt/service/core/workflow/dispatch', () => ({
  dispatchWorkFlow: mocks.dispatchWorkFlow
}));

vi.mock('@fastgpt/service/core/app/version/controller', () => ({
  getAppDraftWorkflow: mocks.getAppDraftWorkflow,
  getAppDraftVersion: mocks.getAppDraftVersion
}));

vi.mock('@fastgpt/service/core/app/resource/service', () => ({
  prepareAppWorkflowResources: mocks.prepareAppWorkflowResources
}));

vi.mock('@fastgpt/service/core/workflow/utils/fileLimits', () => ({
  prepareWorkflowFileQuery: mocks.prepareWorkflowFileQuery
}));

vi.mock('@fastgpt/service/support/user/team/utils', () => ({
  getRunningUserInfoByTmbId: mocks.getRunningUserInfoByTmbId
}));

vi.mock('@fastgpt/service/support/wallet/usage/controller', () => ({
  createChatUsageRecord: mocks.createChatUsageRecord
}));

vi.mock('@fastgpt/global/common/string/tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/global/common/string/tools')>()),
  getNanoid: mocks.getNanoid
}));

vi.mock('@fastgpt/service/common/middle/i18n', () => ({
  getLocale: () => 'zh-CN'
}));

vi.mock('@/service/core/workflow/nodeResponse', () => ({
  composeDebugNodeResponseMap: mocks.composeDebugNodeResponseMap,
  getWorkflowFinalResponseData: mocks.getWorkflowFinalResponseData
}));

import handler from '@/pages/api/core/workflow/debug';

const appId = '68ad85a7463006c963799a05';
const app = {
  _id: appId,
  name: 'Workflow app',
  teamId: '68ad85a7463006c963799a06',
  tmbId: 'owner-id'
};
const savedChatConfig = { variables: [] };

describe('workflow debug API chatId', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authCert.mockResolvedValue({ tmbId: 'member-id' });
    mocks.authApp.mockResolvedValue({ app });
    mocks.getAppDraftWorkflow.mockResolvedValue({
      nodes: [],
      edges: [],
      chatConfig: savedChatConfig,
      resources: []
    });
    mocks.getAppDraftVersion.mockResolvedValue({ resources: [] });
    mocks.prepareAppWorkflowResources.mockResolvedValue([]);
    mocks.getRunningUserInfoByTmbId.mockResolvedValue({
      teamId: 'team-id',
      tmbId: 'member-id'
    });
    mocks.prepareWorkflowFileQuery.mockResolvedValue({
      query: [],
      maxFileAmount: 10,
      maxBytesPerFile: 1024
    });
    mocks.dispatchWorkFlow.mockResolvedValue({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: [],
        nodeResponses: {}
      },
      newVariables: {},
      flatNodeResponses: []
    });
    mocks.getWorkflowFinalResponseData.mockReturnValue([]);
    mocks.composeDebugNodeResponseMap.mockReturnValue({});
  });

  it('passes the upload session chatId to workflow dispatch', async () => {
    mocks.getNanoid.mockReturnValue('response-chat-item-id');

    await handler(
      {
        body: {
          appId,
          usageId: 'usage-id',
          chatId: 'debug-session-chat-id'
        },
        headers: { origin: 'https://fastgpt.example.com' }
      } as any,
      {} as any
    );

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'debug-session-chat-id',
        responseChatItemId: 'response-chat-item-id',
        usageId: 'usage-id'
      })
    );
    // 执行预算由 dispatchWorkFlow 从当前实例读取，HTTP 入口不得覆盖。
    expect(mocks.dispatchWorkFlow.mock.lastCall?.[0]).not.toHaveProperty('maxRunTimes');
    expect(mocks.createChatUsageRecord).not.toHaveBeenCalled();
    expect(mocks.getNanoid).toHaveBeenCalledTimes(1);
    expect(mocks.getAppDraftWorkflow).toHaveBeenCalledWith(appId, app);
    expect(mocks.prepareWorkflowFileQuery).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: savedChatConfig })
    );
  });

  it('generates a dispatch chatId when an older client does not provide one', async () => {
    mocks.getNanoid
      .mockReturnValueOnce('response-chat-item-id')
      .mockReturnValueOnce('generated-debug-chat-id');
    mocks.createChatUsageRecord.mockResolvedValue('generated-usage-id');

    await handler(
      {
        body: { appId },
        headers: {}
      } as any,
      {} as any
    );

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'generated-debug-chat-id',
        responseChatItemId: 'response-chat-item-id',
        usageId: 'generated-usage-id'
      })
    );
    expect(mocks.createChatUsageRecord).toHaveBeenCalledTimes(1);
    expect(mocks.getNanoid).toHaveBeenCalledTimes(2);
    expect(mocks.getAppDraftWorkflow).toHaveBeenCalledWith(appId, app);
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: savedChatConfig })
    );
  });

  it('uses request chatConfig without loading the draft workflow', async () => {
    const requestChatConfig = { variables: [] };
    mocks.getNanoid.mockReturnValue('response-chat-item-id');

    await handler(
      {
        body: { appId, chatConfig: requestChatConfig, usageId: 'usage-id' },
        headers: {}
      } as any,
      {} as any
    );

    expect(mocks.getAppDraftWorkflow).not.toHaveBeenCalled();
    expect(mocks.prepareWorkflowFileQuery).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: requestChatConfig })
    );
    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({ chatConfig: requestChatConfig })
    );
  });

  it('preserves client runtime edge statuses when calling workflow dispatch', async () => {
    const requestEdges = [
      {
        source: 'workflowStartNodeId',
        sourceHandle: 'workflowStartNodeId-source-right',
        target: 'aiChatNodeId',
        targetHandle: 'aiChatNodeId-target-left',
        status: 'active'
      },
      {
        source: 'aiChatNodeId',
        sourceHandle: 'aiChatNodeId-source-right',
        target: 'docParserNodeId',
        targetHandle: 'docParserNodeId-target-left',
        status: 'waiting'
      }
    ];

    await handler(
      {
        body: {
          appId,
          edges: requestEdges,
          usageId: 'usage-id'
        },
        headers: {}
      } as any,
      {} as any
    );

    expect(mocks.dispatchWorkFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeEdges: requestEdges
      })
    );
  });

  it('round-trips stateless nested debugCheckpoint on suspend/resume and rejects stale interruptId', async () => {
    mocks.getNanoid.mockReturnValue('dbg-resp-1');
    const suspendInterrupt = {
      interruptId: 'dbg-int-1',
      scopePath: 'root/loop_1/body',
      continuationMode: 'submit' as const,
      priority: 1 as const,
      rootEntryNodeId: 'loop_1',
      sourceNodeId: 'select_1',
      prompt: {
        type: 'userSelect' as const,
        params: { description: 'Pick', userSelectOptions: [{ key: 'a', value: 'A' }] }
      }
    };

    mocks.dispatchWorkFlow.mockResolvedValueOnce({
      debugResponse: {
        memoryEdges: [],
        memoryNodes: [],
        entryNodeIds: ['loop_1'],
        nodeResponses: {}
      },
      newVariables: {},
      flatNodeResponses: [],
      workflowSuspendResult: {
        pendingInterrupts: [suspendInterrupt],
        clientCard: {
          ...suspendInterrupt.prompt,
          interruptId: 'dbg-int-1',
          continuationMode: 'submit',
          status: 'pending',
          sourceNodeId: 'select_1'
        },
        scopes: {
          root: {
            dag: {
              edgeStates: {},
              nodeOutputs: [],
              pausedNodes: { loop_1: { entryMode: 'mid_node', consumedIncomingEdges: {} } },
              skipNodeQueue: []
            }
          },
          'root/loop_1': { nodeState: { iteration: 1, loopHistory: [] } }
        }
      }
    });

    const step1 = (await handler(
      { headers: {}, body: { appId, nodes: [], edges: [], usageId: 'usage-dbg' } } as any,
      {} as any
    )) as { debugCheckpoint?: unknown };
    // 根作用域由画布管理，debugCheckpoint 仅回传嵌套作用域 + debugResumeNodeIds
    expect(step1.debugCheckpoint).toEqual({
      scopes: { 'root/loop_1': { nodeState: { iteration: 1, loopHistory: [] } } },
      pendingInterrupts: [suspendInterrupt],
      debugResumeNodeIds: ['loop_1']
    });

    const step2 = (await handler(
      {
        headers: {},
        body: {
          appId,
          nodes: [],
          edges: [],
          usageId: 'usage-dbg',
          interruptId: 'dbg-int-1',
          debugCheckpoint: step1.debugCheckpoint
        }
      } as any,
      {} as any
    )) as { debugCheckpoint?: unknown };
    const step2Args = mocks.dispatchWorkFlow.mock.calls[1][0];
    const ctx = step2Args.checkpointContext as WorkflowCheckpointContext;
    expect(ctx.isResuming).toBe(true);
    expect(ctx.answeringInterrupt?.interruptId).toBe('dbg-int-1');
    expect(step2Args.debugResumeNodeIds).toEqual(['loop_1']);
    expect(step2Args).not.toHaveProperty('lastInteractive');
    expect(step2.debugCheckpoint).toBeUndefined();

    // 显式传入过期的 interruptId 在执行工作流前拒绝
    mocks.dispatchWorkFlow.mockClear();
    await expect(
      handler(
        {
          headers: {},
          body: {
            appId,
            nodes: [],
            edges: [],
            interruptId: 'stale-dbg-int',
            debugCheckpoint: { scopes: {}, pendingInterrupts: [] }
          }
        } as any,
        {} as any
      )
    ).rejects.toThrow(new UserError(WORKFLOW_INTERRUPT_EXPIRED_ERROR));
    expect(mocks.dispatchWorkFlow).not.toHaveBeenCalled();
  });
});
