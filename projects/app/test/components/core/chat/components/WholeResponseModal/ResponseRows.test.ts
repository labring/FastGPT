import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import z from 'zod';
import { UNKNOWN_ENUM_VALUE } from '@fastgpt/global/common/zod/enum';
import {
  ModerationActionEnum,
  ModerationStageEnum
} from '@fastgpt/global/core/plugin/moderation/constants';
import { ChatRoleEnum } from '@fastgpt/global/core/chat/constants';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { DatasetSearchModeEnum } from '@fastgpt/global/core/dataset/constants';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  AiChatRows,
  CommonInfoRows,
  DatasetSearchRows
} from '@/components/core/chat/components/WholeResponseModal/ResponseRows';

const translations: Record<string, string> = {
  'chat:response.llm_tokens': 'Tokens 消耗',
  'chat:response.tool_call_tokens': '工具调用 Tokens 消耗',
  'chat:response.compress_llm_usage': '问题优化模型 Tokens 消耗',
  'chat:response.compress_llm_usage_point': '问题优化模型积分消耗',
  'chat:response.token_input': '输入',
  'chat:response.token_output': '输出',
  'chat:response.token_cache_read': '缓存读取',
  'chat:response.token_cache_creation': '缓存创建'
};

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => translations[key] ?? key })
}));
vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) => React.createElement('span', null, source)
}));
vi.mock('@/components/core/chat/ChatContainer/ChatBox/components/QuoteList', () => ({
  default: () => null
}));
vi.mock('@/components/core/chat/components/FormInputResult', () => ({ default: () => null }));

const renderRows = (element: React.ReactElement) => {
  const dom = new JSDOM(
    renderToStaticMarkup(
      React.createElement(ChakraProvider, null, React.createElement('div', { id: 'root' }, element))
    )
  );
  try {
    dom.window.document.querySelectorAll('style').forEach((style) => style.remove());
    const root = dom.window.document.getElementById('root');
    return Array.from(root?.children ?? []).map((row) => ({
      label: row.children[0]?.textContent?.trim() ?? '',
      value: row.children[1]?.textContent?.trim() ?? ''
    }));
  } finally {
    dom.window.close();
  }
};

const renderAiChatRows = (moduleOverride: Partial<ChatHistoryItemResType>) => {
  const activeModule: ChatHistoryItemResType = {
    id: 'res-1',
    nodeId: 'node-1',
    moduleName: 'AI',
    moduleType: FlowNodeTypeEnum.chatNode,
    ...moduleOverride
  };
  return renderRows(React.createElement(AiChatRows, { activeModule }));
};

