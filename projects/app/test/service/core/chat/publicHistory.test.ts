import { describe, expect, it } from 'vitest';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType, ChatItemMiniType } from '@fastgpt/global/core/chat/type';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { filterNodeResponseTreeData } from '@fastgpt/service/core/chat/responseProjection';
import { addStatisticalDataToHistoryItem, getChatItemErrorText } from '@/global/core/chat/utils';
import { sanitizeOutLinkChatHistoryItem } from '@/service/core/chat/publicHistory';

describe('public history projection', () => {
  it.each([
    { isToolCall: false, errorCaptured: false, visible: true },
    { isToolCall: true, errorCaptured: false, visible: false },
    { isToolCall: false, errorCaptured: true, visible: false }
  ])(
    'shows direct MCP errors only when uncaught: $isToolCall/$errorCaptured',
    ({ isToolCall, errorCaptured, visible }) => {
      const responseData: ChatHistoryItemResType[] = [
        {
          id: 'mcp-response',
          nodeId: 'mcp-node',
          moduleName: 'MCP tool',
          moduleType: FlowNodeTypeEnum.tool,
          isToolCall,
          errorCaptured,
          errorText: 'MCP requests through an HTTP proxy are not supported by SSRF protection'
        }
      ];
      const expected = visible
        ? { moduleName: 'MCP tool', errorText: responseData[0].errorText }
        : undefined;
      expect(getChatItemErrorText(responseData)).toEqual(expected);
      expect(
        getChatItemErrorText(filterNodeResponseTreeData({ nodeResponses: responseData }))
      ).toEqual(expected);
      const historyItem: ChatItemMiniType = {
        obj: ChatRoleEnum.AI,
        value: [],
        responseData
      };
      expect(addStatisticalDataToHistoryItem(historyItem).errorText).toEqual(expected);
    }
  );

  it('sanitizes public/nested share errors and hides internal nodes', () => {
    const readError = (responseData: ChatHistoryItemResType[]) => {
      const item: ChatItemMiniType = { obj: ChatRoleEnum.AI, value: [], responseData };
      return sanitizeOutLinkChatHistoryItem(item, false).errorText;
    };
    expect(
      readError([
        {
          id: 'run-app-err',
          nodeId: 'run-app-node',
          moduleName: '子应用',
          moduleType: FlowNodeTypeEnum.runApp,
          errorText: '500 Internal Server Error\n{"secret":"nested-body"}'
        }
      ])
    ).toEqual({ moduleName: '子应用', errorText: 'common:core.chat.error.Chat error' });

    expect(
      readError([
        {
          id: 'http-err',
          nodeId: 'http-node',
          moduleName: 'HTTP 请求',
          moduleType: FlowNodeTypeEnum.httpRequest468,
          errorText: '500 Internal Server Error\n{"secret":"internal-body"}'
        }
      ])
    ).toBeUndefined();

    // 已捕获的父循环下属子 Agent 报错不因裁剪父节点而被误判为孤儿错误。
    expect(
      readError([
        {
          id: 'loop-1',
          nodeId: 'loop-node',
          moduleName: '循环',
          moduleType: FlowNodeTypeEnum.loopRun,
          errorText: 'Agent failed',
          errorCaptured: true
        },
        {
          id: 'iter-1',
          parentId: 'loop-1',
          nodeId: 'loop-node',
          moduleName: '循环',
          moduleType: FlowNodeTypeEnum.loopRun
        },
        {
          id: 'agent-1',
          parentId: 'iter-1',
          nodeId: 'agent-node',
          moduleName: 'Agent',
          moduleType: FlowNodeTypeEnum.agent,
          errorText: 'Agent failed'
        }
      ])
    ).toBeUndefined();

    const item: ChatItemMiniType = {
      obj: ChatRoleEnum.AI,
      value: [],
      errorText: { moduleName: 'Agent', errorText: 'raw diagnostic' },
      responseData: []
    };
    const sanitized = sanitizeOutLinkChatHistoryItem(item, false);
    expect(sanitized.errorText).toEqual({
      moduleName: 'Agent',
      errorText: 'common:core.chat.error.Chat error'
    });
    expect(item.errorText?.errorText).toBe('raw diagnostic');
  });
});
