import { vi } from 'vitest';

/**
 * Mock response functions for testing
 * 在测试中 mock HTTP 响应处理函数
 */
vi.mock('@fastgpt/service/common/response', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@fastgpt/service/common/response')>();
  return {
    ...actual,
    jsonRes: vi.fn(),
    sseErrRes: vi.fn(),
    responseWrite: vi.fn(),
    responseWriteController: vi.fn(),
    responseWriteNodeStatus: vi.fn(),
    processError: vi.fn(actual.processError)
  };
});
