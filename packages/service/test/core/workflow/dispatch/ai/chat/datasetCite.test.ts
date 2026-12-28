import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { DatasetCollectionTypeEnum } from '@fastgpt/global/core/dataset/constants';
import type { SearchDataResponseItemType } from '@fastgpt/global/core/dataset/type';
import { getWorkflowNodeRunParams } from '@fastgpt/service/core/workflow/dispatch/utils/runtime';
import { createTestVariableContext } from '../../context/fixtures';
import { createNode } from '../../../utils';
import { FlowNodeTypeEnum } from '@fastgpt/global/core/workflow/node/constant';
import {
  AiChatQuoteSettings,
  AiChatQuotePrompt,
  AiChatQuoteRole
} from '@fastgpt/global/core/workflow/template/system/aiChat';
import { getDatasetCiteData } from '@fastgpt/service/core/workflow/dispatch/ai/chat/datasetCite';
import { serviceEnv } from '@fastgpt/service/env';

const originalDatasetSynonymEnabled = serviceEnv.DATASET_SYNONYM_ENABLED;
const tokenMocks = vi.hoisted(() => ({
  countPromptTokensBatch: vi.fn(async (texts: string[]) => texts.map((text) => text.length))
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => tokenMocks);

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: true });
  tokenMocks.countPromptTokensBatch.mockImplementation(async (texts: string[]) =>
    texts.map((text) => text.length)
  );
});

afterAll(() => {
  Object.assign(serviceEnv, { DATASET_SYNONYM_ENABLED: originalDatasetSynonymEnabled });
});
const item: SearchDataResponseItemType = {
  id: 'id',
  datasetId: 'dataset',
  collectionId: 'collection',
  sourceName: 'source',
  chunkIndex: 0,
  q: 'alias',
  a: '',
  updateTime: new Date(),
  score: [],
  synonymMappings: { alias: 'standard' }
};
const run = (overrides: Partial<Parameters<typeof getDatasetCiteData>[0]> = {}) =>
  getDatasetCiteData({
    quoteQA: [item],
    model: { config: { quoteMaxToken: 1000 } } as LLMModelDataType,
    quoteTemplate: '{{q}} {{synonymMappings}}',
    datasetQuotePrompt: '{{quote}} Question: {{question}}',
    aiChatQuoteRole: 'user',
    userChatInput: 'question',
    useDatasetQuote: true,
    ...overrides
  });

describe('音视频知识库引用', () => {
  const quoteQA = [
    { ...item, sourceName: 'demo.mp4', metadata: { startSeconds: 2, endSeconds: 8 } }
  ];

  it.each([true, false])('新节点保留视频片段，引用角标由 showCite=%s 决定', async (showCite) => {
    const { userInput } = await run({
      quoteQA,
      quoteSettings: { replyLanguage: '中文', showCite }
    });
    expect(userInput).toContain('[00:02 - 00:08]');
    expect(userInput).toContain('id（视频，使用 <video> · demo.mp4）');
    expect(userInput.includes('(CITE)')).toBe(showCite);
    expect(userInput).toMatch(/demo\.mp4）\s*<\/system-reminder>\s*question$/);
  });

  it('旧模板在问题前保留媒体规则和角标要求', async () => {
    const { userInput } = await run({ quoteQA });
    expect(userInput).toContain('[00:02 - 00:08]');
    expect(userInput).toMatch(/Question: [\s\S]*\[id\]\(CITE\)[\s\S]*demo\.mp4）\s*question$/);
  });
});

