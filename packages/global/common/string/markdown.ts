import { batchRun } from '../system/utils';

// 单片控制为 48 KiB 字符（UTF-16 约 96 KiB < V8 128 KiB 大对象阈值），让正则中间串在新生代即可回收。
const SIMPLE_MARKDOWN_CHUNK_SIZE = 48 * 1024;
const SIMPLE_MARKDOWN_NEWLINE_SCAN_LIMIT = 16 * 1024;
const SIMPLE_MARKDOWN_MAX_LINK_SPAN = 256 * 1024;

// 用捕获左侧字符 + 前瞻右侧字符代替后行断言，兼容 iOS < 16.4 Safari。
const SIMPLE_MARKDOWN_INLINE_WS_REG = /(\S)[^\S\r\n]{2,}(?=\S)/g;
const SIMPLE_MARKDOWN_CONTROL_REG = /[\x00-\x08]/g;
const SIMPLE_MARKDOWN_LINK_REG = /\[([^\]]+)\]\((.+?)\)/g;
// 连字符放在字符组末尾，避免形成包含数字和大写字母的 +-_ 范围。
const SIMPLE_MARKDOWN_ESCAPE_REG = /\\([#`!*()+_\[\]{}\\.-])/g;
const SIMPLE_MARKDOWN_HEADING_SPACE_REG = /(\n) +(?=#|```|~~~)/g;
const SIMPLE_MARKDOWN_LINE_TERMINATOR_REG = /[\n\r\u2028\u2029]/;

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

/** 判断单行超长文本中 `index` 是否处于不跨空白、反斜杠、括号、围栏符号与代理对的安全切点。 */
const isSafeIntraLineCut = (text: string, index: number) => {
  const prev = text.charCodeAt(index - 1);
  const curr = text.charCodeAt(index);
  return (
    prev > 32 &&
    curr > 32 &&
    prev !== 92 && // \\
    prev !== 91 && // [
    prev !== 93 && // ]
    curr !== 93 && // ]
    prev !== 96 && // `
    curr !== 96 && // `
    prev !== 126 && // ~
    curr !== 126 && // ~
    !(prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) &&
    !isSimpleTextWhitespaceCode(prev) &&
    !isSimpleTextWhitespaceCode(curr)
  );
};

/** 执行 simpleText 的正文归一化（不含首尾 trim，供分块复用）。 */
const normalizeSimpleTextSlice = (slice: string) => {
  let text = slice;
  if (text.includes('\r')) text = text.replace(/\r\n|\r/g, '\n');
  if (text.includes('\n\n\n')) text = text.replace(/\n{3,}/g, '\n\n');
  text = text.replace(SIMPLE_MARKDOWN_INLINE_WS_REG, '$1 ');
  text = text.replace(SIMPLE_MARKDOWN_CONTROL_REG, ' ');
  return text;
};

/** 执行链接清理后的转义符移除、\\n 折叠与标题/代码块行首去空格。 */
const cleanMarkdownPostRules = (slice: string) => {
  let text = slice;
  if (text.includes('\\')) {
    text = text.replace(SIMPLE_MARKDOWN_ESCAPE_REG, '$1');
    if (text.includes('\\\\n')) text = text.replace(/\\\\n/g, '\\n');
  }
  if (text.includes('\n ')) {
    text = text.replace(SIMPLE_MARKDOWN_HEADING_SPACE_REG, '$1');
  }
  return text;
};

const cleanMarkdownSlice = (slice: string) => {
  let text = normalizeSimpleTextSlice(slice);
  if (text.includes('](')) {
    text = text.replace(SIMPLE_MARKDOWN_LINK_REG, (_match, linkText: string, url: string) => {
      const cleanedLinkText = linkText.replace(/\n/g, ' ').trim();
      if (!url) return '';
      return `[${cleanedLinkText}](${url})`;
    });
  }
  return cleanMarkdownPostRules(text);
};

/** 判断 `closeIndex` 处的 `]` 能否形成合法的 `](url)`，成立时返回闭合 `)` 后一位，否则返回 -1。 */
const findLinkEnd = ({
  text,
  closeIndex,
  end
}: {
  text: string;
  closeIndex: number;
  end: number;
}) => {
  const urlStart = closeIndex + 2;
  if (urlStart >= end || text.charCodeAt(closeIndex + 1) !== 40) return -1;
  for (let i = urlStart; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) return -1;
    if (code === 41 && i > urlStart) {
      // 连同首尾 `(`/`)` 一起归一化，确保 `(\u2028 v)` 等行内空白折叠与整串行为完全一致。
      const normalizedParen = normalizeSimpleTextSlice(text.slice(closeIndex + 1, i + 1));
      return normalizedParen.length >= 3 &&
        !SIMPLE_MARKDOWN_LINE_TERMINATOR_REG.test(normalizedParen)
        ? i + 1
        : -1;
    }
  }
  return -2; // 一直扫描到文本末尾既无换行也无 `)`，调用方可据此剪枝后续同类探测。
};

/** 在 `[pos, end)` 内寻找下一个不破坏跨块规则的原始切点（优先落在换行串正前方）。 */
const findNextRawChunkEnd = ({ text, pos, end }: { text: string; pos: number; end: number }) => {
  const target = Math.min(end, pos + SIMPLE_MARKDOWN_CHUNK_SIZE);
  if (target >= end) return end;

  let searchStart = target;
  while (searchStart > pos) {
    const code = text.charCodeAt(searchStart - 1);
    if (code !== 10 && code !== 13) break;
    searchStart--;
  }
  if (
    searchStart > pos &&
    (text.charCodeAt(searchStart) === 10 || text.charCodeAt(searchStart) === 13)
  ) {
    return searchStart;
  }

  let scan = target;
  while (scan < end && (text.charCodeAt(scan) === 10 || text.charCodeAt(scan) === 13)) scan++;
  const scanLimit = Math.min(end, scan + SIMPLE_MARKDOWN_NEWLINE_SCAN_LIMIT);
  for (let i = scan; i < scanLimit; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) return i;
  }

  for (let i = target; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      const prev = text.charCodeAt(i - 1);
      if (prev !== 10 && prev !== 13) return i;
      continue;
    }
    if (isSafeIntraLineCut(text, i)) return i;
  }
  return end;
};

