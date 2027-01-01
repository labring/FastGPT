import { ReadFileFormatError, ReadFileLimitError } from '../error';
import { preflightZipArchive } from './zipPreflight';

const maxXlsxEntries = 10_000;
const maxXmlTagBytes = 64 * 1024;

type Coordinate = {
  r: number;
  c: number;
};

type Range = {
  s: Coordinate;
  e: Coordinate;
};

export type XlsxPreflightLimits = {
  maxRows: number;
  maxBackupDataCells?: number;
  maxColumns: number;
  maxMergedCells: number;
  maxUncompressedBytes: number;
} & ({ maxCells: number; maxCellElements?: never } | { maxCells?: never; maxCellElements: number });

type XlsxPreflightResult = {
  worksheetCount: number;
  workbookCellCount: number;
  workbookCellElementCount: number;
  workbookMergedCellCount: number;
  uncompressedBytes: number;
};

const getLocalName = (name: string) => name.split(':').at(-1)?.toLowerCase() ?? '';

const getStartTagName = (tag: string) => {
  if (/^<\s*[!?/]/.test(tag)) return;
  return tag.match(/^<\s*([^\s/>]+)/)?.[1];
};

const getTagAttribute = ({ tag, name }: { tag: string; name: string }) => {
  const attributeRegex = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(["'])(.*?)\\1`, 'i');
  return tag.match(attributeRegex)?.[2];
};

/**
 * 增量切分 XML 开始 tag。只缓存当前 tag，并识别引号内的 `>`、comment、CDATA 和 PI，
 * 避免为了 worksheet 坐标预检拼接完整 XML entry。
 */
const createXmlTagScanner = ({ onStartTag }: { onStartTag: (tag: string) => void }) => {
  const tagBuffer = Buffer.allocUnsafe(maxXmlTagBytes);
  let tagLength = 0;
  let insideTag = false;
  let quote = 0;
  let disabled = false;
  let specialEnd: '?>' | '-->' | ']]>' | undefined;

  const appendByte = (byte: number) => {
    if (tagLength >= maxXmlTagBytes) {
      throw new ReadFileLimitError(
        `XLSX XML tag exceeds the maximum length of ${maxXmlTagBytes} bytes`
      );
    }
    tagBuffer[tagLength] = byte;
    tagLength += 1;
  };

  // 仅在前缀刚收齐时识别特殊标记。普通 tag 不做 ASCII 解码，跨 chunk 保留终止符。
  const scanPrefix = (): typeof specialEnd => {
    // 与 Buffer.toString('ascii') 相同，比较时忽略最高位。
    const marker = tagBuffer[1] & 0x7f;
    if (tagLength === 2 && marker === 0x3f) return '?>';
    if (marker !== 0x21) return;
    if (tagLength === 4 && tagBuffer.toString('ascii', 0, 4) === '<!--') return '-->';
    if (tagLength === 9) {
      const prefix = tagBuffer.toString('ascii', 0, 9).toLowerCase();
      if (prefix === '<!doctype') {
        throw new ReadFileFormatError('XLSX XML must not contain a DOCTYPE declaration');
      }
      if (prefix === '<![cdata[') return ']]>';
    }
  };

  const finishTag = () => {
    const tag = specialEnd ? undefined : tagBuffer.toString('utf8', 0, tagLength);
    tagLength = 0;
    insideTag = false;
    quote = 0;
    specialEnd = undefined;
    if (tag) onStartTag(tag);
  };

  return {
    write(chunk: Buffer) {
      if (disabled) return;

      for (let index = 0; index < chunk.length; index++) {
        // onStartTag 可能禁用非 worksheet 扫描，不能继续消费当前 chunk 污染状态。
        if (disabled) return;

        const byte = chunk[index];
        if (!insideTag) {
          if (byte !== 0x3c) continue;
          insideTag = true;
          appendByte(byte);
          continue;
        }

        appendByte(byte);

        if (!specialEnd && tagLength <= 9) specialEnd = scanPrefix();
        if (specialEnd) {
          if (
            byte === 0x3e &&
            tagBuffer.toString('latin1', tagLength - specialEnd.length, tagLength) === specialEnd
          ) {
            finishTag();
          }
          continue;
        }

        if (quote !== 0) {
          if (byte === quote) quote = 0;
          continue;
        }
        if (byte === 0x22 || byte === 0x27) {
          quote = byte;
          continue;
        }
        if (byte === 0x3e) finishTag();
      }
    },
    finish() {
      if (insideTag) throw new ReadFileFormatError('XLSX XML contains an unterminated tag');
    },
    disable() {
      disabled = true;
      specialEnd = undefined;
      tagLength = 0;
      insideTag = false;
      quote = 0;
    }
  };
};

const decodeCoordinate = ({ reference, path }: { reference: string; path: string }): Coordinate => {
  const match = reference.match(/^\$?([A-Za-z]+)\$?([1-9]\d*)$/);
  if (!match)
    throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid cell reference`);

  const rowNumber = Number(match[2]);
  let columnNumber = 0;
  for (const character of match[1].toUpperCase()) {
    columnNumber = columnNumber * 26 + character.charCodeAt(0) - 64;
    if (!Number.isSafeInteger(columnNumber)) {
      throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid cell reference`);
    }
  }

  if (!Number.isSafeInteger(rowNumber)) {
    throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid cell reference`);
  }

  return {
    r: rowNumber - 1,
    c: columnNumber - 1
  };
};

const decodeRange = ({ reference, path }: { reference: string; path: string }): Range => {
  const references = reference.split(':');
  if (references.length > 2 || references.some((item) => item.length === 0)) {
    throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid range`);
  }

  const start = decodeCoordinate({ reference: references[0], path });
  const end = decodeCoordinate({ reference: references[1] ?? references[0], path });
  if (start.r > end.r || start.c > end.c) {
    throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid range`);
  }
  return { s: start, e: end };
};

const extendRange = ({ range, coordinate }: { range?: Range; coordinate: Coordinate }): Range => {
  if (!range) {
    return {
      s: { ...coordinate },
      e: { ...coordinate }
    };
  }

  return {
    s: {
      r: Math.min(range.s.r, coordinate.r),
      c: Math.min(range.s.c, coordinate.c)
    },
    e: {
      r: Math.max(range.e.r, coordinate.r),
      c: Math.max(range.e.c, coordinate.c)
    }
  };
};

const extendRangeByRange = ({ range, extension }: { range?: Range; extension: Range }) =>
  extendRange({
    range: extendRange({ range, coordinate: extension.s }),
    coordinate: extension.e
  });

const containsRange = ({ outer, inner }: { outer: Range; inner: Range }) =>
  inner.s.r >= outer.s.r &&
  inner.s.c >= outer.s.c &&
  inner.e.r <= outer.e.r &&
  inner.e.c <= outer.e.c;

const getRangeCellCount = ({ range, maxCells }: { range: Range; maxCells: number }) => {
  const rowCount = range.e.r - range.s.r + 1;
  const columnCount = range.e.c - range.s.c + 1;
  if (rowCount > Math.floor(maxCells / columnCount)) return maxCells + 1;
  return rowCount * columnCount;
};

const validateRangeCoordinates = ({
  range,
  path,
  limits
}: {
  range: Range;
  path: string;
  limits: XlsxPreflightLimits;
}) => {
  if (range.e.r + 1 > limits.maxRows) {
    throw new ReadFileLimitError(
      `XLSX worksheet "${path}" exceeds the maximum row limit of ${limits.maxRows}`
    );
  }
  if (range.e.c + 1 > limits.maxColumns) {
    throw new ReadFileLimitError(
      `XLSX worksheet "${path}" exceeds the maximum column limit of ${limits.maxColumns}`
    );
  }
};

/**
 * 扫描单个归档 entry。只有内容为 XML 且根元素为 worksheet 时才解析坐标；其他内容仅参与解压预算。
 */
const createWorksheetInspector = ({
  path,
  limits,
  cellElementLimit,
  getRemainingMergedCells
}: {
  path: string;
  limits: XlsxPreflightLimits;
  cellElementLimit: { total: number; remaining: number };
  getRemainingMergedCells: () => number;
}) => {
  let rootName: string | undefined;
  let declaredRange: Range | undefined;
  let actualCellRange: Range | undefined;
  let mergeRange: Range | undefined;
  let rowElementCount = 0;
  let cellElementCount = 0;
  let dataCells = 0;
  let mergedCellCount = 0;
  let currentRow = -1;
  let currentColumn = -1;
  let contentKind: 'unknown' | 'xml' | 'binary' = 'unknown';
  let bomOffset = 0;

  const scanner = createXmlTagScanner({
    onStartTag: (tag) => {
      const qualifiedName = getStartTagName(tag);
      if (!qualifiedName) return;
      const name = getLocalName(qualifiedName);

      if (!rootName) {
        rootName = name;
        if (rootName !== 'worksheet') scanner.disable();
        return;
      }
      if (rootName !== 'worksheet') return;

      if (name === 'dimension') {
        if (declaredRange) {
          throw new ReadFileFormatError(`XLSX worksheet "${path}" contains multiple dimensions`);
        }
        const reference = getTagAttribute({ tag, name: 'ref' });
        if (!reference)
          throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid range`);
        declaredRange = decodeRange({ reference, path });
        validateRangeCoordinates({ range: declaredRange, path, limits });
        return;
      }

      if (name === 'row') {
        rowElementCount += 1;
        if (rowElementCount > limits.maxRows) {
          throw new ReadFileLimitError(
            `XLSX worksheet "${path}" exceeds the maximum row limit of ${limits.maxRows}`
          );
        }
        const rowReference = getTagAttribute({ tag, name: 'r' });
        const rowNumber = rowReference ? Number(rowReference) : currentRow + 2;
        if (!Number.isSafeInteger(rowNumber) || rowNumber < 1) {
          throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid row reference`);
        }
        currentRow = rowNumber - 1;
        currentColumn = -1;
        if (currentRow + 1 > limits.maxRows) {
          throw new ReadFileLimitError(
            `XLSX worksheet "${path}" exceeds the maximum row limit of ${limits.maxRows}`
          );
        }
        return;
      }

      if (name === 'c') {
        cellElementCount += 1;
        if (cellElementCount > cellElementLimit.remaining) {
          throw new ReadFileLimitError(
            `XLSX workbook exceeds the maximum cell limit of ${cellElementLimit.total}`
          );
        }
        const cellReference = getTagAttribute({ tag, name: 'r' });
        const coordinate = (() => {
          if (cellReference) return decodeCoordinate({ reference: cellReference, path });
          if (currentRow < 0) {
            throw new ReadFileFormatError(
              `XLSX worksheet "${path}" has a cell without a row reference`
            );
          }
          return {
            r: currentRow,
            c: currentColumn + 1
          };
        })();
        // 本站备份 writer 省略空格且首行固定为表头，每个后续 c 都是实际数据。
        if (
          limits.maxBackupDataCells !== undefined &&
          coordinate.r > 0 &&
          ++dataCells > limits.maxBackupDataCells
        ) {
          throw new ReadFileLimitError(
            `XLSX workbook exceeds the maximum data cell limit of ${limits.maxBackupDataCells}`
          );
        }
        currentRow = coordinate.r;
        currentColumn = coordinate.c;
        validateRangeCoordinates({ range: { s: coordinate, e: coordinate }, path, limits });
        actualCellRange = extendRange({ range: actualCellRange, coordinate });
        return;
      }

      if (name === 'mergecell') {
        const reference = getTagAttribute({ tag, name: 'ref' });
        if (!reference) {
          throw new ReadFileFormatError(`XLSX worksheet "${path}" has an invalid merge range`);
        }
        const range = decodeRange({ reference, path });
        const knownWorksheetRange = declaredRange ?? actualCellRange;
        if (knownWorksheetRange && !containsRange({ outer: knownWorksheetRange, inner: range })) {
          throw new ReadFileFormatError(
            `XLSX worksheet "${path}" has a merge range outside worksheet bounds`
          );
        }
        validateRangeCoordinates({ range, path, limits });
        const remainingMergedCells = getRemainingMergedCells() - mergedCellCount;
        const rangeCellCount = getRangeCellCount({ range, maxCells: remainingMergedCells });
        if (rangeCellCount > remainingMergedCells) {
          throw new ReadFileLimitError(
            `XLSX workbook exceeds the maximum merged-cell fill limit of ${limits.maxMergedCells}`
          );
        }
        mergedCellCount += rangeCellCount;
        mergeRange = extendRangeByRange({ range: mergeRange, extension: range });
      }
    }
  });

  return {
    write(chunk: Buffer) {
      if (contentKind === 'binary') return;
      if (contentKind === 'xml') {
        scanner.write(chunk);
        return;
      }

      for (let index = 0; index < chunk.length; index++) {
        const byte = chunk[index];
        if (bomOffset < 3) {
          const utf8Bom = [0xef, 0xbb, 0xbf];
          if (byte === utf8Bom[bomOffset]) {
            bomOffset += 1;
            continue;
          }
          if (bomOffset > 0) {
            contentKind = 'binary';
            return;
          }
          bomOffset = 3;
        }

        if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
        if (byte !== 0x3c) {
          contentKind = 'binary';
          return;
        }

        contentKind = 'xml';
        scanner.write(chunk.subarray(index));
        return;
      }
    },
    finish() {
      if (contentKind === 'xml') scanner.finish();
      if (rootName !== 'worksheet') return;

      if (
        declaredRange &&
        actualCellRange &&
        !containsRange({ outer: declaredRange, inner: actualCellRange })
      ) {
        throw new ReadFileFormatError(
          `XLSX worksheet "${path}" contains cells outside its declared range`
        );
      }

      const worksheetRange = declaredRange ?? actualCellRange;
      if (
        mergeRange &&
        (!worksheetRange || !containsRange({ outer: worksheetRange, inner: mergeRange }))
      ) {
        throw new ReadFileFormatError(
          `XLSX worksheet "${path}" has a merge range outside worksheet bounds`
        );
      }

      return {
        cellCount: worksheetRange
          ? getRangeCellCount({
              range: worksheetRange,
              maxCells: limits.maxCells ?? Number.MAX_SAFE_INTEGER
            })
          : 0,
        cellElementCount,
        mergedCellCount
      };
    }
  };
};

/**
 * 在 SheetJS 解析前流式检查 XLSX 归档解压量和真实 worksheet 坐标预算。
 * `dimension` 只参与输出范围计算，实际 cell/merge 坐标始终独立校验。
 */
export const preflightXlsx = async ({
  buffer,
  signal,
  limits
}: {
  buffer: Buffer | string;
  signal?: AbortSignal;
  limits: XlsxPreflightLimits;
}): Promise<XlsxPreflightResult> => {
  const maxCellElements = limits.maxCellElements ?? limits.maxCells;
  let worksheetCount = 0;
  let workbookCellCount = 0;
  let workbookCellElementCount = 0;
  let workbookMergedCellCount = 0;

  const summary = await preflightZipArchive({
    buffer,
    signal,
    maxEntries: maxXlsxEntries,
    maxUncompressedBytes: limits.maxUncompressedBytes,
    createEntryError: (kind, limit) =>
      kind === 'entries'
        ? new ReadFileLimitError(`XLSX exceeds the maximum ZIP entry limit of ${limit}`)
        : new ReadFileLimitError(
            `XLSX exceeds the maximum uncompressed data limit of ${limit} bytes`
          ),
    createEntryInspector: (entry) => {
      const inspector = createWorksheetInspector({
        path: entry.fileName,
        limits,
        cellElementLimit: {
          total: maxCellElements,
          remaining: maxCellElements - workbookCellElementCount
        },
        getRemainingMergedCells: () => limits.maxMergedCells - workbookMergedCellCount
      });

      return {
        write: (chunk) => inspector.write(chunk),
        finish: () => {
          const worksheet = inspector.finish();
          if (worksheet) {
            worksheetCount += 1;
            if (
              limits.maxCells !== undefined &&
              worksheet.cellCount > limits.maxCells - workbookCellCount
            ) {
              throw new ReadFileLimitError(
                `XLSX workbook exceeds the maximum cell limit of ${limits.maxCells}`
              );
            }
            workbookCellCount += worksheet.cellCount;
            workbookCellElementCount += worksheet.cellElementCount;
            workbookMergedCellCount += worksheet.mergedCellCount;
          }
        }
      };
    },
    onComplete: () => {
      if (worksheetCount === 0) {
        throw new ReadFileFormatError('XLSX does not contain a worksheet');
      }
    }
  });

  return {
    worksheetCount,
    workbookCellCount,
    workbookCellElementCount,
    workbookMergedCellCount,
    uncompressedBytes: summary.uncompressedBytes
  };
};
