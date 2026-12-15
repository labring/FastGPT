import json5 from 'json5';

export type ParseModelJsonArrayResult =
  | {
      ok: true;
      items: unknown[];
    }
  | {
      ok: false;
      stage: 'missing_array';
    }
  | {
      ok: false;
      stage: 'parse_json';
      error: unknown;
    };

/**
 * 从模型原始回复中提取并解析 JSON 字符串数组（供 `createQuestionGuide` 与 `queryExtension` 共用）。
 *
 * 判定顺序（按首个 `[` 到末个 `]` 截取候选片段）：
 * 1. 未找到成对 `[...]`（缺失或 `]` 位于 `[` 之前）：返回 `{ ok: false, stage: 'missing_array' }`。
 * 2. 优先按原文执行 `json5.parse`，保留合法 JSON/JSON5 中的转义引号、反斜杠、连续空格与合法转义换行。
 * 3. 原文经 JSON5 解析失败时，回退兼容旧格式（如整段引号被转义成 `[\"a\", \"b\"]`），去除 `\n`、`\` 和连续两个空格后再次 `json5.parse`。
 * 4. 两次解析均失败：返回 `{ ok: false, stage: 'parse_json', error }`；解析结果非数组时返回 `{ ok: true, items: [] }`。
 *
 * 明确不支持：
 * - 正文外层混杂多个独立 `[...]` 片段时，仍按首 `[` 到末 `]` 截取，与原提取边界保持一致。
 * - 合法 JSON/JSON5 中的 `\n` 将按标准语义解码为换行，不再被预清理删除。
 */
export const parseModelJsonArray = (answer: string): ParseModelJsonArrayResult => {
  const start = answer.indexOf('[');
  const end = answer.lastIndexOf(']');

  if (start === -1 || end === -1 || end < start) {
    return {
      ok: false,
      stage: 'missing_array'
    };
  }

  const jsonStr = answer.substring(start, end + 1);

  try {
    const parsed: unknown = (() => {
      try {
        return json5.parse(jsonStr);
      } catch {
        // 兼容模型把整段引号转义成 [\"a\", \"b\"] 或夹带字面量 \n 的旧输出
        return json5.parse(jsonStr.replace(/(\\n|\\)/g, '').replace(/  /g, ''));
      }
    })();

    return {
      ok: true,
      items: Array.isArray(parsed) ? parsed : []
    };
  } catch (error) {
    return {
      ok: false,
      stage: 'parse_json',
      error
    };
  }
};
