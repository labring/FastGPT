import OpenAI from '@fastgpt/global/core/ai';
import type { getAIApi } from '@fastgpt/service/core/ai/config';

// 本地 HTTP 模拟的是实例级模型服务，使用真实 SDK，避免把回环地址作为团队账号传入。
export const createLocalAIClient = (baseUrl: string): ReturnType<typeof getAIApi> => ({
  ai: new OpenAI({ baseURL: baseUrl, apiKey: 'local-test', timeout: 5000, maxRetries: 0 }),
  requestMeta: { baseUrl, usedUserOpenAIKey: false }
});
