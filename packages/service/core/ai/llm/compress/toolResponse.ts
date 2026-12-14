import { APPROX_CHARS_PER_TOKEN, FINAL_HEAD_RATIO, TRUNCATED_MARKER } from './constants';

export type ToolResponseCompressionKind =
  | 'none'
  | 'json_minify'
  | 'json_summary'
  | 'text_preview'
  | 'text_cleanup'
  | 'llm_compress';

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const truncateFieldValueForPreview = ({
  value,
  maxStringChars,
  depth
}: {
  value: unknown;
  maxStringChars: number;
  depth: number;
}): unknown => {
  if (typeof value === 'string') {
    if (value.length <= maxStringChars) return value;
    return `${value.slice(0, maxStringChars)}... [truncated: ${value.length} chars]`;
  }
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    value === null ||
    value === undefined
  ) {
    return value;
  }
  if (depth >= 2) {
    if (Array.isArray(value)) return `[Array(length=${value.length})]`;
    if (isRecordObject(value)) return `{Object(keys=${Object.keys(value).slice(0, 8).join(',')})}`;
    return String(value);
  }
  if (Array.isArray(value)) {
    const previewItems = value
      .slice(0, 3)
      .map((item) =>
        truncateFieldValueForPreview({
          value: item,
          maxStringChars: Math.floor(maxStringChars / 2),
          depth: depth + 1
        })
      );
    return value.length > 3
      ? [...previewItems, `... (${value.length - 3} more items)`]
      : previewItems;
  }
  if (isRecordObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, 12)) {
      out[k] = truncateFieldValueForPreview({
        value: v,
        maxStringChars: Math.floor(maxStringChars * 0.75),
        depth: depth + 1
      });
    }
    return out;
  }
  return value;
};

/**
 * 抽取保留记录归属关系的数组样本预览（首 5 条 + 尾 1 条），
 * 让模型对首尾记录和字段结构看预览即可直接作答，同时明确数组长度与省略中间区间。
 */
const collectRecordSamples = ({
  value,
  maxChars
}: {
  value: unknown;
  maxChars: number;
}): Record<string, unknown> | undefined => {
  const samples: Record<string, unknown> = {};
  let usedChars = 0;

  const sampleArray = (arr: unknown[], pathLabel: string) => {
    if (arr.length === 0) return;
    const sampleIndexes = Array.from(
      new Set([0, 1, 2, 3, 4, arr.length - 1].filter((idx) => idx >= 0 && idx < arr.length))
    ).sort((a, b) => a - b);

    const previewRows: unknown[] = [];
    const perItemStringCap = 120;
    for (const idx of sampleIndexes) {
      const entry = {
        _index: idx,
        value: truncateFieldValueForPreview({
          value: arr[idx],
          maxStringChars: perItemStringCap,
          depth: 0
        })
      };
      const size = JSON.stringify(entry).length;
      if (usedChars + size > maxChars && previewRows.length > 0) break;
      previewRows.push(entry);
      usedChars += size;
    }

    if (previewRows.length > 0) {
      samples[pathLabel] = {
        totalLength: arr.length,
        shownIndexes: previewRows.map((row) =>
          isRecordObject(row) && typeof row._index === 'number' ? row._index : 0
        ),
        samples: previewRows
      };
    }
  };

  if (Array.isArray(value)) {
    sampleArray(value, '$');
  } else if (isRecordObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (usedChars >= maxChars) break;
      if (Array.isArray(child)) {
        sampleArray(child, key);
      } else if (isRecordObject(child)) {
        for (const [nestedKey, nestedVal] of Object.entries(child)) {
          if (usedChars >= maxChars) break;
          if (Array.isArray(nestedVal)) {
            sampleArray(nestedVal, `${key}.${nestedKey}`);
          }
        }
      }
    }
  }

  return Object.keys(samples).length > 0 ? samples : undefined;
};

/**
 * 将大型 JSON 工具返回压成通用结构摘要；启用 `includeRecordSamples` 时额外附带保记录归属的
 * 首 5 + 尾 1 样本预览，减少对首尾记录的无谓二次回查。
 */
