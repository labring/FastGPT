import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@fastgpt/service/common/response');

const mocks = vi.hoisted(() => ({
  authCert: vi.fn(),
  getAuthorizedModelIds: vi.fn(),
  getDefaultModelData: vi.fn(),
  createLLMResponse: vi.fn(),
  formatModelChars2Points: vi.fn(),
  submitNewUsage: vi.fn(),
  loggerWarn: vi.fn(),
  loggerError: vi.fn()
}));

vi.mock('@/service/middleware/entry', () => ({
  NextAPI: (handler: unknown) => handler
}));

vi.mock('@fastgpt/service/support/permission/auth/common', () => ({
  authCert: mocks.authCert
}));

vi.mock('@fastgpt/service/support/permission/model/auth', () => ({
  getAuthorizedModelIds: mocks.getAuthorizedModelIds
}));

vi.mock('@fastgpt/service/core/ai/model/catalog/service', () => ({
  getTeamModelHandle: async () => ({
    getDefaultModelData: mocks.getDefaultModelData
  })
}));

vi.mock('@fastgpt/service/core/ai/llm/request', () => ({
  createLLMResponse: mocks.createLLMResponse
}));

vi.mock('@fastgpt/service/support/wallet/usage/utils', () => ({
  formatModelChars2Points: mocks.formatModelChars2Points
}));

vi.mock('@fastgpt/service/support/wallet/usage/submit', () => ({
  submitNewUsage: mocks.submitNewUsage
}));

vi.mock('@fastgpt/service/common/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@fastgpt/service/common/logger')>()),
  getLogger: () => ({
    info: vi.fn(),
    warn: mocks.loggerWarn,
    error: mocks.loggerError
  })
}));

import handler from '@/pages/api/core/app/scheduledTask/generateCron';

const call = () =>
  handler({ body: { prompt: '每天上午 9 点执行' }, headers: {}, query: {} } as any, {} as any);

describe('generate cron usage accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authCert.mockResolvedValue({ teamId: 'team-1', tmbId: 'member-1', isRoot: false });
    mocks.getAuthorizedModelIds.mockResolvedValue([]);
    mocks.getDefaultModelData.mockReturnValue({ modelId: 'model-1', model: 'gpt-4o' });
    mocks.formatModelChars2Points.mockReturnValue({
      totalPoints: 12,
      modelName: 'gpt-4o',
      modelId: 'model-1'
    });
    mocks.createLLMResponse.mockResolvedValue({
      answerText: '0 9 * * *',
      usage: { inputTokens: 10, outputTokens: 20 }
    });
    // clearAllMocks 只清调用记录，实现需要显式复位（否则上一条用例的 reject 会残留）。
    mocks.submitNewUsage.mockReset();
    mocks.submitNewUsage.mockResolvedValue(undefined);
  });

  it('bills the call once and returns the parsed expression', async () => {
    await expect(call()).resolves.toEqual({ cron: '0 9 * * *' });
    expect(mocks.submitNewUsage).toHaveBeenCalledTimes(1);
  });

  it('bills the call even when the expression cannot be parsed', async () => {
    mocks.createLLMResponse.mockResolvedValue({
      answerText: '每天上午九点',
      usage: { inputTokens: 10, outputTokens: 20 }
    });
    await expect(call()).rejects.toThrow();
    expect(mocks.submitNewUsage).toHaveBeenCalledTimes(1);
  });

  it('propagates a usage registration failure instead of returning success', async () => {
    mocks.submitNewUsage.mockRejectedValue(new Error('usage register failed'));
    await expect(call()).rejects.toThrow('usage register failed');
    expect(mocks.submitNewUsage).toHaveBeenCalledTimes(1);
  });

  it('never logs the raw model output', async () => {
    mocks.createLLMResponse.mockResolvedValue({
      answerText: '每天上午九点',
      usage: { inputTokens: 10, outputTokens: 20 }
    });
    await expect(call()).rejects.toThrow();
    expect(mocks.loggerWarn).toHaveBeenCalledWith(
      'AI cron generation returned an unparseable expression',
      expect.not.objectContaining({ output: expect.anything() })
    );
  });
});
