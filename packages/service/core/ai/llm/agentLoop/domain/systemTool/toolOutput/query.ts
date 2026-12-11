import z from 'zod';
import {
  TOOL_OUTPUT_SPILL_ID_PATTERN,
  type AgentToolOutputSpillFormat,
  type AgentToolOutputSpillSaveResult
} from './store';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

const ToolOutputWhereScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const ToolOutputWhereConditionSchema = z.object({
  field: z.string().min(1).max(128),
  equals: ToolOutputWhereScalarSchema.optional(),
  contains: z.string().max(256).optional()
});

/** 支持标准条件数组与 `{ id: "T-300" }` 简写等值对象，兼容不同模型的参数习惯。 */
const ToolOutputWhereInputSchema = z.union([
  z.array(ToolOutputWhereConditionSchema).max(8),
  z
    .record(z.string().min(1).max(128), ToolOutputWhereScalarSchema)
    .refine((record) => Object.keys(record).length <= 8, 'At most 8 filter fields allowed')
    .transform((record) =>
      Object.entries(record).map(([field, equals]) => ({
        field,
        equals
      }))
    )
]);

export const ReadToolOutputParamsSchema = z.object({
  spillId: z.string().regex(TOOL_OUTPUT_SPILL_ID_PATTERN),
  path: z.string().max(256).optional(),
  where: ToolOutputWhereInputSchema.optional(),
  filter: ToolOutputWhereConditionSchema.optional(),
  fields: z.array(z.string().min(1).max(128)).max(20).optional(),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(50).default(10),
  startLine: z.number().int().min(1).optional(),
  lineCount: z.number().int().min(1).max(200).optional(),
  charOffset: z.number().int().min(0).optional(),
  search: z.string().min(1).max(200).optional(),
  contextLines: z.number().int().min(0).max(5).default(1),
  maxChars: z.number().int().min(200).max(12000).default(4000)
});

export type ToolOutputWhereCondition = z.infer<typeof ToolOutputWhereConditionSchema>;
export type ReadToolOutputQueryParams = z.infer<typeof ReadToolOutputParamsSchema>;

type PathSegment = { type: 'key'; key: string } | { type: 'index'; index: number };

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * 解析安全 JSON 路径。
 * 仅支持属性名、数组下标（含根数组 `[0].content`）与引号键名（`["a.b"]`），
 * 显式拒绝原型链关键字，避免原型污染与任意表达式执行。
 */
export const parseSafeJsonPath = (
  rawPath: string
): { ok: true; segments: PathSegment[] } | { ok: false; error: string } => {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '$' || trimmed === 'root') {
    return { ok: true, segments: [] };
  }

  const normalized = trimmed.startsWith('$.')
    ? trimmed.slice(2)
    : trimmed.startsWith('$')
      ? trimmed.slice(1)
      : trimmed;

  const segments: PathSegment[] = [];
  let cursor = 0;

  while (cursor < normalized.length) {
    const ch = normalized[cursor];
    if (ch === '.') {
      cursor++;
      if (cursor >= normalized.length) {
        return { ok: false, error: `Invalid trailing dot in path "${rawPath}".` };
      }
      continue;
    }

    if (ch === '[') {
      cursor++;
      if (cursor >= normalized.length) {
        return { ok: false, error: `Unclosed "[" in path "${rawPath}".` };
      }
      const quote = normalized[cursor];
      if (quote === '"' || quote === "'") {
        cursor++;
        let key = '';
        let closed = false;
        while (cursor < normalized.length) {
          const current = normalized[cursor];
          if (current === '\\' && cursor + 1 < normalized.length) {
            key += normalized[cursor + 1];
            cursor += 2;
            continue;
          }
          if (current === quote) {
            cursor++;
            closed = true;
            break;
          }
          key += current;
          cursor++;
        }
        if (!closed || normalized[cursor] !== ']') {
          return { ok: false, error: `Invalid quoted bracket segment in path "${rawPath}".` };
        }
        cursor++;
        if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
          return { ok: false, error: `Forbidden path segment "${key}".` };
        }
        segments.push({ type: 'key', key });
        continue;
      }

      const closeIdx = normalized.indexOf(']', cursor);
      if (closeIdx < 0) {
        return { ok: false, error: `Unclosed "[" in path "${rawPath}".` };
      }
      const indexText = normalized.slice(cursor, closeIdx).trim();
      if (!/^\d+$/.test(indexText)) {
        return { ok: false, error: `Invalid array index "${indexText}" in path "${rawPath}".` };
      }
      segments.push({ type: 'index', index: Number(indexText) });
      cursor = closeIdx + 1;
      continue;
    }

    let end = cursor;
    while (end < normalized.length && normalized[end] !== '.' && normalized[end] !== '[') {
      end++;
    }
    const key = normalized.slice(cursor, end);
    if (!key) {
      return { ok: false, error: `Empty segment in path "${rawPath}".` };
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(key)) {
      return { ok: false, error: `Forbidden path segment "${key}".` };
    }
    segments.push({ type: 'key', key });
    cursor = end;
  }

  return { ok: true, segments };
};

type ResolvePathResult =
  | { found: true; value: unknown }
  | {
      found: false;
      failedSegment: string;
      availableKeys?: string[];
      arrayLength?: number;
    };

const resolvePathSegments = (root: unknown, segments: PathSegment[]): ResolvePathResult => {
  let current: unknown = root;
  for (const segment of segments) {
    if (segment.type === 'index') {
      if (!Array.isArray(current)) {
        return {
          found: false,
          failedSegment: `[${segment.index}]`,
          ...(isRecordObject(current) ? { availableKeys: Object.keys(current).slice(0, 30) } : {})
        };
      }
      if (segment.index < 0 || segment.index >= current.length) {
        return {
          found: false,
          failedSegment: `[${segment.index}]`,
          arrayLength: current.length
        };
      }
      current = current[segment.index];
      continue;
    }

    if (!isRecordObject(current) || !Object.hasOwn(current, segment.key)) {
      return {
        found: false,
        failedSegment: segment.key,
        ...(isRecordObject(current) ? { availableKeys: Object.keys(current).slice(0, 30) } : {}),
        ...(Array.isArray(current) ? { arrayLength: current.length } : {})
      };
    }
    current = current[segment.key];
  }

  return { found: true, value: current };
};