describe('dataset citation synonym compatibility', () => {
  it('renders each map once, including missing and empty maps', async () => {
    expect((await run()).userInput).toBe('alias {"alias":"standard"} Question: question');
    expect((await run({ quoteQA: [{ ...item, synonymMappings: undefined }] })).userInput).toContain(
      'alias {}'
    );
    expect((await run({ quoteQA: [{ ...item, synonymMappings: {} }] })).userInput).toContain(
      'alias {}'
    );
  });
  it('已保存的问答模板直接使用原文渲染', async () => {
    const result = await run({
      quoteQA: [{ ...item, a: 'answer' }],
      quoteTemplate: '<Question>\n{{q}}\n</Question>\n<Answer>\n{{a}}\n</Answer>',
      datasetQuotePrompt: '<QA>\n{{quote}}\n</QA>',
      aiChatQuoteRole: 'system'
    });
    expect(result).toEqual({
      userInput: 'question',
      systemPrompt: '<QA>\n<Question>\nalias\n</Question>\n<Answer>\nanswer\n</Answer>\n</QA>'
    });
  });
  it('keeps custom legacy templates unchanged', async () => {
    expect((await run({ quoteTemplate: '{{q}}' })).userInput).toBe('alias Question: question');
  });
  it('uses filterSearchResultsByMaxChars fallback to keep the first item when over budget', async () => {
    expect(
      (await run({ model: { config: { quoteMaxToken: 1 } } as LLMModelDataType })).userInput
    ).toBe('alias {"alias":"standard"} Question: question');
  });
  it('truncates subsequent items once cumulative q+a tokens exceed quoteMaxToken', async () => {
    const longItem = { ...item, q: 'a'.repeat(600) };
    expect(
      (
        await run({
          quoteQA: [longItem, item],
          quoteTemplate: '{{q}}',
          model: { config: { quoteMaxToken: 100 } } as LLMModelDataType
        })
      ).userInput
    ).toBe(`${'a'.repeat(600)} Question: question`);
  });
  it('does not recursively expand placeholders within retrieved content or mappings', async () => {
    const result = await run({
      quoteQA: [{ ...item, q: '{{question}}', synonymMappings: { '{{q}}': '{{question}}' } }]
    });
    expect(result.userInput).toBe('{{question}} {"{{q}}":"{{question}}"} Question: question');
  });
  it('renders mappings in the system role without duplicating them into the user question', async () => {
    const result = await run({ aiChatQuoteRole: 'system', datasetQuotePrompt: '{{quote}}' });
    expect(result.systemPrompt).toBe('alias {"alias":"standard"}');
    expect(result.userInput).toBe('question');
  });
  it('omits standard template mapping fields when enabled but a chunk has no reliable mapping', async () => {
    const quoteQA = [{ ...item, synonymMappings: undefined }];
    const jsonTemplate = '{\n  "q": "{{q}}",\n  "synonymMappings": {{synonymMappings}}\n}';
    const xmlTemplate =
      '<Question>\n{{q}}\n</Question>\n<SynonymMappings>\n{{synonymMappings}}\n</SynonymMappings>';
    expect(
      (await run({ quoteQA, quoteTemplate: jsonTemplate, datasetQuotePrompt: '{{quote}}' }))
        .userInput
    ).toBe('{\n  "q": "alias"\n}');
    expect(
      (await run({ quoteQA, quoteTemplate: xmlTemplate, datasetQuotePrompt: '{{quote}}' }))
        .userInput
    ).toBe('<Question>\nalias\n</Question>');
  });

  it('defaults quote role to user in template and runtime fallback so system prompt stays cacheable', async () => {
    expect(AiChatQuoteRole.value).toBe('user');

    const result = await getDatasetCiteData({
      quoteQA: [item],
      model: { config: { quoteMaxToken: 1000 } } as LLMModelDataType,
      quoteTemplate: '{{q}}',
      userChatInput: 'question',
      useDatasetQuote: true
    });
    expect(result.systemPrompt).toBe('');
    expect(result.userInput).toContain('alias');
    expect(result.userInput).toContain('question');

    // 非法或空字符串角色同样按统一契约回退默认 user，避免运行时与编辑器行为分叉。
    const emptyRoleResult = await getDatasetCiteData({
      quoteQA: [item],
      model: { config: { quoteMaxToken: 1000 } } as LLMModelDataType,
      quoteTemplate: '{{q}}',
      aiChatQuoteRole: '' as any,
      userChatInput: 'question',
      useDatasetQuote: true
    });
    expect(emptyRoleResult.systemPrompt).toBe('');
    expect(emptyRoleResult.userInput).toContain('alias');
  });

  it.each(['user', 'system'] as const)(
    '旧节点 %s 的 null 提示词沿用角色默认模板',
    async (aiChatQuoteRole) => {
      expect(await run({ aiChatQuoteRole, datasetQuotePrompt: null })).toEqual(
        await run({ aiChatQuoteRole, datasetQuotePrompt: undefined })
      );
    }
  );

  it('omits built-in default user template when both question and quote are empty, while preserving custom prompts', async () => {
    const emptyDefault = await run({
      quoteQA: [],
      datasetQuotePrompt: '',
      userChatInput: ''
    });
    expect(emptyDefault.userInput).toBe('');

    const quoteOnly = await run({
      quoteQA: [item],
      datasetQuotePrompt: '{{quote}}',
      userChatInput: ''
    });
    expect(quoteOnly.userInput).toContain('alias');

    const systemEmptyQuestion = await run({
      quoteQA: [item],
      aiChatQuoteRole: 'system',
      datasetQuotePrompt: '{{quote}}',
      userChatInput: ''
    });
    expect(systemEmptyQuestion.userInput).toBe('');

    const customExpandedVar = await run({
      quoteQA: [],
      datasetQuotePrompt: '请总结：来自工作流变量的正文\n{{quote}}',
      userChatInput: ''
    });
    expect(customExpandedVar.userInput).toBe('请总结：来自工作流变量的正文\n');
  });

  it('assembles media time range + title into LLM quote text and injects <video>/<audio> embed prompt', async () => {
    const videoItem: SearchDataResponseItemType = {
      ...item,
      id: '69de327d95bc2b42600f8015',
      collectionType: DatasetCollectionTypeEnum.video,
      sourceName: 'demo.mp4',
      q: '这里演示了新建知识库流程',
      metadata: {
        startSeconds: 65,
        endSeconds: 125,
        title: '新建知识库'
      },
      synonymMappings: undefined
    };

    const result = await getDatasetCiteData({
      quoteQA: [videoItem],
      model: { config: { quoteMaxToken: 2000 } } as LLMModelDataType,
      quoteTemplate: '{{q}}',
      aiChatQuoteRole: 'user',
      userChatInput: '怎么新建知识库',
      useDatasetQuote: true
    });

    expect(result.userInput).toContain('[01:05 - 02:05] 新建知识库\n这里演示了新建知识库流程');
    expect(result.userInput).toContain('<video data-cite-ids="67e517e74767063e882d6861"></video>');
    expect(result.userInput).toContain('<audio data-cite-ids="67e517e74767063e882d6863"></audio>');
    expect(result.userInput).toContain('69de327d95bc2b42600f8015（视频，使用 <video> · demo.mp4）');
    expect(result.userInput).not.toContain('```media-cite');
  });
});

