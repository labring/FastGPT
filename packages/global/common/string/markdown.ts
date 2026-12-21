import { batchRun } from '../system/utils';

type SimpleMarkdownStage = {
  write: (piece: string) => void;
  finish: () => void;
};

type SimpleMarkdownTransformPlan = {
  start: number;
  end: number;
  normalizeLineEndings: boolean;
  collapseNewlines: boolean;
  collapseWhitespace: boolean;
  controlChars: boolean;
  cleanLinks: boolean;
  unescape: boolean;
  collapseBackslashN: boolean;
  trimHeadings: boolean;
};

/** JS `\s` 覆盖的空白字符（均位于 BMP）。 */
const isSimpleTextWhitespaceCode = (code: number) =>
  code === 32 ||
  (code >= 9 && code <= 13) ||
  code === 0xa0 ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200a) ||
  code === 0x2028 ||
  code === 0x2029 ||
  code === 0x202f ||
  code === 0x205f ||
  code === 0x3000 ||
  code === 0xfeff;

const SIMPLE_MARKDOWN_ESCAPED_CHAR_CODES = new Set([
  35, // #
  96, // `
  33, // !
  42, // *
  40, // (
  41, // )
  43, // +
  95, // _
  91, // [
  93, // ]
  123, // {
  125, // }
  92, // \
  46, // .
  45 // -
]);

const SIMPLE_MARKDOWN_OUTPUT_CHUNK_SIZE = 64 * 1024;

/** 流式拼接输出分片：大块原样保留，小块合并，避免大量 cons 节点。 */
const createSimpleMarkdownOutputCollector = () => {
  const chunks: string[] = [];
  let pending: string[] = [];
  let pendingLength = 0;

  const flushPending = () => {
    if (!pendingLength) return;
    chunks.push(pending.length === 1 ? pending[0] : pending.join(''));
    pending = [];
    pendingLength = 0;
  };

  return {
    push(piece: string) {
      if (!piece) return;
      if (piece.length >= SIMPLE_MARKDOWN_OUTPUT_CHUNK_SIZE) {
        flushPending();
        chunks.push(piece);
        return;
      }
      pending.push(piece);
      pendingLength += piece.length;
      if (pendingLength >= SIMPLE_MARKDOWN_OUTPUT_CHUNK_SIZE) flushPending();
    },
    finish() {
      flushPending();
      if (chunks.length === 0) return '';
      if (chunks.length === 1) return chunks[0];
      return chunks.join('');
    }
  };
};

/**
 * 判断原文中是否存在可能是 Markdown 链接的 `](`。
 * 返回 true 时交给流式链接阶段按正则语义精确匹配，避免重复模拟回溯。
 */
const hasSimpleMarkdownLinkTextChange = (text: string, start: number, end: number) => {
  const closeParen = text.indexOf('](', start);
  return closeParen !== -1 && closeParen + 2 < end;
};

/** 单次扫描原文，记录需要执行的变换与首尾 trim 边界。 */
const scanSimpleMarkdownTransforms = (rawText: string): SimpleMarkdownTransformPlan => {
  const length = rawText.length;
  let start = 0;
  while (start < length && isSimpleTextWhitespaceCode(rawText.charCodeAt(start))) start++;
  let end = length;
  while (end > start && isSimpleTextWhitespaceCode(rawText.charCodeAt(end - 1))) end--;

  const plan: SimpleMarkdownTransformPlan = {
    start,
    end,
    normalizeLineEndings: false,
    collapseNewlines: false,
    collapseWhitespace: false,
    controlChars: false,
    cleanLinks: false,
    unescape: false,
    collapseBackslashN: false,
    trimHeadings: false
  };
  if (start >= end) return plan;

  let prevNonWhitespace = false;
  let lineState = 0; // 0 普通, 1 行首, 2 行首空格, 3 引用/代码块前缀候选
  let quoteCode = 0;
  let quoteCount = 0;
  let potentialEscapedHeading = false;
  let i = start;

  while (i < end) {
    const code = rawText.charCodeAt(i);

    if (code === 13 || code === 10) {
      let count = 0;
      while (i < end) {
        const current = rawText.charCodeAt(i);
        if (current === 13) {
          plan.normalizeLineEndings = true;
          count++;
          i++;
          if (i < end && rawText.charCodeAt(i) === 10) i++;
        } else if (current === 10) {
          count++;
          i++;
        } else {
          break;
        }
      }
      if (count >= 3) plan.collapseNewlines = true;
      prevNonWhitespace = false;
      lineState = 1;
      quoteCode = 0;
      quoteCount = 0;
      continue;
    }

    if (isSimpleTextWhitespaceCode(code)) {
      let j = i;
      while (j < end) {
        const current = rawText.charCodeAt(j);
        if (current !== 13 && current !== 10 && isSimpleTextWhitespaceCode(current)) {
          j++;
        } else {
          break;
        }
      }
      const runLength = j - i;
      const nextCode = j < end ? rawText.charCodeAt(j) : -1;
      if (
        runLength >= 2 &&
        prevNonWhitespace &&
        nextCode !== -1 &&
        !isSimpleTextWhitespaceCode(nextCode)
      ) {
        plan.collapseWhitespace = true;
      }
      if (lineState === 1 || lineState === 2) {
        // 非 ASCII 空白可能被 T4 折叠为空格，标题清理交给执行阶段精确判定。
        lineState = 2;
      } else if (lineState === 3) {
        lineState = 0;
      }
      prevNonWhitespace = false;
      i = j;
      continue;
    }

    if (code <= 8) plan.controlChars = true;

    if (code <= 8 && (lineState === 1 || lineState === 2)) {
      // 控制字符随后会替换为空格，可能成为标题前的空格。
      lineState = 2;
    } else if (lineState === 1 || lineState === 2) {
      if (code === 35) {
        plan.trimHeadings = true;
        lineState = 0;
      } else if (code === 96 || code === 126) {
        lineState = 3;
        quoteCode = code;
        quoteCount = 1;
      } else {
        if (code === 92 && i + 1 < end) {
          const nextCode = rawText.charCodeAt(i + 1);
          if (nextCode === 35 || nextCode === 96) potentialEscapedHeading = true;
        }
        lineState = 0;
      }
    } else if (lineState === 3) {
      if (code === quoteCode) {
        quoteCount++;
        if (quoteCount === 3) {
          plan.trimHeadings = true;
          lineState = 0;
        }
      } else {
        if (
          quoteCode === 96 &&
          code === 92 &&
          i + 1 < end &&
          rawText.charCodeAt(i + 1) === 96
        ) {
          // 反转义移除反斜杠后，三个反引号可能因此连续。
          plan.trimHeadings = true;
        }
        lineState = 0;
      }
    }

    if (code === 92 && i + 1 < end) {
      const nextCode = rawText.charCodeAt(i + 1);
      if (SIMPLE_MARKDOWN_ESCAPED_CHAR_CODES.has(nextCode)) plan.unescape = true;
      if (
        nextCode === 92 &&
        i + 2 < end &&
        rawText.charCodeAt(i + 2) === 110
      ) {
        plan.collapseBackslashN = true;
      }
    }

    prevNonWhitespace = true;
    i++;
  }

  const firstOpenBracket = rawText.indexOf('[', start);
  plan.cleanLinks =
    firstOpenBracket !== -1 &&
    firstOpenBracket < end &&
    hasSimpleMarkdownLinkTextChange(rawText, start, end);
  // 链接文本 trim 可能把行尾反斜杠暴露到 `]` 前。
  if (plan.cleanLinks && rawText.includes('\\')) plan.unescape = true;
  if (plan.unescape && potentialEscapedHeading) plan.trimHeadings = true;
  return plan;
};

