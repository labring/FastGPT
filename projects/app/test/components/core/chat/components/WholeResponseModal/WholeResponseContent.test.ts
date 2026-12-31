import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChakraProvider } from '@chakra-ui/react';
import { describe, expect, it, vi } from 'vitest';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import type { DatasetTagFilterCondition } from '@fastgpt/global/core/dataset/search/tagFilter/type';
import { DatasetCollectionTagTypeEnum } from '@fastgpt/global/core/dataset/constants';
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
    });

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
      }
    });

    expect(html).toContain('自动生成标签过滤条件');
    expect(html).toContain('文档类型');
    expect(html).toContain('同义词');
  });

  it('hides the automatic filter block when the tool response conditions are not an array', () => {
    // 工具响应是未知结构：非法结构不再让整份详情渲染失败，其余详情照常展示。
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
    };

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
    });

    // 合法行照常渲染，非法行只隐藏自身。
    expect(html).toContain('物料编码');
    expect(html).toContain('A-1001');
    expect(html).not.toContain('bad-row');
    expect(html).toContain('dataset-search-rows');
  });

  it('hides invalid condition objects and keeps the value column aligned', () => {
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
            { invalid: true },
            { tag: '状态', tagType: 'string', op: '$empty' }
          ]
        }
      }
    });

    // 合法行照常渲染；形如 { invalid: true } 的对象不构成条件，不产生多余行。
    expect(html).toContain('物料编码');
    expect(html).toContain('A-1001');
    expect(html).toContain('状态');
    expect(html).not.toContain('[object Object]');
    expect(html.match(/core-chat-components-whole-response-modal-tag-filter-row/g)).toHaveLength(2);
  });

  it('hides rows whose value cannot be displayed and keeps the valid rows', () => {
    // 普通日志：对象值与缺值的有值操作符整行跳过，无值操作符保留。
    const html = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        mode: 'auto',
        conditions: [
          { tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' },
          { tag: '对象值', tagType: 'string', op: '$eq', value: { nested: 1 } },
          { tag: '缺值', tagType: 'string', op: '$eq' },
          { tag: '状态', tagType: 'string', op: '$empty' }
        ]
      }
    });

    expect(html).toContain('物料编码');
    expect(html).toContain('A-1001');
    expect(html).toContain('状态');
    expect(html).not.toContain('[object Object]');
    expect(html).not.toContain('对象值');
    expect(html).not.toContain('缺值');
    expect(html.match(/core-chat-components-whole-response-modal-tag-filter-row/g)).toHaveLength(2);

    // 工具详情走同一解析入口，非法值同样被跳过。
    const toolHtml = renderContent({
      ...baseModule,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: 'Agentic Search',
      toolRes: {
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          conditions: [
            { tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' },
            { tag: '对象值', tagType: 'string', op: '$eq', value: { nested: 1 } },
            { tag: '缺值', tagType: 'string', op: '$eq' }
          ]
        }
      }
    });

    expect(toolHtml).toContain('物料编码');
    expect(toolHtml).not.toContain('[object Object]');
    expect(
      toolHtml.match(/core-chat-components-whole-response-modal-tag-filter-row/g)
    ).toHaveLength(1);
  });

  it('hides rows whose array value does not match the tag type', () => {
    // 数组只对 array 标签合法：数字、日期与字符串标签收到数组一律整行跳过。
    const validConditions: DatasetTagFilterCondition[] = [
      { tag: '评分', tagType: DatasetCollectionTagTypeEnum.number, op: '$gt', value: 8 },
      {
        tag: '文档标签',
        tagType: DatasetCollectionTagTypeEnum.array,
        op: '$contains',
        value: ['文档']
      }
    ];
    const invalidConditions: DatasetTagFilterCondition[] = [
      { tag: '评分', tagType: DatasetCollectionTagTypeEnum.number, op: '$gt', value: ['华东'] },
      {
        tag: '生效时间',
        tagType: DatasetCollectionTagTypeEnum.datetime,
        op: '$lt',
        value: ['无效日期']
      }
    ];
    const mixedConditions = [...validConditions, ...invalidConditions];

    const html = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        mode: 'auto',
        filterTime: 1.234,
        conditions: mixedConditions
      }
    });

    // 合法行照常渲染，越界的数组值整行跳过，耗时照常展示。
    expect(html.match(/core-chat-components-whole-response-modal-tag-filter-row/g)).toHaveLength(2);
    expect(html).toContain('评分');
    expect(html).toContain('文档标签');
    expect(html).not.toContain('华东');
    expect(html).not.toContain('无效日期');
    expect(html).toContain('1.23s');

    // 工具详情走同一解析入口，同样只保留合法行。
    const toolHtml = renderContent({
      ...baseModule,
      moduleType: FlowNodeTypeEnum.tool,
      moduleName: 'Agentic Search',
      toolRes: {
        collectionFilterMatch: {
          logic: 'AND',
          mode: 'auto',
          filterTime: 1.234,
          conditions: mixedConditions
        }
      }
    });

    expect(
      toolHtml.match(/core-chat-components-whole-response-modal-tag-filter-row/g)
    ).toHaveLength(2);
    expect(toolHtml).not.toContain('华东');
    expect(toolHtml).not.toContain('无效日期');
    expect(toolHtml).toContain('1.23s');

    // 数组标签收到非字符串元素同样不可展示。
    const extraInvalidHtml = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        mode: 'auto',
        filterTime: 1.234,
        conditions: [
          ...mixedConditions,
          {
            tag: '文档标签',
            tagType: DatasetCollectionTagTypeEnum.array,
            op: '$contains',
            value: [true, 42]
          }
        ]
      }
    });

    expect(
      extraInvalidHtml.match(/core-chat-components-whole-response-modal-tag-filter-row/g)
    ).toHaveLength(2);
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
    });
    expect(referenceHtml).toContain('输入值');
    expect(referenceHtml).toContain('OR');

    const manualHtml = renderContent({
      ...baseModule,
      collectionFilterMatch: {
        logic: 'AND',
        conditions: [{ tag: '物料编码', tagType: 'string', op: '$eq', value: 'A-1001' }]
      }
    });
    expect(manualHtml).not.toContain('自动生成标签过滤');
  });
});
