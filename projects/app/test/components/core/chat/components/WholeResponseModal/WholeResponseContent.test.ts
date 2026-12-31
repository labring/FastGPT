import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { describe, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { WholeResponseContent } from '@/components/core/chat/components/WholeResponseModal/WholeResponseContent';

const translations: Record<string, string> = {
  'chat:auto_generated_tag_filter': '自动生成标签过滤条件',
  'workflow:tag_filter_op_eq': '等于',
  'workflow:tag_filter_op_gt': '大于',
  'workflow:tag_filter_input_value': '输入值'
};

vi.mock('@fastgpt/web/hooks/useSafeTranslation', () => ({
  useSafeTranslation: () => ({ t: (key: string) => translations[key] ?? key })
}));
vi.mock('@/components/Markdown', () => ({
  default: ({ source }: { source: string }) => React.createElement('span', null, source)
}));
vi.mock('@/components/core/chat/components/WholeResponseModal/ResponseRows', () => ({
  AiChatRows: () => React.createElement('span', null, 'ai-chat-rows'),
  CommonInfoRows: () => React.createElement('span', null, 'common-info-rows'),
  DatasetSearchRows: () => React.createElement('span', null, 'dataset-search-rows'),
  WorkflowResultRows: () => React.createElement('span', null, 'workflow-result-rows')
}));

const renderContent = (activeModule: ChatHistoryItemResType) =>
  renderToStaticMarkup(
    React.createElement(
      ChakraProvider,
      null,
      React.createElement(WholeResponseContent, { activeModule })
    )
  );

const baseModule: ChatHistoryItemResType = {
  id: 'res-1',
  nodeId: 'node-1',
  moduleName: 'Dataset Search',
  moduleType: FlowNodeTypeEnum.datasetSearchNode
};

describe('WholeResponseContent automatic tag filter log', () => {
  it('renders generated conditions, operators, logic and extraction time', () => {
    const html = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        mode: 'auto',
        filterTime: 1.234,
        conditions: [
          { tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' },
          { tag: '评分', tagType: 'number', op: '$gt', value: 9 }
        ]
      }
    } as ChatHistoryItemResType);

    expect(html).toContain('自动生成标签过滤条件');
    expect(html).toContain('物料编码');
    expect(html).toContain('等于');
    expect(html).toContain('A-1001');
    expect(html).toContain('评分');
    expect(html).toContain('大于');
    expect(html).toContain('>9<');
    expect(html).toContain('AND');
    expect(html).toContain('1.23s');
    expect(html).toContain('core-chat-components-whole-response-modal-tag-filter-box');
    expect(html).toContain('core-chat-components-whole-response-modal-tag-filter-time');
  });

  it('renders tool plugin collectionFilterMatch from toolRes when top-level field is absent', () => {
    const html = renderContent({
      ...baseModule,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: 'Agentic Search',
      toolRes: {
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          filterTime: 0.45,
          conditions: [{ tag: '文档类型', tagType: 'string', op: '$eq', value: '同义词' }]
        }
      } as ChatHistoryItemResType['toolRes']
    } as ChatHistoryItemResType);

    expect(html).toContain('自动生成标签过滤条件');
    expect(html).toContain('文档类型');
    expect(html).toContain('同义词');
  });

  it('hides the automatic filter block when the tool response conditions are not an array', () => {
    const toolModule = {
      ...baseModule,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: 'Agentic Search',
      toolRes: {
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          conditions: '[]'
        }
      }
    } as ChatHistoryItemResType;

    // 结构非法的工具输出不再让整份详情渲染失败，其余详情照常展示。
    expect(() => renderContent(toolModule)).not.toThrow();
    const html = renderContent(toolModule);
    expect(html).not.toContain('自动生成标签过滤条件');
    expect(html).toContain('dataset-search-rows');
  });

  it('hides only the malformed condition row of the tool response', () => {
    const html = renderContent({
      ...baseModule,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: 'Agentic Search',
      toolRes: {
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          conditions: [
            { tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' },
            'bad-row'
          ]
        }
      }
    } as ChatHistoryItemResType);

    // 合法行照常渲染，非法行只隐藏自身。
    expect(html).toContain('物料编码');
    expect(html).toContain('A-1001');
    expect(html).not.toContain('bad-row');
    expect(html).toContain('dataset-search-rows');
  });

  it('hides invalid condition objects and keeps the value column aligned', () => {
    const html = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        mode: 'auto',
        conditions: [
          { tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' },
          { invalid: true },
          { tag: '状态', tagType: 'string', op: '$empty' }
        ]
      }
    } as ChatHistoryItemResType);

    // 合法行照常渲染；形如 { invalid: true } 的对象不构成条件，不产生多余行。
    expect(html).toContain('物料编码');
    expect(html).toContain('A-1001');
    expect(html).toContain('状态');
    expect(html).not.toContain('[object Object]');
    expect(html.match(/core-chat-components-whole-response-modal-tag-filter-row/g)).toHaveLength(2);
  });

  it('renders reference values and hides rows for manual filters', () => {
    const referenceHtml = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'OR',
        mode: 'auto',
        conditions: [
          { tag: '物料编码', tagType: 'string', op: '$eq', valueMode: 'reference' },
          { tag: '状态', tagType: 'string', op: '$empty' }
        ]
      }
    } as ChatHistoryItemResType);
    expect(referenceHtml).toContain('输入值');
    expect(referenceHtml).toContain('OR');

    const manualHtml = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        conditions: [{ tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' }]
      }
    } as ChatHistoryItemResType);
    expect(manualHtml).not.toContain('自动生成标签过滤');
  });
});