/** 单遍执行 simpleText 的 trim、换行归一/折叠、空白压缩与控制字符替换。 */
const writeSimpleTextNormalized = (
  rawText: string,
  plan: SimpleMarkdownTransformPlan,
  emit: (piece: string) => void
) => {
  let i = plan.start;
  let segmentStart = i;
  let prevNonWhitespace = false;

  const flushSegment = (end: number) => {
    if (end > segmentStart) emit(rawText.slice(segmentStart, end));
  };

  while (i < plan.end) {
    const code = rawText.charCodeAt(i);

    if (code === 13 || code === 10) {
      flushSegment(i);
      let count = 0;
      while (i < plan.end) {
        const current = rawText.charCodeAt(i);
        if (current === 13) {
          count++;
          i++;
          if (i < plan.end && rawText.charCodeAt(i) === 10) i++;
        } else if (current === 10) {
          count++;
          i++;
        } else {
          break;
        }
      }
      emit(count === 1 ? '\n' : '\n\n');
      prevNonWhitespace = false;
      segmentStart = i;
      continue;
    }

    if (isSimpleTextWhitespaceCode(code)) {
      flushSegment(i);
      const runStart = i;
      let j = i;
      while (j < plan.end) {
        const current = rawText.charCodeAt(j);
        if (
          current !== 13 &&
          current !== 10 &&
          isSimpleTextWhitespaceCode(current)
        ) {
          j++;
        } else {
          break;
        }
      }
      const runLength = j - runStart;
      const nextCode = j < plan.end ? rawText.charCodeAt(j) : -1;
      if (
        runLength >= 2 &&
        prevNonWhitespace &&
        nextCode !== -1 &&
        !isSimpleTextWhitespaceCode(nextCode)
      ) {
        emit(' ');
      } else {
        emit(rawText.slice(runStart, j));
      }
      prevNonWhitespace = false;
      i = j;
      segmentStart = i;
      continue;
    }

    if (code <= 8) {
      flushSegment(i);
      emit(' ');
      // 原规则先压缩空白再替换控制字符，因此控制字符对空白压缩仍视为非空白。
      prevNonWhitespace = true;
      i++;
      segmentStart = i;
      continue;
    }

    prevNonWhitespace = true;
    i++;
  }
  flushSegment(plan.end);
};

/** 将上游按词/空白切出的片段合并成固定大小输入块，避免链接阶段逐词暂存。 */
const createSimpleMarkdownPieceChunker = (emit: (piece: string) => void): SimpleMarkdownStage => {
  const pending: string[] = [];
  let pendingLength = 0;

  const flush = () => {
    if (!pendingLength) return;
    emit(pending.length === 1 ? pending[0] : pending.join(''));
    pending.length = 0;
    pendingLength = 0;
  };

  return {
    write(piece: string) {
      if (!piece) return;
      if (piece.length >= SIMPLE_MARKDOWN_OUTPUT_CHUNK_SIZE) {
        flush();
        emit(piece);
        return;
      }
      pending.push(piece);
      pendingLength += piece.length;
      if (pendingLength >= SIMPLE_MARKDOWN_OUTPUT_CHUNK_SIZE) flush();
    },
    finish() {
      flush();
    }
  };
};

