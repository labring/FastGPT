import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelScopeEnum, ModelTypeEnum } from '@fastgpt/global/core/ai/constants';
import type { LLMModelDataType } from '@fastgpt/global/core/ai/model/schema';
import { getLogger, LogCategories } from '@fastgpt/service/common/logger';

const { createLLMResponseMock } = vi.hoisted(() => ({
  createLLMResponseMock: vi.fn()
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: createLLMResponseMock
}));

import { createQuestionGuide } from '@fastgpt/service/core/ai/functions/createQuestionGuide';

describe('createQuestionGuide', () => {
  const buildModel = (overrides: Partial<LLMModelDataType['config']> = {}): LLMModelDataType => ({
    modelId: '507f1f77bcf86cd799439013',
    provider: 'openai',
    model: overrides.reasoning ? 'deepseek-r1' : 'gpt-4o',
    name: overrides.reasoning ? 'DeepSeek R1' : 'GPT-4o',
    type: ModelTypeEnum.llm,
    scope: ModelScopeEnum.system,
    isActive: true,
    config: {
      maxContext: 128000,
      maxResponse: 4096,
      quoteMaxToken: 30000,
      ...overrides
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    createLLMResponseMock.mockResolvedValue({
      answerText: '["问题 1","问题 2","问题 3"]',
      usage: {
        inputTokens: 10,
        outputTokens: 5
      }
    });
  });

  it.each([
    {
      name: 'keeps escaped quotes in valid JSON',
      answerText: '["What does \\"top-k\\" mean?", "How to set top-k"]',
      result: ['What does "top-k" mean?', 'How to set top-k']
    },
    {
      name: 'keeps backslashes and inner spaces in valid JSON',
      answerText: '["C:\\\\Users  path", "Windows  path  separators"]',
      result: ['C:\\Users  path', 'Windows  path  separators']
    },
    {
      name: 'keeps double spaces in valid JSON5',
      answerText: "['Windows  path',]",
      result: ['Windows  path']
    },
    {
      name: 'still parses an array whose quotes are escaped as a whole',
      answerText: '[\\"问题 1\\", \\"问题 2\\"]',
      result: ['问题 1', '问题 2']
    }
  ])('$name', async ({ answerText, result }) => {
    createLLMResponseMock.mockResolvedValue({
      answerText,
      usage: { inputTokens: 10, outputTokens: 5 }
    });

    const res = await createQuestionGuide({
      messages: [],
      model: buildModel(),
      teamId: 'team_1'
    });

    expect(res.result).toEqual(result);
  });

  it.each([
    {
      name: 'omits raw model output from warning log when JSON array is missing',
      answerText: '隐私对话内容 secret_user@example.com',
      expectedMsg: 'Question guide response missing JSON array',
      expectedMeta: { stage: 'missing_array' }
    },
    {
      name: 'omits raw model output from warning log when JSON parsing fails',
      answerText: '["隐私对话内容 secret_user@example.com]',
      expectedMsg: 'Failed to parse question guide JSON',
      expectedMeta: { stage: 'parse_json', error: expect.any(Error) }
    }
  ])('$name', async ({ answerText, expectedMsg, expectedMeta }) => {
    const warnSpy = vi.spyOn(getLogger(LogCategories.MODULE.AI.FUNCTIONS), 'warn');
    try {
      createLLMResponseMock.mockResolvedValue({
        answerText,
        usage: { inputTokens: 10, outputTokens: 5 }
      });

      const res = await createQuestionGuide({
        messages: [],
        model: buildModel(),
        teamId: 'team_1'
      });

      expect(res.result).toEqual([]);
      expect(warnSpy).toHaveBeenCalledWith(expectedMsg, expectedMeta);
      const loggedArgs: unknown[] = warnSpy.mock.calls[0] ?? [];
      expect(loggedArgs[1]).not.toHaveProperty('raw');
      expect(loggedArgs[1]).not.toHaveProperty('answer');
      expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('secret_user@example.com');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('uses the lowest supported reasoning effort for reasoning models', async () => {
    const disableableModel = buildModel({
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['none', 'high']
    });

    await createQuestionGuide({
      messages: [],
      model: disableableModel,
      teamId: 'team_1'
    });

    expect(createLLMResponseMock.mock.calls[0][0].body).toMatchObject({
      reasoning_effort: 'none'
    });
    expect(createLLMResponseMock.mock.calls[0][0].body.model).toBe(disableableModel);

    const minLevelModel = buildModel({
      reasoning: true,
      reasoningEffort: true,
      reasoningEffortList: ['minimal', 'low', 'medium', 'high']
    });

    await createQuestionGuide({
      messages: [],
      model: minLevelModel,
      teamId: 'team_1'
    });

    expect(createLLMResponseMock.mock.calls[1][0].body).toMatchObject({
      reasoning_effort: 'minimal'
    });
  });

  it('does not set reasoning effort when reasoning or reasoningEffort is unsupported', async () => {
    for (const model of [
      buildModel({ reasoning: false }),
      buildModel({ reasoning: true, reasoningEffort: false })
    ]) {
      createLLMResponseMock.mockClear();
      await createQuestionGuide({
        messages: [],
        model,
        teamId: 'team_1'
      });

      expect(createLLMResponseMock.mock.calls[0][0].body).not.toHaveProperty('reasoning_effort');
      expect(createLLMResponseMock.mock.calls[0][0].body.model).toBe(model);
    }
  });
});
