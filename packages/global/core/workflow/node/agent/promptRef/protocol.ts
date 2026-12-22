/**
 * Agent 提示词引用 V2 协议原语（最底层，零业务依赖）。
 * - builtin.id 保持开放 string 以保证跨版本前向兼容；
 * - plugin.id 恒存纯净 pluginId（不含 systemTool- / commercial- 等历史前缀）。
 */
export type AgentPromptRef =
  | { type: 'builtin'; id: string }
  | { type: 'plugin'; source: 'system'; id: string }
  | { type: 'plugin'; source: 'commercial'; id: string }
  | { type: 'plugin'; source: 'team'; teamId: string; id: string }
  | { type: 'plugin'; source: 'debug'; tmbId: string; id: string }
  | { type: 'skill'; source: 'system' | 'team'; id: string }
  | { type: 'app'; source: 'team'; id: string };

const INVALID_REF_SEGMENT_RE = /[@{}\r\n]/;
const V2_REF_NAMESPACE_SET = new Set<AgentPromptRef['type']>(['builtin', 'plugin', 'skill', 'app']);

/** 判断原始键是否以 V2 协议保留命名空间（`builtin:`/`plugin:`/`skill:`/`app:`）开头，用于识别来源或格式非法的协议引用。 */
export const hasV2RefNamespacePrefix = (rawKey: string): boolean => {
  const trimmed = rawKey.trim();
  const firstColon = trimmed.indexOf(':');
  if (firstColon <= 0) return false;
  return V2_REF_NAMESPACE_SET.has(trimmed.slice(0, firstColon) as AgentPromptRef['type']);
};

const AGENT_PROMPT_REF_CANDIDATE_REGEXP = /\{\{@([^@{}\r\n]+)@\}\}/g;

/**
 * 逐条扫描标准 `{{@key@}}` 引用（跳过前导 `{` 以保留 JSON 三花括号闭合边界）。
 * 不使用字面量后行断言，避免低版本 Safari（iOS < 16.4）解析期报 SyntaxError。
 */
export const matchAgentPromptRefs = (
  text: string
): Array<{ raw: string; key: string; index: number }> => {
  if (!text) return [];
  const matches: Array<{ raw: string; key: string; index: number }> = [];
  for (const match of text.matchAll(AGENT_PROMPT_REF_CANDIDATE_REGEXP)) {
    const index = match.index ?? 0;
    if (index > 0 && text[index - 1] === '{') continue;
    matches.push({ raw: match[0], key: match[1], index });
  }
  return matches;
};

/** 按与 matchAgentPromptRefs 相同的边界规则替换标准引用占位符。 */
export const replaceAgentPromptRefs = (
  text: string,
  replacer: (raw: string, key: string) => string
): string => {
  if (!text) return text;
  return text.replace(
    AGENT_PROMPT_REF_CANDIDATE_REGEXP,
    (raw, innerKey: string, offset: number, source: string) =>
      offset > 0 && source[offset - 1] === '{' ? raw : replacer(raw, innerKey)
  );
};

/**
 * @deprecated 仅保留给尚未迁移的服务端调用方（如 pro）；新代码请使用 matchAgentPromptRefs / replaceAgentPromptRefs。
 * 通过动态 RegExp + try/catch 避免低版本 Safari（iOS < 16.4）解析或模块初始化失败。
 */
export const AGENT_PROMPT_REF_REGEXP: RegExp = (() => {
  try {
    return new RegExp('(?<!\\{)\\{\\{@([^@{}\\r\\n]+)@\\}\\}', 'g');
  } catch {
    return new RegExp(AGENT_PROMPT_REF_CANDIDATE_REGEXP.source, 'g');
  }
})();

/** 生成标准提示词引用包装文本 `{{@key@}}`。 */
export const formatPromptRefToken = (key: string): string => `{{@${key}@}}`;

/** 将结构化 AgentPromptRef 序列化为唯一 V2 canonicalKey（不含 `{{@...@}}` 包装）。 */
export const formatRefKey = (ref: AgentPromptRef): string => {
  if (ref.type === 'builtin') return `builtin:${ref.id}`;
  if (ref.type === 'skill') return `skill:${ref.source}:${ref.id}`;
  if (ref.type === 'app') return `app:team:${ref.id}`;
  if (ref.source === 'team') return `plugin:team:${ref.teamId}:${ref.id}`;
  if (ref.source === 'debug') return `plugin:debug:${ref.tmbId}:${ref.id}`;
  return `plugin:${ref.source}:${ref.id}`;
};

/**
 * 纯 V2 严格解析器（零 legacy 逻辑）。
 * 按类型定长切分冒号，防止 MCP/HTTP 子工具名中的 `:` 破坏解析。
 */
export const parseV2RefKey = (rawKey: string): AgentPromptRef | null => {
  const trimmed = rawKey.trim();
  if (!trimmed || INVALID_REF_SEGMENT_RE.test(trimmed)) return null;

  const firstColon = trimmed.indexOf(':');
  if (firstColon <= 0) return null;

  const type = trimmed.slice(0, firstColon);
  const restAfterType = trimmed.slice(firstColon + 1);
  if (!restAfterType) return null;

  if (type === 'builtin') {
    return restAfterType === restAfterType.trim() ? { type: 'builtin', id: restAfterType } : null;
  }

  const secondColon = restAfterType.indexOf(':');
  if (secondColon <= 0) return null;

  const source = restAfterType.slice(0, secondColon);
  const restAfterSource = restAfterType.slice(secondColon + 1);
  if (!restAfterSource) return null;

  if (type === 'plugin') {
    if (source === 'system' || source === 'commercial') {
      return { type: 'plugin', source, id: restAfterSource };
    }

    if (source === 'team' || source === 'debug') {
      const thirdColon = restAfterSource.indexOf(':');
      if (thirdColon <= 0) return null;
      const ownerId = restAfterSource.slice(0, thirdColon);
      const id = restAfterSource.slice(thirdColon + 1);
      if (!ownerId || !id || ownerId.includes('/')) return null;

      return source === 'team'
        ? { type: 'plugin', source: 'team', teamId: ownerId, id }
        : { type: 'plugin', source: 'debug', tmbId: ownerId, id };
    }

    return null;
  }

  if (type === 'skill') {
    return source === 'system' || source === 'team'
      ? { type: 'skill', source, id: restAfterSource }
      : null;
  }

  if (type === 'app') {
    return source === 'team' ? { type: 'app', source: 'team', id: restAfterSource } : null;
  }

  return null;
};

/** 清理提示词中的所有引用占位符（用于工作流导出脱敏）。 */
export const stripAgentPromptRefs = (text: string): string => {
  if (!text) return text;
  return replaceAgentPromptRefs(text, () => '');
};