/** 流式复现 `/\[([^\]]+)\]\((.+?)\)/g` 的回调替换。 */
const createSimpleMarkdownLinkStage = (emit: (piece: string) => void): SimpleMarkdownStage => {
  const lineTerminatorRegex = /[\n\r\u2028\u2029]/g;
  const chunks: string[] = [];
  const chunkStarts: number[] = [];
  let head = 0;
  let streamStart = 0;
  let streamEnd = 0;
  let state = 0; // 0 扫描, 1 已找到 `[`, 2 已找到 `]`, 3 解析 URL
  let linkStartAbs = -1;
  let closeSearchAbs = 0;
  let closeAbs = -1;

  const resetQueue = () => {
    chunks.length = 0;
    chunkStarts.length = 0;
    head = 0;
  };

  const releaseConsumed = () => {
    while (head < chunks.length && chunkStarts[head] + chunks[head].length <= streamStart) {
      chunks[head] = '';
      head++;
    }
    if (head === chunks.length) {
      resetQueue();
      return;
    }
    // 消费过半时才整体压缩，避免小步排空时反复搬移剩余元素。
    if (head >= 64 && head * 2 >= chunks.length) {
      chunks.splice(0, head);
      chunkStarts.splice(0, head);
      head = 0;
    }
  };

  const consumeTo = (absolute: number) => {
    if (absolute > streamStart) streamStart = Math.min(absolute, streamEnd);
    releaseConsumed();
  };

  const locate = (absolute: number) => {
    let left = head;
    let right = chunks.length - 1;
    while (left < right) {
      const middle = (left + right) >> 1;
      if (chunkStarts[middle] + chunks[middle].length <= absolute) {
        left = middle + 1;
      } else {
        right = middle;
      }
    }
    return left;
  };

  const charCodeAtAbs = (absolute: number) => {
    const chunkIndex = locate(absolute);
    return chunks[chunkIndex].charCodeAt(absolute - chunkStarts[chunkIndex]);
  };

  const indexOfChar = (char: string, fromAbs: number) => {
    const start = Math.max(fromAbs, streamStart);
    if (start >= streamEnd) return -1;
    let chunkIndex = locate(start);
    let offset = start - chunkStarts[chunkIndex];
    while (chunkIndex < chunks.length) {
      const chunk = chunks[chunkIndex];
      const found = chunk.indexOf(char, offset);
      if (found !== -1) return chunkStarts[chunkIndex] + found;
      chunkIndex++;
      offset = 0;
    }
    return -1;
  };

  const indexOfLineTerminator = (fromAbs: number) => {
    const start = Math.max(fromAbs, streamStart);
    if (start >= streamEnd) return -1;
    let chunkIndex = locate(start);
    let offset = start - chunkStarts[chunkIndex];
    while (chunkIndex < chunks.length) {
      const chunk = chunks[chunkIndex];
      lineTerminatorRegex.lastIndex = offset;
      const match = lineTerminatorRegex.exec(chunk);
      if (match) return chunkStarts[chunkIndex] + match.index;
      chunkIndex++;
      offset = 0;
    }
    return -1;
  };

  /** 缓存已扫描过的区间，避免失败候选回溯时重复扫描同一段 URL。 */
  const createNextAbsQuery = (findFrom: (fromAbs: number) => number) => {
    let foundAbs = -1;
    let noFindFromAbs = -1;
    let noFindUntilAbs = -1;
    return (fromAbs: number): number => {
      if (foundAbs !== -1) {
        if (foundAbs >= streamStart && fromAbs <= foundAbs) return foundAbs;
        foundAbs = -1;
        noFindFromAbs = -1;
        noFindUntilAbs = -1;
      }
      let searchFromAbs = fromAbs;
      if (noFindUntilAbs !== -1 && fromAbs >= noFindFromAbs && fromAbs <= noFindUntilAbs) {
        searchFromAbs = noFindUntilAbs;
      } else {
        noFindFromAbs = fromAbs;
        noFindUntilAbs = -1;
      }
      if (searchFromAbs < streamStart) searchFromAbs = streamStart;
      const found = findFrom(searchFromAbs);
      if (found !== -1) {
        foundAbs = found;
        return found;
      }
      noFindFromAbs = fromAbs;
      noFindUntilAbs = streamEnd;
      return -1;
    };
  };

  const nextLineAbs = createNextAbsQuery(indexOfLineTerminator);
  const nextParenAbs = createNextAbsQuery((fromAbs) => indexOfChar(')', fromAbs));

  const emitRange = (fromAbs: number, toAbs: number) => {
    const start = Math.max(fromAbs, streamStart);
    const end = Math.min(toAbs, streamEnd);
    if (end <= start) return;
    let chunkIndex = locate(start);
    let offset = start - chunkStarts[chunkIndex];
    let remaining = end - start;
    while (remaining > 0) {
      const chunk = chunks[chunkIndex];
      const take = Math.min(remaining, chunk.length - offset);
      emit(offset === 0 && take === chunk.length ? chunk : chunk.slice(offset, offset + take));
      remaining -= take;
      chunkIndex++;
      offset = 0;
    }
  };

  const emitTo = (toAbs: number) => {
    if (toAbs <= streamStart) return;
    emitRange(streamStart, toAbs);
    consumeTo(toAbs);
  };

  const sliceRange = (fromAbs: number, toAbs: number) => {
    const start = Math.max(fromAbs, streamStart);
    const end = Math.min(toAbs, streamEnd);
    if (end <= start) return '';
    let chunkIndex = locate(start);
    let offset = start - chunkStarts[chunkIndex];
    let remaining = end - start;
    const pieces: string[] = [];
    while (remaining > 0) {
      const chunk = chunks[chunkIndex];
      const take = Math.min(remaining, chunk.length - offset);
      pieces.push(chunk.slice(offset, offset + take));
      remaining -= take;
      chunkIndex++;
      offset = 0;
    }
    return pieces.length === 1 ? pieces[0] : pieces.join('');
  };

  const finishLink = (parenAbs: number) => {
    const urlStartAbs = closeAbs + 2;
    const linkText = sliceRange(linkStartAbs + 1, closeAbs).replace(/\n/g, ' ').trim();
    const url = sliceRange(urlStartAbs, parenAbs);
    consumeTo(parenAbs + 1);
    emit('[');
    emit(linkText);
    emit('](');
    emit(url);
    emit(')');
    state = 0;
    linkStartAbs = -1;
    closeAbs = -1;
  };

  const process = (isFinal: boolean) => {
    while (true) {
      if (state === 0) {
        const openAbs = indexOfChar('[', streamStart);
        if (openAbs === -1) {
          emitTo(streamEnd);
          return;
        }
        if (openAbs > streamStart) emitTo(openAbs);
        linkStartAbs = streamStart;
        closeSearchAbs = linkStartAbs + 1;
        closeAbs = -1;
        state = 1;
        continue;
      }

      if (state === 1) {
        const close = indexOfChar(']', closeSearchAbs);
        if (close === -1) {
          if (isFinal) {
            emitTo(streamEnd);
            state = 0;
            linkStartAbs = -1;
            return;
          }
          closeSearchAbs = streamEnd;
          return;
        }
        if (close === linkStartAbs + 1) {
          emitTo(close + 1);
          state = 0;
          linkStartAbs = -1;
          closeAbs = -1;
          continue;
        }
        closeAbs = close;
        state = 2;
        continue;
      }

      if (state === 2) {
        if (streamEnd <= closeAbs + 1) {
          if (isFinal) {
            emitTo(streamEnd);
            state = 0;
            linkStartAbs = -1;
            closeAbs = -1;
            return;
          }
          return;
        }
        if (charCodeAtAbs(closeAbs + 1) !== 40) {
          emitTo(closeAbs + 1);
          state = 0;
          linkStartAbs = -1;
          closeAbs = -1;
          continue;
        }
        if (streamEnd <= closeAbs + 2) {
          if (isFinal) {
            emitTo(streamEnd);
            state = 0;
            linkStartAbs = -1;
            closeAbs = -1;
            return;
          }
          return;
        }
        state = 3;
        continue;
      }

      const urlStartAbs = closeAbs + 2;
      const lineAbs = nextLineAbs(urlStartAbs);
      const parenAbs = nextParenAbs(urlStartAbs + 1);
      if (lineAbs !== -1) {
        if (parenAbs !== -1 && parenAbs < lineAbs) {
          finishLink(parenAbs);
          continue;
        }
        // URL 跨行失败时只输出候选到 `]`，保留 URL 内的 `[` 交给下一轮扫描。
        emitTo(closeAbs + 1);
        state = 0;
        linkStartAbs = -1;
        closeAbs = -1;
        continue;
      }
      if (parenAbs !== -1) {
        finishLink(parenAbs);
        continue;
      }
      if (isFinal) {
        emitTo(streamEnd);
        state = 0;
        linkStartAbs = -1;
        closeAbs = -1;
        return;
      }
      return;
    }
  };

  return {
    write(piece: string) {
      if (!piece) return;
      chunks.push(piece);
      chunkStarts.push(streamEnd);
      streamEnd += piece.length;
      process(false);
    },
    finish() {
      process(true);
    }
  };
};

/** `\\([#`!*()+_\[\]{}\\.-])` -> `$1`。 */
const createSimpleMarkdownUnescapeStage = (emit: (piece: string) => void): SimpleMarkdownStage => {
  let pendingBackslash = false;

  return {
    write(piece: string) {
      if (!piece) return;
      let pos = 0;
      const length = piece.length;
      if (pendingBackslash) {
        pendingBackslash = false;
        if (SIMPLE_MARKDOWN_ESCAPED_CHAR_CODES.has(piece.charCodeAt(0))) {
          emit(piece.slice(0, 1));
          pos = 1;
        } else {
          emit('\\');
        }
      }
      while (pos < length) {
        const slash = piece.indexOf('\\', pos);
        if (slash === -1) {
          emit(piece.slice(pos));
          break;
        }
        if (slash > pos) emit(piece.slice(pos, slash));
        if (slash + 1 >= length) {
          pendingBackslash = true;
          break;
        }
        if (SIMPLE_MARKDOWN_ESCAPED_CHAR_CODES.has(piece.charCodeAt(slash + 1))) {
          emit(piece.slice(slash + 1, slash + 2));
          pos = slash + 2;
        } else {
          emit('\\');
          pos = slash + 1;
        }
      }
    },
    finish() {
      if (pendingBackslash) {
        emit('\\');
        pendingBackslash = false;
      }
    }
  };
};

