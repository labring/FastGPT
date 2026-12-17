import './mocks/common/log';
import { beforeEach, vi } from 'vitest';

vi.stubEnv('NODE_ENV', 'test');

process.env.AIPROXY_API_ENDPOINT ??= 'http://127.0.0.1:3000';
process.env.AIPROXY_API_TOKEN ??= 'test-aiproxy-token';
process.env.FILE_TOKEN_KEY ??= 'bfd697e7e798f75deaf2d31210bc93a2e41ad4eed9e7831071d77821b7b97cff';
process.env.AES256_SECRET_KEY ??= 'fastgpt_test_aes256_secret_key';
process.env.INVOKE_TOKEN_SECRET ??= 'fastgpt_test_invoke_token_secret_32';

const resetUnitGlobals = () => {
  global.agentUserTmbIds = new Set();
  global.feConfigs = {
    limit: { uploadFileMaxAmount: 1000, uploadFileMaxSize: 1000 },
    isPlus: false
  } as any;
  (
    globalThis as { systemConfigRuntimeState?: { frontendContext: Record<string, unknown> } }
  ).systemConfigRuntimeState = {
    frontendContext: {}
  };
};

resetUnitGlobals();

beforeEach(() => {
  resetUnitGlobals();
});