describe('固定引用提示词', () => {
  it('默认配置与旧版标准 User 模板生成相同的模型消息', async () => {
    const defaults = { quoteTemplate: '', datasetQuotePrompt: '' };
    expect(await run({ quoteSettings: AiChatQuoteSettings.defaultValue })).toEqual(
      await run(defaults)
    );
  });

  it.each(['中文', '英文', '葡萄牙语（巴西）', 'en'])(
    '按原文插入回复语言 %s',
    async (replyLanguage) => {
      const { userInput } = await run({ quoteSettings: { replyLanguage, showCite: true } });
      expect(userInput).toContain(`- 使用${replyLanguage}回答。`);
    }
  );

  it('补充规则保留字面量，旧提示词仍展开工作流变量', async () => {
    const node = createNode('ai', FlowNodeTypeEnum.chatNode);
    const additionalRules = '{{topic}} {{quote}} {{question}}';
    node.inputs = [
      {
        ...AiChatQuoteSettings,
        value: { replyLanguage: '繁体中文', showCite: false, additionalRules }
      },
      { ...AiChatQuotePrompt, value: additionalRules }
    ];
    const params = getWorkflowNodeRunParams({
      node,
      runtimeNodesMap: new Map(),
      variableState: createTestVariableContext({ topic: '主题' })
    });
    expect(params.quotePrompt).toBe('主题 {{quote}} {{question}}');
    const { userInput, systemPrompt } = await run({ quoteSettings: params.aiChatQuoteSettings });
    expect(systemPrompt).toBe('');
    expect(userInput).toContain(
      '- 使用繁体中文回答。\n\n## 补充规则\n' + additionalRules + '\n\n<Cites>'
    );
    expect(userInput).toContain('"content": "alias');
    expect(userInput).toContain('</system-reminder>\n\nquestion');
    expect(userInput).not.toContain('(CITE)');
  });

  it('未接入知识库或纯附件请求不插入规则', async () => {
    const quoteSettings = { ...AiChatQuoteSettings.defaultValue, additionalRules: '只列要点' };
    expect(await run({ quoteSettings, useDatasetQuote: false })).toEqual({
      userInput: 'question',
      systemPrompt: ''
    });
    expect(await run({ quoteSettings, quoteQA: [], userChatInput: '' })).toEqual({
      userInput: '',
      systemPrompt: ''
    });
  });
});