/** `\\\\n` -> `\\n`。 */
const createSimpleMarkdownDoubleBackslashNStage = (
  emit: (piece: string) => void
): SimpleMarkdownStage => {
  let pendingCount = 0;

  const emitBackslashes = (count: number) => {
    if (count > 0) emit('\\'.repeat(count));
  };

  return {
    write(piece: string) {
      if (!piece) return;
      const length = piece.length;
      let pos = 0;

      if (pendingCount > 0) {
        let leadEnd = 0;
        while (leadEnd < length && piece.charCodeAt(leadEnd) === 92) leadEnd++;
        const totalRun = pendingCount + leadEnd;
        if (leadEnd === length) {
          if (totalRun <= 2) {
            pendingCount = totalRun;
            return;
          }
          const emitCount = totalRun - 2;
          const fromPending = Math.min(pendingCount, emitCount);
          emitBackslashes(fromPending);
          const fromPiece = emitCount - fromPending;
          if (fromPiece > 0) emit(piece.slice(0, fromPiece));
          pendingCount = 2;
          return;
        }

        const nextCode = piece.charCodeAt(leadEnd);
        const isN = nextCode === 110;
        const keep = isN && totalRun >= 2 ? totalRun - 1 : totalRun;
        if (leadEnd === 0) {
          emitBackslashes(keep);
        } else if (isN && totalRun >= 2) {
          emitBackslashes(pendingCount);
          if (leadEnd > 1) emit(piece.slice(0, leadEnd - 1));
        } else {
          emitBackslashes(pendingCount);
          emit(piece.slice(0, leadEnd));
        }
        emit(isN && totalRun >= 2 ? 'n' : piece.slice(leadEnd, leadEnd + 1));
        pendingCount = 0;
        pos = leadEnd + 1;
      }

      while (pos < length) {
        const slash = piece.indexOf('\\', pos);
        if (slash === -1) {
          emit(piece.slice(pos));
          break;
        }
        if (slash > pos) emit(piece.slice(pos, slash));
        let runEnd = slash;
        while (runEnd < length && piece.charCodeAt(runEnd) === 92) runEnd++;
        const runLength = runEnd - slash;
        if (runEnd === length) {
          if (runLength > 2) {
            emit(piece.slice(slash, runEnd - 2));
            pendingCount = 2;
          } else {
            pendingCount = runLength;
          }
          break;
        }
        const nextCode = piece.charCodeAt(runEnd);
        if (nextCode === 110 && runLength >= 2) {
          if (runLength > 1) emit(piece.slice(slash, slash + runLength - 1));
          emit('n');
        } else {
          emit(piece.slice(slash, runEnd + 1));
        }
        pos = runEnd + 1;
      }
    },
    finish() {
      if (pendingCount > 0) {
        emitBackslashes(pendingCount);
        pendingCount = 0;
      }
    }
  };
};

/** 删除行首空格后 `#` / 三反引号 / 三波浪号前的空格。 */
const createSimpleMarkdownHeadingStage = (
  emit: (piece: string) => void
): SimpleMarkdownStage => {
  let state = 0; // 0 普通, 1 行首收集空格, 2 引用/代码块前缀候选
  let pendingSpaces: string[] = [];
  let quoteCharCode = 0;
  let quoteChars = '';

  const flushSpaces = () => {
    if (!pendingSpaces.length) return;
    for (const value of pendingSpaces) emit(value);
    pendingSpaces = [];
  };

  return {
    write(piece: string) {
      if (!piece) return;
      let pos = 0;
      const length = piece.length;
      while (pos < length) {
        if (state === 0) {
          const newline = piece.indexOf('\n', pos);
          if (newline === -1) {
            emit(piece.slice(pos));
            break;
          }
          emit(piece.slice(pos, newline + 1));
          pos = newline + 1;
          state = 1;
          pendingSpaces = [];
          continue;
        }

        if (state === 1) {
          const start = pos;
          while (pos < length && piece.charCodeAt(pos) === 32) pos++;
          if (pos > start) pendingSpaces.push(piece.slice(start, pos));
          if (pos === length) break;
          const code = piece.charCodeAt(pos);
          if (code === 35) {
            pendingSpaces = [];
            emit('#');
            pos++;
            state = 0;
            continue;
          }
          if (code === 96 || code === 126) {
            quoteCharCode = code;
            quoteChars = piece.slice(pos, pos + 1);
            pos++;
            state = 2;
            continue;
          }
          flushSpaces();
          if (code === 10) {
            emit('\n');
            pos++;
            state = 1;
            pendingSpaces = [];
            continue;
          }
          state = 0;
          continue;
        }

        const code = piece.charCodeAt(pos);
        if (code === quoteCharCode) {
          quoteChars += piece.slice(pos, pos + 1);
          pos++;
          if (quoteChars.length === 3) {
            pendingSpaces = [];
            emit(quoteChars);
            quoteChars = '';
            state = 0;
          }
          continue;
        }
        flushSpaces();
        if (quoteChars) {
          emit(quoteChars);
          quoteChars = '';
        }
        if (code === 10) {
          emit('\n');
          pos++;
          state = 1;
          pendingSpaces = [];
          continue;
        }
        state = 0;
      }
    },
    finish() {
      flushSpaces();
      if (quoteChars) {
        emit(quoteChars);
        quoteChars = '';
      }
    }
  };
};

/** 最终 trim：丢弃前导空白，暂存尾部空白直到确认后面还有非空白。 */
const createSimpleMarkdownTrimStage = (emit: (piece: string) => void): SimpleMarkdownStage => {
  let started = false;
  let pendingTrailing: string[] = [];

  const flushTrailing = () => {
    if (!pendingTrailing.length) return;
    for (const value of pendingTrailing) emit(value);
    pendingTrailing = [];
  };

  return {
    write(piece: string) {
      if (!piece) return;
      let start = 0;
      if (!started) {
        while (
          start < piece.length &&
          isSimpleTextWhitespaceCode(piece.charCodeAt(start))
        ) {
          start++;
        }
        if (start === piece.length) return;
        started = true;
      }
      let end = piece.length;
      while (end > start && isSimpleTextWhitespaceCode(piece.charCodeAt(end - 1))) end--;
      if (end === start) {
        if (start === 0) pendingTrailing.push(piece);
        else pendingTrailing.push(piece.slice(start));
        return;
      }
      flushTrailing();
      emit(start === 0 && end === piece.length ? piece : piece.slice(start, end));
      if (end < piece.length) pendingTrailing.push(piece.slice(end));
    },
    finish() {
      pendingTrailing = [];
    }
  };
};

const createSimpleMarkdownTransformer = (plan: SimpleMarkdownTransformPlan) => {
  const collector = createSimpleMarkdownOutputCollector();
  let stage: SimpleMarkdownStage = createSimpleMarkdownTrimStage((piece) => collector.push(piece));

  if (plan.trimHeadings) {
    const next = stage;
    const heading = createSimpleMarkdownHeadingStage((piece) => next.write(piece));
    stage = {
      write: heading.write,
      finish() {
        heading.finish();
        next.finish();
      }
    };
  }

  if (plan.unescape || plan.collapseBackslashN) {
    const next = stage;
    const doubleBackslash = createSimpleMarkdownDoubleBackslashNStage((piece) =>
      next.write(piece)
    );
    stage = {
      write: doubleBackslash.write,
      finish() {
        doubleBackslash.finish();
        next.finish();
      }
    };
  }

  if (plan.unescape) {
    const next = stage;
    const unescape = createSimpleMarkdownUnescapeStage((piece) => next.write(piece));
    stage = {
      write: unescape.write,
      finish() {
        unescape.finish();
        next.finish();
      }
    };
  }

  if (plan.cleanLinks) {
    const next = stage;
    const links = createSimpleMarkdownLinkStage((piece) => next.write(piece));
    const chunker = createSimpleMarkdownPieceChunker((piece) => links.write(piece));
    stage = {
      write: chunker.write,
      finish() {
        chunker.finish();
        links.finish();
        next.finish();
      }
    };
  }

  return { stage, collector };
};

