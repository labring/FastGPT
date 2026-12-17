import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Encoding } from '@goliapkg/tiktoken-wasm';
import { getWorkerLogger } from '../utils/logger';
import { createTokenCounter, GPT_TOKENIZER_ENCODING } from './format';
import type {
  CountGptMessagesTokensWorkerPayload,
  CountGptMessagesTokensWorkerResult
} from './protocol';

type TokenEncoding = Pick<Encoding, 'count' | 'prepare'>;

/** 从 worker 旁的运行时依赖加载词表。Node 不支持该包默认的 fetch(file:) 路径。 */
const loadEncoding = (): TokenEncoding => {
  const workerRequire = createRequire(__filename);
  const wasm: typeof import('@goliapkg/tiktoken-wasm') = workerRequire('@goliapkg/tiktoken-wasm');
  const wasmPath = workerRequire.resolve('@goliapkg/tiktoken-wasm/tiktoken_wasm_bg.wasm');
  wasm.initSync({ module: readFileSync(wasmPath) });
  return wasm.getEncoding(GPT_TOKENIZER_ENCODING);
};

/** 每次派发单独累计实际参与编码的字节，不含媒体原始数据和固定的 role 开销。 */
const countTask = (
  {
    messages = [],
    messageGroups,
    prompts,
    tools,
    functionCall
  }: CountGptMessagesTokensWorkerPayload,
  engine: CountGptMessagesTokensWorkerResult['engine'],
  countText: (text: string) => number
): CountGptMessagesTokensWorkerResult => {
  let inputBytes = 0;
  const { countGptMessagesTokensInWorker, countPromptTokensInWorker } = createTokenCounter(
    (text) => {
      inputBytes += Buffer.byteLength(text);
      return countText(text);
    }
  );

  const tokens = (() => {
    if (messageGroups) {
      return messageGroups.map((group) => countGptMessagesTokensInWorker({ messages: group }));
    }
    if (prompts) return prompts.map((prompt) => countPromptTokensInWorker(prompt));
    return countGptMessagesTokensInWorker({ messages, tools, functionCall });
  })();

  return { tokens, inputBytes, engine };
};

/**
 * 每条线程预热一份 WASM 编码器，生命周期与线程一致。仅在加载或计数失败时加载旧 JS 词表，
 * 整批重算以免混用两套结果；该线程不再进入可能已损坏的 WASM，回收后新线程重新尝试。
 */
export const createTokenCountTask = (load = loadEncoding) => {
  let encoding: TokenEncoding | undefined;
  let useJs = false;
  const countWasm = (text: string) => {
    try {
      if (!encoding) {
        encoding = load();
        encoding.prepare();
      }
      return encoding.count(text);
    } catch (error) {
      useJs = true;
      // 底层异常可能包含输入内容，只上报固定的降级事件。
      getWorkerLogger().warn('Token worker switched to JS tokenizer', {
        eventName: 'worker.token.wasm_fallback'
      });
      throw error;
    }
  };

  return async (payload: CountGptMessagesTokensWorkerPayload) => {
    if (!useJs) {
      try {
        return countTask(payload, 'wasm', countWasm);
      } catch (error) {
        // 消息规整等业务错误仍按原链路抛出。
        if (!useJs) throw error;
      }
    }

    const { countJsTextTokens } = await import('./count');
    return countTask(payload, 'js', countJsTextTokens);
  };
};
