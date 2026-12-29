import { defaultMaxChunkSize } from '@fastgpt/global/core/dataset/training/utils';
import { getErrText } from '@fastgpt/global/common/error/utils';
import { simpleText } from '@fastgpt/global/common/string/tools';
import { getTextValidLength } from '@fastgpt/global/common/string/utils';
import { countPromptTokensInWorker } from '../../worker/countGptMessagesTokens/count';

export const CUSTOM_SPLIT_SIGN = '-----CUSTOM_SPLIT_SIGN-----';
const CODE_BLOCK_LINE_MARKER = 'CODE_BLOCK_LINE_MARKER';
const FENCE_OPEN_REGEX = /^[ \t]*(`{3,}|~{3,})(.*)$/;

class SingleCharExceedsTokenLimitError extends Error {
  constructor() {
    super('Text contains a character that exceeds the token length limit');
  }
}

class TableHeaderBudgetExceededError extends Error {
  constructor() {
    super('Markdown table header exceeds reduced section token budget');
  }
}

type InternalSplitContext = {
  countLength?: TextLengthCounter;
  /** 内部递归调用且文本已完成围栏掩码与换行规整时跳过重复预处理 */
  skipPreprocess?: boolean;
  /**
   * 为重复拼接 Markdown 标题而缩减正文 token 预算时传入未缩减的完整预算。
   * 若表头在完整预算下可保留却因标题挤占被迫丢弃，则抛出 TableHeaderBudgetExceededError，
   * 由标题层回退为“只保留一次标题 + 完整预算切分正文/表格”。
   */
  fullTokenBudgetForTableHeader?: number;
  /** withRanges 时收集每个分块在「预处理前 props.text」坐标系下的区间（拿不到则 undefined） */
  rangeSink?: Array<{ start: number; end: number } | undefined>;
};

type RangedChunk = { text: string; start?: number; end?: number };

type FenceInfo = {
  fenceChar: '`' | '~';
  fenceLen: number;
};

const stripTrailingCr = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line);

const isSingleLineFencedCodeBlock = (line: string) => {
  const trimmed = line.trim();
  const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
  if (!openMatch) return false;
  const fence = openMatch[1];
  return (
    trimmed.length >= fence.length * 2 &&
    trimmed.endsWith(fence) &&
    trimmed.indexOf(fence, fence.length) === trimmed.length - fence.length
  );
};

const parseOpeningFence = (line: string): FenceInfo | null => {
  const clean = stripTrailingCr(line);
  const openMatch = FENCE_OPEN_REGEX.exec(clean);
  if (!openMatch || isSingleLineFencedCodeBlock(clean)) return null;

  const fence = openMatch[1];
  const fenceChar = fence[0] as '`' | '~';
  if (fenceChar === '`' && openMatch[2].includes('`')) return null;

  return { fenceChar, fenceLen: fence.length };
};

const parseClosingFence = (line: string): FenceInfo | null => {
  const trimmed = line.trim();
  if (trimmed.length < 3) return null;
  const fenceChar = trimmed[0];
  if (fenceChar !== '`' && fenceChar !== '~') return null;

  for (let i = 1; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return null;
  }
  return { fenceChar, fenceLen: trimmed.length };
};

/**
 * 按围栏行规则将多行代码块内部换行替换为 CODE_BLOCK_LINE_MARKER（兼容 LF/CRLF 与嵌套长度围栏）。
 * 通过预收集闭合围栏行及其后缀最大长度 + 单调游标，在包含大量未闭合围栏时仍严格保持 O(N) 线性时间复杂度。
 */
const maskFencedCodeBlocks = (text: string): string => {
  if (!text.includes('```') && !text.includes('~~~')) return text;

  const lines = text.split('\n');
  const closersByChar: Record<'`' | '~', { index: number; len: number }[]> = {
    '`': [],
    '~': []
  };

  for (let i = 0; i < lines.length; i++) {
    const closing = parseClosingFence(lines[i]);
    if (closing) {
      closersByChar[closing.fenceChar].push({ index: i, len: closing.fenceLen });
    }
  }

  if (closersByChar['`'].length === 0 && closersByChar['~'].length === 0) return text;

  const buildSuffixMaxLen = (closers: { index: number; len: number }[]) => {
    const suffixMax = new Array<number>(closers.length);
    for (let i = closers.length - 1; i >= 0; i--) {
      suffixMax[i] =
        i === closers.length - 1 ? closers[i].len : Math.max(closers[i].len, suffixMax[i + 1]);
    }
    return suffixMax;
  };

  const suffixMaxByChar: Record<'`' | '~', number[]> = {
    '`': buildSuffixMaxLen(closersByChar['`']),
    '~': buildSuffixMaxLen(closersByChar['~'])
  };
  const cursorByChar: Record<'`' | '~', number> = { '`': 0, '~': 0 };

  const output: string[] = [];

  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const opening = parseOpeningFence(line);
    if (!opening) {
      output.push(line);
      i++;
      continue;
    }

    const closers = closersByChar[opening.fenceChar];
    const suffixMax = suffixMaxByChar[opening.fenceChar];
    let cursor = cursorByChar[opening.fenceChar];
    while (cursor < closers.length && closers[cursor].index <= i) {
      cursor++;
    }
    cursorByChar[opening.fenceChar] = cursor;

    // 后缀中不存在长度足够的闭合行：O(1) 直接降级保留原文，不再重复扫描剩余后缀。
    if (cursor >= closers.length || suffixMax[cursor] < opening.fenceLen) {
      output.push(line);
      i++;
      continue;
    }

    let matchCursor = cursor;
    while (closers[matchCursor].len < opening.fenceLen) {
      matchCursor++;
    }
    const closeIndex = closers[matchCursor].index;
    cursorByChar[opening.fenceChar] = matchCursor + 1;

    output.push(lines.slice(i, closeIndex + 1).join(CODE_BLOCK_LINE_MARKER));
    i = closeIndex + 1;
  }

  return output.join('\n');
};

/**
 * 判断预掩码后的片段是否为单个完整围栏代码块。
 * 多行代码块经 maskFencedCodeBlocks 处理后必为不含 \n 的单行且首尾围栏匹配，可 O(1) 判定。
 */
const strIsCodeBlock = (str: string): boolean => {
  const trimmed = str.trim();
  if (!trimmed || trimmed.includes('\n')) return false;
  const firstChar = trimmed[0];
  if (firstChar !== '`' && firstChar !== '~') return false;

  if (!trimmed.includes(CODE_BLOCK_LINE_MARKER)) {
    return isSingleLineFencedCodeBlock(trimmed);
  }

  const fence = firstChar.repeat(3);
  return trimmed.startsWith(fence) && trimmed.endsWith(fence);
};

/**
 * 计算前缀拼接到正文前面时的真实 token 开销。
 * countPromptTokensInWorker 会对入参做 trim()，直接统计以换行结尾的标题或表头会漏算尾随换行 token，
 * 导致后续每个正文块拼接前缀后系统性超 1 token 触发重切。
 */
const getPrefixTokenOverhead = (prefix: string, countLength: TextLengthCounter) =>
  prefix.endsWith('\n') ? countLength(`${prefix}a`) - countLength('a') : countLength(prefix);

export type SplitProps = {
  text: string;
  chunkSize: number;

  paragraphChunkDeep?: number; // Paragraph deep
  paragraphChunkMinSize?: number; // Paragraph min size, if too small, it will merge

  maxSize?: number;
  overlapRatio?: number;
  customReg?: string[];
  lengthUnit?: 'char' | 'token';
  maxChunks?: number;
  /** 返回每个分块在原文中的字符区间（默认不返回；拿不到区间的块为 undefined） */
  withRanges?: boolean;
};
export type TextSplitProps = Omit<SplitProps, 'text' | 'chunkSize'> & {
  chunkSize?: number;
};

export type SplitResponse = {
  chunks: string[];
  chars: number;
  /** withRanges 时的每块原文区间（与 chunks 对齐；无法确定时为 undefined） */
  ranges?: Array<{ start: number; end: number } | undefined>;
};

