import { describe, expect, it } from 'vitest';
import { AppTypeEnum } from '@fastgpt/global/core/app/constants';
import { getEmptyAppsTemplate, parsePluginFromCurlString } from '@/web/core/app/templates';

describe('getEmptyAppsTemplate', () => {
  it('新建简易应用默认跟随问题语言，省略三个旧引用字段', () => {
    const template = getEmptyAppsTemplate((key: string) => key)[AppTypeEnum.simple];
    const inputs = template.nodes.find((node) => node.flowNodeType === 'chatNode')?.inputs;
    expect(inputs).toContainEqual(
      expect.objectContaining({
        key: 'aiChatQuoteSettings',
        value: { replyLanguage: '与问题相同的语言', showCite: true }
      })
    );
    expect(
      inputs?.some(
        ({ key }) => key === 'aiChatQuoteRole' || key === 'quoteTemplate' || key === 'quotePrompt'
      )
    ).toBe(false);
  });

  it('创建空应用时按当前语言初始化节点标题和描述', () => {
    const templates = getEmptyAppsTemplate((key: string) => `translated:${key}`);
    const nodes = [
      ...templates[AppTypeEnum.simple].nodes,
      ...templates[AppTypeEnum.workflow].nodes,
      ...templates[AppTypeEnum.workflowTool].nodes
    ];

    expect(nodes.every((node) => node.name.startsWith('translated:'))).toBe(true);
    expect(templates[AppTypeEnum.simple].nodes[0].name).toBe(
      'translated:workflow:template.workflow_start'
    );
    expect(templates[AppTypeEnum.workflow].nodes[0].name).toBe(
      'translated:workflow:template.workflow_start'
    );
    expect(templates[AppTypeEnum.workflowTool].nodes).toMatchObject([
      { nodeId: 'pluginInput', name: 'translated:workflow:plugin_input' },
      { nodeId: 'pluginOutput', name: 'translated:workflow:template.plugin_output' }
    ]);
    expect(nodes.filter((node) => node.intro).map((node) => node.intro)).toEqual([
      'translated:common:core.module.template.ai_chat_intro',
      'translated:workflow:intro_plugin_input',
      'translated:workflow:intro_custom_plugin_output'
    ]);
    expect(templates[AppTypeEnum.simple].chatConfig).toMatchObject({
      welcomeConfig: { welcomeText: '' },
      variables: [],
      questionGuide: { open: false }
    });
    expect(templates[AppTypeEnum.workflow].chatConfig).toMatchObject({
      welcomeConfig: { welcomeText: '' },
      variables: [],
      questionGuide: { open: false }
    });
  });
});

it('从 cURL 创建插件时保留当前输入和输出节点的翻译键', () => {
  const { nodes } = parsePluginFromCurlString("curl https://example.com -d '{}'");
  expect(nodes[0].name).toBe('workflow:plugin_input');
  expect(nodes[1].name).toBe('workflow:template.plugin_output');
});