const matchesCondition = (item: unknown, condition: ToolOutputWhereCondition): boolean => {
  const parsed = parseSafeJsonPath(condition.field);
  if (!parsed.ok) return false;

  const resolved = resolvePathSegments(item, parsed.segments);
  if (!resolved.found) return false;

  const value = resolved.value;
  if (condition.equals !== undefined) {
    if (value === condition.equals) return true;
    if (
      (typeof value === 'number' || typeof value === 'boolean') &&
      typeof condition.equals === 'string'
    ) {
      return String(value) === condition.equals;
    }
    return false;
  }

  if (condition.contains !== undefined) {
    const needle = condition.contains.toLowerCase();
    if (typeof value === 'string') return value.toLowerCase().includes(needle);
    if (typeof value === 'number' || typeof value === 'boolean') {
      return String(value).toLowerCase().includes(needle);
    }
    return false;
  }

  return value !== undefined && value !== null;
};

const projectFields = (item: unknown, fields: string[]): unknown => {
  if (!isRecordObject(item)) return item;

  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    const parsed = parseSafeJsonPath(field);
    if (!parsed.ok) continue;
    const resolved = resolvePathSegments(item, parsed.segments);
    if (resolved.found) {
      projected[field] = resolved.value;
    }
  }
  return projected;
};

/**
 * 面向字符串/纯文本的有界读取：支持字面量 grep 检索、行号分页与字符偏移读取，
 * 全程禁用用户正则以避免 ReDoS。
 */
type TextLineEntry = {
  text: string;
  /** 该行首字符在原始完整文本中的 0-based 绝对字符偏移。 */
  startOffset: number;
};

/**
 * 按 `\r?\n` 拆分文本并记录每行在原文中的绝对字符起址，确保超长行续读 `nextCharOffset` 严格对齐原文位置。
 */
const splitLinesWithOffsets = (text: string): TextLineEntry[] => {
  const entries: TextLineEntry[] = [];
  let lineStart = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n' || ch === '\r') {
      entries.push({
        text: text.slice(lineStart, i),
        startOffset: lineStart
      });
      if (ch === '\r' && text[i + 1] === '\n') {
        i++;
      }
      lineStart = i + 1;
    }
  }

  entries.push({
    text: text.slice(lineStart),
    startOffset: lineStart
  });
  return entries;
};

type QuerySpilledToolOutputResult =
  | { ok: true; response: string }
  | { ok: false; response: string };

const buildMaxCharsTooSmallResult = ({
  maxChars,
  spillId
}: {
  maxChars: number;
  spillId: string;
}): QuerySpilledToolOutputResult => {
  const full = JSON.stringify({
    error: 'MAX_CHARS_TOO_SMALL',
    spillId,
    message: `maxChars (${maxChars}) is too small to fit a response. Retry with a larger maxChars.`
  });
  if (full.length <= maxChars) {
    return { ok: false, response: full };
  }
  return {
    ok: false,
    response: JSON.stringify({
      error: 'MAX_CHARS_TOO_SMALL',
      message: 'Increase maxChars.'
    })
  };
};

/**
 * 在最终 `JSON.stringify` 体积（含完整信封元数据与转义开销）严格 `<= maxChars` 约束下，
 * 二分求取可容纳的最大原文切片长度，绝不返回超过 `maxChars` 的结果。
 */