type TextLengthCounter = (text: string) => number;
type SplitTextByLengthLimit = (props: {
  text: string;
  maxLength: number;
  stepLength: number;
  countLength: TextLengthCounter;
  maxChunks?: number;
  /** 可选输出：每片在 text 中的 UTF-16 起始偏移（与返回数组对齐） */
  offsets?: number[];
}) => string[];

const assertChunkLimit = (count: number, maxChunks?: number) => {
  if (maxChunks !== undefined && count > maxChunks) {
    throw new Error(`Text split exceeds the maximum chunk count of ${maxChunks}`);
  }
};

const pushChunks = (target: string[], items: string[], maxChunks?: number) => {
  assertChunkLimit(target.length + items.length, maxChunks);
  target.push(...items);
};

const countOccurrencesUpTo = (text: string, search: string, limit: number) => {
  let count = 0;
  let start = 0;

  while (start <= text.length) {
    const index = text.indexOf(search, start);
    if (index === -1) return count;
    count++;
    if (count >= limit) return count;
    start = index + search.length;
  }

  return count;
};

const countRegexMatchesUpTo = (text: string, expression: RegExp, limit: number) => {
  const regex = new RegExp(expression.source, expression.flags);
  let count = 0;

  if (!regex.global) {
    return regex.test(text) ? 1 : 0;
  }

  while (count < limit) {
    const match = regex.exec(text);
    if (!match) return count;

    count++;
    if (match[0].length === 0) regex.lastIndex++;
  }

  return count;
};

const splitTextByCharLengthLimit: SplitTextByLengthLimit = ({
  text,
  maxLength,
  stepLength,
  maxChunks,
  offsets
}) => {
  const chunks: string[] = [];
  const chunkLength = Math.max(1, Math.floor(maxLength));
  const chunkStep = Math.max(1, Math.floor(stepLength));
  // 某一片覆盖到文本末尾即停止：再按步长前进只会产出完全落在该片重叠区内的重复尾片。
  const chunkCount = (() => {
    if (text.length === 0) return 0;
    if (text.length <= chunkLength) return 1;
    return Math.ceil((text.length - chunkLength) / chunkStep) + 1;
  })();
  assertChunkLimit(chunkCount, maxChunks);

  for (let i = 0; i < chunkCount; i++) {
    offsets?.push(i * chunkStep);
    chunks.push(text.slice(i * chunkStep, i * chunkStep + chunkLength));
  }

  return chunks;
};

const getMaxPrefixEndByLength = ({
  textChars,
  start,
  maxLength,
  countLength
}: {
  textChars: string[];
  start: number;
  maxLength: number;
  countLength: TextLengthCounter;
}) => {
  if (start >= textChars.length || maxLength <= 0) return start;

  let bestEnd = start;
  let probeEnd = Math.min(textChars.length, start + Math.max(1, Math.floor(maxLength)));
  let exceeded = false;

  while (probeEnd <= textChars.length) {
    const candidate = textChars.slice(start, probeEnd).join('');
    if (countLength(candidate) > maxLength) {
      exceeded = true;
      break;
    }

    bestEnd = probeEnd;
    if (probeEnd === textChars.length) return probeEnd;

    const currentSpan = probeEnd - start;
    probeEnd = Math.min(textChars.length, start + currentSpan * 2);
  }

  if (!exceeded) return bestEnd;

  let left = bestEnd + 1;
  let right = probeEnd - 1;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const candidate = textChars.slice(start, mid).join('');

    if (countLength(candidate) <= maxLength) {
      bestEnd = mid;
      left = mid + 1;
    } else {
      right = mid - 1;
    }
  }

  return bestEnd;
};

/**
 * 从文本开头取不超过指定长度的最长前缀。
 *
 * token 模式下字符数和 token 数没有固定比例，不能直接用字符下标推算边界；
 * 这里用二分查找减少 tokenizer 调用次数，并通过 Array.from 按 Unicode code point
 * 切分，避免把代理对字符截断成非法字符串。
 *
 * 如果单个 code point 都超过 maxLength，会返回空字符串，由调用方决定是报错还是降级。
 */
export const getMaxPrefixByLength = ({
  text,
  maxLength,
  countLength
}: {
  text: string;
  maxLength: number;
  countLength: TextLengthCounter;
}) => {
  const textChars = Array.from(text);
  const bestEnd = getMaxPrefixEndByLength({
    textChars,
    start: 0,
    maxLength,
    countLength
  });

  return textChars.slice(0, bestEnd).join('');
};

/**
 * 从文本结尾取不超过指定长度的最长后缀。
 *
 * 该函数专门服务于 overlap：下一块应复用上一块断点附近的尾部上下文，而不是上一块
 * 开头内容。和前缀查找一样，这里按 Unicode code point 二分，避免 token 模式下用
 * 字符长度误判边界或截断代理对字符。
 *
 * maxLength 小于等于 0 时没有可用 overlap 预算，直接返回空字符串。
 */
export const getMaxSuffixByLength = ({
  text,
  maxLength,
  countLength
}: {
  text: string;
  maxLength: number;
  countLength: TextLengthCounter;
}) => {
  if (!text || maxLength <= 0) return '';
  if (countLength(text) <= maxLength) return text;

  const textChars = Array.from(text);
  let left = 0;
  let right = textChars.length - 1;
  let bestStart = textChars.length;

  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    const candidate = textChars.slice(mid).join('');

    if (countLength(candidate) <= maxLength) {
      bestStart = mid;
      right = mid - 1;
    } else {
      left = mid + 1;
    }
  }

  return textChars.slice(bestStart).join('');
};

const splitTextByCounterLengthLimit: SplitTextByLengthLimit = ({
  text,
  maxLength,
  stepLength,
  countLength,
  maxChunks,
  offsets
}) => {
  if (!text) return [];
  if (!Number.isFinite(maxLength) || maxLength <= 0) return [text];

  const chunks: string[] = [];
  const textChars = Array.from(text);
  // code point 下标 → UTF-16 偏移（offsets 需要）
  const utf16Offsets: number[] = [0];
  if (offsets) {
    for (const ch of textChars) utf16Offsets.push(utf16Offsets[utf16Offsets.length - 1] + ch.length);
  }
  let start = 0;
  // token 模式下 overlap 也必须按同一个计数器计算，不能退回字符长度。
  const overlapLength = Math.max(0, maxLength - Math.max(1, stepLength));

  while (start < textChars.length) {
    // 指针只在当前 chunk 附近做指数探测和二分，不再重复 tokenize 完整剩余文本。
    const end = getMaxPrefixEndByLength({
      textChars,
      start,
      maxLength,
      countLength
    });
    const safeText = textChars.slice(start, end).join('');
    if (!safeText) {
      throw new SingleCharExceedsTokenLimitError();
    }

    offsets?.push(utf16Offsets[start] ?? 0);
    pushChunks(chunks, [safeText], maxChunks);
    if (end >= textChars.length) break;

    let nextStart = end;

    if (overlapLength > 0) {
      const overlapText = getMaxSuffixByLength({
        text: safeText,
        maxLength: overlapLength,
        countLength
      });
      nextStart = end - Array.from(overlapText).length;
    }

    // 极端情况下 overlap 可能导致没有推进，直接丢弃 overlap 保证循环收敛。
    start = nextStart <= start ? end : nextStart;
  }

  return chunks;
};

/**
 * 给文本拼上固定前缀（Markdown 标题链或表头），并按拼接后的实际长度控制每片上限。
 *
 * 超出 maxLength 时按 Unicode code point 做指数探测与二分切分；若前缀加上单个 code point
 * 仍超过 maxLength，返回 undefined 交由调用方执行降级切分，保证循环收敛且不丢失正文。
 */
const splitTextWithPrefixLimit = ({
  text,
  prefix,
  maxLength,
  countLength,
  maxChunks
}: {
  text: string;
  prefix: string;
  maxLength: number;
  countLength: TextLengthCounter;
  maxChunks?: number;
}): string[] | undefined => {
  if (!text) return [];
  const combined = `${prefix}${text}`;
  if (countLength(combined) <= maxLength) {
    return [combined];
  }

  const textChars = Array.from(text);
  const countWithPrefix: TextLengthCounter = (piece) => countLength(`${prefix}${piece}`);
  const result: string[] = [];

  for (let start = 0; start < textChars.length; ) {
    const end = getMaxPrefixEndByLength({
      textChars,
      start,
      maxLength,
      countLength: countWithPrefix
    });
    if (end <= start) return undefined;

    const piece = textChars.slice(start, end).join('');
    pushChunks(result, [`${prefix}${piece}`], maxChunks);
    start = end;
  }

  return result;
};

