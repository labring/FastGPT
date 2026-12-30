import { createNextHttpContext } from '@test/utils/httpFixture';
import { UserError } from '@fastgpt/global/common/error/utils';
import { ApiRequestInputParseError } from '@fastgpt/service/common/zod/requestParseError';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/response');

const mocks = vi.hoisted(() => ({
  authApp: vi.fn(),
  authSkill: vi.fn(),
  submit: vi.fn(),
  authCert: vi.fn(),
  assertAuthModels: vi.fn(),
  getLLMModelData: vi.fn(),
  createLLMResponse: vi.fn(),
  formatModelChars2Points: vi.fn(),
  loggerInfo: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  assertAuthModels: mocks.assertAuthModels
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mocks.createLLMResponse
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getSystemModelHandle: async () => ({ getModelData: mocks.getLLMModelData }),
  getTeamModelHandle: async () => ({ getModelData: mocks.getLLMModelData })
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => ({
    info: mocks.loggerInfo,
    error: mocks.loggerError
  })
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: mocks.formatModelChars2Points
}));

vi.mock('@fastgpt/service/support/wallet/usage/submit', () => ({
  submitNewUsage: mocks.submit
}));

vi.mock('@fastgpt/service/support/permission/app/auth', () => ({ authApp: mocks.authApp }));
vi.mock('@fastgpt/service/support/permission/skill/auth', () => ({ authSkill: mocks.authSkill }));
import handler from '@/pages/api/core/ai/optimizePrompt';
import optimizeCode from '@/pages/api/core/workflow/optimizeCode';

