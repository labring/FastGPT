import o200kTokenizer from 'gpt-tokenizer/encoding/o200k_base';
import { getWorkerLogger } from '../utils/logger';
import { createTokenCounter } from './format';

const noDisallowedSpecial = { disallowedSpecial: new Set<string>() };
let reportedFailure = false;

/** 仅在 text2Chunks 和计数 worker 降级时加载 JS 词表，特殊标识仍当作普通文本。 */
export const countJsTextTokens = (text: string) => {
  try {
    return o200kTokenizer.countTokens(text, noDisallowedSpecial);
  } catch {
    // 沿用旧兜底，避免计量和切分中断。每个 worker 仅告警一次，后续文本仍先尝试 JS 分词。
    if (!reportedFailure) {
      reportedFailure = true;
      getWorkerLogger().warn('JS tokenizer failed, using text length', {
        eventName: 'worker.token.js_fallback'
      });
    }
    return text.length;
  }
};

/** 文档切分保持历史 JS 计数和异常处理，避免改变既有索引的切分边界。 */
export const { countGptMessagesTokensInWorker, countPromptTokensInWorker } =
  createTokenCounter(countJsTextTokens);