const fitSerializedTextSlice = ({
  source,
  maxChars,
  buildPayload
}: {
  source: string;
  maxChars: number;
  buildPayload: (slice: string, sliceLen: number) => Record<string, unknown>;
}): { sliceLen: number; fits: boolean; serialized: string } => {
  const fullSerialized = JSON.stringify(buildPayload(source, source.length));
  if (fullSerialized.length <= maxChars) {
    return { sliceLen: source.length, fits: true, serialized: fullSerialized };
  }

  const emptySerialized = JSON.stringify(buildPayload('', 0));
  if (emptySerialized.length > maxChars) {
    return { sliceLen: 0, fits: false, serialized: emptySerialized };
  }

  let low = 0;
  let high = source.length;
  let bestLen = 0;
  let bestSerialized = emptySerialized;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = JSON.stringify(buildPayload(source.slice(0, mid), mid));
    if (candidate.length <= maxChars) {
      bestLen = mid;
      bestSerialized = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return { sliceLen: bestLen, fits: true, serialized: bestSerialized };
};

const buildTextEnvelopeVariants = ({
  spillId,
  path,
  query
}: {
  spillId: string;
  path?: string;
  query?: string;
}): Array<Record<string, unknown>> => {
  const variants: Array<Record<string, unknown>> = [];
  if (query && path) {
    variants.push({ spillId, path, query });
  }
  if (query && !path) {
    variants.push({ spillId, query });
  }
  if (path) {
    variants.push({ spillId, path });
  }
  variants.push({ spillId });
  return variants;
};

const queryTextSliceResponse = ({
  text,
  params,
  spillId,
  path
}: {
  text: string;
  params: ReadToolOutputQueryParams;
  spillId: string;
  path?: string;
}): QuerySpilledToolOutputResult => {
  const { search, contextLines, startLine, lineCount, charOffset, maxChars } = params;

  // 1. 关键词字面量检索（非正则），按「完整信封 → 省去 query → 省去 path」渐进适配，确保最终 JSON 严格 <= maxChars。
  if (search) {
    const needle = search.toLowerCase();
    const lineEntries = splitLinesWithOffsets(text);
    const envelopeVariants = buildTextEnvelopeVariants({ spillId, path, query: search });

    // 单行超长文本（如未格式化大 JSON / minified 文本）退化为按字符窗口摘录。
    if (lineEntries.length === 1 && text.length > maxChars) {
      const lowerText = text.toLowerCase();
      // 精确统计总命中数，同时只缓存本页最多可能容纳的前若干个命中位置，避免超大单行日志分配无界位置数组。
      let totalMatches = 0;
      const cachedMatchPositions: number[] = [];
      const maxCachedPositions = Math.max(1, Math.ceil(maxChars / 24));
      let searchPos = 0;
      while (searchPos < lowerText.length) {
        const hit = lowerText.indexOf(needle, searchPos);
        if (hit < 0) break;
        totalMatches++;
        if (cachedMatchPositions.length < maxCachedPositions) {
          cachedMatchPositions.push(hit);
        }
        searchPos = hit + Math.max(1, needle.length);
      }

      const radius = Math.min(180, Math.max(24, Math.floor(maxChars / 6)));

      for (const envelopeBase of envelopeVariants) {
        const buildSearchPayload = (
          items: Array<{ charOffset: number; excerpt: string }>,
          isTruncated: boolean
        ) => ({
          ...envelopeBase,
          mode: 'text_search',
          totalMatches,
          shownMatches: items.length,
          truncated: isTruncated,
          totalChars: text.length,
          matches: items
        });

        if (totalMatches === 0) {
          const emptySerialized = JSON.stringify(buildSearchPayload([], false));
          if (emptySerialized.length <= maxChars) {
            return { ok: true, response: emptySerialized };
          }
          continue;
        }

        const excerpts: Array<{ charOffset: number; excerpt: string }> = [];
        let lastSerialized = '';
        for (let i = 0; i < cachedMatchPositions.length; i++) {
          const hit = cachedMatchPositions[i];
          const winStart = Math.max(0, hit - radius);
          const winEnd = Math.min(text.length, hit + needle.length + radius);
          const rawExcerpt = text.slice(winStart, winEnd);
          const nextItems = [...excerpts, { charOffset: winStart, excerpt: rawExcerpt }];
          const isLastMatch = i === totalMatches - 1;
          const candidateSerialized = JSON.stringify(buildSearchPayload(nextItems, !isLastMatch));
          if (candidateSerialized.length <= maxChars) {
            excerpts.push({ charOffset: winStart, excerpt: rawExcerpt });
            lastSerialized = candidateSerialized;
            continue;
          }

          const fitted = fitSerializedTextSlice({
            source: rawExcerpt,
            maxChars,
            buildPayload: (slice) =>
              buildSearchPayload([...excerpts, { charOffset: winStart, excerpt: slice }], true)
          });
          if (fitted.fits && fitted.sliceLen > 0 && fitted.serialized.length <= maxChars) {
            excerpts.push({ charOffset: winStart, excerpt: rawExcerpt.slice(0, fitted.sliceLen) });
            lastSerialized = fitted.serialized;
          } else if (excerpts.length > 0) {
            lastSerialized = JSON.stringify(buildSearchPayload(excerpts, true));
          }
          break;
        }

        if (excerpts.length > 0 && lastSerialized.length <= maxChars) {
          return { ok: true, response: lastSerialized };
        }
      }

      return buildMaxCharsTooSmallResult({ maxChars, spillId });
    }

    const matchLineIndexes: number[] = [];
    for (let i = 0; i < lineEntries.length; i++) {
      if (lineEntries[i].text.toLowerCase().includes(needle)) {
        matchLineIndexes.push(i);
      }
    }

    const ranges: Array<{ start: number; end: number }> = [];
    for (const idx of matchLineIndexes) {
      const start = Math.max(0, idx - contextLines);
      const end = Math.min(lineEntries.length - 1, idx + contextLines);
      const prev = ranges.at(-1);
      if (prev && start <= prev.end + 1) {
        prev.end = Math.max(prev.end, end);
      } else {
        ranges.push({ start, end });
      }
    }

    for (const envelopeBase of envelopeVariants) {
      const buildLineSearchPayload = (
        items: Array<{ startLine: number; endLine: number; content: string }>,
        isTruncated: boolean
      ) => ({
        ...envelopeBase,
        mode: 'text_search',
        totalMatches: matchLineIndexes.length,
        totalLines: lineEntries.length,
        truncated: isTruncated,
        matches: items
      });

      if (ranges.length === 0) {
        const emptySerialized = JSON.stringify(buildLineSearchPayload([], false));
        if (emptySerialized.length <= maxChars) {
          return { ok: true, response: emptySerialized };
        }
        continue;
      }

      const blocks: Array<{ startLine: number; endLine: number; content: string }> = [];
      let lastSerialized = '';
      for (let i = 0; i < ranges.length; i++) {
        const range = ranges[i];
        const rendered = lineEntries
          .slice(range.start, range.end + 1)
          .map((entry, offset) => `${range.start + offset + 1}: ${entry.text}`)
          .join('\n');
        const candidateBlock = {
          startLine: range.start + 1,
          endLine: range.end + 1,
          content: rendered
        };
        const isLastRange = i === ranges.length - 1;
        const candidateSerialized = JSON.stringify(
          buildLineSearchPayload([...blocks, candidateBlock], !isLastRange)
        );
        if (candidateSerialized.length <= maxChars) {
          blocks.push(candidateBlock);
          lastSerialized = candidateSerialized;
          continue;
        }

        // 仅当剩余序列化预算还能容纳新块元数据及至少 1 个内容字符时才追加截断块，否则直接结束本页并返回上一次完整序列化结果。
        const fitted = fitSerializedTextSlice({
          source: rendered,
          maxChars,
          buildPayload: (slice) =>
            buildLineSearchPayload(
              [...blocks, { startLine: range.start + 1, endLine: range.end + 1, content: slice }],
              true
            )
        });
        if (fitted.fits && fitted.sliceLen > 0 && fitted.serialized.length <= maxChars) {
          blocks.push({
            startLine: range.start + 1,
            endLine: range.end + 1,
            content: rendered.slice(0, fitted.sliceLen)
          });
          lastSerialized = fitted.serialized;
        } else if (blocks.length > 0) {
          lastSerialized = JSON.stringify(buildLineSearchPayload(blocks, true));
        }
        break;
      }

      if (blocks.length > 0 && lastSerialized.length <= maxChars) {
        return { ok: true, response: lastSerialized };
      }
    }

    return buildMaxCharsTooSmallResult({ maxChars, spillId });
  }

  const sliceEnvelopeVariants = buildTextEnvelopeVariants({ spillId, path });

  const buildCharSliceResponse = (safeOffset: number): QuerySpilledToolOutputResult => {
    const remainingText = text.slice(safeOffset);
    for (const envelopeBase of sliceEnvelopeVariants) {
      const buildCharPayload = (slice: string, sliceLen: number) => {
        const nextCharOffset = safeOffset + sliceLen;
        const truncated = nextCharOffset < text.length;
        return {
          ...envelopeBase,
          mode: 'text_chars',
          charOffset: safeOffset,
          totalChars: text.length,
          truncated,
          ...(truncated ? { nextCharOffset } : {}),
          content: slice
        };
      };

      if (remainingText.length === 0) {
        const emptySerialized = JSON.stringify(buildCharPayload('', 0));
        if (emptySerialized.length <= maxChars) {
          return { ok: true, response: emptySerialized };
        }
        continue;
      }

      const fitted = fitSerializedTextSlice({
        source: remainingText,
        maxChars,
        buildPayload: buildCharPayload
      });
      if (fitted.fits && fitted.sliceLen > 0 && fitted.serialized.length <= maxChars) {
        return { ok: true, response: fitted.serialized };
      }
    }

    return buildMaxCharsTooSmallResult({ maxChars, spillId });
  };

  // 2. 显式字符偏移读取
  if (charOffset !== undefined && startLine === undefined && lineCount === undefined) {
    const safeOffset = Math.min(charOffset, text.length);
    return buildCharSliceResponse(safeOffset);
  }

  // 3. 行号分页读取（多行文本默认模式；单行超长退化到 charOffset）
  const lineEntries = splitLinesWithOffsets(text);
  if (lineEntries.length === 1 && startLine === undefined && lineCount === undefined) {
    return buildCharSliceResponse(0);
  }

  const effectiveStartLine = Math.max(1, startLine ?? 1);
  const effectiveLineCount = lineCount ?? 80;
  const startIndex = Math.min(effectiveStartLine - 1, lineEntries.length);
  const endLimit = Math.min(lineEntries.length, startIndex + effectiveLineCount);

  for (const envelopeBase of sliceEnvelopeVariants) {
    const buildLinePagePayload = ({
      linesContent,
      endLineNumber,
      isTruncated,
      nextAbsoluteCharOffset
    }: {
      linesContent: string;
      endLineNumber: number;
      isTruncated: boolean;
      nextAbsoluteCharOffset?: number;
    }) => {
      const hasMoreLines = endLineNumber < lineEntries.length;
      return {
        ...envelopeBase,
        mode: 'text_lines',
        startLine: effectiveStartLine,
        endLine: Math.max(effectiveStartLine, endLineNumber),
        totalLines: lineEntries.length,
        totalChars: text.length,
        truncated: isTruncated || hasMoreLines,
        ...(nextAbsoluteCharOffset !== undefined
          ? { nextCharOffset: nextAbsoluteCharOffset }
          : hasMoreLines
            ? { nextStartLine: endLineNumber + 1 }
            : {}),
        content: linesContent
      };
    };

    if (startIndex >= endLimit) {
      const emptySerialized = JSON.stringify(
        buildLinePagePayload({
          linesContent: '',
          endLineNumber: effectiveStartLine - 1,
          isTruncated: false
        })
      );
      if (emptySerialized.length <= maxChars) {
        return { ok: true, response: emptySerialized };
      }
      continue;
    }

    const selected: string[] = [];
    let lastIncludedLine = effectiveStartLine - 1;
    let truncatedByChars = false;
    let singleLineCharContinuation: number | undefined;
    let failedFirstLineFit = false;

    for (let i = startIndex; i < endLimit; i++) {
      const entry = lineEntries[i];
      const lineText = `${i + 1}: ${entry.text}`;
      const candidateLines = selected.length > 0 ? `${selected.join('\n')}\n${lineText}` : lineText;
      const candidateSerialized = JSON.stringify(
        buildLinePagePayload({
          linesContent: candidateLines,
          endLineNumber: i + 1,
          isTruncated: i + 1 < endLimit
        })
      );

      if (candidateSerialized.length > maxChars) {
        if (selected.length === 0) {
          // 首行本身超出最终序列化预算：按剩余序列化预算二分截取，并按该行在原文中的绝对起址计算 nextCharOffset。
          const linePrefix = `${i + 1}: `;
          const fitted = fitSerializedTextSlice({
            source: entry.text,
            maxChars,
            buildPayload: (slice, sliceLen) =>
              buildLinePagePayload({
                linesContent: `${linePrefix}${slice}`,
                endLineNumber: i + 1,
                isTruncated: true,
                nextAbsoluteCharOffset: entry.startOffset + sliceLen
              })
          });
          if (
            !fitted.fits ||
            (entry.text.length > 0 && fitted.sliceLen === 0) ||
            fitted.serialized.length > maxChars
          ) {
            failedFirstLineFit = true;
            break;
          }
          selected.push(`${linePrefix}${entry.text.slice(0, fitted.sliceLen)}`);
          lastIncludedLine = i + 1;
          singleLineCharContinuation = entry.startOffset + fitted.sliceLen;
        }
        truncatedByChars = true;
        break;
      }

      selected.push(lineText);
      lastIncludedLine = i + 1;
    }

    if (failedFirstLineFit) {
      continue;
    }

    const serialized = JSON.stringify(
      buildLinePagePayload({
        linesContent: selected.join('\n'),
        endLineNumber: lastIncludedLine,
        isTruncated: truncatedByChars,
        nextAbsoluteCharOffset: singleLineCharContinuation
      })
    );
    if (serialized.length <= maxChars) {
      return { ok: true, response: serialized };
    }
  }

  return buildMaxCharsTooSmallResult({ maxChars, spillId });
};

const SIMPLE_FIELD_KEY_PATTERN = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/;

const formatChildFieldPath = (parentPath: string | undefined, key: string): string => {
  if (!SIMPLE_FIELD_KEY_PATTERN.test(key)) {
    return parentPath ? `${parentPath}["${key}"]` : `["${key}"]`;
  }
  return parentPath ? `${parentPath}.${key}` : key;
};

const formatChildIndexPath = (parentPath: string | undefined, index: number): string =>
  parentPath ? `${parentPath}[${index}]` : `[${index}]`;

/**
 * 将单个字符串裁剪至序列化长度 `<= budget`，并优先保留可继续读取的 `charOffset` 与路径提示。
 */
const fitStringForBudget = ({
  str,
  budget,
  valuePath
}: {
  str: string;
  budget: number;
  valuePath?: string;
}): { value: string; truncated: boolean } => {
  const safeBudget = Math.max(16, Math.floor(budget));
  if (JSON.stringify(str).length <= safeBudget) {
    return { value: str, truncated: false };
  }

  const buildCandidate = (keepChars: number, compactSuffix: boolean) => {
    const suffix = compactSuffix
      ? `...[${keepChars}/${str.length}]`
      : valuePath
        ? `... [truncated: ${keepChars}/${str.length} chars; query "${valuePath}" charOffset=${keepChars}]`
        : `... [truncated: ${keepChars}/${str.length} chars; charOffset=${keepChars}]`;
    return `${str.slice(0, keepChars)}${suffix}`;
  };

  for (const compactSuffix of [false, true]) {
    const zeroCandidate = buildCandidate(0, compactSuffix);
    if (JSON.stringify(zeroCandidate).length > safeBudget) continue;

    let low = 0;
    let high = str.length;
    let best = zeroCandidate;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = buildCandidate(mid, compactSuffix);
      if (JSON.stringify(candidate).length <= safeBudget) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return { value: best, truncated: true };
  }

  // 极端小预算兜底：二分裸截断确保 JSON.stringify(result).length <= safeBudget。
  let low = 0;
  let high = Math.min(str.length, safeBudget);
  let best = '';
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = `${str.slice(0, mid)}...`;
    if (JSON.stringify(candidate).length <= safeBudget) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { value: best, truncated: true };
};

/**
 * 统一对任意 JSON 值（字符串、数组、对象、标量）按剩余字符预算做有界裁剪，
 * 保证序列化体积严格不超过 `budget`，同时保留可继续下钻的路径或偏移提示。
 */
const fitValueForBudget = ({
  value,
  budget,
  valuePath
}: {
  value: unknown;
  budget: number;
  valuePath?: string;
}): { value: unknown; truncated: boolean } => {
  const safeBudget = Math.max(16, Math.floor(budget));
  const rawSerialized = JSON.stringify(value);
  if (rawSerialized === undefined || rawSerialized.length <= safeBudget) {
    return { value, truncated: false };
  }

  if (typeof value === 'string') {
    return fitStringForBudget({ str: value, budget: safeBudget, valuePath });
  }

  if (Array.isArray(value)) {
    return fitArrayForBudget({ arr: value, budget: safeBudget, valuePath });
  }

  if (isRecordObject(value)) {
    return fitRecordForBudget({ record: value, budget: safeBudget, valuePath });
  }

  return fitStringForBudget({ str: String(value), budget: safeBudget, valuePath });
};

const fitArrayForBudget = ({
  arr,
  budget,
  valuePath
}: {
  arr: unknown[];
  budget: number;
  valuePath?: string;
}): { value: unknown; truncated: boolean } => {
  const safeBudget = Math.max(16, Math.floor(budget));
  if (JSON.stringify(arr).length <= safeBudget) {
    return { value: arr, truncated: false };
  }

  const markerHint = valuePath
    ? `[Array(${arr.length}); query "${valuePath}" with offset/limit]`
    : `[Array(${arr.length}); query nested path with offset/limit]`;
  if (safeBudget < 72) {
    return fitStringForBudget({ str: markerHint, budget: safeBudget, valuePath });
  }

  const items: unknown[] = [];
  let used = 2; // []
  let truncated = false;

  for (let i = 0; i < arr.length; i++) {
    const remainingTotal = safeBudget - used - (items.length > 0 ? 1 : 0);
    const hasFollowing = i < arr.length - 1;
    const markerReserve = hasFollowing ? 56 : 0;
    const availableForItem = remainingTotal - markerReserve;

    if (items.length > 0 && availableForItem < 24) {
      truncated = true;
      break;
    }

    const itemBudget = Math.max(16, availableForItem);
    const fitted = fitValueForBudget({
      value: arr[i],
      budget: itemBudget,
      valuePath: formatChildIndexPath(valuePath, i)
    });
    const itemSerialized = JSON.stringify(fitted.value);
    const nextUsed = used + (items.length > 0 ? 1 : 0) + itemSerialized.length;

    if (nextUsed > safeBudget) {
      truncated = true;
      break;
    }

    items.push(fitted.value);
    used = nextUsed;
    if (fitted.truncated) {
      truncated = true;
      // 当前元素已被裁剪说明预算接近上限，不再继续塞入后续元素。
      if (hasFollowing) break;
    }
  }

  if (items.length === 0) {
    return fitStringForBudget({ str: markerHint, budget: safeBudget, valuePath });
  }

  if (items.length < arr.length) {
    truncated = true;
    const moreMarker = valuePath
      ? `... [${items.length}/${arr.length}; query "${valuePath}" offset=${items.length}]`
      : `... [${items.length}/${arr.length}; offset=${items.length}]`;
    const markerSerialized = JSON.stringify(moreMarker);
    if (used + 1 + markerSerialized.length <= safeBudget) {
      items.push(moreMarker);
    }
  }

  return { value: items, truncated };
};

/**
 * 对 JSON 记录或对象做字段级严格有界裁剪：
 * 优先完整保留短标量字段（含 `_index`/id/status 等），严格按剩余预算纳入所有字段（包括宽对象的短字段），
 * 并在裁剪时写入 `_truncatedFields` / `_omittedFields` 提示后续按 `fields` 或子路径继续读取。
 */
const fitRecordForBudget = ({
  record,
  budget,
  valuePath
}: {
  record: Record<string, unknown>;
  budget: number;
  valuePath?: string;
}): { value: Record<string, unknown>; truncated: boolean } => {
  const safeBudget = Math.max(24, Math.floor(budget));
  const rawSerialized = JSON.stringify(record);
  if (rawSerialized.length <= safeBudget) {
    return { value: record, truncated: false };
  }

  const entries = Object.entries(record);
  const shortEntries: Array<[string, unknown]> = [];
  const longStringEntries: Array<[string, string]> = [];
  const complexEntries: Array<[string, unknown]> = [];

  for (const [key, val] of entries) {
    if (val === undefined) continue;
    if (key === '_index') {
      shortEntries.unshift([key, val]);
      continue;
    }
    if (typeof val === 'string') {
      if (val.length <= 160) {
        shortEntries.push([key, val]);
      } else {
        longStringEntries.push([key, val]);
      }
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      shortEntries.push([key, val]);
    } else {
      complexEntries.push([key, val]);
    }
  }

  const result: Record<string, unknown> = {};
  let used = 2; // {}
  let entryCount = 0;
  let truncated = false;
  const omittedKeys: string[] = [];

  const getEntryCost = (key: string, val: unknown, currentCount: number) =>
    (currentCount > 0 ? 1 : 0) + JSON.stringify(key).length + 1 + JSON.stringify(val).length;

  const tryAddEntry = (key: string, val: unknown, limit: number): boolean => {
    const cost = getEntryCost(key, val, entryCount);
    if (used + cost > limit) return false;
    result[key] = val;
    used += cost;
    entryCount++;
    return true;
  };

  // 为 `_omittedFields` 提示预留少量尾部空间（仅在预算足够时预留）。
  const omitMetaReserve = safeBudget >= 140 ? 44 : 0;
  const softLimit = Math.max(24, safeBudget - omitMetaReserve);

  for (const [key, val] of shortEntries) {
    if (tryAddEntry(key, val, softLimit)) continue;

    // 短字符串字段在剩余空间足够时可做紧凑裁剪；否则归入省略字段列表。
    const keyOverhead = (entryCount > 0 ? 1 : 0) + JSON.stringify(key).length + 1;
    const remaining = softLimit - used - keyOverhead;
    if (typeof val === 'string' && remaining >= 20) {
      const fitted = fitStringForBudget({
        str: val,
        budget: remaining,
        valuePath: formatChildFieldPath(valuePath, key)
      });
      if (tryAddEntry(key, fitted.value, softLimit)) {
        truncated = true;
        continue;
      }
    }

    omittedKeys.push(key);
    truncated = true;
  }

  const heavyEntries: Array<[string, unknown]> = [...longStringEntries, ...complexEntries];
  for (let i = 0; i < heavyEntries.length; i++) {
    const [key, val] = heavyEntries[i];
    const remainingCount = heavyEntries.length - i;
    const keyOverhead = (entryCount > 0 ? 1 : 0) + JSON.stringify(key).length + 1;
    const remainingTotal = softLimit - used;

    if (remainingTotal <= keyOverhead + 18) {
      omittedKeys.push(key);
      truncated = true;
      continue;
    }

    const fairShare = Math.floor(remainingTotal / remainingCount);
    const valueBudget = Math.max(
      16,
      Math.min(remainingTotal - keyOverhead, fairShare - keyOverhead)
    );
    const fitted = fitValueForBudget({
      value: val,
      budget: valueBudget,
      valuePath: formatChildFieldPath(valuePath, key)
    });

    if (tryAddEntry(key, fitted.value, softLimit)) {
      if (fitted.truncated) truncated = true;
    } else {
      omittedKeys.push(key);
      truncated = true;
    }
  }

  if (omittedKeys.length > 0) {
    const previewKeys = omittedKeys.slice(0, 5);
    const omittedHint =
      omittedKeys.length > previewKeys.length
        ? `${previewKeys.join(',')} (+${omittedKeys.length - previewKeys.length} more)`
        : previewKeys.join(',');
    if (!tryAddEntry('_omittedFields', omittedHint, safeBudget)) {
      tryAddEntry('_omittedCount', omittedKeys.length, safeBudget);
    }
  }

  // 兜底校验：极端小预算下逐个弹出末尾非 `_index` 字段直至满足 `<= safeBudget`。
  if (JSON.stringify(result).length > safeBudget) {
    truncated = true;
    const keys = Object.keys(result).filter((k) => k !== '_index');
    while (keys.length > 0 && JSON.stringify(result).length > safeBudget) {
      const dropKey = keys.pop()!;
      delete result[dropKey];
    }
  }

  return { value: result, truncated };
};

/**
 * 纯函数快照查询引擎：支持 JSON 路径、多条件过滤、字段投影、数组分页，
 * 以及纯文本或 JSON 长字符串字段的关键词搜索与行号/字符分页，严格受 maxChars 约束。
 */
export const querySpilledToolOutput = ({
  content,
  parsedJson,
  format,
  params
}: {
  content: string;
  parsedJson?: unknown;
  format: AgentToolOutputSpillFormat;
  params: ReadToolOutputQueryParams;
}): { ok: true; response: string } | { ok: false; response: string } => {
  const { path, where, filter, fields, offset, limit, maxChars } = params;
  const conditions = [...(where ?? []), ...(filter ? [filter] : [])];
  const hasJsonQuery = Boolean(path || conditions.length > 0 || (fields && fields.length > 0));

  let resolvedJson: unknown = parsedJson;
  let isJson = format === 'json' || parsedJson !== undefined;
  if (isJson && resolvedJson === undefined) {
    try {
      resolvedJson = JSON.parse(content);
    } catch {
      isJson = false;
    }
  }

  if (!isJson) {
    if (hasJsonQuery) {
      return {
        ok: false,
        response: JSON.stringify({
          error: 'NOT_JSON_SNAPSHOT',
          message:
            'This snapshot is plain text, not JSON. Retry without path/where/fields and use startLine/lineCount, charOffset, or search instead.'
        })
      };
    }

    return queryTextSliceResponse({
      text: content,
      params,
      spillId: params.spillId
    });
  }

  // 解析 JSON 路径
  let target: unknown = resolvedJson;
  if (path) {
    const parsedPath = parseSafeJsonPath(path);
    if (!parsedPath.ok) {
      return {
        ok: false,
        response: JSON.stringify({
          error: 'INVALID_PATH',
          message: parsedPath.error
        })
      };
    }
    const resolved = resolvePathSegments(resolvedJson, parsedPath.segments);
    if (!resolved.found) {
      return {
        ok: false,
        response: JSON.stringify({
          error: 'PATH_NOT_FOUND',
          path,
          failedSegment: resolved.failedSegment,
          ...(resolved.availableKeys ? { availableKeys: resolved.availableKeys } : {}),
          ...(resolved.arrayLength !== undefined ? { arrayLength: resolved.arrayLength } : {}),
          message: `Path "${path}" was not found at segment "${resolved.failedSegment}".`
        })
      };
    }
    target = resolved.value;
  }

  // 若定位结果本身是字符串（例如 tickets[2].body 或 read_files 的 [0].content），直接复用统一序列化预算的文本查询。
  if (typeof target === 'string') {
    return queryTextSliceResponse({
      text: target,
      params,
      spillId: params.spillId,
      path
    });
  }

  // 数组模式：支持 where 多条件过滤、offset/limit 分页与全值类型统一预算裁剪（含首项）
  if (Array.isArray(target)) {
    const totalItems = target.length;
    const matchedEntries = target
      .map((item, originalIndex) => ({ item, originalIndex }))
      .filter(({ item }) =>
        conditions.length > 0 ? conditions.every((cond) => matchesCondition(item, cond)) : true
      );

    const matchedCount = matchedEntries.length;
    const paged = matchedEntries.slice(offset, offset + limit);
    const includePathVariants = path ? [true, false] : [false];

    for (const includePath of includePathVariants) {
      const sampleEnvelopeOverhead = JSON.stringify({
        spillId: params.spillId,
        ...(includePath && path ? { path } : {}),
        mode: 'json_array',
        totalItems,
        matchedCount,
        offset,
        returnedCount: paged.length,
        truncated: true,
        nextOffset: offset + paged.length,
        continuePath: formatChildIndexPath(path, matchedEntries[offset]?.originalIndex ?? 0),
        items: []
      }).length;
      const rawItemsBudget = maxChars - sampleEnvelopeOverhead;
      if (includePath && rawItemsBudget < 48) {
        continue;
      }
      const itemsBudget = Math.max(24, rawItemsBudget);
      const perItemBudget = Math.max(24, Math.floor(itemsBudget / Math.max(1, paged.length)));

      const items: unknown[] = [];
      let usedChars = 0;
      let truncatedByBudget = false;
      let continuePath: string | undefined;

      for (const { item, originalIndex } of paged) {
        const commaCost = items.length > 0 ? 1 : 0;
        const remainingBudget = itemsBudget - usedChars - commaCost;
        if (items.length > 0 && remainingBudget < 24) {
          truncatedByBudget = true;
          break;
        }

        const itemPath = formatChildIndexPath(path, originalIndex);
        const projected = fields?.length ? projectFields(item, fields) : item;
        const candidateValue = isRecordObject(projected)
          ? { _index: originalIndex, ...projected }
          : projected;
        const itemBudget =
          items.length === 0
            ? Math.max(
                24,
                Math.min(itemsBudget, Math.max(perItemBudget, Math.floor(itemsBudget * 0.7)))
              )
            : Math.max(24, Math.min(perItemBudget, remainingBudget));

        let fitted = fitValueForBudget({
          value: candidateValue,
          budget: itemBudget,
          valuePath: itemPath
        });
        let serialized = JSON.stringify(fitted.value);

        if (items.length === 0 && serialized.length > itemsBudget) {
          fitted = fitValueForBudget({
            value: candidateValue,
            budget: itemsBudget,
            valuePath: itemPath
          });
          serialized = JSON.stringify(fitted.value);
        }

        if (usedChars + commaCost + serialized.length > itemsBudget && items.length > 0) {
          truncatedByBudget = true;
          break;
        }

        items.push(fitted.value);
        usedChars += commaCost + serialized.length;
        if (fitted.truncated) {
          truncatedByBudget = true;
          continuePath ??= itemPath;
        }
      }

      const nextOffset = offset + items.length;
      const hasMore = nextOffset < matchedCount;
      const buildArrayResponse = (withContinuePath: boolean) =>
        JSON.stringify({
          spillId: params.spillId,
          ...(includePath && path ? { path } : {}),
          mode: 'json_array',
          totalItems,
          matchedCount,
          offset,
          returnedCount: items.length,
          truncated: truncatedByBudget || hasMore,
          ...(hasMore ? { nextOffset } : {}),
          ...(withContinuePath && continuePath ? { continuePath } : {}),
          items
        });

      const withContinue = buildArrayResponse(true);
      if (withContinue.length <= maxChars) {
        return { ok: true, response: withContinue };
      }
      const withoutContinue = buildArrayResponse(false);
      if (withoutContinue.length <= maxChars) {
        return { ok: true, response: withoutContinue };
      }
    }

    return buildMaxCharsTooSmallResult({ maxChars, spillId: params.spillId });
  }

  // 对象模式：支持 fields 投影与严格有界裁剪
  if (isRecordObject(target)) {
    const projected = fields?.length ? projectFields(target, fields) : target;
    const includePathVariants = path ? [true, false] : [false];

    for (const includePath of includePathVariants) {
      const envelopeOverhead = JSON.stringify({
        spillId: params.spillId,
        ...(includePath && path ? { path } : {}),
        mode: 'json_object',
        truncated: true,
        data: {}
      }).length;
      const rawObjectBudget = maxChars - envelopeOverhead;
      if (includePath && rawObjectBudget < 48) {
        continue;
      }
      const objectBudget = Math.max(24, rawObjectBudget);
      const fitted = fitValueForBudget({
        value: projected,
        budget: objectBudget,
        valuePath: path
      });

      const serialized = JSON.stringify({
        spillId: params.spillId,
        ...(includePath && path ? { path } : {}),
        mode: 'json_object',
        truncated: fitted.truncated,
        data: fitted.value
      });
      if (serialized.length <= maxChars) {
        return { ok: true, response: serialized };
      }
    }

    return buildMaxCharsTooSmallResult({ maxChars, spillId: params.spillId });
  }

  // 标量值（number / boolean / null）
  for (const includePath of path ? [true, false] : [false]) {
    const serialized = JSON.stringify({
      spillId: params.spillId,
      ...(includePath && path ? { path } : {}),
      mode: 'json_scalar',
      data: target
    });
    if (serialized.length <= maxChars) {
      return { ok: true, response: serialized };
    }
  }

  return buildMaxCharsTooSmallResult({ maxChars, spillId: params.spillId });
};

export type RawOutputReferencePayload =
  | {
      available: true;
      spillId: string;
      format: AgentToolOutputSpillFormat;
      bytes: number;
      hint: string;
    }
  | {
      available: false;
      reason: 'exceeds_size_limit' | 'quota_exceeded' | 'save_failed';
      message: string;
    };

const RAW_OUTPUT_REF_MARKER = '[RAW_OUTPUT_REF]';

/**
 * 将原始输出快照引用附加到压缩后的工具结果上。
 * - 若压缩结果本身是 JSON 对象（如结构摘要），作为同级 `rawOutputRef` 字段写入以保持合法 JSON；
 * - 若为纯文本，追加结构化尾部提示块，供模型与 L2 剪枝器稳定解析。
 */
export const attachSpillReference = ({
  compressed,
  saveResult
}: {
  compressed: string;
  saveResult: AgentToolOutputSpillSaveResult;
}): string => {
  const refPayload: RawOutputReferencePayload = saveResult.ok
    ? {
        available: true,
        spillId: saveResult.ref.spillId,
        format: saveResult.ref.format,
        bytes: saveResult.ref.byteLength,
        hint: 'This tool output was summarized. Call read_tool_output with this spillId to inspect specific paths, filter items, select fields, or read lines/search text without re-calling the original tool.'
      }
    : {
        available: false,
        reason: saveResult.reason,
        message: saveResult.message
      };

  const trimmed = compressed.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (isRecordObject(parsed)) {
        return JSON.stringify({
          ...parsed,
          rawOutputRef: refPayload
        });
      }
    } catch {
      // Fall through to text trailer.
    }
  }

  return `${trimmed}\n\n${RAW_OUTPUT_REF_MARKER} ${JSON.stringify(refPayload)}`;
};