describe('editor usage and optimizePrompt SSE error handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authCert.mockResolvedValue({ teamId: 'team-1', tmbId: 'member-1', isRoot: false });
    mocks.getLLMModelData.mockReturnValue({
      modelId: '68ad85a7463006c963799a05',
      model: 'gpt-4o'
    });
    mocks.formatModelChars2Points.mockReturnValue({
      totalPoints: 0,
      modelName: 'gpt-4o',
      modelId: '68ad85a7463006c963799a05'
    });
    mocks.assertAuthModels.mockResolvedValue({
      handle: { getModelData: mocks.getLLMModelData },
      models: [{ modelId: '68ad85a7463006c963799a05', model: 'gpt-4o' }]
    });
  });

  it.each([
    ['skill', 'promptOptimization', 'optimize_prompt', handler],
    ['agentV2', 'promptOptimization', 'optimize_prompt', handler],
    ['workflow', 'promptOptimization', 'optimize_prompt', handler],
    ['workflow', 'codeCopilot', 'code_copilot', optimizeCode]
  ] as const)(
    'attributes %s editor usage with per-call charges (%s)',
    async (editor, usageScene, source, route) => {
      const id = '68ad85a7463006c963799a06';
      const target = editor === 'skill' ? { skillId: id } : { appId: id };
      mocks.authApp.mockResolvedValue({
        app: { _id: id, type: editor === 'agentV2' ? 'chatAgent' : 'advanced' }
      });
      mocks.authSkill.mockResolvedValue({ skill: { _id: id } });
      mocks.formatModelChars2Points.mockReturnValueOnce({ totalPoints: 7 });
      mocks.createLLMResponse.mockResolvedValue({
        usage: {
          inputTokens: 0,
          outputTokens: 2,
          calls: [
            { inputTokens: 0, outputTokens: 1 },
            { inputTokens: 0, outputTokens: 1 }
          ]
        }
      });
      const { req, res } = createNextHttpContext({
        body: { ...target, optimizerInput: 'test', modelId: '68ad85a7463006c963799a05' }
      });
      await route(req, res);
      expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ...target,
          usageCategory: 'buildAssist',
          usageScene,
          source,
          relatedObjectType: editor === 'skill' ? 'skill' : 'app',
          relatedObjectId: id,
          sourceChannel: 'internal',
          totalPoints: 7,
          list: [
            expect.objectContaining({ amount: 0, outputTokens: 1 }),
            expect.objectContaining({ amount: 7, outputTokens: 1 })
          ]
        })
      );
    }
  );
  it('treats a missing original prompt as an empty string', async () => {
    mocks.createLLMResponse.mockResolvedValue({
      usage: { inputTokens: 1, outputTokens: 1 }
    });
    const res = {
      setHeader: vi.fn(),
      write: vi.fn(),
      end: vi.fn()
    };

    await handler(
      {
        body: {
          optimizerInput: 'Create a customer support prompt',
          modelId: '68ad85a7463006c963799a05'
        }
      } as any,
      res as any
    );

    expect(mocks.createLLMResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          messages: expect.arrayContaining([
            expect.objectContaining({
              role: 'user',
              content: expect.stringContaining('<OriginalPrompt>\n\n</OriginalPrompt>')
            })
          ])
        })
      })
    );
    expect(mocks.assertAuthModels).toHaveBeenCalledWith({
      actor: { teamId: 'team-1', tmbId: 'member-1', isRoot: false },
      modelIds: ['68ad85a7463006c963799a05'],
      type: 'llm'
    });
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  it('logs a UserError once at info level and ends the SSE response once', async () => {
    mocks.createLLMResponse.mockRejectedValue(new UserError('Invalid optimizer input'));
    const chunks: string[] = [];
    const res = {
      closed: false,
      setHeader: vi.fn(),
      write: vi.fn((chunk: string) => {
        chunks.push(chunk);
        return true;
      }),
      end: vi.fn()
    };

    await handler(
      {
        body: {
          originalPrompt: 'Original prompt',
          optimizerInput: 'Improve it',
          modelId: '68ad85a7463006c963799a05'
        }
      } as any,
      res as any
    );

    expect(mocks.loggerInfo).toHaveBeenCalledTimes(1);
    expect(mocks.loggerInfo).toHaveBeenCalledWith('Request error', {
      url: undefined,
      message: 'Invalid optimizer input'
    });
    expect(mocks.loggerError).not.toHaveBeenCalled();
    expect(res.write).toHaveBeenCalledTimes(2);
    expect(res.end).toHaveBeenCalledTimes(1);

    const output = chunks.join('');
    expect(output.match(/event: error/g)).toHaveLength(1);
    expect(output.match(/data:/g)).toHaveLength(1);
    expect(output).toContain('Invalid optimizer input');
    expect(output).not.toContain('errorType');
  });

  it('lets NextAPI handle request validation errors before starting SSE', async () => {
    const res = {
      setHeader: vi.fn(),
      write: vi.fn(),
      end: vi.fn()
    };

    await expect(
      handler(
        {
          body: {
            originalPrompt: 'Original prompt',
            optimizerInput: 'Improve it',
            model: 'gpt-4o'
          }
        } as any,
        res as any
      )
    ).rejects.toBeInstanceOf(ApiRequestInputParseError);

    expect(mocks.authCert).not.toHaveBeenCalled();
    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it('calls assertAuthModels and handles unauthorized model error gracefully in SSE', async () => {
    mocks.assertAuthModels.mockRejectedValueOnce(new UserError('unAuthModel'));
    const chunks: string[] = [];
    const res = {
      setHeader: vi.fn(),
      write: vi.fn((chunk: string) => chunks.push(chunk)),
      end: vi.fn()
    };

    await handler(
      {
        body: {
          originalPrompt: 'Original prompt',
          optimizerInput: 'Improve it',
          modelId: '68ad85a7463006c963799a05'
        }
      } as any,
      res as any
    );

    expect(mocks.assertAuthModels).toHaveBeenCalledWith({
      actor: { teamId: 'team-1', tmbId: 'member-1', isRoot: false },
      modelIds: ['68ad85a7463006c963799a05'],
      type: 'llm'
    });
    expect(mocks.getLLMModelData).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
    const output = chunks.join('');
    expect(output).toContain('event: error');
  });
});