/** 清理 Markdown 冗余格式，仅移除指定特殊字符前的转义，保留普通文本中的反斜杠。 */
export const simpleMarkdownText = (rawText: string) => {
  const plan = scanSimpleMarkdownTransforms(rawText);
  const trimmed = plan.start > 0 || plan.end < rawText.length;
  const hasContentTransform =
    plan.normalizeLineEndings ||
    plan.collapseNewlines ||
    plan.collapseWhitespace ||
    plan.controlChars ||
    plan.cleanLinks ||
    plan.unescape ||
    plan.collapseBackslashN ||
    plan.trimHeadings;

  if (!hasContentTransform) {
    return trimmed ? rawText.slice(plan.start, plan.end) : rawText;
  }

  const { stage, collector } = createSimpleMarkdownTransformer(plan);
  writeSimpleTextNormalized(rawText, plan, stage.write);
  stage.finish();
  return collector.finish();
};

/**
 * 将 Doc2x 的 HTML 表格转换为 Markdown，保留合并单元格占位和已有 Markdown 转义。
 * 未转义的管道符使用 HTML 实体，避免表格错列，也避免把 LaTeX 单竖线改成范数符号。
 */
export const htmlTable2Md = (content: string): string => {
  return content.replace(/<table>[\s\S]*?<\/table>/g, (htmlTable) => {
    try {
      // Clean up whitespace and newlines
      const cleanHtml = htmlTable.replace(/\n\s*/g, '');
      const rows = cleanHtml.match(/<tr>(.*?)<\/tr>/g);
      if (!rows) return htmlTable;

      // Parse table data
      const tableData: string[][] = [];
      let maxColumns = 0;

      // Try to convert to markdown table
      rows.forEach((row, rowIndex) => {
        if (!tableData[rowIndex]) {
          tableData[rowIndex] = [];
        }
        let colIndex = 0;
        // HTML 表头用 <th>，数据用 <td>。只匹配 td 时，标准 thead/th
        // 表格会丢掉列名，混用 th 行头的行也会缺列。
        const cells = row.match(/<t[dh][^>]*\/>|<t[dh][^>]*>.*?<\/t[dh]>/g) || [];

        cells.forEach((cell) => {
          while (tableData[rowIndex][colIndex]) {
            colIndex++;
          }
          const colspan = parseInt(cell.match(/colspan="(\d+)"/)?.[1] || '1');
          const rowspan = parseInt(cell.match(/rowspan="(\d+)"/)?.[1] || '1');
          let content = '';
          if (cell.endsWith('/>')) {
            content = '';
          } else {
            // 偶数个反斜杠没有转义管道符；奇数个已转义，保留其 Markdown/LaTeX 语义。
            content = cell
              .replace(/<t[dh][^>]*>|<\/t[dh]>/g, '')
              .trim()
              .replace(/(\\*)\|/g, (match, backslashes: string) =>
                backslashes.length % 2 === 0 ? `${backslashes}&#124;` : match
              );
          }
          for (let i = 0; i < rowspan; i++) {
            for (let j = 0; j < colspan; j++) {
              if (!tableData[rowIndex + i]) {
                tableData[rowIndex + i] = [];
              }
              tableData[rowIndex + i][colIndex + j] = i === 0 && j === 0 ? content : '^^';
            }
          }
          colIndex += colspan;
          maxColumns = Math.max(maxColumns, colIndex);
        });

        for (let i = 0; i < maxColumns; i++) {
          if (!tableData[rowIndex][i]) {
            tableData[rowIndex][i] = ' ';
          }
        }
      });
      const chunks: string[] = [];

      // 表头行可能比后面的数据行窄（首行只有标题单元格），列数不足会让分隔行
      // 少于数据列，Markdown 渲染时多出来的列会被丢弃，这里和数据行一样补齐。
      const headerCells = tableData[0]
        .slice(0, maxColumns)
        .map((cell) => (cell === '^^' ? ' ' : cell || ' '));
      while (headerCells.length < maxColumns) {
        headerCells.push(' ');
      }
      const headerRow = '| ' + headerCells.join(' | ') + ' |';
      chunks.push(headerRow);

      const separator = '| ' + Array(headerCells.length).fill('---').join(' | ') + ' |';
      chunks.push(separator);

      tableData.slice(1).forEach((row) => {
        const paddedRow = row
          .slice(0, maxColumns)
          .map((cell) => (cell === '^^' ? ' ' : cell || ' '));
        while (paddedRow.length < maxColumns) {
          paddedRow.push(' ');
        }
        chunks.push('| ' + paddedRow.join(' | ') + ' |');
      });

      return chunks.join('\n');
    } catch {
      return htmlTable;
    }
  });
};

export type MatchedImageUploadResult = {
  key: string;
  previewUrl?: string;
};

export type MarkdownImageMatchItem = {
  altText: string;
  url: string;
  fullMatch: string;
  index: number;
};

export type MarkdownImageBase = MarkdownImageMatchItem;

export type MarkdownImage = MarkdownImageBase &
  (
    | {
        type: 'base64';
        dataUrl: string;
        mime: string;
        base64: string;
      }
    | {
        type: 'http';
      }
  );

type MarkdownImageUploadController = (image: MarkdownImage) => Promise<MatchedImageUploadResult>;

export type MarkdownImageParseOptions = {
  parseBase64?: boolean;
  parseHttp?: boolean;
  controller?: MarkdownImageUploadController;
  controler?: MarkdownImageUploadController;
};

const base64DataUrlPrefix = 'data:image/';
const base64DataUrlMarker = ';base64,';
const base64BodyRegex = /^[A-Za-z0-9+/=]+$/;

/** 识别图片 data URL 并提取声明类型和编码；采用前缀定位避免大图正则捕获开销。 */
export const parseBase64ImageDataUrl = (url: string) => {
  if (!url.startsWith(base64DataUrlPrefix)) return undefined;
  const markerIndex = url.indexOf(base64DataUrlMarker, base64DataUrlPrefix.length);
  if (markerIndex <= base64DataUrlPrefix.length) return undefined;
  const subtype = url.slice(base64DataUrlPrefix.length, markerIndex);
  if (subtype.includes(';')) return undefined;
  const base64 = url.slice(markerIndex + base64DataUrlMarker.length);
  if (!base64 || !base64BodyRegex.test(base64)) return undefined;
  return { mime: `image/${subtype}`, base64 };
};
const mdHttpImageSrcRegex = /^https?:\/\/.+/;
const markdownImageUploadConcurrency = 5;

/**
 * 判断字符是否属于 CommonMark 定义的 ASCII 标点，供目的地址反转义使用。
 * 仅反转义 ASCII 标点，避免把 URL 中的普通反斜杠序列（如 `\\n`）误改写。
 */
const isAsciiPunctuation = (char: string) => {
  const code = char.charCodeAt(0);
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
};

/**
 * 还原 Markdown 图片目的地址中的反斜杠转义。
 * CommonMark 允许所有 ASCII 标点被转义，包含尖括号目的地址中的 `\\<` 与 `\\>`。
 */
export const unescapeMarkdownImageUrl = (url: string) => {
  if (!url.includes('\\')) return url;
  return url.replace(/\\([\s\S])/g, (match, char: string) =>
    isAsciiPunctuation(char) ? char : match
  );
};

/**
 * 保留历史 HTML <img> 标签正则片段导出以维持兼容；内部扫描已改为线性无回溯实现。
 */