/** 裁剪分片数组首尾空白，返回有效切片区间 `[left, right]`（空时 `left > right`）。 */
const trimChunkBounds = (chunks: string[]) => {
  let left = 0;
  let right = chunks.length - 1;
  while (left <= right) {
    const trimmed = chunks[left].trimStart();
    if (trimmed) {
      chunks[left] = trimmed;
      break;
    }
    left++;
  }
  while (right >= left) {
    const trimmed = chunks[right].trimEnd();
    if (trimmed) {
      chunks[right] = trimmed;
      break;
    }
    right--;
  }
  return { left, right };
};

/** 分片清理超长合法链接 `[...](url)`，防止极端跨数兆链接一次性分配大串。 */
const appendGiantLinkChunks = ({
  text,
  pos,
  openIndex,
  closeIndex,
  linkEnd,
  precededByNonWs,
  out
}: {
  text: string;
  pos: number;
  openIndex: number;
  closeIndex: number;
  linkEnd: number;
  precededByNonWs: boolean;
  out: string[];
}) => {
  // `openIndex - pos` 不超过单个常规块大小；把 `[` 并入前缀可同时保留空白压缩与 `\[` 转义语义。
  const prefixRaw = text.slice(pos, openIndex + 1);
  out.push(
    precededByNonWs ? cleanMarkdownSlice(`x${prefixRaw}`).slice(1) : cleanMarkdownSlice(prefixRaw)
  );

  const linkPieces: string[] = [];
  let cursor = openIndex + 1;
  while (cursor < closeIndex) {
    const next = findNextRawChunkEnd({ text, pos: cursor, end: closeIndex });
    const normalized = normalizeSimpleTextSlice(text.slice(cursor, next)).replace(/\n/g, ' ');
    if (normalized) linkPieces.push(normalized);
    cursor = next;
  }

  const { left, right } = trimChunkBounds(linkPieces);
  let trailingSlashes = '';
  if (left <= right) {
    // 链接文本 trim 后尾部若暴露反斜杠，需与 `](url)` 合并执行反转义。
    const last = linkPieces[right];
    let slashStart = last.length;
    while (slashStart > 0 && last.charCodeAt(slashStart - 1) === 92) slashStart--;
    if (slashStart < last.length) {
      trailingSlashes = last.slice(slashStart);
      linkPieces[right] = last.slice(0, slashStart);
    }
    for (let i = left; i <= right; i++) {
      if (linkPieces[i]) out.push(cleanMarkdownPostRules(linkPieces[i]));
    }
  }

  const normalizedParen = normalizeSimpleTextSlice(text.slice(closeIndex + 1, linkEnd));
  out.push(cleanMarkdownPostRules(`${trailingSlashes}]${normalizedParen}`));
};