export const summarizeJsonStructure = ({
  compressedTokenLimit,
  value,
  includeRecordSamples = false
}: {
  compressedTokenLimit: number;
  value: unknown;
  includeRecordSamples?: boolean;
}) => {
  const approxCharBudget = Math.max(0, Math.floor(compressedTokenLimit * APPROX_CHARS_PER_TOKEN));
  const maxChars = Math.max(420, Math.floor(approxCharBudget * 0.3));
  const structureLines: string[] = [];
  let usedChars = 0;
  const keyPriority = new Map(
    [
      'id',
      'name',
      'type',
      'function',
      'arguments',
      'tool_calls',
      'tools',
      'messages',
      'role',
      'content'
    ].map((key, index) => [key, index])
  );
  const importantScalars: string[] = [];
  const seenImportantScalars = new Set<string>();

  const stringifyScalar = (current: unknown) => {
    if (typeof current === 'string') return current;
    if (typeof current === 'number' || typeof current === 'boolean' || current === null) {
      return String(current);
    }
    return '';
  };

  const pushLine = (line: string) => {
    const normalized = line.replace(/\s+/g, ' ').trim();
    if (!normalized) return false;
    const nextChars = usedChars + normalized.length + 1;
    if (nextChars > maxChars) return false;
    structureLines.push(normalized);
    usedChars = nextChars;
    return true;
  };

  const collectImportantScalars = (current: unknown, key = ''): void => {
    if (importantScalars.length >= 80) return;

    if (Array.isArray(current)) {
      for (const item of current) {
        collectImportantScalars(item);
        if (importantScalars.length >= 80) return;
      }
      return;
    }

    if (isRecordObject(current)) {
      for (const [childKey, child] of Object.entries(current)) {
        collectImportantScalars(child, childKey);
        if (importantScalars.length >= 80) return;
      }
      return;
    }

    const scalar = stringifyScalar(current);
    const normalized = scalar.trim();
    if (!normalized || normalized.length > 100) return;

    const scalarWithKey = key ? `${key}=${normalized}` : normalized;
    const dedupeKey = scalarWithKey.toLowerCase();
    if (seenImportantScalars.has(dedupeKey)) return;
    seenImportantScalars.add(dedupeKey);
    importantScalars.push(scalarWithKey);
  };

  const visit = (current: unknown, path: string, depth: number): boolean => {
    if (depth > 6) return true;

    if (Array.isArray(current)) {
      if (!pushLine(`${path}: array(length=${current.length})`)) return false;

      const sampleIndexes = Array.from(new Set([0, current.length - 1])).filter(
        (index) => index >= 0 && index < current.length
      );
      for (const index of sampleIndexes) {
        if (!visit(current[index], `${path}[${index}]`, depth + 1)) return false;
      }
      return true;
    }

    if (isRecordObject(current)) {
      const entries = Object.entries(current).sort(
        ([left], [right]) =>
          (keyPriority.get(left) ?? Number.MAX_SAFE_INTEGER) -
          (keyPriority.get(right) ?? Number.MAX_SAFE_INTEGER)
      );
      const keys = entries.map(([key]) => key);
      if (!pushLine(`${path || 'root'} keys: ${keys.join(', ')}`)) return false;

      for (const [key, child] of entries.slice(0, 12)) {
        const nextPath = path ? `${path}.${key}` : key;
        if (!visit(child, nextPath, depth + 1)) return false;
      }
      return true;
    }

    return true;
  };

  collectImportantScalars(value);
  visit(value, '', 0);

  const sampleRecords = includeRecordSamples
    ? collectRecordSamples({
        value,
        maxChars: Math.max(800, Math.min(4800, Math.floor(approxCharBudget * 0.45)))
      })
    : undefined;

  return JSON.stringify({
    summaryType: 'JSON structural summary',
    importantScalarValues: importantScalars,
    structure: structureLines,
    ...(sampleRecords ? { sampleRecords } : {})
  });
};

/**
 * 非破坏性文本头尾预览（用于启用 spill 后的大文本工具返回）：
 * 保留原文中的 URL、UUID、时间戳与首尾关键行，不再做会误删锚点的正则清洗，也不调用昂贵的 LLM 分块压缩。
 */
export const buildHeadTailTextPreview = ({
  content,
  targetTokenLimit
}: {
  content: string;
  targetTokenLimit: number;
}): string => {
  const charBudget = Math.max(
    800,
    Math.min(12000, Math.floor(targetTokenLimit * APPROX_CHARS_PER_TOKEN * 0.6))
  );
  if (content.length <= charBudget) return content;

  const available = Math.max(200, charBudget - TRUNCATED_MARKER.length);
  const headChars = Math.floor(available * FINAL_HEAD_RATIO);
  const tailChars = available - headChars;
  const omittedChars = Math.max(0, content.length - headChars - tailChars);

  return [
    content.slice(0, headChars).trimEnd(),
    `\n\n... [preview truncated: omitted ${omittedChars} chars of ${content.length} total; use read_tool_output with spillId to inspect exact lines or search] ...\n\n`,
    content.slice(-tailChars).trimStart()
  ].join('');
};
