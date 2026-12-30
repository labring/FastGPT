import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import type { ChatCompletionTool } from '@fastgpt/global/core/ai/llm/type';
import { sandboxToolMap } from '@fastgpt/global/core/ai/sandbox/tools';
import { SANDBOX_GET_FILE_URL_TOOL_NAME } from '@fastgpt/global/core/ai/sandbox/tools/getFileUrl';
import { getTestInstanceConfig } from '@test/utils/instanceConfigSnapshot';
import { mockCreateLLMResponseQueue, text } from '../../llm/agentLoop/_mocks/llmQueue';
import { createTestSandboxPair } from './runtime/testFixtures';

const { createLLMResponseMock } = vi.hoisted(() => ({ createLLMResponseMock: vi.fn() }));
vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));
vi.mock('@fastgpt/service/core/ai/llm/utils', () => ({
  filterGPTMessageByMaxContext: vi.fn(async ({ messages }) => messages)
}));
vi.mock('@fastgpt/service/common/string/tiktoken/index', () => ({
  countGptMessagesTokens: vi.fn(async () => 100)
}));

import { runFastAgentLoop } from '@fastgpt/service/core/ai/llm/agentLoop/provider/fastAgent';

const model: LLMModelDataType = {
  modelId: '68ad85a7463006c963799a62',
  scope: ModelScopeEnum.system,
  type: ModelTypeEnum.llm,
  provider: 'openai',
  model: 'gpt-5',
  name: 'GPT-5',
  config: { maxContext: 128000, maxResponse: 4096, quoteMaxToken: 60000, functionCall: true }
};

describe('fastAgent sandbox tool gating by preview mode', () => {
  beforeEach(() => vi.clearAllMocks());

  it('prunes sandbox_get_file_url in disabled mode without mutating sandboxToolMap and annotates download mode', async () => {
    const config = getTestInstanceConfig();
    const prev = [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl];
    onTestFinished(() => {
      [config.site.publicUrl, config.subservice.agentSandbox.proxy.previewUrl] = prev;
    });
    const { sandboxClient } = createTestSandboxPair();
    const runWithUrl = async (previewUrl: string): Promise<ChatCompletionTool[]> => {
      config.site.publicUrl = 'https://app.example.com';
      config.subservice.agentSandbox.proxy.previewUrl = previewUrl;
      createLLMResponseMock.mockClear();
      mockCreateLLMResponseQueue(createLLMResponseMock, [text({ content: 'ok' })]);
      await runFastAgentLoop({
        input: { messages: [{ role: 'user', content: 'hi' }] },
        runtime: {
          teamId: 'team-1',
          llmParams: { model, stream: true },
          toolCatalog: { runtimeTools: [] },
          systemTools: { sandbox: { enabled: true, client: sandboxClient } },
          executeTool: vi.fn(async () => ({ response: '', assistantMessages: [], usages: [] }))
        }
      });
      return createLLMResponseMock.mock.calls[0][0].body.tools;
    };

    const disabledTools = await runWithUrl('');
    expect(disabledTools.map((t) => t.function.name)).not.toContain(SANDBOX_GET_FILE_URL_TOOL_NAME);
    expect(disabledTools).toHaveLength(Object.keys(sandboxToolMap).length - 1);
    expect(sandboxToolMap).toHaveProperty(SANDBOX_GET_FILE_URL_TOOL_NAME);

    const desc = (tools: ChatCompletionTool[]) =>
      tools.find((t) => t.function.name === SANDBOX_GET_FILE_URL_TOOL_NAME)?.function.description;
    const downloadTools = await runWithUrl('https://app.example.com/sandbox');
    expect(downloadTools).toHaveLength(Object.keys(sandboxToolMap).length);
    expect(desc(downloadTools)).toContain('附件下载链接');

    const previewTools = await runWithUrl('https://preview.example.com/sandbox');
    expect(previewTools).toHaveLength(Object.keys(sandboxToolMap).length);
    expect(desc(previewTools)).not.toContain('附件下载链接');
  });
});
