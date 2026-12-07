import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import { HttpToolSetNode } from '@fastgpt/global/core/workflow/template/system/httpToolSet';
import { McpToolSetNode } from '@fastgpt/global/core/workflow/template/system/mcpToolSet';
import zhCNApp from '@fastgpt/web/i18n/zh-CN/app.json';
import { useWorkflowUtils } from '@/pageComponents/app/detail/WorkflowComponents/Flow/hooks/useUtils';
import { nodeTemplate2FlowNode } from '@/web/core/workflow/utils';

const { getWorkflow } = vi.hoisted(() => ({ getWorkflow: vi.fn() }));
vi.mock(
  '@/pageComponents/app/detail/WorkflowComponents/Flow/nodes/render/useWorkflowDocument',
  () => ({
    useWorkflowSnapshotGetter: () => getWorkflow
  })
);

it('keeps the translated HTTP tool name when the workflow already has an MCP tool', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { app: zhCNApp } } });
  getWorkflow.mockReturnValue({ nodes: [{ ...McpToolSetNode, name: zhCNApp.toolType_mcp }] });

  const NewNodeName = () => {
    const { createNodeNameAllocator } = useWorkflowUtils();
    return nodeTemplate2FlowNode({
      template: HttpToolSetNode,
      position: { x: 0, y: 0 },
      t: i18n.t,
      formatName: createNodeNameAllocator()
    }).data.name;
  };

  expect(renderToStaticMarkup(createElement(NewNodeName))).toBe(zhCNApp.toolType_http);
});

it('checks actual names across node types and uses free suffixes within a paste', () => {
  getWorkflow.mockReturnValue({
    nodes: [
      { flowNodeType: FlowNodeTypeEnum.code, name: 'HTTP 工具' },
      { ...HttpToolSetNode, name: 'HTTP 工具#3' }
    ]
  });

  const PastedNodeNames = () => {
    const { createNodeNameAllocator } = useWorkflowUtils();
    const allocateNodeName = createNodeNameAllocator();
    return ['HTTP 工具', 'HTTP 工具#3', 'HTTP 工具'].map(allocateNodeName).join('\n');
  };

  expect(renderToStaticMarkup(createElement(PastedNodeNames))).toBe(
    'HTTP 工具#2\nHTTP 工具#4\nHTTP 工具#5'
  );
});