/**
 * 返回本次切分使用的长度计数器。
 *
 * token 模式下，同一段文本在一次切分里会被反复计数：Markdown 每一层标题、代码块和表格
 * 步骤都会先统计一次整段正文，上一项的 newText 也会在下一项作为 lastText 再统计一次。
 * tokenizer 编码远比字符计数昂贵，所以在单次切分内按文本缓存 token 数；计数是纯函数，
 * 缓存不会改变切分结果。每个计数器最多缓存 10000 项，满额后按写入顺序淘汰最早的 100 项，
 * 避免大文本切分时持续保留中间候选文本。字符模式计数本身很便宜，直接使用原函数。
 */
const getTextLengthCounter = (props: SplitProps): TextLengthCounter => {
  if (props.lengthUnit !== 'token') return getTextValidLength;

  const maxCacheEntries = 10000;
  const cacheEvictionBatchSize = 100;
  const tokenCountCache = new Map<string, number>();
  return (text) => {
    const cached = tokenCountCache.get(text);
    if (cached !== undefined) return cached;

    const count = countPromptTokensInWorker(text);

    // 重复计数通常发生在相邻步骤，保留近期写入的文本即可，无需在每次命中时调整顺序。
    if (tokenCountCache.size >= maxCacheEntries) {
      for (const key of tokenCountCache.keys()) {
        tokenCountCache.delete(key);
        if (tokenCountCache.size <= maxCacheEntries - cacheEvictionBatchSize) break;
      }
    }
    tokenCountCache.set(text, count);
    return count;
  };
};

const getSplitTextByLengthLimit = (props: SplitProps): SplitTextByLengthLimit =>
  props.lengthUnit === 'token' ? splitTextByCounterLengthLimit : splitTextByCharLengthLimit;

// 判断字符串是否为markdown的表格形式
const strIsMdTable = (str: string) => {
  // 检查是否包含表格分隔符 |
  if (!str.includes('|')) {
    return false;
  }

  const lines = str.split('\n');

  // 检查表格是否至少有两行
  if (lines.length < 2) {
    return false;
  }

  // 检查表头行是否包含 |
  const headerLine = lines[0].trim();
  if (!headerLine.startsWith('|') || !headerLine.endsWith('|')) {
    return false;
  }

  // 检查分隔行是否由 | 和 - 组成
  const separatorLine = lines[1].trim();
  const separatorRegex = /^(\|[\s:]*-+[\s:]*)+\|$/;
  if (!separatorRegex.test(separatorLine)) {
    return false;
  }

  // 检查数据行是否包含 |
  for (let i = 2; i < lines.length; i++) {
    const dataLine = lines[i].trim();
    if (dataLine && (!dataLine.startsWith('|') || !dataLine.endsWith('|'))) {
      return false;
    }
  }

  return true;
};
const markdownTableSplit = (props: SplitProps, context?: InternalSplitContext): SplitResponse => {
  const { text = '', chunkSize, maxSize = defaultMaxChunkSize, maxChunks } = props;
  const countLength = context?.countLength ?? getTextLengthCounter(props);
  const splitTextByLengthLimit = getSplitTextByLengthLimit(props);

  // split by rows
  const splitText2Lines = text.split('\n').filter((line) => line.trim());

  // withRanges：记录保留行在 props.text 中的起点（与 splitText2Lines 对齐）
  const lineOffsets: number[] = [];
  if (props.withRanges) {
    let lineCursor = 0;
    for (const line of text.split('\n')) {
      if (line.trim()) lineOffsets.push(lineCursor);
      lineCursor += line.length + 1;
    }
  }

  // If there are not enough rows to form a table, return directly
  if (splitText2Lines.length < 2) {
    return {
      chunks: [text],
      chars: text.length,
      ...(props.withRanges ? { ranges: [{ start: 0, end: text.length }] } : {})
    };
  }

  const header = splitText2Lines[0];
  const mdSplitString = splitText2Lines[1];

  const chunks: string[] = [];
  const defaultChunk = `${header}
${mdSplitString}
`;
  let chunk = defaultChunk;

  // 只有表头和分隔行，没有数据行的 markdown table 不生成分块。
  // 这种 chunk 没有可检索内容，继续入库只会生成空语义索引。
  if (splitText2Lines.length === 2) {
    return { chunks: [], chars: 0, ...(props.withRanges ? { ranges: [] } : {}) };
  }

  const chunkRanges: Array<{ start: number; end: number } | undefined> = [];
  const pushTableChunks = (
    items: string[],
    itemRanges: Array<{ start: number; end: number } | undefined>
  ) => {
    pushChunks(chunks, items, maxChunks);
    if (props.withRanges) chunkRanges.push(...itemRanges);
  };

  const lineOffsetFor = (lineIndex: number): number | undefined =>
    props.withRanges ? lineOffsets[lineIndex] : undefined;

  // 当前累积块覆盖的行区间（首个分块含表头行，初始 start 取表头起点；推出后重置）
  let chunkStart: number | undefined = lineOffsetFor(0);
  let chunkEnd: number | undefined;
  const currentChunkRange = (): { start: number; end: number } | undefined =>
    chunkStart !== undefined && chunkEnd !== undefined && chunkEnd > chunkStart
      ? { start: chunkStart, end: chunkEnd }
      : undefined;

  // 单行被再切分时的区间：pieces 是该行的子串（表头前缀忽略），按顺序在该行内定位
  const linePieceRanges = (
    line: string,
    lineOffset: number,
    pieces: string[]
  ): Array<{ start: number; end: number } | undefined> => {
    let cursorInLine = 0;
    return pieces.map((piece) => {
      const probe = piece.startsWith(defaultChunk) ? piece.slice(defaultChunk.length) : piece;
      if (!probe) return undefined;
      const at = line.indexOf(probe, cursorInLine);
      if (at < 0) return undefined;
      cursorInLine = at + probe.length;
      return { start: lineOffset + at, end: lineOffset + at + probe.length };
    });
  };

  /**
   * 表头预算不足时的降级：不再拼回表头，直接按长度安全切分，保证内容不丢且每块不超过上限。
   * 仅含表头的分块没有可检索内容，因此不产出（与上面“只有表头无数据行”返回空分块的处理一致）。
   */
  const splitWithoutHeader = (text: string) =>
    splitTextByLengthLimit({
      text,
      maxLength: chunkSize,
      stepLength: chunkSize,
      countLength,
      maxChunks
    });

  const defaultChunkLength =
    props.lengthUnit === 'token'
      ? getPrefixTokenOverhead(defaultChunk, countLength)
      : countLength(defaultChunk);

  const fullTableBudget = context?.fullTokenBudgetForTableHeader;
  const canPreserveHeaderUnderFullBudget =
    props.lengthUnit === 'token' &&
    fullTableBudget !== undefined &&
    fullTableBudget > chunkSize &&
    defaultChunkLength < fullTableBudget;

  const fallbackWithoutHeader = (line: string) => {
    if (canPreserveHeaderUnderFullBudget) {
      throw new TableHeaderBudgetExceededError();
    }
    return splitWithoutHeader(line);
  };

  /**
   * token 模式下表格行拆分后还要补回表头；复用前缀长度二分兜底，
   * 避免只按行内容拆分后拼回表头超出 embedding 上限。
   */
  const splitTextWithHeaderLimit = (text: string) =>
    splitTextWithPrefixLimit({
      text,
      prefix: defaultChunk,
      maxLength: chunkSize,
      countLength,
      maxChunks
    }) ?? fallbackWithoutHeader(text);

  const splitTableLineWithHeader = (line: string) => {
    const contentChunkSize = chunkSize - defaultChunkLength;
    // 表头（含分隔行）本身就超出 chunk 预算：无法再拼回表头，退化为按长度安全切分该行内容。
    if (contentChunkSize <= 0) {
      return fallbackWithoutHeader(line);
    }

    let lineChunks: string[];
    try {
      lineChunks = splitCommonChunks(
        {
          ...props,
          text: line,
          chunkSize: contentChunkSize,
          maxSize: Math.min(maxSize, contentChunkSize)
        },
        { countLength }
      )
        .map((item) => item.replaceAll(CODE_BLOCK_LINE_MARKER, '\n').trim())
        .filter(Boolean);
    } catch (err) {
      // 表头占满几乎全部预算导致剩余预算小于单字符 token 数时，退化为不带表头按完整预算切分。
      if (err instanceof SingleCharExceedsTokenLimitError) {
        return fallbackWithoutHeader(line);
      }
      throw err;
    }

    return lineChunks.flatMap(splitTextWithHeaderLimit);
  };

  for (let i = 2; i < splitText2Lines.length; i++) {
    const chunkLength = countLength(chunk);
    const nextLineLength = countLength(splitText2Lines[i]);

    if (props.lengthUnit === 'token' && defaultChunkLength + nextLineLength > chunkSize) {
      if (chunk !== defaultChunk) {
        pushTableChunks([chunk], [currentChunkRange()]);
      }

      const linePieces = splitTableLineWithHeader(splitText2Lines[i]);
      pushTableChunks(
        linePieces,
        lineOffsetFor(i) !== undefined
          ? linePieceRanges(splitText2Lines[i], lineOffsetFor(i)!, linePieces)
          : linePieces.map(() => undefined)
      );
      chunk = defaultChunk;
      chunkStart = undefined;
      chunkEnd = undefined;
      continue;
    }

    // Over size
    if (chunkLength + nextLineLength > chunkSize) {
      // 单行非常的长，直接分割
      if (chunkLength > maxSize) {
        const newChunks = commonSplit({
          ...props,
          text: chunk.replace(defaultChunk, '').trim()
        }).chunks;
        pushTableChunks(
          newChunks,
          newChunks.map(() => undefined)
        );
      } else if (chunk !== defaultChunk) {
        // 第一条表格数据行就超过 chunkSize 时，chunk 仍然只有表头。
        // 这时不能先推出 header-only chunk，否则会生成没有可检索内容的分块。
        pushTableChunks([chunk], [currentChunkRange()]);
      }

      chunk = defaultChunk;
      chunkStart = undefined;
      chunkEnd = undefined;
    }
    chunk += `${splitText2Lines[i]}\n`;
    if (chunkStart === undefined) chunkStart = lineOffsetFor(i);
    chunkEnd = lineOffsetFor(i) !== undefined ? lineOffsetFor(i)! + splitText2Lines[i].length : undefined;
  }

  if (chunk && (chunk !== defaultChunk || chunks.length === 0)) {
    pushTableChunks([chunk], [currentChunkRange()]);
  }

  return {
    chunks,
    chars: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
    ...(props.withRanges ? { ranges: chunkRanges } : {})
  };
};