export const htmlImgTokenPrefixPattern = String.raw`(<img\b(?:(?:[^"'<>]|"[^"]*"|'[^']*'))*?\s+src\s*=\s*)`;
export const htmlImgTokenValuePattern = '(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'=<>`]+))';
export const htmlImgTokenSuffixPattern = String.raw`((?:(?:[^"'<>]|"[^"]*"|'[^']*'))*>)`;

const isHtmlWhitespace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 13 || code === 12;

const isUnquotedAttrBreak = (code: number) =>
  isHtmlWhitespace(code) ||
  code === 34 || // "
  code === 39 || // '
  code === 61 || // =
  code === 60 || // <
  code === 62 || // >
  code === 96; // `

/**
 * 线性解析单个闭合 `<img ...>` 标签内的属性，仅提取首个 `src` 与 `alt`，
 * 避免引号属性值内的 `src=` / `alt=` 串味，且总耗时严格 O(L)。
 */
const parseHtmlImgTag = (tag: string, index: number): DocumentImageItem | undefined => {
  let cursor = 4; // 跳过 `<img`
  const limit = tag.length - 1; // 排除末尾 `>`
  let srcInfo:
    | { url: string; rawValStart: number; rawValEnd: number; quote: '"' | "'" }
    | undefined;
  let altText: string | undefined;

  while (cursor < limit) {
    while (cursor < limit && isHtmlWhitespace(tag.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= limit) break;
    if (tag.charCodeAt(cursor) === 47) {
      // 自闭合 `/`
      cursor++;
      continue;
    }

    const nameStart = cursor;
    // 直接核对属性名前一位是否为 HTML 空白，避免无值布尔属性消费尾部空白后误丢紧邻属性。
    const precededByWhitespace = nameStart > 4 && isHtmlWhitespace(tag.charCodeAt(nameStart - 1));
    while (cursor < limit && !isUnquotedAttrBreak(tag.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor === nameStart) {
      cursor++;
      continue;
    }
    const attrName = tag.slice(nameStart, cursor).toLowerCase();

    while (cursor < limit && isHtmlWhitespace(tag.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= limit || tag.charCodeAt(cursor) !== 61) {
      // 无值布尔属性
      continue;
    }
    cursor++; // 跳过 `=`
    while (cursor < limit && isHtmlWhitespace(tag.charCodeAt(cursor))) {
      cursor++;
    }
    if (cursor >= limit) break;

    const rawValStart = cursor;
    const quoteCode = tag.charCodeAt(cursor);
    let rawVal = '';
    let rawValEnd = cursor;
    let quote: '"' | "'" = '"';

    if (quoteCode === 34 || quoteCode === 39) {
      quote = quoteCode === 34 ? '"' : "'";
      const closeIndex = tag.indexOf(quote, cursor + 1);
      if (closeIndex === -1 || closeIndex >= limit) return undefined;
      rawVal = tag.slice(cursor + 1, closeIndex);
      rawValEnd = closeIndex + 1;
      cursor = rawValEnd;
    } else {
      while (cursor < limit && !isUnquotedAttrBreak(tag.charCodeAt(cursor))) {
        cursor++;
      }
      rawVal = tag.slice(rawValStart, cursor);
      rawValEnd = cursor;
    }

    if (precededByWhitespace && attrName === 'src' && !srcInfo) {
      const url = rawVal.trim();
      if (!url) return undefined;
      srcInfo = { url, rawValStart, rawValEnd, quote };
    } else if (precededByWhitespace && attrName === 'alt' && altText === undefined) {
      altText = rawVal.trim();
    }
  }

  if (!srcInfo) return undefined;
  const prefix = tag.slice(0, srcInfo.rawValStart);
  const suffix = tag.slice(srcInfo.rawValEnd);
  const quote = srcInfo.quote;

  return {
    format: 'html',
    altText: altText ?? '',
    url: srcInfo.url,
    fullMatch: tag,
    index,
    replace: (nextUrl: string) => (nextUrl ? `${prefix}${quote}${nextUrl}${quote}${suffix}` : '')
  };
};

/**
 * 线性无回溯扫描 HTML `<img>` 标签：先按引号配对找标签边界，再在闭合标签内提取属性。
 * 对无闭合 `>` 的退化输入（如 `<img src=x src=x ...`）保持 O(N)，杜绝 ReDoS。
 */
const scanHtmlImages = (text: string): DocumentImageItem[] => {
  const results: DocumentImageItem[] = [];
  const openRegex = /<img\b/gi;
  let match: RegExpExecArray | null;

  while ((match = openRegex.exec(text)) !== null) {
    const tagStart = match.index;
    let pos = tagStart + 4;
    let quoteCode = 0;
    let quoteStart = -1;
    let tagEnd = -1;
    let abortAt = -1;

    while (pos < text.length) {
      const code = text.charCodeAt(pos);
      if (quoteCode !== 0) {
        if (code === quoteCode) {
          quoteCode = 0;
          quoteStart = -1;
        }
        pos++;
        continue;
      }
      if (code === 34 || code === 39) {
        quoteCode = code;
        quoteStart = pos;
        pos++;
        continue;
      }
      if (code === 60) {
        abortAt = pos;
        break;
      }
      if (code === 62) {
        tagEnd = pos + 1;
        break;
      }
      pos++;
    }

    if (abortAt !== -1) {
      openRegex.lastIndex = abortAt;
      continue;
    }
    if (tagEnd === -1) {
      // 未闭合引号最多在文末出现一次，仅从其后继续；无未闭合引号说明后续无 `<` 和 `>`，直接结束。
      if (quoteCode === 0) break;
      openRegex.lastIndex = quoteStart + 1;
      continue;
    }

    const item = parseHtmlImgTag(text.slice(tagStart, tagEnd), tagStart);
    if (item) results.push(item);
    openRegex.lastIndex = tagEnd;
  }

  return results;
};

export type DocumentImageItem = {
  /** markdown: `![alt](url)` 语法；html: `<img src="url" ...>` 标签 */
  format: 'markdown' | 'html';
  altText: string;
  url: string;
  fullMatch: string;
  index: number;
  /**
   * 闭包封装语法形态的替换逻辑：markdown 重建 `![alt](nextUrl)`；
   * html 保留标签结构仅替换 src（表格 HTML 块内的 markdown 语法不会被渲染）。
   * nextUrl 为空时整体移除。
   */
  replace: (nextUrl: string) => string;
};

/**
 * 统一扫描文档图片占位符：markdown 图片语法与 HTML `<img>` 标签。
 *
 * HTML 形态主要来自外部解析服务保留的表格（docx/xlsx 单元格内嵌
 * `<img src="data:image/...;base64,...">`）。单次扫描输出按偏移排序的
 * 无重叠区间，防止嵌套语法（如属性值内含另一形态的图片语法）导致
 * 文本切片回退损坏。
 */
export const matchDocumentImages = (text = ''): DocumentImageItem[] => {
  if (!text || typeof text !== 'string') return [];

  const rawMatches: DocumentImageItem[] = [];

  for (const item of scanMarkdownImages(text)) {
    rawMatches.push({
      format: 'markdown',
      altText: item.altText,
      url: item.url,
      fullMatch: item.fullMatch,
      index: item.index,
      replace: item.replace
    });
  }

  for (const item of scanHtmlImages(text)) {
    rawMatches.push(item);
  }

  rawMatches.sort((left, right) => left.index - right.index);

  const safeMatches: DocumentImageItem[] = [];
  let lastOccupiedEnd = 0;

  for (const item of rawMatches) {
    if (item.index >= lastOccupiedEnd) {
      safeMatches.push(item);
      lastOccupiedEnd = item.index + item.fullMatch.length;
    }
  }

  return safeMatches;
};

/**
 * 一次线性扫描，记录每个 `[` 配对的 `]`。CommonMark 允许图片描述里出现成对的方括号
 * （如 `![图 [1]](url)`）；转义的方括号不参与配对，配对也不跨越空行或疑似块级边界。
 *
 * 反引号和可能开始 HTML 标签的 `<`（后跟字母、`/`、`!` 或 `?`）优先级高于方括号配对。
 * 为避免误判，左右方括号之间出现它们时不记录配对，图片描述回到原有的「第一个右方括号」规则。
 * 描述里嵌套的链接或图片（内层 `]` 后紧跟 `(`）的目的地址可能含有 `](`，仅凭方括号无法
 * 确定边界，因此同样不记录外层配对。这样配对结果只会在原规则之外多识别纯文本的嵌套方括号，
 * 不会让描述越过代码、HTML 或链接地址。
 */
const pairSquareBrackets = (text: string) => {
  // 只保守扩展纯文本描述，不尝试完整解析块语法；疑似标题、列表、引用等行不与相邻行配对。
  const possibleBlockStart = /(?:[#>*_~+=-]|\d{1,9}[.)](?:[ \t\r\n]|$))/y;
  /** 空行与疑似块级行都会中断跨行配对，只返回布尔值，避免逐行分配对象。 */
  const isBoundaryLine = (from: number) => {
    let cursor = from;
    while (text[cursor] === ' ' || text[cursor] === '\t') cursor++;
    possibleBlockStart.lastIndex = cursor;
    return (
      cursor >= text.length ||
      text[cursor] === '\r' ||
      text[cursor] === '\n' ||
      possibleBlockStart.test(text)
    );
  };

  const pairs = new Map<number, number>();
  const stack: number[] = [];
  let lineIsBoundary = isBoundaryLine(0);
  // 最近一个反引号、HTML 标签开头或嵌套链接地址的位置；左方括号在它之前的配对不记录。
  let lastInlineMarkup = -1;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '\r' || char === '\n') {
      // CRLF 只算一次换行；单独 CR 和 LF 也是换行，不能靠后续文本清理补救扫描边界。
      const nextLineStart = i + (char === '\r' && text[i + 1] === '\n' ? 2 : 1);
      const nextIsBoundary = isBoundaryLine(nextLineStart);
      if (lineIsBoundary || nextIsBoundary) stack.length = 0;
      lineIsBoundary = nextIsBoundary;
      i = nextLineStart - 1;
      continue;
    }

    if (char === '\\') {
      // 行尾反斜杠可转义硬换行，但不能跳过下一轮的空行或块边界检查。
      if (text[i + 1] !== '\r' && text[i + 1] !== '\n') i++;
    } else if (char === '`' || (char === '<' && /[A-Za-z/!?]/.test(text[i + 1] ?? ''))) {
      lastInlineMarkup = i;
    } else if (char === '[') {
      stack.push(i);
    } else if (char === ']') {
      const open = stack.pop();
      if (open !== undefined && open > lastInlineMarkup) pairs.set(open, i);
      // 嵌套的链接或图片：外层仍未闭合的左方括号都不再记录配对。
      if (stack.length > 0 && text[i + 1] === '(') lastInlineMarkup = i;
    }
  }

  return pairs;
};

/**
 * 扫描行内图片，区分目的地址与可选标题，并记录仅替换地址的闭包。
 * 裸地址配对括号，尖括号地址按 > 结束；标题不参与 URL 识别。
 * 不完整节点跳过后继续扫描，不改变既有 HTML 图片的重叠过滤逻辑。
 */
const scanMarkdownImages = (text = '') => {
  if (!text || typeof text !== 'string') return [];

  const matches: (MarkdownImageMatchItem & {
    replace: DocumentImageItem['replace'];
    replaceAltText: (nextAltText: string) => string;
  })[] = [];
  let start = 0;
  let bracketPairs: Map<number, number> | undefined;
  let firstClosing: number | undefined;
  let lastOpeningBeforeClosing = -1;

  /**
   * 普通描述只查找第一个未转义的右方括号；其前出现内层左方括号时才懒加载配对表。
   * 顺序扫描的后续候选复用同一个右方括号，避免未闭合片段反复扫描相同后缀。
   * 配对不存在或其后不是 `(` 时仍用第一个右括号，保留原有的宽松匹配。
   */
  const findClosingBracket = (altStart: number) => {
    // 候选起点只前移且总在 `[` 后，转义状态一致，中间候选可安全复用缓存。
    if (firstClosing === undefined || (firstClosing !== -1 && firstClosing < altStart)) {
      firstClosing = -1;
      for (let i = altStart; i < text.length; i++) {
        if (text[i] === '\\') {
          i++;
        } else if (text[i] === ']') {
          firstClosing = i;
          break;
        }
      }
      // 每个新右括号只反查一次；外层左括号位于 altStart - 1，反查不会超出本段。
      lastOpeningBeforeClosing = firstClosing === -1 ? -1 : text.lastIndexOf('[', firstClosing - 1);
    }
    if (firstClosing === -1 || lastOpeningBeforeClosing < altStart) return firstClosing;

    bracketPairs ??= pairSquareBrackets(text);
    const paired = bracketPairs.get(altStart - 1);
    return paired !== undefined && text[paired + 1] === '(' ? paired : firstClosing;
  };

  /** 只用于本次扫描，返回原文中的地址区间和图片结束位置。 */
  const readDestination = (contentStart: number) => {
    let cursor = contentStart;
    const skipWhitespace = () => {
      let lineEndingCount = 0;

      while (cursor < text.length) {
        const char = text[cursor];
        if (char === ' ' || char === '\t') {
          cursor++;
          continue;
        }
        if (char === '\r') {
          lineEndingCount++;
          cursor += text[cursor + 1] === '\n' ? 2 : 1;
          continue;
        }
        if (char === '\n') {
          lineEndingCount++;
          cursor++;
          continue;
        }
        break;
      }

      // Inline link components may be separated by spaces/tabs and at most one line ending.
      return lineEndingCount <= 1;
    };
    if (!skipWhitespace()) return;
    const angled = text[cursor] === '<';
    if (angled) cursor++;
    const urlStart = cursor;
    let depth = 0;

    while (cursor < text.length) {
      const char = text[cursor];
      if (char === '\\') {
        cursor += 2;
        continue;
      }
      if (angled) {
        if (char === '>') break;
        if (char === '<' || char === '\r' || char === '\n') return;
      } else {
        if (/[ \t\r\n]/.test(char) || (char === ')' && depth === 0)) break;
        if (char === '(') depth++;
        if (char === ')') depth--;
      }
      cursor++;
    }
    if (depth !== 0 || (angled && text[cursor] !== '>')) return;
    const urlEnd = cursor;
    if (angled) cursor++;
    const afterDestination = cursor;
    if (!skipWhitespace()) return;

    if (text[cursor] !== ')') {
      // 标题必须由空白分隔；引号或括号包裹的说明不能送给下载回调。
      if (cursor === afterDestination) return;
      const opening = text[cursor];
      if (opening !== '"' && opening !== "'" && opening !== '(') return;
      const closing = opening === '(' ? ')' : opening;
      cursor++;
      let titleLineHasContent = false;
      while (cursor < text.length && text[cursor] !== closing) {
        if (text[cursor] === '\\') {
          cursor += 2;
          titleLineHasContent = true;
          continue;
        }
        if (text[cursor] === '\r' || text[cursor] === '\n') {
          if (!titleLineHasContent) return;
          titleLineHasContent = false;
          cursor += text[cursor] === '\r' && text[cursor + 1] === '\n' ? 2 : 1;
          continue;
        }
        if (opening === '(' && text[cursor] === '(') return;
        if (text[cursor] !== ' ' && text[cursor] !== '\t') {
          titleLineHasContent = true;
        }
        cursor++;
      }
      if (cursor >= text.length) return;
      cursor++;
      if (!skipWhitespace()) return;
    }
    if (text[cursor] !== ')') return;
    return { urlStart, urlEnd, imageEnd: cursor + 1 };
  };

  while (start < text.length) {
    const imageStart = text.indexOf('![', start);
    if (imageStart === -1) break;

    const altStart = imageStart + 2;
    const altEnd = findClosingBracket(altStart);
    // 后缀没有未转义的右括号，后续候选也不可能构成图片。
    if (altEnd === -1) break;
    if (text[altEnd + 1] !== '(') {
      start = imageStart + 2;
      continue;
    }

    const destination = readDestination(altEnd + 2);
    if (!destination) {
      start = imageStart + 2;
      continue;
    }

    const { urlStart, urlEnd, imageEnd } = destination;
    const fullMatch = text.slice(imageStart, imageEnd);
    matches.push({
      altText: text.slice(altStart, altEnd),
      url: text.slice(urlStart, urlEnd),
      fullMatch,
      index: imageStart,
      // 保留 alt、空白、尖括号和标题，仅替换原地址，空 key 仍删除整个节点。
      replace: (nextUrl) =>
        nextUrl
          ? fullMatch.slice(0, urlStart - imageStart) +
            nextUrl +
            fullMatch.slice(urlEnd - imageStart)
          : '',
      replaceAltText: (nextAltText) =>
        fullMatch.slice(0, altStart - imageStart) +
        nextAltText +
        fullMatch.slice(altEnd - imageStart)
    });

    start = imageEnd;
  }

  return matches;
};

/** 提取图片 URL 与完整原文节点；保留既有返回结构，不暴露内部替换闭包。 */
export const matchMarkdownImages = (text = ''): MarkdownImageMatchItem[] =>
  scanMarkdownImages(text).map(
    ({ replace: _replace, replaceAltText: _replaceAltText, ...item }) => item
  );

/**
 * 替换 Markdown 图片的 alt 文本并保留目的地址、标题和原始分隔符。
 * 仅接受完整的单个图片节点，避免对格式不完整的片段产生猜测式改写。
 */
export const replaceMarkdownImageAltText = (fullMatch: string, nextAltText: string) => {
  const match = scanMarkdownImages(fullMatch)[0];
  if (!match || match.index !== 0 || match.fullMatch !== fullMatch) return fullMatch;
  return match.replaceAltText(nextAltText);
};

type ParsedDocumentImage = MarkdownImage & { item: DocumentImageItem };

/**
 * 处理文档图片（markdown 语法与 HTML <img> 标签），并统一执行 markdown 文本清理。
 *
 * base64 图片默认会被解析：传入上传回调时替换成对象存储 key，不传回调或上传失败时删除，
 * 避免大体积 base64 继续在解析链路中流转。http 图片默认不处理，开启后可复用同一个
 * 上传回调转存；没有回调或转存失败时保留原 URL。
 */
export const parseMarkdownBase64Images = async (
  text: string,
  imageOptions: MarkdownImageParseOptions = {}
) => {
  const {
    parseBase64 = true,
    parseHttp = false,
    controller = imageOptions.controler
  } = imageOptions;

  const images: ParsedDocumentImage[] = [];

  for (const item of matchDocumentImages(text)) {
    const url = item.format === 'markdown' ? unescapeMarkdownImageUrl(item.url) : item.url;
    const base64Image = parseBase64 ? parseBase64ImageDataUrl(url) : undefined;

    if (base64Image) {
      const { mime, base64 } = base64Image;

      images.push({
        type: 'base64',
        altText: item.altText,
        url,
        dataUrl: url,
        mime,
        base64,
        fullMatch: item.fullMatch,
        index: item.index,
        item
      });
      continue;
    }

    if (parseHttp && mdHttpImageSrcRegex.test(url)) {
      images.push({
        type: 'http',
        altText: item.altText,
        url,
        fullMatch: item.fullMatch,
        index: item.index,
        item
      });
    }
  }

  if (images.length === 0) return simpleMarkdownText(text);

  const preservedMarkdownImages = new Map<string, string>();
  const preserveMarkdownImage = (image: ParsedDocumentImage, index: number) => {
    const token = `__FASTGPT_MARKDOWN_IMAGE_${index}_PLACEHOLDER__`;
    preservedMarkdownImages.set(token, image.fullMatch);
    return token;
  };

  const uploadResults = controller
    ? await batchRun({
        arr: images,
        fn: async (image, index) => {
          try {
            // 上传回调返回的是对象存储 key，markdown 中先保留 key，后续业务层再决定是否签名成 URL。
            const { key } = await controller(image);
            return key ? image.item.replace(key) : '';
          } catch {
            return image.type === 'http' ? preserveMarkdownImage(image, index) : '';
          }
        },
        batchSize: markdownImageUploadConcurrency
      })
    : images.map((image, index) =>
        image.type === 'http' ? preserveMarkdownImage(image, index) : ''
      );

  let result = '';
  let lastIndex = 0;

  for (const [index, image] of images.entries()) {
    result += text.slice(lastIndex, image.index);
    result += uploadResults[index];
    lastIndex = image.index + image.fullMatch.length;
  }

  const cleanedText = simpleMarkdownText(result + text.slice(lastIndex));

  return Array.from(preservedMarkdownImages.entries()).reduce(
    (text, [token, rawMarkdown]) => text.replaceAll(token, rawMarkdown),
    cleanedText
  );
};

const MARKDOWN_INLINE_ENTITY_MAP: Record<string, string> = {
  '&': '&#38;',
  '<': '&#60;',
  '>': '&#62;',
  '\\': '&#92;',
  '*': '&#42;',
  _: '&#95;',
  '~': '&#126;',
  '`': '&#96;',
  '[': '&#91;',
  ']': '&#93;',
  '(': '&#40;',
  ')': '&#41;',
  '!': '&#33;',
  $: '&#36;',
  '|': '&#124;',
  ':': '<!-- -->&#58;',
  '@': '<!-- -->&#64;'
};

/**
 * 将动态单行文本转义为 Markdown 纯文本片段（基于十进制 HTML 字符引用）：
 * - 压缩换行与首尾空白，避免破坏单行模板结构或引入块级语法；
 * - 使用数值实体而非反斜杠转义，避免触发 FastGPT `mdTextFormat` / `remark-math` 的 `\[...\]`、`\(...\)` 公式解析；
 * - 在 `:`、`@`、`www.` 处插入会被 `rehype-sanitize` 剥离的 HTML 注释打断相邻文本节点，阻断 `remark-gfm` AST 阶段对解码后字符的裸链接识别。
 */
export const escapeMarkdownInlineText = (text: string): string =>
  text
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/[&<>\\*_~`[\]()!$|:@]/g, (char) => MARKDOWN_INLINE_ENTITY_MAP[char])
    .replace(/(^|[^A-Za-z0-9_])(www)\./gi, '$1$2<!-- -->&#46;');