/** 清理 Markdown 冗余格式，仅移除指定特殊字符前的转义，保留普通文本中的反斜杠。 */
export const simpleMarkdownText = (rawText = '') => {
  const length = rawText.length;
  let start = 0;
  while (start < length && isSimpleTextWhitespaceCode(rawText.charCodeAt(start))) start++;
  let end = length;
  while (end > start && isSimpleTextWhitespaceCode(rawText.charCodeAt(end - 1))) end--;
  if (start >= end) return '';

  if (end - start <= SIMPLE_MARKDOWN_CHUNK_SIZE) {
    const slice = start === 0 && end === length ? rawText : rawText.slice(start, end);
    return cleanMarkdownSlice(slice).trim();
  }

  const chunks: string[] = [];
  let changed = false;
  let pos = start;
  let precededByNonWs = false;
  // 单调缓存后方首个 `[` 与 `]` 的链接探测结果，确保遇未闭合 `[` 或无 `)` 长行时严格 O(N)。
  let nextOpenIndex = rawText.indexOf('[', start);
  let cachedCloseIndex = -2;
  let cachedLinkEnd = -1;
  let noUrlCloseFrom = -1;

  const findUnclosedOpenBefore = (limit: number) => {
    let lastClose = -1;
    for (let i = limit - 1; i >= nextOpenIndex; i--) {
      if (rawText.charCodeAt(i) === 93) {
        lastClose = i;
        break;
      }
    }
    const openIdx = lastClose === -1 ? nextOpenIndex : rawText.indexOf('[', lastClose + 1);
    return openIdx !== -1 && openIdx < limit ? openIdx : -1;
  };

  const probeLinkEnd = (closeIndex: number) => {
    if (noUrlCloseFrom !== -1 && closeIndex + 2 >= noUrlCloseFrom) return -1;
    const found = findLinkEnd({ text: rawText, closeIndex, end });
    if (found === -2) {
      noUrlCloseFrom = closeIndex + 2;
      return -1;
    }
    return found;
  };

  while (pos < end) {
    let cut = findNextRawChunkEnd({ text: rawText, pos, end });
    let nextPrecededByNonWs = false;

    if (cut < end && nextOpenIndex !== -1 && nextOpenIndex < cut) {
      let spanOpen = -1;
      let spanClose = -1;
      let spanEnd = -1;

      // 1. 若单行切点落在 `](url)` 内部，优先按最左匹配延展到闭合 `)`（URL 内可能含 `[` 或 `]`）。
      const cutCode = rawText.charCodeAt(cut);
      if (cutCode !== 10 && cutCode !== 13) {
        let lineStart = cut;
        while (lineStart > pos) {
          const c = rawText.charCodeAt(lineStart - 1);
          if (c === 10 || c === 13) break;
          lineStart--;
        }
        let searchFrom = Math.max(lineStart, nextOpenIndex + 1);
        while (searchFrom < cut) {
          const closeIdx = rawText.indexOf('](', searchFrom);
          if (closeIdx === -1 || closeIdx >= cut) break;
          const urlEnd = probeLinkEnd(closeIdx);
          if (urlEnd > cut) {
            const openIdx = findUnclosedOpenBefore(closeIdx);
            if (openIdx !== -1) {
              spanOpen = openIdx;
              spanClose = closeIdx;
              spanEnd = urlEnd;
              break;
            }
          }
          searchFrom = closeIdx + 2;
        }
      }

      // 2. 否则检查 cut 前是否存在未闭合 `[` 且后方闭合为合法 `](url)`。
      if (spanEnd === -1) {
        const firstOpenAfterClose = findUnclosedOpenBefore(cut);
        if (firstOpenAfterClose !== -1) {
          if (cachedCloseIndex !== -1 && cachedCloseIndex < cut) {
            cachedCloseIndex = rawText.indexOf(']', cut);
            if (cachedCloseIndex >= end) cachedCloseIndex = -1;
            cachedLinkEnd = cachedCloseIndex === -1 ? -1 : probeLinkEnd(cachedCloseIndex);
          }
          if (cachedLinkEnd !== -1) {
            spanOpen = firstOpenAfterClose;
            spanClose = cachedCloseIndex;
            spanEnd = cachedLinkEnd;
          }
        }
      }

      if (spanEnd !== -1) {
        // 链接在 `)` 处闭合；若紧随其后是行内空白，下一块用非空白哨兵保持行内空白压缩语义。
        const afterCode = spanEnd < end ? rawText.charCodeAt(spanEnd) : -1;
        nextPrecededByNonWs =
          afterCode !== -1 &&
          afterCode !== 10 &&
          afterCode !== 13 &&
          isSimpleTextWhitespaceCode(afterCode);

        if (spanEnd - pos <= SIMPLE_MARKDOWN_MAX_LINK_SPAN) {
          cut = spanEnd;
        } else {
          appendGiantLinkChunks({
            text: rawText,
            pos,
            openIndex: spanOpen,
            closeIndex: spanClose,
            linkEnd: spanEnd,
            precededByNonWs,
            out: chunks
          });
          changed = true;
          pos = spanEnd;
          precededByNonWs = nextPrecededByNonWs;
          if (nextOpenIndex < pos) nextOpenIndex = rawText.indexOf('[', pos);
          continue;
        }
      }
    }

    const slice = rawText.slice(pos, cut);
    const cleaned = precededByNonWs
      ? cleanMarkdownSlice(`x${slice}`).slice(1)
      : cleanMarkdownSlice(slice);
    if (cleaned !== slice) changed = true;
    chunks.push(cleaned);
    pos = cut;
    precededByNonWs = nextPrecededByNonWs;
    if (nextOpenIndex !== -1 && nextOpenIndex < pos) nextOpenIndex = rawText.indexOf('[', pos);
  }

  if (!changed) {
    return start === 0 && end === length ? rawText : rawText.slice(start, end);
  }
  const { left, right } = trimChunkBounds(chunks);
  return left > right ? '' : chunks.slice(left, right + 1).join('');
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