/* 
  1. 自定义分隔符：不需要重叠，不需要小块合并
  2. Markdown 标题：不需要重叠；标题嵌套共享，需要小块合并
  3. 特殊 markdown 语法：不需要重叠，需要小块合并
  4. 段落：尽可能保证它是一个完整的段落。
  5. 标点分割：重叠
*/
const splitCommonChunks = (props: SplitProps, context?: InternalSplitContext): string[] => {
  const {
    text: rawText = '',
    chunkSize,
    paragraphChunkDeep = 5,
    paragraphChunkMinSize = 100,
    maxSize = defaultMaxChunkSize,
    overlapRatio = 0.15,
    customReg = [],
    maxChunks
  } = props;

  if (!Number.isFinite(chunkSize) || chunkSize <= 0) {
    throw new Error('Chunk size must be a positive finite number');
  }
  if (!Number.isFinite(overlapRatio) || overlapRatio < 0 || overlapRatio >= 1) {
    throw new Error('Overlap ratio must be greater than or equal to 0 and less than 1');
  }
  if (maxChunks !== undefined && (!Number.isInteger(maxChunks) || maxChunks <= 0)) {
    throw new Error('Maximum chunk count must be a positive integer');
  }

  customReg.forEach((reg) => {
    if (
      reg
        .replace(/\\n/g, '\n')
        .split('|')
        .some((item) => item.length === 0)
    ) {
      throw new Error('Custom split separators cannot be empty');
    }
  });
  const countLength = context?.countLength ?? getTextLengthCounter(props);
  const splitTextByLengthLimit = getSplitTextByLengthLimit(props);
  const isTokenMode = props.lengthUnit === 'token';
  const tokenHardLimit = maxSize;
  const tokenTargetLimit = Math.min(chunkSize, maxSize);
  let text = rawText;

  const splitMarker = 'SPLIT_HERE_SPLIT_HERE';
  const codeBlockMarker = CODE_BLOCK_LINE_MARKER;
  const overlapLen = Math.round(chunkSize * overlapRatio);
  // 代码块需要尽量保留完整性，但不能直接使用模型 maxSize，否则大段正文包在 ```json/markdown``` 中会绕过 chunkSize 形成超大分块。
  const maxCodeBlockChunks = 4;
  const codeBlockMaxLen = Math.min(maxSize, chunkSize * maxCodeBlockChunks);

  if (!context?.skipPreprocess) {
    // 特殊模块处理
    // 1. 代码块处理 - 按围栏行规则将代码块内部换行替换为 codeBlockMarker
    text = maskFencedCodeBlocks(text);

    // replace invalid \n
    text = text.replace(/(\r?\n|\r){3,}/g, '\n\n\n');
  }

  // 预处理会改变文本长度（代码块行标记 22 字符 / 连续换行压缩）：withRanges 时构建「预处理后 → props.text」的偏移映射
  let processedOffsetMap: number[] | undefined;
  let offsetMapUnusable = false;
  if (props.withRanges && text !== rawText) {
    const map = new Array<number>(text.length + 1);
    let matched = true;
    let ri = 0;
    for (let j = 0; j < text.length; j++) {
      // 代码块标记（预处理把换行换成了 marker）必须先于「跳过换行」判断：
      // 否则 while 会把原换行跳过去，标记就落到下一行首字，区间多吞一个换行 + 下一行首字。
      if (text.startsWith(codeBlockMarker, j)) {
        map[j] = ri;
        for (let k = 1; k < codeBlockMarker.length; k++) map[j + k] = ri;
        j += codeBlockMarker.length - 1;
        if (rawText[ri] === '\r') ri++;
        if (rawText[ri] === '\n') ri++;
        continue;
      }
      while (
        ri < rawText.length &&
        rawText[ri] !== text[j] &&
        (rawText[ri] === '\n' || rawText[ri] === '\r')
      ) {
        ri++;
      }
      if (ri < rawText.length && rawText[ri] === text[j]) {
        map[j] = ri;
        ri++;
        continue;
      }
      matched = false;
      break;
    }
    if (matched) {
      map[text.length] = rawText.length;
      processedOffsetMap = map;
    } else {
      offsetMapUnusable = true;
    }
  }

  const toRawRange = (start: number, end: number): { start: number; end: number } | undefined => {
    if (offsetMapUnusable) return undefined;
    if (!processedOffsetMap) return { start, end };
    const rawStart = processedOffsetMap[start];
    const rawLast = end - 1 >= 0 ? processedOffsetMap[end - 1] : undefined;
    if (rawStart === undefined || rawLast === undefined) return undefined;
    const rawEnd = rawLast + 1;
    if (rawEnd <= rawStart) return undefined;
    return { start: rawStart, end: rawEnd };
  };

  const pushRanged = (target: RangedChunk[], items: RangedChunk[], limit?: number) => {
    if (limit !== undefined) assertChunkLimit(target.length + items.length, limit);
    target.push(...items);
  };

  // The larger maxLen is, the next sentence is less likely to trigger splitting
  const customRegLen = customReg.length;
  const markdownIndex = paragraphChunkDeep - 1;
  const forbidOverlapIndex = customRegLen + markdownIndex + 4;

  const markdownHeaderRules = ((deep?: number): { reg: RegExp; maxLen: number }[] => {
    if (!deep || deep === 0) return [];

    const maxDeep = Math.min(deep, 8); // Maximum 8 levels
    const rules: { reg: RegExp; maxLen: number }[] = [];

    for (let i = 1; i <= maxDeep; i++) {
      const hashSymbols = '#'.repeat(i);
      rules.push({
        reg: new RegExp(`^(${hashSymbols}\\s[^\\n]+\\n)`, 'gm'),
        maxLen: chunkSize
      });
    }

    return rules;
  })(paragraphChunkDeep);

  const stepReges: { reg: RegExp | string; maxLen: number; isCodeBlockStep?: boolean }[] = [
    ...customReg.map((text) => ({
      reg: text.replace(/\\n/g, '\n'),
      maxLen: maxSize
    })),
    ...markdownHeaderRules,

    // 代码块需要独立成段，避免吞掉前面大段正文；短代码块仍尽量保持完整。
    { reg: '', maxLen: codeBlockMaxLen, isCodeBlockStep: true },
    // HTML Table tag 尽可能保障完整
    {
      reg: /(\n\|(?:[^\n|]*\|)+\n\|(?:[:\-\s]*\|)+\n(?:\|(?:[^\n|]*\|)*(?:\n|$))*)/g,
      maxLen: chunkSize
    }, // Markdown Table 尽可能保证完整性
    { reg: /(\n{2,})/g, maxLen: chunkSize },
    { reg: /([\n])/g, maxLen: chunkSize },
    // ------ There's no overlap on the top
    { reg: /([。]|([a-zA-Z])\.\s)/g, maxLen: chunkSize },
    { reg: /([！]|!\s)/g, maxLen: chunkSize },
    { reg: /([？]|\?\s)/g, maxLen: chunkSize },
    { reg: /([；]|;\s)/g, maxLen: chunkSize },
    { reg: /([，]|,\s)/g, maxLen: chunkSize }
  ];

  const checkIsCustomStep = (step: number) => step < customRegLen;
  const checkIsMarkdownSplit = (step: number) =>
    step >= customRegLen && step <= markdownIndex + customRegLen;
  const checkForbidOverlap = (step: number) => step <= forbidOverlapIndex;

  /**
   * 代码块步骤：复用与预处理、单块判定一致的 strIsCodeBlock 围栏行规则按行拆分，
   * 避免行内 ``` / ~~~ 字面量截断代码块，同时按真实非空片段数执行 maxChunks 校验。
   */
  const splitByCodeBlocks = (input: string, maxLen: number) => {
    if (!input.includes('```') && !input.includes('~~~')) {
      return input.trim() ? [{ text: input, title: '', chunkMaxSize: chunkSize, start: 0 }] : [];
    }

    const lines = input.split('\n');
    const items: { text: string; title: string; chunkMaxSize: number; start?: number }[] = [];
    let bufferLines: string[] = [];

    const flushBuffer = () => {
      if (bufferLines.length === 0) return;
      const chunkText = bufferLines.join('\n');
      bufferLines = [];
      if (chunkText.trim()) {
        items.push({ text: chunkText, title: '', chunkMaxSize: chunkSize });
        assertChunkLimit(items.length, maxChunks);
      }
    };

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!strIsCodeBlock(line)) {
        bufferLines.push(line);
        continue;
      }

      const prefix = (() => {
        if (bufferLines.length === 0) return i > 0 ? '\n' : '';
        const bufText = bufferLines.join('\n');
        if (!bufText.trim()) {
          bufferLines = [];
          return `${bufText}\n`;
        }
        flushBuffer();
        return '\n';
      })();

      items.push({ text: `${prefix}${line}`, title: '', chunkMaxSize: maxLen });
      assertChunkLimit(items.length, maxChunks);
    }

    flushBuffer();
    // 顺序回查每段在原始 input 里的起点（段为原文切片；无法对齐则保持 undefined）
    if (props.withRanges) {
      let cursor = 0;
      for (const item of items) {
        const probe = item.text.trimStart();
        const at = probe ? input.indexOf(probe, cursor) : -1;
        if (at >= 0) {
          // item.text 带前缀（'\n' 或前导空白）：起点要往回退 prefix 长度
          item.start = Math.max(0, at - (item.text.length - probe.length));
          cursor = at + probe.length;
        }
      }
    }
    return items;
  };

  // if use markdown title split, Separate record title
  const getSplitTexts = ({ text, step }: { text: string; step: number }) => {
    if (step >= stepReges.length) {
      return [
        {
          text,
          title: '',
          chunkMaxSize: chunkSize,
          start: 0
        }
      ];
    }

    const isCustomStep = checkIsCustomStep(step);
    const isMarkdownSplit = checkIsMarkdownSplit(step);

    const { reg, maxLen, isCodeBlockStep } = stepReges[step];
    if (isCodeBlockStep) {
      return splitByCodeBlocks(text, maxLen);
    }

    // 自定义分隔符步：正文与区间必须同一口径。
    // 正文按配置顺序逐个 replaceAll（左到右非重叠），这里单遍手工扫描同一语义，同时记录
    // 「当前串下标 → 原文下标」映射（替换进去的 splitMarker 字符记 -1），按 marker 切段后直接取段起点，
    // 不再另起正则重扫原文（分隔符互相重叠时两套口径会错位，首块会借到后文同文段的页码）。
    let customOrigin: number[] | undefined;

    const replaceText = (() => {
      if (typeof reg === 'string') {
        if (isCustomStep) {
          const seps = reg.split('|');
          const marker = splitMarker;
          // work[i] 对应原文 origin[i]；origin[i] < 0 表示该字符是被替换进去的 marker
          let work = text;
          let origin = Array.from({ length: text.length }, (_, i) => i);

          seps.forEach((sep) => {
            if (maxChunks !== undefined) {
              const occurrenceCount = countOccurrencesUpTo(work, sep, maxChunks);
              assertChunkLimit(occurrenceCount + 1, maxChunks);
            }

            const next: string[] = [];
            const nextOrigin: number[] = [];
            let i = 0;
            while (i < work.length) {
              if (work.startsWith(sep, i)) {
                next.push(marker);
                for (let k = 0; k < marker.length; k++) nextOrigin.push(-1);
                i += sep.length;
                continue;
              }
              next.push(work[i]);
              nextOrigin.push(origin[i]);
              i++;
            }
            work = next.join('');
            origin = nextOrigin;
          });

          customOrigin = origin;
          return work;
        }

        let tmpText = text;
        reg.split('|').forEach((itemReg) => {
          if (maxChunks !== undefined) {
            const occurrenceCount = countOccurrencesUpTo(tmpText, itemReg, maxChunks);
            assertChunkLimit(occurrenceCount + 1, maxChunks);
          }

          tmpText = tmpText.replaceAll(
            itemReg,
            (() => {
              if (isMarkdownSplit) return `${splitMarker}$1`;
              return `$1${splitMarker}`;
            })()
          );
        });
        return tmpText;
      }

      if (maxChunks !== undefined) {
        const matchCount = countRegexMatchesUpTo(text, reg, maxChunks);
        assertChunkLimit(matchCount + 1, maxChunks);
      }

      return text.replace(
        reg,
        (() => {
          if (isCustomStep) return splitMarker;
          if (isMarkdownSplit) return `${splitMarker}$1`;
          return `$1${splitMarker}`;
        })()
      );
    })();

    if (maxChunks !== undefined) {
      const markerCount = countOccurrencesUpTo(replaceText, splitMarker, maxChunks);
      assertChunkLimit(markerCount + 1, maxChunks);
    }

    // 自定义分隔符步：按 marker 切段时同步记录每段在 replaceText 中的起点，
    // 再经 customOrigin 映射回原文（前缀里含被替换掉的 marker → 段起点不可确定，记 undefined）。
    const customSegments: Array<{ text: string; rawStart: number | undefined }> = [];
    {
      const origin = customOrigin;
      let segStart = 0;
      for (;;) {
        const at = replaceText.indexOf(splitMarker, segStart);
        const part = at >= 0 ? replaceText.slice(segStart, at) : replaceText.slice(segStart);
        if (part.trim()) {
          const rawStart = origin?.[segStart];
          customSegments.push({
            text: part,
            rawStart: rawStart !== undefined && rawStart >= 0 ? rawStart : undefined
          });
        }
        if (at < 0) break;
        segStart = at + splitMarker.length;
      }
    }
    const splitTexts = customSegments.map((segment) => segment.text);
    let customSegCursor = 0;

    // split 丢了位置：按顺序回查每段在原始 text 中的起点（段与原文顺序一致，title 留在原处）
    let cursor = 0;
    return splitTexts
      .map((part) => {
        const matchTitle = isMarkdownSplit ? part.match(reg)?.[0] || '' : '';
        // 如果一个分块没有匹配到，则使用默认块大小，否则使用最大块大小
        const chunkMaxSize = (() => {
          if (isCustomStep) return maxLen;
          return part.match(reg) === null ? chunkSize : maxLen;
        })();
        const body = isMarkdownSplit ? part.replace(matchTitle, '') : part;

        let start: number | undefined;
        if (props.withRanges) {
          if (isCustomStep) {
            // 自定义分隔符：直接取单遍扫描得到的段起点
            const segment = customSegments[customSegCursor++];
            start = segment?.rawStart;
          } else {
            const probe = matchTitle + body;
            const at = probe ? text.indexOf(probe, cursor) : -1;
            if (at >= 0) {
              start = at + matchTitle.length;
              cursor = at + probe.length;
            }
          }
        }

        return {
          text: body,
          title: matchTitle,
          chunkMaxSize,
          start
        };
      })
      .filter((item) => !!item.title || !!item.text?.trim());
  };

  /* Gets the overlap at the end of a text as the beginning of the next block */
  const getOneTextOverlapText = ({ text, step }: { text: string; step: number }): string => {
    const forbidOverlap = checkForbidOverlap(step);
    const maxOverlapLen = chunkSize * 0.4;

    // step >= stepReges.length: Do not overlap incomplete sentences
    if (forbidOverlap || overlapLen === 0 || step >= stepReges.length) return '';

    const splitTexts = getSplitTexts({ text, step });
    let overlayText = '';

    for (let i = splitTexts.length - 1; i >= 0; i--) {
      const currentText = splitTexts[i].text;
      const newText = currentText + overlayText;
      const newTextLen = countLength(newText);

      if (newTextLen > overlapLen) {
        if (newTextLen > maxOverlapLen) {
          const text = getOneTextOverlapText({ text: newText, step: step + 1 });
          return text || overlayText;
        }
        return newText;
      }

      overlayText = newText;
    }
    return overlayText;
  };

  const splitSingleTitleChunks = (title: string, remainingMaxChunks?: number): string[] => {
    if (!isTokenMode || countLength(title) <= tokenHardLimit) {
      return [title];
    }
    return splitTextByLengthLimit({
      text: title,
      maxLength: tokenTargetLimit,
      stepLength: tokenTargetLimit,
      countLength,
      maxChunks: remainingMaxChunks
    });
  };

  /**
   * token 模式下在最深标题层统一拼回标题链并控制每片不超过 maxSize。
   * 标题链可重复时先扣减标题预算切正文，再用前缀二分兜底 BPE 拼接边界；
   * 标题链占满预算、挤掉原本可保留的表头或导致剩余预算容不下单个字符时，
   * 降级为只保留一次标题并与正文按完整预算切分。
   */
  const splitTitledSectionInTokenMode = ({
    bodyText,
    fullTitle,
    remainingMaxChunks
  }: {
    bodyText: string;
    fullTitle: string;
    remainingMaxChunks?: number;
  }): RangedChunk[] => {
    const trimmedBody = bodyText.trim();
    if (!trimmedBody) {
      return splitSingleTitleChunks(fullTitle, remainingMaxChunks).map((t) => ({ text: t }));
    }

    // 表格小节（无论标题与表格间是否有空行）去除前导空行以便进入 markdownTableSplit 保留表头。
    const normalizedBody = strIsMdTable(trimmedBody) ? bodyText.trimStart() : bodyText;
    // 正文区间相对 bodyText 的偏移（normalizedBody 可能去掉了前导空白）
    const bodyBase = bodyText.length - normalizedBody.length;
    const titleLen = getPrefixTokenOverhead(fullTitle, countLength);
    const bodyChunkBudget = tokenTargetLimit - titleLen;
    const bodyMaxBudget = tokenHardLimit - titleLen;

    const titledChunks = (() => {
      if (bodyChunkBudget <= 0 || bodyMaxBudget <= 0) return undefined;

      const bodyRangeSink: Array<{ start: number; end: number } | undefined> = [];
      let bodyChunks: string[];
      try {
        bodyChunks = splitCommonChunks(
          {
            ...props,
            text: normalizedBody,
            chunkSize: bodyChunkBudget,
            maxSize: bodyMaxBudget,
            paragraphChunkDeep: 0,
            customReg: [],
            maxChunks: remainingMaxChunks
          },
          {
            countLength,
            skipPreprocess: true,
            fullTokenBudgetForTableHeader: tokenTargetLimit,
            ...(props.withRanges ? { rangeSink: bodyRangeSink } : {})
          }
        );
      } catch (err) {
        if (
          err instanceof SingleCharExceedsTokenLimitError ||
          err instanceof TableHeaderBudgetExceededError
        ) {
          return undefined;
        }
        throw err;
      }

      if (bodyChunks.length === 0) {
        return splitSingleTitleChunks(fullTitle, remainingMaxChunks).map((t) => ({ text: t }));
      }

      const result: RangedChunk[] = [];
      for (let ci = 0; ci < bodyChunks.length; ci++) {
        const chunk = bodyChunks[ci];
        const bodyRange = bodyRangeSink[ci];
        const range = bodyRange
          ? { start: bodyRange.start + bodyBase, end: bodyRange.end + bodyBase }
          : undefined;
        const restoredChunk = chunk.replaceAll(codeBlockMarker, '\n');
        // 未超限时保留原 chunk（含未还原的 codeBlockMarker），避免外层 customReg 回传时把代码内 # 注释误判为标题。
        if (countLength(`${fullTitle}${restoredChunk}`) <= tokenHardLimit) {
          pushRanged(
            result,
            [{ text: `${fullTitle}${chunk}`, start: range?.start, end: range?.end }],
            remainingMaxChunks
          );
          continue;
        }

        const fitted = splitTextWithPrefixLimit({
          text: restoredChunk,
          prefix: fullTitle,
          maxLength: tokenHardLimit,
          countLength,
          maxChunks:
            remainingMaxChunks !== undefined
              ? Math.max(1, remainingMaxChunks - result.length)
              : undefined
        });
        if (!fitted) return undefined;
        pushRanged(
          result,
          fitted.map((chunkText) => ({ text: chunkText })),
          remainingMaxChunks
        );
      }

      return result;
    })();

    if (titledChunks) return titledChunks;

    const titleChunks = splitSingleTitleChunks(fullTitle, remainingMaxChunks);
    const bodyRemainingMaxChunks =
      remainingMaxChunks !== undefined
        ? Math.max(1, remainingMaxChunks - titleChunks.length)
        : undefined;
    const bodyRangeSink: Array<{ start: number; end: number } | undefined> = [];
    const bodyChunks = splitCommonChunks(
      {
        ...props,
        text: normalizedBody,
        chunkSize: tokenTargetLimit,
        maxSize: tokenHardLimit,
        paragraphChunkDeep: 0,
        customReg: [],
        maxChunks: bodyRemainingMaxChunks
      },
      {
        countLength,
        skipPreprocess: true,
        ...(props.withRanges ? { rangeSink: bodyRangeSink } : {})
      }
    );
    const bodyRanged: RangedChunk[] = bodyChunks.map((chunkText, ci) => {
      const bodyRange = bodyRangeSink[ci];
      return bodyRange
        ? { text: chunkText, start: bodyRange.start + bodyBase, end: bodyRange.end + bodyBase }
        : { text: chunkText };
    });
    if (bodyChunks.length === 0) {
      return titleChunks.map((t) => ({ text: t }));
    }
    if (
      titleChunks.length === 1 &&
      !strIsCodeBlock(bodyChunks[0]) &&
      countLength(`${titleChunks[0]}${bodyChunks[0].replaceAll(codeBlockMarker, '\n')}`) <=
        tokenHardLimit
    ) {
      return [
        { text: `${titleChunks[0]}${bodyChunks[0]}`, start: bodyRanged[0].start, end: bodyRanged[0].end },
        ...bodyRanged.slice(1)
      ];
    }
    return [...titleChunks.map((t) => ({ text: t })), ...bodyRanged];
  };

  const splitTextRecursively = ({
    text = '',
    step,
    lastText,
    parentTitle = '',
    baseOffset,
    lastTextStart,
    lastTextEnd
  }: {
    text: string;
    step: number;
    lastText: string; // 上一个分块末尾数据会通过这个参数传入。
    parentTitle: string;
    /** text 在预处理后文本中的起点；undefined 表示未知（未知则产出的块不带区间） */
    baseOffset?: number;
    lastTextStart?: number;
    lastTextEnd?: number;
  }): RangedChunk[] => {
    const isMarkdownStep = checkIsMarkdownSplit(step);
    const isCustomStep = checkIsCustomStep(step);
    const forbidConcat = isCustomStep; // forbid=true 时各段独立入块，lastText 始终为空
    let lastTextIsOverlap = false;
    let lastStart = lastTextStart;
    let lastEnd = lastTextEnd;

    // Over step
    if (step >= stepReges.length) {
      // Merge lastText with current text to prevent data loss
      const combinedText = lastText + text;
      const combinedStart = lastText ? lastStart : baseOffset;
      const combinedEnd = baseOffset !== undefined ? baseOffset + text.length : undefined;
      const combinedLength = countLength(combinedText);

      if (combinedLength < maxSize) {
        return [{ text: combinedText, start: combinedStart, end: combinedEnd }];
      }
      // 这里的分片是重叠滑窗（stepLength = chunkSize - overlapLen），不能按上一片末尾回查字符串：
      // 由切分函数直接给出每片 offsets（字符模式 i*step，token 模式 code point 累积偏移）。
      const pieceOffsets: number[] = [];
      const pieces = splitTextByLengthLimit({
        text: combinedText,
        maxLength: chunkSize,
        stepLength: chunkSize - overlapLen,
        countLength,
        maxChunks,
        offsets: pieceOffsets
      });
      return pieces.map((piece, index) => {
        const at = pieceOffsets[index];
        if (at === undefined || combinedStart === undefined) return { text: piece };
        return { text: piece, start: combinedStart + at, end: combinedStart + at + piece.length };
      });
    }

    // split text by special char
    const splitTexts = getSplitTexts({ text, step });

    const chunks: RangedChunk[] = [];

    for (let i = 0; i < splitTexts.length; i++) {
      const item = splitTexts[i];

      const maxLen = item.chunkMaxSize; // 当前块最大长度
      const currentText = item.text;
      const newText = lastText + currentText;
      const itemStart =
        item.start !== undefined && baseOffset !== undefined ? baseOffset + item.start : undefined;
      const itemEnd = itemStart !== undefined ? itemStart + currentText.length : undefined;
      const newStart = lastText ? lastStart : itemStart;
      const newEnd = itemEnd;

      // Markdown 标题步骤属于容器级结构划分，必须优先于代码块/表格等叶子分支执行：
      // 先完成各级标题切分与 parentTitle 累积，再由最深标题层作为唯一出口拼回标题并控制 token 预算。
      if (isMarkdownStep) {
        const fullTitle = `${parentTitle}${item.title}`;
        const isDeepestMarkdownStep = step === markdownIndex + customRegLen;
        const remainingMaxChunks =
          maxChunks !== undefined ? Math.max(1, maxChunks - chunks.length) : undefined;

        if (isDeepestMarkdownStep && isTokenMode && fullTitle) {
          pushRanged(
            chunks,
            splitTitledSectionInTokenMode({
              bodyText: newText,
              fullTitle,
              remainingMaxChunks
            }).map((chunk) =>
              chunk.start !== undefined && chunk.end !== undefined && newStart !== undefined
                ? { ...chunk, start: newStart + chunk.start, end: newStart + chunk.end }
                : { text: chunk.text }
            ),
            maxChunks
          );
          continue;
        }

        const innerChunks = splitTextRecursively({
          text: newText,
          step: step + 1,
          lastText: '',
          parentTitle: fullTitle,
          baseOffset: newStart
        });

        if (innerChunks.length === 0) {
          if (fullTitle) {
            pushRanged(
              chunks,
              splitSingleTitleChunks(fullTitle, remainingMaxChunks).map((t) => ({ text: t })),
              maxChunks
            );
          }
          continue;
        }

        pushRanged(
          chunks,
          isDeepestMarkdownStep && fullTitle
            ? innerChunks.map((chunk) => ({ ...chunk, text: `${fullTitle}${chunk.text}` }))
            : innerChunks,
          maxChunks
        );
        continue;
      }

      const lastTextLen = countLength(lastText);

      // 代码块独立处理，避免“前面正文 + 代码块”被 maxSize 合成超大分块；
      // 放在 countLength(newText) 之前，避免先对含 codeBlockMarker 的整段大代码块做无效分词。
      if (strIsCodeBlock(currentText)) {
        if (lastTextLen > 0) {
          pushRanged(chunks, [{ text: lastText, start: lastStart, end: lastEnd }], maxChunks);
          lastText = '';
          lastStart = undefined;
          lastEnd = undefined;
          lastTextIsOverlap = false;
        }

        // 基于还原换行后的真实代码块长度判断上限，避免 codeBlockMarker 造成换行数虚高。
        const restoredCodeBlock = currentText.replaceAll(codeBlockMarker, '\n');
        if (countLength(restoredCodeBlock) > maxLen) {
          const codeTexts = splitTextByLengthLimit({
            text: restoredCodeBlock,
            maxLength: chunkSize,
            stepLength: chunkSize,
            countLength,
            maxChunks
          });
          if (!props.withRanges) {
            pushRanged(
              chunks,
              codeTexts.map((chunkText) => ({ text: chunkText })),
              maxChunks
            );
            continue;
          }
          // restoredCodeBlock 的每个字符对应 currentText 的哪个下标（codeBlockMarker 整体对应一个 \n）
          const restoredToSource: number[] = [];
          for (let si = 0; si < currentText.length; ) {
            restoredToSource.push(si);
            si += currentText.startsWith(codeBlockMarker, si) ? codeBlockMarker.length : 1;
          }
          restoredToSource.push(currentText.length);
          let restoredCursor = 0;
          const codePieces = codeTexts.map((chunkText) => {
            const at = restoredCodeBlock.indexOf(chunkText, restoredCursor);
            if (at < 0) return { text: chunkText };
            restoredCursor = at + chunkText.length;
            const sourceStart = restoredToSource[at];
            const sourceEnd = restoredToSource[restoredCursor];
            if (itemStart === undefined || sourceStart === undefined || sourceEnd === undefined) {
              return { text: chunkText };
            }
            return { text: chunkText, start: itemStart + sourceStart, end: itemStart + sourceEnd };
          });
          pushRanged(chunks, codePieces, maxChunks);
        } else {
          pushRanged(chunks, [{ text: currentText, start: itemStart, end: itemEnd }], maxChunks);
        }
        continue;
      }

      const newTextLen = countLength(newText);

      // split the current table if it will exceed after adding
      if (strIsMdTable(currentText) && newTextLen > maxLen) {
        if (lastTextLen > 0) {
          pushRanged(chunks, [{ text: lastText, start: lastStart, end: lastEnd }], maxChunks);
          lastText = '';
          lastStart = undefined;
          lastEnd = undefined;
          lastTextIsOverlap = false;
        }

        const tableResult = markdownTableSplit(
          {
            text: currentText,
            chunkSize: isTokenMode ? chunkSize : chunkSize * 1.2,
            maxSize,
            lengthUnit: props.lengthUnit,
            maxChunks,
            withRanges: props.withRanges
          },
          {
            countLength,
            fullTokenBudgetForTableHeader: context?.fullTokenBudgetForTableHeader
          }
        );

        pushRanged(
          chunks,
          tableResult.chunks.map((chunkText, index) => {
            const range = tableResult.ranges?.[index];
            if (!range || itemStart === undefined) return { text: chunkText };
            return { text: chunkText, start: itemStart + range.start, end: itemStart + range.end };
          }),
          maxChunks
        );
        continue;
      }

      // newText is too large(now, The lastText must be smaller than chunkSize)
      if (newTextLen > maxLen) {
        const minChunkLen = maxLen * 0.8; // 当前块最小长度
        const maxChunkLen = maxLen * 1.2; // 当前块最大长度

        // 新文本没有非常大，直接认为它是一个新的块
        if (newTextLen < maxChunkLen && (!isTokenMode || newTextLen <= maxSize)) {
          pushRanged(chunks, [{ text: newText, start: newStart, end: newEnd }], maxChunks);
          lastText = getOneTextOverlapText({ text: newText, step }); // next chunk will start with overlayText
          lastTextIsOverlap = true;
          lastStart =
            newStart !== undefined ? newStart + newText.length - lastText.length : undefined;
          lastEnd = newEnd;
          continue;
        }
        // 上一个文本块已经挺大的，单独做一个块
        if (lastTextLen > minChunkLen) {
          pushRanged(chunks, [{ text: lastText, start: lastStart, end: lastEnd }], maxChunks);

          const previousLastText = lastText;
          lastText = getOneTextOverlapText({ text: previousLastText, step }); // next chunk will start with overlayText
          lastTextIsOverlap = true;
          lastStart =
            lastStart !== undefined
              ? lastStart + previousLastText.length - lastText.length
              : undefined;

          i--;
          continue;
        }

        // 说明是当前文本比较大，需要进一步拆分

        // 把新的文本块进行一个拆分，并追加到 latestText 中
        const innerChunks = splitTextRecursively({
          text: currentText,
          step: step + 1,
          lastText,
          parentTitle: parentTitle + item.title,
          baseOffset: itemStart,
          lastTextStart: lastStart,
          lastTextEnd: lastEnd
        });
        const lastChunk = innerChunks[innerChunks.length - 1];

        if (!lastChunk) continue;

        // 自定义分隔符是硬边界：本段的递归结果全部入块，短尾块也不带入下一段，
        // 否则它会与下一段正文合并，并被归到下一段的标题下。
        if (forbidConcat) {
          pushRanged(chunks, innerChunks, maxChunks);
          continue;
        }

        // last chunk is too small, concat it to lastText(next chunk start)
        if (countLength(lastChunk.text) < minChunkLen) {
          pushRanged(chunks, innerChunks.slice(0, -1), maxChunks);
          lastText = lastChunk.text;
          lastStart = lastChunk.start;
          lastEnd = lastChunk.end;
          lastTextIsOverlap = false;
          continue;
        }

        // Last chunk is large enough
        pushRanged(chunks, innerChunks, maxChunks);
        // compute new overlapText
        lastText = getOneTextOverlapText({
          text: lastChunk.text,
          step
        });
        lastTextIsOverlap = true;
        lastStart =
          lastChunk.start !== undefined
            ? lastChunk.start + lastChunk.text.length - lastText.length
            : undefined;
        lastEnd = lastChunk.end;
        continue;
      }

      // New text is small

      // Not overlap
      if (forbidConcat) {
        pushRanged(chunks, [{ text: currentText, start: itemStart, end: itemEnd }], maxChunks);
        continue;
      }

      lastText = newText;
      lastStart = newStart;
      lastEnd = newEnd;
      lastTextIsOverlap = false;
    }

    /* If the last chunk is independent, it needs to be push chunks. */
    const lastChunk = chunks[chunks.length - 1];
    // 有意设计：char 模式下，剩余文本只要已被上一个分块的结尾包含（含重复行）就不再入块，避免检索出现冗余分块。
    const shouldPushLastText =
      props.lengthUnit === 'token'
        ? !lastTextIsOverlap || !lastChunk?.text.endsWith(lastText)
        : !lastChunk?.text.endsWith(lastText);

    if (lastText && lastChunk && shouldPushLastText) {
      if (
        countLength(lastText) < chunkSize * 0.4 &&
        !strIsCodeBlock(lastChunk.text) &&
        (props.lengthUnit !== 'token' || countLength(lastChunk.text + lastText) <= maxSize)
      ) {
        // lastText 并入后正文变长：lastEnd 未知时整块区间丢弃（不能用旧的偏短 end，否则漏算页码）
        chunks[chunks.length - 1] = {
          ...lastChunk,
          text: lastChunk.text + lastText,
          end: lastEnd
        };
      } else {
        pushRanged(chunks, [{ text: lastText, start: lastStart, end: lastEnd }], maxChunks);
      }
    } else if (lastText && chunks.length === 0) {
      // 只分出一个很小的块，则直接追加到末尾（如果大于 1 个块，说明这个小块内容已经被上一个块拿到了）
      pushRanged(chunks, [{ text: lastText, start: lastStart, end: lastEnd }], maxChunks);
    }

    return chunks;
  };

  const rangedChunks = splitTextRecursively({
    text,
    step: 0,
    lastText: '',
    parentTitle: '',
    baseOffset: 0
  });
  if (props.withRanges && context?.rangeSink) {
    for (const chunk of rangedChunks) {
      context.rangeSink.push(
        chunk.start !== undefined && chunk.end !== undefined && chunk.end > chunk.start
          ? toRawRange(chunk.start, chunk.end)
          : undefined
      );
    }
  }
  return rangedChunks.map((chunk) => chunk.text);
};

