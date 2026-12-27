export const SERVICE_UNIT_TEST_INCLUDES = [
  'test/**/*.unit.test.ts',
  'test/worker/**/*.test.ts',
  'test/thirdProvider/**/*.test.ts',
  'test/env.test.ts',
  'test/env.util.test.ts',
  'test/support/outLink/**/*.test.ts',
  'test/common/api/**/*.test.ts',
  'test/common/langfuse/**/*.test.ts',
  'test/common/parentFolder/**/*.test.ts',
  'test/common/response/**/*.test.ts',
  'test/common/security/**/*.test.ts',
  'test/common/string/**/*.test.ts',
  'test/common/file/**/*.test.ts',
  'test/core/ai/llm/**/*.test.ts',
  'test/core/workflow/**/*.test.ts'
];

export const SERVICE_UNIT_TEST_DB_EXCEPTIONS = [
  'test/worker/function.test.ts',
  'test/worker/function.production.test.ts',
  'test/common/file/image/controller.test.ts',
  'test/common/file/read/utils.test.ts',
  'test/support/outLink/tools.test.ts',
  'test/core/ai/llm/agentLoop/**/*.test.ts',
  'test/core/ai/llm/request/createLLMResponse.test.ts',
  'test/core/ai/llm/request/createLLMResponse.contract.test.ts',
  'test/core/workflow/dispatch/**/*.test.ts',
  'test/core/workflow/memo/service.test.ts',
  'test/core/workflow/resource/service.test.ts'
];