/**
 * 从已落上下文的工具消息文本中提取现有 spillId，供 L2 剪枝与 checkpoint 活跃引用清单复用。
 */
export const extractSpillIdFromToolResponse = (text: string): string | undefined => {
  if (!text) return undefined;

  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (
        isRecordObject(parsed) &&
        isRecordObject(parsed.rawOutputRef) &&
        parsed.rawOutputRef.available === true &&
        typeof parsed.rawOutputRef.spillId === 'string' &&
        TOOL_OUTPUT_SPILL_ID_PATTERN.test(parsed.rawOutputRef.spillId)
      ) {
        return parsed.rawOutputRef.spillId;
      }
    } catch {
      // Ignore malformed JSON and fallback to marker scan.
    }
  }

  const markerIndex = text.lastIndexOf(RAW_OUTPUT_REF_MARKER);
  if (markerIndex >= 0) {
    const jsonPart = text.slice(markerIndex + RAW_OUTPUT_REF_MARKER.length).trim();
    try {
      const parsed = JSON.parse(jsonPart);
      if (
        isRecordObject(parsed) &&
        parsed.available === true &&
        typeof parsed.spillId === 'string' &&
        TOOL_OUTPUT_SPILL_ID_PATTERN.test(parsed.spillId)
      ) {
        return parsed.spillId;
      }
    } catch {
      // Ignore malformed trailer.
    }
  }

  const prunedMatch = text.match(/\bspillId=([a-zA-Z0-9_-]{8,64})\b/);
  if (prunedMatch?.[1] && TOOL_OUTPUT_SPILL_ID_PATTERN.test(prunedMatch[1])) {
    return prunedMatch[1];
  }

  return undefined;
};