const commonSplit = (props: SplitProps): SplitResponse => {
  try {
    const rangeSink: Array<{ start: number; end: number } | undefined> = [];
    const chunks = splitCommonChunks(props, props.withRanges ? { rangeSink } : undefined).map(
      (chunk) => chunk?.replaceAll(CODE_BLOCK_LINE_MARKER, '\n')?.trim() || ''
    ); // restore code block

    const chars = chunks.reduce((sum, chunk) => sum + chunk.length, 0);

    return {
      chunks,
      chars,
      ...(props.withRanges ? { ranges: rangeSink } : {})
    };
  } catch (err) {
    throw new Error(getErrText(err));
  }
};

/**
 * text split into chunks
 * chunkSize - one chunk len. max: 3500
 * overlapLen - The size of the before and after Text
 * chunkSize > overlapLen
 * markdown
 */
export const splitText2Chunks = (props: SplitProps): SplitResponse => {
  const { text = '', maxChunks } = props;
  if (maxChunks !== undefined) {
    const customSignCount = countOccurrencesUpTo(text, CUSTOM_SPLIT_SIGN, maxChunks);
    assertChunkLimit(customSignCount + 1, maxChunks);
  }
  const splitWithCustomSign = text.split(CUSTOM_SPLIT_SIGN);

  // withRanges：按 split 顺序回查每段在原文中的起点（CUSTOM_SPLIT_SIGN 是字面量分隔符）
  const partStarts: number[] = [];
  if (props.withRanges) {
    let cursor = 0;
    for (const part of splitWithCustomSign) {
      const at = text.indexOf(part, cursor);
      partStarts.push(at >= 0 ? at : cursor);
      cursor = at >= 0 ? at + part.length : cursor;
    }
  }

  const splitResult = splitWithCustomSign.map((item, index) => {
    const base = partStarts[index] ?? 0;
    const result = strIsMdTable(item)
      ? markdownTableSplit({ ...props, text: item })
      : commonSplit({ ...props, text: item });

    if (props.withRanges && result.ranges) {
      return {
        ...result,
        ranges: result.ranges.map((range) =>
          range ? { start: range.start + base, end: range.end + base } : undefined
        )
      };
    }
    return result;
  });

  const chunks = splitResult
    .map((item) => item.chunks)
    .flat()
    .map((chunk) => simpleText(chunk));
  assertChunkLimit(chunks.length, maxChunks);

  const ranges = splitResult
    .map((item) => item.ranges ?? item.chunks.map(() => undefined))
    .flat();
  const rangesTrimmed = ranges
    // 区间去除首尾空白（切分切片常带分隔符空白；与 simpleText 后的块内容对齐）
    .map((range) => {
      if (!range) return undefined;
      let { start, end } = range;
      while (end > start && /\s/.test(text[end - 1])) end--;
      while (start < end && /\s/.test(text[start])) start++;
      return end > start ? { start, end } : undefined;
    });

  return {
    chunks,
    chars: splitResult.reduce((sum, item) => sum + item.chars, 0),
    ...(props.withRanges ? { ranges: rangesTrimmed } : {})
  };
};
