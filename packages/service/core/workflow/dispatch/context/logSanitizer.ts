import type { ChatHistoryItemResType } from '@fastgpt/global/core/chat/type';
import { childrenResponseFields } from '@fastgpt/global/core/chat/utils/mergeNode';
import {
  InputConfigInputTypeEnum,
  type InputConfigType
} from '@fastgpt/global/core/workflow/type/io';

/** 直接标记的密码字段没有最短长度限制，首尾按 Unicode 码点计算。 */
export const maskSecretValue = (value: unknown) => {
  const chars = typeof value === 'string' ? Array.from(value) : [];
  return chars.length >= 5 ? chars[0] + '***' + chars.at(-1) : '***';
};

const authPattern = /\b(?:Bearer|Basic)[ \t]+[a-z0-9._~+\/-]+=*/gi;

/** 每个根工作流独立持有，子流程与变量快照共享，禁止序列化明文集合。 */
export class RuntimeSecretRegistry {
  #values = new Set<string>();
  #ordered?: string[];

  register(value: unknown) {
    const pending = [value];
    const seen = new WeakSet<object>();
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === 'string') {
        if (Array.from(item).length >= 4 && !this.#values.has(item)) {
          this.#values.add(item);
          this.#ordered = undefined;
        }
      } else if (item && typeof item === 'object' && !seen.has(item)) {
        seen.add(item);
        for (const child of Object.values(item)) pending.push(child);
      }
    }
  }

  /** 认证头还可能被上游单独回显 token。 */
  registerHeaders(headers: Record<string, string>) {
    for (const value of Object.values(headers)) {
      this.register(value.replace(/^(?:Bearer|Basic)[ \t]+/i, ''));
    }
  }

  registerToolSecrets(values: Record<string, unknown>, inputs?: InputConfigType[]) {
    for (const [key, value] of Object.entries(values)) {
      const input = inputs?.find((item) => item.key === key);
      if (
        input?.inputType !== InputConfigInputTypeEnum.secret &&
        typeof value === 'string' &&
        /^https?:\/\//i.test(value)
      )
        continue;
      this.register(value);
    }
  }

  sanitizeText(text: string) {
    let result = text.replace(authPattern, '***');
    this.#ordered ??= [...this.#values].sort((a, b) => Array.from(b).length - Array.from(a).length);
    for (const secret of this.#ordered) {
      result = result.replaceAll(secret, () => maskSecretValue(secret));
    }
    return result;
  }
}

const metadata = new Set([
  'id',
  'nodeId',
  'parentId',
  'moduleType',
  'mergeSignId',
  'toolId',
  'llmRequestIds',
  'compressTextAgent',
  'quoteList',
  'modelId',
  'model',
  'finishReason',
  'agentPlanStatus',
  'searchMode',
  'embeddingModel',
  'rerankModel',
  'extensionModel'
]);
const childKeys = new Set<string>(childrenResponseFields);
const maxDepth = 64;

/** 仅在节点层保留结构字段，业务载荷中同名的 id 等仍按普通文本处理。 */
export const sanitizeNodeResponse = (
  response: ChatHistoryItemResType,
  registry: RuntimeSecretRegistry
): ChatHistoryItemResType => {
  const path = new WeakSet<object>();
  const sanitize = (value: unknown, depth = 0): unknown => {
    if (typeof value === 'string') return registry.sanitizeText(value);
    if (!value || typeof value !== 'object' || value instanceof Date) return value;
    if (depth >= maxDepth || path.has(value)) return undefined;
    path.add(value);
    try {
      if (Array.isArray(value)) return value.map((child) => sanitize(child, depth + 1));
      const entries = new Map<string, unknown>();
      for (const [key, child] of Object.entries(value)) {
        const name = registry.sanitizeText(key);
        // 动态键掩码冲突时舍弃歧义项，保留同名的普通字段。
        if (name !== key && Object.hasOwn(value, name)) continue;
        entries.set(name, entries.has(name) ? undefined : sanitize(child, depth + 1));
      }
      return Object.fromEntries(entries);
    } finally {
      path.delete(value);
    }
  };

  const copy = { ...response };
  for (const [key, value] of Object.entries(response)) {
    if (metadata.has(key) || childKeys.has(key)) continue;
    // 历史预览的字段名和角色受写入契约约束，只有正文可能回显凭据。
    if (key === 'historyPreview' && response.historyPreview) {
      copy.historyPreview = response.historyPreview.map(({ obj, value }) => ({
        obj,
        value: registry.sanitizeText(value)
      }));
      continue;
    }
    Object.assign(copy, { [key]: sanitize(value) });
  }
  for (const field of childrenResponseFields) {
    const children = response[field];
    if (children?.length)
      copy[field] = children.map((child) => sanitizeNodeResponse(child, registry));
  }
  return copy;
};