describe('AiChatRows token usage display', () => {
  it('formats token counts with thousand separators and middle-dot separators', () => {
    const rows = renderAiChatRows({
      inputTokens: 25226,
      outputTokens: 735,
      cacheReadTokens: 17408,
      cacheCreationTokens: 512
    });

    expect(rows).toEqual([
      {
        label: 'Tokens 消耗',
        value: '输入 25,226 · 输出 735 · 缓存读取 17,408 · 缓存创建 512'
      }
    ]);
  });

  it('renders tool call tokens with cache usage under unified label and omits missing/zero values', () => {
    const rows = renderAiChatRows({
      moduleType: FlowNodeTypeEnum.toolCall,
      toolCallInputTokens: 4152,
      toolCallOutputTokens: 735,
      cacheReadTokens: 1024,
      cacheCreationTokens: 0
    });

    expect(rows).toEqual([
      {
        label: 'Tokens 消耗',
        value: '输入 4,152 · 输出 735 · 缓存读取 1,024'
      }
    ]);
  });

  it.each([
    {
      name: 'only input and output when cache values are zero or undefined',
      data: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0 },
      expected: [{ label: 'Tokens 消耗', value: '输入 120 · 输出 30' }]
    },
    {
      name: 'only input when output is zero',
      data: { inputTokens: 88, outputTokens: 0 },
      expected: [{ label: 'Tokens 消耗', value: '输入 88' }]
    },
    {
      name: 'only cache tokens when input and output are absent',
      data: { cacheReadTokens: 200, cacheCreationTokens: 50 },
      expected: [{ label: 'Tokens 消耗', value: '缓存读取 200 · 缓存创建 50' }]
    },
    {
      name: 'no row when all token fields are zero or missing',
      data: {
        tokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0
      },
      expected: []
    },
    {
      name: 'legacy total tokens row with thousand separators when positive',
      data: { tokens: 2500 },
      expected: [{ label: 'Tokens 消耗', value: '2,500' }]
    }
  ])('handles $name', ({ data, expected }) => {
    expect(renderAiChatRows(data)).toEqual(expected);
  });

  it('avoids duplicating cache tokens when both llm and tool call token fields exist', () => {
    const rows = renderAiChatRows({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 4,
      toolCallInputTokens: 20,
      toolCallOutputTokens: 8
    });

    expect(rows).toEqual([
      { label: 'Tokens 消耗', value: '输入 10 · 输出 5 · 缓存读取 4' },
      { label: '工具调用 Tokens 消耗', value: '输入 20 · 输出 8' }
    ]);
  });

  it('renders compressTextAgent token breakdown with cache metrics and hides zero fields', () => {
    const rows = renderAiChatRows({
      compressTextAgent: {
        inputTokens: 1500,
        outputTokens: 60,
        cacheReadTokens: 120,
        cacheCreationTokens: 0,
        totalPoints: 0.5
      }
    });

    expect(rows).toEqual([
      { label: '问题优化模型积分消耗', value: '0.5' },
      { label: '问题优化模型 Tokens 消耗', value: '输入 1,500 · 输出 60 · 缓存读取 120' }
    ]);
  });

  it('renders unknown moderation stage and verdict with common:UnKnow instead of faking output or block', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(CommonInfoRows, {
          activeModule: {
            id: 'res-mod',
            nodeId: 'node-mod',
            moduleName: 'AI',
            moduleType: FlowNodeTypeEnum.chatNode,
            moderationRecords: [
              {
                stage: UNKNOWN_ENUM_VALUE,
                verdict: UNKNOWN_ENUM_VALUE,
                actionTaken: UNKNOWN_ENUM_VALUE,
                content: 'flagged snippet'
              }
            ]
          }
        })
      )
    );
    expect(html).toContain('common:UnKnow');
    expect(html).toContain('flagged snippet');
    expect(html).not.toContain('chat:response.moderation_stage_output');
    expect(html).not.toContain('chat:response.moderation_result_block');
  });

  it('renders pass moderation verdict with dedicated pass text instead of common:UnKnow', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        ChakraProvider,
        null,
        React.createElement(CommonInfoRows, {
          activeModule: {
            id: 'res-mod-pass',
            nodeId: 'node-mod-pass',
            moduleName: 'AI',
            moduleType: FlowNodeTypeEnum.chatNode,
            moderationRecords: [
              {
                stage: ModerationStageEnum.entry,
                verdict: 'pass',
                actionTaken: ModerationActionEnum.pass,
                content: 'clean snippet'
              }
            ]
          }
        })
      )
    );
    expect(html).toContain('chat:response.moderation_result_pass');
    expect(html).not.toContain('common:UnKnow');
  });

  it('renders known completion finishReason and safely hides unrecognized or missing finishReason', () => {
    expect(renderAiChatRows({ finishReason: 'stop' })).toEqual([
      {
        label: 'chat:response.completion_finish_reason',
        value: 'chat:completion_finish_stop'
      }
    ]);
    expect(renderAiChatRows({ finishReason: null })).toEqual([]);
    expect(renderAiChatRows({ finishReason: undefined })).toEqual([]);
    expect(renderAiChatRows({ finishReason: 'future_reason' as any })).toEqual([]);
    expect(renderAiChatRows({ finishReason: 'toString' as any })).toEqual([]);
  });

  it('guards agentPlanStatus against unrecognized and prototype keys in CommonInfoRows', () => {
    const makeCommonModule = (
      agentPlanStatus?: ChatHistoryItemResType['agentPlanStatus']
    ): ChatHistoryItemResType => ({
      id: 'res-plan',
      nodeId: 'node-plan',
      moduleName: 'Agent Plan',
      moduleType: FlowNodeTypeEnum.agent,
      ...(agentPlanStatus !== undefined ? { agentPlanStatus } : {})
    });

    const knownRows = renderRows(
      React.createElement(CommonInfoRows, { activeModule: makeCommonModule('set_plan') })
    );
    expect(knownRows).toContainEqual({
      label: 'chat:response.status',
      value: 'chat:agent_plan_status_set_plan'
    });

    const missingRows = renderRows(
      React.createElement(CommonInfoRows, { activeModule: makeCommonModule(undefined) })
    );
    expect(missingRows.find((row) => row.label === 'chat:response.status')).toBeUndefined();

    // 模拟绕过读边界的未知/原型链键，确认不崩溃、不显示 undefined 或函数字符串。
    for (const rawStatus of ['future_plan_op', 'toString']) {
      const moduleWithRawStatus: ChatHistoryItemResType = {
        ...makeCommonModule(),
        agentPlanStatus: rawStatus as ChatHistoryItemResType['agentPlanStatus']
      };
      const rows = renderRows(
        React.createElement(CommonInfoRows, { activeModule: moduleWithRawStatus })
      );
      expect(rows.find((row) => row.label === 'chat:response.status')).toBeUndefined();
    }
  });

  it('renders known historyPreview roles verbatim, drops null/empty-role corrupt items, and renders unknown or prototype roles as common:UnKnow', () => {
    const corruptedPreview = z
      .custom<ChatHistoryItemResType['historyPreview']>()
      .parse([
        null,
        { obj: '', value: 'bad' },
        { obj: 'FutureRole', value: 'hi' },
        { obj: ChatRoleEnum.Human, value: '提问' },
        { obj: UNKNOWN_ENUM_VALUE, value: 'future tool output' },
        { obj: 'toString', value: 'proto role' }
      ]);

    const rows = renderAiChatRows({
      historyPreview: corruptedPreview
    });

    expect(rows).toEqual([
      {
        label: 'chat:response.history_preview',
        value: 'common:UnKnowhiHuman提问common:UnKnowfuture tool outputcommon:UnKnowproto role'
      }
    ]);
    expect(rows[0]?.value).not.toContain('bad');
  });

  it('renders known DatasetSearchRows searchMode and degrades unknown or prototype searchMode to common:UnKnow', () => {
    const renderSearchRows = (
      override: Partial<ChatHistoryItemResType>
    ): { label: string; value: string }[] =>
      renderRows(
        React.createElement(DatasetSearchRows, {
          activeModule: {
            id: 'res-ds',
            nodeId: 'node-ds',
            moduleName: 'Dataset',
            moduleType: FlowNodeTypeEnum.datasetSearchNode,
            ...override
          }
        })
      );

    expect(
      renderSearchRows({ searchMode: DatasetSearchModeEnum.embedding }).find(
        (row) => row.label === 'chat:response.search_mode'
      )
    ).toEqual({
      label: 'chat:response.search_mode',
      value: 'common:core.dataset.search.mode.embedding'
    });

    expect(
      renderSearchRows({ searchMode: UNKNOWN_ENUM_VALUE }).find(
        (row) => row.label === 'chat:response.search_mode'
      )
    ).toEqual({
      label: 'chat:response.search_mode',
      value: 'common:UnKnow'
    });

    expect(
      renderSearchRows({
        searchMode: 'toString' as ChatHistoryItemResType['searchMode']
      }).find((row) => row.label === 'chat:response.search_mode')
    ).toEqual({
      label: 'chat:response.search_mode',
      value: 'common:UnKnow'
    });

    expect(
      renderSearchRows({}).find((row) => row.label === 'chat:response.search_mode')
    ).toBeUndefined();
  });
});
