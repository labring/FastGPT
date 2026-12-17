import { describe, expect, it, vi } from 'vitest';
import o200kTokenizer from 'gpt-tokenizer/encoding/o200k_base';
import type {
  ChatCompletionMessageParam,
  ChatCompletionTool
} from '@fastgpt/global/core/ai/llm/type';
import { countGptMessagesTokensInWorker } from '@fastgpt/service/worker/countGptMessagesTokens/count';
import { createTokenCountTask } from '@fastgpt/service/worker/countGptMessagesTokens/task';
import { runWithWorkerLogger } from '@fastgpt/service/worker/utils/logger';

describe('countGptMessagesTokens worker', () => {
  it('按普通文本计数特殊标识，保持批次顺序并逐任务重置字节数', async () => {
    const run = createTokenCountTask();

    // o200k_base 的普通文本模式将特殊标识拆分为 7 个 token，保留文本中间的 BOM。
    expect(
      await run({ prompts: ['  你好  ', null, '<|endoftext|>', 'a\ufeffb', undefined] })
    ).toEqual({
      tokens: [1, 0, 7, 3, 0],
      inputBytes: Buffer.byteLength('你好<|endoftext|>a\ufeffb'),
      engine: 'wasm'
    });
    expect(await run({ prompts: ['hello'] })).toEqual({
      tokens: [1],
      inputBytes: 5,
      engine: 'wasm'
    });
  });

  it('仅统计规整后的正文、角色、历史思考、媒体占位符和工具文本', async () => {
    const run = createTokenCountTask();
    const user: ChatCompletionMessageParam = {
      role: 'user',
      content: [
        { type: 'text', text: '图片' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } }
      ]
    };
    const assistant: ChatCompletionMessageParam = {
      role: 'assistant',
      reasoning_content: '分析',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'search', arguments: '{}' } }
      ]
    };
    const tools: ChatCompletionTool[] = [{ type: 'function', function: { name: 'search' } }];
    const text = 'user\n图片[image:low]assistant\n分析search {}';

    expect(await run({ messageGroups: [[user], [], [assistant]] })).toEqual({
      tokens: [
        countGptMessagesTokensInWorker({ messages: [user] }),
        0,
        countGptMessagesTokensInWorker({ messages: [assistant] })
      ],
      inputBytes: Buffer.byteLength(text),
      engine: 'wasm'
    });
    const payload = { messages: [user, assistant], tools };
    expect(await run(payload)).toEqual({
      tokens: countGptMessagesTokensInWorker(payload),
      inputBytes: Buffer.byteLength(text + '[{type:function,function:{name:search}}]'),
      engine: 'wasm'
    });
  });

  it.each(['初始化', '批次中途'])('WASM %s失败后整批用 JS 重算，仅告警一次', async (stage) => {
    const count = vi
      .fn()
      .mockReturnValueOnce(99)
      .mockImplementation(() => {
        throw new Error('sensitive prompt');
      });
    const load = vi.fn(() => {
      if (stage === '初始化') throw new Error('private file path');
      return { prepare: vi.fn(), count };
    });
    const run = createTokenCountTask(load);
    const postMessage = vi.fn();
    const payload = { prompts: ['hello', '你好'] };

    await runWithWorkerLogger({ taskId: 't', parentPort: { postMessage } }, async () => {
      expect(await run(payload)).toEqual({ tokens: [1, 1], engine: 'js', inputBytes: 11 });
      expect(await run(payload)).toEqual({ tokens: [1, 1], engine: 'js', inputBytes: 11 });
    });

    expect(load).toHaveBeenCalledOnce();
    expect(count).toHaveBeenCalledTimes(stage === '初始化' ? 0 : 2);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({
      id: 't',
      type: 'log',
      data: {
        level: 'warn',
        message: 'Token worker switched to JS tokenizer',
        meta: { eventName: 'worker.token.wasm_fallback' }
      }
    });
  });

  it('JS 也失败时只对异常文本按旧规则兜底，后续文本继续分词', async () => {
    const run = createTokenCountTask(() => {
      throw new Error('missing WASM');
    });
    const fail = () => {
      throw new Error('sensitive prompt');
    };
    const count = vi
      .spyOn(o200kTokenizer, 'countTokens')
      .mockImplementationOnce(fail)
      .mockImplementationOnce(fail);
    const postMessage = vi.fn();
    try {
      const result = await runWithWorkerLogger({ taskId: 't', parentPort: { postMessage } }, () =>
        run({ prompts: ['hello', '你好', 'hello'] })
      );
      expect(result).toEqual({ tokens: [5, 2, 1], engine: 'js', inputBytes: 16 });
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(postMessage).toHaveBeenLastCalledWith({
        id: 't',
        type: 'log',
        data: {
          level: 'warn',
          message: 'JS tokenizer failed, using text length',
          meta: { eventName: 'worker.token.js_fallback' }
        }
      });
    } finally {
      count.mockRestore();
    }
  });
});
